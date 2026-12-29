import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cpus, freemem, totalmem, homedir } from "node:os";
import { open, statfs } from "node:fs/promises";
import { isSessionLog } from "./platform.mjs";

import { addUsage } from "./usage.mjs";
const run = promisify(execFile);
async function command(file, ...args) {
  return (await run(file, args, { timeout: 2500 })).stdout.trim();
}

// Stop at the first usage event preceding every requested interval.
async function sampleThread(path, previous, day, now, speedOnly) {
  const file = await open(path, "r");
  try {
    const { size, ino } = await file.stat();
    const prior =
      previous?.ino === ino && previous.offset <= size && (speedOnly || !previous.speedOnly)
        ? previous : null;
    const start = prior?.offset ?? 0;
    let pos = size,
      offset = size,
      tail = "",
      endFound = false;
    const samples = [];
    scan: while (pos > start) {
      const length = Math.min(65536, pos - start);
      pos -= length;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await file.read(buf, 0, length, pos);
      if (bytesRead !== length) throw Error("日志长度变化");
      const lines = (buf.toString("latin1") + tail).split("\n");
      if (pos > start) tail = lines.shift();
      if (!endFound && lines.length) {
        offset -= lines.pop().length;
        endFound = true;
      }
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (
          !line.includes('"token_count"') ||
          !line.includes('"total_token_usage"')
        )
          continue;
        const event = JSON.parse(line);
        if (event.type !== "event_msg" || event.payload?.type !== "token_count")
          continue;
        const usage = event.payload.info?.total_token_usage;
        if (!usage) continue;
        const time = Date.parse(event.timestamp),
          total = usage.total_tokens,
          out = usage.output_tokens;
        if (
          !Number.isFinite(time) ||
          ![total, out].every((n) => Number.isSafeInteger(n) && n >= 0)
        )
          throw Error("无效用量记录");
        samples.push({ time, total, out });
        if (time <= now - 30000 && (speedOnly || time < day)) break scan;
      }
    }
    const state = {
      ino,
      speedOnly,
      offset: endFound ? offset : start,
      total: prior?.total ?? 0,
      out: prior?.out ?? 0,
      today: prior?.today ?? 0,
      recent: prior?.recent.filter((s) => s.time > now - 30000) ?? [],
    };
    for (const s of samples.reverse()) {
      if (!speedOnly && s.time >= day) state.today += Math.max(0, s.total - state.total);
      if (s.time > now - 30000)
        state.recent.push({
          time: s.time,
          delta: Math.max(0, s.out - state.out),
        });
      state.total = s.total;
      state.out = s.out;
    }
    return state;
  } finally {
    await file.close();
  }
}

export function tokenMeter(root = homedir() + "/.codex") {
  let day;
  const cache = new Map();
  return async (rows, now = Date.now(), onError, daily = []) => {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (day !== midnight) {
      day = midnight;
      cache.clear();
    }
    const total = { tokens: 0, parts: [] };
    for (const part of daily) addUsage(total, part, part.tokens);
    let missing = 0,
      output = 0;
    const seen = new Set();
    for (const row of rows) {
      const { thread, path, updated } = row;
      if (seen.has(thread) || updated * 1000 < day - 30000) continue;
      seen.add(thread);
      if (row.provider && row.provider !== "Codex") {
        if (row.today) addUsage(total, row, row.today);
        continue;
      }
      const speedOnly = Number.isSafeInteger(row.created) && row.created * 1000 >= day &&
        row.created * 1000 <= now && Number.isSafeInteger(row.tokens) && row.tokens >= 0;
      if (speedOnly) {
        if (row.tokens === 0) continue;
        addUsage(total, row, row.tokens);
        // SQLite timestamps have second precision. Keep the boundary second.
        if (updated * 1000 < now - 31000) continue;
      }
      let state = cache.get(thread);
      try {
        if (!isSessionLog(root, path))
          throw Error("日志路径异常");
        state = await sampleThread(path, state, day, now, speedOnly);
        cache.set(thread, state);
      } catch {
        onError?.(speedOnly);
        missing++;
      }
      if (state) {
        if (!speedOnly && state.today) addUsage(total, row, state.today);
        for (const s of state.recent)
          if (s.time > now - 30000) output += s.delta;
      }
    }
    return {
      today: total.tokens,
      parts: total.parts,
      speed: Math.round((output / 30) * 10) / 10,
      missing,
    };
  };
}

function cpuSample() {
  const cores = cpus();
  let total = 0,
    idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, model: cores[0]?.model, cores: cores.length };
}
const mac = process.platform === "darwin";
async function memory() {
  if (!mac) return { used: totalmem() - freemem(), total: totalmem() };
  const vm = await command("/usr/bin/vm_stat");
  const pages = (key) => Number(vm.match(new RegExp(key + ":\\s+(\\d+)"))?.[1]);
  const used =
    (pages("Anonymous pages") +
      pages("Pages wired down") +
      pages("Pages occupied by compressor") -
      pages("Pages purgeable")) *
    Number(vm.match(/page size of (\d+)/)?.[1]);
  if (!Number.isFinite(used) || used < 0 || used > totalmem())
    throw Error("内存数据不可用");
  return { used, total: totalmem() };
}
async function disk() {
  const s = await statfs(mac ? "/System/Volumes/Data" : homedir());
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}
export function todayReader(load) {
  const meter = tokenMeter();
  let previous, day;
  return async (now = Date.now()) => {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (day !== midnight) {
      previous = undefined;
      day = midnight;
    }
    try {
      const data = await load();
      let totalsComplete = !data.missing;
      const usage = await meter(data.rows, now, speedOnly => {
        if (!speedOnly) totalsComplete = false;
      }, data.daily);
      const missing = usage.missing + (data.missing ?? 0);
      if (totalsComplete) previous = usage;
      if (!missing) return usage;
      // Keep a known total, but do not turn a failed first read into a zero.
      const totals = previous ?? (usage.today ? usage : { today: null });
      return { ...totals, speed: usage.speed || null, missing };
    } catch {
      return { today: null, ...previous, speed: null, missing: 1 };
    }
  };
}

export function overviewReader(load) {
  let lastCpu, pending, system, sampledAt;
  const today = todayReader(load);
  async function sampleSystem() {
    const now = Date.now();
    if (system && now >= sampledAt && now - sampledAt < 15000) return system;
    const cpu = cpuSample();
    const elapsed = cpu.total - lastCpu?.total;
    const loadPercent =
      elapsed > 0
        ? Math.round(100 * (1 - (cpu.idle - lastCpu.idle) / elapsed))
        : null;
    lastCpu = cpu;
    const values = await Promise.allSettled([
      memory(),
      disk(),
      mac ? command(
        "/usr/sbin/sysctl",
        "-n",
        "kern.memorystatus_vm_pressure_level",
        "vm.swapusage",
      ) : null,
      mac ? command(
        "/usr/bin/osascript",
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState',
      ) : null,
    ]);
    const [mem, space, pressure, heat] = values.map(
      (r) => r.value ?? null,
    );
    sampledAt = now;
    system = {
      cpu: loadPercent,
      model: cpu.model,
      cores: cpu.cores,
      mem,
      disk: space,
      pressure: pressure?.split("\n")[0] ?? null,
      swap: pressure?.match(/used =\s*([\d.]+[MG])/)?.[1] ?? null,
      heat,
    };
    return system;
  }
  async function sample() {
    const [metrics, usage] = await Promise.all([sampleSystem(), today()]);
    return { ...metrics, usage };
  }
  return () =>
    (pending ??= sample().finally(() => {
      pending = null;
    }));
}

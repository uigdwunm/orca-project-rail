import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cpus, totalmem, homedir } from "node:os";
import { open, statfs } from "node:fs/promises";
import { resolve } from "node:path";

import { addUsage, usageRefresh } from "./usage.mjs";
const run = promisify(execFile);
async function command(file, ...args) {
  return (await run(file, args, { timeout: 2500 })).stdout.trim();
}

// Read backwards to the midnight baseline on first use, then only appended bytes.
async function sampleThread(path, previous, day, now) {
  const file = await open(path, "r");
  try {
    const { size, ino } = await file.stat();
    const prior =
      previous?.ino === ino && previous.offset <= size ? previous : null;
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
        if (time < day && time <= now - 30000) break scan;
      }
    }
    const state = {
      ino,
      offset: endFound ? offset : start,
      total: prior?.total ?? 0,
      out: prior?.out ?? 0,
      today: prior?.today ?? 0,
      recent: prior?.recent.filter((s) => s.time > now - 30000) ?? [],
    };
    for (const s of samples.reverse()) {
      if (s.time >= day) state.today += Math.max(0, s.total - state.total);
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
  return async (rows, now = Date.now(), onError) => {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (day !== midnight) {
      day = midnight;
      cache.clear();
    }
    const total = { tokens: 0, parts: [] };
    let missing = 0,
      output = 0;
    const seen = new Set();
    for (const row of rows) {
      const { thread, path, updated } = row;
      if (seen.has(thread) || updated * 1000 < day - 30000) continue;
      seen.add(thread);
      if (row.provider === "DSH") {
        if (row.today) addUsage(total, row, row.today);
        continue;
      }
      let state = cache.get(thread);
      try {
        if (
          typeof path !== "string" ||
          !resolve(path).startsWith(root + "/") ||
          !path.endsWith(".jsonl")
        )
          throw Error("日志路径异常");
        state = await sampleThread(path, state, day, now);
        cache.set(thread, state);
      } catch (error) {
        onError?.(error);
        missing++;
      }
      if (state) {
        if (state.today) addUsage(total, row, state.today);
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
  return { total, idle, model: cores[0].model, cores: cores.length };
}
async function memory() {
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
  const s = await statfs("/System/Volumes/Data");
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}
export function todayReader(load, storage) {
  const meter = tokenMeter();
  const refresh = usageRefresh(storage);
  let previous, day;
  return async (now = Date.now()) => {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (day !== midnight) {
      previous = undefined;
      day = midnight;
    }
    const { value, warn } = await refresh(async (stage) => {
      const data = await load();
      stage("codex-log");
      let failure = data.failure;
      const usage = await meter(data.rows, now, (error) => {
        failure ??= { source: "codex-log", error };
      });
      return { usage, missing: usage.missing + data.missing, failure };
    });
    if (value && !value.missing) previous = value.usage;
    const usage = previous ?? (warn ? value?.usage : null);
    if (!usage && !warn) return null;
    return { ...usage, missing: warn ? (value?.missing ?? 1) : 0 };
  };
}

export function overviewReader(load, storage) {
  let lastCpu, pending;
  const today = todayReader(load, storage);
  async function sample() {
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
      command(
        "/usr/sbin/sysctl",
        "-n",
        "kern.memorystatus_vm_pressure_level",
        "vm.swapusage",
      ),
      command(
        "/usr/bin/osascript",
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState',
      ),
      today(),
    ]);
    const [mem, space, pressure, heat, usage] = values.map(
      (r) => r.value ?? null,
    );
    return {
      cpu: loadPercent,
      model: cpu.model,
      cores: cpu.cores,
      mem,
      disk: space,
      pressure: pressure?.split("\n")[0] ?? null,
      swap: pressure?.match(/used =\s*([\d.]+[MG])/)?.[1] ?? null,
      heat,
      usage,
    };
  }
  return () =>
    (pending ??= sample().finally(() => {
      pending = null;
    }));
}

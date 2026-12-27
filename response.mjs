import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "./usage.mjs";

const root = homedir() + "/.codex";
const windowBytes = 2 * 1024 * 1024;

const toolStages = {
  exec: "command",
  exec_command: "command",
  shell: "command",
  apply_patch: "editing",
  wait: "toolWait",
  sleep: "sleep",
  spawn_agent: "spawning",
  request_user_input_async: "asking",
};
function toolStage(name) {
  return typeof name === "string" && Object.hasOwn(toolStages, name) ? toolStages[name] : "tool";
}

function consume(state, line) {
  if (!line.includes('"event_msg"') && !line.includes('"response_item"'))
    return;
  const { timestamp, type, payload: p } = JSON.parse(line);
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time) || !p) return;
  if (type === "event_msg") {
    if (p.type === "token_count") {
      const total = p.info?.total_token_usage?.output_tokens;
      if (!Number.isSafeInteger(total) || total < 0) return;
      // A partial log window needs a baseline before we can count deltas.
      if (state.totalOutput != null && total > state.totalOutput)
        state.deltas.push({ time, count: total - state.totalOutput });
      state.totalOutput = total;
    } else if (p.type === "task_started") {
      state.tools.clear();
      state.progress = time;
      state.output = null;
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      state.tools.clear();
      state.progress = null;
      const ms = p.time_to_first_token_ms;
      if (p.type === "task_complete" && Number.isSafeInteger(ms) && ms >= 0) {
        state.samples.unshift({ time, ms });
        state.samples.length = Math.min(10, state.samples.length);
      }
    }
    return;
  }
  if (type !== "response_item") return;
  if (["custom_tool_call", "function_call"].includes(p.type) && p.call_id) {
    state.tools.set(p.call_id, toolStage(p.name));
  } else if (
    ["custom_tool_call_output", "function_call_output"].includes(p.type)
  ) {
    state.tools.delete(p.call_id);
  } else if (
    p.type !== "reasoning" &&
    !(p.type === "message" && p.role === "assistant")
  )
    return;
  state.progress = time;
  state.output =
    p.type === "message"
      ? "output"
      : p.type === "reasoning"
        ? "reasoning"
        : null;
}

// Keep only metadata. Re-read the incomplete final line on the next poll.
export async function readProgress(path, prior) {
  const file = await open(path, "r");
  try {
    const { size, ino } = await file.stat();
    if (
      prior?.ino !== ino ||
      prior.size > size ||
      size - prior.offset > windowBytes
    )
      prior = null;
    if (prior?.size === size) return prior;
    const start = prior?.offset ?? Math.max(0, size - windowBytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buf, 0, buf.length, start);
    if (bytesRead !== buf.length) throw Error("Codex 日志长度变化");
    const end = buf.lastIndexOf(10) + 1;
    const state = {
      ino,
      size,
      offset: start + end,
      totalOutput: prior ? prior.totalOutput : start ? null : 0,
      deltas: prior?.deltas.slice() ?? [],
      tools: new Map(prior?.tools),
      samples: prior?.samples.slice() ?? [],
      progress: prior?.progress ?? null,
      output: prior?.output ?? null,
    };
    const first = !prior && start ? buf.indexOf(10) + 1 : 0;
    for (const line of buf.toString("utf8", first, end).split("\n"))
      consume(state, line);
    const cutoff = (state.deltas.at(-1)?.time ?? 0) - 30000;
    state.deltas = state.deltas.filter(d => d.time > cutoff);
    return state;
  } finally {
    await file.close();
  }
}

export function responseStats(state, data, retries, now, started = 0, toolName) {
  const { samples, tools, progress, output } = data;
  const last = samples[0];
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const n = sorted.length;
  const recent = retries?.filter((r) => r.time > now - 1800000);
  const retry = recent?.[0];
  const since = Math.max(started || 0, progress || 0);
  let status = "idle",
    waiting = null,
    attempt = null;
  if (state === "run") {
    if (tools?.size && progress >= started) {
      status = tools.size > 1 ? "parallel" : tools.values().next().value;
      if (status === "tool") status = toolStage(toolName);
    } else if (
      retry?.time > now - 15000 &&
      retry.time > since &&
      retry.time > (last?.time ?? 0)
    ) {
      status = "retrying";
      attempt = retry.attempt;
    } else if (since > 0 && since <= now && since > (last?.time ?? 0)) {
      waiting = since;
      const age = now - since;
      if (age >= 30000) status = "stalled";
      else if (age >= 10000) status = "slow";
      else
        status =
          output && progress >= started ? output : "waiting";
    } else status = "running";
  } else if (state === "monitoring") status = "background";
  else if (state === "wait") status = "confirm";
  else if (state === "fail") status = "unfinished";
  else if (state === "done" && last && now - last.time < 300000)
    status = last.ms >= 5000 ? "slowFirst" : "normal";
  return {
    status,
    trend: samples.map((s) => s.ms).reverse(),
    waiting,
    attempt,
    retries: recent?.length ?? null,
    ms: last?.ms ?? null,
    time: last?.time ?? null,
    median: n ? (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2 : null,
    p90: n ? sorted[Math.ceil(n * 0.9) - 1] : null,
  };
}

const quote = (s) => "'" + s.replaceAll("'", "''") + "'";
async function threads(ids) {
  const db =
    homedir() + "/Library/Application Support/Orca/agent-session-domain.db";
  const codex = pathToFileURL(root + "/state_5.sqlite").href;
  return sql(
    db,
    `ATTACH ${quote(codex + "?mode=ro")} AS codex;
    SELECT r.session_id AS session,t.id,t.rollout_path AS path,t.model_provider AS provider FROM agent_session_records r
    JOIN codex.threads t ON t.id=json_extract(r.record_json,'$.providerHandleChain[#-1].handle.threadId')
    WHERE r.session_id IN (${ids.map(quote)}) AND json_extract(r.record_json,'$.provider')='codex'
    AND json_extract(r.record_json,'$.location.executionHostId')='local'`,
  );
}

async function retryEvents(rows, now) {
  if (!rows.length) return [];
  return sql(
    root + "/logs_2.sqlite",
    `SELECT thread_id AS id,
    ts*1000+ts_nanos/1000000 AS time,
    CASE WHEN instr(feedback_log_body,' retries=')>0 THEN
      NULLIF(CAST(substr(feedback_log_body,instr(feedback_log_body,' retries=')+9) AS INTEGER),0)
    END AS attempt
    FROM logs WHERE thread_id IN (${rows.map((r) => quote(r.id))}) AND ts >= ${Math.floor(now / 1000) - 1800}
    AND target='codex_core::responses_retry' AND instr(feedback_log_body,'request=Sampling')>0
    ORDER BY time DESC`,
  );
}

export function responseMonitor(
  lookup = threads,
  events = retryEvents,
  read = readProgress,
) {
  const cache = new Map();
  let pending;
  function refresh(targets, now = Date.now()) {
    const live = new Set(targets.map(t => t.session));
    for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
    const due = [];
    for (const { session, state, started } of targets) {
      let entry = cache.get(session);
      if (!entry || entry.state !== state || entry.started !== started) {
        // In-flight reads keep the old object and cannot publish into a new turn.
        entry = { ...entry, state, started, changed: true };
        cache.set(session, entry);
      }
      if (pending || (now >= entry.checked && now - entry.checked < 4500)) continue;
      if (state === "run" || entry.error || entry.finishing || entry.changed)
        due.push({ session, entry });
    }
    if (due.length)
      pending = sample(due, now).finally(() => { pending = undefined; });
    return pending;
  }

  async function sample(due, now) {
    let rows;
    try {
      rows = await lookup(due.map(t => t.session));
    } catch {
      for (const { entry } of due) {
        entry.checked = now;
        entry.error = "对话关联数据暂不可用";
        entry.data = undefined;
      }
      return;
    }
    const retries = await events(rows, now).catch(() => null);
    for (const { session, entry } of due) {
      if (cache.get(session) !== entry) continue;
      const row = rows.find(r => r.session === session);
      try {
        let data;
        if (row) {
          if (typeof row.path !== "string" ||
              !resolve(row.path).startsWith(root + "/") || !row.path.endsWith(".jsonl"))
            throw Error("Codex 日志路径异常");
          data = await read(row.path, entry.id === row.id ? entry.data : null);
        }
        // Completion can precede the final JSONL event. Recheck it once.
        entry.finishing = (entry.state === "done" || entry.state === "monitoring") &&
          !entry.finishing && data?.progress != null;
        entry.id = row?.id;
        entry.provider = row?.provider;
        entry.data = data;
        entry.retries = row && retries ? retries.filter(r => r.id === row.id) : null;
        entry.error = undefined;
        entry.changed = false;
      } catch {
        entry.data = undefined;
        entry.error = "Codex 日志读取失败";
      }
      entry.checked = now;
    }
  }

  function apply(targets, now = Date.now()) {
    let current = { status: "idle", hint: "当前未选中对话" };
    for (const t of targets) {
      const entry = cache.get(t.session);
      const stale = t.state === "run" && (entry?.changed || now - entry?.checked >= 10000);
      // Until we have progress for this turn, only a fresh start can drive the timer.
      const started = stale && now - t.started >= 5000 ? 0 : t.started;
      const data = stale && entry.data ? { samples: entry.data.samples } : entry?.data;
      const result = data
        ? responseStats(t.state, data, stale ? null : entry.retries, now, started, t.toolName)
        : {
            status: "—",
            hint: entry?.error ?? (entry?.changed ? "正在读取响应信息" : "仅支持已关联本地线程的 Codex 对话"),
          };
      if (t.state === "run" && data?.deltas) {
        const output = data.deltas.reduce((sum, d) =>
          d.time > now - 30000 && d.time <= now ? sum + d.count : sum, 0);
        if (output) result.speed = Math.round(output / 3) / 10;
      }
      t.row.response = result;
      if (t.row.active) {
        current = result;
        const since =
          result.waiting ??
          (result.status === "retrying"
            ? Math.max(t.started || 0, entry.data.progress || 0)
            : null);
        if (
          since > 0 &&
          entry.checked - since >= 10000 &&
          ["custom", "openai"].includes(entry?.provider)
        )
          current.probeSince = since;
      }
    }
    return current;
  }
  return { refresh, apply };
}

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { dshReader } from "./dsh.mjs";
import { paths } from "./platform.mjs";
const run = promisify(execFile);
export async function readUsage(
  db = paths.sessions,
  codexPath = homedir() + "/.codex/state_5.sqlite",
) {
  const codex = pathToFileURL(codexPath).href.replaceAll("'", "''");
  // UNION deduplicates resumed handles and stops cycles in the spawn graph.
  const query = `WITH RECURSIVE family(session, workspace, thread) AS (
      SELECT r.session_id, json_extract(r.record_json,'$.location.workspaceId'),
        json_extract(h.value,'$.handle.threadId')
      FROM agent_session_records r, json_each(r.record_json,'$.providerHandleChain') h
      WHERE json_extract(r.record_json,'$.provider')='codex'
        AND json_extract(r.record_json,'$.location.executionHostId')='local'
      UNION
      SELECT f.session, f.workspace, e.child_thread_id
      FROM family f JOIN codex.thread_spawn_edges e ON e.parent_thread_id=f.thread
    )
    SELECT f.session, f.workspace, f.thread, t.tokens_used AS tokens, t.model,
      e.status AS state, t.agent_nickname AS nickname,
      t.rollout_path AS path, t.created_at AS created, t.updated_at AS updated
    FROM family f JOIN codex.threads t ON t.id=f.thread
    LEFT JOIN codex.thread_spawn_edges e ON e.child_thread_id=f.thread
    ORDER BY t.created_at, t.id;`;
  return sql(db, query, `ATTACH '${codex}?mode=ro' AS codex;`);
}

// Windows has no system sqlite3 CLI. Load the worker's SQLite only for metrics.
export async function nativeSql(db, query, attach = "") {
  const connection = process.versions.bun
    ? new (await import("bun:sqlite")).Database(db, 0x41) // SQLITE_OPEN_READONLY | SQLITE_OPEN_URI
    : new (await import("node:sqlite")).DatabaseSync(db, { readOnly: true });
  try {
    connection.exec("PRAGMA query_only=ON;");
    if (attach) connection.exec(attach);
    return connection.prepare(query).all();
  } finally {
    connection.close();
  }
}

export async function sql(db, query, attach = "") {
  if (process.platform !== "darwin") return nativeSql(db, query, attach);
  const { stdout } = await run(
    "/usr/bin/sqlite3",
    ["-readonly", "-json", db, attach + query],
    { timeout: 2500, maxBuffer: 4194304 },
  );
  return JSON.parse(stdout.trim() || "[]");
}

const loadDsh = dshReader(async () => {
  const db = paths.sessions;
  const orchestration = pathToFileURL(
    paths.orchestration,
  ).href.replaceAll("'", "''");
  const query = `SELECT DISTINCT r.session_id AS session,
 json_extract(r.record_json,'$.location.workspaceId') AS workspace,
 json_extract(r.record_json,'$.options.model[1]') AS model,
 replace(json_extract(h.value,'$.handle.nativeId'),'session-','') AS id
 FROM agent_session_records r,json_each(r.record_json,'$.providerHandleChain') h
 WHERE json_extract(r.record_json,'$.provider')='dsh'
 AND json_extract(r.record_json,'$.location.executionHostId')='local'
 AND json_extract(h.value,'$.handle.nativeId') IS NOT NULL`;
  try {
    return await sql(
      db,
      `SELECT links.*, (SELECT creator_orca_session_id FROM orch.dispatch_contexts
 WHERE assignee_orca_session_id=links.session ORDER BY dispatched_at DESC LIMIT 1) AS coordinator
 FROM (${query}) links`,
      `ATTACH '${orchestration}?mode=ro' AS orch;`,
    );
  } catch {
    // Older installations can lack the orchestration database.
    return sql(db, query);
  }
});

export async function loadUsage() {
  const [codex, dsh] = await Promise.all([
    readUsage().catch(() => null),
    loadDsh(),
  ]);
  const incomplete = [];
  if (!codex) incomplete.push("Codex");
  if (dsh.missing) incomplete.push("DSH");
  return {
    rows: [...(codex ?? []), ...dsh.rows],
    incomplete,
    missing: dsh.missing + Number(!codex),
  };
}

export function addUsage(target, row, tokens) {
  target.tokens = (target.tokens ?? 0) + tokens;
  const provider = row.provider ?? "Codex",
    model = row.model || null;
  const parts = (target.parts ??= []);
  const part = parts.find((p) => p.provider === provider && p.model === model);
  if (part) part.tokens += tokens;
  else parts.push({ provider, model, tokens });
}

function valid(r) {
  return (
    [r?.session, r?.thread, r?.workspace].every(
      (k) => typeof k === "string" && k.length > 0,
    ) &&
    (r.model == null || typeof r.model === "string") &&
    (r.provider == null || ["Codex", "DSH"].includes(r.provider)) &&
    (r.coordinator == null || typeof r.coordinator === "string") &&
    Number.isSafeInteger(r.tokens) &&
    r.tokens >= 0
  );
}
// One Worker shares one sample across panels, including a slow in-flight read.
export function sharedUsage(load = loadUsage, now = Date.now) {
  let sample, started, day, pending;
  return () => {
    const time = now();
    const midnight = new Date(time).setHours(0, 0, 0, 0);
    if (day === midnight && (pending || (time >= started && time - started < 5000)))
      return sample;
    const previous = pending && sample;
    day = midnight;
    started = time;
    pending = true;
    // A pre-midnight DSH scan must finish before requesting the new day's data.
    const start = () => load();
    const current = Promise.resolve(previous).then(start, start).finally(() => {
      if (sample === current) pending = false;
    });
    sample = current;
    return sample;
  };
}

export function usageTracker(load = loadUsage) {
  let threads = new Map();
  let warning = "", pending, lastSample;

  async function update(sample) {
    try {
      const data = await sample;
      const rows = Array.isArray(data) ? data : data.rows;
      if (!Array.isArray(rows) || !rows.every(valid))
        throw Error("无效用量数据");

      // Only a partial read may need rows from the previous sample.
      const next = new Map(rows.map(row => [row.thread, row]));
      if (data.missing) {
        for (const [id, row] of threads)
          if (!next.has(id) && data.incomplete.includes(row.provider ?? "Codex"))
            next.set(id, row);
      }
      threads = next;
      warning = data.missing ? "部分 Token 来源读取失败，仅显示已知用量" : "";
    } catch {
      warning = "Token 统计更新失败，仅显示已知用量";
    }
  }

  function refreshTotals() {
    if (pending) return pending;
    const sample = load();
    if (sample === lastSample) return;
    lastSample = sample;
    pending = update(sample).finally(() => { pending = null; });
    return pending;
  }

  function apply(projects, bots = { items: [] }) {
    const totals = new Map(),
      chats = new Map();
    function include(map, key, row) {
      if (!map.has(key)) map.set(key, {});
      addUsage(map.get(key), row, row.tokens);
    }
    function applyChat(t) {
      Object.assign(t, chats.get(t.sessionId) ?? { tokens: null });
    }
    const botSessions = new Set(bots.items.map(t => t.sessionId));
    for (const r of threads.values()) {
      if (botSessions.has(r.session) || botSessions.has(r.coordinator))
        addUsage(bots, r, r.tokens);
      include(totals, r.workspace, r);
      include(chats, r.session, r);
      if (r.state) {
        const agents = chats.get(r.session).agents ??= [];
        agents.push({
          name: (typeof r.nickname === "string" && r.nickname.trim()) || null,
          state: r.state,
          tokens: r.tokens,
          ...(r.model ? { model: r.model } : {}),
        });
      }
      if (r.coordinator && r.coordinator !== r.session)
        include(chats, r.coordinator, r);
    }
    for (const p of projects) {
      for (const w of p.items) {
        w.items.forEach(applyChat);
        Object.assign(w, totals.get(w.key) ?? { tokens: null });
        for (const part of w.parts ?? []) addUsage(p, part, part.tokens);
      }
    }
    bots.items.forEach(applyChat);
    return warning;
  }
  return { refresh: refreshTotals, apply };
}

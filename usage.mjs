import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { dshReader } from "./dsh.mjs";
import { paths } from "./platform.mjs";
const run = promisify(execFile);

// Orca moves displaced handles out of providerHandleChain when a chat switches
// tools. A switch back can put the same native ID in both places.
async function linkedUsage(db, provider, query, attach) {
  const providers = provider === "opencode" ? "'opencode','opencode2'" : `'${provider}'`;
  const handle = provider === "codex" ? "$.handle.threadId" :
    provider === "claude" ? "$.handle.sessionId" : "$.handle.nativeId";
  const id = provider !== "dsh" ? "native_id" :
    "CASE WHEN substr(native_id,1,8)='session-' THEN substr(native_id,9) ELSE native_id END";
  const current = `SELECT r.session_id AS session,
      json_extract(r.record_json,'$.location.workspaceId') AS workspace,
      json_extract(h.value,'${handle}') AS native_id,
      ${provider === "dsh" ? "json_extract(r.record_json,'$.options.model[1]')" : "NULL"} AS model, 0 AS historical
    FROM agent_session_records r, json_each(r.record_json,'$.providerHandleChain') h
    WHERE json_extract(r.record_json,'$.provider') IN (${providers})
      AND json_extract(r.record_json,'$.location.executionHostId')='local'
      AND json_type(h.value,'${handle}')='text'`;
  const past = `UNION ALL
    SELECT r.session_id, json_extract(r.record_json,'$.location.workspaceId'), p.native_id, NULL, 1
    FROM main.agent_session_past_conversations p
    JOIN agent_session_records r ON r.session_id=p.session_id
    WHERE p.provider IN (${providers}) AND typeof(p.native_id)='text'
      AND json_extract(r.record_json,'$.location.executionHostId')='local'`;
  // Prefer the current owner and its model when a native session is resumed.
  const read = history => sql(db, `WITH RECURSIVE handles AS (${current} ${history}),
    normalized AS (SELECT session, workspace, ${id} AS id, model, historical FROM handles),
    links AS (
      SELECT DISTINCT session, workspace, id, model FROM normalized
      WHERE length(trim(id))>0 AND (historical=0 OR id NOT IN (
        SELECT id FROM normalized WHERE historical=0 AND id IS NOT NULL
      ))
    )
    ${query}`, attach);
  try {
    return await read(past);
  } catch (error) {
    // Only pre-switch Orca schemas can safely omit the history lookup.
    if (!/no such table: (?:main\.)?agent_session_past_conversations\b/i.test(error.message))
      throw error;
    return read("");
  }
}

export async function readUsage(
  db = paths.sessions,
  codexPath = homedir() + "/.codex/state_5.sqlite",
) {
  const codex = pathToFileURL(codexPath).href.replaceAll("'", "''");
  // UNION deduplicates resumed handles and stops cycles in the spawn graph.
  const query = `, family(session, workspace, thread) AS (
      SELECT session, workspace, id FROM links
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
  return linkedUsage(db, "codex", query, `ATTACH '${codex}?mode=ro' AS codex;`);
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

export async function readDshLinks(db = paths.sessions, orchestrationPath = paths.orchestration) {
  const orchestration = pathToFileURL(orchestrationPath).href.replaceAll("'", "''");
  try {
    return await linkedUsage(
      db, "dsh",
      `SELECT links.*, (SELECT creator_orca_session_id FROM orch.dispatch_contexts
         WHERE assignee_orca_session_id=links.session ORDER BY dispatched_at DESC LIMIT 1) AS coordinator
       FROM links`,
      `ATTACH '${orchestration}?mode=ro' AS orch;`,
    );
  } catch {
    // Older installations can lack the orchestration database.
    return linkedUsage(db, "dsh", "SELECT * FROM links");
  }
}

const loadDsh = dshReader(readDshLinks);

const nativeProviders = { claude: "Claude Code", muse: "Muse", opencode: "OpenCode" };
const providers = new Set(["Codex", "DSH", ...Object.values(nativeProviders)]);
const validCount = n => Number.isSafeInteger(n) && n >= 0;

function nativePart(provider, entry, daily) {
  // Claude's 1h cache writes are already included in all cache writes.
  const counts = provider !== nativeProviders.claude ? [entry.totalTokens] : daily
    ? [entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.cacheWriteTokens]
    : [entry.totalInputTokens, entry.totalOutputTokens, entry.totalCacheReadTokens, entry.totalCacheWriteTokens];
  if (!counts.every(validCount)) throw Error(provider + " 用量无效");
  const tokens = counts.reduce((sum, n) => sum + n, 0);
  if (!validCount(tokens)) throw Error(provider + " 用量超出范围");
  const model = entry.model ?? entry.primaryModel;
  return { provider, tokens, model: typeof model === "string" ? model : null };
}

function parseReport(data, provider, day) {
  if (data.scanState?.enabled === false) return { sessions: new Map(), parts: [] };
  const sessions = new Map();
  for (const entry of data.sessions) {
    if (typeof entry.sessionId !== "string" || !entry.sessionId)
      throw Error(provider + " 会话 ID 无效");
    sessions.set(entry.sessionId, nativePart(provider, entry, false));
  }
  const parts = data.dailyAggregates.filter(entry => entry.day === day)
    .map(entry => nativePart(provider, entry, true));
  return { sessions, parts };
}

// Read only Orca's existing reports. Daily totals include external sessions,
// while chat totals use native IDs and never guess ownership from a path.
export function orcaUsageReader(profile = paths.profile, db = paths.sessions) {
  const cache = new Map();
  return async (now = Date.now()) => {
    const day = new Date(now - new Date(now).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const rows = [], daily = [], incomplete = [];
    for (const [key, provider] of Object.entries(nativeProviders)) {
      const file = join(profile, "orca-" + key + "-usage.json");
      try {
        const { mtimeMs, size } = await stat(file);
        let report = cache.get(key);
        if (report?.mtimeMs !== mtimeMs || report.size !== size || report.day !== day) {
          const data = JSON.parse(await readFile(file, "utf8"));
          report = { mtimeMs, size, day, ...parseReport(data, provider, day) };
          cache.set(key, report);
        }
        daily.push(...report.parts);
        if (!report.sessions.size) continue;
        const links = await linkedUsage(db, key, "SELECT session, workspace, id FROM links");
        for (const { session, workspace, id } of links) {
          const part = report.sessions.get(id);
          if (part) rows.push({ session, workspace, thread: key + ":" + id, ...part });
        }
      } catch (error) {
        if (error.code === "ENOENT") cache.delete(key);
        else incomplete.push(provider);
      }
    }
    return { rows, daily, incomplete, missing: incomplete.length };
  };
}

const loadNative = orcaUsageReader();

export async function loadUsage() {
  const [codex, dsh, native] = await Promise.all([
    readUsage().catch(() => null),
    loadDsh(),
    loadNative(),
  ]);
  const incomplete = native.incomplete;
  if (!codex) incomplete.push("Codex");
  if (dsh.missing) incomplete.push("DSH");
  return {
    rows: [...(codex ?? []), ...dsh.rows, ...native.rows],
    daily: native.daily,
    incomplete,
    missing: dsh.missing + Number(!codex) + native.missing,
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
    (r.provider == null || providers.has(r.provider)) &&
    (r.coordinator == null || typeof r.coordinator === "string") &&
    validCount(r.tokens)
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

export function usageTracker(load = loadUsage, report) {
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
      report?.("usage", data.missing ? "partial" : "ok");
    } catch (error) {
      warning = "Token 统计更新失败，仅显示已知用量";
      report?.("usage", "failed", error);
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

  function apply(projects, bots = { items: [] }, childRows) {
    const totals = new Map(),
      chats = new Map();
    function include(map, key, row) {
      if (!map.has(key)) map.set(key, {});
      addUsage(map.get(key), row, row.tokens);
    }
    function applyChat(t) {
      const { agents, ...usage } = chats.get(t.sessionId) ?? { tokens: null };
      Object.assign(t, usage);
      if (!agents) return;
      const native = childRows?.get(t);
      t.agents = [];
      for (const [thread, record] of agents) {
        const live = native?.get(thread);
        if (!live || record.state === "closed") {
          t.agents.push(record);
        } else {
          t.agents.push({ ...live, ...record, name: record.name || live.name, state: live.state });
        }
      }
      for (const [id, child] of native ?? []) if (!agents.has(id)) t.agents.push(child);
    }
    const botSessions = new Set(bots.items.map(t => t.sessionId));
    for (const r of threads.values()) {
      if (botSessions.has(r.session) || botSessions.has(r.coordinator))
        addUsage(bots, r, r.tokens);
      include(totals, r.workspace, r);
      include(chats, r.session, r);
      if (r.state) {
        const agents = chats.get(r.session).agents ??= new Map();
        agents.set(r.thread, {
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

import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { dshReader } from "./dsh.mjs";
const orcaRoot = homedir() + "/Library/Application Support/Orca/";
const run = promisify(execFile);
export async function readUsage(
  db = homedir() + "/Library/Application Support/Orca/agent-session-domain.db",
  codexPath = homedir() + "/.codex/state_5.sqlite",
) {
  const codex = pathToFileURL(codexPath).href.replaceAll("'", "''");
  // UNION deduplicates resumed handles and stops cycles in the spawn graph.
  const query = `ATTACH '${codex}?mode=ro' AS codex;
    WITH RECURSIVE family(session, workspace, thread) AS (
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
      t.rollout_path AS path, t.updated_at AS updated
    FROM family f JOIN codex.threads t ON t.id=f.thread
    LEFT JOIN codex.thread_spawn_edges e ON e.child_thread_id=f.thread
    ORDER BY t.created_at, t.id;`;
  return sql(db, query);
}
export async function sql(db, query) {
  const { stdout } = await run(
    "/usr/bin/sqlite3",
    ["-readonly", "-json", db, query],
    { timeout: 2500, maxBuffer: 4194304 },
  );
  return JSON.parse(stdout.trim() || "[]");
}

const loadDsh = dshReader(async () => {
  const db = orcaRoot + "agent-session-domain.db";
  const orchestration = pathToFileURL(
    orcaRoot + "orchestration.db",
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
      `ATTACH '${orchestration}?mode=ro' AS orch;
 SELECT links.*, (SELECT creator_orca_session_id FROM orch.dispatch_contexts
 WHERE assignee_orca_session_id=links.session ORDER BY dispatched_at DESC LIMIT 1) AS coordinator
 FROM (${query}) links`,
    );
  } catch {
    // Older installations can lack the orchestration database.
    return sql(db, query);
  }
});

export async function loadUsage() {
  let failure;
  const [codex, dsh] = await Promise.all([
    readUsage().catch((error) => {
      failure = { source: "codex-db", error };
      return null;
    }),
    loadDsh(),
  ]);
  return {
    rows: [...(codex ?? []), ...dsh.rows],
    failure: failure ?? dsh.failure,
    missing: dsh.missing + Number(!codex),
  };
}

export function addUsage(target, row, tokens) {
  target.tokens = (target.tokens ?? 0) + tokens;
  const provider = row.provider ?? "Codex",
    model = row.model || "未知模型";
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
// Count failed refreshes, not attempts. Keep diagnostics independent of the ledger.
export function usageRefresh(storage) {
  let failed = false;
  return async (read) => {
    let entry,
      value,
      success = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      value = undefined;
      let source = "usage",
        failure;
      try {
        value = await read((stage) => {
          source = stage;
        });
        if (!value.missing) {
          success = true;
          break;
        }
        failure = value.failure ?? { source, error: { code: "INCOMPLETE" } };
      } catch (error) {
        failure = { source, error };
      }
      const error = failure.error;
      const code = error?.killed
        ? "TIMEOUT"
        : error?.stderr?.includes("database is locked")
          ? "SQLITE_BUSY"
          : (error?.code ?? error?.name);
      entry = {
        time: new Date().toISOString(),
        source: failure.source,
        code: /^[A-Za-z0-9_-]{1,64}$/.test(String(code ?? ""))
          ? String(code)
          : "UNKNOWN",
      };
      if (!attempt) await delay(200);
    }
    if (entry) {
      try {
        await storage.set("tokenError", entry);
      } catch {
        console.warn("Token diagnostic", entry);
      }
    }
    const warn = failed && !success;
    failed = !success;
    return { value, warn };
  };
}

export function usageTracker(storage, load = loadUsage) {
  const refresh = usageRefresh(storage);
  let agents = new Map(),
    ledger,
    dirty = false;
  return async function update(projects, sessions, bots = { items: [] }) {
    const { warn, value } = await refresh(async (stage) => {
      stage("cache-read");
      if (!ledger) {
        const saved = (await storage.get("tokenUsage")) ?? [];
        if (!Array.isArray(saved) || !saved.every(valid))
          throw Error("无效用量缓存");
        ledger = new Map(saved.map((r) => [r.thread, r]));
      }
      stage("usage");
      const data = await load();
      const rows = Array.isArray(data) ? data : data.rows;
      stage("validation");
      if (!Array.isArray(rows) || !rows.every(valid))
        throw Error("无效用量数据");
      const details = new Map();
      for (const row of rows) {
        const prev = ledger.get(row.thread);
        if (
          prev &&
          prev.tokens >= row.tokens &&
          prev.workspace === row.workspace &&
          prev.session === row.session &&
          prev.model === (row.model ?? null) &&
          prev.provider === (row.provider ?? "Codex") &&
          prev.coordinator === (row.coordinator ?? null)
        )
          continue;
        ledger.set(row.thread, {
          thread: row.thread,
          model: row.model ?? null,
          provider: row.provider ?? "Codex",
          coordinator: row.coordinator ?? null,
          session: row.session,
          workspace: row.workspace,
          tokens: Math.max(prev?.tokens ?? 0, row.tokens),
        });
        dirty = true;
      }
      // Names and lifecycle state are display-only, separate from the usage ledger.
      for (const row of rows) {
        if (!row.state) continue;
        const list = details.get(row.session) ?? [];
        list.push({
          name:
            (typeof row.nickname === "string" && row.nickname.trim()) ||
            "子智能体 " + (list.length + 1),
          state: row.state,
          tokens: ledger.get(row.thread).tokens,
          ...(row.model ? { model: row.model } : {}),
        });
        details.set(row.session, list);
      }
      agents = details;
      if (dirty) {
        stage("cache-write");
        await storage.set("tokenUsage", [...ledger.values()]);
        dirty = false;
      }
      return data;
    });
    const warning = !warn
      ? ""
      : value?.missing
        ? "部分 Token 来源读取失败，仅显示已知用量"
        : "Token 统计更新失败，仅显示已知用量";
    const totals = new Map(),
      chats = new Map();
    function include(map, key, row) {
      if (!map.has(key)) map.set(key, {});
      addUsage(map.get(key), row, row.tokens);
    }
    const botSessions = new Set(bots.items.map((t) => sessions.get(t)));
    for (const r of ledger?.values() ?? []) {
      if (botSessions.has(r.session) || botSessions.has(r.coordinator))
        addUsage(bots, r, r.tokens);
      include(totals, r.workspace, r);
      include(chats, r.session, r);
      if (r.coordinator && r.coordinator !== r.session)
        include(chats, r.coordinator, r);
    }
    for (const p of projects) {
      for (const w of p.items) {
        Object.assign(w, totals.get(w.key) ?? { tokens: null });
        for (const part of w.parts ?? []) addUsage(p, part, part.tokens);
      }
    }
    for (const [t, session] of sessions) {
      Object.assign(t, chats.get(session) ?? { tokens: null });
      if (agents.has(session)) t.agents = agents.get(session);
    }
    return warning;
  };
}

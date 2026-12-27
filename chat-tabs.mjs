import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { paths } from "./platform.mjs";
import { sql } from "./usage.mjs";

// Keep retries local to read-only chat state. Never retry a navigation action.
async function readState(db, query) {
  const delays = [50, 100, 250];
  for (let attempt = 0; ; attempt++) {
    try {
      return await sql(db, query);
    } catch (error) {
      // SQLite primary codes: BUSY, LOCKED, CANTOPEN. macOS uses the sqlite3 CLI.
      const primary = error.errcode & 255;
      const cannotOpen = primary === 14 || /^SQLITE_CANTOPEN/.test(error.code) ||
        /unable to open database/i.test(error.stderr ?? "");
      const busy = primary === 5 || primary === 6 || /^SQLITE_(BUSY|LOCKED)/.test(error.code) ||
        /database (?:table |schema )?is (?:locked|busy)/i.test(error.stderr ?? "");
      if (attempt >= (cannotOpen ? delays.length : busy ? 2 : 0)) throw error;
      await delay(delays[attempt]);
    }
  }
}

async function profileDatabase() {
  const { activeProfileId } = JSON.parse(await readFile(join(paths.profile, "orca-profile-index.json"), "utf8"));
  if (typeof activeProfileId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(activeProfileId))
    throw Error("Orca 配置标识无效");
  return join(paths.profile, "profiles", activeProfileId, "profile-state.db");
}

export async function readAcknowledgements() {
  const [row] = await readState(await profileDatabase(), `
    SELECT json_extract(payload, '$.acknowledgedAgentsByPaneKey') AS marks
    FROM profile_state_documents
    WHERE domain='ui' AND json_type(payload, '$.acknowledgedAgentsByPaneKey')='object'`);
  if (!row) throw Error("Orca 已读记录不可用");
  const marks = new Map(Object.entries(JSON.parse(row.marks)));
  for (const timestamp of marks.values())
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw Error("Orca 已读时间无效");
  return marks;
}

// The unpartitioned workspaceSession document can be several days behind.
// Read only the selected tab of each active group, not the layout payloads.
async function readSelections() {
  const db = await profileDatabase();
  return readState(db, `WITH parts AS (
    SELECT json_extract(part_key, '$[0]') AS kind,
           json_extract(part_key, '$[1]') AS workspace, payload
    FROM profile_state_document_parts
    WHERE domain='workspaceSession'
      AND json_extract(part_key, '$[0]') IN ('activeGroupIdByWorktree','tabGroups')
  )
  SELECT a.workspace, json_extract(g.value,'$.activeTabId') AS tab
  FROM parts a JOIN parts b ON b.workspace=a.workspace, json_each(b.payload) g
  WHERE a.kind='activeGroupIdByWorktree' AND b.kind='tabGroups'
    AND json_extract(g.value,'$.id')=json_extract(a.payload,'$')`);
}

function readTabIds(db = paths.sessions) {
  return readState(db, "SELECT tab_id AS tab, session_id AS session FROM agent_session_tabs");
}

function validId(value) {
  return typeof value === "string" && value.length > 0;
}

// A CLI pane key carries the tab ID before its leaf suffix. Never use an
// arbitrary pane key as a target for a tab action.
function desktopTab(agent, ids) {
  const session = agent.orcaSessionId;
  const pane = agent.paneKey;
  const matches = ids.get(session);
  if (!pane && matches?.length === 1) return matches[0];
  const candidates = matches ?? ["structured-agent-session-" + session, "agent-session:" + session];
  return candidates.find(id => typeof pane === "string" && pane.startsWith(id + ":"));
}

export function coversHost(inventory, host = "local") {
  return inventory.complete && !inventory.omitted?.includes(host) &&
    (!inventory.hosts || inventory.hosts.includes(host));
}

export function chatInventory(local, now = Date.now) {
  let selection;

  function remember(worktree, tab, session) {
    selection = { worktree, tab, session, until: now() + 2000 };
  }

  async function read(listAgents, options) {
    const [result, rows, groups] = await Promise.all([
      listAgents(), local ? readTabIds().catch(() => null) : [],
      local ? readSelections().catch(() => null) : [],
    ]);
    if (!Array.isArray(result?.agents) || result.truncated !== false)
      throw Error("Orca 聊天列表不完整");
    const omitted = result.hostScope?.omittedHostIds ?? [];
    const hosts = result.hostScope?.hostIds;
    if (!Array.isArray(omitted) || !omitted.every(validId) ||
        (hosts !== undefined && (!Array.isArray(hosts) || !hosts.every(validId))))
      throw Error("Orca 聊天列表不完整");
    const ids = new Map();
    for (const { session, tab } of rows ?? []) {
      if (!validId(session) || !validId(tab)) continue;
      if (!ids.has(session)) ids.set(session, []);
      ids.get(session).push(tab);
    }
    const active = new Map((groups ?? []).map(g => [g.workspace, g.tab]));
    const frames = new Map();
    const seen = new Set();
    for (const agent of result.agents) {
      if (agent?.kind === "terminal") continue;
      if (agent?.kind !== "chat" || !validId(agent.worktreeId) || !validId(agent.orcaSessionId))
        throw Error("Orca 聊天记录无效");
      const worktree = agent.worktreeId;
      const desktopId = desktopTab(agent, ids);
      // Orca persists the desktop ID, but tab actions and their replies use
      // the session reference. Translate only the verified session's own ID.
      const id = desktopId === "structured-agent-session-" + agent.orcaSessionId
        ? "agent-session:" + agent.orcaSessionId : desktopId;
      if (!id || seen.has(id)) throw Error("无法识别聊天标签");
      seen.add(id);
      if (!frames.has(worktree))
        frames.set(worktree, { worktree, activeTabId: active.get(worktree), tabs: [] });
      const frame = frames.get(worktree);
      if (active.get(worktree) === desktopId) frame.activeTabId = id;
      frame.tabs.push({
        id, type: "agent-session", sessionId: agent.orcaSessionId,
        title: typeof agent.title === "string" ? agent.title : "",
        agentState: agent.state, hostId: agent.hostId,
      });
    }
    // Acknowledged navigation wins briefly over the previous persisted group.
    // Only a still-open tab can be selected. Reconcile on the next poll.
    if (options?.verifyAfterOpen) selection = undefined;
    if (selection) {
      const { worktree, tab, session, until } = selection;
      if (local && now() >= until) selection = undefined;
      else for (const frame of frames.values()) {
        if (worktree && frame.worktree !== worktree) continue;
        const target = frame.tabs.find(t => tab ? t.id === tab : t.sessionId === session);
        if (!target) continue;
        frame.activeTabId = target.id;
        break;
      }
    }
    return {
      snapshots: [...frames.values()], complete: true,
      omitted, hosts,
      tabIdsUnavailable: !rows,
      layoutUnavailable: !groups,
    };
  }
  return { read, remember };
}

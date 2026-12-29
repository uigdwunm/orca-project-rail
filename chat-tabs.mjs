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
function desktopTab(agent, ids, storedTabs) {
  const session = agent.orcaSessionId;
  const pane = agent.paneKey;
  const matches = ids.get(session);
  if (!pane && matches?.length === 1) return matches[0];
  if (typeof pane !== "string") return;
  const stored = matches?.find(id => pane.startsWith(id + ":"));
  if (stored) return stored;
  // A live pane can replace an older opaque tab for the same session.
  // Only accept its own native IDs, never one registered to another session.
  const desktop = "structured-agent-session-" + session;
  const native = "agent-session:" + session;
  if (storedTabs.has(native) && !matches?.includes(native)) return;
  return [desktop, native].find(id => !storedTabs.has(id) && pane.startsWith(id + ":"));
}

export function coversHost(inventory, host = "local") {
  return inventory.complete && !inventory.omitted?.includes(host) &&
    (!inventory.hosts || inventory.hosts.includes(host));
}

// Match CLI rows by workspace and session. Keep the tab list only for this
// read so we can also recognize open native chats before their first message.
function liveLayouts(result) {
  const layouts = new Map();
  if (!Array.isArray(result?.snapshots)) return layouts;
  for (const frame of result.snapshots) {
    const key = frame?.worktree;
    if (!validId(key)) continue;
    const duplicate = layouts.has(key);
    layouts.set(key, null);
    if (duplicate || !Array.isArray(frame.tabs)) continue;
    const ids = new Map(), sessions = new Map();
    for (const tab of frame.tabs) {
      if (!validId(tab?.id)) continue;
      const session = tab.type === "agent-session" && validId(tab.sessionId) ? tab.sessionId : null;
      ids.set(tab.id, ids.has(tab.id) ? null : session);
      if (session) sessions.set(session, sessions.has(session) ? null : tab.id);
    }
    const active = frame.activeTabId;
    if (active !== null && (!validId(active) || !ids.has(active))) continue;
    layouts.set(key, { active, sessions, ids, tabs: frame.tabs });
  }
  return layouts;
}

export function chatInventory(local, now = Date.now, report) {
  let selection;
  const runtimeOnly = new Map();

  function remember(worktree, tab, session) {
    selection = { worktree, tab, session, until: now() + 2000 };
  }

  async function read(listAgents, options, listTabs) {
    let liveFailed = false;
    const [result, runtime] = await Promise.all([
      listAgents(), local && listTabs ? listTabs().catch(error => {
        liveFailed = true;
        report?.("live", "failed", error);
        return null;
      }) : null,
    ]);
    if (!Array.isArray(result?.agents) || result.truncated !== false)
      throw Error("Orca 聊天列表不完整");
    const omitted = result.hostScope?.omittedHostIds ?? [];
    const hosts = result.hostScope?.hostIds;
    if (!Array.isArray(omitted) || !omitted.every(validId) ||
        (hosts !== undefined && (!Array.isArray(hosts) || !hosts.every(validId))))
      throw Error("Orca 聊天列表不完整");
    const layouts = liveLayouts(runtime);
    const isLocal = a => local && (!a.hostId || a.hostId === "local");
    const layoutFor = a => isLocal(a) ? layouts.get(a.worktreeId) : undefined;
    const chats = result.agents.filter(a => a?.kind === "chat");
    const needIds = local && chats.some(a => !layoutFor(a)?.sessions.has(a.orcaSessionId));
    const needLayout = local && chats.some(a => !layoutFor(a));
    if (local && listTabs && !liveFailed) {
      const invalid = !Array.isArray(runtime?.snapshots) ||
        layouts.size !== runtime.snapshots.length || [...layouts.values()].includes(null);
      const partial = chats.some(a => isLocal(a) && !layoutFor(a)?.sessions.has(a.orcaSessionId));
      report?.("live", invalid ? "format" : partial ? "partial" : "ok");
    }
    const [rows, groups] = await Promise.all([
      needIds ? readTabIds().catch(() => null) : [],
      needLayout ? readSelections().catch(() => null) : [],
    ]);
    if (local) report?.("saved", !rows && !groups ? "both" : !rows ? "ids" : !groups ? "layout" :
      needIds || needLayout ? "sqlite" : "unused");
    const ids = new Map();
    const storedTabs = new Set();
    for (const { session, tab } of rows ?? []) {
      if (!validId(session) || !validId(tab)) continue;
      if (!ids.has(session)) ids.set(session, []);
      ids.get(session).push(tab);
      storedTabs.add(tab);
    }
    const active = new Map((groups ?? []).map(g => [g.workspace, g.tab]));
    const frames = new Map();
    const seen = new Map();
    const sessions = new Map();
    let skipped = 0, unassigned = false;
    function frameFor(worktree) {
      if (!frames.has(worktree))
        frames.set(worktree, { worktree, activeTabId: active.get(worktree), tabs: [] });
      return frames.get(worktree);
    }
    function isolate(tab, reason) {
      tab.id = null;
      tab.tabError = reason;
    }
    const listed = new Set(chats.map(a => a.orcaSessionId));
    const agents = [...result.agents];
    for (const [worktree, layout] of layouts) {
      if (!layout) continue;
      for (const tab of layout.tabs) {
        const session = tab?.sessionId;
        if (tab?.type !== "agent-session" || !validId(session) || listed.has(session) ||
            tab.id !== "agent-session:" + session || layout.sessions.get(session) !== tab.id ||
            layout.ids.get(tab.id) !== session) continue;
        agents.push({
          kind: "chat", worktreeId: worktree, orcaSessionId: session,
          title: tab.title, state: "idle", hostId: "local",
        });
        runtimeOnly.set(session, worktree);
      }
    }
    // A failed layout read cannot confirm that a CLI-invisible chat closed.
    for (const [session, worktree] of runtimeOnly) {
      const layout = layouts.get(worktree);
      if (listed.has(session) || (layout && !layout.sessions.has(session)) ||
          (Array.isArray(runtime?.snapshots) && !layouts.has(worktree))) runtimeOnly.delete(session);
      else if (!layout) frameFor(worktree).missingIdentity = true;
    }
    for (const agent of agents) {
      if (agent?.kind === "terminal") continue;
      if (agent?.kind !== "chat" || !validId(agent.worktreeId) || !validId(agent.orcaSessionId)) {
        skipped++;
        if (validId(agent?.worktreeId)) frameFor(agent.worktreeId).missingIdentity = true;
        else unassigned = true;
        continue;
      }
      const worktree = agent.worktreeId;
      const layout = layoutFor(agent);
      const session = agent.orcaSessionId;
      const live = layout?.sessions.has(session);
      const desktopId = live ? layout.sessions.get(session) : desktopTab(agent, ids, storedTabs);
      // Orca persists the desktop ID, but tab actions and their replies use
      // the session reference. Translate only the verified session's own ID.
      const id = !live && desktopId === "structured-agent-session-" + session
        ? "agent-session:" + session : desktopId;
      const frame = frameFor(worktree);
      if (layout) {
        frame.activeTabId = layout.active;
        frame.liveLayout = true;
      }
      const tab = {
        id, type: "agent-session", sessionId: agent.orcaSessionId,
        title: typeof agent.title === "string" ? agent.title : "",
        agentState: agent.state, hostId: agent.hostId,
      };
      if (live && !id) isolate(tab, "duplicateSession");
      else if (live && layout.ids.get(id) !== session) isolate(tab, "duplicateTab");
      else if (layout && layout.ids.has(id) && layout.ids.get(id) !== session) isolate(tab, "unmatchedTab");
      else if (live && id.startsWith("agent-session:") && id !== "agent-session:" + session)
        isolate(tab, "unmatchedTab");
      else if (!id) isolate(tab, agent.paneKey ? "unmatchedTab" : "missingPane");
      else if (seen.has(id)) {
        isolate(seen.get(id), "duplicateTab");
        isolate(tab, "duplicateTab");
      } else {
        seen.set(id, tab);
        // A saved UUID and the CLI's native reference can identify the same session.
        const saved = ids.get(session);
        if (!layout && (active.get(worktree) === desktopId ||
            (isLocal(agent) && saved?.length === 1 && saved[0] === active.get(worktree))))
          frame.activeTabId = id;
      }
      // A repeated session in one workspace needs only one placeholder.
      const key = JSON.stringify([worktree, tab.sessionId]);
      const previous = sessions.get(key);
      if (previous) {
        isolate(previous, "duplicateSession");
        continue;
      }
      sessions.set(key, tab);
      frame.tabs.push(tab);
    }
    // Acknowledged navigation wins briefly over the previous persisted group.
    // Only a still-open tab can be selected. Reconcile on the next poll.
    if (options?.verifyAfterOpen) selection = undefined;
    if (selection) {
      const { worktree, tab, session, until } = selection;
      if (local && now() >= until) selection = undefined;
      else for (const frame of frames.values()) {
        if (frame.liveLayout || (worktree && frame.worktree !== worktree)) continue;
        const target = frame.tabs.find(t => tab ? t.id === tab : t.sessionId === session);
        if (!target?.id) continue;
        frame.activeTabId = target.id;
        break;
      }
    }
    return {
      snapshots: [...frames.values()], complete: true,
      omitted, hosts, ...(skipped && { skipped, unassigned }),
      tabIdsUnavailable: !rows,
      layoutUnavailable: !groups,
    };
  }
  return { read, remember };
}

import { setTimeout as delay } from "node:timers/promises";
import { coversHost } from "./chat-tabs.mjs";
import { applyActiveTasks } from "./metrics.mjs";
import { paths } from "./platform.mjs";
import { listHosts } from "./runtime.mjs";
import { addUsage, sql } from "./usage.mjs";

function isMonitoring(status) {
  return status?.state === "monitoring" ||
    (status?.state === "working" && status.workingMode === "monitoring");
}

export function needsAttention(state) {
  return state === "fail" || state === "interrupted" || state === "unknownResult";
}

function endState(status) {
  if (status?.state === "failed") return "fail";
  if (status?.state === "interrupted") return "interrupted";
  if (status?.state !== "done" && !isMonitoring(status)) return;
  // Orca also sets interrupted on cancellation. Prefer the explicit verdict.
  switch (status.mainAgent?.outcome) {
    case "failure":
    case "failed": return "fail";
    case "interruption": return "interrupted";
    case "unconfirmed": return "unknownResult";
    case "cancellation": return "cancelled";
    case "superseded": return "superseded";
    case undefined: if (status.interrupted === true) return "interrupted";
  }
}

export function stateOf(status, ack, unread) {
  const { state, mainAgent } = status || {};
  const ended = endState(status);
  if (ended) return ended;
  if (["blocked", "waiting", "permission", "unconfirmed"].includes(state))
    return "wait";
  if (isMonitoring(status)) return "monitoring";
  if (state === "working") return "run";
  if (state !== "done") return "idle";
  if (typeof unread === "boolean") return unread ? "new" : "read";
  return (mainAgent?.stateStartedAt ?? status.updatedAt) > (ack || 0)
    ? "new"
    : "read";
}

const childStates = new Set(["working", "monitoring", "waiting", "blocked", "idle", "done"]);
function nativeSubagents(status) {
  const children = Array.isArray(status?.children) ? status.children : [];
  const summaries = Array.isArray(status?.subagents) ? status.subagents : [];
  if (!children.length && !summaries.length) return;
  const agents = new Map();
  const text = v => typeof v === "string" ? v.trim() : "";
  function add(entry, rawId, startedAt, settled) {
    // Orca prefixes Codex IDs in the summary but not in the child record.
    const id = text(rawId).replace(/^codex-agent:/, "");
    if (!id || agents.has(id)) return;
    let state = "unverifiable";
    if (settled) {
      state = ["failed", "cancelled"].includes(entry.outcome) ? entry.outcome : "done";
    } else if (status.subagentObservation === "live" && childStates.has(entry.state)) {
      state = entry.state;
    }
    // Descriptions, operations and last messages can contain private task text.
    const model = text(entry.model), type = text(entry.agentType);
    const name = text(entry.name) || type || null;
    agents.set(id, {
      name, state, tokens: null,
      ...(type && name !== type && { type }),
      ...(model && { model }),
      ...(Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= 8.64e15 && { startedAt }),
    });
  }
  for (const child of children) {
    if (child?.kind !== "agent" || !["live", "settled"].includes(child.membership)) continue;
    add(child, text(child.providerId) || child.id, child.firstObservedAt, child.membership === "settled");
  }
  for (const summary of summaries) {
    if (summary) add(summary, summary.id, summary.startedAt, false);
  }
  if (agents.size) return agents;
}

export async function readDispatches(db = paths.orchestration) {
  const rows = await sql(db, `
    SELECT creator_orca_session_id AS session, count(DISTINCT task_id) AS total, NULL AS parent
    FROM dispatch_contexts
    WHERE creator_orca_session_id IS NOT NULL
      AND status = 'dispatched' AND completed_at IS NULL
    GROUP BY creator_orca_session_id
    UNION ALL
    SELECT assignee_orca_session_id, NULL, creator_orca_session_id
    FROM dispatch_contexts
    WHERE rowid IN (
      SELECT max(rowid) FROM dispatch_contexts
      WHERE assignee_orca_session_id IS NOT NULL
      GROUP BY assignee_orca_session_id
    ) AND creator_orca_session_id IS NOT NULL AND creator_orca_session_id <> assignee_orca_session_id`);
  const counts = new Map(), parents = new Map();
  for (const { session, total, parent } of rows) {
    if (parent) parents.set(session, parent);
    else counts.set(session, total);
  }
  return { counts, parents };
}

export function hostNames(hosts) {
  const names = new Map();
  for (const { kind, id, name } of hosts) {
    const prefix = kind === "ssh" ? "ssh:" : kind === "environment" ? "runtime:" : null;
    if (prefix && id && typeof name === "string" && name.trim())
      names.set(prefix + encodeURIComponent(id), name.trim());
  }
  const seen = new Set(), duplicates = new Set();
  for (const name of names.values()) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  for (const [id, name] of names)
    if (duplicates.has(name)) names.set(id, name + " · " + id);
  return names;
}

// Orca's "No project" folders are not repositories. A normal project named
// Home, a Bot Home and the floating workspace all have different identities.
function threadHome(w) {
  return !w.bot && w.worktreeId.startsWith("folder:") &&
    /^folder-workspace:thread-home-.+/.test(w.repoId);
}

export function makeReader(call, {
  now = Date.now,
  windows,
  usage,
  trackRecent,
  monitor,
  loadTasks,
  background,
  getHosts = listHosts,
  paired,
  metrics,
  changed,
} = {}) {
  let catalog, names = new Map(), checkedHosts, loadingHosts;
  let hostsKnown = !paired || !getHosts;

  async function refreshHosts() {
    try {
      names = hostNames(await getHosts());
      hostsKnown = true;
      changed?.();
    } catch (error) {
      console.warn("主机名读取失败，沿用缓存或主机 ID", error.code || error.name);
    } finally {
      checkedHosts = now();
      loadingHosts = null;
    }
  }

  let tasks, checkedTasks;
  async function dispatches(force) {
    if (!loadTasks) return;
    const time = now();
    if (!force && tasks && time >= checkedTasks && time - checkedTasks < 4500) return tasks;
    tasks = await loadTasks().catch(() => null);
    checkedTasks = time;
    return tasks;
  }

  async function loadProjects() {
    const { repos } = await call("repo.list", {});
    catalog = {
      checked: now(),
      checkedIds: new Set(repos.map((r) => r.id)),
      hiddenProjectIds: repos.filter(r => r.hidden || r.hiddenFromSidebar).map(r => r.id),
      projects: repos
        .filter((r) => !r.hidden && !r.hiddenFromSidebar)
        .sort((a, b) => a.addedAt - b.addedAt)
        .map((r) => {
          const host = r.executionHostId?.trim() ||
            (r.connectionId ? "ssh:" + encodeURIComponent(r.connectionId) : "local");
          return { key: r.id, name: r.displayName, ...(host !== "local" && { host }) };
        }),
    };
  }
  return async function read({ structure = false, events = [], resume = false, poll = false, navigation = false, pairedSnapshot = false, exportStats = false } = {}) {
    // worktree.ps also carries active workspace, activity order and per-pane unread.
    const reload = structure || !catalog || now() - catalog.checked >= (navigation ? 6000 : 60000);
    // Only a shortcut can reuse the single-window result. Other reads
    // finishing after it invalidate the hint, including follow-up lookups.
    let mainOnly = false;
    const sources = [
      call("worktree.ps", {}),
      call("chat.inventory"),
      dispatches(navigation || structure || resume),
    ];
    if (reload) sources.push(loadProjects());
    const reads = navigation && windows
      ? sources.map(source => Promise.resolve(source).finally(() => { mainOnly = false; }))
      : sources;
    const [view, { worktrees, truncated, hostScope }, inventory, tasks] = await Promise.all([
      windows?.currentView(() => { mainOnly = true; }), ...reads,
    ]);
    if (!reload && worktrees.some(
      w => !w.isArchived && !w.bot && !threadHome(w) && !catalog.checkedIds.has(w.repoId),
    )) {
      mainOnly = false;
      await loadProjects();
    }
    const projects = catalog.projects.map((p) => ({ ...p, items: [] }));
    const bots = { key: "bots", name: "Bots", items: [] };
    const botProject = { key: bots.key, items: [] };
    const byProject = new Map(projects.map((p) => [p.key, p]));
    const { snapshots } = inventory;
    const byWorkspace = new Map(snapshots.map((s) => [s.worktree, s]));
    const titles = new Map();
    if (tasks?.parents?.size)
      for (const snapshot of snapshots)
        for (const tab of snapshot.tabs || [])
          if (tab.sessionId) titles.set(tab.sessionId, tab.title);
    let acknowledgements, remoteReadWarning = false;
    const targets = [];
    const childRows = new Map();
    const incompleteWorkspaces = new Set();
    const omitted = hostScope?.omittedHostIds ?? [];
    let warning = truncated ? "工作区列表被截断" : "";
    if (inventory.skipped)
      warning = [warning, `有 ${inventory.skipped} 条聊天记录缺少有效身份，已跳过`].filter(Boolean).join(" · ");
    if (inventory.tabIdsUnavailable)
      warning = [warning, "聊天标签 ID 暂不可用"].filter(Boolean).join(" · ");
    if (inventory.layoutUnavailable)
      warning = [warning, "聊天标签布局暂不可用"].filter(Boolean).join(" · ");
    if (tasks === null)
      warning = [warning, "子任务状态读取失败，沿用原生对话状态"].filter(Boolean).join(" · ");
    for (const w of worktrees) {
      if (w.isArchived) continue;
      let p = byProject.get(w.repoId);
      const bot = typeof w.bot === "string" && w.bot.trim();
      if (!p && threadHome(w) && !catalog.hiddenProjectIds.includes(w.repoId)) {
        p = { key: w.repoId, unassigned: true, items: [] };
        projects.push(p);
        byProject.set(p.key, p);
      }
      if (!bot && !p) {
        // Folder workspaces may have an ID that repo.list never returns.
        catalog.checkedIds.add(w.repoId);
        continue;
      }
      if (exportStats && (p?.host || (w.hostId && w.hostId !== "local"))) continue;
      if (p && !p.host && w.hostId && w.hostId !== "local") p.host = w.hostId;
      const remoteHost = w.hostId && w.hostId !== "local" ? w.hostId : p?.host;
      const s = byWorkspace.get(w.worktreeId);
      const focused = view?.activeWorkspace;
      const active = focused ? focused.hostId === (remoteHost || "local") &&
        focused.workspaceKey === w.worktreeId : w.isActive;
      const split = active && view?.split;
      const group = {
        key: w.worktreeId,
        ...(remoteHost && { hostId: remoteHost }),
        name: bot || w.displayName || w.branch || p.name,
        active,
        items: [],
      };
      (bot ? botProject : p).items.push(group);
      // A missing frame does not confirm that all native tabs closed.
      const covered = coversHost(inventory, w.hostId ?? remoteHost ?? "local") &&
        !w.agents.some(a => a.paneKey?.startsWith("structured-agent-session-") &&
          !s?.tabs.some(t => a.paneKey.startsWith("structured-agent-session-" + t.sessionId + ":")));
      const tabs = Array.isArray(s?.tabs) ? s.tabs : covered ? [] : null;
      if (!tabs || inventory.unassigned || s?.missingIdentity || (inventory.complete && !covered)) {
        group.tabsMissing = true;
        incompleteWorkspaces.add(w.worktreeId);
      }
      const chats = (tabs ?? []).filter(
        (t) => t.type === "agent-session" && t.sessionId,
      );
      if (background && bot && w.botHome && !remoteHost) {
        const warn = (readError, saveWarning) => {
          if (readError) incompleteWorkspaces.add(w.worktreeId);
          warning = [
            warning,
            readError && (readError.code === "bot_owner_unresolved"
              ? bot + " · 无法唯一识别 Bot，请刷新"
              : bot + " 后台对话刷新失败（" + (readError.code || "本地记录") + "）"),
            saveWarning && bot + " · " + saveWarning,
          ].filter(Boolean).join(" · ");
        };
        try {
          const rows = background.list(w, chats, events, resume, warn, { navigation, poll });
          if (rows?.then) mainOnly = false;
          chats.push(...await rows);
        } catch (error) {
          warn(error);
        }
      }
      for (const t of chats) {
        // Background rows already carry the matched agent or the event fallback.
        const a = t.background ? t.chatStatus : w.agents.find((a) =>
          a.paneKey?.startsWith("structured-agent-session-" + t.sessionId + ":"),
        );
        const status = t.chatStatus ?? a ?? { state: t.agentState };
        const parent = !remoteHost && tasks?.parents?.get(t.sessionId);
        let unread = parent ? false : t.background ? true : a?.activity?.unread;
        // Orca suppresses automatic unread while the overall agent is still working.
        // A completed main reply can still be newer than the local read mark.
        if (unread === false && !parent && !pairedSnapshot && !remoteHost &&
            status?.state === "working" && status.workingMode === "monitoring" &&
            status.mainAgent?.state === "done" && status.mainAgent.stateStartedAt > 0)
          unread = undefined;
        if ((status?.state === "done" || isMonitoring(status)) && typeof unread !== "boolean" && !endState(status)) {
          if (pairedSnapshot || remoteHost) {
            if (!remoteReadWarning)
              warning = [warning, "远程已读状态暂不可用"].filter(Boolean).join(" · ");
            remoteReadWarning = true;
            unread = false;
          } else {
            if (acknowledgements === undefined) {
              try {
                mainOnly = false;
                acknowledgements = await call("chat.acknowledgements");
              } catch {
                acknowledgements = null;
                warning = [warning, "本机已读状态暂不可用"].filter(Boolean).join(" · ");
              }
            }
            if (!acknowledgements) unread = false;
          }
        }
        const ack = acknowledgements?.get(a?.paneKey);
        const state = stateOf(status, ack, unread);
        const sortAt = t.background ? t.time : a?.activity?.sortAt;
        const row = {
          key: t.id,
          sessionId: t.sessionId,
          name: t.title || a?.conversationName || "",
          ...(t.tabError && { tabError: t.tabError }),
          active: !!(!t.tabError && (pairedSnapshot || active) && (split?.activeTabId
            ? split.activeTabId === t.id || split.activeTabId === "structured-agent-session-" + t.sessionId
            : s?.activeTabId === t.id)),
          state,
          stateStartedAt: [
            status?.stateStartedAt,
            status?.mainAgent?.stateStartedAt,
            a?.stateStartedAt,
          ].find((time) => Number.isFinite(time) && time > 0) ?? null,
          unread: state === "new" || (state === "monitoring" &&
            (unread ?? (status.mainAgent?.state === "done" &&
              status.mainAgent.stateStartedAt > (ack ?? 0)))),
          time: Number.isFinite(sortAt) && sortAt > 0 ? sortAt : 0,
        };
        if (t.hostId && (pairedSnapshot || t.hostId !== "local")) row.hostId = t.hostId;
        if (!navigation) {
          if (["claude", "muse", "opencode", "opencode2"].includes(a?.agentType))
            row.nativeUsage = true;
          const native = nativeSubagents(a ?? status);
          if (native) {
            row.agents = [...native.values()];
            childRows.set(row, native);
          }
        }
        // Keep response timing tied to the main turn, even while workers continue.
        if (parent) row.taskParent = titles.get(parent) || true;
        else if (!remoteHost) applyActiveTasks(row, tasks?.counts.get(t.sessionId));
        if (bot) {
          row.bot = bot;
          if (remoteHost) row.remoteHost = remoteHost;
          row.workspace = w.worktreeId;
          bots.items.push(row);
        }
        group.items.push(row);
        if (!remoteHost?.startsWith("runtime:") && !parent &&
            (row.active || ["run", "new", "monitoring"].includes(state) || needsAttention(state)))
          targets.push({
            row,
            session: t.sessionId,
            toolName: a?.toolName,
            state: ["read", "new"].includes(state) ? "done" : state,
            started: status?.mainAgent?.stateStartedAt ??
              status?.stateStartedAt ?? 0,
          });
        if (t.background) row.backgroundSession = t.sessionId;
      }
    }
    const hidden = [...catalog.hiddenProjectIds];
    if (getHosts && (paired || (!navigation && projects.some(p => p.host))) &&
        !loadingHosts && (checkedHosts == null || now() - checkedHosts >= 60000))
      loadingHosts = refreshHosts();
    // A shortcut may be the first read with no visible panel to warm the cache.
    const until = performance.now() + 400;
    function waitForHosts(pending) {
      mainOnly = false;
      return Promise.race([pending, delay(Math.max(1, until - performance.now()), null, { ref: false })]);
    }
    if (navigation && paired && loadingHosts && !hostsKnown) await waitForHosts(loadingHosts);
    // Some clients return only ["local"] with an empty omittedHostIds list.
    // Discover paired servers independently and query each uncovered host once.
    const missingHosts = new Set(omitted);
    if (paired) {
      const covered = new Set(hostScope?.hostIds);
      for (const w of worktrees) if (w.hostId) covered.add(w.hostId);
      for (const id of names.keys())
        if (id.startsWith("runtime:") && !covered.has(id)) missingHosts.add(id);
      const pending = paired.sync(missingHosts, names, resume || poll || (structure && !navigation));
      if (navigation && pending.length) await waitForHosts(Promise.all(pending));
    }
    const remote = paired?.merge(missingHosts, projects, botProject, bots, hidden, incompleteWorkspaces, view);
    const missing = remote?.missing ?? omitted.length;
    const layoutComplete = hostsKnown && !truncated && !missing;
    warning = [warning, missing ? "部分主机的工作区未返回" : "", ...(remote?.warnings ?? [])]
      .filter(Boolean).join(" · ");
    // Stable sort preserves source order for ties and missing activity.
    const byActivity = (a, b) => b.time - a.time;
    for (const p of projects)
      for (const w of p.items) w.items.sort(byActivity);
    bots.items.sort(byActivity);
    // Scope paired IDs before combining the rows. Keep the original projects
    // for host-specific usage and the original owners for navigation.
    const homes = pairedSnapshot || exportStats ? [] : projects.filter(p => p.unassigned);
    const sections = homes.length ? projects.filter(p => !p.unassigned) : projects;
    const unassigned = { key: "rail:unassigned", unassigned: true, items: [] };
    for (const p of homes) {
      for (const w of p.items) {
        w.ownerProject = p.key;
        if (p.host) w.host = names.get(p.host) || p.host;
        unassigned.items.push(w);
      }
    }
    if (trackRecent && !navigation) {
      try {
        const recentWarning = trackRecent([unassigned, botProject, ...sections], {
          incompleteWorkspaces, layoutComplete,
        });
        if (recentWarning) warning = [warning, recentWarning].filter(Boolean).join(" · ");
        const names = new Map(botProject.items.map((w) => [w.key, w.name]));
        bots.recent = botProject.recent.map((r) => ({
          ...r,
          bot: names.get(r.workspace),
        }));
      } catch (error) {
        warning = [
          warning,
          "最近关闭记录读写失败（" + (error.code || "本地存储") + "）",
        ]
          .filter(Boolean)
          .join(" · ");
      }
    }
    const result = { projects: sections, unassigned, bots, warning, layoutComplete };
    if (hidden.length) result.hiddenProjectIds = hidden;
    if (pairedSnapshot) result.botProject = botProject;
    if (navigation) {
      if (mainOnly) result.mainOnly = true;
      metrics?.apply(projects, bots, names, { navigation });
      return result;
    }
    if (exportStats) await usage?.refresh();
    if (usage) {
      const localBots = { items: bots.items.filter(t => !t.remoteHost) };
      const usageWarning = usage.apply(projects.filter(p => !p.host), localBots, childRows);
      if (localBots.parts) Object.assign(bots, { tokens: localBots.tokens, parts: localBots.parts });
      result.warning = [warning, usageWarning].filter(Boolean).join(" · ");
    }
    if (monitor) {
      const time = now();
      const pending = monitor.refresh(targets, time);
      if (exportStats) await pending;
      result.response = monitor.apply(targets, time);
    }
    if (metrics?.apply(projects, bots, names))
      result.warning = [result.warning, "部分远程统计不可用"].filter(Boolean).join(" · ");
    for (const p of homes)
      for (const part of p.parts ?? []) addUsage(unassigned, part, part.tokens);
    if (getHosts) for (const p of projects)
      if (p.host) p.host = names.get(p.host) || p.host;
    return result;
  };
}

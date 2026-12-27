import { metricsCommand, remoteMetrics } from "./metrics.mjs";
import { pairedServers } from "./paired.mjs";
import { createLayout } from "./layout.mjs";
import { backgroundChats } from "./bot-chats.mjs";
import { networkReader } from "./network.mjs";
import { responseMonitor } from "./response.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

import { recentHistory } from "./recent.mjs";
import { overviewReader } from "./overview.mjs";
import { paths } from "./platform.mjs";
import { loadUsage, sharedUsage, usageTracker, sql } from "./usage.mjs";

export function runtime(environment = null) {
  const { RuntimeClient } = createRequire(import.meta.url)(paths.client);
  const client = new RuntimeClient(paths.profile, environment ? 3500 : 8000, null, environment);
  return async (method, params = null, options) =>
    (await client.call(method, params, options)).result;
}

function isMonitoring(status) {
  return status?.state === "monitoring" ||
    (status?.state === "working" && status.workingMode === "monitoring");
}

export function stateOf(status, ack, unread) {
  const { state, mainAgent } = status || {};
  if (
    state === "failed" ||
    ["failure", "failed"].includes(mainAgent?.outcome) ||
    state === "interrupted"
  )
    return "fail";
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

async function listHosts() {
  const { stdout } = await promisify(execFile)(
    paths.cli, ["host", "list", "--json"], { timeout: 2500, windowsHide: true },
  );
  const hosts = JSON.parse(stdout).result?.hosts;
  if (!Array.isArray(hosts)) throw Error("主机列表格式无效");
  return hosts;
}

function hostNames(hosts) {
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

export function makeReader(call, {
  now = Date.now,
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

  async function refreshHosts() {
    try {
      names = hostNames(await getHosts());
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
    const reload = structure || !catalog || now() - catalog.checked >= 60000;
    const [{ worktrees, truncated, hostScope }, { snapshots }, tasks] = await Promise.all([
      call("worktree.ps", {}),
      call("session.tabs.listAll"),
      dispatches(navigation || structure || resume),
      reload ? loadProjects() : null,
    ]);
    if (
      !reload &&
      worktrees.some(
        (w) => !w.isArchived && !w.bot && !catalog.checkedIds.has(w.repoId),
      )
    )
      await loadProjects();
    const projects = catalog.projects.map((p) => ({ ...p, items: [] }));
    const bots = { key: "bots", name: "Bots", items: [] };
    const botProject = { key: bots.key, items: [] };
    const byProject = new Map(projects.map((p) => [p.key, p]));
    const byWorkspace = new Map(snapshots.map((s) => [s.worktree, s]));
    const titles = new Map();
    if (tasks?.parents?.size)
      for (const snapshot of snapshots)
        for (const tab of snapshot.tabs || [])
          if (tab.sessionId) titles.set(tab.sessionId, tab.title);
    let ui, unreadUnavailable = false;
    const targets = [];
    const incompleteWorkspaces = new Set();
    const omitted = hostScope?.omittedHostIds ?? [];
    let warning = truncated ? "工作区列表被截断" : "";
    if (tasks === null)
      warning = [warning, "子任务状态读取失败，沿用原生对话状态"].filter(Boolean).join(" · ");
    for (const w of worktrees) {
      if (w.isArchived) continue;
      const p = byProject.get(w.repoId);
      const bot = typeof w.bot === "string" && w.bot.trim();
      if (!bot && !p) {
        // Folder workspaces may have an ID that repo.list never returns.
        catalog.checkedIds.add(w.repoId);
        continue;
      }
      if (exportStats && (p?.host || (w.hostId && w.hostId !== "local"))) continue;
      if (p && !p.host && w.hostId && w.hostId !== "local") p.host = w.hostId;
      const remoteHost = w.hostId && w.hostId !== "local" ? w.hostId : p?.host;
      const s = byWorkspace.get(w.worktreeId);
      const group = {
        key: w.worktreeId,
        name: bot || w.displayName || w.branch || p.name,
        active: w.isActive,
        items: [],
      };
      (bot ? botProject : p).items.push(group);
      // A missing frame does not confirm that all native tabs closed.
      const tabs = Array.isArray(s?.tabs) ? s.tabs : null;
      if (!tabs) {
        group.tabsMissing = true;
        incompleteWorkspaces.add(w.worktreeId);
      }
      const chats = (tabs ?? []).filter(
        (t) => t.type === "agent-session" && t.sessionId,
      );
      if (background && bot && w.botHome) {
        const warn = (readError, saveWarning) => {
          if (readError) incompleteWorkspaces.add(w.worktreeId);
          warning = [
            warning,
            readError && bot + " 后台对话刷新失败（" + (readError.code || "本地记录") + "）",
            saveWarning && bot + " · " + saveWarning,
          ].filter(Boolean).join(" · ");
        };
        try {
          chats.push(...await background.list(w, chats, events, resume, warn, { navigation, poll }));
        } catch (error) {
          warn(error);
        }
      }
      for (const t of chats) {
        // Background rows already carry the matched agent or the event fallback.
        const a = t.background ? t.chatStatus : w.agents.find((a) =>
          a.paneKey?.startsWith("structured-agent-session-" + t.sessionId + ":"),
        );
        const status = t.chatStatus ?? a;
        const parent = !remoteHost && tasks?.parents?.get(t.sessionId);
        let unread = parent ? false : t.background ? true : a?.activity?.unread;
        if ((status?.state === "done" || isMonitoring(status)) && typeof unread !== "boolean") {
          try {
            ui ??= (await call("ui.get")).ui;
          } catch (error) {
            if (!pairedSnapshot) throw error;
            ui = {};
            unreadUnavailable = true;
            warning = [warning, "远程已读状态暂不可用"].filter(Boolean).join(" · ");
          }
          if (unreadUnavailable) unread = false;
        }
        const ack = ui?.acknowledgedAgentsByPaneKey?.[a?.paneKey];
        const state = stateOf(status, ack, unread);
        const sortAt = t.background ? t.time : a?.activity?.sortAt;
        const row = {
          key: t.id,
          sessionId: t.sessionId,
          name: t.title || a?.conversationName || "",
          active: !!(w.isActive && s?.activeTabId === t.id),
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
        // Keep response timing tied to the main turn, even while workers continue.
        const count = !remoteHost && tasks?.counts.get(t.sessionId);
        if (parent) row.taskParent = titles.get(parent) || true;
        else if (count && (state === "new" || state === "read")) {
          row.state = "run";
          row.activeTasks = count;
        }
        if (bot) {
          row.bot = bot;
          if (remoteHost) row.remoteHost = remoteHost;
          row.workspace = w.worktreeId;
          bots.items.push(row);
        }
        group.items.push(row);
        if (!remoteHost?.startsWith("runtime:") && !parent && (row.active || ["run", "new", "monitoring", "fail"].includes(state)))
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
    const hasServers = paired && omitted.some(id => id.startsWith("runtime:"));
    if (getHosts && (hasServers || (!navigation && projects.some(p => p.host))) &&
        !loadingHosts && (checkedHosts == null || now() - checkedHosts >= 60000))
      loadingHosts = refreshHosts();
    // A shortcut may be the first read with no visible panel to warm the cache.
    const until = performance.now() + 400;
    if (navigation && hasServers && loadingHosts && !names.size)
      await Promise.race([loadingHosts, delay(400, null, { ref: false })]);
    if (paired) {
      const pending = paired.sync(omitted, names, resume || poll || (structure && !navigation));
      if (navigation && pending.length)
        await Promise.race([Promise.all(pending), delay(Math.max(1, until - performance.now()), null, { ref: false })]);
    }
    const remote = paired?.merge(omitted, projects, botProject, bots, hidden, incompleteWorkspaces);
    const missing = remote?.missing ?? omitted.length;
    const layoutComplete = !truncated && !missing;
    warning = [warning, missing ? "部分主机的工作区未返回" : "", ...(remote?.warnings ?? [])]
      .filter(Boolean).join(" · ");
    // Stable sort preserves source order for ties and missing activity.
    const byActivity = (a, b) => b.time - a.time;
    for (const p of projects)
      for (const w of p.items) w.items.sort(byActivity);
    bots.items.sort(byActivity);
    if (trackRecent && !navigation) {
      try {
        const recentWarning = trackRecent([...projects, botProject], {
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
    const result = { projects, bots, warning, layoutComplete };
    if (hidden.length) result.hiddenProjectIds = hidden;
    if (pairedSnapshot) result.botProject = botProject;
    if (navigation) return result;
    if (exportStats) await usage?.refresh();
    if (usage) {
      const localBots = { items: bots.items.filter(t => !t.remoteHost) };
      const usageWarning = usage.apply(projects.filter(p => !p.host), localBots);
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
    if (getHosts) for (const p of projects)
      if (p.host) p.host = names.get(p.host) || p.host;
    return result;
  };
}

function navigationId(workspace, tab) {
  return JSON.stringify([workspace, tab]);
}

function navigationRows({ projects, bots }) {
  const rows = [];
  function add(project, workspace, chat) {
    rows.push({
      id: navigationId(workspace, chat.key),
      project, workspace, tab: chat.key, active: chat.active,
      priority: chat.taskParent ? 0 : chat.state === "wait" ? 1 : chat.state === "run" ? 3 : chat.unread ? 2 : 0,
      started: chat.stateStartedAt ?? Infinity,
    });
  }
  for (const chat of bots.items) add(bots.key, chat.workspace, chat);
  for (const p of projects)
    for (const w of p.items)
      for (const chat of w.items) add(p.key, w.key, chat);
  return rows;
}

function nextTarget(rows, index) {
  // Start after the active row so exact ties follow the sidebar cyclically.
  let best;
  for (let offset = 1; offset <= rows.length; offset++) {
    const row = rows[(index + offset) % rows.length];
    if (row.active || !row.priority) continue;
    if (!best || row.priority < best.priority ||
        (row.priority === best.priority && row.started < best.started))
      best = row;
  }
  return best;
}

// Orca loads installed workers from plugins/<pluginKey>/<contentHash>/.
// The worker API does not expose its own key. Never pick by list order.
export function railPluginKey(plugins, directory = import.meta.dirname) {
  const installed = directory.replaceAll("\\", "/").match(/\/plugins\/([^/]+)\/[a-f0-9]{64}$/);
  const matches = plugins.filter((plugin) =>
    plugin.status === "running" &&
    plugin.pluginKey === plugin.publisher + ".project-rail" &&
    (installed
      ? plugin.isDev === false && plugin.pluginKey === installed[1]
      : plugin.isDev === true && plugin.publisher === "local") &&
    plugin.panels?.some((panel) => panel.id === "rail")
  );
  if (matches.length !== 1) throw Error("无法唯一确定项目导航插件实例");
  return matches[0].pluginKey;
}

let disposeWorker;
export function deactivate() {
  return disposeWorker?.();
}

export default function activate(orca) {
  disposeWorker = register(orca, runtime(), loadUsage, readDispatches);
}

export function register(orca, call, load, loadTasks, { connect = runtime, getHosts = listHosts } = {}) {
  function reportStorageFailure(error) {
    const type = error.cause instanceof TypeError ? "TypeError"
      : error.cause instanceof RangeError ? "RangeError" : "Error";
    orca.log?.(error.message + "（" + type + "）");
  }
  const layout = createLayout(orca.storage, (_, error) => reportStorageFailure(error));
  const workerId = randomUUID();
  const accepted = new Set(), folds = new Map();
  let revision = 0, preferences;
  function sharedLayout(next, operation) {
    if (operation || next !== preferences) {
      preferences = next;
      revision++;
    }
    // A repeated explicit fold must also supersede temporary reveals after a missed post.
    if (operation && operation.type !== "move") {
      const project = JSON.stringify(["root", operation.projectId]);
      const token = operation.type === "setBotsFold" ? JSON.stringify(["sections", "bots"])
        : operation.type === "setProjectFold" ? project : JSON.stringify([project, operation.workspaceId]);
      folds.set(token, revision);
    }
    return { workerId, revision, preferences, folds: Object.fromEntries(folds) };
  }
  orca.panels.handle("layout", (operation) => {
    const operationId = operation?.operationId;
    if (typeof operationId !== "string" || !operationId.trim()) return { ok: false };
    if (accepted.has(operationId)) return { ok: true, operationId, ...sharedLayout(preferences) };
    const result = layout.dispatch(operation);
    if (!result.ok) return { ok: false, operationId, ...sharedLayout(preferences) };
    accepted.add(operationId);
    const ack = { ok: true, operationId, ...sharedLayout(result.preferences, operation) };
    void Promise.resolve().then(() => orca.panels.post("layoutChanged", ack))
      .catch(cause => reportStorageFailure(new Error("布局通知失败", { cause })));
    return ack;
  });
  void layout.initialize().catch(cause => reportStorageFailure(new Error("布局读取失败", { cause })));
  const sample = sharedUsage(load);
  const usage = load && usageTracker(sample);
  const localOverview = overviewReader(sample);
  const readStats = makeReader(call, {
    usage, monitor: responseMonitor(), loadTasks, getHosts: null,
  });
  orca.commands?.register("readRailMetrics", metricsCommand(localOverview, readStats));
  const background = orca.storage && backgroundChats(call, orca.storage, Date.now, () => {
    void Promise.resolve().then(() => orca.panels.post("botsChanged"))
      .catch(cause => reportStorageFailure(new Error("Bot 更新通知失败", { cause })));
  }, (_, error) => reportStorageFailure(error));
  const recent = orca.storage && recentHistory(orca.storage, (_, error) => reportStorageFailure(error));
  const changed = () => {
    void Promise.resolve().then(() => orca.panels.post("hostsChanged"))
      .catch(error => orca.log?.("Host refresh notification failed " + error.name));
  };
  const paired = pairedServers(connect, makeReader, changed);
  const metrics = remoteMetrics(connect, changed);
  let hostList, checked, loading;
  function hosts() {
    if (hostList && Date.now() - checked < 60000) return hostList;
    return loading ??= Promise.resolve().then(getHosts).then(list => {
      checked = Date.now();
      return hostList = list;
    }).finally(() => { loading = null; });
  }
  orca.panels.handle("overview", async input => {
    if (!input?.host) return localOverview();
    const id = input.host;
    let names;
    try {
      names = hostNames(await hosts());
    } catch {
      names = hostNames(hostList ?? []);
    }
    const options = [...names].map(([id, name]) => ({ id, name }));
    const data = id === "local" ? await localOverview()
      : !names.has(id) ? { notice: "hostUnavailable" }
      : id.startsWith("runtime:") ? await metrics.overview(id) : { notice: "sshMetrics" };
    return { ...data, hosts: options };
  });
  const read = makeReader(call, {
    paired, metrics, changed, getHosts: hosts,
    usage,
    trackRecent: recent,
    monitor: responseMonitor(),
    loadTasks,
    background,
  });
  let last;
  const network = networkReader();
  orca.panels.handle("network", () => network(last?.response?.probeSince));
  // Keep intermediate workspace activations out of the back stack.
  let queue = Promise.resolve();
  function serial(fn) {
    return (...args) => {
      const result = queue.then(() => fn(...args));
      queue = result.catch(() => {}); // The caller receives the original rejection.
      return result;
    };
  }
  const history = [];
  let current;
  function visit(id) {
    if (!id || id === current) return;
    if (current) history.push(current);
    if (history.length > 20) history.shift();
    current = id;
  }
  orca.panels.handle("snapshot", serial(async (input) => {
    const result = await read({
      structure: input?.structure === true,
      events: Array.isArray(input?.events) ? input.events : [],
      resume: input?.resume === true,
      poll: input?.poll === true,
    });
    // Apply only known totals to this snapshot. New samples appear on the next refresh.
    void usage?.refresh();
    last = result;
    visit(navigationRows(result).find((row) => row.active)?.id);
    const { preferences, ...data } = layout.apply(result);
    return { ...data, layout: sharedLayout(preferences) };
  }));

  async function navigate(back, stopped) {
    let reason = stopped();
    if (reason) return reason;
    const data = await read({ structure: true, navigation: true });
    const snapshot = layout.apply(data, { navigation: true });
    reason = stopped();
    if (reason) return reason;
    const rows = navigationRows(snapshot);
    const index = rows.findIndex((row) => row.active);
    visit(rows[index]?.id);
    let target;
    let remaining = history.length;
    if (back) {
      if (index < 0) target = rows.find((row) => row.id === current);
      while (!target && remaining) {
        const id = history[--remaining];
        target = rows.find((row) => row.id === id && !row.active);
      }
    } else {
      target = nextTarget(rows, index);
    }
    if (!target) return back ? "No previous chat" : "No eligible chat";
    const { project, workspace } = target;
    const result = await action({ op: "select", project, workspace, tab: target.tab }, snapshot, stopped);
    reason = stopped();
    if (reason) return reason;
    if (!result.ok) throw Error(result.error);
    const { tab } = result;
    const id = navigationId(workspace, tab);
    if (back) {
      history.length = remaining;
      current = id;
    } else visit(id);
    try {
      await orca.panels.post("revealChat", { project, workspace, tab });
    } catch (error) {
      // Navigation already succeeded. Rejecting would run Orca's history action.
      orca.log("侧栏定位通知失败 " + (error.code || error.name));
    }
    return "Chat switched";
  }
  const enqueue = serial(navigate);
  function shortcut(back) {
    return async (_, { signal } = {}) => {
      // Orca falls back to workspace history at 2s. Include queue time and
      // leave room for IPC. A timed-out RPC can still return after the race.
      const budget = 1700;
      const deadline = performance.now() + budget;
      let reason, timer;
      const stopped = () => reason ?? (performance.now() >= deadline ? "Navigation timed out" : null);
      const { promise, resolve } = Promise.withResolvers();
      function stop(message) {
        reason = message;
        resolve(message);
      }
      const cancel = () => stop("Navigation canceled");
      if (signal?.aborted) return "Navigation canceled";
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        timer = setTimeout(() => stop("Navigation timed out"), budget);
        return await Promise.race([enqueue(back, stopped), promise]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    };
  }
  orca.commands?.register("nextUnread", shortcut(false));
  orca.commands?.register("previousChat", shortcut(true));
  orca.panels.handle("action", serial(async (input) => {
    const result = await action(input);
    if (result.ok && input.op === "select")
      visit(navigationId(input.workspace, result.tab));
    return result;
  }));
  return () => Promise.all([paired.dispose(), layout.dispose(), recent?.dispose(), background?.dispose()]);

  async function action(input, snapshot = last, stopped) {
    let server, selected = false, mutated = false, signal;
    function request(method, params) {
      const reason = stopped?.();
      if (reason) throw Error(reason);
      if (!server) return call(method, params);
      if (["worktree.activate", "session.tabs.activate", "session.tabs.close",
        "agentSession.reveal", "bots.chats.open"].includes(method)) mutated = true;
      signal.throwIfAborted();
      return server.request(method, params, { signal });
    }
    try {
      const { op, project, workspace, session } = input;
      let tab = input.tab;
      if (!["open", "select", "close", "dismiss", "restore"].includes(op))
        throw Error("未知操作");
      if (!snapshot) snapshot = last = await read();
      const botChat = project === snapshot.bots.key;
      const p = botChat
        ? snapshot.bots
        : snapshot.projects.find((x) => x.key === project);
      if (!p) throw Error("项目已变更，请刷新");
      if (typeof workspace !== "string") throw Error("工作区已变更，请刷新");
      server = paired.route(workspace);
      if (server) signal = AbortSignal.timeout(stopped ? 1700 : 8000);
      const nativeWorkspace = server ? server.raw(workspace) : workspace;
      const botFolder = botChat && nativeWorkspace.startsWith("folder:");
      const botRow = botChat && p.items.find(t => t.workspace === workspace && t.key === tab);
      let expected;
      if (op === "dismiss") {
        // A background dismissal must never escalate to closing a native tab.
        if (!botFolder) throw Error("仅可移除后台 Bot 对话");
        const id = botRow?.backgroundSession;
        if (!id) return { ok: true, canceled: true };
        const frame = (await request("session.tabs.listAll")).snapshots.find(s => s.worktree === workspace);
        if (frame?.tabs?.some(t => t.type === "agent-session" && t.sessionId === id))
          return { ok: true, canceled: true };
        background.dismiss(workspace, id);
        return { ok: true, closedSession: id };
      }
      if (op === "restore") {
        const record = p.recent?.find(
          (r) => r.workspace === workspace && r.session === session,
        );
        if (!record) throw Error("最近关闭记录已变更，请刷新");
        const { worktrees } = await request("worktree.ps", {});
        const current = worktrees.find(
          (x) => x.worktreeId === workspace && !x.isArchived,
        );
        if (
          !current ||
          (botChat
            ? current.bot?.trim() !== record.bot
            : current.repoId !== project || current.bot)
        )
          throw Error("原工作区已不可用");
        if (!botFolder) {
          const result = await request("agentSession.reveal", {
            sessionId: session,
          });
          if (
            !result.ok ||
            result.readable === false ||
            result.sessionId !== session ||
            result.workspaceId !== workspace
          )
            throw Error("无法恢复原对话，请检查本机会话记录");
          tab = null;
          for (let i = 0; i < 12; i++) {
            const frame = (await request("session.tabs.listAll")).snapshots.find(
              (x) => x.worktree === workspace,
            );
            tab = frame?.tabs.find(
              (t) => t.type === "agent-session" && t.sessionId === session,
            )?.id;
            if (tab) break;
            await delay(100);
          }
          if (!tab) throw Error("未能确认恢复，请检查原工作区");
        }
      } else if (botChat) {
        if (op === "open" || !botRow || (op === "close" && botRow.backgroundSession))
          throw Error("Bot 对话已变更，请刷新");
      } else {
        const w = p.items.find((x) => x.key === workspace);
        if (!w) throw Error("工作区已变更，请刷新");
        expected = w.items.find(x => x.key === tab);
        if (op !== "open" && !expected)
          throw Error("对话已变更");
      }
      const worktree = "id:" + workspace;
      let target;
      if (op === "select" && botFolder && botRow.backgroundSession) {
        target = { sessionId: botRow.backgroundSession };
      } else if (op === "close" || op === "select") {
        const frame = (await request("session.tabs.listAll")).snapshots.find(
          (x) => x.worktree === workspace,
        );
        target = frame?.tabs.find(
          (x) => x.id === tab && x.type === "agent-session",
        );
        if (!target?.sessionId || (botChat && target.sessionId !== botRow.sessionId) ||
            (server && expected && target.sessionId !== expected.sessionId))
          throw Error("标签页已不存在或已变更");
        if (op === "close") {
          let r;
          try {
            r = await request("session.tabs.close", {
              worktree,
              tabId: tab,
              reason: "user",
            });
          } catch (error) {
            const canceled = "session_tab_close_canceled";
            if (error.code === canceled || error.message === canceled)
              return { ok: true, canceled: true };
            throw error;
          }
          if (r.refused) throw Error("Orca 未允许关闭，请在原生标签页确认");
          for (let i = 0; i < 12; i++) {
            const tabs = (await request("session.tabs.listAll")).snapshots.find(
              (s) => s.worktree === workspace,
            )?.tabs;
            if (tabs && !tabs.some((x) => x.id === tab))
              return { ok: true, closedSession: target.sessionId };
            await delay(125);
          }
          throw Error("未能确认关闭，请查看原生标签页");
        }
      }
      const active = async () =>
        (await request("worktree.ps", {})).worktrees.some(
          (x) => x.worktreeId === workspace && x.isActive,
        );
      // worktree.activate resolves Git worktrees only.
      if (!botFolder && (server || !(await active()))) {
        const activation = await request("worktree.activate", {
          worktree,
          navigation: server ? "all" : "host",
        });
        if (server && (activation?.activated !== true || activation.worktreeId !== workspace))
          throw Error("工作区切换未完成");
        if (server && (activation.hostWindow === "unavailable" ||
            (op === "open" && activation.hostWindow === "none")))
          throw Error("远程主机没有可用窗口");
        // Without a host window there is no foreground workspace to observe.
        const headlessRestore =
          op === "restore" &&
          activation?.hostWindow === "none" &&
          activation.activated === true &&
          activation.worktreeId === workspace;
        const remoteTab = server && activation.hostWindow === "none";
        if (!headlessRestore && !remoteTab) {
          for (let i = 0; i < 15 && !(await active()); i++) await delay(100);
          if (!(await active()))
            throw Error(
              op === "restore"
                ? "已恢复对话，但工作区切换未完成"
                : "工作区切换未完成",
            );
        }
      }
      if (op === "select" || op === "restore") {
        if (botFolder) {
          let botId = !server && background?.owner(workspace);
          if (!botId) {
            // A native Bot tab can be selected before discovery has run.
            const { bots } = await request("bots.list", {});
            botId = bots.find(b => "folder:" + b.folderWorkspaceId === nativeWorkspace)?.id;
          }
          if (!botId) throw Error("Bot 工作区已变更，请刷新");
          const result = await request("bots.chats.open", {
            bot: botId,
            chatId: op === "restore" ? session : target.sessionId,
            focus: true,
          });
          if (!result.focused) throw Error("Orca 未切换到 Bot 对话");
        } else {
          await request("session.tabs.activate", {
            worktree,
            tabId: tab,
            navigation: "all",
          });
        }
        for (let i = 0; i < 15; i++) {
          await delay(100);
          if (botChat && !(await active())) continue;
          // Background Bot rows have a synthetic key until Orca opens the tab.
          const frame = (await request("session.tabs.listAll")).snapshots.find(
            (x) => x.worktree === workspace,
          );
          if (!frame?.activeTabId) continue;
          if (botFolder) {
            const chatId = op === "restore" ? session : target.sessionId;
            if (!frame.tabs?.some(t =>
              t.type === "agent-session" && t.sessionId === chatId && t.id === frame.activeTabId
            )) continue;
          } else if (frame.activeTabId !== tab) continue;
          // Orca can select Bot Home when the destination workspace mounts.
          if (botChat && !server) {
            let stage = "plugins.list";
            try {
              const plugins = await request("plugins.list");
              stage = "识别插件实例";
              const pluginKey = railPluginKey(plugins);
              stage = "plugins.open";
              await request("plugins.open", { pluginKey, panelId: "rail" });
            } catch (cause) {
              // The target is already active. Keep navigation successful for
              // shortcuts, panel clicks and restores from recent history.
              if (!stopped?.()) {
                const code = cause?.code;
                const detail = typeof code === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(code)
                  ? stage + " · " + code : stage;
                orca.log?.("已切换 Bot 对话，但未能恢复项目导航（" + detail + "）");
              }
            }
          }
          selected = true;
          return { ok: true, tab: frame.activeTabId };
        }
        throw Error("对话未切换，请重试");
      }
      selected = true;
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error.code
          ? "Orca 操作失败（" + error.code + "）"
          : error.message.slice(0, 120),
      };
    } finally {
      if (selected || mutated) paired.after(server, selected);
    }
  }
}

import { randomUUID } from "node:crypto";
import { backgroundChats } from "./bot-chats.mjs";
import { chatActions } from "./chat-actions.mjs";
import { createLayout } from "./layout.mjs";
import { metricsCommand, remoteMetrics } from "./metrics.mjs";
import { networkReader } from "./network.mjs";
import { overviewReader } from "./overview.mjs";
import { pairedServers } from "./paired.mjs";
import { recentHistory } from "./recent.mjs";
import { responseMonitor } from "./response.mjs";
import { diagnosticLog, listHosts, runtime } from "./runtime.mjs";
import { hostNames, makeReader, needsAttention, readDispatches } from "./snapshot.mjs";
import { loadUsage, sharedUsage, usageTracker } from "./usage.mjs";
import { windowNavigation } from "./window-navigation.mjs";

export { railPluginKey } from "./chat-actions.mjs";
export { runtime };
export { makeReader, readDispatches, stateOf } from "./snapshot.mjs";

function navigationId(workspace, tab) {
  return JSON.stringify([workspace, tab]);
}

function navigationPriority(chat) {
  if (chat.taskParent) return 0;
  if (chat.state === "wait") return 1;
  if (chat.state === "run") return 4; // Dispatched work can also have an unread update.
  if (needsAttention(chat.state)) return 3;
  return chat.unread ? 2 : 0;
}

function navigationRows({ projects, bots, unassigned }) {
  const rows = [];
  function add(project, workspace, chat) {
    if (chat.tabError) return;
    rows.push({
      id: navigationId(workspace, chat.key),
      project, workspace, tab: chat.key, active: chat.active,
      priority: navigationPriority(chat),
      started: chat.stateStartedAt ?? Infinity,
    });
  }
  const chats = unassigned.items.flatMap(w => w.items.map(chat => ({ workspace: w.key, chat })));
  chats.sort((a, b) => b.chat.time - a.chat.time);
  for (const { workspace, chat } of chats) add(unassigned.key, workspace, chat);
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

let disposeWorker;
export function deactivate() {
  return disposeWorker?.();
}

export default function activate(orca) {
  const call = runtime();
  disposeWorker = register(orca, call, loadUsage, readDispatches, { getHosts: listHosts, windows: windowNavigation(call) });
}

export function register(orca, call, load, loadTasks, { connect = runtime, getHosts, windows } = {}) {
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
        : operation.type === "setUnassignedFold" ? JSON.stringify(["root", "rail:unassigned"])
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
  const diagnostics = call.diagnostics ?? diagnosticLog();
  const sample = sharedUsage(load);
  const usage = load && usageTracker(sample, diagnostics.report);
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
  orca.panels.handle("diagnostics", diagnostics.read);
  const metrics = remoteMetrics(id => {
    const remote = connect(id);
    const log = diagnostics.trace();
    return (method, params) => diagnostics.measure(log,
      method === "plugins.invokeCommand" ? method + (params.args.section === "chats" ? " chats" : " overview") : method,
      () => remote(method, params));
  }, changed);
  let hostList, checked, loading;
  function hosts() {
    if (!getHosts) return [];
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
    paired, metrics, windows, changed, getHosts: getHosts ? hosts : null,
    usage,
    trackRecent: recent,
    monitor: responseMonitor(),
    loadTasks,
    background,
  });
  const shutdown = new AbortController();
  const panel = {};
  const { action, pendingCloses } = chatActions(orca, call, {
    read, panel, paired, background, windows, diagnostics, changed, shutdown: shutdown.signal,
  });
  const network = networkReader();
  orca.panels.handle("network", () => network(panel.snapshot?.response?.probeSince));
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
    const started = Date.now();
    if (input?.workspaceChanged || input?.resume) {
      await paired.reconcileFocus(async () => {
        const log = diagnostics.trace();
        try {
          return await diagnostics.measure(log, "event.window", () => call("client.workspace", null, { log }));
        } catch (error) {
          // The next selection will recheck the window instead of trusting a stale hint.
          return null;
        }
      });
    }
    const result = await read({
      structure: input?.structure === true,
      events: Array.isArray(input?.events) ? input.events : [],
      resume: input?.resume === true,
      poll: input?.poll === true,
    });
    // Apply only known totals to this snapshot. New samples appear on the next refresh.
    void usage?.refresh();
    panel.snapshot = result;
    panel.readAt = started;
    visit(navigationRows(result).find((row) => row.active)?.id);
    const { preferences, ...data } = layout.apply(result);
    diagnostics.annotate(data, input?.zh);
    return { ...data, layout: sharedLayout(preferences), pendingCloses: [...pendingCloses] };
  }));

  async function navigate(back, stopped) {
    let reason = stopped();
    if (reason) return reason;
    const data = await read({ navigation: true });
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
    const result = await action({ op: "select", project, workspace, tab: target.tab }, { snapshot, stopped });
    reason = stopped();
    if (reason) return reason;
    // Rejecting a shortcut would trigger Orca's unrelated workspace history action.
    if (result.openedInBackground) return result.error;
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
  const panelAction = serial(async (input, queuedAt) => {
    const result = await action(input, { queuedAt });
    if (result.ok && input.op === "select")
      visit(navigationId(input.workspace, result.tab));
    return result;
  });
  orca.panels.handle("action", input => panelAction(input, Date.now()));
  return () => {
    shutdown.abort();
    return Promise.all([paired.dispose(), layout.dispose(), recent?.dispose(), background?.dispose()]);
  };
}

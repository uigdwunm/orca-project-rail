import { createLayout } from "./layout.mjs";
import { backgroundChats } from "./bot-chats.mjs";
import { networkReader } from "./network.mjs";
import { responseMonitor } from "./response.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

import { recentHistory } from "./recent.mjs";
import { overviewReader } from "./overview.mjs";
import { homedir } from "node:os";
import { loadUsage, usageTracker, sql } from "./usage.mjs";

const resources = "/Applications/Orca.app/Contents/Resources";
export function runtime() {
  const { RuntimeClient } = createRequire(
    resources + "/app.asar.unpacked/out/package.json",
  )("./cli/runtime/client.js");
  const client = new RuntimeClient(undefined, 8000, null, null);
  return async (method, params = null) =>
    (await client.call(method, params)).result;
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

export async function readDispatches(db = homedir() + "/Library/Application Support/Orca/orchestration.db") {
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

export function makeReader(...args) {
  const snapshot = snapshotReader(...args);
  return async (options) => (await snapshot(options)).complete();
}

async function listHosts() {
  const { stdout } = await promisify(execFile)(
    resources + "/bin/orca", ["host", "list", "--json"], { timeout: 2500 },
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

function snapshotReader(
  call,
  now = Date.now,
  storage,
  loadUsage,
  trackRecent,
  monitor,
  loadTasks,
  background,
  getHosts = listHosts,
) {
  const updateUsage = storage && usageTracker(storage, loadUsage);
  let catalog, names = new Map(), checkedHosts;
  async function loadProjects() {
    const { repos } = await call("repo.list", {});
    catalog = {
      checked: now(),
      ids: new Set(repos.map((r) => r.id)),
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
  const cache = new Map();
  async function lastSend(tab, session) {
    const id = tab.sessionId;
    const prev = cache.get(id);
    // Compare a digest only. The prompt can be truncated or repeated.
    const prompt = session?.prompt;
    const signature = [
      typeof prompt === "string"
        ? createHash("sha256").update(prompt).digest("hex")
        : "",
      tab.chatStatus?.state,
      tab.chatStatus?.mainAgent?.stateStartedAt,
      session?.stateStartedAt,
    ].join(":");
    if (
      prev?.signature === signature &&
      now() - prev.checked <
        (typeof prompt !== "string" && tab.chatStatus?.state === "working"
          ? 5000
          : 60000)
    )
      return prev.time;
    const outline = await call("agentSession.conversationOutline", {
      sessionId: id,
    });
    if (!outline.humanMessagesOnly) throw Error("无法区分用户消息");
    const entry = outline.entries.at(-1);
    let time = 0;
    if (entry) {
      if (entry.itemId === prev?.itemId) time = prev.time;
      else {
        const { item } = await call("agentSession.item", {
          sessionId: id,
          itemId: entry.itemId,
        });
        if (!Number.isFinite(item?.observedAt)) throw Error("消息时间缺失");
        time = item.observedAt;
      }
    }
    cache.set(id, {
      signature,
      checked: now(),
      itemId: entry?.itemId,
      time,
    });
    return time;
  }
  return async function read({ structure = false, events = [], resume = false } = {}) {
    // worktree.ps also carries active workspace, last prompt and per-pane unread.
    const reload = structure || !catalog || now() - catalog.checked >= 60000;
    const [{ worktrees, truncated, hostScope }, { snapshots }, tasks] = await Promise.all([
      call("worktree.ps", {}),
      call("session.tabs.listAll"),
      loadTasks ? loadTasks().catch(() => null) : undefined,
      reload ? loadProjects() : null,
    ]);
    if (
      !reload &&
      worktrees.some(
        (w) => !w.isArchived && !w.bot && !catalog.ids.has(w.repoId),
      )
    )
      await loadProjects();
    const projects = catalog.projects.map((p) => ({ ...p, items: [] }));
    const bots = { key: "bots", name: "Bots", items: [] };
    const botProject = { key: bots.key, items: [] };
    const byProject = new Map(projects.map((p) => [p.key, p]));
    const byWorkspace = new Map(snapshots.map((s) => [s.worktree, s]));
    const sessions = new Map();
    const titles = new Map();
    if (tasks?.parents?.size)
      for (const snapshot of snapshots)
        for (const tab of snapshot.tabs || [])
          if (tab.sessionId) titles.set(tab.sessionId, tab.title);
    let ui;
    const targets = [];
    const live = new Set(),
      jobs = [];
    const incompleteWorkspaces = new Set();
    const layoutComplete = !truncated && !hostScope?.omittedHostIds?.length;
    let timeWarning;
    let warning = truncated ? "工作区列表被截断" : "";
    if (hostScope?.omittedHostIds?.length)
      warning = [warning, "部分主机的工作区未返回"].filter(Boolean).join(" · ");
    if (tasks === null)
      warning = [warning, "子任务状态读取失败，沿用原生对话状态"].filter(Boolean).join(" · ");
    for (const w of worktrees) {
      if (w.isArchived) continue;
      const p = byProject.get(w.repoId);
      const bot = typeof w.bot === "string" && w.bot.trim();
      if (!bot && !p) continue;
      if (p && !p.host && w.hostId && w.hostId !== "local") p.host = w.hostId;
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
        const warn = error => {
          incompleteWorkspaces.add(w.worktreeId);
          warning = [warning, bot + " 后台对话刷新失败（" + (error.code || "本地记录") + "）"].filter(Boolean).join(" · ");
        };
        try {
          chats.push(...await background.list(w, chats, events, resume, warn));
        } catch (error) {
          warn(error);
        }
      }
      for (const t of chats) {
        const a = w.agents.find((a) =>
          a.paneKey?.startsWith(
            "structured-agent-session-" + t.sessionId + ":",
          ),
        );
        const status = t.chatStatus ?? a;
        const parent = tasks?.parents?.get(t.sessionId);
        const unread = parent ? false : t.background ? true : a?.activity?.unread;
        if ((status?.state === "done" || isMonitoring(status)) && typeof unread !== "boolean")
          ui ??= (await call("ui.get")).ui;
        const ack = ui?.acknowledgedAgentsByPaneKey?.[a?.paneKey];
        const state = stateOf(status, ack, unread);
        const row = {
          key: t.id,
          sessionId: t.sessionId,
          name: t.title || a?.conversationName || "新对话",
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
          time: 0,
        };
        // Keep response timing tied to the main turn, even while workers continue.
        const count = tasks?.counts.get(t.sessionId);
        if (parent) row.taskParent = titles.get(parent) || "主对话名称不可用";
        else if (count && (state === "new" || state === "read")) {
          row.state = "run";
          row.activeTasks = count;
        }
        if (bot) {
          row.bot = bot;
          row.workspace = w.worktreeId;
          bots.items.push(row);
        }
        group.items.push(row);
        if (!parent && (row.active || ["run", "new", "monitoring", "fail"].includes(state)))
          targets.push({
            row,
            session: t.sessionId,
            state: ["read", "new"].includes(state) ? "done" : state,
            started: status?.mainAgent?.stateStartedAt ??
              status?.stateStartedAt ?? 0,
          });
        sessions.set(row, t.sessionId);
        if (t.background) {
          row.backgroundSession = t.sessionId;
          row.time = t.time;
          continue;
        }
        if (!bot && chats.length === 1) continue;
        live.add(t.sessionId);
        jobs.push(async () => {
          if (bot && bots.items.length === 1) return;
          try {
            row.time = await lastSend(t, a);
          } catch (error) {
            row.time = cache.get(t.sessionId)?.time || 0;
            timeWarning ??=
              "部分发送时间不可用，沿用最近记录或标签顺序（" +
              (error.code || "缺少消息") +
              "）";
          }
        });
      }
    }
    for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        while (jobs.length) await jobs.shift()();
      }),
    );
    for (const p of projects)
      for (const w of p.items) w.items.sort((a, b) => b.time - a.time);
    bots.items.sort((a, b) => b.time - a.time);
    if (trackRecent) {
      try {
        await trackRecent([...projects, botProject], sessions, {
          incompleteWorkspaces, layoutComplete,
        });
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
    if (timeWarning) warning = [warning, timeWarning].filter(Boolean).join(" · ");
    const result = { projects, bots, warning, layoutComplete };
    if (catalog.hiddenProjectIds.length) result.hiddenProjectIds = catalog.hiddenProjectIds;
    async function complete() {
      // Host discovery is display-only. Keep it off the shortcut path.
      if (getHosts && projects.some(p => p.host)) {
        if (checkedHosts == null || now() - checkedHosts >= 60000) {
          checkedHosts = now();
          try {
            names = hostNames(await getHosts());
          } catch (error) {
            console.warn("主机名读取失败，沿用缓存或主机 ID", error.code || error.name);
          }
        }
        for (const p of projects)
          if (p.host) p.host = names.get(p.host) || p.host;
      }
      if (updateUsage)
        result.warning = [warning, await updateUsage(projects, sessions, bots)]
          .filter(Boolean)
          .join(" · ");
      if (monitor) {
        try {
          result.response = await monitor(targets, now());
        } catch {
          result.response = { status: "—", hint: "对话关联数据暂不可用" };
        }
      }
      return result;
    }
    return { result, complete };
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

// Orca loads installed workers from plugins/<pluginKey>/<contentHash>/.
// The worker API does not expose its own key. Never pick by list order.
export function railPluginKey(plugins, directory = import.meta.dirname) {
  const installed = directory.match(/\/plugins\/([^/]+)\/[a-f0-9]{64}$/);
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

let disposeLayout;
export function deactivate() {
  return disposeLayout?.();
}

export default function activate(orca) {
  disposeLayout = register(orca, runtime(), undefined, readDispatches);
}

export function register(orca, call, load, loadTasks) {
  function reportLayoutFailure(error) {
    const type = error.cause instanceof TypeError ? "TypeError"
      : error.cause instanceof RangeError ? "RangeError" : "Error";
    orca.log?.(error.message + "（" + type + "）");
  }
  const layout = createLayout(orca.storage, (_, error) => reportLayoutFailure(error));
  const workerId = randomUUID();
  const accepted = new Set(), folds = new Map();
  let revision = 0, preferences;
  function sharedLayout(next, operation) {
    if (operation || JSON.stringify(next) !== JSON.stringify(preferences)) {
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
      .catch(cause => reportLayoutFailure(new Error("布局通知失败", { cause })));
    return ack;
  });
  void layout.initialize().catch(cause => reportLayoutFailure(new Error("布局读取失败", { cause })));
  orca.panels.handle("overview", overviewReader(loadUsage, orca.storage));
  const background = orca.storage && backgroundChats(call, orca.storage);
  const read = snapshotReader(
    call,
    Date.now,
    orca.storage,
    load,
    orca.storage && recentHistory(orca.storage),
    responseMonitor(),
    loadTasks,
    background,
  );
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
  // Serialize statistics separately. They mutate their own snapshot, never history.
  let stats = Promise.resolve();
  const snapshot = serial(async (input) => {
    const { result, complete } = await read({
      structure: input?.structure === true,
      events: Array.isArray(input?.events) ? input.events : [],
      resume: input?.resume === true,
    });
    last = result;
    visit(navigationRows(result).find((row) => row.active)?.id);
    stats = stats.then(complete, complete);
    return { ready: stats };
  });
  orca.panels.handle("snapshot", async (input) => {
    const { preferences, ...data } = layout.apply(await (await snapshot(input)).ready);
    return { ...data, layout: sharedLayout(preferences) };
  });

  // Skip usage, recent-close and response monitoring on the shortcut path.
  const readTabs = makeReader(call, Date.now, null, null, null, null, loadTasks, background, null);
  async function navigate(back, stopped) {
    let reason = stopped();
    if (reason) return reason;
    const snapshot = layout.apply(await readTabs({ structure: true }), { navigation: true });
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
      // Equal timestamps keep the sidebar order starting after the current chat.
      const candidates = rows.slice(index + 1).concat(rows.slice(0, Math.max(index, 0)));
      target = candidates
        .filter((row) => row.priority > 0)
        .sort((a, b) => a.priority - b.priority || a.started - b.started)[0];
    }
    if (!target) return back ? "没有可返回的对话" : "没有可切换的对话";
    const result = await action({ op: "select", ...target }, snapshot, stopped);
    reason = stopped();
    if (reason) return reason;
    if (!result.ok) throw Error(result.error);
    const { project, workspace } = target;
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
    return "已切换对话";
  }
  const enqueue = serial(navigate);
  function shortcut(back) {
    return async (_, { signal } = {}) => {
      // Orca falls back to workspace history at 2s. Include queue time and
      // leave room for IPC. A timed-out RPC can still return after the race.
      const budget = 1700;
      const deadline = performance.now() + budget;
      let reason, timer;
      const stopped = () => reason ?? (performance.now() >= deadline ? "对话切换超时" : null);
      const { promise, resolve } = Promise.withResolvers();
      function stop(message) {
        reason = message;
        resolve(message);
      }
      const cancel = () => stop("已取消切换");
      if (signal?.aborted) return "已取消切换";
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        timer = setTimeout(() => stop("对话切换超时"), budget);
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
  return layout.dispose;

  async function action(input, snapshot = last, stopped) {
    function request(method, params) {
      const reason = stopped?.();
      if (reason) throw Error(reason);
      return call(method, params);
    }
    try {
      const { op, project, workspace, session } = input;
      let tab = input.tab;
      if (!["open", "select", "close", "restore"].includes(op))
        throw Error("未知操作");
      if (!snapshot) snapshot = last = (await read()).result;
      const botChat = project === snapshot.bots.key;
      const p = botChat
        ? snapshot.bots
        : snapshot.projects.find((x) => x.key === project);
      if (!p) throw Error("项目已变更，请刷新");
      if (typeof workspace !== "string") throw Error("工作区已变更，请刷新");
      const botFolder = botChat && workspace.startsWith("folder:");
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
        if (
          op === "open" ||
          !p.items.some((t) => t.workspace === workspace && t.key === tab)
        )
          throw Error("Bot 对话已变更，请刷新");
      } else {
        const w = p.items.find((x) => x.key === workspace);
        if (!w) throw Error("工作区已变更，请刷新");
        if (op !== "open" && !w.items.some((x) => x.key === tab))
          throw Error("对话已变更");
      }
      const worktree = "id:" + workspace;
      let target;
      if (op === "close" || op === "select") {
        const frame = (await request("session.tabs.listAll")).snapshots.find(
          (x) => x.worktree === workspace,
        );
        target = frame?.tabs.find(
          (x) => x.id === tab && x.type === "agent-session",
        );
        const id = botFolder && p.items.find(
          row => row.key === tab && row.workspace === workspace,
        )?.backgroundSession;
        if (!target && id) {
          target = frame?.tabs.find(x => x.type === "agent-session" && x.sessionId === id);
          if (target) tab = target.id;
          else if (op === "close") {
            await background.dismiss(workspace, id);
            return { ok: true, closedSession: id };
          } else target = { sessionId: id };
        }
        if (!target?.sessionId) throw Error("标签页已不存在");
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
      if (!botFolder && !(await active())) {
        const activation = await request("worktree.activate", {
          worktree,
          navigation: "host",
        });
        // Without a host window there is no foreground workspace to observe.
        const headlessRestore =
          op === "restore" &&
          activation?.hostWindow === "none" &&
          activation.activated === true &&
          activation.worktreeId === workspace;
        if (!headlessRestore) {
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
          const { bots } = await request("bots.list", {});
          const owner = bots.find(
            (b) => "folder:" + b.folderWorkspaceId === workspace,
          );
          if (!owner) throw Error("Bot 工作区已变更，请刷新");
          const result = await request("bots.chats.open", {
            bot: owner.id,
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
          if (botChat) {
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
          return { ok: true, tab: frame.activeTabId };
        }
        throw Error("对话未切换，请重试");
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error.code
          ? "Orca 操作失败（" + error.code + "）"
          : error.message.slice(0, 120),
      };
    }
  }
}

import { chatInventory, coversHost, readAcknowledgements } from "./chat-tabs.mjs";
import { metricsCommand, remoteMetrics } from "./metrics.mjs";
import { enablePairedChat } from "./paired-chat.mjs";
import { pairedServers } from "./paired.mjs";
import { createLayout } from "./layout.mjs";
import { backgroundChats, botOwners } from "./bot-chats.mjs";
import { networkReader } from "./network.mjs";
import { responseMonitor } from "./response.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

import { recentHistory } from "./recent.mjs";
import { overviewReader } from "./overview.mjs";
import { ModuleDiagnostic, paths, prepareRemoteStore } from "./platform.mjs";
import { loadUsage, sharedUsage, usageTracker, sql } from "./usage.mjs";

const runCli = promisify(execFile);
const loadModule = createRequire(import.meta.url);
let storeMode;

// Values outside this vocabulary can contain session IDs, paths or chat text.
const rpcCodes = new Set(["runtime_error", "internal_error", "runtime_timeout", "invalid_argument",
  "unknown_method", "method_not_found", "tab_not_found", "worktree_not_found", "not_found",
  "permission_denied", "unauthorized", "forbidden", "unsupported", "structured_agent_session_unsupported",
  "unavailable", "timeout", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "runtime_unavailable",
  "invalid_params", "invalid_request", "runtime_incompatible", "remote_runtime_unavailable",
  "incompatible_runtime", "runtime_rpc_failed", "runtime_operation_failed", "unknown_error", "bad_request", "session_not_found", "conflict",
  "clientCapabilityMissing", "agent_session_not_found", "operation_failed", "request_failed"]);
function failureDetails(error) {
  if (error instanceof ModuleDiagnostic) return error.message.includes(" · runtime-environment-store-worker-entry.js · ")
    ? "missing-store-worker" : "module-missing";
  if (error?.name === "AbortError") return "aborted";
  if (error?.name === "TimeoutError") return "timeout";
  const code = error?.code ?? error?.response?.error?.code;
  const tokens = String(error?.message ?? "").slice(0, 512).split(/[^a-zA-Z0-9_]+/);
  const reason = [...new Set([...tokens, error?.data?.reason].filter(k => rpcCodes.has(k) && k !== code))];
  return "code=" + (rpcCodes.has(code) ? code : code ? "redacted" : "none") +
    " reason=" + (reason.join(",") || "unknown");
}

// Keep only fixed step labels and outcomes. Never stringify parameters, RPC
// results or exceptions, even on failure. The buffer lives with the worker.
function diagnosticLog() {
  const lines = [];
  let sequence = 0;
  function record(step) {
    lines.push(new Date().toISOString() + " " + step);
    if (lines.length > 120) lines.shift();
  }
  function trace() {
    const id = ++sequence;
    return step => record("#" + id + " " + step);
  }
  async function measure(log, step, run) {
    const start = Date.now();
    try {
      const value = await run();
      log(step + " ok " + (Date.now() - start) + "ms");
      return value;
    } catch (error) {
      log(step + " failed " + failureDetails(error) + " " + (Date.now() - start) + "ms");
      throw error;
    }
  }
  function read() {
    const engine = process.versions.bun ? "Bun " + process.versions.bun : "Node " + process.versions.node;
    const version = loadModule("./orca-plugin.json").version;
    return ["Project Rail " + version + " " + process.platform + "/" + engine +
      " store=" + (storeMode ?? "unused"), ...lines].join("\n");
  }
  return { trace, measure, read };
}

function projectList({ repos } = {}) {
  if (!Array.isArray(repos) || repos.some(r =>
    typeof r?.id !== "string" || !r.id || typeof r.displayName !== "string" ||
    !Number.isFinite(r.addedAt) ||
    (r.executionHostId != null && typeof r.executionHostId !== "string") ||
    (r.connectionId != null && typeof r.connectionId !== "string") ||
    (r.hidden != null && typeof r.hidden !== "boolean") ||
    (r.hiddenFromSidebar != null && typeof r.hiddenFromSidebar !== "boolean")
  )) throw Error("Orca CLI 项目列表格式无效");
  return { repos };
}

function workspaceSnapshot(result) {
  const { worktrees, hostScope, truncated } = result ?? {};
  const omitted = hostScope?.omittedHostIds;
  const covered = hostScope?.hostIds;
  if (!Array.isArray(worktrees) ||
    (truncated !== undefined && typeof truncated !== "boolean") ||
    (covered !== undefined && (!Array.isArray(covered) || covered.some(id => typeof id !== "string"))) ||
    (omitted !== undefined && (!Array.isArray(omitted) || omitted.some(id => typeof id !== "string"))) ||
    worktrees.some(w =>
      typeof w?.worktreeId !== "string" || !w.worktreeId ||
      typeof w.repoId !== "string" || !w.repoId ||
      typeof w.isActive !== "boolean" || typeof w.isArchived !== "boolean" ||
      !Array.isArray(w.agents) || w.agents.some(a => !a || typeof a !== "object")
    )
  ) throw Error("Orca CLI 工作区快照格式无效");
  return { worktrees, hostScope, truncated };
}

function windowWorkspace(result) {
  const windows = result?.windows;
  if (!Array.isArray(windows) || windows.some(w => typeof w?.live !== "boolean"))
    throw Error("客户端窗口列表格式无效");
  const live = windows.filter(w => w.live);
  const candidates = live.length === 1 ? live : live.filter(w => w.focused);
  const view = candidates.length === 1 ? candidates[0].view?.activeWorkspace : null;
  if (view != null && (typeof view.hostId !== "string" || !view.hostId ||
      typeof view.workspaceKey !== "string" || !view.workspaceKey))
    throw Error("客户端窗口列表格式无效");
  return view ?? null;
}

export function runtime(environment = null, execute = runCli) {
  const timeout = environment ? 3500 : 8000;
  async function callCli(args, label, signal) {
    try {
      const { stdout } = await execute(
        paths.cli, [...args, "--environment", environment ?? "local", "--json"],
        { timeout, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      );
      return JSON.parse(stdout)?.result ?? undefined;
    } catch (cause) {
      signal?.throwIfAborted();
      throw Error("Orca CLI " + label + "失败", { cause });
    }
  }

  const inventory = chatInventory(environment === null);
  let client;
  return async function dispatch(method, params = null, options) {
    if (method === "client.workspace") {
      if (environment !== null) throw Error("只能从当前客户端读取窗口");
      const { signal, log } = options ?? {};
      signal?.throwIfAborted();
      try {
        const view = windowWorkspace(await dispatch("window.list", null, { signal, timeoutMs: 600 }));
        signal?.throwIfAborted();
        log?.("window source=runtime");
        return view;
      } catch (cause) {
        signal?.throwIfAborted();
        log?.("window source=cli fallback " + failureDetails(cause));
        return windowWorkspace(await callCli(["window", "list"], "读取客户端窗口", signal));
      }
    }
    if (method === "chat.acknowledgements")
      return environment === null ? readAcknowledgements() : null;
    if (method === "chat.inventory")
      return inventory.read(() => callCli(["agent", "list"], "读取聊天列表", options?.signal), params);
    if (method === "repo.list")
      return projectList(await callCli(["repo", "list"], "读取项目列表", options?.signal));
    // Keep the default host scope. --since would merge separately routed paired servers.
    if (method === "worktree.ps")
      return workspaceSnapshot(await callCli(["worktree", "ps"], "读取工作区快照", options?.signal));
    if (method === "bots.list") {
      const result = await callCli(["bot", "list"], "Bot 列表", options?.signal);
      if (!Array.isArray(result?.bots)) throw Error("Orca CLI Bot 列表格式无效");
      return { bots: result.bots };
    }
    if (method === "bots.chats") {
      const botId = params?.botId;
      if (typeof botId !== "string" || !botId.trim() || botId.startsWith("-"))
        throw Error("Bot ID 无效");
      // The CLI excludes workers by default. Omit --all to keep closed chats out.
      const result = await callCli(["bot", "chats", "--bot", botId], "读取 Bot 对话", options?.signal);
      if (!Array.isArray(result?.chats)) throw Error("Orca CLI Bot 对话列表格式无效");
      const chats = result.chats.map(chat => {
        if (typeof chat?.id !== "string" || !chat.id.trim() || !Number.isFinite(chat.lastActivityAt) ||
            (chat.title != null && typeof chat.title !== "string") ||
            (chat.home != null && typeof chat.home !== "boolean") ||
            (chat.closed != null && typeof chat.closed !== "boolean"))
          throw Error("Orca CLI Bot 对话信息无效");
        const { id, title, lastActivityAt, home, closed } = chat;
        return { id, title, lastActivityAt, home, closed };
      });
      return { chats };
    }
    if (method === "bots.chats.open") {
      const { bot, chatId, focus } = params ?? {};
      if ([bot, chatId].some(id => typeof id !== "string" || !id.trim() || id.startsWith("-")))
        throw Error("Bot 或对话 ID 无效");
      const args = ["bot", "chats", "open", chatId, "--bot", bot];
      // --focus targets the host window, never the paired client.
      if (environment === null && focus === true) args.push("--focus");
      const result = await callCli(args, "打开 Bot 对话", options?.signal);
      if (result?.chatId !== chatId.replace(/^chat:/, "") || typeof result.focused !== "boolean" ||
          typeof result.sessionId !== "string" || !result.sessionId)
        throw Error("Orca CLI 未确认目标 Bot 对话");
      if (environment === null && result.focused) inventory.remember(null, null, result.sessionId);
      return { focused: result.focused, sessionId: result.sessionId };
    }
    if (method === "diagnostics.memory") {
      const result = await callCli(["diagnostics", "memory"], "读取主机内存", options?.signal);
      const { totalMemory, usedMemory } = result?.host ?? {};
      return { host: { totalMemory, usedMemory } };
    }
    if (method === "plugins.list") {
      const result = await callCli(["plugin", "list"], "读取插件列表", options?.signal);
      const plugins = result?.plugins;
      if (!Array.isArray(plugins) || plugins.some(p =>
        typeof p?.pluginKey !== "string" || !p.pluginKey ||
        (p.status === "running" && [p.panels, p.commands].some(items =>
          items != null && (!Array.isArray(items) || items.some(item => typeof item?.id !== "string"))
        ))
      )) throw Error("Orca CLI 插件列表格式无效");
      return plugins;
    }
    if (method === "plugins.open") {
      const { pluginKey, panelId } = params ?? {};
      if (environment !== null || panelId !== "rail" ||
          typeof pluginKey !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.project-rail$/.test(pluginKey))
        throw Error("仅可恢复本机 Project Rail 面板");
      const result = await callCli(
        ["plugin", "open", pluginKey, "--panel", panelId], "恢复项目导航", options?.signal,
      );
      if (result?.kind !== "panel" || result.pluginKey !== pluginKey || result.panelId !== panelId)
        throw Error("Orca CLI 未确认项目导航面板");
      return result;
    }
    let result;
    try {
      if (!client) {
        if (environment !== null) storeMode ??= prepareRemoteStore(loadModule, paths.client);
        const { RuntimeClient } = loadModule(paths.client);
        client = new RuntimeClient(paths.profile, timeout, null, environment);
        if (environment !== null) enablePairedChat(client, createRequire(paths.client));
      }
      result = (await client.call(method, params, options)).result;
    } catch (cause) {
      if (cause?.code !== "MODULE_NOT_FOUND" && cause?.code !== "ERR_MODULE_NOT_FOUND") throw cause;
      const stage = !client ? "加载 RuntimeClient" : environment === null ? "本机调用" : "远程调用";
      throw new ModuleDiagnostic(cause, stage, method);
    }
    if (method === "session.tabs.activate" && result?.activeTabId === params.tabId) {
      const workspace = params.worktree.slice(3);
      const session = result.tabs?.find(t => t.id === result.activeTabId)?.sessionId;
      if ((!result.worktree || result.worktree === workspace) &&
          (!session || !params.tabId.startsWith("agent-session:") || params.tabId === "agent-session:" + session))
        inventory.remember(workspace, params.tabId);
    }
    return result;
  };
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
  const { stdout } = await runCli(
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
    const [{ worktrees, truncated, hostScope }, inventory, tasks] = await Promise.all([
      call("worktree.ps", {}),
      call("chat.inventory"),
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
    const { snapshots } = inventory;
    const byWorkspace = new Map(snapshots.map((s) => [s.worktree, s]));
    const titles = new Map();
    if (tasks?.parents?.size)
      for (const snapshot of snapshots)
        for (const tab of snapshot.tabs || [])
          if (tab.sessionId) titles.set(tab.sessionId, tab.title);
    let acknowledgements, remoteReadWarning = false;
    const targets = [];
    const incompleteWorkspaces = new Set();
    const omitted = hostScope?.omittedHostIds ?? [];
    let warning = truncated ? "工作区列表被截断" : "";
    if (inventory.tabIdsUnavailable)
      warning = [warning, "聊天标签 ID 暂不可用"].filter(Boolean).join(" · ");
    if (inventory.layoutUnavailable)
      warning = [warning, "聊天标签布局暂不可用"].filter(Boolean).join(" · ");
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
      const covered = coversHost(inventory, w.hostId ?? remoteHost ?? "local") &&
        !w.agents.some(a => a.paneKey?.startsWith("structured-agent-session-") &&
          !s?.tabs.some(t => a.paneKey.startsWith("structured-agent-session-" + t.sessionId + ":")));
      const tabs = Array.isArray(s?.tabs) ? s.tabs : covered ? [] : null;
      if (!tabs || (inventory.complete && !covered)) {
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
        const status = t.chatStatus ?? a ?? { state: t.agentState };
        const parent = !remoteHost && tasks?.parents?.get(t.sessionId);
        let unread = parent ? false : t.background ? true : a?.activity?.unread;
        // Orca suppresses automatic unread while the overall agent is still working.
        // A completed main reply can still be newer than the local read mark.
        if (unread === false && !parent && !pairedSnapshot && !remoteHost &&
            status?.state === "working" && status.workingMode === "monitoring" &&
            status.mainAgent?.state === "done" && status.mainAgent.stateStartedAt > 0)
          unread = undefined;
        if ((status?.state === "done" || isMonitoring(status)) && typeof unread !== "boolean") {
          if (pairedSnapshot || remoteHost) {
            if (!remoteReadWarning)
              warning = [warning, "远程已读状态暂不可用"].filter(Boolean).join(" · ");
            remoteReadWarning = true;
            unread = false;
          } else {
            if (acknowledgements === undefined) {
              try {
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
          active: !!((pairedSnapshot || w.isActive) && s?.activeTabId === t.id),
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
    if (getHosts && (paired || (!navigation && projects.some(p => p.host))) &&
        !loadingHosts && (checkedHosts == null || now() - checkedHosts >= 60000))
      loadingHosts = refreshHosts();
    // A shortcut may be the first read with no visible panel to warm the cache.
    const until = performance.now() + 400;
    if (navigation && paired && loadingHosts && !hostsKnown)
      await Promise.race([loadingHosts, delay(400, null, { ref: false })]);
    // Some clients return only ["local"] with an empty omittedHostIds list.
    // Discover paired servers independently and query each uncovered host once.
    const missingHosts = new Set(omitted);
    if (paired) {
      const covered = new Set(hostScope?.hostIds);
      for (const w of worktrees) if (w.hostId) covered.add(w.hostId);
      for (const id of names.keys())
        if (id.startsWith("runtime:") && !covered.has(id)) missingHosts.add(id);
      const pending = paired.sync(missingHosts, names, resume || poll || (structure && !navigation));
      if (navigation && pending.length)
        await Promise.race([Promise.all(pending), delay(Math.max(1, until - performance.now()), null, { ref: false })]);
    }
    const remote = paired?.merge(missingHosts, projects, botProject, bots, hidden, incompleteWorkspaces);
    const missing = remote?.missing ?? omitted.length;
    const layoutComplete = hostsKnown && !truncated && !missing;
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
  disposeWorker = register(orca, runtime(), loadUsage, readDispatches, { getHosts: listHosts });
}

export function register(orca, call, load, loadTasks, { connect = runtime, getHosts } = {}) {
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
  const operations = ["open", "select", "close", "dismiss", "restore"];
  const diagnostics = diagnosticLog();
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
    paired, metrics, changed, getHosts: getHosts ? hosts : null,
    usage,
    trackRecent: recent,
    monitor: responseMonitor(),
    loadTasks,
    background,
  });
  const pendingCloses = new Set();
  const shutdown = new AbortController();
  let last, lastReadAt;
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
    last = result;
    lastReadAt = started;
    visit(navigationRows(result).find((row) => row.active)?.id);
    const { preferences, ...data } = layout.apply(result);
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
    const result = await action({ op: "select", project, workspace, tab: target.tab }, snapshot, stopped);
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
    const result = await action(input, last, undefined, queuedAt);
    if (result.ok && input.op === "select")
      visit(navigationId(input.workspace, result.tab));
    return result;
  });
  orca.panels.handle("action", input => panelAction(input, Date.now()));
  return () => {
    shutdown.abort();
    return Promise.all([paired.dispose(), layout.dispose(), recent?.dispose(), background?.dispose()]);
  };

  async function action(input, snapshot = last, stopped, queuedAt) {
    const log = diagnostics.trace();
    const start = Date.now();
    if (queuedAt !== undefined) log("queue " + (start - queuedAt) + "ms");
    const operation = operations.includes(input?.op) ? input.op : "invalid";
    const result = await performAction(input, snapshot, stopped, log);
    log(operation + (result.pendingClose ? " accepted " : result.ok ? " ok " : " failed ") + (Date.now() - start) + "ms");
    return result;
  }

  async function confirmClose(readInventory, workspace, tab, session, host) {
    for (let i = 0; i < 12; i++) {
      if (i) await delay(125);
      const inventory = await readInventory();
      const tabs = inventory.snapshots.find(s => s.worktree === workspace)?.tabs;
      const covered = inventory.complete ? coversHost(inventory, host) : !!tabs;
      if (covered && !tabs?.some(x => x.id === tab || x.sessionId === session)) return inventory;
    }
    throw Error("未能确认关闭，请查看原生标签页");
  }

  function verifyCloseInBackground(server, workspace, target, signal, log) {
    const session = target.sessionId;
    pendingCloses.add(session);
    // Keep native IDs so the paired refresh can consume this same inventory.
    const native = id => server ? server.raw(id) : id;
    const readInventory = () => {
      shutdown.signal.throwIfAborted();
      signal?.throwIfAborted();
      return diagnostics.measure(log, "chat.inventory", () => server
        ? server.call("chat.inventory", null, { signal })
        : call("chat.inventory", null, { signal: shutdown.signal }));
    };
    const inventory = confirmClose(readInventory, native(workspace), native(target.key), native(session), target.hostId)
      .then(result => {
        log("close confirmed");
        return result;
      }).catch(error => {
        if (shutdown.signal.aborted) return null;
        log("close unconfirmed " + failureDetails(error));
        void Promise.resolve().then(() => orca.panels.post("closeUnconfirmed", { session }))
          .catch(cause => orca.log?.("Close notification failed " + cause.name));
        return null;
      });
    const refreshed = server && paired.after(server, false, workspace, inventory);
    void Promise.all([inventory, refreshed]).then(() => {
      pendingCloses.delete(session);
      if (!shutdown.signal.aborted) changed();
    });
  }

  async function performAction(input, snapshot, stopped, log) {
    let server, selected = false, mutated = false, signal, pendingClose;
    function request(method, params) {
      const reason = stopped?.();
      if (reason) throw Error(reason);
      if (!server) return diagnostics.measure(log, method, () => call(method, params));
      if (["worktree.activate", "session.tabs.activate", "session.tabs.close",
        "agentSession.reveal", "bots.chats.open"].includes(method)) mutated = true;
      signal.throwIfAborted();
      return diagnostics.measure(log, method, () => server.request(method, params, { signal }));
    }
    try {
      const { op, project, workspace, session } = input;
      let tab = input.tab;
      if (!operations.includes(op))
        throw Error("未知操作");
      if (!snapshot) snapshot = last = await diagnostics.measure(log, "snapshot", () => read());
      const botChat = project === snapshot.bots.key;
      const p = botChat
        ? snapshot.bots
        : snapshot.projects.find((x) => x.key === project);
      if (!p) throw Error("项目已变更，请刷新");
      if (typeof workspace !== "string") throw Error("工作区已变更，请刷新");
      server = paired.route(workspace);
      log(op + (server ? " remote" : " local") + (stopped ? " shortcut" : " panel"));
      if (server) signal = AbortSignal.timeout(stopped ? 1700 : 8000);
      const nativeWorkspace = server ? server.raw(workspace) : workspace;
      const botFolder = botChat && nativeWorkspace.startsWith("folder:");
      const botRow = botChat && p.items.find(t => t.workspace === workspace && t.key === tab);
      let expected, quickLocal = false;
      if (op === "dismiss") {
        // A background dismissal must never escalate to closing a native tab.
        if (!botFolder) throw Error("仅可移除后台 Bot 对话");
        const id = botRow?.backgroundSession;
        if (!id) return { ok: true, canceled: true };
        const frame = (await request("chat.inventory")).snapshots.find(s => s.worktree === workspace);
        if (frame?.tabs?.some(t => t.type === "agent-session" && t.sessionId === id))
          return { ok: true, canceled: true };
        background.dismiss(workspace, id);
        return { ok: true, closedSession: id };
      }
      // Resolve local projections by host and path. A paired workspace may
      // exist only on its server, without a local Host API workspace ID.
      let workspaceId = workspace, current;
      const pairedWorkspace = server && !botFolder && op !== "close";
      let initialInventory, projection, initialWindow, cached;
      if (pairedWorkspace && op === "select") {
        projection = await diagnostics.measure(log, "workspace.list", () => orca.host.call("workspace.list"));
        const unmappedHost = !projection.truncated && !projection.workspaces.some(w => w.hostId === server.host);
        if (unmappedHost && !botChat) cached = paired.cachedChat(server, project, workspace, tab);
        if (cached) {
          workspaceId = null;
          log("workspace.list unmapped cache=hit focus=" + cached.focus);
        } else {
          const [snapshot, inventory, view] = await Promise.all([
            request("worktree.ps", {}), request("chat.inventory"),
            unmappedHost ? diagnostics.measure(log, "window.list",
              () => call("client.workspace", null, { signal, log })) : undefined,
          ]);
          current = snapshot.worktrees.find(w => w.worktreeId === workspace && !w.isArchived);
          initialInventory = inventory;
          initialWindow = view;
        }
      } else if (pairedWorkspace || op === "restore" || (botFolder && op === "select")) {
        const { worktrees } = await request("worktree.ps", {});
        current = worktrees.find(w => w.worktreeId === workspace && !w.isArchived);
      }
      if (pairedWorkspace && !cached) {
        if (!current?.path || (!botChat && (current.bot || current.repoId !== project)) ||
            (botChat && op === "select" && (!botRow || current.bot?.trim() !== botRow.bot)))
          throw Error("远程工作区已变更，请刷新");
        const { workspaces, truncated } = projection ?? await diagnostics.measure(log, "workspace.list",
          () => orca.host.call("workspace.list"));
        const matches = workspaces.filter(w => w.hostId === server.host && w.path === current.path);
        workspaceId = matches[0]?.id ?? null;
        log(truncated ? "workspace.list truncated" : matches.length > 1 ? "workspace.list ambiguous"
          : workspaceId ? "workspace.list mapped" : "workspace.list unmapped");
        if (truncated || matches.length > 1 || (matches.length === 1 &&
            (!workspaceId || workspaces.some(w => w !== matches[0] && w.id === workspaceId))))
          throw Error("当前客户端无法唯一识别此远程工作区");
      }
      if (op === "restore") {
        const record = p.recent?.find(
          (r) => r.workspace === workspace && r.session === session,
        );
        if (!record) throw Error("最近关闭记录已变更，请刷新");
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
            const frame = (await request("chat.inventory")).snapshots.find(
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
        const age = Date.now() - lastReadAt;
        // Shortcuts just read the native inventory within their 1.7s deadline.
        const fresh = !!stopped || (snapshot === last && age >= 0 && age <= 6000);
        quickLocal = !server && !p.host && (op === "select" || op === "close") && !w.tabsMissing &&
          (!expected.hostId || expected.hostId === "local") &&
          snapshot.layoutComplete && fresh &&
          !!expected.sessionId && tab === "agent-session:" + expected.sessionId;
        if (quickLocal) log("local cache=hit");
      }
      if (op === "close" && expected) {
        if (pendingCloses.has(expected.sessionId)) return { ok: true, canceled: true };
        if (server) cached = paired.cachedChat(server, project, workspace, tab);
        if (cached) log("close cache=hit");
      }
      const worktree = "id:" + workspace;
      let target, localConfirmed = false;
      if (quickLocal) {
        target = expected;
      } else if (cached) {
        target = cached.target;
        if (target.sessionId !== expected.sessionId) throw Error("标签页已不存在或已变更");
      } else if (op === "select" && botFolder && botRow.backgroundSession) {
        target = { sessionId: botRow.backgroundSession };
      } else if (op === "close" || op === "select") {
        const frame = (initialInventory ?? await request("chat.inventory")).snapshots.find(
          (x) => x.worktree === workspace,
        );
        target = frame?.tabs.find(
          (x) => x.id === tab && x.type === "agent-session",
        );
        if (!target?.sessionId || (botChat && target.sessionId !== botRow.sessionId) ||
            (expected && target.sessionId !== expected.sessionId))
          throw Error("标签页已不存在或已变更");
      }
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
        if (cached || quickLocal) {
          if (quickLocal) lastReadAt = undefined;
          pendingClose = target;
          return { ok: true, pendingClose: target.sessionId };
        }
        await confirmClose(() => request("chat.inventory"), workspace, tab, target.sessionId, target.hostId);
        return { ok: true, closedSession: target.sessionId };
      }
      const active = async () => {
        if (pairedWorkspace) {
          signal.throwIfAborted();
          if (workspaceId === null) {
            const reason = stopped?.();
            if (reason) throw Error(reason);
            const view = initialWindow ?? await diagnostics.measure(log, "window.list",
              () => call("client.workspace", null, { signal, log }));
            initialWindow = undefined;
            const status = !view ? "unknown" : view.hostId !== server.host ? "other-host"
              : view.workspaceKey !== nativeWorkspace ? "other-workspace" : "match";
            log("window " + status);
            return status === "match";
          }
          const match = (await orca.host.call("workspace.readContext"))?.workspaceId === workspaceId;
          log(match ? "context match" : "context mismatch");
          return match;
        }
        if (quickLocal) {
          const reason = stopped?.();
          if (reason) throw Error(reason);
          try {
            const view = await diagnostics.measure(log, "window.list",
              () => call("client.workspace", null, { log }));
            if (view) {
              const match = view.hostId === "local" && view.workspaceKey === workspace;
              log(match ? "window match" : "window mismatch");
              return match;
            }
          } catch (cause) {
            log("window unavailable " + failureDetails(cause));
          }
        }
        const match = (await request("worktree.ps", {})).worktrees.some(
          (x) => x.worktreeId === workspace && x.isActive,
        );
        log(match ? "workspace match" : "workspace mismatch");
        return match;
      };
      const activateTab = async () => {
        try {
          const result = await request("session.tabs.activate", { worktree, tabId: tab, navigation: "all" });
          if (!server && !quickLocal) return;
          const match = (actual, expected) => !actual ? "missing" : actual === expected ? "match" : "mismatch";
          const tabState = match(result?.activeTabId, tab);
          const workspaceState = match(result?.worktree, workspace);
          const returnedSession = quickLocal
            ? result?.tabs?.find(t => t.id === result.activeTabId)?.sessionId : result?.sessionId;
          const sessionState = match(returnedSession, op === "restore" ? session : target.sessionId);
          log("reply tab=" + tabState + " workspace=" + workspaceState + " session=" + sessionState);
          if (quickLocal) {
            if ([tabState, workspaceState, sessionState].includes("mismatch"))
              throw Error("对话未切换，请重试");
            localConfirmed = [tabState, workspaceState, sessionState].every(s => s === "match");
            return;
          }
          if (tabState !== "match" || workspaceState === "mismatch" || sessionState === "mismatch" ||
              (cached && (workspaceState !== "match" || sessionState !== "match")))
            throw Error("远程未确认目标聊天");
        } catch (error) {
          if (server && !signal.aborted && !stopped?.()) {
            try {
              log("failure window=" + (await active() ? "match" : "mismatch") + " visible-tab=unknown");
            } catch (probe) {
              log("failure window=unknown visible-tab=unknown " + failureDetails(probe));
            }
          }
          throw error;
        }
      };
      // Showing the workspace first can mark its previously selected chat as read.
      const unmapped = pairedWorkspace && workspaceId === null;
      if (op === "select" && !botFolder && !unmapped) await activateTab();
      // A stale focus hint must not count as success. Keep the navigation
      // queue occupied until both checks settle, even if one fails early.
      async function activateAndCheckWindow() {
        const [reply, window] = await Promise.allSettled([activateTab(), active()]);
        if (reply.status === "rejected") throw reply.reason;
        if (window.status === "rejected") throw window.reason;
        return window.value;
      }
      let activated = false;
      let switchWorkspace;
      if (cached?.focus === "same") {
        activated = await activateAndCheckWindow();
        switchWorkspace = !activated;
        if (switchWorkspace) log("focus changed");
      } else {
        switchWorkspace = !botFolder && (cached?.focus === "other" || !(await active()));
      }
      if (switchWorkspace) {
        const reason = stopped?.();
        if (reason) throw Error(reason);
        signal?.throwIfAborted();
        if (unmapped) {
          // The client subscribes to tab changes once it enters the workspace.
          const result = await request("worktree.activate", { worktree, navigation: "all" });
          log(result.activated !== true ? "workspace not-activated"
            : result.worktreeId === workspace ? "workspace confirmed" : "workspace mismatch");
          if (result.activated !== true || result.worktreeId !== workspace)
            throw Error("工作区切换未完成");
        } else {
          const result = await diagnostics.measure(log, "workspace.open",
            () => orca.host.call("workspace.open", { workspaceId }));
          if (!result?.opened) throw Error("当前客户端未打开工作区");
        }
        async function waitForWorkspace() {
          for (let i = 0; !(await active()); i++) {
            if (i === 15 && unmapped) throw Error("当前客户端未切换到远程工作区");
            if (i === 15)
              throw Error(op === "restore" ? "已恢复对话，但工作区切换未完成" : "工作区切换未完成");
            await diagnostics.measure(log, "workspace.wait", () => delay(cached && i === 0 ? 25 : 100));
          }
        }
        const verify = !cached && unmapped && (op === "select" || op === "restore");
        const [, refreshed] = await Promise.all([
          waitForWorkspace(), verify ? request("chat.inventory", { verifyAfterOpen: true }) : undefined,
        ]);
        if (!cached && (op === "select" || (unmapped && op === "restore"))) {
          // Mounting may restore the workspace's former tab. Check the layout
          // without the selection cached before workspace.open.
          const inventory = refreshed ?? await request("chat.inventory", { verifyAfterOpen: true });
          const frame = inventory.snapshots.find(x => x.worktree === workspace);
          if (!frame?.tabs?.some(t => t.id === tab && t.sessionId === (op === "restore" ? session : target.sessionId)))
            throw Error("标签页已不存在或已变更");
          log(!frame.activeTabId ? "after-open tab=unknown"
            : frame.activeTabId === tab ? "after-open tab=match" : "after-open tab=mismatch");
          if (!unmapped && frame.activeTabId !== tab) {
            if (!(await active())) throw Error("工作区已变更，请刷新");
            await activateTab();
          }
        }
      }
      if (op === "select" || op === "restore") {
        let openedSession;
        if (botFolder) {
          const name = current?.bot?.trim();
          if (!current?.botHome || !name || (current.hostId && current.hostId !== "local") ||
              (op === "select" && name !== botRow.bot))
            throw Error("Bot 工作区已变更，请刷新");
          const cached = !server && background?.owner(workspace, name);
          const botId = cached || botOwners((await request("bots.list", {})).bots).get(name);
          if (!botId) throw Error("无法唯一识别 Bot，请刷新");
          const result = await request("bots.chats.open", {
            bot: botId,
            chatId: op === "restore" ? session : target.sessionId,
            focus: !server,
          });
          if (server) return {
            ok: false, openedInBackground: true,
            error: "已请求打开远程 Bot 对话，请在当前客户端手动选择标签页",
          };
          if (!result.focused) throw Error("Orca 未切换到 Bot 对话");
          // The public chat ID can resolve to a different native session ID.
          openedSession = result.sessionId;
        } else if (cached) {
          if (!activated && !(await activateAndCheckWindow())) throw Error("当前客户端未切换到远程工作区");
        } else if (op === "restore" || unmapped) {
          await activateTab();
        }
        if (quickLocal && localConfirmed) {
          selected = true;
          return { ok: true, tab };
        }
        // A remote inventory only echoes our remembered selection. The actual
        // acknowledgement above is stronger and avoids another CLI round trip.
        if (unmapped && !botChat) {
          if (!cached && !(await active())) throw Error("当前客户端未切换到远程工作区");
          log("tab match source=reply visible-tab=unknown");
          selected = true;
          return { ok: true, tab };
        }
        // Allow delayed layout writes after activation. The shortcut's
        // independent cancellation deadline still bounds keyboard navigation.
        for (let i = 0; i < 25; i++) {
          if (i || botChat) await diagnostics.measure(log, "tab.wait", () => delay(100));
          if (botChat && !(await active())) continue;
          // Background Bot rows have a synthetic key until Orca opens the tab.
          const frame = (await request("chat.inventory")).snapshots.find(
            (x) => x.worktree === workspace,
          );
          if (!botFolder) log(!frame?.activeTabId ? "inventory tab=unknown"
            : frame.activeTabId === tab ? "inventory tab=match" : "inventory tab=mismatch");
          if (!frame?.activeTabId) continue;
          if (botFolder) {
            if (!frame.tabs?.some(t =>
              t.type === "agent-session" && t.sessionId === openedSession && t.id === frame.activeTabId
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
          if (unmapped && !(await active())) throw Error("当前客户端未切换到远程工作区");
          selected = true;
          return { ok: true, tab: frame.activeTabId };
        }
        throw Error("对话未切换，请重试");
      }
      selected = true;
      return { ok: true };
    } catch (error) {
      const reason = new Map([
        ["远程工作区已变更，请刷新", "workspace-changed"],
        ["工作区切换未完成", "workspace-unconfirmed"],
        ["标签页已不存在或已变更", "stale-tab"],
        ["远程未确认目标聊天", "activation-unconfirmed"],
        ["当前客户端未切换到远程工作区", "client-workspace-unconfirmed"],
        ["当前客户端无法唯一识别此远程工作区", "ambiguous-workspace"],
        ["对话未切换，请重试", "tab-unconfirmed"],
        ["Orca 原生聊天协议不可用", "chat-protocol-unavailable"],
      ]).get(error.message);
      log("action rejected " + (reason ?? failureDetails(error)));
      if (error instanceof ModuleDiagnostic) return { ok: false, error: error.message, diagnostic: true };
      return {
        ok: false,
        error: error.code
          ? "Orca 操作失败（" + error.code + "）"
          : error.message.slice(0, 120),
      };
    } finally {
      if (pendingClose) verifyCloseInBackground(server, input.workspace, pendingClose, signal, log);
      else if (selected || mutated) paired.after(server, selected, input.workspace);
    }
  }
}

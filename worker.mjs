import { chatInventory, coversHost, readAcknowledgements } from "./chat-tabs.mjs";
import { applyActiveTasks, metricsCommand, remoteMetrics } from "./metrics.mjs";
import { enablePairedChat } from "./paired-chat.mjs";
import { pairedServers } from "./paired.mjs";
import { windowNavigation } from "./window-navigation.mjs";
import { createLayout } from "./layout.mjs";
import { chatActions } from "./chat-actions.mjs";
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
import { ModuleDiagnostic, paths, prepareRemoteStore } from "./platform.mjs";
import { addUsage, loadUsage, sharedUsage, usageTracker, sql } from "./usage.mjs";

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

const checks = {
  workspaces: ["Workspaces", "工作区列表"], chats: ["Chat list", "对话列表"],
  live: ["Live tabs", "实时标签接口"], saved: ["Saved tabs", "备用标签读取"],
  windows: ["Window lookup", "窗口定位"], usage: ["Token usage", "Token 统计"],
};
const outcomes = {
  unchecked: ["Not checked", "未检查"], ok: ["OK", "正常"], unused: ["Not used", "未使用"],
  sqlite: ["OK · SQLite", "正常 · SQLite"], cli: ["OK · CLI fallback", "正常 · CLI 回退"],
  unavailable: ["Unavailable", "暂不可用"], timeout: ["Timed out", "请求超时"],
  missing: ["Method not found", "接口不存在"], format: ["Invalid response", "返回格式异常"],
  partial: ["Incomplete", "数据不完整"], denied: ["Access denied", "权限不足"],
  ids: ["SQLite tab IDs unavailable", "SQLite 标签 ID 读取失败"],
  layout: ["SQLite layout unavailable", "SQLite 布局读取失败"],
  both: ["SQLite tab IDs and layout unavailable", "SQLite 标签 ID 和布局读取失败"],
  module: ["Runtime module missing", "运行模块缺失"],
  failed: ["Failed", "异常"],
};

function reasonOf(error) {
  if (error instanceof ModuleDiagnostic) return "module";
  if (error instanceof SyntaxError || error?.cause instanceof SyntaxError ||
      /格式无效|列表不完整/.test(error?.message)) return "format";
  const details = failureDetails(error);
  if (/unknown_method|method_not_found/.test(details)) return "missing";
  if (/timeout|ETIMEDOUT/.test(details) || error?.cause?.killed) return "timeout";
  if (/permission_denied|unauthorized|forbidden/.test(details)) return "denied";
  return "unavailable";
}

// Keep only fixed step labels and outcomes. Never stringify parameters, RPC
// results or exceptions, even on failure. The buffer lives with the worker.
function diagnosticLog(execute) {
  const lines = [];
  const latest = new Map();
  function report(key, status, error) {
    if (error?.name === "AbortError") return;
    const reason = error ? reasonOf(error) : null;
    const old = latest.get(key);
    if (old?.status === status && old.reason === reason) return;
    latest.set(key, { status, reason });
    if (old || !["ok", "unused"].includes(status))
      record("check " + key + " " + status + (reason ? " " + reason : ""));
  }
  function summary(zh, issuesOnly = false) {
    const lang = zh ? 1 : 0;
    const rows = [];
    for (const [key, labels] of Object.entries(checks)) {
      const { status = "unchecked", reason } = latest.get(key) ?? {};
      if (issuesOnly && ["unchecked", "ok", "unused", "sqlite", "cli"].includes(status)) continue;
      if (issuesOnly && key === "live" && !["ids", "layout", "both"].includes(latest.get("saved")?.status)) continue;
      const detail = reason ? " · " + outcomes[reason][lang] : "";
      rows.push(labels[lang] + "  " + outcomes[status][lang] + detail);
    }
    return rows.join("\n");
  }
  function annotate(data, zh) {
    if (latest.get("windows")?.status === "failed")
      data.warning = [data.warning, "窗口定位暂不可用"].filter(Boolean).join(" · ");
    if (data.warning) {
      const details = summary(zh, true);
      if (details) data.warningDetails = details;
    }
  }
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
  // Bun workers may omit ORCA_APP_VERSION. Only ask the CLI on first log open.
  let hostVersion;
  async function orcaVersion() {
    const version = value => /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.?\d+)?$/.test(value) ? value : null;
    const host = version(process.env.ORCA_APP_VERSION);
    if (host || !execute) return host ?? "—";
    try {
      const { stdout } = await execute(paths.cli, ["--version"], { timeout: 1500, windowsHide: true, maxBuffer: 4096 });
      return version(stdout.trim()) ?? "—";
    } catch {
      return "—"; // Version lookup must not block access to diagnostics.
    }
  }
  async function read(input) {
    const engine = process.versions.bun ? "Bun " + process.versions.bun : "Node " + process.versions.node;
    const version = loadModule("./orca-plugin.json").version;
    const orca = await (hostVersion ??= orcaVersion());
    return ["Orca " + orca + " · Project Rail " + version, summary(input?.zh),
      process.platform + "/" + engine + " store=" + (storeMode ?? "unused"), "", ...lines].join("\n");
  }
  return { trace, measure, read, report, annotate, failureDetails };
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

  const diagnostics = environment === null ? diagnosticLog(execute) : null;
  const inventory = chatInventory(environment === null, Date.now, diagnostics?.report);
  let client;
  async function dispatch(method, params = null, options) {
    if (method === "client.focusWindow") {
      if (environment !== null) throw Error("只能从当前客户端读取窗口");
      const { windowKey } = params;
      if (typeof windowKey !== "string" || !windowKey || windowKey.trim() !== windowKey ||
          windowKey.startsWith("-")) throw Error("客户端窗口列表格式无效");
      options?.signal?.throwIfAborted();
      const result = await callCli(["window", "focus", windowKey], "聚焦目标窗口", options?.signal);
      if (result?.focused !== true || result.windowKey !== windowKey) throw Error("未能确认目标窗口，请重试");
      return;
    }
    if (method === "client.workspace" || method === "client.windows") {
      if (environment !== null) throw Error("只能从当前客户端读取窗口");
      const { signal, log } = options ?? {};
      const parse = result => {
        const view = windowWorkspace(result);
        if (method === "client.workspace") return view;
        if (!result.windows.length || result.windows.some(w =>
          typeof w.windowKey !== "string" || !w.windowKey || !Array.isArray(w.claims)))
          throw Error("客户端窗口列表格式无效");
        return result;
      };
      signal?.throwIfAborted();
      try {
        const view = parse(await dispatch("window.list", null, { signal, timeoutMs: 600 }));
        signal?.throwIfAborted();
        log?.("window source=runtime");
        if (method === "client.windows") diagnostics.report("windows", "ok");
        return view;
      } catch (cause) {
        signal?.throwIfAborted();
        log?.("window source=cli fallback " + failureDetails(cause));
        const view = parse(await callCli(["window", "list"], "读取客户端窗口", signal));
        if (method === "client.windows") diagnostics.report("windows", "cli", cause);
        return view;
      }
    }
    if (method === "chat.acknowledgements")
      return environment === null ? readAcknowledgements() : null;
    if (method === "chat.inventory") {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const result = await inventory.read(
        () => callCli(["agent", "list"], "读取聊天列表", signal), params,
        () => dispatch("session.tabs.listAll", null, { signal, timeoutMs: 400 }),
      );
      signal?.throwIfAborted();
      return result;
    }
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
  }
  if (!diagnostics) return dispatch;
  // Observe existing local reads only. Paired hosts have their own capabilities.
  async function call(method, params, options) {
    const key = method === "worktree.ps" ? "workspaces" : method === "chat.inventory" ? "chats" :
      method === "client.windows" ? "windows" : null;
    if (!key) return dispatch(method, params, options);
    try {
      const result = await dispatch(method, params, options);
      if (key !== "windows") diagnostics.report(key, result.truncated || result.skipped ? "partial" : "ok");
      return result;
    } catch (error) {
      if (!options?.signal?.aborted) diagnostics.report(key, "failed", error);
      throw error;
    }
  }
  return Object.assign(call, { diagnostics });
}

function isMonitoring(status) {
  return status?.state === "monitoring" ||
    (status?.state === "working" && status.workingMode === "monitoring");
}

const attentionStates = new Set(["fail", "interrupted", "unknownResult"]);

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
    // Keep reads parallel. A single main window is safe to reuse only when
    // its reply came last and no later read delayed candidate selection.
    let mainOnly = false;
    function invalidateWindowReuse(pending) {
      if (!navigation || !windows || !pending?.then) return pending;
      return pending.finally(() => { mainOnly = false; });
    }
    const [{ worktrees, truncated, hostScope }, inventory, tasks, view] = await Promise.all([
      invalidateWindowReuse(call("worktree.ps", {})),
      invalidateWindowReuse(call("chat.inventory")),
      invalidateWindowReuse(dispatches(navigation || structure || resume)),
      windows?.currentView(() => { mainOnly = true; }),
      reload ? invalidateWindowReuse(loadProjects()) : null,
    ]);
    if (
      !reload &&
      worktrees.some(
        (w) => !w.isArchived && !w.bot && !threadHome(w) && !catalog.checkedIds.has(w.repoId),
      )
    )
      await invalidateWindowReuse(loadProjects());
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
          chats.push(...await invalidateWindowReuse(background.list(w, chats, events, resume, warn, { navigation, poll })));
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
                acknowledgements = await invalidateWindowReuse(call("chat.acknowledgements"));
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
            (row.active || ["run", "new", "monitoring"].includes(state) || attentionStates.has(state)))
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
      await invalidateWindowReuse(Promise.race([loadingHosts, delay(400, null, { ref: false })]));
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
        await invalidateWindowReuse(Promise.race([
          Promise.all(pending), delay(Math.max(1, until - performance.now()), null, { ref: false }),
        ]));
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

function navigationId(workspace, tab) {
  return JSON.stringify([workspace, tab]);
}

function navigationPriority(chat) {
  if (chat.taskParent) return 0;
  if (chat.state === "wait") return 1;
  if (chat.state === "run") return 4; // Dispatched work can also have an unread update.
  if (attentionStates.has(chat.state)) return 3;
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

export { railPluginKey } from "./chat-actions.mjs";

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

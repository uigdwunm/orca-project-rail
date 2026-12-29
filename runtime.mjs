import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { chatInventory, readAcknowledgements } from "./chat-tabs.mjs";
import { enablePairedChat } from "./paired-chat.mjs";
import { ModuleDiagnostic, paths, prepareRemoteStore } from "./platform.mjs";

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
export function diagnosticLog(execute) {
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

export async function listHosts() {
  const { stdout } = await runCli(
    paths.cli, ["host", "list", "--json"], { timeout: 2500, windowsHide: true },
  );
  const hosts = JSON.parse(stdout).result?.hosts;
  if (!Array.isArray(hosts)) throw Error("主机列表格式无效");
  return hosts;
}

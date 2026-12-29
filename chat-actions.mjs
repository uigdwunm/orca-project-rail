import { setTimeout as delay } from "node:timers/promises";
import { botOwners } from "./bot-chats.mjs";
import { coversHost } from "./chat-tabs.mjs";
import { ModuleDiagnostic } from "./platform.mjs";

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

export function chatActions(orca, call, {
  read, panel, paired, background, windows, diagnostics, changed, shutdown,
}) {
  const operations = ["open", "select", "close", "dismiss", "restore"];
  const pendingCloses = new Set();

  async function action(input, { snapshot = panel.snapshot, stopped, queuedAt }) {
    const log = diagnostics.trace();
    const start = Date.now();
    if (queuedAt !== undefined) log("queue " + (start - queuedAt) + "ms");
    const operation = operations.includes(input?.op) ? input.op : "invalid";
    const result = await performAction(input, snapshot, stopped, log);
    log(operation + (result.pendingClose ? " accepted " : result.ok ? " ok " : " failed ") + (Date.now() - start) + "ms");
    return result;
  }

  function resolveContext({ project, workspace, tab }, snapshot) {
    const botChat = project === snapshot.bots.key;
    const p = botChat ? snapshot.bots : project === snapshot.unassigned.key
      ? snapshot.unassigned : snapshot.projects.find(x => x.key === project);
    if (!p) throw Error("项目已变更，请刷新");
    if (typeof workspace !== "string") throw Error("工作区已变更，请刷新");
    const group = !botChat && p.items.find(w => w.key === workspace);
    const owner = p.unassigned ? group?.ownerProject : project;
    if (!owner) throw Error("工作区已变更，请刷新");
    const server = paired.route(workspace);
    const nativeWorkspace = server ? server.raw(workspace) : workspace;
    const botFolder = botChat && nativeWorkspace.startsWith("folder:");
    const botRow = botChat && p.items.find(t => t.workspace === workspace && t.key === tab);
    return { p, group, owner, server, nativeWorkspace, botChat, botFolder, botRow };
  }

  function snapshotTab({ op, tab }, { p, group, server, botChat, botRow }, snapshot, stopped, log) {
    if (botChat) {
      if (!botRow || (op === "close" && botRow.backgroundSession)) throw Error("Bot 对话已变更，请刷新");
      return { expected: botRow, quickLocal: false };
    }
    if (!group) throw Error("工作区已变更，请刷新");
    const expected = group.items.find(x => x.key === tab);
    if (!expected) throw Error("对话已变更");
    const age = Date.now() - panel.readAt;
    // Shortcuts just read the native inventory within their 1.7s deadline.
    const fresh = !!stopped || (snapshot === panel.snapshot && age >= 0 && age <= 6000);
    const quickLocal = !server && !p.host && !group.host && !group.tabsMissing &&
      (!expected.hostId || expected.hostId === "local") && snapshot.layoutComplete && fresh &&
      !!expected.sessionId && tab === "agent-session:" + expected.sessionId;
    if (quickLocal) log("local cache=hit");
    return { expected, quickLocal };
  }

  function inventoryTab({ workspace, tab }, inventory) {
    return inventory.snapshots.find(x => x.worktree === workspace)
      ?.tabs.find(x => x.id === tab && x.type === "agent-session");
  }

  function checkedTab(expected, target) {
    if (!target?.sessionId || target.sessionId !== expected.sessionId)
      throw Error("标签页已不存在或已变更");
    return target;
  }

  async function dismiss(workspace, { botFolder, botRow }, request) {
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

  async function closeTab({ workspace, tab }, request, target, verifyLater) {
    let result;
    try {
      result = await request("session.tabs.close", { worktree: "id:" + workspace, tabId: tab, reason: "user" });
    } catch (error) {
      const canceled = "session_tab_close_canceled";
      if (error.code === canceled || error.message === canceled)
        return { ok: true, canceled: true };
      throw error;
    }
    if (result.refused) throw Error("Orca 未允许关闭，请在原生标签页确认");
    if (verifyLater) return { ok: true, pendingClose: target.sessionId };
    await confirmClose(() => request("chat.inventory"), workspace, tab, target.sessionId, target.hostId);
    return { ok: true, closedSession: target.sessionId };
  }

  async function confirmClose(readInventory, workspace, tab, session, host) {
    for (let i = 0; i < 12; i++) {
      if (i) await delay(125);
      const inventory = await readInventory();
      const frame = inventory.snapshots.find(s => s.worktree === workspace);
      const covered = inventory.complete ? coversHost(inventory, host) : !!frame?.tabs;
      if (covered && !inventory.unassigned && !frame?.missingIdentity &&
          !frame?.tabs?.some(x => x.id === tab || x.sessionId === session)) return inventory;
    }
    throw Error("未能确认关闭，请查看原生标签页");
  }

  function verifyCloseInBackground(server, workspace, target, signal, log) {
    const session = target.sessionId;
    pendingCloses.add(session);
    // Keep native IDs so the paired refresh can consume this same inventory.
    const native = id => server ? server.raw(id) : id;
    const readInventory = () => {
      shutdown.throwIfAborted();
      signal?.throwIfAborted();
      return diagnostics.measure(log, "chat.inventory", () => server
        ? server.call("chat.inventory", null, { signal })
        : call("chat.inventory", null, { signal: shutdown }));
    };
    const inventory = confirmClose(readInventory, native(workspace), native(target.key), native(session), target.hostId)
      .then(result => {
        log("close confirmed");
        return result;
      }).catch(error => {
        if (shutdown.aborted) return null;
        log("close unconfirmed " + diagnostics.failureDetails(error));
        void Promise.resolve().then(() => orca.panels.post("closeUnconfirmed", { session }))
          .catch(cause => orca.log?.("Close notification failed " + cause.name));
        return null;
      });
    const refreshed = server && paired.after(server, false, workspace, inventory);
    void Promise.all([inventory, refreshed]).then(() => {
      pendingCloses.delete(session);
      if (!shutdown.aborted) changed();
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
      const { op, workspace, session } = input;
      let tab = input.tab;
      if ((op === "select" || op === "close") && !tab) throw Error("无法识别聊天标签");
      if (!operations.includes(op))
        throw Error("未知操作");
      if (!snapshot) snapshot = panel.snapshot = await diagnostics.measure(log, "snapshot", () => read());
      const context = resolveContext(input, snapshot);
      const { p, group, owner, nativeWorkspace, botChat, botFolder, botRow } = context;
      server = context.server;
      log(op + (server ? " remote" : " local") + (stopped ? " shortcut" : " panel"));
      if (server) signal = AbortSignal.timeout(stopped ? 1700 : 8000);

      if (op === "dismiss") return await dismiss(workspace, context, request);
      if (op === "close") {
        const { expected, quickLocal } = snapshotTab(input, context, snapshot, stopped, log);
        if (!botChat && pendingCloses.has(expected.sessionId)) return { ok: true, canceled: true };
        const cached = server && !botChat && paired.cachedChat(server, owner, workspace, tab);
        if (cached) log("close cache=hit");
        const target = quickLocal ? expected : checkedTab(expected,
          cached ? cached.target : inventoryTab(input, await request("chat.inventory")));
        const result = await closeTab(input, request, target, quickLocal || !!cached);
        if (result.pendingClose) {
          if (quickLocal) panel.readAt = undefined;
          pendingClose = target;
        }
        return result;
      }

      // Resolve local projections by host and path. A paired workspace may
      // exist only on its server, without a local Host API workspace ID.
      let workspaceId = workspace, current;
      const pairedWorkspace = server && !botFolder;
      let initialInventory, projection, initialWindow, cached;
      if (pairedWorkspace && op === "select") {
        projection = await diagnostics.measure(log, "workspace.list", () => orca.host.call("workspace.list"));
        const unmappedHost = !projection.truncated && !projection.workspaces.some(w => w.hostId === server.host);
        if (unmappedHost && !botChat) cached = paired.cachedChat(server, owner, workspace, tab);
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
        if (!current?.path || (!botChat && (current.bot || current.repoId !== owner)) ||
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
      let target, quickLocal = false;
      if (op === "restore") {
        const record = p.recent?.find(
          (r) => r.workspace === workspace && r.session === session,
        );
        if (!record) throw Error("最近关闭记录已变更，请刷新");
        if (
          !current ||
          (botChat
            ? current.bot?.trim() !== record.bot
            : current.repoId !== owner || current.bot)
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
      } else if (op === "open") {
        if (botChat) throw Error("Bot 对话已变更，请刷新");
        if (!group) throw Error("工作区已变更，请刷新");
      } else {
        const resolved = snapshotTab(input, context, snapshot, stopped, log);
        quickLocal = resolved.quickLocal;
        if (quickLocal) target = resolved.expected;
        else if (botFolder && botRow.backgroundSession) target = { sessionId: botRow.backgroundSession };
        else target = checkedTab(resolved.expected,
          cached ? cached.target : inventoryTab(input, initialInventory ?? await request("chat.inventory")));
      }
      const worktree = "id:" + workspace;
      let localConfirmed = false;
      const native = id => server && id ? server.raw(id) : id;
      const destination = windows && !(botFolder && server) && await windows.route({
        hostId: server?.host ?? group?.hostId ?? target?.hostId ?? current?.hostId ?? "local",
        workspaceKey: nativeWorkspace, repoId: botChat ? null : native(owner),
        tabId: botRow?.backgroundSession || op === "open" ? null : native(tab),
        sessionId: native(op === "restore" ? session : target?.sessionId),
      }, { stopped, log, signal: signal ?? shutdown });
      const finish = async tab => {
        if (destination) await destination.confirm();
        selected = true;
        return tab ? { ok: true, tab } : { ok: true };
      };
      const active = async () => {
        if (destination) return destination.active();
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
            log("window unavailable " + diagnostics.failureDetails(cause));
          }
        }
        const match = (await request("worktree.ps", {})).worktrees.some(
          (x) => x.worktreeId === workspace && x.isActive,
        );
        log(match ? "workspace match" : "workspace mismatch");
        return match;
      };
      let verifyLocalReply = false;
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
            // A workspace being mounted can still report its former active chat.
            // Only defer verification if the reply also identifies our exact target.
            if (workspaceState === "match" && tabState === "mismatch") {
              const matches = result.tabs?.filter(t => t.id === tab);
              if (matches?.length === 1 && matches[0].type === "agent-session" &&
                  matches[0].sessionId === target.sessionId) {
                verifyLocalReply = true;
                localConfirmed = false;
                log("previous-tab target=verified");
                return;
              }
            }
            if ([tabState, workspaceState, sessionState].includes("mismatch"))
              throw Error("对话未切换，请重试");
            localConfirmed = [tabState, workspaceState, sessionState].every(s => s === "match");
            verifyLocalReply = false;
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
              log("failure window=unknown visible-tab=unknown " + diagnostics.failureDetails(probe));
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
        switchWorkspace = !botFolder && ((!destination && cached?.focus === "other") || !(await active()));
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
          if (!server) log("layout source=" + (frame?.liveLayout ? "runtime" : inventory.layoutUnavailable ? "missing" : "sqlite"));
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
        // A detached group can have a different active tab than the main workspace.
        if (destination?.hasGroup && !botFolder) return await finish(tab);
        if (verifyLocalReply) {
          // A delayed activation can win after its reply. Never replay it or
          // use a remembered selection / persisted layout to prove success.
          for (let i = 0; i < 3; i++) {
            if (i) await delay(80);
            const inventory = await request("chat.inventory", { verifyAfterOpen: true });
            const frame = inventory.snapshots.find(f => f.worktree === workspace);
            if (!frame?.liveLayout) break;
            if (!frame.tabs.some(t => t.id === tab && t.sessionId === target.sessionId))
              throw Error("标签页已不存在或已变更");
            if (frame.activeTabId !== tab) continue;
            if (!(await active())) throw Error("工作区已变更，请刷新");
            log("live tab=match");
            localConfirmed = true;
            break;
          }
          if (!localConfirmed) throw Error("对话未切换，请重试");
        }
        if (quickLocal && localConfirmed) return await finish(tab);
        // A remote inventory only echoes our remembered selection. The actual
        // acknowledgement above is stronger and avoids another CLI round trip.
        if (unmapped && !botChat) {
          if (!cached && !(await active())) throw Error("当前客户端未切换到远程工作区");
          log("tab match source=reply visible-tab=unknown");
          return await finish(tab);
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
          return await finish(frame.activeTabId);
        }
        throw Error("对话未切换，请重试");
      }
      return await finish();
    } catch (error) {
      const reason = new Map([
        ["目标窗口已关闭或归属已变更，请刷新", "window-changed"],
        ["未能确认目标窗口，请重试", "window-unconfirmed"],
        ["远程工作区已变更，请刷新", "workspace-changed"],
        ["工作区切换未完成", "workspace-unconfirmed"],
        ["标签页已不存在或已变更", "stale-tab"],
        ["远程未确认目标聊天", "activation-unconfirmed"],
        ["当前客户端未切换到远程工作区", "client-workspace-unconfirmed"],
        ["当前客户端无法唯一识别此远程工作区", "ambiguous-workspace"],
        ["对话未切换，请重试", "tab-unconfirmed"],
        ["Orca 原生聊天协议不可用", "chat-protocol-unavailable"],
      ]).get(error.message);
      log("action rejected " + (reason ?? diagnostics.failureDetails(error)));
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

  return { action, pendingCloses };
}

import { setTimeout as delay } from "node:timers/promises";

const changed = "目标窗口已关闭或归属已变更，请刷新";
const unfocused = "未能确认目标窗口，请重试";
const valid = value => typeof value === "string" && !!value.trim();

function sameWorkspace(view, target) {
  return view?.hostId === target.hostId && view.workspaceKey === target.workspaceKey;
}

function onlyOwner(windows, match) {
  const owners = windows.filter(w => w.claims?.some(match));
  if (owners.length > 1) throw Error(changed);
  return owners[0]?.windowKey;
}

// A popped-out chat is owned by its tab group, even when another window
// owns the workspace. Never resolve by window title or by workspace alone.
function ownerOf(list, target, group) {
  const { windows, ownerByWorkspace } = list;
  const { hostId, workspaceKey, repoId } = target;
  const split = group && onlyOwner(windows, c => c.kind === "group" &&
    sameWorkspace(c, target) && c.groupId === group.id);
  const key = split ?? ownerByWorkspace?.[hostId + "|" + workspaceKey] ??
    onlyOwner(windows, c => (c.kind === "workspace" && sameWorkspace(c, target)) ||
      (c.kind === "bot" && c.hostId === hostId && c.homeWorkspaceKey === workspaceKey)) ??
    onlyOwner(windows, c => c.kind === "project" && c.hostId === hostId && c.repoId === repoId) ??
    "main";
  const matches = windows.filter(w => w.windowKey === key);
  if (!valid(key) || matches.length !== 1 || !matches[0].live) throw Error(changed);
  return matches[0];
}

function tabGroup(data, target) {
  const { workspaceKey, hostId, tabId, sessionId } = target;
  const frames = data?.snapshots?.filter(f => f?.worktree === hostId + "|" + workspaceKey ||
    (hostId === "local" && f?.worktree === workspaceKey));
  const frame = frames?.length === 1 && frames[0];
  const tabs = frame?.tabs?.filter(t => t?.id === tabId);
  if (tabs?.length !== 1 || tabs[0].type !== "agent-session" || tabs[0].sessionId !== sessionId)
    throw Error("标签页已不存在或已变更");
  const groups = frame.tabGroups?.filter(g => Array.isArray(g?.tabOrder) && g.tabOrder.includes(tabId));
  if (groups?.length !== 1 || !valid(groups[0].id)) throw Error(changed);
  return groups[0];
}

function focused(list) {
  const matches = list.windows.filter(w => w.live && w.focused);
  return matches.length === 1 ? matches[0] : null;
}

function isMainOnly(list) {
  return list.windows.length === 1 && list.windows[0].windowKey === "main" && list.windows[0].live;
}

export function windowNavigation(call) {
  async function currentView(onMainOnly) {
    // Passive refresh must keep working on Orca versions without window.list.
    let list;
    try {
      list = await call("client.windows");
    } catch {
      return;
    }
    if (!list) return;
    if (isMainOnly(list)) onMainOnly?.();
    if (list.windows.length < 2) return;
    const view = focused(list)?.view;
    if (view?.activeWorkspace) return view;
  }

  async function route(target, { stopped, log, signal, mainOnly }) {
    function check() {
      signal?.throwIfAborted();
      const reason = stopped?.();
      if (reason) throw Error(reason);
    }
    async function read() {
      check();
      const list = await call("client.windows", null, { signal, log });
      check();
      return list;
    }
    if (mainOnly) return check();
    const list = await read();
    if (isMainOnly(list)) return;
    const split = target.tabId && list.windows.some(w =>
      w.claims?.some(c => c.kind === "group" && sameWorkspace(c, target)));
    async function readGroup() {
      if (!split) return;
      check();
      const data = await call("session.tabs.listAll", null, { signal, timeoutMs: 400 });
      check();
      return tabGroup(data, target);
    }
    const group = await readGroup();
    const owner = ownerOf(list, target, group);
    log("window owner=" + (owner.windowKey === "main" ? "main" : split ? "split" : "secondary"));
    function current(state, expectedGroup = group) {
      if (ownerOf(state, target, expectedGroup).windowKey !== owner.windowKey) throw Error(changed);
      const window = focused(state);
      return window?.windowKey === owner.windowKey ? window : null;
    }
    if (!current(list)) {
      check();
      await call("client.focusWindow", { windowKey: owner.windowKey }, { signal });
      for (let i = 0; !current(await read()); i++) {
        if (i === 4) throw Error(unfocused);
        await delay(40);
      }
      log("window focus confirmed");
    }
    return {
      hasGroup: !!group,
      async active() {
        const window = current(await read());
        if (!window) throw Error(unfocused);
        return sameWorkspace(window.view?.activeWorkspace, target);
      },
      async confirm() {
        for (let i = 0; i < 4; i++) {
          if (i) await delay(50);
          const liveGroup = await readGroup();
          const window = current(await read(), liveGroup);
          if (!window) throw Error(unfocused);
          if (!sameWorkspace(window.view?.activeWorkspace, target)) continue;
          if (liveGroup) {
            const view = window.view?.split;
            if (liveGroup.activeTabId !== target.tabId ||
                (view?.activeGroupId && view.activeGroupId !== liveGroup.id) ||
                (view?.activeTabId && view.activeTabId !== target.tabId &&
                  view.activeTabId !== "structured-agent-session-" + target.sessionId)) continue;
          }
          log("window destination confirmed");
          return;
        }
        throw Error(unfocused);
      },
    };
  }
  return { route, currentView };
}

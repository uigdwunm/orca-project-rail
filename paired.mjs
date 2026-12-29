// IDs are only unique within a Runtime. Never select a client from panel input.
const prefix = "rail-paired:";
function scope(host, id) {
  return id && prefix + host + "|" + id;
}

function connection(host, call) {
  const key = id => scope(host, id);
  function raw(id) {
    if (typeof id !== "string" || !id.startsWith(prefix + host + "|"))
      throw Error("工作区已变更，请刷新");
    return id.slice(prefix.length + host.length + 1);
  }
  async function request(method, params, options) {
    const input = { ...params };
    if (input.worktree) input.worktree = "id:" + raw(input.worktree.slice(3));
    for (const field of ["tabId", "sessionId", "chatId"])
      if (input[field]) input[field] = raw(input[field]);
    const result = await call(method, params ? input : null, options);
    if (method === "chat.inventory")
      return { ...result, snapshots: result.snapshots.map(s => ({
        worktree: key(s.worktree), activeTabId: key(s.activeTabId),
        ...(s.missingIdentity && { missingIdentity: true }),
        tabs: s.tabs?.map(t => ({ type: t.type, id: key(t.id), sessionId: key(t.sessionId), hostId: t.hostId })),
      })) };
    if (method === "worktree.ps")
      return { worktrees: result.worktrees.map(w => ({
        ...w, worktreeId: key(w.worktreeId), repoId: key(w.repoId),
      })) };
    if (method === "session.tabs.activate") {
      const active = result?.tabs?.find(t => t.id === result.activeTabId);
      return {
        activeTabId: key(result?.activeTabId),
        worktree: key(result?.worktree),
        sessionId: key(active?.sessionId),
      };
    }
    if (method === "worktree.activate")
      return { ...result, worktreeId: key(result?.worktreeId) };
    if (method === "agentSession.reveal")
      return { ...result, workspaceId: key(result.workspaceId), sessionId: key(result.sessionId) };
    return result;
  }
  return { host, call, request, raw };
}

function qualify(host, data) {
  const { botProject } = data;
  const key = id => scope(host, id);
  for (const project of [...data.projects, botProject]) {
    if (project !== botProject) {
      project.key = key(project.key);
      project.host = host;
    }
    for (const w of project.items) {
      w.nativeWorkspace = w.key;
      w.key = key(w.key);
      for (const t of w.items) {
        t.key = key(t.key);
        t.nativeSession = t.sessionId;
        t.sessionId = key(t.sessionId);
        if (t.bot) Object.assign(t, { workspace: w.key, remoteHost: host, nativeWorkspace: w.nativeWorkspace });
      }
    }
  }
  data.hiddenProjectIds = data.hiddenProjectIds?.map(key);
  return data;
}

export function pairedServers(connect, makeReader, changed, now = Date.now) {
  const states = new Map();
  let focused, localSelection;

  async function refresh(state, inventory) {
    const { host, call } = state;
    try {
      // A close check already reads the native inventory after the mutation.
      const read = makeReader(inventory ? async (method, ...args) => {
        if (method === "chat.inventory") {
          const verified = await inventory;
          if (verified || states.get(host) !== state) return verified;
        }
        return call(method, ...args);
      } : call, { getHosts: null });
      const data = qualify(host, await read({ pairedSnapshot: true }));
      if (states.get(host) !== state) return;
      state.data = data;
    } catch (error) {
      if (states.get(host) !== state) return;
      if (state.data !== null) console.warn("Paired Orca snapshot unavailable", error.code || error.name);
      state.data = null;
    } finally {
      if (states.get(host) === state) {
        state.pending = null;
        state.checked = now();
        // The close handler notifies panels after clearing its pending marker.
        if (!inventory) changed();
      }
    }
  }

  function sync(omitted, names, force) {
    for (const host of states.keys())
      if (!omitted.has(host) || !names.has(host)) states.delete(host);
    const pending = [];
    for (const host of omitted) {
      if (!host.startsWith("runtime:") || !names.has(host)) continue;
      let state = states.get(host);
      if (!state) {
        try {
          state = connection(host, connect(decodeURIComponent(host.slice(8))));
          states.set(host, state);
        } catch (error) {
          console.warn("Paired Orca connection unavailable", error.code || error.name);
          continue;
        }
      }
      if (!state.pending && (force || state.checked == null || now() - state.checked >= 4500))
        state.pending = refresh(state);
      if (state.pending) pending.push(state.pending);
    }
    return pending;
  }

  function merge(omitted, projects, botProject, bots, hidden, incomplete, view) {
    if (!states.size) {
      focused = null;
      return { missing: omitted.size, warnings: [] };
    }
    const local = [...projects, botProject].flatMap(p => p.items).find(w => w.active);
    const selection = JSON.stringify([local?.key, local?.items.find(t => t.active)?.key]);
    // Only a confirmed navigation can seed the fast path. A manual switch can invalidate it.
    const active = view?.activeWorkspace;
    if (active && focused) {
      if (active.hostId !== focused.host || scope(active.hostId, active.workspaceKey) !== focused.workspace)
        focused = null;
    } else if (local && selection !== localSelection) focused = null;
    localSelection = selection;
    if (!states.get(focused?.host)?.data) focused = null;
    const missing = new Set(omitted);
    const warnings = [];
    for (const [host, state] of states) {
      if (!state.data) continue;
      const data = structuredClone(state.data);
      if (data.layoutComplete) missing.delete(host);
      if (data.warning) warnings.push(data.warning);
      // Local catalog entries can be empty projections of the paired server.
      for (let i = projects.length - 1; i >= 0; i--)
        if (projects[i].host === host && !projects[i].items.length) projects.splice(i, 1);
      for (const p of [...data.projects, data.botProject]) {
        for (const w of p.items) {
          if (w.tabsMissing) incomplete.add(w.key);
          w.active = active ? active.hostId === host && active.workspaceKey === w.nativeWorkspace
            : focused?.host === host && focused.workspace === w.key;
          const tab = view?.split?.activeTabId;
          for (const t of w.items) {
            if (!w.active) t.active = false;
            else if (tab) t.active = !t.tabError && (t.key === scope(host, tab) ||
              tab === "structured-agent-session-" + t.nativeSession);
          }
        }
      }
      projects.push(...data.projects);
      hidden.push(...(data.hiddenProjectIds ?? []));
      botProject.items.push(...data.botProject.items);
      bots.items.push(...data.bots.items);
    }
    if (focused && local) {
      local.active = false;
      for (const t of local.items) t.active = false;
    }
    return { missing: missing.size, warnings };
  }

  function route(workspace) {
    const separator = workspace.indexOf("|");
    if (separator < 0 || !workspace.startsWith(prefix)) return;
    const state = states.get(workspace.slice(prefix.length, separator));
    if (!state?.data) throw Error("远程主机暂不可用");
    return state;
  }

  // Only a session-derived reference is safe to reuse. Opaque tab IDs can
  // be reassigned. Allow one polling interval plus a second for the refresh.
  function cachedChat(state, project, workspace, tab) {
    const age = now() - state.checked;
    if (!state.data.layoutComplete || !(age >= 0 && age <= 6000)) return;
    const p = state.data.projects.find(p => p.key === project);
    const w = p?.items.find(w => w.key === workspace);
    if (!w || w.tabsMissing) return;
    const target = w.items.find(t => t.key === tab);
    if (!target?.nativeSession || state.raw(tab) !== "agent-session:" + target.nativeSession) return;
    const focus = !focused ? "unknown"
      : focused.host === state.host && focused.workspace === workspace ? "same" : "other";
    return { target, focus };
  }

  function after(state, selected, workspace, inventory) {
    if (selected) focused = state ? { host: state.host, workspace } : null;
    if (!state || states.get(state.host) !== state) return;
    // Discard reads started before the mutation, including late failures.
    const next = { ...state };
    if (!selected) next.checked = undefined;
    states.set(state.host, next);
    next.pending = refresh(next, inventory);
    return next.pending;
  }
  // An event can arrive after our own navigation. Do not erase a matching
  // selection or infer the visible tab from a workspace-only notification.
  async function reconcileFocus(readWindow) {
    if (!focused) return;
    const previous = focused;
    const view = await readWindow();
    if (focused === previous && (view?.hostId !== previous.host ||
        scope(previous.host, view.workspaceKey) !== previous.workspace)) focused = null;
  }
  return { sync, merge, route, cachedChat, after, reconcileFocus, dispose: () => states.clear() };
}

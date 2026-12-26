// Orca may finish a bot run without ever creating a tab. Only keep IDs
// in storage. Never persist the prompt or reply returned by bots.chats.
const publicationWindow = 60_000;
const activeStateLifetime = 5 * 60_000;
const activeStates = new Set(["working", "blocked", "waiting", "permission", "unconfirmed"]);
const terminalStates = new Set(["done", "failed", "interrupted"]);

export function backgroundChats(call, storage, now = Date.now) {
  const cache = new Map();
  let owners, checked = -Infinity;

  async function save(entry, known, pending) {
    const value = { known: [...known], pending: [...pending] };
    if (JSON.stringify(value) !== JSON.stringify(entry.saved))
      await storage.set(entry.key, value);
    entry.saved = value;
  }

  async function list(w, tabs, events, resume, warn) {
    const workspace = w.worktreeId;
    if (!owners || now() - checked >= 60000 || !owners.has(workspace)) {
      const { bots } = await call("bots.list", {});
      owners = new Map(bots.map(b => ["folder:" + b.folderWorkspaceId, b.id]));
      checked = now();
    }
    const botId = owners.get(workspace);
    if (!botId) return [];
    let entry = cache.get(botId);
    if (!entry) {
      const key = "botChats-" + botId;
      const saved = await storage.get(key);
      if (saved != null && ![saved.known, saved.pending].every(
        ids => Array.isArray(ids) && ids.every(id => typeof id === "string"),
      )) throw Error("Bot 对话记录无效");
      entry = { key, saved, updated: -Infinity, states: new Map() };
      cache.set(botId, entry);
    }
    const open = new Set(tabs.map(t => t.sessionId));
    const changes = events.filter(e => e?.workspace === workspace && !open.has(e.id));
    // A notification can precede bots.chats, including during a failed refresh.
    const time = now();
    for (const [id, event] of entry.states) {
      const age = time - event.receivedAt;
      if (open.has(id) || (!entry.rows?.has(id) && age >= publicationWindow) ||
          (activeStates.has(event.state) && age >= activeStateLifetime))
        entry.states.delete(id);
    }
    for (const e of changes) {
      if (typeof e.id !== "string" || !e.id ||
          !(activeStates.has(e.state) || terminalStates.has(e.state))) continue;
      const receivedAt = Number.isFinite(e.receivedAt) ? Math.min(time, e.receivedAt) : time;
      if (receivedAt < entry.states.get(e.id)?.receivedAt) continue;
      if (activeStates.has(e.state) && time - receivedAt >= activeStateLifetime) continue;
      const stateStartedAt = Number.isFinite(e.stateStartedAt) && e.stateStartedAt > 0
        ? e.stateStartedAt : undefined;
      entry.states.set(e.id, { state: e.state, receivedAt, stateStartedAt });
    }
    if (resume || changes.length || now() - entry.updated >= 60000 || entry.retry) {
      try {
        const { chats } = await call("bots.chats", { botId, excludeWorkers: true });
        const rows = new Map();
        for (const chat of chats) {
          if (!chat?.id || typeof chat.id !== "string" || !Number.isFinite(chat.lastActivityAt))
            throw Error("Bot 对话信息无效");
          if (!chat.home && !chat.closed)
            rows.set(chat.id, { title: chat.title, time: chat.lastActivityAt });
        }
        entry.rows = rows;
        entry.updated = now();
        // A status notification may precede publication of the new chat.
        entry.retry = changes.some(e => !rows.has(e.id) && !open.has(e.id));
      } catch (error) {
        entry.retry = true;
        if (!entry.rows) throw error;
        warn(error);
      }
    }
    const known = new Set(entry.saved?.known);
    const pending = new Set(entry.saved?.pending);
    const result = [];
    for (const [id, row] of entry.rows) {
      if (open.has(id)) pending.delete(id);
      else if (entry.saved && !known.has(id)) pending.add(id);
      if (!pending.has(id)) continue;
      const live = w.agents.find(a => a.paneKey?.startsWith("structured-agent-session-" + id + ":"));
      const event = entry.states.get(id);
      result.push({
        type: "agent-session", id: "agent-session:" + id, sessionId: id,
        title: row.title, background: true, time: row.time,
        chatStatus: live ?? {
          state: event?.state ?? "done",
          stateStartedAt: event?.stateStartedAt ?? row.time,
        },
      });
    }
    for (const id of pending) if (!entry.rows.has(id)) pending.delete(id);
    for (const id of entry.states.keys()) {
      if (!pending.has(id) && (known.has(id) || entry.rows.has(id))) entry.states.delete(id);
    }
    await save(entry, entry.rows.keys(), pending);
    return result;
  }

  async function dismiss(workspace, id) {
    const entry = cache.get(owners?.get(workspace));
    if (!entry?.saved?.pending.includes(id)) throw Error("后台对话已变更，请刷新");
    await save(entry, entry.saved.known, entry.saved.pending.filter(x => x !== id));
    entry.states.delete(id);
  }
  return { list, dismiss };
}

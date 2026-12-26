// Orca may finish a bot run without ever creating a tab. Only keep IDs
// in storage. Never persist the prompt or reply returned by bots.chats.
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
      for (const e of changes) if (entry.rows.has(e.id)) entry.states.set(e.id, e);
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
      const state = ["failed", "interrupted"].includes(event?.state) ? event.state : "done";
      result.push({
        type: "agent-session", id: "agent-session:" + id, sessionId: id,
        title: row.title, background: true, time: row.time,
        chatStatus: live ?? { state, stateStartedAt: row.time },
      });
    }
    for (const id of pending) if (!entry.rows.has(id)) pending.delete(id);
    for (const id of entry.states.keys()) if (!pending.has(id)) entry.states.delete(id);
    await save(entry, entry.rows.keys(), pending);
    return result;
  }

  async function dismiss(workspace, id) {
    const entry = cache.get(owners?.get(workspace));
    if (!entry?.saved?.pending.includes(id)) throw Error("后台对话已变更，请刷新");
    await save(entry, entry.saved.known, entry.saved.pending.filter(x => x !== id));
  }
  return { list, dismiss };
}

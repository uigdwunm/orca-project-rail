import { createStorageWriter } from "./storage-writer.mjs";

const publicationWindow = 60_000;
const activeStateLifetime = 5 * 60_000;
const activeStates = new Set(["working", "blocked", "waiting", "permission", "unconfirmed"]);
const terminalStates = new Set(["done", "failed", "interrupted"]);
const outcomes = new Set(["success", "failure", "failed", "interruption", "cancellation", "superseded", "unconfirmed"]);

function cachedResult(outcome, interrupted) {
  if (outcomes.has(outcome)) return { mainAgent: { outcome } };
  return interrupted === true ? { interrupted: true } : {};
}

function chatRows(chats) {
  const rows = new Map();
  for (const chat of chats) {
    if (typeof chat?.id !== "string" || !chat.id || !Number.isFinite(chat.lastActivityAt))
      throw Error("Bot 对话信息无效");
    if (!chat.home && !chat.closed)
      rows.set(chat.id, { title: chat.title, time: chat.lastActivityAt });
  }
  return rows;
}

// Only known and pending IDs go to storage. Titles and event metadata stay in memory.
function save(entry) {
  entry.writer.save({ known: [...entry.rows.keys()], pending: [...entry.pending] });
}

function updateStates(entry, events, time) {
  for (const [id, event] of entry.states) {
    const age = time - event.receivedAt;
    if (entry.open.has(id) || (!entry.rows?.has(id) && age >= publicationWindow) ||
        (activeStates.has(event.state) && age >= activeStateLifetime))
      entry.states.delete(id);
  }
  for (const e of events) {
    if (typeof e.id !== "string" || !e.id ||
        !(activeStates.has(e.state) || terminalStates.has(e.state))) continue;
    const receivedAt = Number.isFinite(e.receivedAt) ? Math.min(time, e.receivedAt) : time;
    if (receivedAt < entry.states.get(e.id)?.receivedAt) continue;
    if (activeStates.has(e.state) && time - receivedAt >= activeStateLifetime) continue;
    const stateStartedAt = Number.isFinite(e.stateStartedAt) && e.stateStartedAt > 0
      ? e.stateStartedAt : undefined;
    entry.states.set(e.id, {
      state: e.state, receivedAt, stateStartedAt,
      monitoring: e.workingMode === "monitoring",
      result: cachedResult(e.outcome, e.interrupted),
    });
  }
}

// The CLI roster also includes bots reachable through other computers.
// Only entries native to the queried environment can own its Bot homes.
export function botOwners(bots) {
  const owners = new Map();
  for (const bot of bots) {
    if (bot?.server != null) continue;
    if (typeof bot?.id !== "string" || !bot.id.trim() ||
        typeof bot.name !== "string" || !bot.name.trim())
      throw Error("Orca CLI Bot 列表格式无效");
    const name = bot.name.trim();
    owners.set(name, owners.has(name) ? null : bot.id);
  }
  return owners;
}

export function backgroundChats(call, storage, now = Date.now, notify = () => {}, warn = () => {}) {
  const cache = new Map(), queued = new Set();
  let owners, checking, checked = -Infinity, active = 0, disposed = false;

  async function ownerFor(name) {
    // One successful listing covers missing owners until the next panel poll.
    const ttl = owners?.get(name) ? 60000 : 4500;
    if (!owners || now() - checked >= ttl) {
      checking ??= Promise.resolve(call("bots.list", {})).then(({ bots }) => {
        owners = botOwners(bots);
        checked = now();
      }).finally(() => { checking = undefined; });
      await checking;
    }
    return owners.get(name);
  }

  async function refresh(entry) {
    const botId = await ownerFor(entry.name);
    await entry.previousSave;
    if (disposed || cache.get(entry.workspace) !== entry) return;
    if (entry.botId && entry.botId !== botId) {
      // A reused folder must never write the new owner's IDs to the old key.
      const hadRows = entry.pending.size > 0;
      void entry.writer?.dispose();
      entry.writer = entry.rows = undefined;
      entry.pending.clear();
      entry.states.clear();
      if (hadRows) notify();
    }
    entry.botId = botId;
    if (!botId) throw Object.assign(Error("无法唯一识别 Bot，请刷新"), { code: "bot_owner_unresolved" });
    const key = "botChats-" + botId;
    let saved;
    if (!entry.rows) {
      saved = await storage.get(key);
      if (saved != null && ![saved.known, saved.pending].every(
        ids => Array.isArray(ids) && ids.every(id => typeof id === "string"),
      )) throw Error("Bot 对话记录无效");
    }
    if (disposed || cache.get(entry.workspace) !== entry) return;
    const { chats } = await call("bots.chats", { botId, excludeWorkers: true });
    if (disposed || cache.get(entry.workspace) !== entry) return;
    const rows = chatRows(chats);
    // Merge against the latest native tabs and dismissals, not the state at
    // request start. The first successful discovery establishes the baseline.
    const known = entry.rows ?? (saved && new Set(saved.known));
    const pending = new Set(entry.rows ? entry.pending : saved?.pending);
    for (const id of pending) if (!rows.has(id) || entry.open.has(id)) pending.delete(id);
    for (const id of rows.keys())
      if (known && !known.has(id) && !entry.open.has(id)) pending.add(id);

    const changed = pending.size !== entry.pending.size || [...pending].some(id =>
      !entry.pending.has(id) || rows.get(id).title !== entry.rows.get(id).title ||
      rows.get(id).time !== entry.rows.get(id).time);
    const dirty = !known || known.size !== rows.size || [...rows.keys()].some(id => !known.has(id))
      || pending.size !== (entry.rows ? entry.pending.size : saved?.pending.length);
    entry.rows = rows;
    entry.pending = pending;
    entry.writer ??= createStorageWriter(value => storage.set(key, value), "Bot 对话记录尚未保存", warn);
    for (const id of entry.states.keys())
      if (!pending.has(id) && (known?.has(id) || rows.has(id))) entry.states.delete(id);
    if (dirty) save(entry);
    return changed;
  }

  // The panel's existing poll and events drive discovery. No independent timer.
  function pump() {
    while (!disposed && active < 3 && queued.size) {
      const entry = queued.values().next().value;
      queued.delete(entry);
      active++;
      entry.busy = true;
      refresh(entry).then(changed => {
        const recovered = entry.error;
        entry.error = undefined;
        if (!disposed && (changed || recovered)) notify();
      }, error => {
        if (!disposed && !entry.error) {
          entry.error = error;
          notify();
        }
      }).finally(() => {
        active--;
        entry.busy = false;
        pump();
      });
    }
  }

  function list(w, tabs, events, resume, report, { navigation, poll } = {}) {
    const workspace = w.worktreeId;
    const name = w.bot.trim();
    let entry = cache.get(workspace), previousSave;
    if (entry && entry.name !== name) {
      if (navigation) return [];
      queued.delete(entry);
      previousSave = entry.writer?.dispose() ?? entry.previousSave;
      checked = -Infinity;
      entry = undefined;
    }
    if (!entry) {
      if (navigation) return [];
      entry = { workspace, name, previousSave, pending: new Set(), states: new Map() };
      cache.set(workspace, entry);
      poll = true;
    }
    const open = new Set(tabs.map(t => t.sessionId));
    const time = now();
    if (!navigation) {
      entry.open = open;
      const changes = events.filter(e => e?.workspace === workspace && !open.has(e.id));
      updateStates(entry, changes, time);
      let removed = false;
      for (const id of open) if (entry.pending.delete(id)) removed = true;
      if (removed) save(entry);
      if (!entry.busy && (poll || resume || changes.length)) {
        queued.add(entry);
        pump();
      }
      const saveWarning = entry.writer?.warning;
      if (entry.error || saveWarning) report(entry.error, saveWarning);
    }
    const result = [];
    for (const id of entry.pending) {
      if (open.has(id)) continue;
      const row = entry.rows.get(id);
      const live = w.agents.find(a => a.paneKey?.startsWith("structured-agent-session-" + id + ":"));
      // A completed live agent may disappear before another event arrives.
      if (live && !navigation) {
        entry.states.set(id, {
          state: live.state,
          monitoring: live.workingMode === "monitoring",
          result: cachedResult(live.mainAgent?.outcome, live.interrupted),
          stateStartedAt: live.stateStartedAt ?? live.mainAgent?.stateStartedAt,
          receivedAt: time,
        });
      }
      const event = entry.states.get(id);
      const expired = activeStates.has(event?.state) && time - event.receivedAt >= activeStateLifetime;
      result.push({
        type: "agent-session", id: "agent-session:" + id, sessionId: id,
        title: row.title, background: true, time: row.time,
        chatStatus: live ?? {
          state: expired ? "done" : event?.state ?? "done",
          stateStartedAt: event?.stateStartedAt ?? row.time,
          ...(event?.monitoring && !expired && { workingMode: "monitoring" }),
          ...event?.result,
        },
      });
    }
    return result;
  }

  function dismiss(workspace, id) {
    const entry = cache.get(workspace);
    if (!entry?.pending.delete(id)) throw Error("后台对话已变更，请刷新");
    entry.states.delete(id);
    save(entry);
  }

  function dispose() {
    disposed = true;
    queued.clear();
    return Promise.all([...cache.values()].map(entry => entry.writer?.dispose()));
  }
  function owner(workspace, name) {
    const entry = cache.get(workspace);
    if (entry?.name === name && now() - checked < 60000 && owners?.get(name) === entry.botId)
      return entry.botId;
  }
  return { list, dismiss, dispose, owner };
}

import { createStorageWriter, retryDelay } from "./storage-writer.mjs";

function validRecord(row) {
  return [row?.project, row?.workspace, row?.session, row?.name].every(
    value => typeof value === "string" && value.length > 0,
  ) && Number.isSafeInteger(row.closedAt) && row.closedAt > 0;
}

// New closures precede the saved list. Keep the first occurrence of a session.
function retain(rows, excluded) {
  const counts = new Map(), seen = new Set();
  return rows.filter(row => {
    if (excluded.has(row.session) || seen.has(row.session)) return false;
    seen.add(row.session);
    const count = counts.get(row.project) ?? 0;
    if (count >= 30) return false;
    counts.set(row.project, count + 1);
    return true;
  });
}

export function recentHistory(storage, warn = () => {}) {
  const writer = createStorageWriter(
    rows => storage.set("recentClosed", rows), "最近关闭记录尚未保存", warn,
  );
  let previous = new Map(), entries = [];
  // Sessions observed since startup supersede their stored records, even
  // when a reopened tab or its entire workspace has since disappeared.
  let observed = new Set();
  let failures = 0, timer, disposed = false, readWarning;

  function retry(cause) {
    timer = setTimeout(load, retryDelay(failures++));
    if (failures === 2) {
      readWarning = "最近关闭记录读取失败，暂时只显示本次记录";
      warn(readWarning, new Error(readWarning, { cause }));
    }
  }

  async function load() {
    const attempt = failures;
    timer = setTimeout(() => retry(new Error("最近关闭记录读取超时")), 10000);
    let saved;
    try {
      saved = (await storage.get("recentClosed")) ?? [];
      if (!Array.isArray(saved) || !saved.every(validRecord))
        throw Error("最近关闭记录无效");
    } catch (cause) {
      if (disposed || attempt !== failures) return;
      clearTimeout(timer);
      retry(cause);
      return;
    }
    if (disposed || attempt !== failures) return;
    clearTimeout(timer);
    readWarning = undefined;
    const fresh = entries.length > 0;
    entries = retain([...entries, ...saved.filter(row => !observed.has(row.session))], previous);
    observed = undefined;
    if (fresh || entries.length !== saved.length) writer.save(entries);
  }

  // Only in-memory comparison runs inside the navigation queue.
  function track(projects, { incompleteWorkspaces, layoutComplete = true } = {}) {
    const open = new Map(),
      owners = new Map();
    for (const p of projects) {
      p.recent = [];
      for (const w of p.items) {
        owners.set(w.key, p);
        for (const t of w.items) {
          const session = t.sessionId;
          open.set(session, {
            project: p.key,
            workspace: w.key,
            session,
            name: t.name || "New chat",
            ...(!t.name && { unnamed: true }),
          });
        }
      }
    }
    const closedAt = Date.now();
    const closed = [];
    for (const [session, tab] of previous) {
      if (open.has(session)) continue;
      const owner = owners.get(tab.workspace);
      if (!owner) {
        // A partial inventory cannot establish removal or archival.
        if (!layoutComplete) open.set(session, tab);
        continue;
      }
      if (owner.key !== tab.project) continue;
      if (incompleteWorkspaces?.has(tab.workspace)) open.set(session, tab);
      else closed.push({ ...tab, closedAt });
    }
    previous = open;
    if (observed) for (const id of open.keys()) observed.add(id);
    const next = retain([...closed, ...entries], open);
    if (!observed && (closed.length || next.length !== entries.length)) writer.save(next);
    entries = next;
    for (const row of entries) {
      const project = owners.get(row.workspace);
      if (project?.key === row.project) project.recent.push(row);
    }
    return readWarning || writer.warning;
  }

  track.dispose = () => {
    disposed = true;
    clearTimeout(timer);
    return writer.dispose();
  };
  void load();
  return track;
}

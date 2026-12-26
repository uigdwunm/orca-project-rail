// Compare each workspace against its last complete observation.
export function recentHistory(storage) {
  let previous = new Map(),
    entries,
    dirty = false;
  return async (projects, sessions, { incompleteWorkspaces, layoutComplete = true } = {}) => {
    const open = new Map(),
      owners = new Map();
    for (const p of projects) {
      p.recent = [];
      for (const w of p.items) {
        owners.set(w.key, p);
        for (const t of w.items) {
          const session = sessions.get(t);
          open.set(session, {
            project: p.key,
            workspace: w.key,
            session,
            name: t.name,
          });
        }
      }
    }
    if (!entries) {
      const saved = (await storage.get("recentClosed")) ?? [];
      if (
        !Array.isArray(saved) ||
        !saved.every(
          (r) =>
            [r?.project, r?.workspace, r?.session, r?.name].every(
              (v) => typeof v === "string" && v.length,
            ) &&
            Number.isSafeInteger(r.closedAt) &&
            r.closedAt > 0,
        )
      )
        throw Error("最近关闭记录无效");
      entries = saved;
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
    const counts = new Map();
    const next = [...closed, ...entries].filter((r) => {
      if (open.has(r.session)) return false;
      const count = counts.get(r.project) ?? 0;
      if (count >= 30) return false;
      counts.set(r.project, count + 1);
      const project = owners.get(r.workspace);
      if (project?.key === r.project) project.recent.push(r);
      return true;
    });
    dirty ||= closed.length > 0 || next.length !== entries.length;
    entries = next;
    if (dirty) {
      await storage.set("recentClosed", entries);
      dirty = false;
    }
  };
}

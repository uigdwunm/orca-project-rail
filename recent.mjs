// Only compare complete snapshots. A hidden or removed workspace is not a close.
export function recentHistory(storage) {
  let previous = new Map(),
    entries,
    dirty = false;
  return async (projects, sessions) => {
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
    for (const [session, tab] of previous)
      if (!open.has(session) && owners.get(tab.workspace)?.key === tab.project)
        closed.push({ ...tab, closedAt });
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

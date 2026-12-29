function createLayoutSync(temporarilyOpen) {
  let current;
  const pending = new Map();
  const retiredWorkers = new Set();
  function enqueue(operation) {
    const operationId = crypto.getRandomValues(new Uint32Array(4)).join("-");
    pending.set(operationId, operation);
    return { ...operation, operationId };
  }
  function accept(update, snapshot = false) {
    if (!update) return false;
    // Only serialized snapshots establish the Worker identity. Posts and replies may arrive late.
    if (update.workerId !== current?.workerId) {
      if (!snapshot || retiredWorkers.has(update.workerId)) return false;
      if (current) retiredWorkers.add(current.workerId);
      pending.clear();
      current = undefined;
    }
    const settled = pending.delete(update.operationId);
    if (update.revision <= current?.revision) return settled;
    for (const token of temporarilyOpen)
      if (update.folds[token] > (current?.revision ?? 0)) temporarilyOpen.delete(token);
    current = update;
    return true;
  }
  function order(items, keys) {
    const rank = new Map(keys.map((key, i) => [key, i]));
    items.sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity));
  }
  function replay(projects, bots, op) {
    const project = projects.find(p => p.key === op.projectId);
    if (op.type !== "move") {
      const group = op.type === "setBotsFold" ? bots : op.type === "setProjectFold" ? project
        : project?.items.find(w => w.key === op.workspaceId);
      if (group) group.fold = op.folded;
      return;
    }
    const list = op.level === "project" ? projects : project?.items;
    if (!list) return;
    const slots = new Set(op.visibleIds);
    const rows = list.filter(x => slots.has(x.key));
    const index = rows.findIndex(x => x.key === op.id);
    if (index < 0) return;
    const [row] = rows.splice(index, 1);
    const to = op.beforeId === null ? rows.length : rows.findIndex(x => x.key === op.beforeId);
    if (to < 0) return;
    rows.splice(to, 0, row);
    let next = 0;
    for (const [i, x] of list.entries()) if (slots.has(x.key)) list[i] = rows[next++];
  }
  function restore(projects, bots) {
    const layout = current?.preferences;
    if (!layout) return;
    if (bots) bots.fold = layout.bots.folded && !temporarilyOpen.has(bots.token);
    order(projects, layout.projectOrder);
    for (const p of projects) {
      const project = layout.projects[p.key];
      if (!project) continue;
      p.fold = project.folded && !temporarilyOpen.has(p.token);
      order(p.items, project.workspaceOrder);
      for (const w of p.items) w.fold = project.workspaces[w.key]?.folded === true && !temporarilyOpen.has(w.token);
    }
  }
  function apply(projects, bots, snapshot, unassigned) {
    // Fresh snapshots already carry Worker order and folds.
    if (!snapshot || snapshot.workerId !== current?.workerId || snapshot.revision !== current?.revision)
      restore(projects, bots);
    if (unassigned && current?.preferences) {
      unassigned.fold = current.preferences.unassignedFolded === true && !temporarilyOpen.has(unassigned.token);
    }
    for (const operation of pending.values()) {
      if (unassigned && operation.type === "setUnassignedFold")
        unassigned.fold = operation.folded;
      else replay(projects, bots, operation);
    }
  }
  return { accept, apply, enqueue, reject: id => pending.delete(id) };
}

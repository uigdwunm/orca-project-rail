import { readLayout, createLayoutWriter } from "./layout-storage.mjs";

function order(items, keys) {
  if (!keys) return;
  const rank = new Map(keys.map((key, i) => [key, i]));
  items.sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity));
}

function reconcile(layout, groups, hidden, complete) {
  // Only a full catalog can remove keys. Hidden projects keep their slots.
  const keep = id => groups.has(id) || hidden.has(id);
  if (hidden) {
    layout.projectOrder = layout.projectOrder.filter(keep);
    for (const id of Object.keys(layout.projects))
      if (!keep(id)) delete layout.projects[id];
  }
  layout.projectOrder = [...new Set([...layout.projectOrder, ...groups.keys()])];
  for (const [id, keys] of groups) {
    const project = layout.projects[id] ??= {
      folded: false, workspaceOrder: [], workspaces: Object.create(null),
    };
    if (complete.has(id)) {
      project.workspaceOrder = project.workspaceOrder.filter(key => keys.has(key));
      for (const key of Object.keys(project.workspaces))
        if (!keys.has(key)) delete project.workspaces[key];
    }
    project.workspaceOrder = [...new Set([...project.workspaceOrder, ...keys])];
    for (const key of keys) project.workspaces[key] ??= { folded: false };
  }
}

// Track discovery independently of temporary moves, without retaining refresh snapshots.
function remember(pending, visible, hidden) {
  const { groups, complete } = pending;
  if (hidden) {
    pending.hidden = hidden;
    for (const id of groups.keys()) {
      if (!visible.has(id) && !hidden.has(id)) {
        groups.delete(id);
        complete.delete(id);
      }
    }
  }
  for (const [id, keys] of visible) {
    if (!groups.has(id)) groups.set(id, new Set());
    const seen = groups.get(id);
    if (hidden) {
      complete.add(id);
      for (const key of seen) if (!keys.has(key)) seen.delete(key);
    }
    for (const key of keys) seen.add(key);
  }
}

function setFold(layout, op, visible) {
  if (typeof op?.folded !== "boolean") return false;
  const project = visible.has(op.projectId) && layout.projects[op.projectId];
  if (op.type === "setBotsFold") layout.bots.folded = op.folded;
  else if (op.type === "setProjectFold" && project) project.folded = op.folded;
  else if (op.type === "setWorkspaceFold" && visible.get(op.projectId)?.has(op.workspaceId))
    project.workspaces[op.workspaceId].folded = op.folded;
  else return false;
  return true;
}

function move(layout, op, visible) {
  const workspace = op.level === "workspace";
  if (!workspace && (op.level !== "project" || op.projectId !== undefined)) return false;
  const group = workspace ? visible.get(op.projectId) : visible;
  if (!group || !Array.isArray(op.visibleIds)) return false;
  const slots = new Set(op.visibleIds);
  if (slots.size !== op.visibleIds.length || op.visibleIds.some(id => !group.has(id)) ||
      !slots.has(op.id) || op.id === op.beforeId ||
      (op.beforeId !== null && !slots.has(op.beforeId))) return false;

  const keys = workspace ? layout.projects[op.projectId].workspaceOrder : layout.projectOrder;
  const moved = keys.filter(id => slots.has(id) && id !== op.id);
  moved.splice(op.beforeId === null ? moved.length : moved.indexOf(op.beforeId), 0, op.id);
  let next = 0;
  for (const [index, id] of keys.entries())
    if (slots.has(id)) keys[index] = moved[next++];
  return true;
}

export function createLayout(storage, warn = () => {}) {
  const writer = createLayoutWriter(storage, warn);
  let preferences = { projects: Object.create(null), projectOrder: [], bots: { folded: false } };
  let protection, visible = new Map();
  let pending = { groups: new Map(), complete: new Set(), operations: [] };
  let failures = 0, timer, disposed = false, initialRead;

  function initialize() {
    return initialRead ??= load();
  }

  function failed() {
    timer = setTimeout(load, [1000, 3000, 10000][failures++] ?? 30000);
    if (failures === 2) {
      protection = "布局读取失败，修改尚未保存";
      warn(protection);
    }
  }

  async function load() {
    if (disposed || !pending) return;
    // A stalled storage call cannot be cancelled. Only the current attempt may recover.
    const attempt = failures;
    timer = setTimeout(failed, 10000);
    let result;
    try {
      result = await readLayout(storage);
    } catch {
      if (disposed || attempt !== failures) return;
      clearTimeout(timer);
      failed();
      return;
    }
    if (disposed || attempt !== failures) return;
    clearTimeout(timer);
    preferences = result.preferences;
    protection = result.protection;
    const { operations, groups, hidden, complete } = pending;
    pending = undefined;
    change(() => {
      reconcile(preferences, groups, hidden, complete);
      for (const op of operations) {
        if (op.type === "move") {
          const group = op.level === "workspace" ? groups.get(op.projectId) : groups;
          op.visibleIds = op.visibleIds.filter(id => group?.has(id));
          move(preferences, op, groups);
        } else setFold(preferences, op, groups);
      }
    });
    if (result.migrate) save();
  }

  function change(update) {
    const before = JSON.stringify(preferences);
    update();
    if (before === JSON.stringify(preferences)) return;
    save();
  }

  function save() {
    if (!pending && !protection) writer.save(preferences);
  }

  function apply(snapshot, { navigation = false } = {}) {
    const { projects, bots, layoutComplete } = snapshot;
    if (!navigation) {
      visible = new Map(projects.map(p => [p.key, new Set(p.items.map(w => w.key))]));
      const hidden = layoutComplete === true ? new Set(snapshot.hiddenProjectIds) : undefined;
      if (pending) remember(pending, visible, hidden);
      change(() => reconcile(preferences, visible, hidden, hidden ? visible : new Set()));
    }
    bots.fold = preferences.bots.folded;
    order(projects, preferences.projectOrder);
    for (const p of projects) {
      const project = preferences.projects[p.key];
      p.fold = project?.folded === true;
      order(p.items, project?.workspaceOrder);
      for (const w of p.items) w.fold = project?.workspaces[w.key]?.folded === true;
    }
    if (navigation) return snapshot;
    if (protection || writer.warning)
      snapshot.warning = [snapshot.warning, protection || writer.warning].filter(Boolean).join(" · ");
    snapshot.preferences = structuredClone(preferences);
    return snapshot;
  }

  function dispatch(op) {
    let ok;
    change(() => {
      ok = op?.type === "move" ? move(preferences, op, visible) : setFold(preferences, op, visible);
    });
    if (ok && pending) pending.operations.push(structuredClone(op));
    return { ok, preferences: structuredClone(preferences) };
  }

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    return writer.dispose();
  }

  return { initialize, apply, dispatch, dispose };
}

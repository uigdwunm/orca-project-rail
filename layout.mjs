import { readLayout, createLayoutWriter } from "./layout-storage.mjs";
import { retryDelay } from "./storage-writer.mjs";

function order(items, keys) {
  if (!keys) return;
  const rank = new Map(keys.map((key, i) => [key, i]));
  items.sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity));
}

function prune(layout, retained) {
  const keep = id => retained.has(id);
  layout.projectOrder = layout.projectOrder.filter(keep);
  for (const [id, project] of Object.entries(layout.projects)) {
    if (!keep(id)) delete layout.projects[id];
    const keys = retained.get(id);
    if (!keys) continue; // Hidden projects have no workspace inventory.
    project.workspaceOrder = project.workspaceOrder.filter(key => keys.has(key));
    for (const key of Object.keys(project.workspaces))
      if (!keys.has(key)) delete project.workspaces[key];
  }
}

function reconcile(layout, groups, retained) {
  if (retained) prune(layout, retained);
  layout.projectOrder = [...new Set([...layout.projectOrder, ...groups.keys()])];
  for (const [id, keys] of groups) {
    const project = layout.projects[id] ??= {
      folded: false, workspaceOrder: [], workspaces: Object.create(null),
    };
    project.workspaceOrder = [...new Set([...project.workspaceOrder, ...keys])];
    for (const key of keys) project.workspaces[key] ??= { folded: false };
  }
}

function inventory(visible, hidden) {
  const retained = new Map(visible);
  for (const id of hidden) retained.set(id, null);
  return retained;
}

function restrictTo(groups, retained) {
  for (const [id, previous] of groups) {
    if (!retained.has(id)) groups.delete(id);
    else {
      const keys = retained.get(id);
      if (!keys) continue;
      if (!previous) groups.set(id, new Set(keys));
      else for (const key of previous) if (!keys.has(key)) previous.delete(key);
    }
  }
}

// Stored preferences survive only if every complete inventory allowed them.
function remember(pending, visible, retained) {
  const { groups, operations } = pending;
  if (retained) {
    if (pending.retained) restrictTo(pending.retained, retained);
    else pending.retained = structuredClone(retained);
    restrictTo(groups, retained);
    pending.operations = operations.filter(op => {
      if (op.type === "setBotsFold" || op.type === "setUnassignedFold") return true;
      const group = groups.get(op.projectId);
      if (op.type === "setProjectFold") return !!group;
      if (op.type === "setWorkspaceFold") return group?.has(op.workspaceId);
      const slots = op.level === "workspace" ? group : groups;
      op.visibleIds = op.visibleIds.filter(id => slots?.has(id));
      return slots?.has(op.id) && (op.beforeId === null || slots.has(op.beforeId));
    });
  }
  for (const [id, keys] of visible) {
    if (!groups.has(id)) groups.set(id, new Set());
    for (const key of keys) groups.get(id).add(key);
  }
}

function setFold(layout, op, visible) {
  if (typeof op?.folded !== "boolean") return false;
  const project = visible.has(op.projectId) && layout.projects[op.projectId];
  if (op.type === "setBotsFold") layout.bots.folded = op.folded;
  else if (op.type === "setUnassignedFold") layout.unassignedFolded = op.folded;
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
  let encoded = JSON.stringify(preferences), published;
  let protection, visible = new Map();
  let pending = { groups: new Map(), operations: [] };
  let failures = 0, timer, disposed = false, initialRead;

  function initialize() {
    return initialRead ??= load();
  }

  function failed(cause = new Error("布局读取超时")) {
    timer = setTimeout(load, retryDelay(failures++));
    if (failures === 2) {
      protection = "布局读取失败，修改尚未保存";
      warn(protection, new Error(protection, { cause }));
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
    } catch (cause) {
      if (disposed || attempt !== failures) return;
      clearTimeout(timer);
      failed(cause);
      return;
    }
    if (disposed || attempt !== failures) return;
    clearTimeout(timer);
    preferences = result.preferences;
    encoded = JSON.stringify(preferences);
    published = undefined;
    protection = result.protection;
    const { operations, groups, retained } = pending;
    pending = undefined;
    change(() => {
      reconcile(preferences, groups, retained);
      for (const op of operations) {
        if (op.type === "move") move(preferences, op, groups);
        else setFold(preferences, op, groups);
      }
    });
    if (result.migrate) save();
  }

  function change(update) {
    update();
    const next = JSON.stringify(preferences);
    if (encoded === next) return;
    encoded = next;
    published = undefined;
    save();
  }

  // Shared by snapshots and acknowledgements until preferences change.
  function publish() {
    return published ??= structuredClone(preferences);
  }

  function save() {
    if (!pending && !protection) writer.save(preferences);
  }

  function apply(snapshot, { navigation = false } = {}) {
    const { projects, bots, unassigned, layoutComplete } = snapshot;
    if (!navigation) {
      visible = new Map(projects.map(p => [p.key, new Set(p.items.map(w => w.key))]));
      const retained = layoutComplete === true ? inventory(visible, snapshot.hiddenProjectIds ?? []) : undefined;
      if (pending) remember(pending, visible, retained);
      change(() => reconcile(preferences, visible, retained));
    }
    bots.fold = preferences.bots.folded;
    if (unassigned) unassigned.fold = preferences.unassignedFolded === true;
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
    snapshot.preferences = publish();
    return snapshot;
  }

  function dispatch(op) {
    let ok;
    change(() => {
      ok = op?.type === "move" ? move(preferences, op, visible) : setFold(preferences, op, visible);
    });
    if (ok && pending) pending.operations.push(structuredClone(op));
    return { ok, preferences: publish() };
  }

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    return writer.dispose();
  }

  return { initialize, apply, dispatch, dispose };
}

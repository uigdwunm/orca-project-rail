import { readLayout, writeLayout } from "./layout-storage.mjs";

function order(items, keys) {
  if (!keys) return;
  const rank = new Map(keys.map((key, i) => [key, i]));
  items.sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity));
}

function reconcile(previous, items, complete) {
  const keys = items.map(item => item.key);
  return complete ? keys : [...new Set([...previous, ...keys])];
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
  let preferences, protection, saveWarning, visible = new Map(), writes = Promise.resolve();
  async function initialize() {
    const result = await readLayout(storage);
    preferences = result.preferences;
    protection = result.protection;
    if (result.migrate) save();
  }

  function change(update) {
    const before = JSON.stringify(preferences);
    update();
    if (before === JSON.stringify(preferences)) return;
    save();
  }

  function save() {
    if (protection) return;
    const value = structuredClone(preferences);
    writes = writes.then(async () => {
      await writeLayout(storage, value);
      saveWarning = undefined;
    }).catch(() => {
      saveWarning = "布局修改尚未保存";
      warn(saveWarning);
    });
  }

  function apply(snapshot, { navigation = false } = {}) {
    if (!preferences) return snapshot;
    const { projects, bots, layoutComplete } = snapshot;
    bots.fold = preferences.bots.folded;
    order(projects, preferences.projectOrder);
    for (const p of projects) {
      const project = preferences.projects[p.key];
      p.fold = project?.folded === true;
      order(p.items, project?.workspaceOrder);
      for (const w of p.items) w.fold = project?.workspaces[w.key]?.folded === true;
    }
    if (navigation) return snapshot;
    if (protection || saveWarning)
      snapshot.warning = [snapshot.warning, protection || saveWarning].filter(Boolean).join(" · ");

    visible = new Map(projects.map(p => [p.key, new Set(p.items.map(w => w.key))]));
    change(() => {
      const complete = layoutComplete === true;
      // A full catalog can still contain projects hidden from the sidebar.
      const hidden = new Set(snapshot.hiddenProjectIds);
      if (complete) preferences.projectOrder = preferences.projectOrder.filter(id => visible.has(id) || hidden.has(id));
      preferences.projectOrder = reconcile(preferences.projectOrder, projects, false);
      if (complete) for (const id of Object.keys(preferences.projects))
        if (!visible.has(id) && !hidden.has(id)) delete preferences.projects[id];
      for (const p of projects) {
        const project = preferences.projects[p.key] ??= {
          folded: false, workspaceOrder: [], workspaces: Object.create(null),
        };
        project.workspaceOrder = reconcile(project.workspaceOrder, p.items, complete);
        if (complete) for (const id of Object.keys(project.workspaces))
          if (!visible.get(p.key).has(id)) delete project.workspaces[id];
        for (const w of p.items) project.workspaces[w.key] ??= { folded: false };
      }
    });
    return snapshot;
  }

  function dispatch(op) {
    if (!preferences) return { ok: false };
    let ok;
    change(() => {
      ok = op?.type === "move" ? move(preferences, op, visible) : setFold(preferences, op, visible);
    });
    return { ok };
  }

  return { initialize, apply, dispatch, dispose: () => writes };
}

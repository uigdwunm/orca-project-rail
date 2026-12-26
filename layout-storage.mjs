function order(ids) {
  return Array.isArray(ids)
    ? [...new Set(ids.filter(id => typeof id === "string" && id.trim()))]
    : [];
}

function pair(key) {
  if (!key.startsWith("[")) return [];
  try {
    const value = JSON.parse(key);
    if (Array.isArray(value) && value.length === 2 &&
        value.every(id => typeof id === "string" && id.trim())) return value;
  } catch {
    // Ignore malformed legacy keys without losing unrelated preferences.
  }
  return [];
}

function legacyLayout(data) {
  const projects = Object.create(null);
  const projectOrder = order(data?.root?.order);
  for (const [key, value] of Object.entries(data ?? {})) {
    const [parent, id] = pair(key);
    if (!parent) continue;
    const [root, owner] = pair(parent);
    if (parent !== "root" && root !== "root") continue;
    const project = projects[owner ?? id] ??= {
      folded: false, workspaceOrder: [], workspaces: Object.create(null),
    };
    if (owner) project.workspaces[id] = { folded: value?.fold === true };
    else {
      project.folded = value?.fold === true;
      project.workspaceOrder = order(value?.order);
    }
  }
  return {
    projects, projectOrder,
    bots: { folded: data?.[JSON.stringify(["sections", "bots"])]?.fold === true },
  };
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function entries(value) {
  return record(value) ? Object.entries(value).filter(([id]) => id.trim()) : [];
}

function preferencesV2(data) {
  const projects = Object.create(null);
  for (const [id, project] of entries(data.projects)) {
    const workspaces = Object.create(null);
    for (const [key, workspace] of entries(project?.workspaces))
      workspaces[key] = { folded: workspace?.folded === true };
    projects[id] = {
      folded: project?.folded === true,
      workspaceOrder: order(project?.workspaceOrder),
      workspaces,
    };
  }
  return {
    projects, projectOrder: order(data.projectOrder),
    bots: { folded: data.bots?.folded === true },
  };
}

export async function readLayout(storage) {
  const data = await storage?.get("layoutV2");
  if (data?.version === 2 &&
      (Array.isArray(data.projectOrder) || record(data.projects) || record(data.bots)))
    return { preferences: preferencesV2(data) };
  const legacy = await storage?.get("layout");
  const preferences = legacyLayout(record(legacy) ? legacy : {});
  // Keep an unreadable original in place. The legacy fallback is session-only.
  if (data != null) return {
    preferences,
    protection: data.version > 2
      ? "布局版本较新，当前修改仅本次有效"
      : "布局数据损坏，已保留原件，当前修改仅本次有效",
  };
  return { preferences, migrate: record(legacy) };
}

function writeLayout(storage, { projectOrder, projects, bots }) {
  return storage?.set("layoutV2", { version: 2, projectOrder, projects, bots });
}

export function retryDelay(failures) {
  return [1000, 3000, 10000][failures] ?? 30000;
}

export function createLayoutWriter(storage, warn) {
  let failures = 0, disposed = false;
  let pending, firstChange, deadline, timer, writing, warning;

  function save(preferences) {
    if (disposed) return;
    pending = preferences;
    if (failures) return;
    const now = Date.now();
    firstChange ??= now;
    deadline = Math.min(now + 300, firstChange + 2000);
    schedule();
  }

  function schedule() {
    if (disposed || writing || !pending) return;
    clearTimeout(timer);
    if (deadline <= Date.now()) flush();
    else timer = setTimeout(flush, deadline - Date.now());
  }

  function flush() {
    const value = structuredClone(pending);
    pending = firstChange = undefined;
    writing = Promise.resolve().then(() => writeLayout(storage, value)).then(() => {
      failures = 0;
      warning = undefined;
    }).catch(cause => {
      pending ??= value;
      deadline = Date.now() + retryDelay(failures++);
      if (failures === 2) {
        warning = "布局修改尚未保存";
        warn(warning, new Error(warning, { cause }));
      }
    }).finally(() => {
      writing = undefined;
      schedule();
    });
    return writing;
  }

  async function dispose() {
    if (disposed) return writing;
    disposed = true;
    clearTimeout(timer);
    if (writing) await writing;
    if (pending) await flush();
  }

  return { save, dispose, get warning() { return warning; } };
}

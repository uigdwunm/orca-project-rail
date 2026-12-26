function order(entry) {
  return Array.isArray(entry?.order)
    ? [...new Set(entry.order.filter(id => typeof id === "string" && id.trim()))]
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

export async function readLayout(storage) {
  const data = await storage?.get("layout");
  const projects = Object.create(null);
  const projectOrder = order(data?.root);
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
      project.workspaceOrder = order(value);
    }
  }
  return {
    projects, projectOrder,
    bots: { folded: data?.[JSON.stringify(["sections", "bots"])]?.fold === true },
  };
}

export function writeLayout(storage, { projectOrder, projects, bots }) {
  const data = { root: { order: projectOrder } };
  data[JSON.stringify(["sections", "bots"])] = { fold: bots.folded };
  for (const [id, project] of Object.entries(projects)) {
    const key = JSON.stringify(["root", id]);
    data[key] = { fold: project.folded, order: project.workspaceOrder };
    for (const w of Object.keys(project.workspaces))
      data[JSON.stringify([key, w])] = { fold: project.workspaces[w].folded };
  }
  return storage?.set("layout", data);
}

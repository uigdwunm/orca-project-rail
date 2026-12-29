import { ModuleDiagnostic } from "./platform.mjs";
import { addUsage } from "./usage.mjs";

const commandId = "readRailMetrics";
const version = 1;

// Only send counters and the IDs needed to join them to the native inventory.
function counters(row) {
  return { tokens: row.tokens ?? null, parts: row.parts ?? [] };
}

export function metricsCommand(overview, read) {
  let pending;
  async function sampleChats() {
    const { projects, bots, warning } = await read({ structure: true, exportStats: true });
    const workspaces = [], chats = [];
    function chat(workspace, t) {
      const { probeSince, ...response } = t.response ?? {};
      // Version 1 peers require numeric counters. Keep unmatched children
      // separate when a chat has both native and metered children.
      const agents = (t.agents ?? []).filter(a => a.tokens != null);
      const unmetered = agents.length ? t.agents.filter(a => a.tokens == null) : [];
      chats.push({
        workspace, session: t.sessionId, state: t.state, started: t.stateStartedAt,
        ...counters(t), agents, activeTasks: t.activeTasks ?? 0,
        ...(t.taskParent && { taskParent: true }),
        ...(unmetered.length && { unmetered }),
        ...(t.response && { response }),
      });
    }
    for (const p of projects) for (const w of p.items) {
      workspaces.push({ workspace: w.key, ...counters(w) });
      for (const t of w.items) chat(w.key, t);
    }
    for (const t of bots.items) chat(t.workspace, t);
    return { version, workspaces, chats, bots: counters(bots), partial: !!warning };
  }
  return async args => {
    if (args?.section === "overview") return { version, overview: await overview() };
    if (args?.section === "chats")
      return pending ??= sampleChats().finally(() => { pending = null; });
    return { version, sections: ["overview", "chats"] };
  };
}

const count = n => Number.isSafeInteger(n) && n >= 0;

// A completed reply keeps its read mark while its dispatched tasks run.
export function applyActiveTasks(row, activeTasks) {
  if (activeTasks && count(activeTasks) && (row.state === "read" || row.state === "new")) {
    row.activeTasks = activeTasks;
    row.state = "run";
  }
}

function validParts(parts) {
  return Array.isArray(parts) && parts.every(p => count(p?.tokens) &&
    typeof p.provider === "string" && (p.model == null || typeof p.model === "string"));
}
function validCounters(row) {
  return row && (row.tokens === null || count(row.tokens)) && validParts(row.parts);
}
function validAgent(a) {
  return typeof a?.state === "string" && (a.name == null || typeof a.name === "string") &&
    (a.type == null || typeof a.type === "string") && (a.model == null || typeof a.model === "string") &&
    (a.startedAt == null || (count(a.startedAt) && a.startedAt <= 8.64e15));
}
function indexChats(data) {
  if (!validCounters(data.bots) || !Array.isArray(data.workspaces) || !Array.isArray(data.chats))
    throw Error("Invalid metrics");
  const workspaces = new Map(), chats = new Map();
  for (const w of data.workspaces) {
    if (!validCounters(w) || typeof w.workspace !== "string") throw Error("Invalid workspace");
    workspaces.set(w.workspace, counters(w));
  }
  for (const t of data.chats) {
    if (!validCounters(t) || typeof t.workspace !== "string" || typeof t.session !== "string" ||
        !Array.isArray(t.agents) || !t.agents.every(a => validAgent(a) && count(a.tokens)) ||
        (t.unmetered !== undefined && (!Array.isArray(t.unmetered) ||
          !t.unmetered.every(a => validAgent(a) && a.tokens === null))) ||
        (t.response && (typeof t.response.status !== "string" ||
          (t.response.trend != null && (!Array.isArray(t.response.trend) ||
            !t.response.trend.every(Number.isFinite))))))
      throw Error("Invalid chat");
    chats.set(JSON.stringify([t.workspace, t.session]), t);
  }
  return { workspaces, chats, bots: data.bots, partial: data.partial };
}

function validOverview(d) {
  return d && (d.cpu == null || (Number.isFinite(d.cpu) && d.cpu >= 0 && d.cpu <= 100)) &&
    (!d.mem || (d.mem.total > 0 && Number.isFinite(d.mem.total) && Number.isFinite(d.mem.used))) &&
    (!d.disk || (d.disk.total > 0 && Number.isFinite(d.disk.total) && Number.isFinite(d.disk.free))) &&
    d.usage && (d.usage.today == null || count(d.usage.today)) &&
    (d.usage.speed == null || Number.isFinite(d.usage.speed)) && validParts(d.usage.parts ?? []);
}

class MetricsError extends Error {}

export function remoteMetrics(connect, changed, now = Date.now) {
  const servers = new Map();
  function server(id) {
    if (!servers.has(id)) servers.set(id, { call: connect(decodeURIComponent(id.slice(8))) });
    return servers.get(id);
  }
  async function discover(s) {
    let list;
    try {
      list = await s.call("plugins.list");
    } catch (cause) {
      throw new MetricsError("读取远程插件列表失败", { cause });
    }
    const installed = list.filter(p => p.pluginKey === p.publisher + ".project-rail");
    if (!installed.length) throw new MetricsError("远程插件列表未找到 Project Rail");
    const running = installed.filter(p => p.status === "running");
    if (!running.length) throw new MetricsError("远程 Project Rail 未运行");
    const matches = running.filter(p => p.commands?.some(c => c.id === commandId));
    if (!matches.length) throw new MetricsError("远程插件未提供统计命令");
    if (matches.length > 1) throw new MetricsError("多个远程插件提供统计命令");
    s.plugin = matches[0].pluginKey;
    s.checked = now();
    return s.plugin;
  }
  async function query(s, section) {
    let pluginKey = s.plugin;
    if (!pluginKey || now() - s.checked >= 60000) {
      s.discovery ??= discover(s).finally(() => { s.discovery = null; });
      pluginKey = await s.discovery;
    }
    const result = await s.call("plugins.invokeCommand", {
      pluginKey, commandId, args: { section },
    });
    if (result?.version !== version) throw new MetricsError("远程统计版本不兼容");
    return result;
  }

  async function overview(id) {
    const s = server(id);
    let detail;
    try {
      const { overview } = await query(s, "overview");
      if (validOverview(overview)) return overview;
      detail = "远程统计数据格式无效";
    } catch (error) {
      detail = error instanceof ModuleDiagnostic || error instanceof MetricsError
        ? error.message : "远程统计命令调用失败";
      s.plugin = null;
    }
    // The native CPU figure covers Orca processes only. Never show it as host CPU.
    try {
      const { host } = await s.call("diagnostics.memory", {});
      if (count(host?.totalMemory) && host.totalMemory > 0 &&
          count(host.usedMemory) && host.usedMemory <= host.totalMemory)
        return { mem: { total: host.totalMemory, used: host.usedMemory }, notice: "basicMetrics", detail };
      return { notice: "noMetrics", detail };
    } catch {
      return { notice: "hostUnavailable", detail };
    }
  }

  async function refresh(s) {
    try {
      s.data = indexChats(await query(s, "chats"));
    } catch {
      s.data = null;
      s.plugin = null;
    } finally {
      s.pending = false;
      s.updated = now();
      changed();
    }
  }

  function apply(projects, bots, names, { navigation = false } = {}) {
    let partial = false;
    const seen = new Set();
    function metrics(host) {
      if (!host?.startsWith("runtime:") || !names.has(host)) return;
      const s = navigation ? servers.get(host) : server(host);
      if (!s) return;
      if (!navigation && !s.pending && (s.updated == null || now() - s.updated >= 4500)) {
        s.pending = true;
        void refresh(s);
      }
      if (s.data === null || s.data?.partial) partial = true;
      if (now() - s.updated < 10000) return s.data;
    }
    function chat(data, workspace, row) {
      const t = data.chats.get(JSON.stringify([workspace, row.nativeSession ?? row.sessionId]));
      if (!t) return;
      const sameTurn = t.started === row.stateStartedAt;
      // A dispatched session remains a child across turns. Never send its parent's title.
      if (t.taskParent === true) {
        row.taskParent = true;
        row.unread = false;
        if (row.state === "new") row.state = "read";
      } else if (sameTurn && t.started > 0) applyActiveTasks(row, t.activeTasks);
      if (navigation) return;
      Object.assign(row, counters(t));
      if (t.agents.length) {
        if (sameTurn && !row.agents?.some(a => a.state === "unverifiable"))
          row.agents = t.agents.concat(t.unmetered ?? []);
        else if (!row.agents?.length)
          row.agents = t.agents.filter(a => a.state === "open" || a.state === "closed");
      }
      if (!sameTurn) return;
      if (t.response && (t.state === row.state || (["read", "new"].includes(t.state) &&
          ["read", "new"].includes(row.state)))) {
        const { probeSince, ...response } = t.response;
        row.response = response;
      }
    }
    for (const p of projects) {
      const data = metrics(p.host);
      if (!data) continue;
      if (!navigation) {
        p.tokens = null;
        p.parts = [];
      }
      for (const w of p.items) {
        const id = w.nativeWorkspace ?? w.key;
        const total = !navigation && data.workspaces.get(id);
        if (total) {
          Object.assign(w, total);
          for (const part of total.parts) addUsage(p, part, part.tokens);
        }
        for (const t of w.items) chat(data, id, t);
      }
    }
    for (const t of bots.items) {
      const data = metrics(t.remoteHost);
      if (!data) continue;
      chat(data, t.nativeWorkspace ?? t.workspace, t);
      if (navigation || seen.has(t.remoteHost)) continue;
      seen.add(t.remoteHost);
      for (const part of data.bots.parts) addUsage(bots, part, part.tokens);
    }
    return partial;
  }
  return { overview, apply };
}

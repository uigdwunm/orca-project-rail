import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const resources = "/Applications/Orca.app/Contents/Resources";
export function runtime() {
  const { RuntimeClient } = createRequire(
    resources + "/app.asar.unpacked/out/package.json",
  )("./cli/runtime/client.js");
  const client = new RuntimeClient(undefined, 8000, null, null);
  return async (method, params = null) =>
    (await client.call(method, params)).result;
}

export function stateOf(status, ack, unread) {
  const { state, mainAgent } = status || {};
  if (
    state === "failed" ||
    mainAgent?.outcome === "failed" ||
    state === "interrupted"
  )
    return "fail";
  if (["blocked", "waiting", "permission", "unconfirmed"].includes(state))
    return "wait";
  if (state === "working" || state === "monitoring") return "run";
  if (state !== "done") return "idle";
  if (typeof unread === "boolean") return unread ? "new" : "read";
  return (mainAgent?.stateStartedAt ?? status.updatedAt) > (ack || 0)
    ? "new"
    : "read";
}

export function makeReader(call, now = Date.now) {
  let catalog;
  async function loadProjects() {
    const { repos } = await call("repo.list", {});
    catalog = {
      checked: now(),
      ids: new Set(repos.map((r) => r.id)),
      projects: repos
        .filter((r) => !r.hidden && !r.hiddenFromSidebar)
        .sort((a, b) => a.addedAt - b.addedAt)
        .map((r) => ({ key: r.id, name: r.displayName })),
    };
  }
  const cache = new Map();
  async function lastSend(tab, session) {
    const id = tab.sessionId;
    const prev = cache.get(id);
    // Compare a digest only. The prompt can be truncated or repeated.
    const prompt = session?.prompt;
    const signature = [
      typeof prompt === "string"
        ? createHash("sha256").update(prompt).digest("hex")
        : "",
      tab.chatStatus?.state,
      tab.chatStatus?.mainAgent?.stateStartedAt,
      session?.stateStartedAt,
    ].join(":");
    if (
      prev?.signature === signature &&
      now() - prev.checked <
        (typeof prompt !== "string" && tab.chatStatus?.state === "working"
          ? 5000
          : 60000)
    )
      return prev.time;
    const outline = await call("agentSession.conversationOutline", {
      sessionId: id,
    });
    if (!outline.humanMessagesOnly) throw Error("无法区分用户消息");
    const entry = outline.entries.at(-1);
    let time = 0;
    if (entry) {
      if (entry.itemId === prev?.itemId) time = prev.time;
      else {
        const { item } = await call("agentSession.item", {
          sessionId: id,
          itemId: entry.itemId,
        });
        if (!Number.isFinite(item?.observedAt)) throw Error("消息时间缺失");
        time = item.observedAt;
      }
    }
    cache.set(id, {
      signature,
      checked: now(),
      itemId: entry?.itemId,
      time,
    });
    return time;
  }
  return async function read({ structure = false } = {}) {
    // worktree.ps also carries active workspace, last prompt and per-pane unread.
    const reload = structure || !catalog || now() - catalog.checked >= 60000;
    const [{ worktrees, truncated }, { snapshots }] = await Promise.all([
      call("worktree.ps", {}),
      call("session.tabs.listAll"),
      reload ? loadProjects() : null,
    ]);
    if (
      !reload &&
      worktrees.some((w) => !w.isArchived && !catalog.ids.has(w.repoId))
    )
      await loadProjects();
    const projects = catalog.projects.map((p) => ({ ...p, items: [] }));
    const byProject = new Map(projects.map((p) => [p.key, p]));
    const byWorkspace = new Map(snapshots.map((s) => [s.worktree, s]));
    let ui;
    const live = new Set(),
      jobs = [];
    let warning = truncated ? "工作区列表被截断" : "";
    for (const w of worktrees) {
      if (w.isArchived) continue;
      const p = byProject.get(w.repoId);
      if (!p) continue;
      const s = byWorkspace.get(w.worktreeId);
      const group = {
        key: w.worktreeId,
        name: w.displayName || w.branch || p.name,
        active: w.isActive,
        items: [],
      };
      p.items.push(group);
      const chats = (s?.tabs || []).filter(
        (t) => t.type === "agent-session" && t.sessionId,
      );
      for (const t of chats) {
        const a = w.agents.find((a) =>
          a.paneKey?.startsWith(
            "structured-agent-session-" + t.sessionId + ":",
          ),
        );
        const status = t.chatStatus ?? a;
        const unread = a?.activity?.unread;
        if (status?.state === "done" && typeof unread !== "boolean")
          ui ??= (await call("ui.get")).ui;
        const state = stateOf(
          status,
          ui?.acknowledgedAgentsByPaneKey?.[a?.paneKey],
          unread,
        );
        const row = {
          key: t.id,
          name: t.title || a?.conversationName || "新对话",
          active: !!(w.isActive && s.activeTabId === t.id),
          state,
          time: 0,
        };
        group.items.push(row);
        if (chats.length === 1) continue;
        live.add(t.sessionId);
        jobs.push(async () => {
          try {
            row.time = await lastSend(t, a);
          } catch (error) {
            row.time = cache.get(t.sessionId)?.time || 0;
            warning =
              "部分发送时间不可用，沿用最近记录或标签顺序（" +
              (error.code || "缺少消息") +
              "）";
          }
        });
      }
    }
    for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        while (jobs.length) await jobs.shift()();
      }),
    );
    for (const p of projects)
      for (const w of p.items) w.items.sort((a, b) => b.time - a.time);
    return { projects, warning };
  };
}

export default function activate(orca) {
  register(orca, runtime());
}

export function register(orca, call) {
  const read = makeReader(call);
  let last;
  orca.panels.handle("snapshot", async (input) => {
    last = await read({ structure: input?.structure === true });
    return last;
  });
  orca.panels.handle("action", async (input) => {
    try {
      const { op, project, workspace, tab } = input;
      if (!["open", "select", "close"].includes(op)) throw Error("未知操作");
      if (!last) last = await read();
      const p = last.projects.find((x) => x.key === project);
      if (!p) throw Error("项目已变更，请刷新");
      const w = p.items.find((x) => x.key === workspace);
      if (!w) throw Error("工作区已变更，请刷新");
      const worktree = "id:" + w.key;
      if (op === "close" || op === "select") {
        if (!w.items.some((x) => x.key === tab)) throw Error("对话已变更");
        const frame = (await call("session.tabs.listAll")).snapshots.find(
          (x) => x.worktree === w.key,
        );
        if (
          !frame?.tabs.some((x) => x.id === tab && x.type === "agent-session")
        )
          throw Error("标签页已不存在");
        if (op === "close") {
          if (input.confirmed !== true) throw Error("关闭前请确认");
          const r = await call("session.tabs.close", {
            worktree,
            tabId: tab,
            reason: "user",
          });
          if (r.refused) throw Error("Orca 未允许关闭，请在原生标签页确认");
          for (let i = 0; i < 12; i++) {
            const tabs = (await call("session.tabs.listAll")).snapshots.find(
              (s) => s.worktree === w.key,
            )?.tabs;
            if (tabs && !tabs.some((x) => x.id === tab)) return { ok: true };
            await delay(125);
          }
          throw Error("未能确认关闭，请查看原生标签页");
        }
      }
      const active = async () =>
        (await call("worktree.ps", {})).worktrees.some(
          (x) => x.worktreeId === w.key && x.isActive,
        );
      if (!(await active())) {
        await call("worktree.activate", { worktree, navigation: "host" });
        for (let i = 0; i < 15 && !(await active()); i++) await delay(100);
        if (!(await active())) throw Error("工作区切换未完成");
      }
      if (op === "select") {
        await call("session.tabs.activate", {
          worktree,
          tabId: tab,
          navigation: "all",
        });
        for (let i = 0; i < 15; i++) {
          await delay(100);
          if (
            (await call("session.tabs.listAll")).snapshots.some(
              (x) => x.worktree === w.key && x.activeTabId === tab,
            )
          )
            return { ok: true };
        }
        throw Error("对话未切换，请重试");
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error.code
          ? "Orca 操作失败（" + error.code + "）"
          : error.message.slice(0, 120),
      };
    }
  });
}

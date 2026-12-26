import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { makeReader, register } from "./worker.mjs";

const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
const script = html.split("<script>")[1].split("</script>")[0];
const project = JSON.stringify(["root", "p"]);
const workspace = key => JSON.stringify([project, key]);

// Exercise the actual panel refresh, fold and reorder paths without a browser.
function panel(initial) {
  const saved = initial?.version === 2 ? { layoutV2: initial } : { layout: initial };
  const handlers = {}, activations = [];
  const handle = (name, fn) => (handlers[name] = fn);
  let click, hostScope, worktrees, snapshots, truncated, active;
  const dispose = register({
    storage: {
      get: key => structuredClone(saved[key]),
      set: (key, value) => (saved[key] = structuredClone(value)),
    },
    panels: { handle, post() {} },
    commands: { register: handle },
  }, async (method, input) => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "P" }] };
    if (method === "worktree.ps") return { truncated, worktrees, hostScope };
    if (method === "session.tabs.listAll") return { snapshots };
    if (method === "agentSession.conversationOutline") return { humanMessagesOnly: true, entries: [] };
    if (method === "ui.get") return { ui: {} };
    if (method === "agentSession.reveal") {
      const { sessionId } = input;
      snapshots.push({ worktree: "a", tabs: [{ id: sessionId, sessionId, type: "agent-session" }] });
      return { ok: true, sessionId, workspaceId: "a" };
    }
    if (method === "worktree.activate") {
      active = input.worktree.slice(3);
      for (const w of worktrees) w.isActive = w.worktreeId === active;
      return { activated: true };
    }
    if (method === "session.tabs.activate") {
      activations.push(input.tabId);
      snapshots.find(s => s.worktree === active).activeTabId = input.tabId;
      return {};
    }
    throw Error(method);
  }, async () => []);
  const listeners = {};
  const element = {
    style: { setProperty() {} }, children: [], close() {},
    querySelector: () => element, closest: () => element,
    getBoundingClientRect: () => ({ top: 10, bottom: 30 }), offsetHeight: 0,
  };
  const api = runInNewContext(script.replace("void init();", `
    render = () => {};
    showResponse = () => {};
    setOverview = syncClock = refreshOverview = () => {};
    let refreshed;
    const read = refresh;
    refresh = () => refreshed = read();

    ({
      restore: () => action("restore", projects[0], projects[0].items[0], projects[0].recent[0]),
      init, refresh, settled: () => refreshed,
      displayed: () => [bots.fold, projects[0].fold, ...projects[0].items.map(w => [w.key, w.fold])],
      id: key => key === "bots" ? bots.id : key === "p" ? projects[0].id :
        projects[0].items.find(w => w.key === key).id,
      move: (key, to) => move(projects[0].items, projects[0].items.find(w => w.key === key).id, to),
      flush: () => saves,
    })
  `), {
    clearTimeout, setInterval() {}, innerHeight: 500,
    document: {
      querySelector: () => element,
      addEventListener(name, fn) { if (name === "click") click = fn; },
    },
    window: { addEventListener() {}, scrollBy() {} },
    ResizeObserver: class { observe() {} },
    orca: {
      on() {}, host: { call: async () => ({}) },
      plugin: {
        on: (name, fn) => (listeners[name] = fn),
        request: async (name, input) => structuredClone(await handlers[name](input)),
      },
    },
  });
  return {
    async show(keys, complete, extra = false, { offline, missingFrame, tabId } = {}) {
      truncated = !complete;
      hostScope = offline ? { omittedHostIds: ["remote"] } : {};
      worktrees = keys.map(worktreeId => ({ repoId: "p", worktreeId, agents: [], bot: worktreeId === "bot" ? "Assistant" : null }));
      snapshots = keys.filter(key => key !== missingFrame).map(worktree => ({
        worktree,
        tabs: [worktree, ...(extra && worktree === "a" ? ["new"] : [])].map(id => ({
          id: id === "a" && tabId ? tabId : id, sessionId: id, type: "agent-session",
          chatStatus: { state: "done", mainAgent: { stateStartedAt: 40 } },
        })),
      }));
      await api.refresh();
      await api.flush();
    },
    init: api.init,
    seedRecent: row => (saved.recentClosed = [row]),
    async restore() {
      await api.restore();
      await api.settled();
      await api.flush();
    },
    async reveal(target) {
      listeners.revealChat(target);
      await api.settled();
      await api.flush();
    },
    dispatch: handlers.layout,
    async fold(key) {
      click({ target: { closest: () => ({ dataset: { act: "fold", id: api.id(key) } }) } });
      await api.flush();
    },
    async move(key, to) {
      api.move(key, to);
      await api.flush();
    },
    get layout() { return saved.layoutV2; },
    get legacy() { return saved.layout; },
    displayed: () => structuredClone(api.displayed()),
    next: handlers.nextUnread, activations, dispose,
  };
}

test("工作区截断且消息时间不可用时，快照保留完整性标记和两项警告", async () => {
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps")
      return { truncated: true, worktrees: [{ repoId: "p", worktreeId: "a", agents: [] }] };
    if (method === "session.tabs.listAll")
      return { snapshots: [{ worktree: "a", tabs: ["1", "2"].map(id => ({
        id, sessionId: id, type: "agent-session",
      })) }] };
    throw Error(method);
  });
  const result = await read();
  assert.equal(result.layoutComplete, false);
  assert.match(result.warning, /截断/);
  assert.equal(result.warning.match(/发送时间不可用/g)?.length, 1);
});

test("截断期间折叠和排序只改变可见项，缺失工作区保留原位置", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  async function waitForSave() {
    t.mock.timers.tick(300);
    await new Promise(resolve => setImmediate(resolve));
  }
  const p = panel();
  await p.show(["b", "a", "c"], true);
  await p.fold("a");
  await p.show(["b", "c"], false);
  await waitForSave();
  assert.equal(p.layout.projects.p.workspaces.a.folded, true);
  await p.fold("b");
  await p.move("c", 0);
  await waitForSave();
  assert.deepEqual(p.layout.projects.p.workspaceOrder, ["c", "a", "b"]);
  await p.show(["a", "b", "c"], true);
  await p.dispose();
  assert.deepEqual(p.layout.projects.p.workspaceOrder, ["c", "a", "b"]);
  assert.equal(p.layout.projects.p.workspaces.a.folded, true);
  assert.equal(p.layout.projects.p.workspaces.b.folded, true);
});

test("截断启动后恢复旧对话不展开，新对话仍展开，完整列表移除时清理", async () => {
  const p = panel();
  await p.show(["a", "b"], true);
  await p.fold("a");
  await p.fold("p");
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["b"], false);
  await reload.show(["a", "b"], true);
  assert.deepEqual(reload.displayed(), [false, true, ["a", true], ["b", false]]);
  await reload.show(["b"], false);
  await reload.show(["b", "c"], false);
  await reload.show(["a", "b", "c"], true, true);
  assert.deepEqual(reload.displayed(), [false, false, ["a", false], ["b", false], ["c", false]]);
  await reload.fold("b");
  await reload.show(["a", "b", "c"], true, true);
  assert.deepEqual(reload.displayed(), [false, false, ["a", false], ["b", true], ["c", false]]);
  await reload.dispose();
  const again = panel(reload.layout);
  await again.show(["a", "b", "c"], true, true);
  assert.deepEqual(again.displayed(), [false, true, ["a", true], ["b", true], ["c", false]]);
  await again.show(["b", "c"], true);
  await again.show(["a", "b", "c"], true);
  assert.deepEqual(again.displayed(), [false, false, ["b", true], ["c", false], ["a", false]]);
  await again.dispose();
});

test("有主机未返回时保护布局，全部返回后允许清理", async () => {
  const omittedHostIds = ["offline"];
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [] };
    if (method === "worktree.ps") return { worktrees: [], hostScope: { omittedHostIds } };
    if (method === "session.tabs.listAll") return { snapshots: [] };
    throw Error(method);
  });
  assert.equal((await read()).layoutComplete, false);
  omittedHostIds.length = 0;
  assert.equal((await read()).layoutComplete, true);
});

test("面板显示旧版三级折叠，时间相同的快捷键候选按面板顺序选择", async () => {
  const p = panel({
    root: { order: ["p"] },
    [project]: { order: ["b", "a"], fold: true },
    [workspace("a")]: { fold: true },
    [JSON.stringify(["sections", "bots"])]: { fold: true },
  });
  await p.show(["a", "b"], true);
  assert.deepEqual(p.displayed(), [true, true, ["b", false], ["a", true]]);
  await p.next();
  assert.deepEqual(p.activations, ["b"]);
});

test("缺少项目排序时仍可显示独立的工作区偏好，修改后重载保留", async () => {
  const p = panel({
    [project]: { order: ["b", "a"] },
    [workspace("a")]: { fold: true },
  });
  await p.show(["a", "b"], true);
  assert.deepEqual(p.displayed(), [false, false, ["b", false], ["a", true]]);
  await p.fold("b");
  await p.move("a", 0);
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["b", "a"], true);
  assert.deepEqual(reload.displayed(), [false, false, ["a", true], ["b", true]]);
  await reload.next();
  assert.deepEqual(reload.activations, ["a"]);
});

test("临时展开后手动折叠只清除目标覆盖，项目、工作区及 Bots 的选择重载后保留", async () => {
  const p = panel();
  await p.show(["a"], true);
  await p.fold("a");
  await p.fold("p");
  await p.show(["a"], true, true);
  await p.fold("a");
  await p.fold("bots");
  await p.show(["a"], true, true);
  assert.deepEqual(p.displayed(), [true, false, ["a", true]]);
  await p.fold("p");
  await p.show(["a", "b"], true, true);
  assert.deepEqual(p.displayed(), [true, false, ["a", true], ["b", false]]);
  await p.fold("p");
  await p.show(["a", "b"], false, true);
  assert.deepEqual(p.displayed(), [true, true, ["a", true], ["b", false]]);
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["a", "b"], true, true);
  assert.deepEqual(reload.displayed(), [true, true, ["a", true], ["b", false]]);
  await reload.dispose();
});

test("主机重连后标签暂缺或更换 ID 不展开旧对话，新增会话仍展开", async () => {
  const p = panel();
  await p.show(["a", "b"], true);
  await p.fold("a");
  await p.fold("p");
  await p.show(["b"], true, false, { offline: true });
  await p.show(["a", "b"], true, false, { missingFrame: "a" });
  await p.show(["a", "b"], true, false, { tabId: "reconnected" });
  assert.deepEqual(p.displayed(), [false, true, ["a", true], ["b", false]]);
  await p.show(["a", "b"], true, true, { tabId: "reconnected" });
  assert.deepEqual(p.displayed(), [false, false, ["a", false], ["b", false]]);
  await p.dispose();
});

test("定位项目后跳到 Bots，两处均保持临时展开，重载均恢复折叠", async () => {
  const p = panel();
  await p.show(["a", "bot"], true);
  await p.init();
  await p.fold("a");
  await p.fold("p");
  await p.fold("bots");
  await p.reveal({ project: "p", workspace: "a", tab: "a" });
  assert.deepEqual(p.displayed(), [true, false, ["a", false]]);
  await p.reveal({ project: "bots", workspace: "bot", tab: "bot" });
  assert.deepEqual(p.displayed(), [false, false, ["a", false]]);
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["a", "bot"], true);
  assert.deepEqual(reload.displayed(), [true, true, ["a", true]]);
  await reload.dispose();
});

test("重复设置不反转，拒绝非布尔折叠和已失效的目标", async () => {
  const p = panel();
  await p.show(["a", "b"], true);
  const set = { type: "setWorkspaceFold", projectId: "p", workspaceId: "a", folded: true };
  for (const op of [set, { type: "setProjectFold", projectId: "p", folded: true },
    { type: "setBotsFold", folded: true }]) {
    assert.equal((await p.dispatch(op)).ok, true);
    assert.equal((await p.dispatch(op)).ok, true);
    assert.equal((await p.dispatch({ ...op, folded: 0 })).ok, false);
  }
  await p.show(["a", "b"], true);
  assert.deepEqual(p.displayed(), [true, true, ["a", true], ["b", false]]);
  await p.show(["b"], false);
  assert.equal((await p.dispatch({ ...set, folded: false })).ok, false);
  assert.equal((await p.dispatch({ ...set, projectId: "gone", workspaceId: "b" })).ok, false);
  await p.show(["a", "b"], true);
  assert.deepEqual(p.displayed(), [true, true, ["a", true], ["b", false]]);
  await p.dispose();
});

test("标签页尚未载入时恢复最近关闭的对话，临时展开目标项目与工作区", async () => {
  const p = panel();
  p.seedRecent({ project: "p", workspace: "a", session: "a", name: "A", closedAt: 10 });
  await p.show(["a"], true, false, { missingFrame: "a" });
  await p.fold("a");
  await p.fold("p");
  await p.restore();
  assert.deepEqual(p.activations, ["a"]);
  assert.deepEqual(p.displayed(), [false, false, ["a", false]]);
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["a"], true);
  assert.deepEqual(reload.displayed(), [false, true, ["a", true]]);
  await reload.dispose();
});

test("升级迁移异常旧顺序时保留缺席项、三级偏好和旧键原件", async () => {
  const legacy = {
    root: { order: ["offline", "", 1, "p", "offline"] },
    [project]: { order: ["b", "a", "b", " ", null], fold: true },
    [workspace("a")]: { fold: true },
    [JSON.stringify(["sections", "bots"])]: { fold: true },
  };
  const p = panel(legacy);
  await p.show(["b"], false);
  await p.dispose();
  assert.deepEqual(p.legacy, legacy);
  assert.deepEqual(p.layout, {
    version: 2, projectOrder: ["offline", "p"], bots: { folded: true },
    projects: { p: {
      folded: true, workspaceOrder: ["b", "a"],
      workspaces: { a: { folded: true }, b: { folded: false } },
    } },
  });
  const reload = panel(p.layout);
  await reload.show(["a", "b"], true);
  assert.deepEqual(reload.displayed(), [true, true, ["b", false], ["a", true]]);
});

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
  let click, worktrees, snapshots, truncated, active;
  const dispose = register({
    storage: {
      get: key => structuredClone(saved[key]),
      set: (key, value) => (saved[key] = structuredClone(value)),
    },
    panels: { handle, post() {} },
    commands: { register: handle },
  }, async (method, input) => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "P" }] };
    if (method === "worktree.ps") return { truncated, worktrees };
    if (method === "session.tabs.listAll") return { snapshots };
    if (method === "agentSession.conversationOutline") return { humanMessagesOnly: true, entries: [] };
    if (method === "ui.get") return { ui: {} };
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
  const api = runInNewContext(script.replace("void init();", `
    render = () => {};
    showResponse = () => {};

    ({
      refresh,
      displayed: () => [bots.fold, projects[0].fold, ...projects[0].items.map(w => [w.key, w.fold])],
      id: key => projects[0].items.find(w => w.key === key).id,
      move: (key, to) => move(projects[0].items, projects[0].items.find(w => w.key === key).id, to),
      flush: () => saves,
    })
  `), {
    clearTimeout,
    document: {
      querySelector: () => ({ style: { setProperty() {} } }),
      addEventListener(name, fn) { if (name === "click") click = fn; },
    },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    orca: {
      plugin: { request: async (name, input) => structuredClone(await handlers[name](input)) },
    },
  });
  return {
    async show(keys, complete, extra = false) {
      truncated = !complete;
      worktrees = keys.map(worktreeId => ({ repoId: "p", worktreeId, agents: [] }));
      snapshots = keys.map(worktree => ({
        worktree,
        tabs: [worktree, ...(extra && worktree === "a" ? ["new"] : [])].map(id => ({
          id, sessionId: id, type: "agent-session",
          chatStatus: { state: "done", mainAgent: { stateStartedAt: 40 } },
        })),
      }));
      await api.refresh();
      await api.flush();
    },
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
  const reload = panel(p.layout);
  await reload.show(["b"], false);
  await reload.show(["a", "b"], true);
  assert.equal(reload.layout.projects.p.workspaces.a.folded, true);
  await reload.show(["b"], false);
  await reload.show(["a", "b", "c"], true, true);
  assert.equal(reload.layout.projects.p.workspaces.a.folded, false);
  assert.deepEqual(reload.layout.projects.p.workspaceOrder, ["a", "b", "c"]);
  await reload.show(["b", "c"], true);
  assert.equal(reload.layout.projects.p.workspaces.a, undefined);
  assert.deepEqual(reload.layout.projects.p.workspaceOrder, ["b", "c"]);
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

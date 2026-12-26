import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createLayout } from "./layout.mjs";
import { makeReader, register } from "./worker.mjs";

const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
const script = html.split("<script>")[1].split("</script>")[0];
const project = JSON.stringify(["root", "p"]);
const workspace = key => JSON.stringify([project, key]);

// Exercise the actual panel refresh, fold and reorder paths without a browser.
function panel(initial = {}, repos = [{ id: "p", displayName: "P" }]) {
  const saved = { layout: initial }, handlers = {}, activations = [];
  const handle = (name, fn) => (handlers[name] = fn);
  let click, worktrees, snapshots, truncated, hostScope, active;
  const dispose = register({
    storage: {
      get: key => structuredClone(saved[key]),
      set: (key, value) => (saved[key] = structuredClone(value)),
    },
    panels: { handle, post() {} },
    commands: { register: handle },
  }, async (method, input) => {
    if (method === "repo.list") return { repos };
    if (method === "worktree.ps") return { truncated, hostScope, worktrees };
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
  // A drop above or below every midpoint selects the first or last slot.
  const row = {
    classList: { add() {}, remove() {} }, style: {},
    getBoundingClientRect: () => ({ top: 10, height: 20, bottom: 30 }),
    cloneNode: () => ({ ...row, setAttribute() {}, remove() {} }),
  };
  const api = runInNewContext(script.replace("void init();", `
    render = () => {};
    showResponse = () => {};

    ({
      refresh, tree, document,
      order: () => projects.map(p => p.key),
      projectId: key => projects.find(p => p.key === key).id,
      displayed: () => [bots.fold, projects[0].fold, ...projects[0].items.map(w => [w.key, w.fold])],
      id: key => projects[0].items.find(w => w.key === key).id,
      flush: () => saves,
    })
  `), {
    clearTimeout,
    document: {
      body: { ...row, append() {} },
      querySelector: () => ({
        ...row, style: { setProperty() {} },
        setPointerCapture() {}, hasPointerCapture: () => false,
        querySelector: () => ({ ...row, focus() {} }),
      }),
      addEventListener(name, fn) { if (name === "click") click = fn; },
    },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    orca: {
      plugin: { request: async (name, input) => structuredClone(await handlers[name](input)) },
    },
  });
  return {
    async show(keys, complete, extra = false, read = []) {
      truncated = complete === false;
      hostScope = complete === "offline" ? { omittedHostIds: ["remote"] } : undefined;
      worktrees = keys.map(worktreeId => ({
        repoId: "p", worktreeId,
        agents: read.includes(worktreeId) ? [{
          paneKey: "structured-agent-session-" + worktreeId + ":1", activity: { unread: false },
        }] : [],
      }));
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
    async drag(key, end = false) {
      const grip = { dataset: { id: api.id(key) }, closest: () => row };
      const pointer = { pointerId: 1, clientX: 0 };
      api.tree.onpointerdown({
        ...pointer, button: 0, isPrimary: true, clientY: 20,
        target: { closest: () => grip }, preventDefault() {},
      });
      api.tree.onpointermove({ ...pointer, clientY: end ? 40 : 0 });
      api.tree.onpointerup(pointer);
      await api.flush();
    },
    order: () => structuredClone(api.order()),
    async arrow({ project, workspace }, key) {
      const id = workspace ? api.id(workspace) : api.projectId(project);
      const target = { matches: () => true, dataset: { id } };
      api.document.onkeydown({ target, key, preventDefault() {} });
      await api.flush();
    },
    get layout() { return saved.layout; },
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

test("截断期间折叠和排序只改变可见项，缺失工作区保留原位置", async () => {
  const p = panel();
  await p.show(["b", "a", "c"], true);
  await p.fold("a");
  await p.show(["b", "c"], false);
  assert.equal(p.layout[workspace("a")].fold, true);
  await p.fold("b");
  await p.drag("c");
  assert.deepEqual(p.layout[project].order, ["c", "a", "b"]);
  await p.show(["a", "b", "c"], true);
  assert.deepEqual(p.layout[project].order, ["c", "a", "b"]);
  assert.equal(p.layout[workspace("a")].fold, true);
  assert.equal(p.layout[workspace("b")].fold, true);
});

test("截断启动后恢复旧对话不展开，新对话仍展开，完整列表移除时清理", async () => {
  const p = panel();
  await p.show(["a", "b"], true);
  await p.fold("a");
  const reload = panel(p.layout);
  await reload.show(["b"], false);
  await reload.show(["a", "b"], true);
  assert.equal(reload.layout[workspace("a")].fold, true);
  await reload.show(["b"], false);
  await reload.show(["a", "b", "c"], true, true);
  assert.equal(reload.layout[workspace("a")].fold, false);
  assert.deepEqual(reload.layout[project].order, ["a", "b", "c"]);
  await reload.show(["b", "c"], true);
  assert.equal(reload.layout[workspace("a")], undefined);
  assert.deepEqual(reload.layout[project].order, ["b", "c"]);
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
  await p.drag("a");
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["b", "a"], true);
  assert.deepEqual(reload.displayed(), [false, false, ["a", true], ["b", true]]);
  await reload.next();
  assert.deepEqual(reload.activations, ["a"]);
});

test("同名项目按添加顺序显示，键盘排序保留暂时隐藏项目的位置", async () => {
  const repos = ["c", "a", "b"].map((id, i) => ({ id, addedAt: 3 - i, displayName: "P" }));
  const initial = panel(undefined, repos);
  await initial.show([], true);
  assert.deepEqual(initial.order(), ["b", "a", "c"]);
  await initial.dispose();

  repos[1].hiddenFromSidebar = true;
  const filtered = panel(initial.layout, repos);
  await filtered.show([], true);
  await filtered.arrow({ project: "b" }, "ArrowDown");
  assert.deepEqual(filtered.order(), ["c", "b"]);
  await filtered.dispose();

  repos[1].hiddenFromSidebar = false;
  const restored = panel(filtered.layout, repos);
  await restored.show([], true);
  assert.deepEqual(restored.order(), ["c", "a", "b"]);
  await restored.dispose();
});

test("连续截断和主机遗漏期间拖至末尾，重连后按侧栏顺序循环，完整移除后重新追加", async () => {
  const p = panel();
  await p.show(["b", "a", "c"], true);
  await p.fold("a");
  await p.show(["b"], false);
  await p.show(["b", "c"], false);
  await p.show(["b", "c"], "offline");
  const drop = p.drag("b", true);
  assert.deepEqual(p.displayed().slice(2), [["c", false], ["b", false]]);
  await drop;
  await p.dispose();

  const reload = panel(p.layout);
  await reload.show(["a", "b", "c"], true);
  assert.deepEqual(reload.displayed().slice(2), [["c", false], ["a", true], ["b", false]]);
  for (let i = 0; i < 4; i++) await reload.next();
  assert.deepEqual(reload.activations, ["c", "a", "b", "c"]);
  await reload.show(["c", "b"], true);
  await reload.show(["d", "a", "b", "c"], true);
  assert.deepEqual(reload.displayed().slice(2), [["c", false], ["b", false], ["d", false], ["a", false]]);
  await reload.dispose();
});

test("紧凑列表用方向键移动未读工作区只交换可见位置", async () => {
  const p = panel();
  await p.show(["a", "b", "c", "d"], true, false, ["a", "b", "c"]);
  await p.arrow({ workspace: "d" }, "ArrowUp");
  assert.deepEqual(p.displayed().slice(2), [["a", false], ["d", false], ["c", false], ["b", false]]);
  await p.dispose();
  const reload = panel(p.layout);
  await reload.show(["a", "b", "c", "d"], true);
  assert.deepEqual(reload.displayed().slice(2), [["a", false], ["d", false], ["c", false], ["b", false]]);
  await reload.dispose();
});

test("跨组移动、失效目标和失效参照不会修改任何项目的顺序", async () => {
  const layout = createLayout({ get() {}, set() {} });
  await layout.initialize();
  const snapshot = () => ({
    layoutComplete: true, bots: {},
    projects: [
      { key: "p", items: [{ key: "a" }, { key: "b" }] },
      { key: "q", items: [{ key: "c" }] },
    ],
  });
  layout.apply(snapshot());
  const move = { type: "move", level: "workspace", projectId: "p", id: "b", beforeId: "a", visibleIds: ["a", "b"] };
  for (const invalid of [
    { projectId: "q" }, { id: "c", visibleIds: ["a", "c"] },
    { id: "removed" }, { beforeId: "removed" }, { beforeId: "b" },
    { visibleIds: ["b", "a", "a"] }, { level: "project" },
  ]) assert.equal(layout.dispatch({ ...move, ...invalid }).ok, false);
  const result = layout.apply(snapshot());
  assert.deepEqual(result.projects.map(p => p.items.map(w => w.key)), [["a", "b"], ["c"]]);
  await layout.dispose();
});

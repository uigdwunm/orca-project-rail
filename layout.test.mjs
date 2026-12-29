import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createLayout } from "./layout.mjs";
import { makeReader, register } from "./worker.mjs";

const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./panel/i18n.js", import.meta.url), "utf8")
  + readFileSync(new URL("./panel/layout-sync.js", import.meta.url), "utf8") + html.split("<script>")[1].split("</script>")[0];
const project = JSON.stringify(["root", "p"]);
const workspace = key => JSON.stringify([project, key]);

// Exercise the actual panel refresh, fold and reorder paths without a browser.
function panel(initial, repos = [{ id: "p", displayName: "P" }], { readGate, writeGate } = {}) {
  const saved = initial?.version === 2 ? { layoutV2: initial } : { layout: initial };
  const handlers = {}, activations = [];
  const handle = (name, fn) => (handlers[name] = fn);
  const clients = new Set();
  let hostScope, worktrees, snapshots, truncated, active;
  const start = () => register({
    host: { async call(method, { workspaceId }) {
      assert.equal(method, "workspace.open");
      active = workspaceId;
      for (const w of worktrees) w.isActive = w.worktreeId === active;
      return { opened: true };
    } },
    storage: {
      get: async key => {
        if (key === "layoutV2" && readGate) await readGate;
        return structuredClone(saved[key]);
      },
      set: (key, value) => {
        if (key === "layoutV2") writeGate?.();
        saved[key] = structuredClone(value);
      },
    },
    panels: { handle, post(name, data) {
      for (const listener of clients) listener(name, structuredClone(data));
    } },
    commands: { register: handle },
  }, async (method, input) => {
    if (method === "repo.list") return { repos };
    if (method === "worktree.ps") return { truncated, worktrees, hostScope };
    if (method === "chat.inventory") return { snapshots };
    if (method === "chat.acknowledgements") return new Map();
    if (method === "agentSession.reveal") {
      const { sessionId } = input;
      snapshots.push({ worktree: "a", tabs: [{ id: sessionId, sessionId, type: "agent-session" }] });
      return { ok: true, sessionId, workspaceId: "a" };
    }
    if (method === "session.tabs.activate") {
      activations.push(input.tabId);
      snapshots.find(s => s.worktree === input.worktree.slice(3)).activeTabId = input.tabId;
      return {};
    }
    throw Error(method);
  }, async () => []);
  let dispose = start();
  function connect() {
    let click, response;
    const listeners = {};
    const channel = {
      receive: (name, data) => listeners[name]?.(data),
      request: (name, input) => handlers[name](input),
    };
    clients.add((name, data) => channel.receive(name, data));
    const element = {
      dataset: {}, classList: { add() {}, remove() {} }, focus() {},
      cloneNode: () => ({ ...element, setAttribute() {}, remove() {} }),
      setPointerCapture() {}, hasPointerCapture: () => false,
      style: { setProperty() {} }, children: [], close() {},
      querySelector: () => element, closest: () => element,
      getBoundingClientRect: () => ({ top: 10, height: 20, bottom: 30 }), offsetHeight: 0,
    };
    let scrollY = 0;
    const viewport = { projectTop: 800, rowOffset: 81, upper: 0, lower: 0 };
    const card = { getBoundingClientRect: () => ({ top: viewport.projectTop - scrollY }) };
    const slot = {
      closest: () => card,
      getBoundingClientRect() {
        const top = card.getBoundingClientRect().top + viewport.rowOffset;
        return { top, bottom: top + 52 };
      },
    };
    const nodes = {
      "#tree": { ...element, querySelector: selector => selector === ".chat-slot.selected" ? slot : element },
      "#upper": { ...element, get offsetHeight() { return viewport.upper; } },
      "#lower": { ...element, get offsetHeight() { return viewport.lower; } },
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
        sectionState: () => sections().map(s => [s.name, s.fold]),
        id: key => key === "unassigned" ? unassigned.id : key === "bots" ? bots.id : key === "p" ? projects[0].id :
          projects[0].items.find(w => w.key === key).id,
        tree, document, chat: () => projects[0].items[0].items[0],
        idCount: () => ids.size,
        chatId: key => projects[0].items.find(w => w.key === key)?.items[0]?.id,
        order: () => projects.map(p => p.key),
        projectId: key => projects.find(p => p.key === key).id,
      })
    `), {
      crypto: { getRandomValues: array => crypto.getRandomValues(array) }, clearTimeout, setInterval() {}, innerHeight: 500,
      document: {
        documentElement: {}, querySelectorAll: () => [],
        body: { ...element, append() {} },
        querySelector: selector => nodes[selector] ?? element,
        addEventListener(name, fn) { if (name === "click") click = fn; },
      },
      window: { addEventListener() {}, scrollBy(_, dy) { scrollY = Math.max(0, scrollY + dy); } },
      ResizeObserver: class { observe() {} },
      orca: {
        locale: "zh-CN",
        on() {}, host: { call: async () => ({}) },
        plugin: {
          on: (name, fn) => (listeners[name] = fn),
          request: (name, input) => {
            const request = Promise.resolve(channel.request(name, input)).then(structuredClone);
            if (name === "layout") response = request;
            return request;
          },
        },
      },
    });
    return {
      async show(keys, complete, extra = false, { offline, missingFrame, tabId, read = [] } = {}) {
        truncated = !complete;
        hostScope = offline ? { omittedHostIds: ["remote"] } : {};
        worktrees = keys.map(worktreeId => ({
          repoId: "p", worktreeId, bot: worktreeId === "bot" ? "Assistant" : null,
          agents: read.includes(worktreeId) ? [{
            paneKey: "structured-agent-session-" + worktreeId + ":1", activity: { unread: false },
          }] : [],
        }));
        snapshots = keys.filter(key => key !== missingFrame).map(worktree => ({
          worktree,
          tabs: [worktree, ...(extra && worktree === "a" ? ["new"] : [])].map(id => ({
            id: id === "a" && tabId ? tabId : id, sessionId: id, type: "agent-session",
            chatStatus: { state: "done", mainAgent: { stateStartedAt: 40 } },
          })),
        }));
        await api.refresh();
        await Promise.allSettled([response]);
      },
      setHidden: hidden => (api.document.hidden = hidden),
      chat: api.chat, init: api.init, channel, connect, refresh: api.refresh,
      idCount: api.idCount, chatId: api.chatId,
      async restart() { await dispose(); dispose = start(); },
      seedRecent: row => (saved.recentClosed = [row]),
      async restore() {
        await api.restore();
        await api.settled();
        await Promise.allSettled([response]);
      },
      viewport, get scrollY() { return scrollY; },
      async select(key, edge) {
        const button = { dataset: { act: "select", id: api.chatId(key) },
          closest: selector => selector === ".edge" && edge ? nodes[edge] : null };
        await click({ target: { closest: () => button } });
        await api.settled();
      },
      async reveal(target) {
        listeners.revealChat(target);
        await api.settled();
        await Promise.allSettled([response]);
      },
      dispatch: op => handlers.layout({ operationId: crypto.randomUUID(), ...op }),
      async fold(key) {
        click({ target: { closest: () => ({ dataset: { act: "fold", id: api.id(key) } }) } });
        await Promise.allSettled([response]);
      },
      async drag(key, end = false) {
        const grip = { dataset: { id: api.id(key) }, closest: () => element };
        const pointer = { pointerId: 1, clientX: 0 };
        api.tree.onpointerdown({
          ...pointer, button: 0, isPrimary: true, clientY: 20,
          target: { closest: () => grip }, preventDefault() {},
        });
        api.tree.onpointermove({ ...pointer, clientY: end ? 40 : 0 });
        api.tree.onpointerup(pointer);
        await Promise.allSettled([response]);
      },
      sectionState: () => structuredClone(api.sectionState()),
      order: () => structuredClone(api.order()),
      async arrow({ project, workspace }, key) {
        const id = workspace ? api.id(workspace) : api.projectId(project);
        const target = { matches: () => true, dataset: { id } };
        api.document.onkeydown({ target, key, preventDefault() {} });
        await Promise.allSettled([response]);
      },
      get warning() { return element.textContent; },
      get layout() { return saved.layoutV2; },
      get legacy() { return saved.layout; },
      displayed: () => structuredClone(api.displayed()),
      next: handlers.nextUnread, activations, dispose: () => dispose(),
    };
  }
  return connect();
}

test("工作区截断且无活动时间时，仅提示截断并保持标签顺序", async () => {
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps")
      return { truncated: true, worktrees: [{ repoId: "p", worktreeId: "a", agents: [] }] };
    if (method === "chat.inventory")
      return { snapshots: [{ worktree: "a", tabs: ["1", "2"].map(id => ({
        id, sessionId: id, type: "agent-session",
      })) }] };
    throw Error(method);
  });
  const result = await read();
  assert.equal(result.layoutComplete, false);
  assert.equal(result.warning, "工作区列表被截断");
  assert.deepEqual(result.projects[0].items[0].items.map(t => t.key), ["1", "2"]);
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
  await p.drag("c");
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
    if (method === "chat.inventory") return { snapshots: [] };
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

test("快捷键定位避开顶部贴边区，长项目优先显示完整对话，刷新不重复定位", async t => {
  const p = panel();
  t.after(p.dispose);
  await p.show(["a"], true);
  await p.init();
  const target = { project: "p", workspace: "a", tab: "a" };
  Object.assign(p.viewport, { upper: 156, lower: 104 });
  await p.reveal(target);
  assert.equal(p.viewport.projectTop - p.scrollY, 30 + 156 + 8);
  const before = p.scrollY;
  p.viewport.rowOffset = 700;
  await p.refresh();
  assert.equal(p.scrollY, before);
  await p.reveal(target);
  assert.equal(p.viewport.projectTop + 700 + 52 - p.scrollY, 500 - 104 - 8);
});

test("仅成功的上下贴边点击定位项目，普通点击和失败保持原位", async t => {
  const p = panel();
  t.after(p.dispose);
  await p.show(["a", "b"], true);
  await p.init();
  const request = p.channel.request;
  p.channel.request = (name, input) => name === "action" ? { ok: false, error: "failed" } : request(name, input);
  await p.select("a", "#lower");
  assert.equal(p.scrollY, 0);
  p.channel.request = request;
  await p.select("a", "#lower");
  assert.equal(p.viewport.projectTop - p.scrollY, 38);
  p.viewport.projectTop = 200;
  await p.select("b");
  assert.equal(p.scrollY, 762);
  await p.select("a", "#upper");
  assert.equal(p.viewport.projectTop - p.scrollY, 38);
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
  await p.restart();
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
  await p.show(["b", "c"], true, false, { offline: true });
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
  await p.show(["a", "b", "c", "d"], true, false, { read: ["a", "b", "c"] });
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

test("共享 Worker 的面板立即同步拖动和折叠，重复投递不影响后续选择", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a", "b"], true);
  await a.init();
  await b.init();
  const send = a.channel.request;
  let operation;
  a.channel.request = (name, input) => {
    if (name === "layout") operation = input;
    return send(name, input);
  };
  await a.drag("b");
  assert.deepEqual(b.displayed(), [false, false, ["b", false], ["a", false]]);
  assert.ok(operation.operationId);
  await b.arrow({ workspace: "b" }, "ArrowDown");
  await b.fold("a");
  const ack = await send("layout", operation);
  assert.equal(ack.operationId, operation.operationId);
  assert.ok(ack.revision >= 3);
  assert.deepEqual(a.displayed(), [false, false, ["a", true], ["b", false]]);
  await a.refresh();
  assert.deepEqual(a.displayed(), b.displayed());
  await a.dispose();
});

test("远端手动折叠只覆盖对应临时展开，漏通知由快照恢复", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a"], true);
  await a.init();
  await b.init();
  await a.fold("a");
  await a.fold("p");
  await a.reveal({ project: "p", workspace: "a", tab: "a" });
  await b.fold("bots");
  assert.deepEqual(a.displayed(), [true, false, ["a", false]]);
  assert.deepEqual(b.displayed(), [true, true, ["a", true]]);
  await b.reveal({ project: "p", workspace: "a", tab: "a" });
  a.channel.receive = () => {};
  await b.fold("a");
  await a.refresh();
  assert.deepEqual(a.displayed(), [true, false, ["a", true]]);
  await a.dispose();
});

test("交错操作时保留乐观移动，延迟确认与旧快照均不回滚新选择", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a", "b"], true);
  await a.init();
  await b.init();
  const send = a.channel.request;
  const stale = await send("snapshot", {});
  Object.assign(stale.projects[0].items[0].items[0], { state: "run", tokens: 384 });
  const deliver = Promise.withResolvers(), confirm = Promise.withResolvers();
  a.channel.request = async (name, input) => {
    if (name === "snapshot") return stale;
    await deliver.promise;
    const result = send(name, input);
    await confirm.promise;
    return result;
  };
  const moved = a.drag("b");
  await b.fold("a");
  assert.deepEqual(a.displayed(), [false, false, ["b", false], ["a", true]]);
  deliver.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(a.displayed(), b.displayed());
  await b.arrow({ workspace: "a" }, "ArrowUp");
  await a.refresh();
  assert.deepEqual(a.displayed(), [false, false, ["a", true], ["b", false]]);
  assert.equal(a.chat().state, "run");
  assert.equal(a.chat().tokens, 384);
  confirm.resolve();
  await moved;
  assert.deepEqual(a.displayed(), b.displayed());
  await a.dispose();
});

test("重启后按新 Worker 的较低修订同步，旧通知不再生效", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a"], true);
  await a.init();
  await b.init();
  let late;
  const receive = a.channel.receive;
  a.channel.receive = (name, data) => { late = [name, data]; };
  await b.fold("p");
  await b.fold("bots");
  await b.fold("a");
  await a.refresh();
  const stale = await a.channel.request("snapshot", {});
  a.channel.receive = receive;
  await a.restart();
  await a.refresh();
  await b.refresh();
  await b.fold("bots");
  assert.deepEqual(a.displayed(), [false, true, ["a", true]]);
  a.channel.receive(...late);
  a.channel.request = () => stale;
  await a.refresh();
  a.channel.receive(...late);
  assert.deepEqual(a.displayed(), b.displayed());
  await a.dispose();
});

test("布局请求失败清除乐观折叠，后续通知仍然生效", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a"], true);
  await a.init();
  await b.init();
  a.channel.request = async () => { throw Error("disconnected"); };
  await a.fold("a");
  assert.equal(a.warning, "布局操作失败");
  assert.deepEqual(a.displayed(), [false, false, ["a", false]]);
  await b.fold("p");
  assert.deepEqual(a.displayed(), [false, true, ["a", false]]);
  await a.dispose();
});

test("离线迁移期间两面板交错定位、折叠与排序，写入重试后重载只保留手动偏好", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  const legacy = {
    [project]: { order: ["a", "b", "c"] },
    [workspace("b")]: { fold: true },
    [workspace("c")]: { fold: true },
  };
  const gate = Promise.withResolvers();
  let writes = 0;
  const a = panel(structuredClone(legacy), undefined, {
    readGate: gate.promise,
    writeGate() { if (++writes <= 2) throw Error("offline"); },
  });
  const b = a.connect();
  await a.show(["a", "c"], true, false, { offline: true });
  await a.init();
  await b.init();
  await a.reveal({ project: "p", workspace: "c", tab: "c" });
  await b.fold("a");
  await a.drag("c");
  await tick(500);
  assert.equal(writes, 0);
  gate.resolve();
  await tick(0);
  await tick(300);
  await tick(1000);
  await a.show(["a", "b", "c"], true);
  await b.refresh();
  assert.match(a.warning, /尚未保存/);
  assert.deepEqual(b.displayed(), [false, false, ["c", true], ["b", true], ["a", true]]);
  assert.deepEqual(a.displayed(), [false, false, ["c", false], ["b", true], ["a", true]]);
  await a.next();
  assert.deepEqual(a.activations, ["c"]);
  await b.fold("bots");
  await tick(3000);
  await a.refresh();
  assert.doesNotMatch(a.warning, /尚未保存/);
  assert.equal(writes, 3);
  assert.deepEqual(a.legacy, legacy);
  await a.restart();
  const reload = a.connect();
  await reload.init();
  assert.deepEqual(reload.displayed(), [true, false, ["c", true], ["b", true], ["a", true]]);
  await reload.dispose();
});

test("完整刷新时隐藏项目再显示，旧会话保留两级折叠", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const repo = { id: "p", displayName: "P" };
  const p = panel(undefined, [repo]);
  await p.show(["a"], true);
  const original = p.chatId("a");
  await p.fold("a");
  await p.fold("p");
  repo.hiddenFromSidebar = true;
  t.mock.timers.tick(60001);
  await p.show([], true);
  assert.deepEqual(p.order(), []);
  repo.hiddenFromSidebar = false;
  t.mock.timers.tick(60001);
  await p.show(["a"], true);
  assert.equal(p.chatId("a"), original);
  assert.deepEqual(p.displayed(), [false, true, ["a", true]]);
  await p.dispose();
});

test("共享快捷键定位只临时展开前台面板", async () => {
  const a = panel(), b = a.connect();
  await a.show(["a"], true);
  await a.init();
  await b.init();
  await a.fold("a");
  await a.fold("p");
  b.setHidden(true);
  await a.next();
  b.setHidden(false);
  await b.refresh();
  assert.deepEqual(a.displayed(), [false, false, ["a", false]]);
  assert.deepEqual(b.displayed(), [false, true, ["a", true]]);
  await a.dispose();
});

test("布局通知失败只记录操作和异常类型，确认仍成功", async () => {
  const logs = [];
  let dispatch;
  const dispose = register({
    panels: {
      handle(name, fn) { if (name === "layout") dispatch = fn; },
      post() { throw new TypeError("private"); },
    },
    commands: { register() {} },
    log: (...args) => logs.push(args),
  }, async () => {});
  assert.ok(dispatch({ operationId: "one", type: "setBotsFold", folded: true }).ok);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(logs, [["布局通知失败（TypeError）"]]);
  await dispose();
});

test("截断和标签暂缺保留行标识，完整移除再出现时分配新标识", async () => {
  const p = panel();
  await p.show(["a"], true);
  const original = p.chat().id;
  await p.show([], false);
  await p.show(["a"], true, false, { missingFrame: "a" });
  await p.show(["a"], true);
  assert.equal(p.chat().id, original);
  await p.show([], true);
  await p.show(["a"], true);
  assert.notEqual(p.chat().id, original);
  await p.dispose();
});

for (const mode of ["项目隐藏", "其他工作区缺少标签快照"]) {
  test(mode + "时仍回收可见工作区的旧对话 ID", async t => {
    const repos = [{ id: "p", displayName: "P" }];
    if (mode === "项目隐藏") repos.push({ id: "hidden", hidden: true });
    const p = panel(undefined, repos);
    t.after(p.dispose);
    await p.show(["a", "b"], true);
    const initial = p.idCount(), retained = p.chatId("b");
    for (let i = 0; i < 12; i++) {
      await p.show(["a", "b"], true, false, {
        tabId: "new-" + i, missingFrame: mode === "项目隐藏" ? undefined : "b",
      });
    }
    assert.equal(p.idCount(), initial);
    await p.show(["a", "b"], true);
    assert.equal(p.chatId("b"), retained);
  });
}

test("跨区切换中保留最后点击的对话，连续点击同一目标不重复切换", async t => {
  const p = panel();
  t.after(p.dispose);
  await p.show(["a", "b", "c"], true);
  await p.init();
  const gate = Promise.withResolvers(), requests = [];
  const request = p.channel.request;
  p.channel.request = async (name, input) => {
    if (name === "action") {
      requests.push(input.tab);
      await gate.promise;
    }
    return request(name, input);
  };
  const first = p.select("a");
  await p.select("b");
  await p.select("c");
  await p.select("c");
  assert.deepEqual(requests, ["a"]);
  gate.resolve();
  await first;
  assert.deepEqual(requests, ["a", "c"]);
});

test("空列表保留无归属对话和 Bots，两个分组可各自折叠", async t => {
  const handlers = {};
  const dispose = register({ storage: { get() {}, set() {} },
    panels: { handle: (key, fn) => handlers[key] = fn, post() {} },
  }, async method => {
    if (method === "repo.list") return { repos: [] };
    if (method === "worktree.ps") return { worktrees: [] };
    if (method === "chat.inventory") return { snapshots: [] };
    throw Error(method);
  });
  t.after(dispose);
  const data = await handlers.snapshot();
  assert.deepEqual(data.unassigned.items, []);
  assert.deepEqual(data.bots.items, []);
  assert.deepEqual(data.projects, []);
  const fold = await handlers.layout({ type: "setUnassignedFold", folded: true, operationId: "fold" });
  assert.ok(fold.ok);
  const after = await handlers.snapshot();
  assert.equal(after.unassigned.fold, true);
  assert.equal(after.bots.fold, false);
});

test("面板在没有对话时仍把无归属对话和 Bots 放在项目之前，折叠互不影响", async t => {
  const p = panel();
  t.after(p.dispose);
  await p.show([], true);
  await p.init();
  assert.deepEqual(p.sectionState(), [["无归属对话", false], ["Bots", false], ["P", false]]);
  await p.fold("unassigned");
  await p.refresh();
  assert.deepEqual(p.sectionState(), [["无归属对话", true], ["Bots", false], ["P", false]]);
  await p.fold("bots");
  await p.fold("unassigned");
  await p.refresh();
  assert.deepEqual(p.sectionState(), [["无归属对话", false], ["Bots", true], ["P", false]]);
});

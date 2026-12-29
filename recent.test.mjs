import assert from "node:assert/strict";
import { test } from "node:test";
import { makeReader, register } from "./worker.mjs";
import { recentHistory } from "./recent.mjs";

function historyFixture({ bot = false, saved = [], background } = {}) {
  const worktrees = ["a", "b"].map(worktreeId => ({
    worktreeId, repoId: "p", agents: [],
    ...(bot && worktreeId === "a" ? { bot: "助手", botHome: true, isActive: true } : {}),
  }));
  const [a, b] = worktrees.map(({ worktreeId: id }) => ({
    worktree: id,
    tabs: [{ type: "agent-session", id, sessionId: id, title: id }],
  }));
  const writes = [];
  const history = recentHistory({
    get: () => saved,
    set: (_, entries) => writes.push(structuredClone(entries)),
  });
  const inventory = { worktrees };
  const frames = { snapshots: [a, b] };
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "Project" }] };
    if (method === "worktree.ps") return inventory;
    if (method === "chat.inventory") return frames;
    throw Error(method);
  }, { trackRecent: history, background });
  return { read, a, b, frames, writes, inventory, dispose: history.dispose };
}

test("连续缺失标签快照再恢复，不写入误关记录，也不挤掉第 30 条历史", async () => {
  const saved = Array.from({ length: 30 }, (_, i) => ({
    project: "p", workspace: "a", session: "old" + i, name: "old", closedAt: 100 - i,
  }));
  const { read, frames, a, b, writes } = historyFixture({ saved });
  for (const snapshots of [[a, b], [b], [{ worktree: "a" }, b], [a, b]]) {
    frames.snapshots = snapshots;
    assert.deepEqual((await read()).projects[0].recent, saved);
  }
  assert.deepEqual(writes, []);
});

test("缺失期间其他工作区照常记录，恢复后空列表只关闭一次", async () => {
  const { read, frames, a, b, writes, dispose } = historyFixture();
  const recent = async () => (await read()).projects[0].recent.map(r => r.session);
  await recent();
  frames.snapshots = [b];
  b.tabs = [];
  assert.deepEqual(await recent(), ["b"]);
  a.tabs = [];
  frames.snapshots = [a, b];
  assert.deepEqual(await recent(), ["a", "b"]);
  assert.deepEqual(await recent(), ["a", "b"]);
  await dispose();
  assert.deepEqual(writes.map(rows => rows.map(r => r.session)), [["a", "b"]]);
});

test("Bot 标签缺失时仍能列出后台对话，恢复后仅记录实际关闭的原生标签", async () => {
  let pending = [];
  const { read, frames, a, b } = historyFixture({
    bot: true, background: { list: async () => pending },
  });
  await read();
  frames.snapshots = [b];
  pending = [{ id: "pending", sessionId: "new", background: true, time: 1 }];
  const { bots } = await read();
  assert.equal(bots.items[0].active, false);
  assert.deepEqual(bots.recent, []);
  frames.snapshots = [a, b];
  a.tabs = [];
  assert.deepEqual((await read()).bots.recent.map(r => r.session), ["a"]);
});

test("Bot 后台查询失败不影响其他项目关闭记录，工作区归档不算关闭", async () => {
  let fail = false;
  const { read, b, inventory } = historyFixture({
    bot: true, background: { list: async () => {
      if (fail) throw Error("offline");
      return [];
    } },
  });
  await read();
  fail = true;
  b.tabs = [];
  const snapshot = await read();
  assert.deepEqual(snapshot.projects[0].recent.map(r => r.session), ["b"]);
  assert.deepEqual(snapshot.bots.recent, []);
  inventory.worktrees[0].isArchived = true;
  assert.deepEqual((await read()).bots.recent, []);
});

test("工作区清单截断期间仍记录可见项，清单恢复后继续比较缺失项", async () => {
  const { read, inventory, a, b } = historyFixture();
  await read();
  const omitted = inventory.worktrees.shift();
  inventory.truncated = true;
  b.tabs = [];
  assert.deepEqual((await read()).projects[0].recent.map(r => r.session), ["b"]);
  inventory.worktrees.push(omitted);
  inventory.truncated = false;
  a.tabs = [];
  assert.deepEqual((await read()).projects[0].recent.map(r => r.session), ["a", "b"]);
});

function navigation(storage) {
  const handlers = {};
  const handle = (name, fn) => handlers[name] = fn;
  const frame = {
    worktree: "a", activeTabId: "first",
    tabs: ["first", "next", "closing"].map(id => ({
      id, sessionId: id, title: id, type: "agent-session",
      chatStatus: { state: id === "next" ? "waiting" : "idle" },
    })),
  };
  const dispose = register({
    storage, panels: { handle, post() {} }, commands: { register: handle },
  }, async (method, params) => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps")
      return { worktrees: [{ repoId: "p", worktreeId: "a", agents: [], isActive: true }] };
    if (method === "chat.inventory") return { snapshots: [frame] };
    if (method === "session.tabs.activate") {
      frame.activeTabId = params.tabId;
      return {};
    }
    throw Error(method);
  }, async () => []);
  return { handlers, frame, dispose };
}

const savedRow = session => ({ project: "p", workspace: "a", session, name: session, closedAt: 1 });
const recentIds = snapshot => snapshot.projects[0].recent.map(r => r.session);

test("旧历史读取挂起时可导航、关闭和重开，恢复后去重并保留最近 30 条", { timeout: 3000 }, async () => {
  const gate = Promise.withResolvers(), writes = [];
  const { handlers, frame, dispose } = navigation({
    get: key => key === "recentClosed" ? gate.promise : undefined,
    set: (key, rows) => { if (key === "recentClosed") writes.push(rows); },
  });
  const initial = handlers.snapshot();
  try {
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.deepEqual(recentIds(await initial), []);
    assert.equal((await handlers.action({
      op: "select", project: "p", workspace: "a", tab: "first",
    })).ok, true);
    const closed = frame.tabs.pop();
    assert.deepEqual(recentIds(await handlers.snapshot()), ["closing"]);
    frame.tabs.push(closed);
    assert.deepEqual(recentIds(await handlers.snapshot()), []);
    frame.tabs.pop();
    assert.deepEqual(recentIds(await handlers.snapshot()), ["closing"]);
    assert.equal(writes.length, 0);
  } finally {
    gate.resolve(["first", "closing", ...Array.from({ length: 30 }, (_, i) => "old" + i)].map(savedRow));
  }
  const expected = ["closing", ...Array.from({ length: 29 }, (_, i) => "old" + i)];
  assert.deepEqual(recentIds(await handlers.snapshot()), expected);
  await dispose();
  assert.deepEqual(writes.map(rows => rows.map(r => r.session)), [expected]);
  assert.ok(writes[0][0].closedAt > 1);
});

test("历史慢写不占导航队列，在途重开后按顺序保存最新历史", { timeout: 4000 }, async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), writes = [];
  const { handlers, frame, dispose } = navigation({
    get() {},
    async set(key, rows) {
      if (key !== "recentClosed") return;
      writes.push(rows.map(r => r.session));
      started.resolve();
      await release.promise;
    },
  });
  await handlers.snapshot();
  const closed = frame.tabs.pop();
  const refresh = handlers.snapshot();
  try {
    await started.promise;
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.deepEqual(recentIds(await refresh), ["closing"]);
    frame.tabs.push(closed);
    assert.deepEqual(recentIds(await handlers.snapshot()), []);
    assert.deepEqual(writes, [["closing"]]);
  } finally {
    release.resolve();
    await dispose();
  }
  assert.deepEqual(writes, [["closing"], []]);
});

test("读取超时后保留本次关闭，损坏记录不被覆盖，迟到结果不能回滚历史", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const gate = Promise.withResolvers(), saved = [], warnings = [];
  let attempts = 0;
  const track = recentHistory({
    get() {
      attempts++;
      if (attempts === 1) return gate.promise;
      if (attempts === 2) return [{ session: "malformed" }];
      return [savedRow("first"), savedRow("old")];
    },
    set: (_, value) => saved.push(value.map(row => row.session)),
  }, message => warnings.push(message));
  const tab = { name: "关闭", sessionId: "first" }, workspace = { key: "a", items: [tab] };
  const project = { key: "p", items: [workspace] };
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const observe = () => track([project]);
  observe();
  workspace.items = [];
  observe();
  await tick(10000);
  await tick(1000);
  assert.match(observe(), /读取失败/);
  assert.deepEqual(project.recent.map(r => r.session), ["first"]);
  assert.deepEqual(saved, []);
  assert.equal(warnings.length, 1);
  await tick(3000);
  gate.resolve([savedRow("late")]);
  await tick(300);
  assert.equal(observe(), undefined);
  assert.deepEqual(project.recent.map(r => r.session), ["first", "old"]);
  assert.deepEqual(saved, [["first", "old"]]);
  await track.dispose();
});

test("历史写入连续失败仅提示一次，重试合并期间的关闭并在成功后清除提示", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const warnings = [], attempts = [];
  const track = recentHistory({
    get: () => [],
    set: (_, rows) => {
      attempts.push(rows.map(r => r.session));
      if (attempts.length < 3) throw Error("offline");
    },
  }, message => warnings.push(message));
  const tabs = ["a", "b"].map(name => ({ name, sessionId: name }));
  const project = { key: "p", items: [{ key: "a", items: tabs }] };
  const observe = () => track([project]);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick(0);
  observe();
  tabs.pop();
  observe();
  await tick(300);
  await tick(1000);
  tabs.pop();
  assert.match(observe(), /尚未保存/);
  assert.equal(warnings.length, 1);
  await tick(3000);
  assert.equal(observe(), undefined);
  assert.deepEqual(attempts, [["b"], ["b"], ["a", "b"]]);
  await track.dispose();
});

test("无归属对话切换和恢复均使用实际工作区，关闭最后一条后保留恢复入口", async t => {
  const handlers = {}, opens = [];
  const handle = (key, fn) => handlers[key] = fn;
  const group = "folder-workspace:thread-home-test";
  const ws = { worktreeId: "folder:a", repoId: group, agents: [], isActive: false };
  const chat = { type: "agent-session", id: "tab", sessionId: "s", title: "Test", chatStatus: { state: "waiting" } };
  const frame = { worktree: ws.worktreeId, tabs: [chat] };
  const dispose = register({
    panels: { handle, post() {} }, commands: { register: handle },
    storage: { get() {}, set() {} },
    host: { call(method, params) {
      assert.equal(method, "workspace.open");
      opens.push(params.workspaceId);
      ws.isActive = true;
      return { opened: true };
    } },
  }, async (method, input) => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "Home" }] };
    if (method === "worktree.ps") return { worktrees: [ws] };
    if (method === "chat.inventory") return { snapshots: [frame], complete: true };
    if (method === "agentSession.reveal") {
      assert.equal(input.sessionId, "s");
      frame.tabs.push(chat);
      return { ok: true, sessionId: "s", workspaceId: ws.worktreeId };
    }
    assert.equal(input.worktree, "id:folder:a");
    assert.equal(input.tabId, chat.id);
    if (method === "session.tabs.activate") frame.activeTabId = input.tabId;
    else if (method === "session.tabs.close") frame.tabs = [];
    else throw Error(method);
    return {};
  });
  t.after(dispose);
  const section = (await handlers.snapshot()).unassigned;
  assert.equal(section.unassigned, true);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  const target = { project: section.key, workspace: ws.worktreeId };
  assert.equal((await handlers.action({ ...target, op: "close", tab: chat.id })).ok, true);
  const history = (await handlers.snapshot()).unassigned;
  assert.equal(history.recent[0].session, "s");
  assert.equal(history.items[0].items.length, 0);
  ws.isActive = false;
  const restore = () => handlers.action({ ...target, op: "restore", session: "s" });
  ws.repoId = "p";
  assert.equal((await restore()).ok, false);
  ws.repoId = group;
  assert.equal((await restore()).ok, true);
  assert.deepEqual(opens, ["folder:a", "folder:a"]);
  assert.deepEqual((await handlers.snapshot()).unassigned.recent, []);
});

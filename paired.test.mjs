import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import manifest from "./orca-plugin.json" with { type: "json" };
import { register, runtime } from "./worker.mjs";
import { windowNavigation } from "./window-navigation.mjs";
import { remoteMetrics } from "./metrics.mjs";

function fixture(t, loadTasks = null) {
  const handlers = {}, writes = [];
  const handle = (key, fn) => handlers[key] = fn;
  const machines = new Map();
  function machine(id, state) {
    const m = { id, state, active: true, open: true, session: "same", offline: false };
    machines.set(id, m);
    m.call = async (method, params) => {
      if (m.offline) throw Error("offline");
      if (method === "client.workspace") {
        assert.equal(id, "local");
        if (client.windowGate) await client.windowGate;
        return client.view;
      }
      m.onRead?.(method);
      if (method === "client.windows") return { windows: client.windows ?? [{ windowKey: "main", live: true }] };
      if (method === "chat.inventory" && m.inventoryGate) await m.inventoryGate;
      if (m.wait) await m.wait;
      if (method === "plugins.list") return m.stats ? [{
        pluginKey: "local.project-rail", publisher: "local", status: "running", commands: [{ id: "readRailMetrics" }],
      }] : [];
      if (method === "plugins.invokeCommand") return m.stats(params.args.section);
      if (method === "diagnostics.memory") return { host: { totalMemory: 80, usedMemory: 20 } };
      if (method === "bots.list") return { bots: [{ name: "日报", id: "owner" }] };
      if (method === "bots.chats.open") {
        writes.push([id, method, params]);
        return { focused: false, sessionId: m.session };
      }
      if (method === "repo.list") return { repos: [{ id: "p", displayName: "demo" }] };
      const workspace = m.bot ? "folder:home" : m.workspace ?? "w";
      if (method === "worktree.ps") return {
        worktrees: [{ worktreeId: workspace, repoId: m.repoId ?? "p",
          ...(m.bot && { botHome: true, bot: "日报" }), path: "/shared", isActive: m.active,
          agents: m.unread == null ? [] : [{
            paneKey: "structured-agent-session-" + m.session + ":0", activity: { unread: m.unread },
          }] }],
        hostScope: { omittedHostIds: id === "local" ? ["runtime:a%2F1", "runtime:b"] : [] },
      };
      if (method === "chat.inventory") return { snapshots: m.missing ? [] : [{
        worktree: workspace, activeTabId: m.open ? (m.tab ?? "tab") : null,
        tabs: m.open ? [{ type: "agent-session", id: m.tab ?? "tab", sessionId: m.session,
          title: id, chatStatus: { state: m.state, stateStartedAt: m.started } }] : [],
      }] };
      if (method === "chat.acknowledgements") return new Map();
      writes.push([id, method, params]);
      if (method === "agentSession.reveal") {
        assert.equal(params.sessionId, "same");
        m.open = true;
        return { ok: true, workspaceId: "w", sessionId: "same" };
      }
      assert.equal(params.worktree, "id:" + workspace);
      if (method === "worktree.activate") {
        await m.onOpen?.();
        return { activated: true, worktreeId: m.replyId ?? "w", hostWindow: "none" };
      }
      assert.equal(params.tabId, m.tab ?? "tab");
      if (method === "session.tabs.close") {
        if (m.refuse) return { refused: true };
        m.open = false;
      } else {
        assert.equal(method, "session.tabs.activate");
        if (m.onActivate) m.onActivate();
        return m.reply ?? { activeTabId: params.tabId, worktree: workspace,
          tabs: [{ id: params.tabId, sessionId: m.session }] };
      }
      return {};
    };
    return m;
  }
  const local = machine("local", "idle"), a = machine("a/1", "waiting"), b = machine("b", "working");
  const client = {
    current: "w",
    workspaces: [
      { hostId: "local", path: "/shared", id: "w" },
      { hostId: "runtime:a%2F1", path: "/shared", id: "identity:a" },
      { hostId: "runtime:b", path: "/shared", id: "identity:b" },
    ],
    async call(method, params) {
      if (method === "workspace.list") return { workspaces: client.workspaces, truncated: client.truncated };
      if (method === "workspace.readContext") return { workspaceId: client.current };
      assert.equal(method, "workspace.open");
      writes.push(["local", method, params]);
      if (!client.denied && !client.ignore) client.current = params.workspaceId;
      local.active = client.current === "w";
      return { opened: !client.denied };
    },
  };
  const dispose = register({
    host: client,
    panels: { handle, post: (name, data) => client.onPost?.(name, data) }, commands: { register: handle },
    storage: { async get() {}, async set() {} },
  }, local.call, null, loadTasks, {
    getHosts: async () => [a, b].map(({ id }) => ({ kind: "environment", id, name: id })),
    connect: id => machines.get(id).call,
    windows: windowNavigation(local.call),
  });
  t.after(dispose);
  async function read(input) {
    await settle();
    return handlers.snapshot(input);
  }
  async function refresh() {
    await read({ poll: true });
    return read();
  }
  async function start() {
    await read();
    return refresh();
  }
  return { handlers, writes, read, start, refresh, a, b, client };
}

function target(p) {
  const w = p.items[0];
  return { project: p.key, workspace: w.key, tab: w.items[0].key };
}

test("配对服务器同 ID 隔离，快捷键跨主机切换和回退", async t => {
  const { start, read, handlers, writes } = fixture(t);
  const { projects, layoutComplete } = await start();
  assert.equal(layoutComplete, true);
  assert.deepEqual(projects.map(p => p.host), [undefined, "a/1", "b"]);
  for (const key of ["project", "workspace", "tab"])
    assert.equal(new Set(projects.map(p => target(p)[key])).size, 3);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(writes.map(w => w[0]), ["a/1", "local"]);
  assert.deepEqual((await read()).projects.map(p => p.items[0].items[0].active), [false, true, false]);
  assert.equal(await handlers.previousChat(), "Chat switched");
  assert.equal(writes.at(-1)[0], "local");
});

test("手动聚焦配对弹窗时，按客户端标签识别当前对话并跳过同一条", async t => {
  const { start, read, handlers, b, client, writes } = fixture(t);
  b.state = "idle";
  const view = { activeWorkspace: { hostId: "runtime:a%2F1", workspaceKey: "w" },
    split: { activeTabId: "structured-agent-session-same" } };
  client.windows = [{ windowKey: "main", live: true }, { windowKey: "pop", live: true, focused: true, view }];
  const active = data => data.projects.map(p => p.items[0].items[0].active);
  assert.deepEqual(active(await start()), [false, true, false]);
  assert.equal(await handlers.nextUnread(), "No eligible chat");
  assert.deepEqual(writes, []);
  view.split.activeTabId = "other";
  assert.deepEqual(active(await read()), [false, false, false]);
  delete view.split;
  assert.deepEqual(active(await read()), [false, true, false]);
  view.activeWorkspace.hostId = "local";
  assert.deepEqual(active(await read()), [true, false, false]);
});

test("配对统计只转发独立子任务标记，侧栏和快捷键按主机隔离", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const source = fixture(t, async () => ({ parents: new Map([["same", "parent"]]), counts: new Map() }));
  const { start, read, a, handlers, client } = fixture(t);
  a.stats = section => source.handlers.readRailMetrics({ section });
  await start();
  const { projects } = await read();
  assert.deepEqual(projects.map(p => p.items[0].items[0].taskParent), [undefined, true, undefined]);
  const calls = [];
  a.onRead = method => calls.push(method);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.equal(client.current, "identity:b");
  assert.deepEqual(calls.filter(method => method.startsWith("plugins.")), []);
  t.mock.timers.tick(10000);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.equal(client.current, "identity:a");
});

test("配对独立子任务不显示未读，只接受布尔标记", async t => {
  const { start, read, a, b } = fixture(t);
  for (const m of [a, b]) {
    const data = taskStats(0);
    data.chats[0].taskParent = m === a ? true : "parent";
    Object.assign(m, { state: "done", unread: true, stats: () => data });
  }
  await start();
  const [child, other] = (await read()).projects.slice(1).map(p => p.items[0].items[0]);
  assert.deepEqual([child.taskParent, child.state, child.unread], [true, "read", false]);
  assert.deepEqual([other.taskParent, other.state, other.unread], [undefined, "new", true]);
});

function taskStats(activeTasks, started = 10) {
  const counters = { tokens: null, parts: [] };
  return { version: 1, bots: counters, workspaces: [],
    chats: [{ workspace: "w", session: "same", started, activeTasks, agents: [], ...counters }] };
}

test("配对主对话已读但仍有派发任务，快捷键按侧栏状态跨主机跳转并回到本机同 ID 会话", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const { start, read, a, b, handlers, client } = fixture(t);
  for (const m of [a, b]) Object.assign(m, { state: "done", started: 10, unread: false });
  b.stats = () => taskStats(1);
  await start();
  const { projects } = await read();
  const [other, parent] = projects.slice(1).map(p => p.items[0].items[0]);
  assert.equal(other.state, "read");
  assert.deepEqual([parent.state, parent.unread, parent.activeTasks], ["run", false, 1]);
  // Panels would refresh at this age, but the current sample is still usable.
  t.mock.timers.tick(5000);
  const calls = [], revealed = [];
  a.onRead = b.onRead = method => calls.push(method);
  client.onPost = (name, data) => {
    if (name === "revealChat") revealed.push(data);
  };
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.equal(client.current, "identity:b");
  assert.equal(await handlers.previousChat(), "Chat switched");
  assert.equal(client.current, "w");
  assert.deepEqual(revealed, [target(projects[2]), target(projects[0])]);
  assert.deepEqual(calls.filter(method => method.startsWith("plugins.")), []);
});

test("配对主对话保留阶段回复未读标记，快捷键优先选择正常完成的未读对话", async t => {
  const { start, read, a, b, handlers, client } = fixture(t);
  Object.assign(a, { state: "done", started: 10, unread: true, stats: () => taskStats(1) });
  Object.assign(b, { state: "done", started: 20, unread: true });
  await start();
  const parent = (await read()).projects[1].items[0].items[0];
  assert.deepEqual([parent.state, parent.unread], ["run", true]);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.equal(client.current, "identity:b");
});

test("配对统计和原生对话都缺少回合时间时，侧栏和快捷键保留已读状态", async t => {
  const { start, read, a, b, handlers } = fixture(t);
  Object.assign(a, { state: "done", unread: false, stats: () => taskStats(1, null) });
  b.state = "idle";
  await start();
  const parent = (await read()).projects[1].items[0].items[0];
  assert.deepEqual([parent.state, await handlers.nextUnread()], ["read", "No eligible chat"]);
});

for (const reason of ["回合变化", "任务结束", "缓存过期"]) {
  test("配对主对话" + reason + "后，快捷键不沿用旧任务", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 100000 });
    const { start, read, a, b, handlers } = fixture(t);
    Object.assign(a, { state: "done", started: 10, unread: false, stats: () => taskStats(1) });
    b.state = "idle";
    await start();
    assert.equal((await read()).projects[1].items[0].items[0].state, "run");
    t.mock.timers.tick(reason === "缓存过期" ? 10000 : 5000);
    if (reason === "回合变化") a.started = 20;
    if (reason === "任务结束") {
      a.stats = () => taskStats(0);
      await read();
      assert.equal((await read()).projects[1].items[0].items[0].state, "read");
    }
    const calls = [];
    a.onRead = method => calls.push(method);
    assert.equal(await handlers.nextUnread(), "No eligible chat");
    assert.deepEqual(calls.filter(method => method.startsWith("plugins.")), []);
  });
}

test("一台配对主机离线且另一台统计尚未返回，快捷键直接选择原生工作中对话", async t => {
  const { start, a, b, handlers, client } = fixture(t);
  const pending = Promise.withResolvers();
  a.offline = true;
  let requests = 0;
  b.stats = () => {
    requests++;
    return pending.promise;
  };
  try {
    await start();
    assert.equal(requests, 1);
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.equal(client.current, "identity:b");
    assert.equal(requests, 1);
  } finally {
    pending.resolve(taskStats(0));
  }
});

test("配对会话型标签直接关闭，复核与刷新共用清单且不阻塞下一次操作", async t => {
  const { start, handlers, b, writes, read } = fixture(t);
  b.tab = "agent-session:same";
  const projects = (await start()).projects;
  const close = { ...target(projects[2]), op: "close" };
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  b.inventoryGate = gate.promise;
  const calls = [];
  b.onRead = method => calls.push(method);
  const result = handlers.action(close);
  await settle();
  assert.equal(calls[0], "session.tabs.close");
  assert.deepEqual(await Promise.race([result, settle()]), {
    ok: true, pendingClose: projects[2].items[0].items[0].sessionId,
  });
  assert.deepEqual((await read()).pendingCloses, [projects[2].items[0].items[0].sessionId]);
  const next = handlers.action({ ...target(projects[0]), op: "select" });
  assert.equal((await Promise.race([next, settle()]))?.ok, true);
  await handlers.action(close);
  assert.equal(writes.filter(([, method]) => method === "session.tabs.close").length, 1);
  gate.resolve();
  await settle();
  assert.equal(calls.filter(method => method === "chat.inventory").length, 1);
  assert.equal((await read()).projects[2].recent.length, 1);
  assert.match(await handlers.diagnostics(), /close confirmed/);
});

test("配对关闭复核出错时通知面板，不把仍在的会话记入历史或重发关闭", async t => {
  const { start, handlers, b, client, writes, read } = fixture(t);
  b.tab = "agent-session:same";
  const dest = target((await start()).projects[2]);
  const events = [];
  client.onPost = name => events.push(name);
  b.onRead = method => {
    if (method !== "chat.inventory") return;
    b.open = true;
    b.onRead = undefined;
    throw Error("PRIVATE_TITLE");
  };
  const result = await handlers.action({ ...dest, op: "close" });
  assert.ok(result.pendingClose);
  const snapshot = await read();
  assert.ok(events.includes("closeUnconfirmed"));
  assert.deepEqual(snapshot.pendingCloses, []);
  assert.equal(snapshot.projects[2].recent.length, 0);
  assert.equal(target(snapshot.projects[2]).tab, dest.tab);
  assert.equal(writes.length, 1);
  const log = await handlers.diagnostics();
  assert.match(log, /close unconfirmed/);
  assert.doesNotMatch(log, /PRIVATE_TITLE|close confirmed/);
});

test("快速关闭尊重原生取消与拒绝，未接受的操作不启动后台确认", async t => {
  const { start, handlers, b, read } = fixture(t);
  b.tab = "agent-session:same";
  const close = { ...target((await start()).projects[2]), op: "close" };
  b.onRead = method => {
    if (method === "session.tabs.close") throw Error("session_tab_close_canceled");
  };
  assert.deepEqual(await handlers.action(close), { ok: true, canceled: true });
  await read();
  b.onRead = undefined;
  b.refuse = true;
  assert.equal((await handlers.action(close)).ok, false);
  assert.deepEqual((await read()).pendingCloses, []);
  assert.doesNotMatch(await handlers.diagnostics(), /close accepted|close confirmed|close unconfirmed/);
});

test("只关闭、恢复目标服务器的会话，拒绝过期标签和跨主机混用", async t => {
  const { start, read, handlers, writes, b } = fixture(t);
  const { projects } = await start();
  const dest = target(projects[2]);
  assert.equal((await handlers.action({ ...dest, op: "close", tab: target(projects[1]).tab })).ok, false);
  b.session = "changed";
  assert.equal((await handlers.action({ ...dest, op: "close" })).ok, false);
  assert.deepEqual(writes, []);
  b.session = "same";
  assert.equal((await handlers.action({ ...dest, op: "close" })).ok, true);
  const closed = (await read()).projects;
  assert.deepEqual(closed.map(p => p.recent.length), [0, 0, 1]);
  assert.equal((await handlers.action({ ...dest, op: "restore", session: closed[2].recent[0].session })).ok, true);
  assert.deepEqual(writes.map(w => w[1]), ["session.tabs.close", "agentSession.reveal", "workspace.open", "session.tabs.activate"]);
  assert.deepEqual(writes.map(w => w[0]), ["b", "b", "local", "b"]);
  assert.equal((await read()).projects[2].recent.length, 0);
});

test("离线与标签缺失不会误记关闭，慢主机不阻塞其他主机，恢复后更新状态", async t => {
  const { start, refresh, a, b, handlers } = fixture(t);
  await start();
  a.offline = true;
  const partial = await refresh();
  assert.equal(partial.layoutComplete, false);
  assert.deepEqual(partial.projects.map(p => p.host), [undefined, "b"]);
  a.offline = false;
  a.missing = true;
  assert.equal((await refresh()).projects[1].recent.length, 0);
  a.missing = false;
  a.state = "working";
  const gate = Promise.withResolvers();
  b.wait = gate.promise;
  const restored = (await refresh()).projects[1];
  assert.equal(restored.recent.length, 0);
  assert.equal(restored.items[0].items[0].state, "run");
  assert.equal((await handlers.action({ ...target(restored), op: "open" })).ok, true);
  gate.resolve();
});

test("面板尚未打开时首次快捷键也能找到远程等待项", async t => {
  const { handlers, writes } = fixture(t);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(writes.map(w => w[0]), ["a/1", "local"]);
});

test("慢服务器不阻塞快捷键选择其他服务器，响应后补齐列表", async t => {
  const { start, a, b, handlers, read, writes } = fixture(t);
  const gate = Promise.withResolvers();
  b.wait = gate.promise;
  const data = await start();
  assert.equal(data.layoutComplete, false);
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.equal(writes[0][0], a.id);
  gate.resolve();
  await settle();
  const fresh = await read();
  assert.equal(fresh.layoutComplete, true);
});

test("远程已读接口不可用仍可看见对话，不误报未读", async t => {
  const { start, a } = fixture(t);
  a.state = "done";
  const data = await start();
  assert.match(data.warning, /远程已读状态暂不可用/);
  assert.equal(data.projects[1].items[0].items[0].unread, false);
});

test("打开配对工作区只切换当前客户端，独立于服务器的激活状态", async t => {
  const { start, a, handlers, client, writes, read } = fixture(t);
  a.active = false;
  const dest = target((await start()).projects[1]);
  assert.equal((await handlers.action({ ...dest, op: "open" })).ok, true);
  assert.deepEqual(writes, [["local", "workspace.open", { workspaceId: "identity:a" }]]);
  assert.equal(client.current, "identity:a");
  assert.equal(a.active, false);
  assert.equal((await read()).projects[1].items[0].active, true);
  assert.equal((await handlers.action({ ...dest, op: "open" })).ok, true);
  assert.equal(writes.length, 1);
});

test("本机工作区列表截断或匹配不唯一时不切换工作区或标签", async t => {
  const { start, handlers, client, writes } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.truncated = true;
  assert.match((await handlers.action({ ...dest, op: "open" })).error, /无法唯一识别/);
  client.truncated = false;
  const [row] = client.workspaces.splice(1, 1);
  client.workspaces.push(row, { ...row, id: "duplicate" });
  assert.match((await handlers.action({ ...dest, op: "open" })).error, /无法唯一识别/);
  assert.deepEqual(writes, []);
});

test("服务器已激活且客户端返回 opened，仍须确认客户端实际切换", async t => {
  const { start, handlers, client } = fixture(t);
  client.ignore = true;
  const dest = target((await start()).projects[1]);
  assert.match((await handlers.action({ ...dest, op: "open" })).error, /工作区切换未完成/);
});

test("本机拒绝打开时不向配对主机回退", async t => {
  const { start, handlers, client, writes } = fixture(t);
  client.denied = true;
  const dest = target((await start()).projects[1]);
  assert.equal((await handlers.action({ ...dest, op: "open" })).ok, false);
  assert.deepEqual(writes, [["local", "workspace.open", { workspaceId: "identity:a" }]]);
});

test("顶部主机手动指定，项目、同 ID 对话、子智能体及速度始终匹配所属服务器", async t => {
  const { start, handlers, read, a, b } = fixture(t);
  function stats(n, state) {
    const counters = { tokens: n, parts: [{ tokens: n, provider: "Codex", model: "m" }] };
    return section => section === "overview"
      ? { version: 1, overview: { cpu: n, usage: { today: n } } }
      : { version: 1, bots: { tokens: null, parts: [] },
        workspaces: [{ workspace: "w", ...counters }],
        chats: [{ workspace: "w", session: "same", state, started: null, ...counters,
          agents: [{ name: "worker" + n, state: "open", tokens: n - 1 }],
          response: { status: "output", speed: n + 1, probeSince: 123 } }] };
  }
  a.stats = stats(12, "wait");
  b.stats = stats(49, "run");
  await start();
  const r = await handlers.overview({ host: "runtime:a%2F1" });
  assert.deepEqual(r.hosts.map(h => h.name), ["a/1", "b"]);
  assert.equal(r.cpu, 12);
  assert.equal((await handlers.overview({ host: "runtime:b" })).usage.today, 49);
  const { projects } = await read();
  for (const [i, n] of [[1, 12], [2, 49]]) {
    const p = projects[i], w = p.items[0], chat = w.items[0];
    assert.deepEqual([p.tokens, w.tokens, chat.tokens], [n, n, n]);
    assert.equal(chat.agents[0].tokens, n - 1);
    assert.equal(chat.response.speed, n + 1);
    assert.equal(chat.response.probeSince, undefined);
  }
  assert.equal(projects[0].items[0].items[0].response?.speed, undefined);
  assert.equal((await handlers.overview({ host: "runtime:b" })).cpu, 49);
});

test("统计插件不可用时只向所选配对环境查询 CLI 内存，不转发进程信息", async () => {
  const calls = [];
  let host = { totalMemory: 100, usedMemory: 0, cpu: 90 };
  const metrics = remoteMetrics(id => runtime(id, async (_, args) => {
    calls.push(args);
    const result = args[0] === "plugin" ? { plugins: [] } : { host, processes: ["private"] };
    return { stdout: JSON.stringify({ result }) };
  }));
  const read = () => metrics.overview("runtime:a%2F1");
  assert.deepEqual(await read(), { notice: "basicMetrics", detail: "远程插件列表未找到 Project Rail", mem: { total: 100, used: 0 } });
  assert.deepEqual(calls, [
    ["plugin", "list", "--environment", "a/1", "--json"],
    ["diagnostics", "memory", "--environment", "a/1", "--json"],
  ]);
  for (host of [null, { totalMemory: 100, usedMemory: -1 }, { totalMemory: 100, usedMemory: 101 }])
    assert.deepEqual(await read(), { notice: "noMetrics", detail: "远程插件列表未找到 Project Rail" });
});

test("未安装插件只用远端原生内存，离线或无效主机不回退到本机", async t => {
  const { handlers, a } = fixture(t);
  const remote = () => handlers.overview({ host: "runtime:a%2F1" });
  const basic = await remote();
  assert.equal(basic.notice, "basicMetrics");
  assert.deepEqual(basic.mem, { total: 80, used: 20 });
  assert.equal(basic.cpu, undefined);
  assert.equal(basic.usage, undefined);
  a.offline = true;
  assert.equal((await remote()).notice, "hostUnavailable");
  assert.equal((await handlers.overview({ host: "runtime:unknown" })).notice, "hostUnavailable");
});

test("统计命令只提供本机统计字段，不转发配对主机、对话标题或原始日志", async t => {
  const { handlers } = fixture(t);
  const data = await handlers.readRailMetrics({ section: "chats" });
  assert.equal(data.chats.length, 1);
  assert.equal(data.chats[0].session, "same");
  assert.ok(!("name" in data.chats[0]));
  assert.ok(!("path" in data.chats[0]));
  assert.ok(!("probeSince" in (data.chats[0].response ?? {})));
  assert.ok(!JSON.stringify(data).includes("demo"));
});

test("远程 Bot 打开请求不聚焦主机、不误报本机切换，也不触发快捷键回退", async t => {
  const { a, start, handlers, writes, client } = fixture(t);
  a.bot = true;
  const { bots } = await start();
  const [row] = bots.items;
  const result = await handlers.action({ op: "select", project: bots.key, workspace: row.workspace, tab: row.key });
  assert.equal(result.ok, false);
  assert.match(result.error, /手动选择/);
  assert.equal(await handlers.nextUnread(), result.error);
  assert.equal(client.current, "w");
  assert.deepEqual(writes, Array(2).fill(["a/1", "bots.chats.open", {
    bot: "owner", chatId: "same", focus: false,
  }]));
});

test("Windows 仅报告本机且遗漏列表为空时，仍从配对 Mac 获取项目与聊天", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const handlers = {}, calls = [];
  const hosts = [
    { kind: "local", id: "local", name: "this machine", platform: "win32" },
    { kind: "environment", id: "mac-id", name: "mac orca", platform: "darwin" },
    { kind: "ssh", id: "ssh-id", name: "SSH" },
  ];
  const scope = { hostIds: ["local"], omittedHostIds: [] };
  const local = async method => {
    if (method === "repo.list") return { repos: [{ id: "home", displayName: "Home" }] };
    if (method === "worktree.ps") return {
      worktrees: [{ worktreeId: "w", repoId: "home", hostId: "local", agents: [] }], hostScope: scope,
    };
    if (method === "chat.inventory") return { snapshots: [{ worktree: "w", tabs: [] }] };
    throw Error(method);
  };
  const dispose = register({ panels: { handle: (key, fn) => handlers[key] = fn, post() {} } },
    local, null, null, {
      getHosts: async () => hosts,
      connect: id => runtime(id, async (_, args) => {
        calls.push(args);
        const command = args.slice(0, 2).join(" ");
        const result = {
          "repo list": { repos: [{ id: "home", displayName: "Home", addedAt: 1 }] },
          "worktree ps": { worktrees: [{ worktreeId: "w", repoId: "home", hostId: "local",
            isActive: true, isArchived: false, agents: [] }], hostScope: scope },
          "agent list": { agents: [{ kind: "chat", worktreeId: "w", orcaSessionId: "chat",
            paneKey: "structured-agent-session-chat:0", title: "Mac chat", state: "working" }], truncated: false },
          "plugin list": { plugins: [] },
        }[command];
        return { stdout: JSON.stringify({ result }) };
      }),
    });
  t.after(dispose);
  const initial = await handlers.snapshot();
  await settle();
  await handlers.snapshot();
  await settle();
  const data = await handlers.snapshot();
  assert.deepEqual(data.projects.map(p => [p.name, p.host]), [["Home", undefined], ["Home", "mac orca"]]);
  assert.equal(data.projects[1].items[0].items[0].name, "Mac chat");
  assert.notEqual(data.projects[0].items[0].key, data.projects[1].items[0].key);
  assert.equal(initial.layoutComplete, false);
  assert.equal(data.layoutComplete, true);
  assert.ok(calls.every(a => a[3] === "mac-id"));
  const reads = () => calls.filter(a => a[0] === "repo").length;
  assert.equal(reads(), 1);
  scope.hostIds.push("runtime:mac-id");
  assert.equal((await handlers.snapshot({ poll: true })).projects.length, 1);
  assert.equal(reads(), 1);

  scope.hostIds.pop();
  assert.equal((await handlers.snapshot({ poll: true })).layoutComplete, false);
  await settle();
  assert.equal((await handlers.snapshot()).projects.length, 2);
  const [mac] = hosts.splice(1, 1);
  t.mock.timers.tick(61000);
  await handlers.snapshot();
  await settle();
  assert.equal((await handlers.snapshot()).projects.length, 1);
  hosts.push(mac);
  t.mock.timers.tick(61000);
  await handlers.snapshot();
  await settle();
  await handlers.snapshot();
  await settle();
  assert.equal((await handlers.snapshot()).projects.length, 2);
});

test("Windows 只列本机工作区时，按配对主机和原始会话 ID 切换，核对客户端窗口", async t => {
  const { start, a, client, handlers, writes } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = client.workspaces.slice(0, 1);
  client.view = { hostId: "local", workspaceKey: "w" };
  a.onOpen = () => { client.view = { hostId: "runtime:a%2F1", workspaceKey: "w" }; };
  const result = await handlers.action({ ...dest, op: "select" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.tab, dest.tab);
  assert.deepEqual(writes.map(w => w[1]), ["worktree.activate", "session.tabs.activate"]);
  assert.deepEqual(writes[0][2], { worktree: "id:w", navigation: "all" });
  const activation = writes.find(w => w[1] === "session.tabs.activate");
  assert.deepEqual(activation, ["a/1", "session.tabs.activate", {
    worktree: "id:w", tabId: "tab", navigation: "all",
  }]);
  assert.ok(writes.every(w => w[0] === "a/1"));
});

test("远程工作区已换项目时拒绝操作，即使工作区和标签 ID 没变", async t => {
  const { start, a, client, handlers, writes } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = [];
  a.repoId = "moved";
  assert.match((await handlers.action({ ...dest, op: "select" })).error, /远程工作区已变更/);
  assert.deepEqual(writes, []);
});

test("客户端窗口仍显示另一台主机的同 ID 工作区时，远程激活不算成功", async t => {
  const { start, client, handlers, writes } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  const result = await handlers.action({ ...dest, op: "select" });
  assert.equal(result.ok, false);
  assert.match(result.error, /当前客户端未切换到远程工作区/);
  assert.deepEqual(writes.map(w => w[1]), ["worktree.activate"]);
});

test("客户端工作区核对只查询本机窗口，多窗口时仅接受当前窗口", async () => {
  const target = { hostId: "runtime:mac", workspaceKey: "w" };
  const other = { hostId: "local", workspaceKey: "w" };
  const windows = [
    { live: true, focused: false, view: { activeWorkspace: other } },
    { live: true, focused: true, view: { activeWorkspace: target } },
  ];
  const local = runtime(null, async (_, args) => {
    assert.deepEqual(args, ["window", "list", "--environment", "local", "--json"]);
    return { stdout: JSON.stringify({ result: { windows } }) };
  });
  assert.deepEqual(await local("client.workspace"), target);
  windows[1].focused = false;
  assert.equal(await local("client.workspace"), null);
  windows[0].live = false;
  assert.deepEqual(await local("client.workspace"), target);
  await assert.rejects(runtime("mac")("client.workspace"), /只能从当前客户端/);
});

test("没有本机工作区映射时，拒绝已被其他会话复用的远程标签", async t => {
  const { start, a, client, handlers, writes } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = [];
  a.session = "other";
  assert.match((await handlers.action({ ...dest, op: "select" })).error, /标签页已不存在或已变更/);
  assert.deepEqual(writes, []);
});

test("工作区没有本机映射时允许无窗口服务器，已打开后不再广播工作区切换", async t => {
  const { start, client, handlers, writes, a } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = [];
  a.active = false;
  a.onOpen = () => { client.view = { hostId: "runtime:a%2F1", workspaceKey: "w" }; };
  assert.equal((await handlers.action({ ...dest, op: "open" })).ok, true);
  assert.equal((await handlers.action({ ...dest, op: "select" })).ok, true);
  assert.deepEqual(writes.map(w => w[1]), ["worktree.activate", "session.tabs.activate"]);
});

test("配对服务器返回不一致的工作区 ID 时禁止继续激活聊天", async t => {
  const { start, client, handlers, writes, a } = fixture(t);
  const dest = target((await start()).projects[1]);
  client.workspaces = [];
  a.replyId = "other";
  const result = await handlers.action({ ...dest, op: "select" });
  assert.equal(result.ok, false);
  assert.deepEqual(writes.map(w => w[1]), ["worktree.activate"]);
});

test("从最近关闭恢复未映射的远程聊天时，先进入工作区再激活标签", async t => {
  const { start, read, client, handlers, writes, b } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  b.onOpen = () => { client.view = { hostId: "runtime:b", workspaceKey: "w" }; };
  assert.equal((await handlers.action({ ...dest, op: "close" })).ok, true);
  const { session } = (await read()).projects[2].recent[0];
  const result = await handlers.action({ ...dest, op: "restore", session });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(writes.map(w => w[1]), [
    "session.tabs.close", "agentSession.reveal", "worktree.activate", "session.tabs.activate",
  ]);
});

test("标签激活时客户端已离开目标工作区，不报告成功", async t => {
  const { start, client, handlers, b } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  b.onActivate = () => { client.view = { hostId: "local", workspaceKey: "w" }; };
  const result = await handlers.action({ ...dest, op: "select" });
  assert.equal(result.ok, false);
  assert.match(result.error, /当前客户端未切换到远程工作区/);
});

test("真实加载失败和调用中缺少依赖分别显示阶段，统计沿用同一诊断且不暴露原始路径", async t => {
  const { paths } = await import("./platform.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "private-user-"));
  const original = paths.client;
  t.after(async () => { paths.client = original; await rm(dir, { recursive: true }); });
  paths.client = join(dir, "client.cjs");
  const { start, client, handlers, b } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  const call = runtime("private-host");
  b.onOpen = () => call("worktree.activate", {});
  const select = () => handlers.action({ ...dest, op: "select" });
  const first = await select();
  assert.match(first.error, /加载 RuntimeClient.*MODULE_NOT_FOUND.*client.cjs.*Node/);
  assert.doesNotMatch(first.error, /private-|Require stack/);
  await writeFile(paths.client, `exports.RuntimeClient = class {
    async call() { require('./missing-transport.js'); }
  };`);
  const second = await select();
  assert.match(second.error, /远程调用.*worktree.activate.*MODULE_NOT_FOUND.*missing-transport.js/);
  assert.doesNotMatch(second.error, /private-|Require stack/);
  b.stats = () => call("plugins.invokeCommand", {});
  const overview = await handlers.overview({ host: "runtime:b" });
  assert.equal(overview.notice, "basicMetrics");
  assert.equal(overview.mem.used, 20);
  assert.match(overview.detail, /plugins.invokeCommand.*missing-transport.js/);
  assert.doesNotMatch(overview.detail, /private-|Require stack/);
});

test("统计提示区分插件列表不可读、未运行、命令失败和协议不兼容", async () => {
  const plugin = { publisher: "local", pluginKey: "local.project-rail", status: "running",
    commands: [{ id: "readRailMetrics" }] };
  let list, result;
  const metrics = remoteMetrics(() => async method => {
    if (method === "plugins.list" && list) return list;
    if (method === "plugins.invokeCommand" && result) return result;
    if (method === "diagnostics.memory") return { host: { totalMemory: 10, usedMemory: 7 } };
    throw Error("secret private-host");
  });
  const detail = async () => (await metrics.overview("runtime:a")).detail;
  assert.match(await detail(), /插件列表/);
  list = [{ ...plugin, status: "disabled" }];
  assert.match(await detail(), /未运行/);
  list = [plugin];
  assert.equal(await detail(), "远程统计命令调用失败");
  result = { version: 2 };
  assert.match(await detail(), /版本/);
  result = { version: 1, overview: { usage: { today: 123 } } };
  assert.equal(await detail(), undefined);
});

test("诊断串联配对工作区、当前窗口、聊天和统计，不记录原始参数或异常", async t => {
  const { start, handlers, client, b } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  b.onOpen = () => { client.view = { hostId: "runtime:b", workspaceKey: "w" }; };
  assert.equal((await handlers.action({ ...dest, op: "select" })).ok, true);
  b.stats = () => { throw Object.assign(Error("private-user secret-url"), { code: "sensitive-value" }); };
  await handlers.overview({ host: "runtime:b" });
  const log = await handlers.diagnostics();
  assert.equal(log.split("\n", 1)[0].split(" · ")[1], "Project Rail " + manifest.version);
  assert.match(log, /select.*remote[\s\S]*unmapped[\s\S]*worktree.activate.*ok[\s\S]*window.*match[\s\S]*session.tabs.activate.*ok[\s\S]*select.*ok.*ms/);
  assert.match(log, /plugins.invokeCommand.*failed/);
  assert.doesNotMatch(log, /private-user|secret-url|sensitive-value|runtime:b|rail-paired|same|shared|demo/);
  for (let i = 0; i < 130; i++) await handlers.overview({ host: "runtime:b" });
  const later = await handlers.diagnostics();
  assert.equal(later.split("\n\n")[1].split("\n").length, 120);
  assert.doesNotMatch(later, /worktree.activate/);
});

test("远程点击并行读取工作区和会话，精确回执后无需第三次拉取清单", async t => {
  const { start, handlers, client, b, writes } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  const barrier = Promise.withResolvers(), reads = [];
  b.wait = barrier.promise;
  b.onRead = method => reads.push(method);
  const action = handlers.action({ ...dest, op: "select" });
  await settle();
  const pending = [...reads];
  barrier.resolve();
  b.wait = undefined;
  const result = await action;
  assert.deepEqual(pending.sort(), ["chat.inventory", "worktree.ps"]);
  assert.equal(result.ok, true);
  assert.deepEqual(writes.map(w => w[1]), ["session.tabs.activate"]);
  assert.equal((await handlers.diagnostics()).match(/chat.inventory ok/g).length, 1);
});

test("远程激活拒绝、错误标签和缺少回执都不能沿用旧高亮", async t => {
  const { start, handlers, client, b } = fixture(t);
  const dest = target((await start()).projects[2]);
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  const select = () => handlers.action({ ...dest, op: "select" });
  b.onActivate = () => { throw Object.assign(Error("tab_not_found: PRIVATE_TITLE"), {
    code: "runtime_error", data: { reason: "clientCapabilityMissing", id: "PRIVATE_ID" },
  }); };
  assert.equal((await select()).ok, false);
  b.onActivate = null;
  for (const reply of [{ activeTabId: "PRIVATE_TAB" }, {}, { activeTabId: "tab", worktree: "elsewhere" },
    { activeTabId: "tab", tabs: [{ id: "tab", sessionId: "unrelated" }] }]) {
    b.reply = reply;
    assert.equal((await select()).ok, false);
  }
  const log = await handlers.diagnostics();
  assert.match(log, /runtime_error.*tab_not_found.*clientCapabilityMissing/);
  assert.match(log, /reply tab=mismatch/);
  assert.match(log, /reply tab=missing/);
  assert.match(log, /failure window=match/);
  assert.doesNotMatch(log, /PRIVATE|elsewhere|unrelated/);
});

test("配对关闭原生聊天时声明结构化会话能力，其他查询沿用 CLI 默认能力", async () => {
  const { enablePairedChat } = await import("./paired-chat.mjs");
  const transport = {
    CLI_CLIENT_CAPABILITIES: ["cli"],
    sendWebSocketRequest() { return this.CLI_CLIENT_CAPABILITIES; },
  };
  const gate = {
    send({ method, transport }) { return transport.sendWebSocketRequest({}, method); },
  };
  const client = { getRemoteCompat: async () => gate };
  enablePairedChat(client, () => ({
    STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY: "agent-session.structured.v1",
    sendRemoteRuntimeRequestOnSocket: (...args) => args[7],
    readRuntimeRpcStagedReply: reply => reply,
  }));
  const remote = await client.getRemoteCompat();
  assert.deepEqual(await remote.send({ method: "session.tabs.close", transport }),
    ["cli", "agent-session.structured.v1"]);
  assert.deepEqual(await remote.send({ method: "worktree.ps", transport }), ["cli"]);
});

test("聊天传输保留预检、超时、取消与分段回复，不影响 CLI 的默认能力", async () => {
  const { chatTransport } = await import("./paired-chat.mjs");
  const sent = [], parts = [];
  const base = {
    CLI_CLIENT_CAPABILITIES: Object.freeze(["cli"]),
    sendWebSocketRequest(...args) { parts.push(args); return { ok: true }; },
  };
  const modules = {
    STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY: "agent-session.structured.v1",
    CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY: "claude",
    STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY: "registered",
    PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY: "pi",
    RUNTIME_RPC_READ_STAGED_REPLY_METHOD: "readPart",
    sendRemoteRuntimeRequestOnSocket(...args) {
      sent.push(args);
      args[5]?.();
      return { staged: sent.length === 1 };
    },
    readRuntimeRpcStagedReply(reply, read) { return reply.staged ? read({ part: 1 }) : reply; },
  };
  const tr = chatTransport(base, () => modules);
  const signal = new AbortController().signal;
  const args = [{}, "session.tabs.activate", { tabId: "agent-session:test" }, 3500];
  const envelope = {}, selection = {};
  let checks = 0;
  const verify = () => { checks++; };
  assert.deepEqual(await tr.sendWebSocketRequestWithStatusPreflight(
    ...args, verify, envelope, selection, signal, 1700), { ok: true });
  await tr.sendWebSocketRequest(...args, envelope, signal, 1600);
  assert.equal(checks, 1);
  assert.equal(sent.length, 2);
  for (const [i, call] of sent.entries()) {
    assert.deepEqual(call.slice(0, 5), [...args, envelope]);
    assert.equal(call[6], signal);
    assert.deepEqual(call[7], ["cli", "agent-session.structured.v1", "claude", "registered", "pi"]);
    assert.equal(call[8], i ? undefined : selection);
    assert.equal(call[12], i ? 1600 : 1700);
  }
  assert.equal(parts.length, 1);
  assert.equal(parts[0][1], "readPart");
  assert.deepEqual(base.CLI_CLIENT_CAPABILITIES, ["cli"]);
});

test("配对聊天复用近期原生会话，连续点击无需等待窗口查询和远程清单", async t => {
  const { start, handlers, client, b, writes } = fixture(t);
  b.tab = "agent-session:same";
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  const dest = target((await start()).projects[2]);
  const select = () => handlers.action({ ...dest, op: "select" });
  assert.equal((await select()).ok, true);
  const gate = Promise.withResolvers();
  client.windowGate = gate.promise;
  const next = select();
  await settle();
  const sent = writes.length;
  gate.resolve();
  assert.equal((await next).ok, true);
  assert.equal(sent, 2);
  assert.deepEqual(writes.map(w => w[1]), ["session.tabs.activate", "session.tabs.activate"]);
  assert.doesNotMatch(await handlers.diagnostics(), /worktree.ps|chat.inventory/);
});

test("从原生侧栏离开后，过期焦点不会让远程回执冒充客户端切换成功", async t => {
  const { start, handlers, client, b, writes } = fixture(t);
  b.tab = "agent-session:same";
  client.workspaces = [];
  const view = { hostId: "runtime:b", workspaceKey: "w" };
  client.view = view;
  const dest = target((await start()).projects[2]);
  const select = () => handlers.action({ ...dest, op: "select" });
  assert.equal((await select()).ok, true);
  client.view = { hostId: "local", workspaceKey: "w" };
  b.onOpen = () => { client.view = view; };
  assert.equal((await select()).ok, true);
  assert.deepEqual(writes.slice(-2).map(w => w[1]), ["worktree.activate", "session.tabs.activate"]);
  assert.doesNotMatch(await handlers.diagnostics(), /worktree.ps|chat.inventory/);
});

test("过期快照回到实时校验，阻止已换会话的标签", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const { start, handlers, client, b, writes } = fixture(t);
  b.tab = "agent-session:same";
  client.workspaces = [];
  const dest = target((await start()).projects[2]);
  t.mock.timers.tick(11000);
  b.session = "changed";
  for (const op of ["select", "close"]) {
    const result = await handlers.action({ ...dest, op });
    assert.equal(result.ok, false);
  }
  assert.deepEqual(writes, []);
  assert.match(await handlers.diagnostics(), /chat.inventory/);
});

test("快速切换跨主机同名会话时先进入目标窗口，缺少会话回执时拒绝成功", async t => {
  const { start, handlers, client, a, b, writes } = fixture(t);
  a.tab = b.tab = "agent-session:same";
  client.workspaces = [];
  client.view = { hostId: "runtime:b", workspaceKey: "w" };
  const { projects } = await start();
  const select = i => handlers.action({ ...target(projects[i]), op: "select" });
  assert.equal((await select(2)).ok, true);
  a.onOpen = () => { client.view = { hostId: "runtime:a%2F1", workspaceKey: "w" }; };
  assert.equal((await select(1)).ok, true);
  assert.deepEqual(writes.map(([host, method]) => [host, method]), [
    ["b", "session.tabs.activate"], ["a/1", "worktree.activate"], ["a/1", "session.tabs.activate"],
  ]);
  a.reply = { activeTabId: a.tab, worktree: "w" };
  assert.equal((await select(1)).ok, false);
  const log = await handlers.diagnostics();
  assert.match(log, /cache=hit focus=other/);
  assert.match(log, /reply tab=match workspace=match session=missing/);
  assert.doesNotMatch(log, /worktree.ps|chat.inventory/);
});

test("窗口直接查询优先，错误或无效响应回退 CLI，取消时不启动 CLI", async t => {
  const { paths } = await import("./platform.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "rail-window-"));
  const original = paths.client;
  t.after(async () => { paths.client = original; await rm(dir, { recursive: true }); });
  paths.client = join(dir, "client.cjs");
  await writeFile(paths.client, `exports.RuntimeClient = class {
    reads = 0;
    async call(method) {
      if (method !== "window.list" || ++this.reads === 2) throw Error("private-host");
      if (this.reads === 3) return { result: { windows: [null] } };
      return { result: { windows: [{ live: true, view: { activeWorkspace: { hostId: "local", workspaceKey: "direct" } } }] } };
    }
  }`);
  let launches = 0;
  const call = runtime(null, async () => {
    launches++;
    return { stdout: JSON.stringify({ result: { windows: [] } }) };
  });
  assert.equal((await call("client.workspace"))?.workspaceKey, "direct");
  assert.equal(launches, 0);
  assert.equal(await call("client.workspace"), null);
  assert.equal(await call("client.workspace"), null);
  assert.equal(launches, 2);
  await assert.rejects(call("client.workspace", null, { signal: AbortSignal.abort() }), /abort/i);
  assert.equal(launches, 2);
});

test("原生工作区变化后丢弃旧的配对焦点，下次点击先核对当前窗口", async t => {
  const { start, handlers, b, client, writes } = fixture(t);
  b.tab = "agent-session:same";
  client.workspaces = [];
  const view = { hostId: "runtime:b", workspaceKey: "w" };
  client.view = view;
  const dest = target((await start()).projects[2]);
  const select = () => handlers.action({ ...dest, op: "select" });
  assert.equal((await select()).ok, true);
  const same = await handlers.snapshot({ workspaceChanged: true });
  assert.equal(same.projects[2].items[0].active, true);
  client.view = { hostId: "local", workspaceKey: "w" };
  const away = await handlers.snapshot({ workspaceChanged: true });
  assert.equal(away.projects[2].items[0].active, false);
  b.onOpen = () => { client.view = view; };
  assert.equal((await select()).ok, true);
  assert.deepEqual(writes.map(w => w[1]), ["session.tabs.activate", "worktree.activate", "session.tabs.activate"]);
});

test("同主机概览和聊天统计并发时只查询一次插件列表，过期和失败后重新发现", async () => {
  let now = 0, fail = false;
  const lists = [], commands = [];
  const metrics = remoteMetrics(id => async (method, params) => {
    if (method === "plugins.list") {
      lists.push(id);
      if (fail) throw Error("offline");
      return [{ pluginKey: "local.project-rail", publisher: "local", status: "running",
        commands: [{ id: "readRailMetrics" }] }];
    }
    if (method === "diagnostics.memory") return {};
    commands.push([id, params.args.section]);
    return { version: 1, overview: { usage: { today: 3 } }, chats: [], workspaces: [],
      bots: { tokens: null, parts: [] } };
  }, () => {}, () => now);
  async function sample() {
    const projects = ["runtime:a", "runtime:b"].map(host => ({ host, items: [] }));
    metrics.apply(projects, { items: [] }, new Map(projects.map(p => [p.host, p.host])));
    const overview = await metrics.overview("runtime:a");
    await settle();
    return overview;
  }
  assert.equal((await sample()).usage.today, 3);
  assert.deepEqual(lists, ["a", "b"]);
  assert.deepEqual(commands.sort(), [["a", "chats"], ["a", "overview"], ["b", "chats"]]);
  now += 60000;
  fail = true;
  assert.equal((await sample()).notice, "noMetrics");
  assert.deepEqual(lists, ["a", "b", "a", "b"]);
  fail = false;
  assert.equal((await metrics.overview("runtime:a")).usage.today, 3);
  assert.equal(lists.length, 5);
});

test("不同配对主机的无归属对话合并显示，同名会话仍按原主机和工作区切换", async t => {
  const { start, handlers, writes, a, b } = fixture(t);
  for (const host of [a, b]) {
    host.workspace = "folder:one";
    host.repoId = "folder-workspace:thread-home-test";
  }
  const { unassigned: section } = await start();
  assert.deepEqual(section.items.map(w => w.host).sort(), ["a/1", "b"]);
  const w = section.items.find(w => w.host === "b");
  const result = await handlers.action({
    project: section.key, workspace: w.key, tab: w.items[0].key, op: "select",
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(writes.map(([host, method]) => [host, method]), [
    ["b", "session.tabs.activate"], ["local", "workspace.open"],
  ]);
});

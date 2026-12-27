import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { register } from "./worker.mjs";

function fixture(t) {
  const handlers = {}, writes = [];
  const handle = (key, fn) => handlers[key] = fn;
  const machines = new Map();
  function machine(id, state) {
    const m = { id, state, active: true, open: true, session: "same", offline: false };
    machines.set(id, m);
    m.call = async (method, params) => {
      if (m.offline) throw Error("offline");
      if (m.wait) await m.wait;
      if (method === "plugins.list") return m.stats ? [{
        pluginKey: "local.project-rail", publisher: "local", status: "running", commands: [{ id: "readRailMetrics" }],
      }] : [];
      if (method === "plugins.invokeCommand") return m.stats(params.args.section);
      if (method === "diagnostics.memory") return { host: { totalMemory: 80, usedMemory: 20 } };
      if (method === "repo.list") return { repos: [{ id: "p", displayName: "demo" }] };
      if (method === "worktree.ps") return {
        worktrees: [{ worktreeId: "w", repoId: "p", isActive: m.active, agents: [] }],
        hostScope: { omittedHostIds: id === "local" ? ["runtime:a%2F1", "runtime:b"] : [] },
      };
      if (method === "session.tabs.listAll") return { snapshots: m.missing ? [] : [{
        worktree: "w", activeTabId: m.open ? "tab" : null,
        tabs: m.open ? [{ type: "agent-session", id: "tab", sessionId: m.session,
          title: id, chatStatus: { state: m.state } }] : [],
      }] };
      if (method === "ui.get" && m.noUI) throw Error("unsupported");
      if (method === "ui.get") return { ui: {} };
      writes.push([id, method, params]);
      if (method === "agentSession.reveal") {
        assert.equal(params.sessionId, "same");
        m.open = true;
        return { ok: true, workspaceId: "w", sessionId: "same" };
      }
      assert.equal(params.worktree, "id:w");
      if (method === "worktree.activate") {
        m.active = true;
        return { activated: true, worktreeId: "w", hostWindow: m.window ?? "requested" };
      }
      assert.equal(params.tabId, "tab");
      if (method === "session.tabs.close") m.open = false;
      else assert.equal(method, "session.tabs.activate");
      return {};
    };
    return m;
  }
  const local = machine("local", "idle"), a = machine("a/1", "waiting"), b = machine("b", "working");
  const dispose = register({
    panels: { handle, post() {} }, commands: { register: handle },
    storage: { async get() {}, async set() {} },
  }, local.call, null, null, {
    getHosts: async () => [a, b].map(({ id }) => ({ kind: "environment", id, name: id })),
    connect: id => machines.get(id).call,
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
  return { handlers, writes, read, start, refresh, a, b };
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
  assert.deepEqual(writes.map(w => w[0]), ["a/1", "a/1"]);
  assert.deepEqual((await read()).projects.map(p => p.items[0].items[0].active), [false, true, false]);
  assert.equal(await handlers.previousChat(), "Chat switched");
  assert.equal(writes.at(-1)[0], "local");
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
  assert.deepEqual(writes.map(w => w[1]), ["session.tabs.close", "agentSession.reveal", "worktree.activate", "session.tabs.activate"]);
  assert.ok(writes.every(w => w[0] === "b"));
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
  assert.deepEqual(writes.map(w => w[0]), ["a/1", "a/1"]);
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
  a.noUI = true;
  a.state = "done";
  const data = await start();
  assert.match(data.warning, /远程已读状态暂不可用/);
  assert.equal(data.projects[1].items[0].items[0].unread, false);
});

test("无窗口的服务器不会误报工作区切换成功，仍可确认原生标签", async t => {
  const { start, a, handlers } = fixture(t);
  a.window = "none";
  const dest = target((await start()).projects[1]);
  assert.equal((await handlers.action({ ...dest, op: "open" })).ok, false);
  assert.equal((await handlers.action({ ...dest, op: "select" })).ok, true);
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

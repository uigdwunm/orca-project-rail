import assert from "node:assert/strict";
import { test } from "node:test";
import { botOwners } from "./bot-chats.mjs";
import { register, runtime } from "./worker.mjs";

const settle = () => new Promise(resolve => setImmediate(resolve));
function fixture(count = 1, delay = async () => {}) {
  const bots = Array.from({ length: count }, (_, i) => ({ id: "b" + i, name: "b" + i }));
  const worktrees = [{ worktreeId: "p", repoId: "p", agents: [], isActive: true },
    ...bots.map((b, i) => ({ worktreeId: "folder:w" + i, botHome: true, bot: b.name, agents: [] }))];
  const frames = worktrees.map(w => ({ worktree: w.worktreeId, tabs: [] }));
  frames[0].tabs = ["a", "b"].map(id => ({ id, sessionId: id, type: "agent-session",
    chatStatus: { state: id === "b" ? "waiting" : "idle" } }));
  frames[0].activeTabId = "a";
  const handlers = {}, calls = [], posts = [], chats = bots.map(() => []);
  const handle = (name, fn) => handlers[name] = fn;
  const dispose = register({
    panels: { handle, post: name => posts.push(name) },
    commands: { register: handle },
    storage: {
      async get(key) { if (key.startsWith("botChats-")) await delay("get", key); },
      async set(key) { if (key.startsWith("botChats-")) await delay("set", key); },
    },
  }, async (method, p) => {
    if (method.startsWith("bots.")) {
      calls.push([method, p.botId]);
      await delay(method, p.botId);
    }
    switch (method) {
      case "repo.list": return { repos: [{ id: "p", displayName: "P" }] };
      case "worktree.ps": return { worktrees };
      case "chat.inventory": return { snapshots: frames };
      case "session.tabs.activate": frames[0].activeTabId = p.tabId; return {};
      case "bots.list": return { bots };
      case "bots.chats": return { chats: chats[Number(p.botId.slice(1))] };
      default: throw Error(method);
    }
  }, async () => []);
  return { ...handlers, dispose, calls, posts, worktrees, frames, chats, bots };
}

test("首次快捷键只看已有信息，不启动 Bot 发现", async () => {
  const f = fixture();
  try {
    assert.equal(await f.nextUnread(), "Chat switched");
    assert.deepEqual(f.calls, []);
  } finally { await f.dispose(); }
});

for (const slow of ["bots.list", "get", "bots.chats", "set"]) {
  test(slow + " 挂起不阻塞面板、普通项目快捷键和点击", { timeout: 3000 }, async () => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    const f = fixture(1, key => {
      if (key === slow) {
        started.resolve();
        return gate.promise;
      }
    });
    const snapshot = f.snapshot({ resume: true });
    try {
      await started.promise;
      assert.equal(await f.nextUnread(), "Chat switched");
      assert.equal((await snapshot).projects[0].items[0].items.length, 2);
      assert.equal((await f.action({ project: "p", workspace: "p", op: "select", tab: "a" })).ok, true);
      assert.equal(f.frames[0].activeTabId, "a");
    } finally {
      gate.resolve();
      await snapshot;
      await settle();
      await f.dispose();
    }
  });
}

test("多个 Bot 有限并发，慢请求去重且不妨碍其他 Bot 更新", async () => {
  const gate = Promise.withResolvers();
  let busy = 0, peak = 0;
  const f = fixture(5, async (key, bot) => {
    if (key !== "bots.chats") return;
    peak = Math.max(peak, ++busy);
    if (bot === "b0") await gate.promise;
    else await settle();
    busy--;
  });
  try {
    await f.snapshot({ resume: true });
    for (let i = 0; i < 4; i++) await settle();
    assert.ok(peak > 1 && peak <= 3);
    f.chats[4].push({ id: "new", title: "New", lastActivityAt: 1 });
    await f.snapshot({ poll: true });
    for (let i = 0; i < 4; i++) await settle();
    assert.deepEqual((await f.snapshot()).bots.items.map(x => x.name), ["New"]);
    assert.equal(f.calls.filter(([, id]) => id === "b0").length, 1);
    assert.equal(f.calls.filter(([name]) => name === "bots.list").length, 1);
    assert.ok(f.posts.includes("botsChanged"));
  } finally { gate.resolve(); await settle(); await f.dispose(); }
});

test("事件先到两轮后才发布，保留等待状态，实时完成后不恢复旧等待", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const f = fixture();
  try {
    await f.snapshot({ resume: true });
    await settle();
    const event = { id: "new", workspace: "folder:w0", state: "waiting", receivedAt: Date.now() };
    await f.snapshot({ events: [event] });
    await settle();
    t.mock.timers.tick(5000);
    await f.snapshot({ poll: true });
    await settle();
    t.mock.timers.tick(5000);
    f.chats[0].push({ id: "new", title: "New", lastActivityAt: Date.now() });
    await f.snapshot({ poll: true });
    await settle();
    const state = async () => (await f.snapshot()).bots.items[0]?.state;
    assert.equal(await state(), "wait");
    f.worktrees[1].agents.push({ paneKey: "structured-agent-session-new:p", state: "done", stateStartedAt: Date.now() });
    assert.equal(await state(), "new");
    f.worktrees[1].agents.pop();
    assert.equal(await state(), "new");
    await f.snapshot({ events: [event] });
    assert.equal(await state(), "new");
  } finally { await f.dispose(); }
});

test("刷新在途时关闭后台行，迟到结果不复活，未变化不重复通知", async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let block = false;
  const f = fixture(1, key => {
    if (key === "bots.chats" && block) {
      started.resolve();
      return gate.promise;
    }
  });
  try {
    await f.snapshot({ resume: true });
    await settle();
    f.chats[0].push({ id: "new", title: "New", lastActivityAt: 1 });
    await f.snapshot({ poll: true });
    await settle();
    const [row] = (await f.snapshot()).bots.items;
    assert.deepEqual(f.posts, ["botsChanged"]);
    block = true;
    await f.snapshot({ poll: true });
    await started.promise;
    assert.equal((await f.action({
      op: "dismiss", project: "bots", workspace: row.workspace, tab: row.key,
    })).closedSession, "new");
    gate.resolve();
    await settle();
    const { bots } = await f.snapshot();
    assert.deepEqual(bots.items, []);
    assert.deepEqual(bots.recent.map(r => r.session), ["new"]);
    assert.deepEqual(f.posts, ["botsChanged"]);
  } finally { gate.resolve(); await f.dispose(); }
});

test("快照只按事件更新对应 Bot，通知后的重绘不触发查询，失败保留缓存后轮询恢复", async () => {
  let offline = false;
  const f = fixture(2, key => {
    if (offline && key === "bots.chats") throw Error("offline");
  });
  try {
    await f.snapshot({ resume: true });
    await settle();
    f.calls.length = 0;
    f.chats[1].push({ id: "b", title: "待查看", lastActivityAt: 12 });
    await f.snapshot({ events: [{ id: "b", workspace: "folder:w1", state: "waiting" }] });
    await settle();
    assert.equal((await f.snapshot()).bots.items[0].state, "wait");
    assert.deepEqual(f.calls, [["bots.chats", "b1"]]);
    offline = true;
    await f.snapshot({ poll: true });
    await settle();
    const failed = await f.snapshot();
    assert.match(failed.warning, /后台对话刷新失败/);
    assert.equal(failed.bots.items[0].name, "待查看");
    assert.deepEqual(failed.bots.recent, []);
    offline = false;
    await f.snapshot({ poll: true });
    await settle();
    assert.equal((await f.snapshot()).warning, "");
  } finally { await f.dispose(); }
});

test("缺少归属的 Bot 共用一轮查询，下一轮恢复后继续发现后台对话", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const f = fixture(1);
  const poll = async () => {
    await f.snapshot({ poll: true });
    await settle();
  };
  try {
    for (let i = 1; i <= 6; i++)
      f.worktrees.push({ worktreeId: "folder:w" + i, botHome: true, bot: "b" + i, agents: [] });
    const ownerReads = () => f.calls.filter(([method]) => method === "bots.list").length;
    await poll();
    await f.snapshot({ events: [{ workspace: "folder:w1", id: "x", state: "working" }] });
    await settle();
    assert.equal(ownerReads(), 1);
    f.bots.push({ id: "b1", name: "b1" });
    f.chats.push([]);
    t.mock.timers.tick(5000);
    await poll();
    assert.equal(ownerReads(), 2);
    assert.ok(f.calls.some(([method, id]) => method === "bots.chats" && id === "b1"));
    f.chats[1].push({ id: "new", title: "New", lastActivityAt: Date.now() });
    t.mock.timers.tick(5000);
    await poll();
    assert.deepEqual((await f.snapshot()).bots.items.map(t => t.name), ["New"]);
  } finally { await f.dispose(); }
});

test("Bot 保存失败不阻止记录原生关闭和后台移除，重试成功后清除提示", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let attempts = 0;
  const f = fixture(1, method => {
    if (method === "set" && ++attempts <= 2) throw Error("offline");
  });
  t.after(f.dispose);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await settle();
  };
  const frame = f.frames[1];
  frame.tabs.push({ type: "agent-session", id: "tab", sessionId: "native", title: "原生" });
  await f.snapshot({ poll: true });
  await settle();
  f.chats[0].push({ id: "pending", title: "后台", lastActivityAt: Date.now() });
  await f.snapshot({ poll: true });
  await settle();
  await tick(300);
  await tick(1000);
  assert.equal(attempts, 2);
  const row = (await f.snapshot()).bots.items.find(t => t.backgroundSession === "pending");
  frame.tabs = [];
  const result = await f.action({ op: "dismiss", project: "bots", workspace: frame.worktree, tab: row.key });
  assert.equal(result.closedSession, "pending");
  const failed = await f.snapshot();
  assert.deepEqual(failed.bots.recent.map(r => r.session).sort(), ["native", "pending"]);
  assert.match(failed.warning, /尚未保存/);
  assert.doesNotMatch(failed.warning, /刷新失败/);
  await tick(3000);
  const recovered = await f.snapshot();
  assert.equal(attempts, 3);
  assert.equal(recovered.warning, "");
  assert.deepEqual(recovered.bots.recent, failed.bots.recent);
});

test("公开 Bot 列表只匹配查询主机的唯一名称，不混用其他设备上的同名 Bot", async () => {
  for (const environment of [null, "a/1"]) {
    const call = runtime(environment, async (_, args) => {
      assert.deepEqual(args, ["bot", "list", "--environment", environment ?? "local", "--json"]);
      const bots = [
        { id: "other", name: "日报", server: { on: "remote" } },
        { id: "owner", name: "日报" },
        { id: "remote-only", name: "消息", server: { on: "remote" } },
      ];
      return { stdout: JSON.stringify({ result: { bots } }) };
    });
    assert.deepEqual([...botOwners((await call("bots.list")).bots)], [["日报", "owner"]]);
  }
  assert.throws(() => botOwners([{ id: "owner" }]), /列表格式无效/);
});

test("同一主机重名时给出提示，不读取或打开错误的对话", async t => {
  const f = fixture();
  t.after(f.dispose);
  f.bots.push({ id: "b1", name: "b0" });
  f.frames[1].tabs.push({ id: "tab", type: "agent-session", sessionId: "chat" });
  await f.snapshot({ poll: true });
  await settle();
  assert.match((await f.snapshot()).warning, /无法唯一识别 Bot/);
  const result = await f.action({ project: "bots", workspace: "folder:w0", tab: "tab", op: "select" });
  assert.match(result.error, /无法唯一识别 Bot/);
  assert.ok(f.calls.every(([method]) => method === "bots.list"));
});

test("Bot 改名立即重查，删除重建后按新 ID 建立基线", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const f = fixture();
  t.after(f.dispose);
  const poll = async () => {
    await f.snapshot({ poll: true });
    await settle();
  };
  await poll();
  f.worktrees[1].bot = f.bots[0].name = "日报";
  await poll();
  assert.equal(f.calls.filter(([m]) => m === "bots.list").length, 2);
  f.chats[0].push({ id: "old", title: "旧对话", lastActivityAt: 1 });
  await poll();
  assert.equal((await f.snapshot()).bots.items.length, 1);
  f.bots[0].id = "b1";
  f.chats.push([{ id: "initial", title: "新基线", lastActivityAt: 2 }]);
  t.mock.timers.tick(60000);
  await poll();
  assert.deepEqual(f.calls.at(-1), ["bots.chats", "b1"]);
  assert.deepEqual((await f.snapshot()).bots.items, []);
});

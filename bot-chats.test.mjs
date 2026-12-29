import { test } from "node:test";
import assert from "node:assert/strict";
import { register, runtime } from "./worker.mjs";
import { windowNavigation } from "./window-navigation.mjs";

test("公开 CLI 按 Bot ID 查询未关闭对话，只保留发现所需字段", async () => {
  const row = { id: "chat", title: "日报", lastActivityAt: 123, home: false, closed: false };
  const calls = [];
  const call = runtime(null, async (_, args) => {
    calls.push(args);
    const chats = [{ ...row, lastAsked: "private", lastSaid: "private", self: true }];
    return { stdout: JSON.stringify({ result: { chats } }) };
  });
  assert.deepEqual(await call("bots.chats", { botId: "owner", excludeWorkers: true }), { chats: [row] });
  await assert.rejects(call("bots.chats", { botId: "--all" }), /Bot ID 无效/);
  assert.deepEqual(calls, [["bot", "chats", "--bot", "owner", "--environment", "local", "--json"]]);
});

test("Bot CLI 区分有效空列表与损坏的对话快照", async () => {
  const read = chats => runtime(null, async () => ({
    stdout: JSON.stringify({ result: { chats } }),
  }))("bots.chats", { botId: "owner", excludeWorkers: true });
  assert.deepEqual(await read([]), { chats: [] });
  for (const value of [null, {}, [null], [{ id: "chat" }], [{ id: "chat", lastActivityAt: 1, closed: "false" }]])
    await assert.rejects(read(value), /Bot 对话/);
});

test("公开 CLI 仅在本机聚焦 Bot 对话，配对主机不接受聚焦请求", async () => {
  for (const environment of [null, "a/1"]) {
    const signal = new AbortController().signal;
    const call = runtime(environment, async (_, args, options) => {
      assert.deepEqual(args, ["bot", "chats", "open", "chat:abc", "--bot", "owner",
        ...(!environment ? ["--focus"] : []), "--environment", environment ?? "local", "--json"]);
      assert.equal(options.signal, signal);
      const result = { chatId: "abc", sessionId: "native", focused: !environment, title: "private" };
      return { stdout: JSON.stringify({ result }) };
    });
    const opened = await call("bots.chats.open", { bot: "owner", chatId: "chat:abc", focus: true }, { signal });
    assert.deepEqual(opened, { sessionId: "native", focused: !environment });
  }
});

test("CLI 返回错误对话或未确认聚焦状态时停止，不重试打开操作", async () => {
  for (const result of [null, { chatId: "other", sessionId: "x", focused: true }, { chatId: "abc", sessionId: "x" }]) {
    let count = 0;
    const call = runtime(null, async () => {
      count++;
      return { stdout: JSON.stringify({ result }) };
    });
    await assert.rejects(call("bots.chats.open", { bot: "owner", chatId: "abc", focus: true }), /未确认/);
    assert.equal(count, 1);
  }
});

function setup(plugins = [{ pluginKey: "local.project-rail", publisher: "local", isDev: true, status: "running", panels: [{ id: "rail" }] }]) {
  const workspace = "folder:one", saved = {}, calls = [], tabs = [], agents = [], logs = [];
  const chat = id => ({ id, title: "日报 " + id, lastActivityAt: 100, lastSaid: "private" });
  const chats = [chat("old"), { ...chat("home"), home: true }];
  const frame = { worktree: workspace, tabs }, posts = [];
  async function call(method, args) {
    calls.push(method);
    switch (method) {
      case "repo.list": return { repos: [] };
      case "client.windows": return { windows: [{ windowKey: "main", live: true, focused: true }] };
      case "worktree.ps": return { worktrees: [{ worktreeId: workspace, bot: "A", botHome: true, agents, isActive: true }] };
      case "chat.inventory": return { snapshots: [frame] };
      case "bots.list": return { bots: [{ id: "owner", name: "A" }] };
      case "bots.chats":
        assert.deepEqual(args, { botId: "owner", excludeWorkers: true });
        return { chats };
      case "bots.chats.open":
        assert.deepEqual(args, { bot: "owner", chatId: "new", focus: true });
        frame.activeTabId = "native";
        if (!tabs.some(t => t.id === "native")) tabs.push({ id: "native", type: "agent-session", sessionId: args.chatId, title: "已读",
          chatStatus: { state: "done", mainAgent: { stateStartedAt: 1 } } });
        return { focused: true, sessionId: args.chatId };
      case "plugins.list": return plugins;
      case "plugins.open": return {};
      case "chat.acknowledgements": return new Map();
      case "session.tabs.close": tabs.pop(); return {};
      default: throw Error(method);
    }
  }
  function start(openError) {
    const handlers = {};
    let changed = false;
    const dispose = register({
      log: message => logs.push(message),
      storage: { get: k => saved[k], set: (k, v) => saved[k] = structuredClone(v) },
      panels: { handle: (key, fn) => handlers[key] = fn, post(name, data) {
        if (name === "botsChanged") changed = true;
        else posts.push([name, data]);
      } },
      commands: { register: (key, fn) => handlers[key] = fn },
    }, async (method, args) => {
      if (openError && method === "plugins.open") throw openError;
      return call(method, args);
    }, async () => [], null, { windows: windowNavigation(call) });
    // Drive the same poll/event -> notification -> cache-only redraw as the panel.
    const snapshot = async (input = { poll: true }) => {
      changed = false;
      const result = await handlers.snapshot(input);
      await new Promise(resolve => setImmediate(resolve));
      return changed ? handlers.snapshot() : result;
    };
    return { ...handlers, snapshot, dispose };
  }
  const action = (row, op) => ({ project: "bots", workspace, tab: row.key, op });
  const event = state => ({ events: [{ workspace, state, id: "new" }] });
  return { start, calls, logs, frame, posts, chat, chats, event, agents, saved, action };
}

test("Bot 后台事件只补新对话，重启保留，选择后与原生标签合并，关闭不复活", async () => {
  const { start, calls, chat, chats, event, agents, saved, action } = setup();
  const h = start();
  assert.deepEqual((await h.snapshot()).bots.items, []);
  chats.push(chat("new"), { ...chat("closed"), closed: true });
  agents.push({ paneKey: "structured-agent-session-new:p", state: "working" });
  const first = await h.snapshot(event("working"));
  assert.equal(first.warning, "");
  assert.deepEqual(first.bots.items.map(t => t.state), ["run"]);
  agents.pop();
  const row = (await h.snapshot(event("done"))).bots.items[0];
  assert.equal(row.unread, true);
  await h.dispose();
  assert.equal(JSON.stringify(saved).includes("private"), false);
  assert.ok(!calls.includes("bots.chats.open"));
  const again = start();
  assert.equal((await again.snapshot()).bots.items[0].key, row.key);
  assert.equal((await again.action(action(row, "select"))).ok, true);
  const [native, duplicate] = (await again.snapshot()).bots.items;
  assert.equal(duplicate, undefined);
  assert.equal(native.key, "native");
  assert.equal((await again.action(action(native, "close"))).ok, true);
  await again.dispose();
  assert.deepEqual((await start().snapshot()).bots.items, []);
});

test("恢复显示补漏，关闭后台行不打开或中止任务，迟到的事件不能使其重现", async () => {
  const { start, calls, chat, chats, action, event } = setup();
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  const [row] = (await h.snapshot({ resume: true })).bots.items;
  const before = calls.length;
  assert.equal((await h.action(action(row, "dismiss"))).closedSession, "new");
  assert.deepEqual(calls.slice(before), ["chat.inventory"]);
  const result = (await h.snapshot(event("done"))).bots;
  assert.deepEqual(result.items, []);
  assert.equal(result.recent[0].session, "new");
  assert.ok(!calls.includes("bots.chats.open") && !calls.includes("session.tabs.close"));
  await h.dispose();
  assert.deepEqual((await start().snapshot()).bots.items, []);
});

test("事件早于对话记录时下轮重查，失败状态与已完成区分", async () => {
  const { start, chat, chats, event } = setup();
  const h = start();
  await h.snapshot();
  await h.snapshot(event("working"));
  chats.push(chat("new"));
  assert.equal((await h.snapshot()).bots.items[0].state, "run");
  assert.equal((await h.snapshot(event("failed"))).bots.items[0].state, "fail");
});

test("Bot 后台事件和实时状态消失后的缓存都保留结束结果", async () => {
  const { start, chat, chats, event, agents } = setup();
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  const input = event("done");
  input.events[0].outcome = "unconfirmed";
  const row = async input => (await h.snapshot(input)).bots.items[0];
  assert.equal((await row(input)).state, "unknownResult");
  Object.assign(input.events[0], { state: "working", workingMode: "monitoring", outcome: "failure" });
  assert.equal((await row(input)).state, "fail");
  agents.push({ paneKey: "structured-agent-session-new:0", state: "done",
    mainAgent: { outcome: "cancellation" }, interrupted: true, activity: { unread: true } });
  assert.equal((await row()).state, "cancelled");
  agents.pop();
  const cached = await row();
  assert.equal(cached.state, "cancelled");
  assert.equal(cached.unread, false);
  assert.equal(await h.nextUnread(), "No eligible chat");
  await h.dispose();
});

test("校准时接口短暂失败不误关后台对话，其他工作区的事件不重复查询", async () => {
  const { backgroundChats } = await import("./bot-chats.mjs");
  const workspace = "folder:w", w = { worktreeId: workspace, bot: "B", agents: [] };
  let time = 0, reads = 0;
  const warnings = [];
  const reader = backgroundChats(async method => {
    if (method === "bots.list") return { bots: [{ id: "b", name: "B" }] };
    reads++;
    if (reads === 3) throw Error("offline");
    return { chats: reads === 1 ? [] : [{ id: "id", title: "x", lastActivityAt: 10 }] };
  }, { get() {}, set() {} }, () => time);
  const list = async events => {
    reader.list(w, [], events, false, () => {}, { poll: !events.length });
    await new Promise(resolve => setImmediate(resolve));
    return reader.list(w, [], [], false, e => warnings.push(e.message));
  };
  await list([]);
  await list([{ workspace: "folder:other", id: "id" }]);
  assert.equal(reads, 1);
  time += 60000;
  assert.equal((await list([])).length, 1);
  time += 60000;
  assert.equal((await list([])).length, 1);
  assert.deepEqual(warnings, ["offline"]);
  assert.equal((await list([])).length, 1);
  assert.equal(reads, 4);
  await reader.dispose();
});

test("无法确认插件时保留已激活的 Bot 对话，不打开其他面板", async () => {
  const { start, calls, logs, chat, chats, event, action } = setup([]);
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  const [row] = (await h.snapshot(event("done"))).bots.items;
  const result = await h.action(action(row, "select"));
  assert.equal(result.ok, true);
  assert.match(logs[0], /未能恢复项目导航.*实例/);
  assert.equal(calls.includes("plugins.open"), false);
  assert.equal((await h.snapshot()).bots.items[0].key, "native");
});

test("快捷键已切换 Bot 时，侧栏恢复失败也不触发原生回退", async () => {
  const { start, chat, chats, event, calls } = setup([]);
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  await h.snapshot(event("done"));
  calls.length = 0;
  assert.equal(await h.nextUnread(), "Chat switched");
  assert.ok(calls.includes("plugins.list"));
  assert.ok(calls.includes("bots.chats.open"));
  assert.ok(!calls.includes("bots.list") && !calls.includes("bots.chats"));
  assert.equal((await h.snapshot()).bots.items[0].key, "native");
});

test("最近关闭的 Bot 已恢复时，打开侧栏失败只记录阶段和错误码", async () => {
  const { start, logs, chat, chats, event, action } = setup();
  const h = start(Object.assign(Error("private"), { code: "unavailable" }));
  await h.snapshot();
  chats.push(chat("new"));
  const [row] = (await h.snapshot(event("done"))).bots.items;
  await h.action(action(row, "dismiss"));
  const [closed] = (await h.snapshot()).bots.recent;
  const result = await h.action({ ...action(row, "restore"), session: closed.session });
  assert.equal(result.ok, true);
  const { bots } = await h.snapshot();
  assert.equal(bots.items[0].active, true);
  assert.deepEqual(bots.recent, []);
  assert.match(logs[0], /未能恢复项目导航.*plugins.open.*unavailable/);
  assert.ok(!logs.join("").includes("private"));
});

for (const via of ["快捷键", "点击"]) {
  test(via + "打开后台 Bot 后使用原生标签定位，刷新前切走仍可回退", async () => {
    const { start, chat, chats, event, action, frame, posts } = setup();
    frame.tabs.push({ id: "previous", type: "agent-session", sessionId: "old" });
    frame.activeTabId = "previous";
    const h = start();
    await h.snapshot();
    chats.push(chat("new"));
    const { bots } = await h.snapshot(event("done"));
    const row = bots.items.find(t => t.backgroundSession === "new");
    if (via === "快捷键") {
      await h.nextUnread();
      assert.deepEqual(posts, [["revealChat", {
        project: "bots", workspace: frame.worktree, tab: "native",
      }]]);
    } else {
      assert.equal((await h.action(action(row, "select"))).ok, true);
    }
    assert.equal(frame.activeTabId, "native");
    frame.activeTabId = "previous";
    assert.equal(await h.previousChat(), "Chat switched");
    assert.equal(frame.activeTabId, "native");
    assert.equal(posts.at(-1)[1].tab, "native");
  });
}

test("仅有事件时等待确认优先于完成未读和工作中，按状态开始时间排序", async () => {
  const { start, chats, chat, frame } = setup();
  const h = start();
  await h.snapshot();
  const events = ["working", "done", "blocked", "waiting"].map((state, i) => ({
    state, id: i === 3 ? "new" : state, workspace: frame.worktree, stateStartedAt: 40 - i,
  }));
  for (const [i, e] of events.entries()) chats.push({ ...chat(e.id), lastActivityAt: 100 + i });
  const { bots } = await h.snapshot({ events });
  assert.deepEqual(bots.items.map(t => t.state), ["wait", "wait", "new", "run"]);
  assert.equal(await h.nextUnread(), "Chat switched");
  assert.equal(frame.tabs[0].sessionId, "new");
});

test("后台事件迟到不覆盖新状态，实时快照优先，过期运行状态不再使用", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const { start, chats, chat, agents, event } = setup();
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  const status = async (state, receivedAt) => {
    const input = state ? event(state) : {};
    if (state) input.events[0].receivedAt = receivedAt;
    return (await h.snapshot(input)).bots.items[0].state;
  };
  assert.equal(await status("waiting", Date.now()), "wait");
  assert.equal(await status("working", Date.now() - 5), "wait");
  agents.push({ paneKey: "structured-agent-session-new:p", state: "working" });
  assert.equal(await status(), "run");
  agents.pop();
  t.mock.timers.tick(10);
  assert.equal(await status("working", Date.now()), "run");
  t.mock.timers.tick(300001);
  assert.equal(await status(), "new");
  assert.equal(await status("waiting", Date.now() - 400000), "new");
});

test("未匹配事件一分钟后失效，后续完成事件立即结束等待", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const { start, chats, chat, event } = setup();
  const h = start();
  await h.snapshot();
  await h.snapshot(event("blocked"));
  t.mock.timers.tick(60000);
  chats.push(chat("new"));
  assert.equal((await h.snapshot()).bots.items[0].state, "new");
  assert.equal((await h.snapshot(event("waiting"))).bots.items[0].state, "wait");
  assert.equal((await h.snapshot(event("done"))).bots.items[0].state, "new");
});

for (const refresh of [false, true]) {
  for (const nativeId of ["agent-session:new", "native"]) {
    test(`后台移除遇到新开的原生标签时取消（${nativeId}，其他面板刷新 ${refresh}）`, async t => {
      const { start, chats, chat, frame, action, calls } = setup();
      const h = start();
      t.after(h.dispose);
      await h.snapshot();
      chats.push(chat("new"));
      const [row] = (await h.snapshot()).bots.items;
      const input = action(row, "dismiss");
      frame.tabs.push({ type: "agent-session", id: nativeId, sessionId: "new", title: "已打开" });
      if (refresh) await h.snapshot();
      assert.deepEqual(await h.action(input), { ok: true, canceled: true });
      assert.ok(!calls.includes("session.tabs.close"));
      const { bots } = await h.snapshot();
      assert.deepEqual(bots.items.map(t => t.key), [nativeId]);
      assert.deepEqual(bots.recent, []);
    });
  }
}

test("后台行不能发起原生关闭，原生行不能被后台移除", async t => {
  const { start, chats, chat, frame, action, calls } = setup();
  const h = start();
  t.after(h.dispose);
  await h.snapshot();
  chats.push(chat("new"));
  const [row] = (await h.snapshot()).bots.items;
  frame.tabs.push({ type: "agent-session", id: row.key, sessionId: "new" });
  assert.equal((await h.action(action(row, "close"))).ok, false);
  const [native] = (await h.snapshot()).bots.items;
  assert.equal((await h.action(action(native, "dismiss"))).canceled, true);
  assert.ok(!calls.includes("session.tabs.close"));
  assert.equal((await h.action(action(native, "close"))).closedSession, "new");
});

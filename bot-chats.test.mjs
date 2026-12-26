import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "./worker.mjs";

function setup() {
  const workspace = "folder:one", saved = {}, calls = [], tabs = [], agents = [];
  const chat = id => ({ id, title: "日报 " + id, lastActivityAt: 100, lastSaid: "private" });
  const chats = [chat("old"), { ...chat("home"), home: true }];
  const frame = { worktree: workspace, tabs };
  async function call(method, args) {
    calls.push(method);
    switch (method) {
      case "repo.list": return { repos: [] };
      case "worktree.ps": return { worktrees: [{ worktreeId: workspace, bot: "A", botHome: true, agents, isActive: true }] };
      case "session.tabs.listAll": return { snapshots: [frame] };
      case "bots.list": return { bots: [{ id: "owner", folderWorkspaceId: "one" }] };
      case "bots.chats":
        assert.deepEqual(args, { botId: "owner", excludeWorkers: true });
        return { chats };
      case "bots.chats.open":
        assert.deepEqual(args, { bot: "owner", chatId: "new", focus: true });
        frame.activeTabId = "native";
        tabs.push({ id: "native", type: "agent-session", sessionId: args.chatId, title: "已读",
          chatStatus: { state: "done", mainAgent: { stateStartedAt: 1 } } });
        return { focused: true };
      case "plugins.open": return {};
      case "ui.get": return { ui: {} };
      case "session.tabs.close": tabs.pop(); return {};
      default: throw Error(method);
    }
  }
  function start() {
    const handlers = {};
    register({
      storage: { get: k => saved[k], set: (k, v) => saved[k] = structuredClone(v) },
      panels: { handle: (key, fn) => handlers[key] = fn },
    }, call, async () => []);
    return handlers;
  }
  const action = (row, op) => ({ project: "bots", workspace, tab: row.key, op });
  const event = state => ({ events: [{ workspace, state, id: "new" }] });
  return { start, calls, chat, chats, event, agents, saved, action };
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
  assert.equal(JSON.stringify(saved).includes("private"), false);
  assert.ok(!calls.includes("bots.chats.open"));
  const again = start();
  assert.equal((await again.snapshot()).bots.items[0].key, row.key);
  assert.equal((await again.action(action(row, "select"))).ok, true);
  const [native, duplicate] = (await again.snapshot()).bots.items;
  assert.equal(duplicate, undefined);
  assert.equal(native.key, "native");
  assert.equal((await again.action(action(native, "close"))).ok, true);
  assert.deepEqual((await start().snapshot()).bots.items, []);
});

test("恢复显示补漏，关闭后台行不打开或中止任务，迟到的事件不能使其重现", async () => {
  const { start, calls, chat, chats, action, event } = setup();
  const h = start();
  await h.snapshot();
  chats.push(chat("new"));
  const [row] = (await h.snapshot({ resume: true })).bots.items;
  assert.equal((await h.action(action(row, "close"))).closedSession, "new");
  const result = (await h.snapshot(event("done"))).bots;
  assert.deepEqual(result.items, []);
  assert.equal(result.recent[0].session, "new");
  assert.ok(!calls.includes("bots.chats.open") && !calls.includes("session.tabs.close"));
  assert.deepEqual((await start().snapshot()).bots.items, []);
});

test("事件早于对话记录时下轮重查，失败状态与已完成区分", async () => {
  const { start, chat, chats, event } = setup();
  const h = start();
  await h.snapshot();
  await h.snapshot(event("working"));
  chats.push(chat("new"));
  assert.equal((await h.snapshot()).bots.items.length, 1);
  assert.equal((await h.snapshot(event("failed"))).bots.items[0].state, "fail");
});

test("校准时接口短暂失败不误关后台对话，其他工作区的事件不重复查询", async () => {
  const { backgroundChats } = await import("./bot-chats.mjs");
  const workspace = "folder:w", w = { worktreeId: workspace, agents: [] };
  let time = 0, reads = 0;
  const warnings = [];
  const reader = backgroundChats(async method => {
    if (method === "bots.list") return { bots: [{ id: "b", folderWorkspaceId: "w" }] };
    reads++;
    if (reads === 3) throw Error("offline");
    return { chats: reads === 1 ? [] : [{ id: "id", title: "x", lastActivityAt: 10 }] };
  }, { get() {}, set() {} }, () => time);
  const list = events => reader.list(w, [], events, false, e => warnings.push(e.message));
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
});

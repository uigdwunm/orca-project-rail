import { test } from "node:test";
import assert from "node:assert/strict";
import { stateOf, makeReader, register } from "./worker.mjs";
function fixture() {
  const tabs = ["older", "newer"].map((sessionId) => ({
    type: "agent-session",
    sessionId,
    id: "agent-session:" + sessionId,
    title: sessionId,
    chatStatus: { state: "done", mainAgent: { stateStartedAt: 40 } },
  }));
  const times = { older: 10, newer: 20 };
  const writes = [];
  const call = async (method, p) => {
    switch (method) {
      case "repo.list":
        return {
          repos: [
            { id: "p", displayName: "Home", addedAt: 2 },
            { id: "empty", displayName: "Empty", addedAt: 1 },
          ],
        };
      case "worktree.ps":
        return {
          worktrees: [
            { repoId: "p", worktreeId: "w", agents: [], isActive: true },
          ],
        };
      case "session.tabs.listAll":
        return {
          snapshots: [{ worktree: "w", activeTabId: tabs[0]?.id, tabs }],
        };
      case "ui.get":
        return { ui: {} };
      case "agentSession.conversationOutline":
        return {
          humanMessagesOnly: true,
          entries: [{ itemId: String(times[p.sessionId]) }],
        };
      case "agentSession.item":
        return { item: { observedAt: Number(p.itemId) } };
      case "session.tabs.close":
        writes.push(p);
        tabs.splice(
          tabs.findIndex((t) => t.id === p.tabId),
          1,
        );
        return {};
      default:
        throw Error(method);
    }
  };
  return { times, tabs, writes, call };
}
test("状态汇总区分已读、未读、运行、等待与失败", () => {
  const s = { state: "done", mainAgent: { stateStartedAt: 70 } };
  assert.equal(stateOf(s, 69), "new");
  assert.equal(stateOf(s, 70), "read");
  assert.equal(stateOf({ state: "working" }), "run");
  assert.equal(stateOf({ state: "blocked" }), "wait");
  assert.equal(stateOf({ state: "failed" }), "fail");
});
test("保留空项目，AI 活动不改变消息排序，再次发送后置顶", async () => {
  const { call, tabs, times } = fixture(),
    read = makeReader(call);
  const current = async () => {
    let { projects } = await read();
    assert.equal(projects[0].key, "empty");
    return projects[1].items[0].items;
  };
  assert.equal((await current())[0].name, "newer");
  tabs[0].chatStatus.state = "working";
  tabs[0].chatStatus.updatedAt = 99;
  assert.equal((await current())[0].name, "newer");
  times.older = 60;
  tabs[0].chatStatus.mainAgent.stateStartedAt = 60;
  assert.equal((await current())[0].name, "older");
});
test("未确认、错工作区、失效标签都不执行关闭，确认只关闭目标", async () => {
  const { call, writes, tabs } = fixture(),
    handlers = {};
  register({ panels: { handle: (k, v) => (handlers[k] = v) } }, call);
  await handlers.snapshot();
  const action = { op: "close", project: "p", workspace: "w", tab: tabs[0].id };
  assert.equal((await handlers.action(action)).ok, false);
  action.confirmed = true;
  assert.equal(
    (await handlers.action({ ...action, workspace: "other" })).ok,
    false,
  );
  assert.equal(writes.length, 0);
  assert.equal((await handlers.action(action)).ok, true);
  assert.equal((await handlers.action(action)).ok, false);
  assert.deepEqual(writes, [
    { worktree: "id:w", tabId: action.tab, reason: "user" },
  ]);
  assert.equal(tabs[0].title, "newer");
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("面板事件触发查询，合并突发通知并补查读取期间的事件", async () => {
  const html = readFileSync(
    new URL("./panel/index.html", import.meta.url),
    "utf8",
  );
  const listeners = new Map(),
    timers = new Map();
  let reads = 0,
    release,
    poll,
    resume;
  const element = { querySelector: () => ({}), open: false, children: [] };
  const document = {
    hidden: false,
    querySelector: () => element,
    addEventListener(key, fn) {
      if (key === "visibilitychange") resume = fn;
    },
  };
  const orca = {
    on: (key, fn) => listeners.set(key, fn),
    host: { call: async () => ({}) },
    plugin: {
      request: async () => {
        reads++;
        if (reads === 2)
          await new Promise((done) => {
            release = done;
          });
        return { projects: [], warning: "" };
      },
    },
  };
  const script = html.split("<script>")[1].split("</script>")[0];
  await runInNewContext(script.replace("void init();", "init();"), {
    orca,
    document,
    window: { addEventListener() {} },
    setInterval(fn, ms) {
      poll = { fn, ms };
    },
    setTimeout(fn, ms) {
      timers.set(fn, ms);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
  });
  const fire = () => [...timers.keys()][0]();
  assert.equal(reads, 1);
  assert.equal(poll.ms, 5000);
  for (const name of [
    "workspace.changed",
    "agent.status.changed",
    "workspace.created",
    "workspace.removed",
  ])
    listeners.get(name)();
  assert.deepEqual([...timers.values()], [120]);
  const inFlight = fire();
  assert.equal(reads, 2);
  listeners.get("agent.status.changed")();
  await fire();
  assert.equal(reads, 2);
  release();
  await inFlight;
  await fire();
  assert.equal(reads, 3);
  const agent = listeners.get("agent.status.changed");
  const working = { paneKey: "one", state: "working", receivedAt: 10 };
  agent(working);
  await fire();
  agent({ ...working, receivedAt: 11 });
  assert.equal(timers.size, 0);
  agent({ ...working, state: "done" });
  await fire();
  assert.equal(reads, 5);
  document.hidden = true;
  listeners.get("workspace.changed")();
  await poll.fn();
  assert.equal(timers.size, 0);
  assert.equal(reads, 5);
  document.hidden = false;
  await resume();
  await poll.fn();
  assert.equal(reads, 7);
});

test("单对话不读历史，增加对话时补齐时间，结构事件及到期重查项目", async () => {
  const { call, tabs, times } = fixture();
  const second = tabs.pop();
  let now = 0;
  const calls = [];
  const read = makeReader(
    (m, p) => {
      calls.push(m);
      return call(m, p);
    },
    () => now,
  );
  await read();
  assert.equal(
    calls.some((m) => m.startsWith("agentSession.")),
    false,
  );
  calls.length = 0;
  tabs.push(second);
  const data = await read();
  assert.equal(data.projects[1].items[0].items[0].key, second.id);
  assert.equal(calls.filter((m) => m === "agentSession.item").length, 2);
  assert.ok(!calls.includes("repo.list"));
  tabs.pop();
  times.older = 100;
  await read({ structure: true });
  tabs.push(second);
  assert.equal((await read()).projects[1].items[0].items[0].time, 100);
  assert.equal(calls.filter((m) => m === "repo.list").length, 1);
  now = 60000;
  await read();
  assert.equal(calls.filter((m) => m === "repo.list").length, 2);
});

test("运行中的重复轮询只读两份快照，用户追加消息只重查目标对话", async () => {
  const { tabs, call, times } = fixture();
  tabs[0].chatStatus.state = "working";
  const agents = tabs.map((t) => ({
    paneKey: "structured-agent-session-" + t.sessionId + ":0",
    prompt: t.title,
    activity: { unread: false },
  }));
  const calls = [];
  let now = 0;
  const read = makeReader(
    async (m, p) => {
      calls.push([m, p?.sessionId]);
      const r = await call(m, p);
      if (m === "worktree.ps") r.worktrees[0].agents = agents;
      return r;
    },
    () => now,
  );
  await read();
  calls.length = 0;
  now = 5100;
  tabs[0].chatStatus.updatedAt = now;
  agents[1].activity.unread = true;
  const data = await read();
  assert.equal(data.projects[1].items[0].items[0].state, "new");
  assert.deepEqual(calls.map(([m]) => m).sort(), [
    "session.tabs.listAll",
    "worktree.ps",
  ]);
  times.older = now;
  agents[0].prompt = "another message";
  assert.equal((await read()).projects[1].items[0].items[0].key, tabs[0].id);
  assert.deepEqual(
    calls.filter(([m]) => m.startsWith("agentSession.")),
    [
      ["agentSession.conversationOutline", "older"],
      ["agentSession.item", "older"],
    ],
  );
});

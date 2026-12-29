import test from "node:test";
import assert from "node:assert/strict";
import { register, runtime } from "./worker.mjs";
import { windowNavigation } from "./window-navigation.mjs";

function setup(t) {
  const handlers = {}, writes = [], calls = [];
  const ws = { hostId: "local", workspaceKey: "w" };
  const main = { windowKey: "main", kind: "main", live: true, focused: true, claims: [],
    view: { activeWorkspace: ws } };
  const other = { windowKey: "other", kind: "tab", live: true, focused: false,
    claims: [{ kind: "group", ...ws, groupId: "second" }],
    view: { activeWorkspace: ws, split: { activeGroupId: "second", activeTabId: "structured-agent-session-b" } } };
  const listed = { windows: [main, other], ownerByWorkspace: {} };
  const tabs = ["a", "b"].map(sessionId => ({
    id: "agent-session:" + sessionId, sessionId, type: "agent-session",
    chatStatus: { state: sessionId === "b" ? "waiting" : "idle" },
  }));
  const frame = { worktree: "w", activeTabId: tabs[0].id, tabs, tabGroups: [
    { id: "first", tabOrder: [tabs[0].id], activeTabId: tabs[0].id },
    { id: "second", tabOrder: [tabs[1].id], activeTabId: tabs[1].id },
  ] };
  const call = async (method, params) => {
    calls.push(method);
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps") {
      if (listed.worktreesReady) await listed.worktreesReady;
      return { worktrees: [{ repoId: "p", worktreeId: "w", isActive: true, agents: [] }] };
    }
    if (method === "chat.inventory" || method === "session.tabs.listAll") return { snapshots: [structuredClone(frame)] };
    if (method === "client.windows") {
      listed.onList?.();
      return structuredClone({ windows: listed.windows, ownerByWorkspace: listed.ownerByWorkspace });
    }
    if (method === "chat.acknowledgements") return listed.readAcknowledgements();
    if (method === "client.workspace") return ws;
    if (method === "client.focusWindow") {
      writes.push("focus " + params.windowKey);
      for (const w of listed.windows) w.focused = w.windowKey === params.windowKey;
      return;
    }
    if (method === "session.tabs.close") {
      writes.push("close " + params.tabId);
      frame.tabs = tabs.filter(tab => tab.id !== params.tabId);
      return {};
    }
    if (method === "agentSession.reveal") {
      writes.push("reveal " + params.sessionId);
      frame.tabs = [...tabs];
      return { ok: true, sessionId: params.sessionId, workspaceId: "w" };
    }
    if (method === "session.tabs.activate") {
      writes.push("activate " + params.tabId);
      frame.activeTabId = params.tabId;
      listed.onActivate?.();
      return structuredClone(frame);
    }
    throw Error(method);
  };
  const handle = (k, fn) => handlers[k] = fn;
  const dispose = register({
    storage: { get() {}, set() {} },
    panels: { handle, post() {} }, commands: { register: handle },
    host: { call(method) { writes.push(method); return { opened: true }; } },
  }, call, null, null, { windows: windowNavigation(call) });
  t.after(dispose);
  const select = () => handlers.action({ op: "select", project: "p", workspace: "w", tab: tabs[1].id });
  return { handlers, writes, calls, select, main, other, listed, frame, ws };
}

test("同区单窗口刷新、点击和前进分别读取 1、2、2 次窗口，激活后仍确认工作区", async t => {
  const { handlers, calls, writes, select, listed, frame } = setup(t);
  listed.windows.pop();
  const steps = () => calls.splice(0).filter(m => m.startsWith("client.") || m === "session.tabs.activate");
  await handlers.snapshot();
  assert.deepEqual(steps(), ["client.windows"]);
  assert.equal((await select()).ok, true);
  assert.deepEqual(steps(), ["client.windows", "session.tabs.activate", "client.workspace"]);
  frame.activeTabId = frame.tabs[0].id;
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(steps(), ["client.windows", "session.tabs.activate", "client.workspace"]);
  assert.deepEqual(writes, ["activate agent-session:b", "activate agent-session:b"]);
});

test("窗口列表先返回，工作区读取期间出现归属冲突时快捷键停止切换", async t => {
  const { handlers, writes, listed, other } = setup(t);
  listed.windows.pop();
  await handlers.snapshot();
  const windowsRead = Promise.withResolvers(), worktrees = Promise.withResolvers();
  listed.onList = windowsRead.resolve;
  listed.worktreesReady = worktrees.promise;
  const next = handlers.nextUnread();
  await windowsRead.promise;
  listed.windows.push(other, { ...other, windowKey: "third" });
  worktrees.resolve();
  await assert.rejects(next, /归属已变更/);
  assert.deepEqual(writes, []);
});

test("快捷键等待读取已读状态期间标签被拖出时，按新归属聚焦后才激活", async t => {
  const { handlers, writes, frame, listed, other } = setup(t);
  listed.windows.pop();
  await handlers.snapshot();
  frame.tabs[0].chatStatus.state = "done";
  listed.readAcknowledgements = async () => {
    listed.windows.push(other);
    return new Map();
  };
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(writes, ["focus other", "activate agent-session:b"]);
});

test("同工作区拖出的标签先聚焦所属窗口，快捷键返回原窗口，不移动标签", async t => {
  const { handlers, writes } = setup(t);
  await handlers.snapshot();
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(writes, ["focus other", "activate agent-session:b"]);
  assert.equal(await handlers.previousChat(), "Chat switched");
  assert.deepEqual(writes.slice(2), ["focus main", "activate agent-session:a"]);
});

test("标签组优先于整个工作区，忽略其他主机的同名工作区", async t => {
  const { handlers, writes, select, listed, ws } = setup(t);
  listed.ownerByWorkspace["local|w"] = "main";
  listed.windows.push({ windowKey: "elsewhere", live: true, focused: false,
    claims: [{ ...ws, kind: "group", groupId: "second", hostId: "runtime:x" }] });
  await handlers.snapshot();
  assert.equal((await select()).ok, true);
  assert.equal(writes[0], "focus other");
});

test("窗口归属冲突、目标窗口已关闭或标签换了会话时，不猜测、不切换", async t => {
  const { handlers, writes, select, other, listed, frame } = setup(t);
  await handlers.snapshot();
  listed.windows.push({ ...other, windowKey: "third" });
  assert.equal((await select()).ok, false);
  listed.windows.pop();
  other.live = false;
  assert.equal((await select()).ok, false);
  other.live = true;
  frame.tabs[1].sessionId = "replacement";
  assert.equal((await select()).ok, false);
  assert.deepEqual(writes, []);
});

test("项目窗口或工作区窗口按真实归属聚焦，切换途中失焦不能报成功", async t => {
  const { handlers, writes, select, other, listed, main } = setup(t);
  other.kind = "project";
  other.claims = [{ kind: "project", hostId: "local", repoId: "p" }];
  delete other.view.split;
  await handlers.snapshot();
  assert.equal((await select()).ok, true);
  assert.equal(writes[0], "focus other");
  listed.ownerByWorkspace["local|w"] = "main";
  listed.onActivate = () => { main.focused = false; other.focused = true; };
  assert.equal((await select()).ok, false);
  assert.equal(writes[2], "focus main");
});

test("聚焦仅调用本机 CLI 完整窗口键，错误回执不重试", async () => {
  const calls = [];
  const run = async (_, args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ result: { focused: true, windowKey: "other" } }) };
  };
  await runtime(null, run)("client.focusWindow", { windowKey: "other" });
  await assert.rejects(runtime(null, run)("client.focusWindow", { windowKey: "main" }));
  await assert.rejects(runtime("server", run)("client.focusWindow", { windowKey: "other" }));
  assert.deepEqual(calls, ["other", "main"].map(key => ["window", "focus", key, "--environment", "local", "--json"]));
});

test("当前焦点所在的弹出标签决定高亮和快捷键起点，不沿用主窗口选择", async t => {
  const { handlers, writes, main, other } = setup(t);
  main.focused = false;
  other.focused = true;
  const data = await handlers.snapshot();
  assert.deepEqual(data.projects[0].items[0].items.filter(x => x.active).map(x => x.sessionId), ["b"]);
  assert.equal(await handlers.nextUnread(), "No eligible chat");
  assert.deepEqual(writes, []);
});

test("单窗口沿用原流程；目标聚焦未生效时不能继续激活聊天", async t => {
  const { handlers, writes, select, listed, other } = setup(t);
  listed.windows.pop();
  await handlers.snapshot();
  assert.equal((await select()).ok, true);
  assert.deepEqual(writes, ["activate agent-session:b"]);
  listed.windows.push(other);
  listed.ownerByWorkspace["local|x"] = "other";
  const call = async method => {
    if (method === "client.windows") return listed;
    if (method === "client.focusWindow") return;
    throw Error(method);
  };
  await assert.rejects(windowNavigation(call).route({
    hostId: "local", workspaceKey: "x", repoId: "other",
  }, { log() {} }), /未能确认目标窗口/);
});

test("关闭不聚焦，恢复按新的窗口归属选中对话并去掉历史项", async t => {
  const { handlers, writes, calls, main, other } = setup(t);
  const target = { project: "p", workspace: "w" };
  await handlers.snapshot();
  calls.length = 0;
  const result = await handlers.action({ ...target, op: "close", tab: "agent-session:b" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["session.tabs.close", "chat.inventory"]);
  assert.deepEqual(writes, ["close agent-session:b"]);
  const recent = async () => (await handlers.snapshot()).projects[0].recent.map(r => r.session);
  assert.deepEqual(await recent(), ["b"]);
  other.claims = [{ kind: "workspace", hostId: "local", workspaceKey: "w" }];
  other.kind = "workspace";
  other.windowKey = "new-owner";
  delete other.view.split;
  main.focused = true;
  const restored = await handlers.action({ ...target, op: "restore", session: "b" });
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(writes.slice(1), ["reveal b", "focus new-owner", "activate agent-session:b"]);
  assert.deepEqual(await recent(), []);
});

test("原生重新打开直接清除历史，不发激活请求", async t => {
  const { handlers, frame, writes } = setup(t);
  const recent = async () => (await handlers.snapshot()).projects[0].recent.map(r => r.session);
  await recent();
  const closed = frame.tabs.pop();
  assert.deepEqual(await recent(), ["b"]);
  frame.tabs.push(closed);
  assert.deepEqual(await recent(), []);
  assert.deepEqual(writes, []);
});

test("导航取消后即使窗口列表才返回也不聚焦", async () => {
  const calls = [];
  let stopped;
  const route = windowNavigation(async method => {
    calls.push(method);
    stopped = "Navigation canceled";
    return { windows: [{ windowKey: "main", live: true, focused: true, claims: [] },
      { windowKey: "other", live: true, focused: false, claims: [] }], ownerByWorkspace: { "local|w": "other" } };
  });
  await assert.rejects(route.route({ hostId: "local", workspaceKey: "w" }, {
    stopped: () => stopped, log() {},
  }), /Navigation canceled/);
  assert.deepEqual(calls, ["client.windows"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "./worker.mjs";

function fixture(count = 30, perGroup = 3, onOpen = () => {}) {
  const frames = Array.from({ length: count }, (_, i) => ({
    worktree: "w" + i, activeTabId: i + "a",
    tabs: Array.from({ length: perGroup }, (_, j) => {
      const id = i + (["a", "b", "c"][j] ?? "-" + j);
      return { type: "agent-session", id, sessionId: id, chatStatus: { state: "idle" } };
    }),
  }));
  const commands = {}, messages = [], activations = [];
  const times = new Map();
  const unread = new Set();
  const handle = (key, fn) => commands[key] = fn;
  let active = "w0";
  register({
    panels: { handle, post() {} }, commands: { register: handle },
    host: { async call(method, { workspaceId }) {
      assert.equal(method, "workspace.open");
      active = workspaceId;
      const frame = frames.find(f => f.worktree === active);
      unread.delete(frame.activeTabId);
      onOpen(frame);
      return { opened: true };
    } },
  }, async (method, p) => {
    switch (method) {
      case "repo.list": return { repos: [{ id: "p", displayName: "P" }] };
      case "worktree.ps": return { worktrees: frames.map(f => ({
        worktreeId: f.worktree, repoId: "p", isActive: f.worktree === active, agents: f.tabs.map(t => ({
          paneKey: "structured-agent-session-" + t.sessionId + ":0",
          activity: { unread: unread.has(t.id), sortAt: times.get(t.sessionId) },
        })),
      })) };
      case "chat.inventory": return { snapshots: structuredClone(frames) };
      case "session.tabs.activate":
        const frame = frames.find(f => f.worktree === p.worktree.slice(3));
        frame.activeTabId = p.tabId;
        if (frame.worktree === active) unread.delete(p.tabId);
        activations.push(p.tabId);
        return {};
      default:
        if (method.startsWith("agentSession.")) messages.push(method);
        throw Error(method);
    }
  });
  function waiting(id, stateStartedAt = 1) {
    frames.flatMap(f => f.tabs).find(t => t.id === id).chatStatus = { state: "waiting", stateStartedAt };
  }
  return { commands, frames, messages, times, activations, waiting, unread };
}

test("90 条对话无候选、唯一候选、等待时间不同及回退均不查询消息", async () => {
  const { commands, messages, activations, waiting } = fixture();
  assert.equal(await commands.nextUnread(), "No eligible chat");
  waiting("0b", 5);
  await commands.nextUnread();
  await commands.previousChat();
  waiting("0c", 2);
  await commands.nextUnread();
  assert.deepEqual(activations, ["0b", "0a", "0c"]);
  assert.deepEqual(messages, []);
});

test("跨工作区并列选择下一组内原生活动时间最新的候选", async () => {
  const { commands, messages, activations, waiting, times } = fixture();
  for (const id of ["1a", "1c", "2a", "2b"]) waiting(id);
  times.set("1c", 99);
  await commands.nextUnread();
  assert.deepEqual(activations, ["1c"]);
  assert.deepEqual(messages, []);
});

test("并列时按面板顺序从当前行向后、跨组再回绕", async () => {
  const { commands, messages, activations, waiting, times } = fixture(3);
  for (const id of ["0b", "0c", "1a"]) waiting(id);
  times.set("0a", 20);
  times.set("0b", 30);
  times.set("0c", 10);
  const { projects } = await commands.snapshot();
  assert.deepEqual(projects[0].items[0].items.map(t => t.key), ["0b", "0a", "0c"]);
  await commands.nextUnread();
  await commands.nextUnread();
  await commands.nextUnread();
  assert.deepEqual(activations, ["0c", "1a", "0b"]);
  assert.deepEqual(messages, []);
});

test("单组 90 条同级同时间候选冷启动直接切换，不读消息", async () => {
  const { commands, frames, waiting, times, messages, activations } = fixture(1, 91);
  for (const { id } of frames[0].tabs) {
    waiting(id);
    times.set(id, 10);
  }
  assert.equal(await commands.nextUnread(), "Chat switched");
  assert.deepEqual(activations, ["0b"]);
  assert.deepEqual(messages, []);
});

test("无当前行时从第一行开始，忽略无效时间，缺失项维持原顺序", async () => {
  const { commands, frames, waiting, times, messages, activations } = fixture(1);
  frames[0].activeTabId = null;
  for (const id of ["0a", "0b", "0c"]) waiting(id);
  times.set("0a", "99");
  times.set("0b", 20);
  const { projects } = await commands.snapshot();
  assert.deepEqual(projects[0].items[0].items.map(t => t.key), ["0b", "0a", "0c"]);
  await commands.nextUnread();
  assert.deepEqual(activations, ["0b"]);
  assert.deepEqual(messages, []);
});

for (const [label, index] of [["当前工作区", 0], ["其他工作区", 1]]) {
  test(`${label}有两条未读对话时，只将点击的对话标为已读`, async () => {
    const { commands, frames, unread } = fixture(2, 3);
    const frame = frames[index];
    // In the other workspace, the last selected tab has an unread reply.
    if (index === 0) frame.activeTabId = frame.tabs[2].id;
    const [first, second] = frame.tabs;
    for (const tab of [first, second]) {
      tab.chatStatus = { state: "done" };
      unread.add(tab.id);
    }
    const pending = async () => (await commands.snapshot()).projects[0].items[index].items
      .filter(t => t.unread).map(t => t.key);
    assert.deepEqual(await pending(), [first.id, second.id]);
    const result = await commands.action({
      op: "select", project: "p", workspace: frame.worktree, tab: second.id,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(await pending(), [first.id]);
  });
}

for (const shortcut of [false, true]) {
  test(`${shortcut ? "快捷键" : "点击"}跨工作区时，挂载恢复旧标签后只补选一次`, async () => {
    const { commands, frames, activations, waiting } = fixture(2, 2, frame => {
      frame.activeTabId = "1a";
    });
    waiting("1b");
    await commands.snapshot();
    if (shortcut) assert.equal(await commands.nextUnread(), "Chat switched");
    else assert.equal((await commands.action({ op: "select", project: "p", workspace: "w1", tab: "1b" })).ok, true);
    assert.equal(frames[1].activeTabId, "1b");
    assert.deepEqual(activations, ["1b", "1b"]);
  });
}

test("工作区打开时目标标签换了会话，不再补选", async () => {
  const { commands, activations } = fixture(2, 2, frame => {
    frame.activeTabId = "1a";
    frame.tabs[1].sessionId = "replacement";
  });
  await commands.snapshot();
  const result = await commands.action({ op: "select", project: "p", workspace: "w1", tab: "1b" });
  assert.equal(result.ok, false);
  assert.match(result.error, /标签页已不存在或已变更/);
  assert.deepEqual(activations, ["1b"]);
});

test("本机跨工作区诊断区分排队、清单、窗口打开、布局回退和重新激活", async () => {
  const { commands } = fixture(2, 3, frame => { frame.activeTabId = "1a"; });
  await commands.snapshot();
  const result = await commands.action({ op: "select", project: "p", workspace: "w1", tab: "1b" });
  assert.equal(result.ok, true, result.error);
  const log = await commands.diagnostics();
  assert.match(log, /queue \d+ms/);
  assert.match(log, /select local panel/);
  assert.equal(log.match(/chat.inventory ok \d+ms/g)?.length, 3);
  assert.equal(log.match(/worktree.ps ok \d+ms/g)?.length, 3);
  assert.equal(log.match(/session.tabs.activate ok \d+ms/g)?.length, 2);
  assert.match(log, /workspace.open ok \d+ms[\s\S]*after-open tab=mismatch[\s\S]*session.tabs.activate ok[\s\S]*inventory tab=match/);
  assert.doesNotMatch(log, /\bw1\b|\b1a\b|\b1b\b/);
});

test("本机近期原生聊天通过窗口和回执确认，跨区挂载后仍处理旧标签", async t => {
  const handlers = {}, steps = [];
  let workspace = "w", selected = "a", wrong = false;
  const tabs = ["a", "b"].map(sessionId => ({
    id: "agent-session:" + sessionId, sessionId, type: "agent-session", chatStatus: { state: "idle" },
  }));
  const dispose = register({
    panels: { handle: (k, fn) => handlers[k] = fn },
    host: { async call(method) {
      steps.push(method);
      workspace = "w";
      selected = "a";
      return { opened: true };
    } },
  }, async (method, params) => {
    steps.push(method);
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "P" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", isActive: workspace === "w", repoId: "p", agents: [] }] };
    if (method === "chat.inventory") return { snapshots: [{ worktree: "w", activeTabId: "agent-session:" + selected, tabs }] };
    if (method === "client.workspace") return { hostId: "local", workspaceKey: workspace };
    if (method === "session.tabs.activate") {
      selected = wrong ? "a" : "b";
      return { worktree: "w", activeTabId: "agent-session:" + selected, tabs };
    }
    throw Error(method);
  });
  t.after(dispose);
  const select = () => handlers.action({ op: "select", project: "p", workspace: "w", tab: "agent-session:b" });
  await handlers.snapshot();
  steps.length = 0;
  assert.equal((await select()).ok, true);
  assert.deepEqual(steps, ["session.tabs.activate", "client.workspace"]);
  steps.length = 0;
  workspace = "other";
  assert.equal((await select()).ok, true);
  assert.equal(selected, "b");
  assert.equal(steps.filter(s => s === "chat.inventory").length, 1);
  assert.equal(steps.filter(s => s === "session.tabs.activate").length, 2);
  wrong = true;
  assert.equal((await select()).ok, false);
});

test("本机快捷键复用刚读取的会话和完整回执，回退仍实时选目标，跨区复核挂载布局", async t => {
  const steps = [], commands = {};
  const handle = (name, fn) => commands[name] = fn;
  const tabs = ["a", "b"].map(sessionId => ({
    id: "agent-session:" + sessionId, sessionId, type: "agent-session",
    chatStatus: { state: "waiting" },
  }));
  let activeTabId = tabs[0].id, workspace = "w";
  const dispose = register({
    panels: { handle, post() {} }, commands: { register: handle },
    host: { async call(method) {
      assert.equal(method, "workspace.open");
      workspace = "w";
      activeTabId = tabs[0].id;
      return { opened: true };
    } },
  }, async (method, params) => {
    steps.push(method);
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", repoId: "p", isActive: true, agents: [] }] };
    if (method === "chat.inventory") return { complete: true, snapshots: [{ worktree: "w", activeTabId, tabs }] };
    if (method === "client.workspace") return { hostId: "local", workspaceKey: workspace };
    if (method === "session.tabs.activate") {
      activeTabId = params.tabId;
      return { worktree: "w", activeTabId, tabs };
    }
    throw Error(method);
  });
  t.after(dispose);
  await commands.snapshot();
  for (const navigate of [commands.nextUnread, commands.previousChat]) {
    steps.length = 0;
    assert.equal(await navigate(), "Chat switched");
    assert.deepEqual(steps, ["worktree.ps", "chat.inventory", "session.tabs.activate", "client.workspace"]);
  }
  workspace = "other";
  steps.length = 0;
  assert.equal(await commands.nextUnread(), "Chat switched");
  assert.equal(activeTabId, tabs[1].id);
  assert.equal(steps.filter(m => m === "chat.inventory").length, 2);
  assert.equal(steps.filter(m => m === "session.tabs.activate").length, 2);
});

test("本机跨区预选回执仍指向旧对话时，核对目标身份再打开工作区并补选", async t => {
  const handlers = {}, steps = [];
  const tabs = ["old", "target"].map(sessionId => ({
    id: "agent-session:" + sessionId, sessionId, type: "agent-session", chatStatus: { state: "idle" },
  }));
  let workspace = "elsewhere", activeTabId = tabs[0].id;
  let replyTabs = tabs, replyWorkspace = "w", delayed = false, remaining = 0;
  const dispose = register({
    panels: { handle: (k, f) => handlers[k] = f },
    host: { call(method) {
      steps.push(method);
      workspace = "w";
      return { opened: true };
    } },
  }, async (method, params) => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", repoId: "p", agents: [] }] };
    if (method === "chat.inventory") {
      if (remaining && --remaining === 0) activeTabId = tabs[1].id;
      return { snapshots: [{ worktree: "w", liveLayout: true, activeTabId, tabs }] };
    }
    if (method === "client.workspace") return { hostId: "local", workspaceKey: workspace };
    if (method === "session.tabs.activate") {
      steps.push("activate");
      if (workspace === "w") {
        if (delayed) remaining = delayed;
        else activeTabId = params.tabId;
      }
      return { worktree: replyWorkspace, activeTabId: delayed ? tabs[0].id : activeTabId, tabs: replyTabs };
    }
    throw Error(method);
  });
  t.after(dispose);
  await handlers.snapshot();
  const select = () => handlers.action({ op: "select", project: "p", workspace: "w", tab: tabs[1].id });
  replyTabs = [tabs[0], { ...tabs[1], sessionId: "replaced" }];
  assert.equal((await select()).ok, false);
  replyTabs = tabs;
  replyWorkspace = "different";
  assert.equal((await select()).ok, false);
  assert.deepEqual(steps, ["activate", "activate"]);
  steps.length = 0;
  replyWorkspace = "w";
  assert.equal((await select()).ok, true);
  assert.equal(activeTabId, tabs[1].id);
  assert.deepEqual(steps, ["activate", "workspace.open", "activate"]);

  // Both replies can still show the former tab while the live window has switched.
  steps.length = 0;
  workspace = "elsewhere";
  activeTabId = tabs[0].id;
  delayed = 2;
  assert.equal((await select()).ok, true);
  assert.equal(activeTabId, tabs[1].id);
  assert.deepEqual(steps, ["activate", "workspace.open", "activate"]);
  assert.match(await handlers.diagnostics(), /live tab=match/);

  // An unchanged live tab must not count as success or trigger repeated writes.
  steps.length = 0;
  activeTabId = tabs[0].id;
  delayed = Infinity;
  assert.equal((await select()).ok, false);
  assert.deepEqual(steps, ["activate"]);
});

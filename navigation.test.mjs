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

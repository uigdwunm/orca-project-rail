import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "./worker.mjs";

function fixture(count = 30, perGroup = 3) {
  const frames = Array.from({ length: count }, (_, i) => ({
    worktree: "w" + i, activeTabId: i + "a",
    tabs: Array.from({ length: perGroup }, (_, j) => {
      const id = i + (["a", "b", "c"][j] ?? "-" + j);
      return { type: "agent-session", id, sessionId: id, chatStatus: { state: "idle" } };
    }),
  }));
  const commands = {}, messages = [], activations = [];
  const times = new Map();
  const handle = (key, fn) => commands[key] = fn;
  let active = "w0";
  register({ panels: { handle, post() {} }, commands: { register: handle } }, async (method, p) => {
    switch (method) {
      case "repo.list": return { repos: [{ id: "p", displayName: "P" }] };
      case "worktree.ps": return { worktrees: frames.map(f => ({
        worktreeId: f.worktree, repoId: "p", isActive: f.worktree === active, agents: f.tabs.map(t => ({
          paneKey: "structured-agent-session-" + t.sessionId + ":0",
          activity: { sortAt: times.get(t.sessionId) },
        })),
      })) };
      case "session.tabs.listAll": return { snapshots: structuredClone(frames) };
      case "worktree.activate":
        active = p.worktree.slice(3);
        return { activated: true };
      case "session.tabs.activate":
        frames.find(f => f.worktree === active).activeTabId = p.tabId;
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
  return { commands, frames, messages, times, activations, waiting };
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

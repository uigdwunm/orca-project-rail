import assert from "node:assert/strict";
import { test } from "node:test";
import { makeReader } from "./worker.mjs";
import { recentHistory } from "./recent.mjs";

function historyFixture({ bot = false, saved = [], background } = {}) {
  const worktrees = ["a", "b"].map(worktreeId => ({
    worktreeId, repoId: "p", agents: [],
    ...(bot && worktreeId === "a" ? { bot: "助手", botHome: true, isActive: true } : {}),
  }));
  const [a, b] = worktrees.map(({ worktreeId: id }) => ({
    worktree: id,
    tabs: [{ type: "agent-session", id, sessionId: id, title: id }],
  }));
  const writes = [];
  const history = recentHistory({
    get: () => saved,
    set: (_, entries) => writes.push(structuredClone(entries)),
  });
  const inventory = { worktrees };
  const frames = { snapshots: [a, b] };
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "Project" }] };
    if (method === "worktree.ps") return inventory;
    if (method === "session.tabs.listAll") return frames;
    throw Error(method);
  }, Date.now, null, null, history, null, null, background);
  return { read, a, b, frames, writes, inventory };
}

test("连续缺失标签快照再恢复，不写入误关记录，也不挤掉第 30 条历史", async () => {
  const saved = Array.from({ length: 30 }, (_, i) => ({
    project: "p", workspace: "a", session: "old" + i, name: "old", closedAt: 100 - i,
  }));
  const { read, frames, a, b, writes } = historyFixture({ saved });
  for (const snapshots of [[a, b], [b], [{ worktree: "a" }, b], [a, b]]) {
    frames.snapshots = snapshots;
    assert.deepEqual((await read()).projects[0].recent, saved);
  }
  assert.deepEqual(writes, []);
});

test("缺失期间其他工作区照常记录，恢复后空列表只关闭一次", async () => {
  const { read, frames, a, b, writes } = historyFixture();
  const recent = async () => (await read()).projects[0].recent.map(r => r.session);
  await recent();
  frames.snapshots = [b];
  b.tabs = [];
  assert.deepEqual(await recent(), ["b"]);
  a.tabs = [];
  frames.snapshots = [a, b];
  assert.deepEqual(await recent(), ["a", "b"]);
  assert.deepEqual(await recent(), ["a", "b"]);
  assert.equal(writes.length, 2);
});

test("Bot 标签缺失时仍能列出后台对话，恢复后仅记录实际关闭的原生标签", async () => {
  let pending = [];
  const { read, frames, a, b } = historyFixture({
    bot: true, background: { list: async () => pending },
  });
  await read();
  frames.snapshots = [b];
  pending = [{ id: "pending", sessionId: "new", background: true, time: 1 }];
  const { bots } = await read();
  assert.equal(bots.items[0].active, false);
  assert.deepEqual(bots.recent, []);
  frames.snapshots = [a, b];
  a.tabs = [];
  assert.deepEqual((await read()).bots.recent.map(r => r.session), ["a"]);
});

test("Bot 后台查询失败不影响其他项目关闭记录，工作区归档不算关闭", async () => {
  let fail = false;
  const { read, b, inventory } = historyFixture({
    bot: true, background: { list: async () => {
      if (fail) throw Error("offline");
      return [];
    } },
  });
  await read();
  fail = true;
  b.tabs = [];
  const snapshot = await read();
  assert.deepEqual(snapshot.projects[0].recent.map(r => r.session), ["b"]);
  assert.deepEqual(snapshot.bots.recent, []);
  inventory.worktrees[0].isArchived = true;
  assert.deepEqual((await read()).bots.recent, []);
});

test("工作区清单截断期间仍记录可见项，清单恢复后继续比较缺失项", async () => {
  const { read, inventory, a, b } = historyFixture();
  await read();
  const omitted = inventory.worktrees.shift();
  inventory.truncated = true;
  b.tabs = [];
  assert.deepEqual((await read()).projects[0].recent.map(r => r.session), ["b"]);
  inventory.worktrees.push(omitted);
  inventory.truncated = false;
  a.tabs = [];
  assert.deepEqual((await read()).projects[0].recent.map(r => r.session), ["a", "b"]);
});

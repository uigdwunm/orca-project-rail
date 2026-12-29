import test from "node:test";
import assert from "node:assert/strict";
import { makeReader } from "./worker.mjs";
import { metricsCommand, remoteMetrics } from "./metrics.mjs";
import { usageTracker } from "./usage.mjs";

function fixture(provider = "claude") {
  const agent = {
    agentType: provider, paneKey: "structured-agent-session-main:0", state: "working",
    subagentObservation: "live", children: [], subagents: [],
  };
  const usage = usageTracker(async () => [
    { workspace: "w", session: "main", thread: "parent", tokens: 100 },
    { workspace: "w", session: "main", thread: "one", state: "open", tokens: 20, nickname: "Orion" },
    { workspace: "w", session: "main", thread: "two", state: "closed", tokens: 5, nickname: "Atlas" },
  ]);
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps") return { worktrees: [{ repoId: "p", worktreeId: "w", agents: [agent] }] };
    if (method === "chat.inventory") return { snapshots: [{ worktree: "w",
      tabs: [{ type: "agent-session", sessionId: "main", id: "tab" }] }] };
    throw Error(method);
  }, { usage, getHosts: null });
  return { agent, usage, row: async () => (await read()).projects[0].items[0].items[0] };
}

for (const provider of ["muse", "zcode", "claude"]) {
  test(provider + " 同时返回两种子智能体记录时合并，不泄露提示或消息", async () => {
    const { agent, row } = fixture(provider);
    agent.children.push({ kind: "agent", providerId: "private-id", membership: "live", state: "working",
      name: "Research", agentType: "explore", model: "Model A", firstObservedAt: 100,
      lastMessage: "private-answer", description: "private-task", totalTokens: 1000 });
    agent.subagents.push({ id: "private-id", state: "working" }, { id: "private-other", state: "blocked", agentType: "Plan" });
    const chat = await row();
    assert.equal(chat.state, "run");
    assert.equal(chat.tokens, null);
    assert.equal(!!chat.nativeUsage, provider !== "zcode");
    assert.equal(chat.agents.length, 2);
    assert.deepEqual(chat.agents[0], { name: "Research", type: "explore", state: "working", model: "Model A", startedAt: 100, tokens: null });
    assert.equal(chat.agents[1].state, "blocked");
    assert.equal(chat.agents[1].name, "Plan");
    assert.ok(!JSON.stringify(chat).includes("private"));
  });
}

test("不把工作流、后台命令和监控当作子智能体，状态无法确认时不显示运行中", async () => {
  const { agent, row } = fixture();
  for (const kind of ["workflow", "command", "monitor"])
    agent.children.push({ kind, membership: "live", providerId: kind, state: "working" });
  agent.children.push(null, { kind: "agent", id: "x", membership: "settled", outcome: "failed", state: "done" });
  agent.subagents.push(null, { id: "", state: "working" }, { id: "y", state: "waiting" });
  assert.deepEqual((await row()).agents.map(a => a.state), ["failed", "waiting"]);
  agent.subagentObservation = "unverifiable";
  assert.deepEqual((await row()).agents.map(a => a.state), ["failed", "unverifiable"]);
  agent.children = [];
  agent.subagents = [];
  assert.equal((await row()).agents, undefined);
});

test("Codex 原生状态与线程用量按 ID 合并，同名不同 ID 不合并，保留已关闭历史", async () => {
  const { agent, usage, row } = fixture("codex");
  await usage.refresh();
  agent.children.push({ kind: "agent", providerId: "one", membership: "live", state: "idle" });
  agent.subagents.push({ id: "codex-agent:one", state: "idle" }, { id: "codex-agent:three", state: "working", agentType: "Orion" });
  const chat = await row();
  assert.equal(chat.tokens, 125);
  assert.deepEqual(chat.agents.map(a => [a.name, a.state, a.tokens]), [
    ["Orion", "idle", 20], ["Atlas", "closed", 5], ["Orion", "working", null],
  ]);
  agent.subagents = agent.children = [];
  assert.deepEqual((await row()).agents.map(a => a.state), ["open", "closed"]);
});

test("配对端兼容原统计格式，保留无用量的子智能体，不用旧回合的工作状态覆盖新状态", async () => {
  const measured = { name: "Measured", state: "working", tokens: 8 };
  const pending = { name: "Pending", state: "waiting", tokens: null };
  const chat = { sessionId: "s", stateStartedAt: 10, agents: [measured, pending] };
  const command = metricsCommand(null, async () => ({
    projects: [{ items: [{ key: "w", items: [chat] }] }], bots: { items: [] },
  }));
  const data = await command({ section: "chats" });
  assert.deepEqual(data.chats[0].agents, [measured]);
  const refreshed = Promise.withResolvers();
  const remote = remoteMetrics(() => async method => {
    if (method === "plugins.list") return [{
      pluginKey: "local.project-rail", publisher: "local", status: "running", commands: [{ id: "readRailMetrics" }],
    }];
    if (method === "plugins.invokeCommand") return data;
    throw Error(method);
  }, refreshed.resolve);
  const row = { sessionId: "s", stateStartedAt: 10 };
  const apply = () => remote.apply([{ host: "runtime:test", items: [{ key: "w", items: [row] }] }],
    { items: [] }, new Map([["runtime:test", "Test"]]));
  apply();
  await refreshed.promise;
  assert.equal(apply(), false);
  assert.deepEqual(row.agents, [measured, pending]);
  row.agents = [{ state: "unverifiable", tokens: null }];
  apply();
  assert.equal(row.agents[0].state, "unverifiable");
  row.agents = [pending];
  row.stateStartedAt = 11;
  apply();
  assert.deepEqual(row.agents, [pending]);
});

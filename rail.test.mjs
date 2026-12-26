import { test } from "node:test";
import assert from "node:assert/strict";
import { stateOf, makeReader, register, railPluginKey } from "./worker.mjs";
import { homedir } from "node:os";
import { responseMonitor } from "./response.mjs";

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
test("空闲对话缺少状态时间时，面板快照仍可完整序列化", async () => {
  const { call, tabs } = fixture();
  delete tabs[0].chatStatus;
  const snapshot = await makeReader(call)();
  const row = snapshot.projects[1].items[0].items.find((t) => t.key === tabs[0].id);
  assert.equal(row.stateStartedAt, null);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test("状态汇总区分已读、未读、运行、等待与失败", () => {
  const s = { state: "done", mainAgent: { stateStartedAt: 70 } };
  assert.equal(stateOf(s, 69), "new");
  assert.equal(stateOf(s, 70), "read");
  assert.equal(stateOf({ state: "working" }), "run");
  assert.equal(stateOf({ state: "blocked" }), "wait");
  assert.equal(stateOf({ state: "failed" }), "fail");
  for (const outcome of ["failure", "failed"])
    assert.equal(stateOf({ state: "done", mainAgent: { outcome } }), "fail");
});
test("后台服务保留上轮耗时，清除等待告警和网络探测，重新提问后恢复计时", async () => {
  const { call, tabs } = fixture();
  const started = 100000;
  const status = { state: "working", mainAgent: { stateStartedAt: started } };
  tabs[0].chatStatus = status;
  const monitor = responseMonitor(
    async () => [{ session: "older", id: "a", provider: "openai", path: homedir() + "/.codex/a.jsonl" }],
    async () => [],
    async () => ({ samples: [{ time: started - 3, ms: 8483 }], tools: new Map() }),
  );
  const read = makeReader(call, () => started + 60000, null, null, null, monitor);
  assert.equal((await read()).response.probeSince, started);
  status.workingMode = "monitoring";
  status.mainAgent.state = "done";
  const { projects, response } = await read();
  const row = projects[1].items[0].items.find((item) => item.active);
  assert.equal(row.state, "monitoring");
  assert.equal(stateOf({ state: "monitoring" }), "monitoring");
  assert.equal(row.networkAlert, undefined);
  assert.equal(response.status, "后台运行");
  assert.equal(response.ms, 8483);
  assert.equal(response.waiting, null);
  assert.equal(response.probeSince, undefined);
  delete status.workingMode;
  status.mainAgent = { state: "working", stateStartedAt: started + 59000 };
  assert.equal((await read()).response.waiting, started + 59000);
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
test("直接关闭目标对话，错工作区和失效标签不执行关闭", async () => {
  const { call, writes, tabs } = fixture(),
    handlers = {};
  register({ panels: { handle: (k, v) => (handlers[k] = v) } }, call);
  await handlers.snapshot();
  const action = { op: "close", project: "p", workspace: "w", tab: tabs[0].id };
  assert.equal(
    (await handlers.action({ ...action, workspace: "other" })).ok,
    false,
  );
  assert.equal(writes.length, 0);
  assert.deepEqual(await handlers.action(action), { ok: true, closedSession: "older" });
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
  let snapshotInput;
  let reads = 0,
    release,
    poll,
    resume;
  const cpu = { parentElement: {} };
  let cpuPercent;
  let samples = 0, finishProbe;
  const today = {
    getAttribute() {},
    setAttribute() {},
    removeAttribute() {},
    closest: () => today,
    contains: (node) => node === today,
    getBoundingClientRect: () => ({ right: 200, bottom: 100 }),
  };
  const tip = {
    hidden: true,
    style: {},
    offsetWidth: 200,
    offsetHeight: 120,
    replaceChildren() {
      this.children = [];
    },
    append(row) {
      this.children.push(row);
    },
  };
  const element = {
    style: { setProperty() {} },
    getBoundingClientRect: () => ({ bottom: 80 }),
    querySelectorAll: () => [],
    querySelector: () => ({}),
    open: false,
    children: [],
    parentElement: today,
    removeAttribute() {},
  };
  const toggle = {
    classList: { toggle() {} },
    getAttribute() {},
    setAttribute() {},
    querySelector: () => null,
  };
  const response = { dataset: {} }, latency = { dataset: {} };
  const responseStat = { ...today, closest: () => responseStat,
    firstElementChild: response, lastElementChild: latency };
  const chat = {
    querySelectorAll: () => [responseStat],
    querySelector: s => s === ".response-stat" ? responseStat : null,
  };
  const panel = { removeAttribute() {} };
  const document = {
    hidden: false,
    querySelector: (s) =>
      s === "#usage-tip"
        ? tip
        : s === "#overview-toggle"
          ? toggle
          : s === "#overview"
            ? panel
            : s === "#cpu" ? cpu : element,
    addEventListener(key, fn) {
      if (key === "visibilitychange") resume = fn;
      if (key.startsWith("pointer")) listeners.set(key, fn);
    },
    createElement() {
      return {
        style: {},
        children: [],
        append(child) {
          this.children.push(child);
        },
      };
    },
  };
  const orca = {
    on: (key, fn) => listeners.set(key, fn),
    host: { call: async () => ({}) },
    plugin: {
      on: (key, fn) => listeners.set(key, fn),
      request: async (name, input) => {
        if (name === "network")
          return new Promise(resolve => { finishProbe = resolve; });
        if (name === "overview") {
          samples++;
          return {
            cpu: cpuPercent,
            usage: {
              today: 100,
              parts: [
                { provider: "Codex", model: "GPT", tokens: 70 },
                { provider: "DSH", model: "DeepSeek", tokens: 30 },
              ],
            },
          };
        }
        snapshotInput = input;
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
  let clock;
  const { showOverview, showResponse, bindResponse, syncClock, liveStats } = await runInNewContext(
    script.replace("void init();", "init().then(() => ({ showOverview, showResponse, bindResponse, syncClock, liveStats }));"),
    {
      orca,
      document,
      ResizeObserver: class { observe() {} },
      innerWidth: 320,
      innerHeight: 640,
      window: { addEventListener() {} },
      setInterval(fn, ms) {
        if (ms === 1000) return (clock = fn);
        poll = { fn, ms };
      },
      clearInterval(fn) {
        if (clock === fn) clock = null;
      },
      setTimeout(fn, ms) {
        timers.set(fn, ms);
        return fn;
      },
      clearTimeout(fn) {
        timers.delete(fn);
      },
    },
  );
  listeners.get("pointerover")({ target: today });
  assert.equal(tip.hidden, false);
  assert.deepEqual(
    tip.children.map((row) => row.children.map((cell) => cell.textContent)),
    [
      ["今日 Token", "100"],
      ["Codex · 70%", "70"],
      ["GPT", "70"],
      ["DSH · 30%", "30"],
      ["DeepSeek", "30"],
    ],
  );
  for (const [tokens, expected] of [
    [0, "0%"],
    [3, "<0.01%"],
    [10, "0.01%"],
    [326, "0.33%"],
    [1000, "1%"],
    [3256, "3.3%"],
    [72135, "72.1%"],
  ]) {
    showOverview({
      usage: {
        today: 100000,
        parts: [
          { provider: "Codex", model: "GPT", tokens: 100000 - tokens },
          { provider: "DSH", model: "DeepSeek", tokens },
        ],
      },
    });
    assert.ok(
      tip.children.some(
        (row) => row.children[0].textContent === "DSH · " + expected,
      ),
      expected,
    );
  }
  showOverview({
    usage: {
      today: 1562345,
      parts: [
        { provider: "Codex", model: "GPT", tokens: 1200000 },
        { provider: "DSH", model: "DeepSeek", tokens: 362345 },
      ],
    },
  });
  assert.deepEqual(
    tip.children.map((row) => row.children[1].textContent),
    ["1.56M", "1.2M", "1.2M", "362K", "362K"],
  );
  listeners.get("pointerout")({ relatedTarget: null });
  assert.equal(tip.hidden, true);
  function display(r, state = "run") {
    liveStats.clear();
    showResponse(r);
    bindResponse(chat, { state, response: r });
    syncClock();
  }
  display({ status: "已输出", speed: 42 });
  assert.equal(latency.textContent, "42 tok/s");
  assert.equal(response.textContent, "已输出");
  for (const status of ["执行命令", "编辑文件", "推理更新", "并行工具"]) {
    display({ status, speed: 42 });
    assert.equal(response.textContent, status);
    assert.equal(latency.textContent, "");
  }
  display({ status: "等待中", waiting: Date.now() - 6000, speed: 42 });
  assert.match(latency.textContent, /^[67]s$/);
  assert.equal(response.textContent, "等待中");
  display({ status: "等待中", waiting: Date.now() - 12000 });
  assert.match(latency.textContent, /^1[23]s$/);
  assert.equal(typeof clock, "function");
  display({
    status: "刚重试", retries: 2, ms: 3210, n: 2,
    trend: [6420, 3210],
    median: 3210, p90: 3210, time: Date.now(),
  });
  assert.equal(clock, null);
  assert.equal(response.textContent, "刚重试");
  assert.equal(response.dataset.tone, "critical");
  assert.equal(latency.textContent, "");
  listeners.get("pointerover")({ target: responseStat });
  assert.equal(tip.children[1].children[1].textContent, "2 次");
  const bars = tip.children.find(row => row.className === "trend");
  assert.equal(bars.children[0].className, "slow");
  assert.deepEqual(bars.children.map(bar => bar.style.height), ["100%", "50%"]);
  display({ status: "—", hint: "暂不支持" });
  assert.equal(latency.textContent, "");
  assert.equal(tip.textContent, "暂不支持");
  listeners.get("pointerout")({ relatedTarget: null });
  const since = Date.now() - 32000;
  display({ status: "疑似卡住", waiting: since, probeSince: since });
  assert.match(response.textContent, /疑似卡住 3[23]s/);
  assert.equal(latency.textContent, "探测中");
  finishProbe({ ms: 215 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(latency.textContent, "网络 215ms");
  assert.equal(latency.dataset.tone, "");
  display({ status: "疑似卡住", waiting: since, probeSince: since });
  display({ status: "正常", ms: 2100 }, "new");
  finishProbe({ error: "超时" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(latency.textContent, "首响应 2.10s");
  assert.equal(response.textContent, "完成未读");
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
  agent({ workspaceId: "folder:one", paneKey: "structured-agent-session-orca-id:p",
    sessionId: "provider-id", state: "done", receivedAt: 80,
    mainAgent: { outcome: "failure", stateStartedAt: 70 } });
  listeners.get("workspace.changed")();
  await poll.fn();
  assert.equal(timers.size, 0);
  assert.equal(reads, 5);
  document.hidden = false;
  await resume();
  assert.equal(snapshotInput.resume, true);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshotInput.events)),
    [{ id: "orca-id", workspace: "folder:one", state: "failed", receivedAt: 80, stateStartedAt: 70 }]);
  await poll.fn();
  assert.equal(snapshotInput.events.length, 0);
  assert.equal(reads, 7);
  assert.equal(samples, 3);
  await toggle.onclick();
  assert.equal(panel.hidden, true);
  await poll.fn();
  assert.equal(samples, 3);
  await toggle.onclick();
  assert.equal(panel.hidden, false);
  assert.equal(samples, 4);
  for (const [percent, level] of [
    [80, "warn"], [94, "warn"], [95, "critical"], [100, "critical"],
    [79, ""], [95, "critical"], [null, ""],
  ]) {
    cpuPercent = percent;
    await poll.fn();
    assert.equal(cpu.className, level, `CPU ${percent}`);
    assert.equal(cpu.textContent, percent == null ? "—" : percent + "%");
  }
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

test("同一线程按最新累计值统计，关掉标签重启后仍保留，重开不重复", async () => {
  const { call, tabs } = fixture();
  let saved;
  const storage = {
    get: async () => saved,
    set: async (_, v) => {
      saved = structuredClone(v);
    },
  };
  const row = { workspace: "w", session: "older", thread: "abc", tokens: 1200 };
  let rows = [row, row];
  const start = () => makeReader(call, Date.now, storage, async () => rows);
  let read = start();
  const snapshot = async () => (await read()).projects[1];
  const p = await snapshot();
  assert.equal(p.tokens, 1200);
  assert.equal(p.items[0].items.find((t) => t.name === "older").tokens, 1200);
  const tab = tabs.shift();
  rows = [];
  read = start();
  assert.equal((await snapshot()).items[0].tokens, 1200);
  tabs.push(tab);
  rows = [{ ...row, tokens: 1500 }];
  assert.equal((await snapshot()).tokens, 1500);
});

test("工作区包含已关闭对话，读取失败时保留用量，缺失值可序列化", async () => {
  const { call } = fixture();
  const saved = [
    { workspace: "w", session: "closed", thread: "c", tokens: 300 },
  ];
  let offline = false;
  const read = makeReader(
    call,
    Date.now,
    { get: async () => saved, set: async () => {} },
    async () => {
      if (offline) throw Error("offline");
      return [
        { workspace: "w", session: "older", thread: "a", tokens: 700 },
        { workspace: "other", session: "other", thread: "b", tokens: 5000 },
      ];
    },
  );
  const snapshot = await read();
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  assert.equal(snapshot.projects[1].tokens, 1000);
  assert.equal(snapshot.projects[1].items[0].items[0].tokens, null);
  offline = true;
  const stale = await read();
  assert.equal(stale.warning, "");
  assert.match((await read()).warning, /Token/);
  offline = false;
  assert.equal((await read()).warning, "");
  assert.equal(stale.projects[1].tokens, 1000);
});

test("子线程和多级后代只计入父对话一次，包含已关闭线程", async (t) => {
  const { readUsage } = await import("./usage.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/rail-");
  t.after(() => rmSync(dir, { recursive: true }));
  const db = dir + "/orca.db",
    codex = dir + "/codex.db";
  const record = JSON.stringify({
    provider: "codex",
    location: { workspaceId: "w", executionHostId: "local" },
    providerHandleChain: ["a", "a"].map((threadId) => ({
      handle: { threadId },
    })),
  });
  execFileSync("/usr/bin/sqlite3", [
    db,
    `CREATE TABLE agent_session_records(session_id,record_json);
    INSERT INTO agent_session_records VALUES('older','${record}');`,
  ]);
  execFileSync("/usr/bin/sqlite3", [
    codex,
    `CREATE TABLE threads(id,tokens_used,agent_nickname,created_at,rollout_path,updated_at,model);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);
    INSERT INTO threads(id,tokens_used,agent_nickname,created_at) VALUES ('a',100,null,1),('b',20,'Orion',2),('c',5,null,3),('d',70,null,4);
    INSERT INTO thread_spawn_edges VALUES ('a','b','closed'),('b','c','open');`,
  ]);
  const { call } = fixture();
  const read = makeReader(
    call,
    Date.now,
    { get: async () => null, set: async () => {} },
    () => readUsage(db, codex),
  );
  const { projects, warning } = await read();
  assert.equal(warning, "");
  const w = projects[1].items[0];
  assert.equal(w.items.find((t) => t.name === "older").tokens, 125);
  assert.deepEqual(w.items.find((t) => t.name === "older").agents, [
    { name: "Orion", state: "closed", tokens: 20 },
    { name: "子智能体 2", state: "open", tokens: 5 },
  ]);
  assert.equal(w.items.find((t) => t.name === "newer").agents, undefined);
  assert.equal(w.tokens, 125);
  assert.equal(projects[1].tokens, 125);
});

test("今日用量跨午夜按差值计算，去重并只用近 30 秒输出计算速率", async (t) => {
  const { tokenMeter } = await import("./overview.mjs");
  const { mkdtempSync, writeFileSync, appendFileSync, rmSync } = await import(
    "node:fs"
  );
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/meter-");
  t.after(() => rmSync(dir, { recursive: true }));
  const path = dir + "/session.jsonl",
    midnight = new Date(2026, 11, 22).getTime();
  const event = (ms, total, output) =>
    JSON.stringify({
      timestamp: new Date(midnight + ms).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: total, output_tokens: output },
        },
      },
    }) + "\n";
  writeFileSync(
    path,
    event(-1000, 200, 10) + event(1000, 500, 30) + event(40000, 800, 90),
  );
  const meter = tokenMeter(dir),
    row = { thread: "a", path, updated: midnight / 1000 + 40 };
  assert.deepEqual(await meter([row, row], midnight + 41000), {
    today: 600,
    parts: [{ provider: "Codex", model: "未知模型", tokens: 600 }],
    speed: 2,
    missing: 0,
  });
  appendFileSync(path, event(42000, 900, 120));
  assert.deepEqual(await meter([row], midnight + 43000), {
    today: 700,
    parts: [{ provider: "Codex", model: "未知模型", tokens: 700 }],
    speed: 3,
    missing: 0,
  });
  assert.equal((await meter([row], midnight + 80000)).speed, 0);
  assert.deepEqual(
    await meter(
      [row, { ...row, thread: "b", path: dir + "/missing.jsonl" }],
      midnight + 81000,
    ),
    {
      today: 700,
      parts: [{ provider: "Codex", model: "未知模型", tokens: 700 }],
      speed: 0,
      missing: 1,
    },
  );
  assert.equal((await meter([row], midnight + 86400000)).today, 0);
});

test("AI 响应跟随当前标签，关闭所有对话后清除关联", async () => {
  const { call, tabs } = fixture();
  const read = makeReader(call, Date.now, null, null, null, (targets) =>
    targets.find((t) => t.row.active)?.session);
  assert.equal((await read()).response, "older");
  tabs.shift();
  tabs[0].chatStatus.state = "working";
  assert.equal((await read()).response, "newer");
  tabs.pop();
  assert.equal((await read()).response, undefined);
});

test("DSH 多帧、嵌套子会话和编排 Worker 按模型汇总，重复关联只计一次", async (t) => {
  const { dshReader } = await import("./dsh.mjs");
  const { usageTracker } = await import("./usage.mjs");
  const { tokenMeter } = await import("./overview.mjs");
  const fs = await import("node:fs");
  const { zstdCompressSync } = await import("node:zlib");
  const root = fs.mkdtempSync(
    (await import("node:os")).tmpdir() + "/rail-dsh-",
  );
  t.after(() => fs.rmSync(root, { recursive: true }));
  const day = new Date(2026, 11, 22).getTime();
  const frame = (...events) =>
    zstdCompressSync(
      Buffer.from(events.map((e) => JSON.stringify(e) + "\n").join("")),
    );
  const event = (n, time = day) => ({
    type: "assistant/message",
    time,
    data: {
      usage: { totalTokens: n },
      stream: { chunk: { usage: { totalTokens: n } } },
    },
  });
  function session(id, parentSession, ...events) {
    const dir = root + "/project/" + id;
    fs.mkdirSync(dir, { recursive: true });
    const file = dir + "/session.v4.jsonl.zstd";
    fs.writeFileSync(
      file,
      Buffer.concat([
        frame({ type: "session", id, parentSession }),
        frame(...events),
      ]),
    );
    return file;
  }
  const path = session(
    "one",
    null,
    { type: "request/context", data: { model: "flash" } },
    event(50, day - 1),
    event(10),
  );
  session("two", "session-one", event(20));
  session("other", null, event(999));
  const link = {
    session: "worker",
    workspace: "w",
    coordinator: "parent",
    id: "one",
  };
  const read = dshReader(async () => [link, link], root);
  const first = await read(day);
  assert.equal(first.missing, 0);
  assert.equal(first.rows.length, 2);
  fs.appendFileSync(path, frame(event(5)));
  assert.equal(await read(day + 2000), first);
  const { rows } = await read(day + 31000);
  const today = await tokenMeter()([...rows, ...rows], day + 31000);
  assert.equal(today.today, 35);
  assert.equal(today.speed, 0);
  assert.equal(today.parts.find((x) => x.model === "未知模型").tokens, 20);
  const parent = {},
    worker = {},
    w = { key: "w", items: [parent, worker] },
    project = { items: [w] };
  const codex = {
    thread: "one",
    session: "parent",
    workspace: "w",
    tokens: 100,
  };
  let saved = [codex];
  const update = usageTracker(
    {
      get: async () => saved,
      set: async (_, value) => {
        saved = JSON.parse(JSON.stringify(value));
      },
    },
    async () => [...rows, { ...codex, model: "gpt" }],
  );
  assert.equal(
    await update(
      [project],
      new Map([
        [parent, "parent"],
        [worker, "worker"],
      ]),
    ),
    "",
  );
  assert.equal(worker.tokens, 85);
  for (const item of [parent, w, project]) {
    assert.equal(item.tokens, 185);
    assert.equal(
      item.parts.reduce((n, x) => n + x.tokens, 0),
      185,
    );
    assert.equal(item.parts.find((x) => x.model === "gpt").tokens, 100);
  }
  assert.equal(saved.length, 3);
  assert.equal(
    (await tokenMeter()((await read(day + 86400000)).rows, day + 86400000))
      .today,
    0,
  );
});

test("Bot 跨工作区平铺排序，只汇总打开的对话并保留子智能体", async () => {
  const { call, tabs } = fixture();
  const read = makeReader(
    async (method, params) => {
      if (method === "worktree.ps")
        return {
          worktrees: [
            {
              repoId: "absent",
              worktreeId: "folder:a",
              bot: "A",
              botHome: true,
              agents: [],
            },
            { repoId: "p", worktreeId: "b", bot: "B", agents: [] },
            { repoId: "p", worktreeId: "regular", agents: [] },
          ],
        };
      if (method === "session.tabs.listAll")
        return {
          snapshots: [
            { worktree: "folder:a", tabs: tabs.slice(0, 1) },
            { worktree: "b", tabs: tabs.slice(1) },
          ],
        };
      return call(method, params);
    },
    Date.now,
    { get: async () => [], set: async () => {} },
    async () => [
      { workspace: "folder:a", session: "older", thread: "1", tokens: 10 },
      {
        workspace: "folder:a",
        session: "older",
        thread: "2",
        tokens: 5,
        state: "open",
        nickname: "子任务",
      },
      {
        workspace: "b",
        session: "newer",
        thread: "3",
        tokens: 20,
        coordinator: "older",
      },
      { workspace: "b", session: "closed", thread: "4", tokens: 90 },
    ],
  );
  const { projects, bots } = await read();
  assert.deepEqual(
    projects[1].items.map((w) => w.key),
    ["regular"],
  );
  assert.deepEqual(
    bots.items.map((t) => t.bot),
    ["B", "A"],
  );
  assert.equal(bots.items[1].agents[0].name, "子任务");
  assert.equal(bots.tokens, 35);
  tabs.length = 0;
  assert.deepEqual((await read()).bots.items, []);
});

const devRail = {
  pluginKey: "local.project-rail", publisher: "local", isDev: true,
  status: "running", panels: [{ id: "rail" }],
};

test("恢复侧栏按运行实例区分开发版和 GitHub 安装版", () => {
  const installed = {
    ...devRail, pluginKey: "uigdwunm.project-rail", publisher: "uigdwunm", isDev: false,
  };
  const dir = "/Orca/plugins/uigdwunm.project-rail/" + "a".repeat(64);
  const both = [installed, devRail];
  assert.equal(railPluginKey([installed], dir), installed.pluginKey);
  assert.equal(railPluginKey(both, dir), installed.pluginKey);
  assert.equal(railPluginKey(both, "/repo/.orca/dev"), devRail.pluginKey);
  assert.throws(() => railPluginKey([devRail], dir));
  assert.throws(() => railPluginKey([installed, installed], dir));
  assert.throws(() => railPluginKey([{ ...installed, panels: [] }], dir));
  assert.throws(() => railPluginKey([{ ...installed, status: "idle" }], dir));
});

test("Bot 标签按所属工作区切换并直接关闭目标", async () => {
  const { call, tabs, writes } = fixture();
  const handlers = {};
  let activeTabId = tabs[0].id;
  let isActive = false;
  const restored = [];
  let verified = false;
  register(
    { panels: { handle: (k, v) => (handlers[k] = v) } },
    async (method, params) => {
      if (method === "plugins.list") return [devRail];
      if (method === "plugins.open") {
        assert.ok(verified);
        restored.push(params);
        return { kind: "panel", ...params };
      }
      if (method === "bots.list")
        return { bots: [{ id: "owner", folderWorkspaceId: "a" }] };
      if (method === "bots.chats.open") {
        assert.deepEqual(params, {
          bot: "owner",
          chatId: tabs[1].sessionId,
          focus: true,
        });
        isActive = true;
        activeTabId = tabs[1].id;
        return { focused: true };
      }
      const data = await call(method, params);
      if (method === "worktree.ps")
        Object.assign(data.worktrees[0], {
          bot: "A",
          worktreeId: "folder:a",
          isActive,
        });
      if (method === "session.tabs.listAll") {
        Object.assign(data.snapshots[0], { worktree: "folder:a", activeTabId });
        verified = isActive && activeTabId === tabs[1]?.id;
      }
      return data;
    },
  );
  const { bots } = await handlers.snapshot();
  const target = { project: bots.key, workspace: "folder:a", tab: tabs[1].id };
  assert.equal((await handlers.action({ ...target, op: "select" })).ok, true);
  assert.equal(activeTabId, target.tab);
  assert.deepEqual(restored, [{ pluginKey: "local.project-rail", panelId: "rail" }]);
  assert.equal(
    (
      await handlers.action({
        ...target,
        op: "close",
        workspace: "other",
      })
    ).ok,
    false,
  );
  assert.equal(writes.length, 0);
  assert.deepEqual(await handlers.action({ ...target, op: "close" }), {
    ok: true,
    closedSession: "newer",
  });
  assert.equal(writes[0].worktree, "id:folder:a");
  assert.equal(restored.length, 1);
});

test("临时异常重试成功，诊断只保存来源和错误码等元数据", async () => {
  const { usageTracker } = await import("./usage.mjs");
  const saved = {};
  let attempts = 0;
  const update = usageTracker(
    {
      get: async (k) => saved[k],
      set: async (k, v) => {
        saved[k] = v;
      },
    },
    async () => {
      if (++attempts === 1)
        throw Object.assign(Error("private"), { code: "EBUSY" });
      return [{ session: "s", thread: "t", workspace: "w", tokens: 42 }];
    },
  );
  const chat = {};
  assert.equal(await update([], new Map([[chat, "s"]])), "");
  assert.equal(chat.tokens, 42);
  assert.equal(saved.tokenError.code, "EBUSY");
  assert.equal(saved.tokenError.source, "usage");
  assert.doesNotMatch(JSON.stringify(saved.tokenError), /private/);
});

test("DSH 读取出错后可立即重试，成功后继续缓存", async () => {
  const { dshReader } = await import("./dsh.mjs");
  let calls = 0;
  const read = dshReader(async () => {
    if (++calls === 1) throw Error("offline");
    return [];
  });
  assert.equal((await read()).missing, 1);
  assert.equal((await read()).missing, 0);
  await read();
  assert.equal(calls, 2);
});

test("今日用量在来源缺失时保留上次采样，恢复后清除告警，跨日不沿用", async () => {
  const { todayReader } = await import("./overview.mjs");
  const now = new Date(2026, 2, 15, 12).getTime();
  let missing = 0,
    total = 120,
    diagnostic;
  const read = todayReader(
    async () => ({
      rows: [{ provider: "DSH", thread: "one", today: total }],
      missing,
      failure: missing ? { source: "codex-db", error: { code: 5 } } : undefined,
    }),
    {
      set: async (_, entry) => {
        diagnostic = entry;
      },
    },
  );
  assert.equal((await read(now)).today, 120);
  missing = 1;
  total = 10;
  const stale = await read(now);
  assert.equal(stale.missing, 0);
  assert.equal(stale.today, 120);
  assert.equal(diagnostic.source, "codex-db");
  assert.equal((await read(now)).missing, 1);
  missing = 0;
  assert.equal((await read(now)).missing, 0);
  missing = 1;
  assert.equal(await read(now + 86400000), null);
});

test("原生确认取消关闭时静默保留标签，其他关闭错误仍提示", async () => {
  const { call, tabs } = fixture();
  const handlers = {};
  const canceled = "session_tab_close_canceled";
  let error = Object.assign(Error(canceled), { code: "internal_error" });
  let attempts = 0;
  register(
    { panels: { handle: (k, v) => (handlers[k] = v) } },
    async (method, params) => {
      if (method !== "session.tabs.close") return call(method, params);
      attempts++;
      throw error;
    },
  );
  await handlers.snapshot();
  const close = () =>
    handlers.action({
      op: "close",
      project: "p",
      workspace: "w",
      tab: tabs[0].id,
    });
  assert.deepEqual(await close(), { ok: true, canceled: true });
  error = Object.assign(Error("Canceled"), { code: canceled });
  assert.deepEqual(await close(), { ok: true, canceled: true });
  assert.equal(attempts, 2);
  error = Object.assign(Error("Denied"), { code: "forbidden" });
  assert.match((await close()).error, /forbidden/);
});

test("项目最近关闭按检测时间倒序，重启可恢复指定对话，拒绝跨项目和失效记录", async () => {
  const { call, tabs } = fixture();
  const original = [...tabs],
    saved = {},
    reveals = [];
  let denied = true,
    active = false;
  function start() {
    const handlers = {};
    register(
      {
        panels: { handle: (key, fn) => (handlers[key] = fn) },
        storage: {
          get: async (key) => saved[key],
          set: async (key, value) => {
            saved[key] = structuredClone(value);
          },
        },
      },
      async (method, params) => {
        if (method === "agentSession.reveal") {
          reveals.push(params.sessionId);
          if (denied) return { ok: false };
          tabs.push(original.find((t) => t.sessionId === params.sessionId));
          return {
            ok: true,
            sessionId: params.sessionId,
            workspaceId: "w",
            readable: true,
          };
        }
        if (method === "worktree.ps")
          return {
            worktrees: [
              { repoId: "p", worktreeId: "w", agents: [], isActive: active },
            ],
          };
        if (method === "worktree.activate") {
          assert.equal(params.worktree, "id:w");
          active = true;
          return { activated: true, hostWindow: "existing" };
        }
        if (method === "session.tabs.activate") {
          assert.equal(active, true);
          assert.equal(params.tabId, original[0].id);
          return {};
        }
        return call(method, params);
      },
      async () => [],
    );
    return handlers;
  }
  let h = start();
  const history = async () =>
    (await h.snapshot()).projects
      .find((p) => p.key === "p")
      .recent.map((t) => t.name);
  assert.deepEqual(await history(), []);
  tabs.shift();
  assert.deepEqual(await history(), ["older"]);
  assert.equal(
    (
      await h.action({
        op: "close",
        project: "p",
        workspace: "w",
        tab: tabs[0].id,
      })
    ).ok,
    true,
  );
  assert.deepEqual(await history(), ["newer", "older"]);
  h = start();
  assert.deepEqual(await history(), ["newer", "older"]);
  const action = {
    op: "restore",
    project: "p",
    workspace: "w",
    session: "older",
  };
  assert.equal((await h.action({ ...action, project: "empty" })).ok, false);
  assert.equal((await h.action({ ...action, session: "unknown" })).ok, false);
  assert.deepEqual(reveals, []);
  assert.equal((await h.action(action)).ok, false);
  assert.deepEqual(await history(), ["newer", "older"]);
  denied = false;
  assert.equal((await h.action(action)).ok, true);
  assert.equal(active, true);
  assert.deepEqual(await history(), ["newer"]);
  assert.deepEqual(reveals, ["older", "older"]);
  tabs.push(original[1]);
  assert.deepEqual(await history(), []);
});

test("每个项目独立保留 30 条，移除工作区不计为关闭，存储失败后重试", async () => {
  const { recentHistory } = await import("./recent.mjs");
  let saved,
    fail = true;
  const track = recentHistory({
    get: async () => [],
    set: async (_, rows) => {
      if (fail) throw Error("offline");
      saved = structuredClone(rows);
    },
  });
  const a = { key: "A", items: [{ key: "wa", items: [] }] };
  const b = { key: "B", items: [{ key: "wb", items: [] }] };
  const removed = {
    key: "R",
    items: [{ key: "wr", items: [{ name: "removed" }] }],
  };
  const sessions = new Map([[removed.items[0].items[0], "removed"]]);
  for (const p of [a, b])
    for (let i = 0; i < 31; i++) {
      const tab = { name: p.key + i };
      sessions.set(tab, tab.name);
      p.items[0].items.push(tab);
    }
  await track([a, b, removed], sessions);
  a.items[0].items.shift();
  await assert.rejects(track([a, b], sessions), /offline/);
  fail = false;
  await track([a, b], sessions);
  assert.deepEqual(
    saved.map((t) => t.session),
    ["A0"],
  );
  for (let i = 0; i < 31; i++) {
    a.items[0].items.shift();
    b.items[0].items.shift();
    await track([a, b], sessions);
  }
  for (const p of [a, b]) {
    assert.deepEqual(
      p.recent.map((t) => t.session),
      Array.from({ length: 30 }, (_, i) => p.key + (30 - i)),
    );
  }
  assert.equal(saved.length, 60);
});

test("Bots 合并不同机器人的关闭记录，关闭最后一条后仍能恢复原会话", async () => {
  const { call, tabs } = fixture();
  const saved = {},
    handlers = {},
    opened = [];
  const frames = tabs.map((t, i) => ({
    worktree: i ? "git:b" : "folder:a",
    tabs: [t],
  }));
  let active,
    denied = true;
  register(
    {
      panels: { handle: (key, fn) => (handlers[key] = fn) },
      storage: {
        get: (key) => saved[key],
        set: (key, value) => (saved[key] = structuredClone(value)),
      },
    },
    async (method, params) => {
      if (method === "worktree.ps")
        return {
          worktrees: frames.map((f, i) => ({
            worktreeId: f.worktree,
            repoId: "p",
            bot: i ? "周报" : "日报",
            agents: [],
            isActive: f.worktree === active,
          })),
        };
      if (method === "session.tabs.listAll") return { snapshots: frames };
      if (method === "bots.list")
        return { bots: [{ id: "owner", folderWorkspaceId: "a" }] };
      if (method === "bots.chats.open") {
        opened.push(params);
        if (denied) return { focused: false };
        active = "folder:a";
        frames[0].tabs = [{ ...tabs[0], id: "restored" }];
        frames[0].activeTabId = "restored";
        return { focused: true, sessionId: "older" };
      }
      if (method === "agentSession.reveal") {
        assert.equal(params.sessionId, "newer");
        active = "git:b";
        frames[1].tabs = [tabs[1]];
        return { ok: true, sessionId: "newer", workspaceId: active };
      }
      if (method === "session.tabs.activate") {
        frames[1].activeTabId = params.tabId;
        return {};
      }
      if (method === "plugins.list") return [devRail];
      if (method === "plugins.open") return {};
      return call(method, params);
    },
    async () => [],
  );
  await handlers.snapshot();
  frames[0].tabs = [];
  await handlers.snapshot();
  frames[1].tabs = [];
  const { bots, projects } = await handlers.snapshot();
  assert.equal(bots.items.length, 0);
  assert.deepEqual(
    bots.recent.map((r) => [r.name, r.bot]),
    [
      ["newer", "周报"],
      ["older", "日报"],
    ],
  );
  assert.ok(projects.every((p) => !p.recent.length));
  const restore = {
    op: "restore",
    project: "bots",
    workspace: "folder:a",
    session: "older",
  };
  assert.equal(
    (await handlers.action({ ...restore, session: "newer" })).ok,
    false,
  );
  assert.equal(opened.length, 0);
  assert.equal((await handlers.action(restore)).ok, false);
  assert.equal((await handlers.snapshot()).bots.recent.length, 2);
  denied = false;
  assert.equal((await handlers.action(restore)).ok, true);
  assert.deepEqual(opened.at(-1), {
    bot: "owner",
    chatId: "older",
    focus: true,
  });
  assert.deepEqual(
    (await handlers.snapshot()).bots.recent.map((t) => t.bot),
    ["周报"],
  );
  assert.equal(
    (
      await handlers.action({
        ...restore,
        workspace: "git:b",
        session: "newer",
      })
    ).ok,
    true,
  );
  assert.deepEqual((await handlers.snapshot()).bots.recent, []);
});

test("最近关闭保留完整长标题，重载后仍可区分末尾内容", async () => {
  const { recentHistory } = await import("./recent.mjs");
  let saved;
  const storage = {
    get: () => saved,
    set: (_, rows) => { saved = structuredClone(rows); },
  };
  const track = recentHistory(storage);
  const tab = { name: "项目".repeat(128) + "日报 📊" };
  const workspace = { key: "w", items: [tab] };
  const project = { key: "p", items: [workspace] };
  await track([project], new Map([[tab, "s"]]));
  workspace.items = [];
  await track([project], new Map());
  await recentHistory(storage)([project], new Map());
  assert.equal(project.recent[0].name, tab.name);
});

function navigationFixture(count, loadTasks, loadUsage, storage) {
  const { tabs, call } = fixture();
  tabs.splice(0, tabs.length, ...Array.from({ length: count }, (_, i) => ({
    ...tabs[0], id: String(i), sessionId: String(i),
  })));
  let active = "0", fail = false;
  const handlers = {}, activations = [], posts = [];
  const handle = (key, fn) => (handlers[key] = fn);
  register({
    panels: { handle, post: (...args) => posts.push(args) },
    commands: { register: handle },
    storage: storage ?? (loadUsage && { get() {}, set() {} }),
  }, async (method, params) => {
    if (method === "session.tabs.listAll")
      return { snapshots: [{ worktree: "w", activeTabId: active, tabs }] };
    if (method === "session.tabs.activate") {
      if (fail) throw Error("模拟切换失败");
      active = params.tabId;
      activations.push(active);
      return {};
    }
    if (method === "agentSession.conversationOutline")
      return { humanMessagesOnly: true, entries: [] };
    return call(method, params);
  }, loadUsage, loadTasks);
  return { handlers, tabs, activations, posts,
    focus(id) { active = String(id); },
    setFailure(value) { fail = value; },
  };
}

test("布局未读完时前进和后退直接按默认顺序导航", async () => {
  const pending = Promise.withResolvers();
  const { handlers, activations } = navigationFixture(2, undefined, async () => [], {
    get: () => pending.promise, set() {},
  });
  try {
    assert.equal(await handlers.nextUnread(), "已切换对话");
    assert.equal(await handlers.previousChat(), "已切换对话");
    assert.deepEqual(activations, ["1", "0"]);
  } finally {
    pending.resolve();
  }
});

test("取消排队的回退和正在读数据的前进后，不切换、不通知面板", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let blocked = false;
  const { handlers, activations, posts, focus } = navigationFixture(3, async () => {
    if (blocked) {
      entered.resolve();
      await release.promise;
    }
  });
  await handlers.snapshot();
  focus(1);
  await handlers.snapshot();
  blocked = true;
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const next = handlers.nextUnread({}, context);
  await entered.promise;
  const back = handlers.previousChat({}, context);
  controller.abort();
  release.resolve();
  await Promise.allSettled([next, back]);
  await handlers.snapshot(); // drain the serial queue
  assert.deepEqual(activations, []);
  assert.deepEqual(posts, []);
  await handlers.previousChat();
  assert.deepEqual(activations, ["0"]);
});

test("目标标签复核时取消，不再发出激活请求", async () => {
  const { call } = fixture();
  const controller = new AbortController();
  const commands = {}, writes = [];
  let checks = 0;
  register({
    panels: { handle() {} },
    commands: { register: (name, fn) => commands[name] = fn },
  }, async (method, args) => {
    if (method === "session.tabs.listAll" && ++checks === 2) controller.abort();
    if (method.endsWith(".activate")) writes.push(method);
    return call(method, args);
  });
  assert.equal(await commands.nextUnread({}, { signal: controller.signal }), "已取消切换");
  await commands.previousChat();
  assert.deepEqual(writes, []);
});

test("快捷键期限包含排队时间，超时后即使查询返回也不补跳", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { handlers, activations, posts } = navigationFixture(2, async () => {
    entered.resolve();
    await release.promise;
  });
  const snapshot = handlers.snapshot();
  await entered.promise;
  const command = handlers.nextUnread();
  t.mock.timers.tick(1900);
  try {
    assert.equal(await Promise.race([command, new Promise(resolve => setImmediate(resolve))]), "对话切换超时");
  } finally {
    release.resolve();
    await snapshot;
  }
  await handlers.snapshot();
  assert.deepEqual(activations, []);
  assert.deepEqual(posts, []);
});

test("快照仍在统计用量时，快捷键可完成切换", { timeout: 3000 }, async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { handlers, activations } = navigationFixture(2, undefined, async () => {
    entered.resolve();
    await release.promise;
    return [];
  });
  const snapshot = handlers.snapshot();
  await entered.promise;
  try {
    assert.equal(await handlers.nextUnread(), "已切换对话");
    assert.deepEqual(activations, ["1"]);
  } finally {
    release.resolve();
    await snapshot;
  }
});

test("快捷键只在切换成功后通知侧栏定位对话，回退同样通知", async () => {
  const { handlers, posts, tabs, setFailure } = navigationFixture(2);
  setFailure(true);
  await assert.rejects(handlers.nextUnread(), /模拟切换失败/);
  setFailure(false);
  await handlers.nextUnread();
  await handlers.previousChat();
  tabs.pop();
  await handlers.nextUnread();
  assert.deepEqual(posts, [
    ["revealChat", { project: "p", workspace: "w", tab: "1" }],
    ["revealChat", { project: "p", workspace: "w", tab: "0" }],
  ]);
});

test("后台未读可以快捷跳转，已读后只保留后台状态", async () => {
  const { handlers, tabs, activations, focus } = navigationFixture(2);
  tabs[1].chatStatus = {
    state: "working", workingMode: "monitoring",
    mainAgent: { state: "done", stateStartedAt: 40 },
  };
  await handlers.nextUnread();
  assert.deepEqual(activations, ["1"]);
  focus(0);
  tabs[1].chatStatus.mainAgent.stateStartedAt = 0;
  assert.equal(await handlers.nextUnread(), "没有可切换的对话");
});

test("后台监控优先采用原生未读标记，缺失时按主对话完成时间判断", async () => {
  const { tabs, call } = fixture();
  tabs[1].chatStatus = {
    state: "working", workingMode: "monitoring", updatedAt: 100,
    mainAgent: { state: "done", stateStartedAt: 40 },
  };
  const agent = { paneKey: "structured-agent-session-newer:0", activity: { unread: true } };
  const read = makeReader(async (method, params) => {
    const result = await call(method, params);
    if (method === "worktree.ps") result.worktrees[0].agents = [agent];
    if (method === "ui.get") result.ui.acknowledgedAgentsByPaneKey = { [agent.paneKey]: 50 };
    return result;
  });
  const row = async () => (await read()).projects[1].items[0].items[0];
  assert.equal((await row()).unread, true);
  agent.activity.unread = false;
  assert.equal((await row()).unread, false);
  assert.equal((await row()).state, "monitoring");
  delete agent.activity.unread;
  assert.equal((await row()).unread, false);
  tabs[1].chatStatus.mainAgent.stateStartedAt = 60;
  assert.equal((await row()).unread, true);
});

test("每次重选最早等待的对话，允许立即切回，处理后再选未读和运行中", async () => {
  const { handlers, tabs, activations } = navigationFixture(7);
  const status = (state, stateStartedAt) => ({
    state, mainAgent: { state, stateStartedAt }, updatedAt: 1000 - stateStartedAt,
  });
  tabs[0].chatStatus = status("idle", 1);
  tabs[1].chatStatus = status("working", 20);
  tabs[2].chatStatus = status("done", 40);
  tabs[3].chatStatus = status("permission", 60);
  tabs[4].chatStatus = status("blocked", 50);
  tabs[5].chatStatus = status("done", 30);
  tabs[6].chatStatus = { state: "working", stateStartedAt: 10 };
  await handlers.nextUnread();
  await handlers.nextUnread();
  await handlers.nextUnread();
  assert.deepEqual(activations, ["4", "3", "4"]);
  tabs[3].chatStatus = status("working", 70);
  tabs[4].chatStatus = status("working", 80);
  await handlers.nextUnread();
  tabs[5].chatStatus = status("done", 0);
  await handlers.nextUnread();
  tabs[2].chatStatus = status("done", 0);
  await handlers.nextUnread();
  assert.deepEqual(activations, ["4", "3", "4", "5", "2", "6"]);
});

test("完成未读按顺序循环，连续回退跳过关闭项，失败保留历史", async () => {
  const { handlers, tabs, activations, focus, setFailure } = navigationFixture(5);
  tabs[1].chatStatus = { state: "working" };
  tabs[2].chatStatus = { state: "done", mainAgent: { stateStartedAt: 0 } };
  focus(4);
  await Promise.all([handlers.nextUnread(), handlers.nextUnread()]);
  assert.deepEqual(activations, ["0", "3"]);
  setFailure(true);
  await assert.rejects(handlers.previousChat(), /模拟切换失败/);
  setFailure(false);
  tabs.shift();
  await handlers.previousChat();
  assert.equal(await handlers.previousChat(), "没有可返回的对话");
  tabs[2].chatStatus = { state: "failed" };
  tabs[0].chatStatus = { state: "interrupted" };
  assert.equal(await handlers.nextUnread(), "没有可切换的对话");
  assert.deepEqual(activations, ["0", "3", "4"]);
});

test("观察到的手动切换只保留最近 20 步，回退不产生新的前进记录", async () => {
  const { handlers, focus, activations } = navigationFixture(22);
  for (let i = 0; i < 22; i++) {
    focus(i);
    await handlers.snapshot();
  }
  for (let i = 0; i < 20; i++) await handlers.previousChat();
  assert.deepEqual(activations, Array.from({ length: 20 }, (_, i) => String(20 - i)));
  assert.equal(await handlers.previousChat(), "没有可返回的对话");
});

test("贴边按原顺序为上下两组留位，滚回原位解除，窄视口限制堆叠高度", () => {
  const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
  const script = html.split("<script>")[1].split("</script>")[0];
  const ranges = runInNewContext(script.replace("void init();", "edgeRanges;"), {
    document: { querySelector: () => ({ style: { setProperty() {} } }), addEventListener() {} },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
  });
  const layout = (positions, bottom = 500) => {
    const rows = positions.map(top => ({ top, bottom: top + 52, height: 52 }));
    return { ...ranges(rows, 80, bottom) };
  };
  assert.deepEqual(layout([20, 100, 230, 430, 580]), { first: 2, last: 3, cap: 104 });
  assert.deepEqual(layout([80, 200, 448]), { first: 0, last: 3, cap: 104 });
  assert.deepEqual(layout([-90, -40, 160, 280, 340], 290),
    { first: 2, last: 3, cap: 52 });
  assert.deepEqual(layout([10, 112, 416, 510]), { first: 2, last: 2, cap: 104 });
  assert.deepEqual(layout([10, 132, 396, 510]), { first: 1, last: 3, cap: 104 });
  assert.deepEqual(layout([10, 65, 120, 175, 300], 800), { first: 4, last: 5, cap: 156 });
  assert.deepEqual(layout([10, 120], 80), { first: 0, last: 2, cap: 0 });
});

test("独立派发未结束时主对话保留未读但按运行展示，结束后恢复原生状态", async () => {
  const { call, tabs } = fixture();
  let counts = new Map([["newer", 3]]);
  const read = makeReader(call, Date.now, null, null, null, null, async () => ({ counts }));
  const rows = async () => (await read()).projects[1].items[0].items;
  const [parent, other] = await rows();
  assert.equal(parent.state, "run");
  assert.equal(parent.activeTasks, 3);
  assert.equal(parent.unread, true);
  assert.equal(other.state, "new");
  for (const [state, expected] of [["waiting", "wait"], ["failed", "fail"], ["working", "run"]]) {
    tabs[1].chatStatus.state = state;
    const [row] = await rows();
    assert.equal(row.state, expected);
    assert.equal(row.activeTasks, undefined);
  }
  tabs[1].chatStatus.state = "done";
  tabs[1].chatStatus.mainAgent.stateStartedAt = 0;
  assert.equal((await rows())[0].unread, false);
  assert.equal((await rows())[0].state, "run");
  counts = new Map();
  assert.equal((await rows())[0].state, "read");
  tabs[1].chatStatus.mainAgent.stateStartedAt = 40;
  assert.equal((await rows())[0].state, "new");
});

test("快捷键优先完成未读，再选仍有派发任务的对话", async () => {
  const { handlers, activations } = navigationFixture(3, async () => ({ counts: new Map([["1", 2]]) }));
  await handlers.nextUnread();
  assert.deepEqual(activations, ["2"]);
});

test("派发统计只计同一主对话尚未结束的不同任务", async (t) => {
  const { readDispatches } = await import("./worker.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/rail-tasks-");
  t.after(() => rmSync(dir, { recursive: true }));
  const db = dir + "/orchestration.db";
  execFileSync("/usr/bin/sqlite3", [db, `
    CREATE TABLE dispatch_contexts(creator_orca_session_id, task_id, status, completed_at, assignee_orca_session_id);
    INSERT INTO dispatch_contexts VALUES
      ('parent',1,'dispatched',NULL,'worker'), ('parent',1,'dispatched',NULL,NULL),
      ('parent',2,'completed',1,'finished'), ('parent',3,'failed',NULL,'failed'),
      ('parent',4,'dispatched',NULL,NULL), ('other',5,'dispatched',NULL,'worker'),
      (NULL,6,'dispatched',NULL,'orphan'), ('parent',7,'dispatched',1,NULL);`]);
  assert.deepEqual(await readDispatches(db), {
    counts: new Map([["parent", 2], ["other", 1]]),
    parents: new Map([["worker", "other"], ["finished", "parent"], ["failed", "parent"]]),
  });
});

test("派发对话不提示未读、不进入响应监测，保留工作树和主对话名称", async () => {
  const { tabs, call } = fixture();
  const tasks = { counts: new Map(), parents: new Map([["newer", "older"]]) };
  let targets;
  const read = makeReader(call, Date.now, null, null, null,
    async rows => { targets = rows.map(r => r.session); }, async () => tasks);
  for (const [state, expected] of [["done", "read"], ["working", "run"], ["waiting", "wait"],
    ["failed", "fail"], ["monitoring", "monitoring"]]) {
    tabs[1].chatStatus.state = state;
    const workspace = (await read()).projects[1].items[0];
    assert.equal(workspace.key, "w");
    const [child, parent] = workspace.items;
    assert.equal(child.taskParent, "older");
    assert.equal(child.unread, false);
    assert.equal(child.state, expected);
    assert.equal(parent.state, "new");
    assert.deepEqual(targets, ["older"]);
  }
});

test("快捷键跳过所有派发对话，包括等待确认和运行中的子任务", async () => {
  const { handlers, tabs } = navigationFixture(4, async () => ({
    counts: new Map(), parents: new Map([["1", "0"], ["2", "0"], ["3", "0"]]),
  }));
  tabs[1].chatStatus = { state: "waiting" };
  tabs[2].chatStatus = { state: "working" };
  assert.equal(await handlers.nextUnread(), "没有可切换的对话");
});

test("工作区和对话默认留三项，保留选中、运行、未读和待处理项，按原顺序补位", () => {
  const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
  const script = html.split("<script>")[1].split("</script>")[0];
  const compact = runInNewContext(script.replace("void init();",
    "(items, selected) => { active = selected; return compactItems(items); };"), {
    document: { querySelector: () => ({ style: { setProperty() {} } }), addEventListener() {} },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
  });
  const rows = ["idle", "read", "read", "read", "run", "new", "wait", "fail", "monitoring"]
    .map((state, id) => ({ state, id }));
  const ids = (items, selected) => compact(items, selected).map(item => item.id);
  assert.deepEqual(ids(rows.slice(0, 3)), [0, 1, 2]);
  assert.deepEqual(ids(rows.slice(0, 4)), [0, 1, 2]);
  assert.deepEqual(ids(rows.slice(0, 5)), [0, 1, 4]);
  assert.deepEqual(ids(rows, rows[3]), [3, 4, 5, 6, 7, 8]);
  const groups = rows.map(row => ({ id: row.id, items: [row] }));
  groups[2].active = true;
  assert.deepEqual(ids(groups, rows[3]), [2, 3, 4, 5, 6, 7, 8]);
  rows[1].state = "run";
  assert.deepEqual(ids(groups), [1, 2, 4, 5, 6, 7, 8]);
});

test("选中的紧凑行滚出上下边界时贴边，滚回或取消选中后归位", () => {
  const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
  const script = html.split("<script>")[1].split("</script>")[0];
  const container = () => ({
    children: [],
    style: { setProperty() {} },
    insertBefore(entry) {
      entry.parentNode.children = [];
      this.children.push(entry);
      entry.parentNode = this;
    },
  });
  let top = 20, selected = true;
  const slot = container();
  slot.isConnected = true;
  slot.entry = { parentNode: slot };
  slot.children.push(slot.entry);
  slot.getBoundingClientRect = () => ({ top, bottom: top + 36 });
  const upper = container(), lower = container();
  const tree = {
    children: [],
    querySelectorAll: selector => selected && selector.includes(".selected") ? [slot] : [],
  };
  const elements = { "#tree": tree, "#upper": upper, "#lower": lower,
    ".rail-top": { getBoundingClientRect: () => ({ bottom: 80 }) } };
  const { render, syncEdges } = runInNewContext(script.replace("void init();",
    "({render, syncEdges});"), {
    document: { querySelector: s => elements[s] ?? {}, addEventListener() {} },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    Node: { TEXT_NODE: 3 }, innerHeight: 500,
  });
  render();
  assert.equal(slot.entry.parentNode, upper);
  top = 200;
  syncEdges();
  assert.equal(slot.entry.parentNode, slot);
  top = 510;
  syncEdges();
  assert.equal(slot.entry.parentNode, lower);
  selected = false;
  render();
  assert.equal(slot.entry.parentNode, slot);
});

test("同名同路径项目按仓库 ID 分组，显示 SSH 和配对主机名，主机故障时保留导航", async () => {
  const repos = [
    { id: "a", connectionId: "dev/1" },
    { id: "b", executionHostId: "runtime:dev" },
    { id: "c" },
  ].map(r => ({ ...r, displayName: "demo", path: "/work/demo" }));
  const call = async method => {
    if (method === "repo.list") return { repos };
    if (method === "worktree.ps") return {
      worktrees: repos.map(r => ({ repoId: r.id, worktreeId: "w" + r.id, agents: [] })),
      hostScope: { omittedHostIds: ["runtime:offline"] },
    };
    if (method === "session.tabs.listAll") return {
      snapshots: repos.map(r => ({
        worktree: "w" + r.id,
        tabs: [{ type: "agent-session", id: r.id, sessionId: "s" + r.id }],
      })),
    };
    throw Error(method);
  };
  let calls = 0, time = 0;
  const read = makeReader(call, () => time, null, null, null, null, null, null, async () => {
    calls++;
    if (calls === 3) throw Error("offline");
    return [
      { kind: "ssh", id: "dev/1", name: "build" },
      { kind: "environment", id: "dev", name: calls === 1 ? "test" : "build" },
    ];
  });
  const { projects, warning, layoutComplete } = await read();
  assert.equal(layoutComplete, false);
  assert.match(warning, /部分主机/);
  assert.deepEqual(projects.map(p => [p.host, p.items[0].items[0].key]), [
    ["build", "a"], ["test", "b"], [undefined, "c"],
  ]);
  await read();
  assert.equal(calls, 1);
  time += 60000;
  const renamed = await read();
  assert.deepEqual(renamed.projects.map(p => p.host), ["build · ssh:dev%2F1", "build · runtime:dev", undefined]);
  time += 60000;
  assert.deepEqual(await read(), renamed);
});

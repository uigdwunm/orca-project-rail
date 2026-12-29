import { test } from "node:test";
import assert from "node:assert/strict";
import { runtime, stateOf, makeReader, register, railPluginKey } from "./worker.mjs";
import { homedir } from "node:os";
import { responseMonitor } from "./response.mjs";
import { usageTracker } from "./usage.mjs";

test("项目列表通过公开 CLI 明确选择本机或配对主机，保留排序、隐藏和主机字段", async () => {
  const repos = [
    { id: "a", displayName: "A", addedAt: 2, hiddenFromSidebar: true, connectionId: "ssh" },
    { id: "b", displayName: "B", addedAt: 1, executionHostId: "runtime:other" },
  ];
  for (const environment of [null, "paired host"]) {
    const call = runtime(environment, async (_, args) => {
      assert.deepEqual(args, ["repo", "list", "--environment", environment ?? "local", "--json"]);
      return { stdout: JSON.stringify({ result: { repos } }) };
    });
    assert.deepEqual(await call("repo.list", {}), { repos });
  }
});

test("项目查询失败或返回无效数据时不以空目录覆盖现有项目", async () => {
  const failure = Error("private stderr");
  const call = runtime(null, async () => { throw failure; });
  await assert.rejects(call("repo.list"), { message: "Orca CLI 读取项目列表失败", cause: failure });
  for (const stdout of ["invalid", "{}", '{"result":{"repos":[null]}}']) {
    await assert.rejects(runtime(null, async () => ({ stdout }))("repo.list"), /Orca CLI/);
  }
});

test("工作区 CLI 保留主机范围、截断标志和窗格状态，导航时重新查询", async () => {
  const result = {
    worktrees: [{
      worktreeId: "w", repoId: "r", isActive: false, isArchived: false,
      agents: [{ paneKey: "pane", activity: { unread: true, sortAt: 42 } }],
    }],
    hostScope: { omittedHostIds: ["runtime:other"] }, truncated: true,
  };
  for (const environment of [null, "server"]) {
    const { signal } = new AbortController();
    const call = runtime(environment, async (_, args, options) => {
      assert.deepEqual(args, ["worktree", "ps", "--environment", environment ?? "local", "--json"]);
      assert.equal(options.signal, signal);
      return { stdout: JSON.stringify({ result }) };
    });
    for (const active of [false, true]) {
      result.worktrees[0].isActive = active;
      assert.deepEqual(await call("worktree.ps", {}, { signal }), result);
    }
  }
});

test("工作区快照无效或查询取消时不返回空快照", async () => {
  for (const result of [null, { worktrees: [null] }, { worktrees: [], hostScope: { omittedHostIds: 1 } }]) {
    const call = runtime(null, async () => ({ stdout: JSON.stringify({ result }) }));
    await assert.rejects(call("worktree.ps"), /工作区快照格式无效/);
  }
  const signal = AbortSignal.abort(Error("导航取消"));
  const call = runtime("server", async () => { throw Error("private stderr"); });
  await assert.rejects(call("worktree.ps", {}, { signal }), /导航取消/);
});

test("公开 CLI 按目标主机查询插件，保留面板和统计命令", async () => {
  const plugins = [{ ...devRail, commands: [{ id: "readRailMetrics" }] }];
  for (const environment of [null, "a/1"]) {
    const call = runtime(environment, async (_, args) => {
      assert.deepEqual(args, ["plugin", "list", "--environment", environment ?? "local", "--json"]);
      return { stdout: JSON.stringify({ result: { plugins } }) };
    });
    const list = await call("plugins.list");
    assert.equal(railPluginKey(list, "/repo/.orca/dev"), devRail.pluginKey);
    assert.deepEqual(list, plugins);
  }
});

test("插件列表允许空数组，拒绝缺失或损坏的 CLI 数据", async () => {
  const read = plugins => runtime(null, async () => ({
    stdout: JSON.stringify({ result: { plugins } }),
  }))("plugins.list");
  assert.deepEqual(await read([]), []);
  for (const value of [undefined, {}, [null], [{ ...devRail, commands: [null] }]])
    await assert.rejects(read(value), /插件列表格式无效/);
});

function nativeAgent(sessionId, sortAt) {
  return { paneKey: "structured-agent-session-" + sessionId + ":0", activity: { sortAt } };
}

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
            { repoId: "p", worktreeId: "w", agents: tabs.map(t => nativeAgent(t.sessionId, times[t.sessionId])), isActive: true },
          ],
        };
      case "chat.inventory":
        return {
          snapshots: [{ worktree: "w", activeTabId: tabs[0]?.id, tabs }],
        };
      case "chat.acknowledgements":
        return new Map();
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
test("主对话结束结果优先于未读与中断标记，保留旧版待确认状态", () => {
  for (const [outcome, expected] of [
    ["failure", "fail"], ["interruption", "interrupted"], ["unconfirmed", "unknownResult"],
    ["cancellation", "cancelled"], ["superseded", "superseded"],
  ]) {
    const status = { state: "done", interrupted: true, mainAgent: { state: "done", outcome } };
    for (const unread of [true, false]) assert.equal(stateOf(status, 0, unread), expected);
  }
  assert.equal(stateOf({ state: "unconfirmed" }), "wait");
  assert.equal(stateOf({ state: "interrupted" }), "interrupted");
  assert.equal(stateOf({ state: "done", interrupted: true }), "interrupted");
  assert.equal(stateOf({ state: "working", mainAgent: { state: "working" } }), "run");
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
  const read = makeReader(call, { now: () => started + 60000, monitor });
  assert.equal((await read()).response.probeSince, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await read()).response.probeSince, started);
  status.workingMode = "monitoring";
  status.mainAgent.state = "done";
  const { projects, response } = await read();
  const row = projects[1].items[0].items.find((item) => item.active);
  assert.equal(row.state, "monitoring");
  assert.equal(stateOf({ state: "monitoring" }), "monitoring");
  assert.equal(response.status, "background");
  assert.equal(response.ms, 8483);
  assert.equal(response.waiting, null);
  assert.equal(response.probeSince, undefined);
  delete status.workingMode;
  status.mainAgent = { state: "working", stateStartedAt: started + 59000 };
  assert.equal((await read()).response.waiting, started + 59000);
});
test("保留空项目，仅随原生活动排序时间变化调整顺序", async () => {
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
  tabs[0].chatStatus.state = "done";
  assert.equal((await current())[0].name, "older");
});
test("本机普通会话关闭不预读，复核挂起时不阻塞队列，确认之前不重复关闭", async t => {
  const { call, tabs, writes } = fixture();
  const handlers = {}, steps = [];
  const gate = Promise.withResolvers();
  const confirmed = Promise.withResolvers();
  const dispose = register({
    panels: {
      handle: (name, fn) => handlers[name] = fn,
      post(name) { if (name === "hostsChanged" && writes.length) confirmed.resolve(); },
    },
  }, async (method, params) => {
    steps.push(method);
    if (method === "chat.inventory" && writes.length) await gate.promise;
    return call(method, params);
  });
  t.after(() => { gate.resolve(); return dispose(); });
  await handlers.snapshot();
  const close = { op: "close", project: "p", workspace: "w", tab: tabs[0].id };
  steps.length = 0;
  const result = handlers.action(close);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, ["session.tabs.close", "chat.inventory"]);
  assert.deepEqual(await result, { ok: true, pendingClose: "older" });
  assert.deepEqual(await handlers.action(close), { ok: true, canceled: true });
  assert.equal(writes.length, 1);
  gate.resolve();
  await confirmed.promise;
  assert.deepEqual((await handlers.snapshot()).pendingCloses, []);
  assert.match(await handlers.diagnostics(), /close confirmed/);
});

test("本机复核未覆盖目标主机时等待完整清单，不提前报告关闭", async t => {
  const { call, tabs, writes } = fixture();
  const handlers = {};
  let checks = 0;
  const confirmed = Promise.withResolvers();
  const dispose = register({
    panels: { handle: (name, fn) => handlers[name] = fn,
      post(name) { if (name === "hostsChanged" && checks) confirmed.resolve(); } },
  }, async (method, params) => {
    if (method === "chat.inventory" && writes.length)
      return { snapshots: [], complete: true, hosts: ++checks === 1 ? ["other"] : ["local"] };
    return call(method, params);
  });
  t.after(dispose);
  await handlers.snapshot();
  const result = await handlers.action({ op: "close", project: "p", workspace: "w", tab: tabs[0].id });
  assert.equal(result.pendingClose, "older");
  assert.doesNotMatch(await handlers.diagnostics(), /close confirmed/);
  await confirmed.promise;
  assert.equal(checks, 2);
  assert.match(await handlers.diagnostics(), /close confirmed/);
});

test("本机快照过期时实时核对，错工作区和失效标签不执行关闭", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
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
  t.mock.timers.tick(6100);
  assert.deepEqual(await handlers.action(action), { ok: true, closedSession: "older" });
  assert.equal((await handlers.action(action)).ok, false);
  assert.deepEqual(writes, [
    { worktree: "id:w", tabId: action.tab, reason: "user" },
  ]);
  assert.equal(tabs[0].title, "newer");
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("./panel/i18n.js", import.meta.url), "utf8")
  + readFileSync(new URL("./panel/layout-sync.js", import.meta.url), "utf8")
  + html.split("<script>")[1].split("</script>")[0];

test("面板事件触发查询，合并突发通知并补查读取期间的事件", async () => {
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
    dataset: {}, style: { setProperty() {} },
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
    documentElement: {}, querySelectorAll: () => [],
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
    locale: "zh-CN",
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
  display({ status: "output", speed: 42, waiting: Date.now() - 6000 });
  assert.equal(latency.textContent, "42 tok/s");
  assert.equal(response.textContent, "已输出");
  for (const [status, expected] of [["command", "执行命令"], ["editing", "编辑文件"], ["reasoning", "推理更新"], ["parallel", "并行工具"]]) {
    display({ status, speed: 42 });
    assert.equal(response.textContent, expected);
    assert.equal(latency.textContent, "");
  }
  display({ status: "waiting", waiting: Date.now() - 6000, speed: 42 });
  assert.match(latency.textContent, /^[67]s$/);
  assert.equal(response.textContent, "等待中");
  display({ status: "waiting", waiting: Date.now() - 12000 });
  assert.match(latency.textContent, /^1[23]s$/);
  assert.equal(typeof clock, "function");
  display({
    status: "retrying", retries: 2, ms: 3210, n: 2,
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
  display({ status: "stalled", waiting: since, probeSince: since });
  assert.match(response.textContent, /疑似卡住 3[23]s/);
  assert.equal(latency.textContent, "探测中");
  finishProbe({ ms: 215 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(latency.textContent, "网络 215ms");
  assert.equal(latency.dataset.tone, "");
  display({ status: "stalled", waiting: since, probeSince: since });
  display({ status: "normal", ms: 2100 }, "new");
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
  listeners.get("botsChanged")();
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
  assert.equal(snapshotInput.workspaceChanged, true);
  assert.equal(snapshotInput.poll, true);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshotInput.events)),
    [{ id: "orca-id", workspace: "folder:one", state: "done", outcome: "failure", receivedAt: 80, stateStartedAt: 70 }]);
  await poll.fn();
  assert.equal(snapshotInput.events.length, 0);
  assert.equal(snapshotInput.workspaceChanged, false);
  assert.equal(reads, 7);
  assert.equal(samples, 3);
  await toggle.onclick();
  assert.equal(panel.hidden, true);
  await poll.fn();
  assert.equal(samples, 3);
  await toggle.onclick();
  assert.equal(panel.hidden, false);
  assert.equal(samples, 4);
  assert.equal(snapshotInput.poll, true);
  listeners.get("botsChanged")();
  listeners.get("botsChanged")();
  assert.equal(timers.size, 1);
  await fire();
  assert.equal(snapshotInput.poll, false);
  assert.equal(snapshotInput.resume, false);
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

test("增减对话不读历史，结构事件及到期重查项目", async () => {
  const { call, tabs, times } = fixture();
  const second = tabs.pop();
  let now = 0;
  const calls = [];
  const read = makeReader(
    (m, p) => {
      calls.push(m);
      return call(m, p);
    },
    { now: () => now },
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
  assert.ok(!calls.some(m => m.startsWith("agentSession.")));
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

test("运行状态、未读和活动顺序更新只需两份原生快照", async () => {
  const { tabs, call, times } = fixture();
  tabs[0].chatStatus.state = "working";
  const calls = [];
  const read = makeReader(async (m, p) => {
    calls.push(m);
    const result = await call(m, p);
    if (m === "worktree.ps")
      for (const agent of result.worktrees[0].agents) agent.activity.unread = true;
    return result;
  });
  assert.equal((await read()).projects[1].items[0].items[0].state, "new");
  calls.length = 0;
  times.older = 100;
  assert.equal((await read()).projects[1].items[0].items[0].key, tabs[0].id);
  assert.deepEqual(calls.sort(), ["chat.inventory", "worktree.ps"]);
});

// These tests inspect one completed sample. The live Worker refreshes in the background.
function readerWithUsage(call, load) {
  const usage = usageTracker(load);
  const read = makeReader(call, { usage });
  return async () => {
    await usage.refresh();
    return read();
  };
}

test("累计按当前来源去重，关闭后仍统计有记录的线程，重启不依赖旧账本", async () => {
  const { call, tabs } = fixture();
  const row = { workspace: "w", session: "older", thread: "abc", tokens: 1200 };
  let rows = [row, row];
  const start = () => readerWithUsage(call, async () => rows);
  let read = start();
  const snapshot = async () => (await read()).projects[1];
  const p = await snapshot();
  assert.equal(p.tokens, 1200);
  assert.equal(p.items[0].items.find((t) => t.name === "older").tokens, 1200);
  const tab = tabs.shift();
  read = start();
  assert.equal((await snapshot()).items[0].tokens, 1200);
  tabs.push(tab);
  rows = [{ ...row, tokens: 1500 }];
  assert.equal((await snapshot()).tokens, 1500);
  rows = [{ ...row, tokens: 800 }];
  assert.equal((await snapshot()).tokens, 800);
  rows = [];
  assert.equal((await snapshot()).items[0].tokens, null);
  read = start();
  assert.equal((await snapshot()).items[0].tokens, null);
});

test("工作区包含已关闭对话，读取失败时保留用量，缺失值可序列化", async () => {
  const { call } = fixture();
  let offline = false;
  const read = readerWithUsage(
    call,
    async () => {
      if (offline) throw Error("offline");
      return [
        { workspace: "w", session: "closed", thread: "c", tokens: 300 },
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
  assert.match(stale.warning, /Token/);
  offline = false;
  assert.equal((await read()).warning, "");
  assert.equal(stale.projects[1].tokens, 1000);
});

async function createTestDb(file, query) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(query);
  } finally {
    db.close();
  }
}

test("子线程和多级后代只计入父对话一次，包含已关闭线程", async (t) => {
  const { readUsage } = await import("./usage.mjs");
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
  await createTestDb(db,
    `CREATE TABLE agent_session_records(session_id,record_json);
    INSERT INTO agent_session_records VALUES('older','${record}');`,
  );
  await createTestDb(codex,
    `CREATE TABLE threads(id,tokens_used,agent_nickname,created_at,rollout_path,updated_at,model);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);
    INSERT INTO threads(id,tokens_used,agent_nickname,created_at) VALUES ('a',100,null,1),('b',20,'Orion',2),('c',5,null,3),('d',70,null,4);
    INSERT INTO thread_spawn_edges VALUES ('a','b','closed'),('b','c','open');`,
  );
  const { call } = fixture();
  const read = readerWithUsage(
    call,
    async () => {
      const rows = await readUsage(db, codex);
      assert.deepEqual(rows.map(r => r.created), [1, 2, 3]);
      return rows;
    },
  );
  const { projects, warning } = await read();
  assert.equal(warning, "");
  const w = projects[1].items[0];
  assert.equal(w.items.find((t) => t.name === "older").tokens, 125);
  assert.deepEqual(w.items.find((t) => t.name === "older").agents, [
    { name: "Orion", state: "closed", tokens: 20 },
    { name: null, state: "open", tokens: 5 },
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
    parts: [{ provider: "Codex", model: null, tokens: 600 }],
    speed: 2,
    missing: 0,
  });
  appendFileSync(path, event(42000, 900, 120));
  assert.deepEqual(await meter([row], midnight + 43000), {
    today: 700,
    parts: [{ provider: "Codex", model: null, tokens: 700 }],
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
      parts: [{ provider: "Codex", model: null, tokens: 700 }],
      speed: 0,
      missing: 1,
    },
  );
  assert.equal((await meter([row], midnight + 86400000)).today, 0);
});

test("AI 响应跟随当前标签，关闭所有对话后清除关联", async () => {
  const { call, tabs } = fixture();
  const read = makeReader(call, {
    monitor: { refresh() {}, apply: targets => targets.find(t => t.row.active)?.session },
  });
  assert.equal((await read()).response, "older");
  tabs.shift();
  tabs[0].chatStatus.state = "working";
  assert.equal((await read()).response, "newer");
  tabs.pop();
  assert.equal((await read()).response, undefined);
});

test("DSH 多帧、嵌套子会话和编排 Worker 按模型汇总，重复关联只计一次", async (t) => {
  const { dshReader } = await import("./dsh.mjs");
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
  assert.equal(today.parts.find((x) => x.model === null).tokens, 20);
  const parent = { sessionId: "parent" },
    worker = { sessionId: "worker" },
    w = { key: "w", items: [parent, worker] },
    project = { items: [w] };
  const codex = {
    thread: "one",
    session: "parent",
    workspace: "w",
    tokens: 100,
  };
  const tracker = usageTracker(async () => [...rows, { ...codex, model: "gpt" }]);
  await tracker.refresh();
  assert.equal(tracker.apply([project]), "");
  assert.equal(worker.tokens, 85);
  for (const item of [parent, w, project]) {
    assert.equal(item.tokens, 185);
    assert.equal(
      item.parts.reduce((n, x) => n + x.tokens, 0),
      185,
    );
    assert.equal(item.parts.find((x) => x.model === "gpt").tokens, 100);
  }
  assert.equal(
    (await tokenMeter()((await read(day + 86400000)).rows, day + 86400000))
      .today,
    0,
  );
});

test("Bot 跨工作区平铺排序，只汇总打开的对话并保留子智能体", async () => {
  const { call, tabs } = fixture();
  const read = readerWithUsage(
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
            { repoId: "p", worktreeId: "b", bot: "B", agents: [nativeAgent("newer", 20)] },
            { repoId: "p", worktreeId: "regular", agents: [] },
          ],
        };
      if (method === "chat.inventory")
        return {
          snapshots: [
            { worktree: "folder:a", tabs: tabs.slice(0, 1) },
            { worktree: "b", tabs: tabs.slice(1) },
          ],
        };
      return call(method, params);
    },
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
  assert.equal(railPluginKey(both, "C:" + dir.replaceAll("/", "\\")), installed.pluginKey);
  assert.equal(railPluginKey(both, "/repo/.orca/dev"), devRail.pluginKey);
  assert.throws(() => railPluginKey([devRail], dir));
  assert.throws(() => railPluginKey([installed, installed], dir));
  assert.throws(() => railPluginKey([{ ...installed, panels: [] }], dir));
  assert.throws(() => railPluginKey([{ ...installed, status: "idle" }], dir));
});

test("恢复项目导航只允许本机 rail 面板，并核对 CLI 返回的插件实例", async () => {
  const params = { pluginKey: "uigdwunm.project-rail", panelId: "rail" };
  const result = { kind: "panel", ...params };
  const runs = [];
  const execute = async (_, args) => {
    runs.push(args);
    return { stdout: JSON.stringify({ result }) };
  };
  const call = runtime(null, execute);
  assert.deepEqual(await call("plugins.open", params), result);
  await assert.rejects(runtime("server", execute)("plugins.open", params), /仅可恢复本机/);
  await assert.rejects(call("plugins.open", { ...params, panelId: "other" }), /仅可恢复本机/);
  assert.deepEqual(runs, [["plugin", "open", params.pluginKey, "--panel", "rail", "--environment", "local", "--json"]]);
  result.pluginKey = "local.project-rail";
  await assert.rejects(call("plugins.open", params), /未确认项目导航面板/);
});

test("Bot 标签按所属工作区切换并直接关闭目标", async () => {
  const { call, tabs, writes } = fixture();
  const handlers = {};
  let activeTabId = tabs[0].id;
  let isActive = false;
  const restored = [], logs = [];
  let verified = false;
  register(
    { log: message => logs.push(message), panels: { handle: (k, v) => (handlers[k] = v) } },
    async (method, params) => {
      if (method === "plugins.list") return [devRail];
      if (method === "plugins.open") {
        assert.ok(verified);
        if (restored.length) throw Error("private stderr");
        restored.push(params);
        return { kind: "panel", ...params };
      }
      if (method === "bots.list")
        return { bots: [{ id: "owner", name: "A" }] };
      if (method === "bots.chats.open") {
        assert.deepEqual(params, {
          bot: "owner",
          chatId: tabs[1].sessionId,
          focus: true,
        });
        isActive = true;
        activeTabId = tabs[1].id;
        return { focused: true, sessionId: params.chatId };
      }
      const data = await call(method, params);
      if (method === "worktree.ps")
        Object.assign(data.worktrees[0], {
          bot: "A",
          botHome: true,
          worktreeId: "folder:a",
          isActive,
        });
      if (method === "chat.inventory") {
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
  assert.equal((await handlers.action({ ...target, op: "select" })).ok, true);
  assert.deepEqual(logs, ["已切换 Bot 对话，但未能恢复项目导航（plugins.open）"]);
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

test("Worker 首次用量失败即提示，恢复后清除，全程不读写旧账本和诊断", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 2, 15, 12) });
  const keys = new Set(), handlers = {};
  let attempts = 0;
  const dispose = register({
    panels: { handle: (key, fn) => handlers[key] = fn, post() {} },
    storage: { get(key) { keys.add(key); }, set(key) { keys.add(key); } },
  }, fixture().call, async () => {
    if (++attempts === 1) throw Error("private");
    return { rows: [{ session: "older", thread: "t", workspace: "w", provider: "DSH",
      tokens: 42, today: 12 }], missing: 0 };
  });
  t.after(dispose);
  await handlers.snapshot();
  const failed = (await handlers.overview()).usage;
  assert.equal(failed.today, null);
  assert.equal(failed.missing, 1);
  const first = await handlers.snapshot();
  assert.equal(attempts, 1);
  assert.match(first.warning, /Token/);
  assert.doesNotMatch(first.warning, /private/);
  assert.equal(first.projects[1].items[0].tokens, null);
  t.mock.timers.tick(5000);
  assert.equal((await handlers.overview()).usage.today, 12);
  await handlers.snapshot();
  const next = await handlers.snapshot();
  assert.equal(next.warning, "");
  assert.equal(next.projects[1].tokens, 42);
  assert.equal(attempts, 2);
  assert.ok(!keys.has("tokenError") && !keys.has("tokenUsage"));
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
  let missing = 0, total = 120;
  const read = todayReader(async () => ({
    rows: [{ provider: "DSH", thread: "one", today: total }], missing,
  }));
  assert.equal((await read(now)).today, 120);
  missing = 1;
  total = 10;
  const stale = await read(now);
  assert.equal(stale.missing, 1);
  assert.equal(stale.today, 120);
  assert.equal((await read(now)).missing, 1);
  missing = 0;
  assert.equal((await read(now)).missing, 0);
  missing = 1;
  total = 0;
  assert.equal((await read(now + 86400000)).today, null);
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
    handlers.dispose = register(
      {
        host: { async call(method, params) {
          assert.equal(method, "workspace.open");
          assert.deepEqual(params, { workspaceId: "w" });
          active = true;
          return { opened: true };
        } },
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
  await h.dispose();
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
  await h.dispose();
});

test("每个项目独立保留 30 条，移除工作区不计为关闭，存储失败后重试", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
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
    items: [{ key: "wr", items: [{ name: "removed", sessionId: "removed" }] }],
  };
  for (const p of [a, b])
    for (let i = 0; i < 31; i++) {
      const tab = { name: p.key + i, sessionId: p.key + i };
      p.items[0].items.push(tab);
    }
  await track([a, b, removed]);
  a.items[0].items.shift();
  track([a, b]);
  t.mock.timers.tick(300);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved, undefined);
  assert.equal(a.recent[0].session, "A0");
  fail = false;
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    saved.map((t) => t.session),
    ["A0"],
  );
  for (let i = 0; i < 31; i++) {
    a.items[0].items.shift();
    b.items[0].items.shift();
    await track([a, b]);
  }
  for (const p of [a, b]) {
    assert.deepEqual(
      p.recent.map((t) => t.session),
      Array.from({ length: 30 }, (_, i) => p.key + (30 - i)),
    );
  }
  await track.dispose();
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
            botHome: !i,
            agents: [],
            isActive: f.worktree === active,
          })),
        };
      if (method === "chat.inventory") return { snapshots: frames };
      if (method === "bots.list")
        return { bots: [{ id: "owner", name: "日报" }] };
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
  const tab = { sessionId: "s", name: "项目".repeat(128) + "日报 📊" };
  const workspace = { key: "w", items: [tab] };
  const project = { key: "p", items: [workspace] };
  await track([project]);
  workspace.items = [];
  await track([project]);
  await track.dispose();
  const reload = recentHistory(storage);
  await new Promise(resolve => setImmediate(resolve));
  reload([project]);
  await reload.dispose();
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
    if (method === "chat.inventory")
      return { snapshots: [{ worktree: "w", activeTabId: active, tabs }] };
    if (method === "session.tabs.activate") {
      if (fail) throw Error("模拟切换失败");
      active = params.tabId;
      activations.push(active);
      return {};
    }
    return call(method, params);
  }, loadUsage, loadTasks);
  return { handlers, tabs, activations, posts,
    focus(id) { active = String(id); },
    setFailure(value) { fail = value; },
  };
}

test("快捷键跳过等待中的异常标签，仍能切到正常对话", async () => {
  const { tabs, handlers, activations } = navigationFixture(3);
  Object.assign(tabs[1], { id: null, tabError: "duplicateTab", chatStatus: { state: "waiting" } });
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(activations, ["2"]);
});

test("布局未读完时前进和后退直接按默认顺序导航", async () => {
  const pending = Promise.withResolvers();
  const { handlers, activations } = navigationFixture(2, undefined, async () => [], {
    get: () => pending.promise, set() {},
  });
  try {
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.equal(await handlers.previousChat(), "Chat switched");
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

for (const opaque of [false, true]) {
  test(`${opaque ? "非会话标签复核" : "原生会话快照读取"}时取消，不再发出激活请求`, async () => {
    const { call, tabs } = fixture();
    if (opaque) for (const tab of tabs) tab.id = "opaque-" + tab.sessionId;
    const controller = new AbortController();
    const commands = {}, writes = [];
    let checks = 0;
    register({
      panels: { handle() {} },
      commands: { register: (name, fn) => commands[name] = fn },
    }, async (method, args) => {
      if (method === "chat.inventory" && ++checks === (opaque ? 2 : 1)) controller.abort();
      if (method.endsWith(".activate")) writes.push(method);
      return call(method, args);
    });
    assert.equal(await commands.nextUnread({}, { signal: controller.signal }), "Navigation canceled");
    assert.equal(checks, opaque ? 2 : 1);
    await commands.previousChat();
    assert.deepEqual(writes, []);
  });
}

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
    assert.equal(await Promise.race([command, new Promise(resolve => setImmediate(resolve))]), "Navigation timed out");
  } finally {
    release.resolve();
    await snapshot;
  }
  await handlers.snapshot();
  assert.deepEqual(activations, []);
  assert.deepEqual(posts, []);
});

test("列表与概览共享读取，迟到的统计按会话归属且不改写先前快照", async () => {
  let calls = 0;
  const release = Promise.withResolvers();
  const { handlers, tabs } = navigationFixture(2, undefined, async () => {
    calls++;
    await release.promise;
    return { rows: [
      { session: "0", workspace: "w", thread: "t", provider: "DSH", tokens: 130, today: 25 },
    ], missing: 0 };
  });
  const first = await handlers.snapshot();
  const overview = handlers.overview();
  tabs.reverse();
  await handlers.snapshot();
  release.resolve();
  assert.equal((await overview).usage.today, 25);
  const current = await handlers.snapshot();
  assert.equal(calls, 1);
  assert.equal(first.projects[1].items[0].items[0].tokens, null);
  assert.deepEqual(current.projects[1].items[0].items.map(t => [t.sessionId, t.tokens]),
    [["1", null], ["0", 130]]);
});

test("统计用量挂起时，列表和快捷键均可用", { timeout: 3000 }, async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { handlers, activations } = navigationFixture(2, undefined, async () => {
    entered.resolve();
    await release.promise;
    return [];
  });
  const snapshot = handlers.snapshot();
  await entered.promise;
  try {
    assert.equal((await snapshot).projects[1].items[0].items[0].tokens, null);
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.deepEqual(activations, ["1"]);
  } finally {
    release.resolve();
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
  assert.equal(await handlers.nextUnread(), "No eligible chat");
});

test("后台监控原生未读为 false 时，快捷键仍可跳到未确认的本机主回复", async () => {
  const { call, tabs } = fixture();
  delete tabs[1].chatStatus;
  let active = tabs[0].id;
  const handlers = {}, activations = [];
  const agent = {
    paneKey: "structured-agent-session-newer:0", state: "working", workingMode: "monitoring",
    mainAgent: { state: "done", stateStartedAt: 60 },
    activity: { unread: false },
  };
  const marks = new Map([[agent.paneKey, 50]]);
  register({ commands: { register: (key, fn) => handlers[key] = fn },
    panels: { handle() {}, post() {} } }, async (method, params) => {
    if (method === "chat.acknowledgements") return marks;
    if (method === "session.tabs.activate") {
      active = params.tabId;
      activations.push(active);
      return {};
    }
    const result = await call(method, params);
    if (method === "worktree.ps") result.worktrees[0].agents = [agent];
    if (method === "chat.inventory") result.snapshots[0].activeTabId = active;
    return result;
  });
  await handlers.nextUnread();
  assert.deepEqual(activations, ["agent-session:newer"]);
  active = tabs[0].id;
  marks.set(agent.paneKey, 60);
  assert.equal(await handlers.nextUnread(), "No eligible chat");
});

test("后台监控保留原生未读，本机工作中标记为已读时核对主回复完成时间", async () => {
  const { tabs, call } = fixture();
  tabs[1].chatStatus = {
    state: "working", workingMode: "monitoring", updatedAt: 100,
    mainAgent: { state: "done", stateStartedAt: 40 },
  };
  const agent = { paneKey: "structured-agent-session-newer:0", activity: { unread: true } };
  const read = makeReader(async (method, params) => {
    const result = await call(method, params);
    if (method === "worktree.ps") result.worktrees[0].agents = [agent];
    if (method === "chat.acknowledgements") result.set(agent.paneKey, 50);
    return result;
  });
  const row = async () => (await read()).projects[1].items[0].items.find(t => t.key === tabs[1].id);
  assert.equal((await row()).unread, true);
  agent.activity.unread = false;
  assert.equal((await row()).unread, false);
  assert.equal((await row()).state, "monitoring");
  tabs[1].chatStatus.mainAgent.stateStartedAt = 60;
  assert.equal((await row()).unread, true);
  tabs[1].chatStatus.mainAgent.stateStartedAt = 50;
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

test("快捷键依次选择等待、正常未读、最早异常、运行，跳过已取消和已替代", async () => {
  const { handlers, tabs, activations } = navigationFixture(9);
  const done = (outcome, stateStartedAt) => ({ state: "done", mainAgent: { outcome, stateStartedAt } });
  tabs[0].chatStatus = { state: "idle" };
  tabs[1].chatStatus = done("cancellation", 1);
  tabs[2].chatStatus = done("superseded", 2);
  tabs[3].chatStatus = { state: "working", stateStartedAt: 3 };
  tabs[4].chatStatus = done("failure", 6);
  tabs[5].chatStatus = done("interruption", 5);
  tabs[6].chatStatus = done("unconfirmed", 4);
  tabs[7].chatStatus = done("success", 7);
  tabs[8].chatStatus = { state: "waiting", stateStartedAt: 8 };
  for (const id of [8, 7, 6, 5, 4, 3]) {
    assert.equal(await handlers.nextUnread(), "Chat switched");
    assert.equal(activations.at(-1), String(id));
    tabs[id].chatStatus = done("success", 0);
  }
  assert.equal(await handlers.nextUnread(), "No eligible chat");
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
  assert.equal(await handlers.previousChat(), "No previous chat");
  tabs[2].chatStatus = { state: "failed" };
  tabs[0].chatStatus = { state: "interrupted" };
  assert.equal(await handlers.nextUnread(), "Chat switched");
  assert.deepEqual(activations, ["0", "3", "4", "1"]);
});

test("观察到的手动切换只保留最近 20 步，回退不产生新的前进记录", async () => {
  const { handlers, focus, activations } = navigationFixture(22);
  for (let i = 0; i < 22; i++) {
    focus(i);
    await handlers.snapshot();
  }
  for (let i = 0; i < 20; i++) await handlers.previousChat();
  assert.deepEqual(activations, Array.from({ length: 20 }, (_, i) => String(20 - i)));
  assert.equal(await handlers.previousChat(), "No previous chat");
});

test("贴边按原顺序为上下两组留位，滚回原位解除，窄视口限制堆叠高度", () => {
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
  let counts = new Map([["newer", 3]]), time = 0;
  const read = makeReader(call, { now: () => time, loadTasks: async () => ({ counts }) });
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
  time += 5000;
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
  const { mkdtempSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/rail-tasks-");
  t.after(() => rmSync(dir, { recursive: true }));
  const db = dir + "/orchestration.db";
  await createTestDb(db, `
    CREATE TABLE dispatch_contexts(creator_orca_session_id, task_id, status, completed_at, assignee_orca_session_id);
    INSERT INTO dispatch_contexts VALUES
      ('parent',1,'dispatched',NULL,'worker'), ('parent',1,'dispatched',NULL,NULL),
      ('parent',2,'completed',1,'finished'), ('parent',3,'failed',NULL,'failed'),
      ('parent',4,'dispatched',NULL,NULL), ('other',5,'dispatched',NULL,'worker'),
      (NULL,6,'dispatched',NULL,'orphan'), ('parent',7,'dispatched',1,NULL);`);
  assert.deepEqual(await readDispatches(db), {
    counts: new Map([["parent", 2], ["other", 1]]),
    parents: new Map([["worker", "other"], ["finished", "parent"], ["failed", "parent"]]),
  });
});

test("派发对话不提示未读、不进入响应监测，保留工作树和主对话名称", async () => {
  const { tabs, call } = fixture();
  const tasks = { counts: new Map(), parents: new Map([["newer", "older"]]) };
  let targets;
  const read = makeReader(call, {
    monitor: { refresh(rows) { targets = rows.map(r => r.session); }, apply() {} },
    loadTasks: async () => tasks,
  });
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
  assert.equal(await handlers.nextUnread(), "No eligible chat");
});

test("工作区和对话默认留三项，保留选中、运行、未读和待处理项，按原顺序补位", () => {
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
  const ended = ["read", "cancelled", "superseded", "fail", "interrupted", "unknownResult"]
    .map((state, id) => ({ state, id }));
  assert.deepEqual(ids(ended), [3, 4, 5]);
  assert.deepEqual(ids(ended, ended[1]), [1, 3, 4, 5]);
});

test("空闲对话仅在选中时贴边，切走后归位，进入工作状态后自动贴边", () => {
  const container = () => ({
    children: [],
    style: { setProperty() {} },
    insertBefore(entry) {
      entry.parentNode.children = [];
      this.children.push(entry);
      entry.parentNode = this;
    },
  });
  let top = 20;
  const slot = container();
  slot.isConnected = true;
  const classes = new Set();
  slot.classList = { toggle: (key, on) => on ? classes.add(key) : classes.delete(key) };
  const node = { getAttribute() {}, setAttribute() {}, classList: { toggle() {} }, querySelector: () => node };
  slot.entry = { ...node, firstElementChild: node, parentNode: slot };
  slot.children.push(slot.entry);
  slot.getBoundingClientRect = () => ({ top, bottom: top + 36 });
  const upper = container(), lower = container();
  const tree = {
    children: [],
    querySelectorAll: selector => [...classes].some(key => selector.includes("." + key)) ? [slot] : [],
  };
  const elements = { "#tree": tree, "#upper": upper, "#lower": lower,
    ".rail-top": { getBoundingClientRect: () => ({ bottom: 80 }) } };
  const { update, syncEdges } = runInNewContext(script.replace("void init();", `
    bindResponse = updateTokens = reconcile = () => {};
    ({ syncEdges, update(slot, state, selected) {
      const chat = { state, name: "New chat" };
      active = selected ? chat : null;
      updateRow({ firstElementChild: slot }, chat, { unassigned: true }, {});
      render();
    } });
  `), {
    document: { querySelector: s => elements[s] ?? {}, addEventListener() {} },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    Node: { TEXT_NODE: 3 }, innerHeight: 500,
  });
  update(slot, "idle", false);
  assert.equal(slot.entry.parentNode, slot);
  update(slot, "idle", true);
  assert.equal(slot.entry.parentNode, upper);
  top = 200;
  syncEdges();
  assert.equal(slot.entry.parentNode, slot);
  top = 510;
  syncEdges();
  assert.equal(slot.entry.parentNode, lower);
  update(slot, "idle", false);
  assert.equal(slot.entry.parentNode, slot);
  for (const state of ["run", "monitoring", "wait", "new", "fail", "interrupted", "unknownResult"]) {
    update(slot, state, false);
    assert.equal(slot.entry.parentNode, lower, state);
  }
  update(slot, "read", false);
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
    if (method === "chat.inventory") return {
      snapshots: repos.map(r => ({
        worktree: "w" + r.id,
        tabs: [{ type: "agent-session", id: r.id, sessionId: "s" + r.id }],
      })),
    };
    throw Error(method);
  };
  let calls = 0, time = 0;
  async function getHosts() {
    calls++;
    if (calls === 3) throw Error("offline");
    return [
      { kind: "ssh", id: "dev/1", name: "build" },
      { kind: "environment", id: "dev", name: calls === 1 ? "test" : "build" },
    ];
  }
  const read = makeReader(call, { now: () => time, getHosts });
  const initial = await read();
  assert.deepEqual(initial.projects.map(p => p.host), ["ssh:dev%2F1", "runtime:dev", undefined]);
  const { projects, warning, layoutComplete } = await read();
  assert.equal(layoutComplete, false);
  assert.match(warning, /部分主机/);
  assert.deepEqual(projects.map(p => [p.host, p.items[0].items[0].key]), [
    ["build", "a"], ["test", "b"], [undefined, "c"],
  ]);
  await read();
  assert.equal(calls, 1);
  time += 60000;
  assert.equal((await read()).projects[0].host, "build");
  const renamed = await read();
  assert.deepEqual(renamed.projects.map(p => p.host), ["build · ssh:dev%2F1", "build · runtime:dev", undefined]);
  time += 60000;
  assert.deepEqual(await read(), renamed);
  assert.equal(calls, 3);
  assert.deepEqual(await read(), renamed);
});

test("未列入项目的文件夹不反复触发查询，新 ID、结构变化和到期仍刷新", async () => {
  let time = 0, calls = 0;
  const repos = [{ id: "p" }];
  const worktrees = [{ worktreeId: "folder:a", repoId: "unlisted", agents: [] }];
  const read = makeReader(async method => {
    if (method === "repo.list") {
      calls++;
      return { repos };
    }
    if (method === "worktree.ps") return { worktrees };
    if (method === "chat.inventory") return { snapshots: [] };
    throw Error(method);
  }, { now: () => time });
  await read();
  await read({ poll: true });
  assert.equal(calls, 1);
  worktrees.push({ worktreeId: "folder:b", repoId: "other", agents: [] });
  await read();
  await read();
  assert.equal(calls, 2);
  repos.push({ id: "new" });
  worktrees.push({ worktreeId: "w", repoId: "new", agents: [] });
  assert.equal((await read()).projects.at(-1).items[0].key, "w");
  await read();
  assert.equal(calls, 3);
  repos.push({ id: "other" });
  assert.equal((await read({ structure: true })).projects.at(-1).key, "other");
  await read();
  assert.equal(calls, 4);
  time += 60000;
  repos.push({ id: "unlisted" });
  assert.equal((await read()).projects.at(-1).key, "unlisted");
  assert.equal(calls, 5);
});

test("普通刷新复用派发关系，快捷键按最新归属跳过新子任务", async () => {
  let reads = 0;
  const { handlers, activations } = navigationFixture(3, async () => ({
    counts: new Map(), parents: ++reads === 1 ? new Map() : new Map([["1", "0"]]),
  }));
  await handlers.snapshot();
  await handlers.snapshot();
  assert.equal(reads, 1);
  await handlers.nextUnread();
  assert.deepEqual(activations, ["2"]);
  assert.equal(reads, 2);
  const data = await handlers.snapshot();
  assert.ok(data.projects[1].items[0].items.find(t => t.sessionId === "1").taskParent);
  assert.equal(reads, 2);
});

test("派发查询失败不缓存，结构变化、恢复显示和下一轮轮询重新读取", async () => {
  let time = 0, reads = 0;
  const read = makeReader(fixture().call, {
    now: () => time,
    async loadTasks() {
      if (++reads === 1) throw Error("offline");
      return { counts: new Map() };
    },
  });
  assert.match((await read()).warning, /子任务/);
  assert.equal((await read()).warning, "");
  await read();
  assert.equal(reads, 2);
  await read({ structure: true });
  await read({ resume: true });
  time += 5000;
  await read({ poll: true });
  assert.equal(reads, 5);
});

test("主机名和响应日志同时挂起时，列表先返回且不重复查询，迟到结果不串回合", { timeout: 2000 }, async () => {
  const { tabs, call } = fixture();
  const status = tabs[0].chatStatus = { state: "working", stateStartedAt: 1000 };
  const hosts = Promise.withResolvers(), logs = Promise.withResolvers();
  let time = 60000, hostCalls = 0, reads = 0;
  const monitor = responseMonitor(
    async () => [{ session: "older", id: "a", provider: "openai", path: homedir() + "/.codex/a.jsonl" }],
    async () => [],
    async () => {
      reads++;
      return logs.promise;
    },
  );
  const read = makeReader(async (method, params) => {
    const result = await call(method, params);
    if (method === "repo.list") result.repos[0].executionHostId = "ssh:demo";
    return result;
  }, {
    now: () => time,
    monitor,
    getHosts() {
      hostCalls++;
      return hosts.promise;
    },
  });
  const first = await read();
  assert.equal(first.projects[1].host, "ssh:demo");
  assert.equal(first.projects[1].items[0].items.find(t => t.active).state, "run");
  assert.equal(first.response?.probeSince, undefined);
  status.state = "waiting";
  time += 61000;
  const next = await read();
  assert.equal(next.projects[1].items[0].items.find(t => t.active).state, "wait");
  status.state = "working";
  status.stateStartedAt = time;
  await read();
  assert.deepEqual([hostCalls, reads], [1, 1]);
  hosts.resolve([{ kind: "ssh", id: "demo", name: "build" }]);
  logs.resolve({ samples: [], tools: new Map(), progress: 1000 });
  await new Promise(resolve => setImmediate(resolve));
  const fresh = await read();
  assert.equal(fresh.projects[1].host, "build");
  assert.equal(fresh.response?.probeSince, undefined);
  assert.equal(first.projects[1].host, "ssh:demo");
  assert.equal(first.response?.probeSince, undefined);
});

test("右键菜单打开后后台行变成同 ID 原生行，旧菜单仍只能请求移除", async () => {
  let click;
  const requests = [], menu = { dataset: {} };
  const element = { style: { setProperty() {} }, showPopover() {}, hidePopover() {},
    querySelector: () => menu };
  const api = runInNewContext(script.replace("void init();", `
    refresh = () => {};
    ({ tree, show(t) {
      bots = { key: "bots", items: [t] };
      return { key: keyOf(t), button: closeButton(t) };
    } })
  `), {
    innerWidth: 800, innerHeight: 600,
    document: {
      querySelector: () => element,
      createElement: () => ({ dataset: {}, getAttribute() {},
        setAttribute(key, value) { this[key] = value; }, querySelector: () => null }),
      addEventListener(name, fn) { if (name === "click") click = fn; },
    },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    orca: { locale: "zh-CN", plugin: { request: async (_, input) => { requests.push(input.op); return { ok: true }; } } },
  });
  const row = { id: 5, key: "agent-session:s", sessionId: "s", workspace: "folder:w" };
  const background = api.show({ ...row, backgroundSession: "s" });
  api.tree.oncontextmenu({ target: { closest: () => ({ querySelector: () => background.button }) },
    preventDefault() {}, clientX: 20, clientY: 40 });
  assert.equal(menu.textContent, "从导航中移除");
  const native = api.show(row);
  assert.notEqual(native.key, background.key);
  await click({ target: { closest: () => menu } });
  await click({ target: { closest: () => native.button } });
  assert.deepEqual(requests, ["dismiss", "close"]);
});

test("侧栏按宿主首次回复的语言显示，其他语言默认英文，状态与数字不受翻译影响", async () => {
  for (const [hostLocale, chinese] of [
    ["zh-CN", true], ["zh-Hant-TW", true], ["en-US", false], ["fr-FR", false], [undefined, false],
  ]) {
    const orca = {
      locale: chinese ? "en-US" : "zh-CN",
      host: { async call() { orca.locale = hostLocale; return { value: true }; } },
      plugin: { on() {} }, on() {},
    };
    const elements = [...html.matchAll(/data-(text|label)="(\w+)"/g)].map(([, kind, key]) => ({
      dataset: { [kind]: key }, setAttribute(name, value) { this[name] = value; },
    }));
    const root = {}, tree = { dataset: {}, style: { setProperty() {} } };
    const api = await runInNewContext(script.replace("void init();", `
      setOverview = syncClock = refresh = refreshOverview = () => {};
      init().then(() => ({ rowSummary, message, closeButton, projectLabel, tr, createRow, updateRow, updateAgent }));
    `), {
      orca, setInterval() {}, window: { addEventListener() {} },
      ResizeObserver: class { observe() {} },
      document: {
        documentElement: root, addEventListener() {}, querySelector: () => tree,
        querySelectorAll: selector => elements.filter(el => selector === "[data-text]" ? el.dataset.text : el.dataset.label),
        createElement: () => ({ dataset: {}, getAttribute() {}, querySelector() {}, setAttribute(k, v) { this[k] = v; } }),
      },
    });
    assert.equal(root.lang, chinese ? "zh-CN" : "en-US");
    assert.equal(tree.dataset.empty, chinese ? "暂无项目" : "No projects");
    for (const el of elements) {
      const text = el.textContent ?? el["aria-label"];
      assert.ok(text && text !== (el.dataset.text ?? el.dataset.label));
      assert.equal(/\p{Script=Han}/u.test(text), chinese);
    }
    const running = response => api.rowSummary({ state: "run", response }, 40000);
    for (const [state, zh, en, tone] of [
      ["fail", "执行失败", "Failed", "critical"], ["interrupted", "已中断", "Interrupted", "critical"],
      ["unknownResult", "结果未知", "Outcome unknown", "warn"], ["cancelled", "已取消", "Cancelled", ""],
      ["superseded", "已替代", "Superseded", ""],
    ]) {
      const summary = api.rowSummary({ state }, 40000);
      assert.equal(summary.state, chinese ? zh : en);
      assert.equal(summary.tone, tone);
    }
    assert.equal(running({ status: "output", speed: 12 }).detail, "12 tok/s");
    assert.equal(running({ status: "retrying", attempt: 3 }).state, chinese ? "重试 3" : "Retry 3");
    assert.equal(running({ status: "waiting", waiting: 1000 }).state, chinese ? "疑似卡住" : "Possibly stuck");
    assert.equal(api.closeButton({ backgroundSession: "s" }).title, chinese ? "从导航中移除" : "Remove from rail");
    const element = () => ({ getAttribute() {}, setAttribute(k, v) { this[k] = v; } });
    const child = element(), fields = { ".cut": element(), small: element(), ".tokens": element() };
    child.querySelector = key => fields[key];
    api.updateAgent(child, { name: "Research", state: "working", tokens: null, model: "Model A", startedAt: 100 }, 0);
    assert.equal(fields.small.textContent, chinese ? "工作中" : "Working");
    assert.equal(fields[".tokens"].textContent, "—");
    assert.match(child.title, /Model A/);
    assert.match(child.title, chinese ? /开始于/ : /Started/);
    api.updateAgent(child, { name: "Research", state: "unverifiable", tokens: 25 }, 0);
    assert.equal(fields.small.textContent, chinese ? "无法确认" : "Unverified");
    assert.equal(fields[".tokens"].textContent, "25");
    assert.doesNotMatch(child.title, /Model A/);
    const broken = { name: "Chat A", tabError: "duplicateTab" };
    const row = api.createRow(broken);
    api.updateRow(row, broken);
    assert.equal(row["aria-disabled"], "true");
    assert.equal(row.dataset.act, undefined);
    assert.match(row.textContent, /Chat A/);
    assert.match(row.title, chinese ? /共用一个标签 ID/ : /share a tab ID/);
    assert.match(row.title, chinese ? /自动重试/ : /retry/);
    assert.equal(api.projectLabel({ name: "工作中" }), "工作中");
    assert.equal(api.message("Bot 工作区已变更，请刷新"), chinese ? "Bot 工作区已变更，请刷新" : "Bot workspace changed. Please refresh.");
    assert.equal(api.message("机器人 后台对话刷新失败（EIO）"), chinese ? "机器人 后台对话刷新失败（EIO）" : "机器人 — Background chat refresh failed (EIO)");
  }
});

test("概览只有本机时隐藏选择器，切换后记住手动选择并丢弃旧主机的迟到响应", async () => {
  const note = {};
  const picker = { replaceChildren(...options) { this.options = options; } };
  const hosts = [{ id: "runtime:a", name: "A" }, { id: "runtime:b", name: "B" }];
  const slow = Promise.withResolvers(), saved = [], shown = [], requests = [];
  const part = script.slice(script.indexOf("  const hostPicker ="), script.indexOf("  function setOverview("));
  const { refreshOverview } = runInNewContext(part + "\n({ refreshOverview })", {
    $: selector => selector === "#overview-host" ? picker : note,
    message: text => text,
    overview: { removeAttribute() {} }, document: { createElement: () => ({}) },
    tr: key => key, showOverview: data => shown.push(data.cpu),
    orca: { host: { call: async (_, { value }) => saved.push(value.id) } },
    request: async (_, { host }) => {
      requests.push(host);
      if (host === "runtime:a") return slow.promise;
      return { hosts: requests.length === 1 ? [] : hosts, cpu: host === "local" ? 10 : 20,
        ...(host === "runtime:b" && { notice: "basicMetrics", detail: "MODULE_NOT_FOUND" }) };
    },
  });
  await refreshOverview();
  assert.equal(picker.hidden, true);
  await refreshOverview();
  assert.equal(picker.hidden, false);
  for (const option of picker.options.slice(1)) {
    picker.selectedOptions = [option];
    picker.value = option.value;
    picker.onchange();
    assert.equal(shown.at(-1), undefined);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown.at(-1), 20);
  slow.resolve({ cpu: 99, hosts });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown.at(-1), 20);
  await refreshOverview();
  assert.equal(requests.at(-1), "runtime:b");
  assert.equal(note.textContent, "basicMetrics · MODULE_NOT_FOUND");
  assert.deepEqual(saved, ["runtime:a", "runtime:b"]);
});

test("已读时间每轮按需补查一次，失败不误报未读，恢复后不沿用旧值", async () => {
  const { call } = fixture();
  let reads = 0, offline = true, remote = false;
  const read = makeReader(async (method, params) => {
    if (method === "chat.acknowledgements") {
      reads++;
      if (offline) throw Error("private detail");
      return new Map([["structured-agent-session-older:0", 50]]);
    }
    const result = await call(method, params);
    if (remote && method === "worktree.ps") result.worktrees[0].hostId = "ssh:other";
    return result;
  }, { getHosts: null });
  const flags = result => result.projects[1].items[0].items.map(t => t.unread);
  const missing = await read();
  assert.equal(reads, 1);
  assert.equal(missing.warning, "本机已读状态暂不可用");
  assert.deepEqual(flags(missing), [false, false]);
  offline = false;
  const restored = await read();
  assert.equal(restored.warning, "");
  assert.deepEqual(flags(restored), [true, false]);
  assert.equal(reads, 2);
  remote = true;
  const other = await read();
  assert.equal(other.warning, "远程已读状态暂不可用");
  assert.deepEqual(flags(other), [false, false]);
  assert.equal(reads, 2);
});

test("配对关闭等待后台确认时保留动画目标，只有进入最近关闭列表才显示计数", async () => {
  const project = { key: "p", id: 1 };
  const item = { project, rowId: "2", session: "s" };
  let badges = 0;
  const part = script.slice(script.indexOf("  const closing ="), script.indexOf("  let pendingReveal"));
  const { closing, showClosed } = runInNewContext(part + "\n({ closing, showClosed })", {
    matchMedia: () => ({ matches: true }), setTimeout() {},
    document: { createElement: () => ({ setAttribute() {} }) },
    tree: { querySelector: () => ({ querySelector() {}, append() { badges++; }, animate() {} }) },
  });
  closing.push(item);
  await showClosed({ pendingCloses: ["s"], projects: [project] });
  assert.equal(closing.length, 1);
  assert.equal(badges, 0);
  await showClosed({ pendingCloses: [], projects: [{ ...project, recent: [{ session: "s" }] }] });
  assert.equal(closing.length, 0);
  assert.equal(badges, 1);
});

test("切换诊断经过后台刷新仍保留，下次操作开始时清除", async () => {
  const diagnostic = {}, warning = {};
  let result = { ok: false, diagnostic: true, error: "远程调用 · MODULE_NOT_FOUND · ws" };
  const part = script.slice(script.indexOf("  async function action(op,"), script.indexOf("  const chatMenu ="));
  const action = runInNewContext(part + "\naction", {
    busy: false, active: null, navigationVersion: 0,
    $: () => diagnostic, render() {}, refresh() { warning.textContent = "updated"; },
    alertUser(text) { warning.textContent = text; }, message: text => text,
    request: async () => result,
  });
  await action("select", {}, {}, {});
  assert.equal(warning.textContent, "updated");
  assert.equal(diagnostic.textContent, result.error);
  result = { ok: true };
  await action("select", {}, {}, {});
  assert.equal(diagnostic.textContent, "");
});

test("侧栏警告悬停显示兼容性详情，恢复后清除文字和提示", () => {
  const error = {};
  const alert = runInNewContext(script.slice(script.indexOf("  function alertUser("),
    script.indexOf("  const request = (name")) + "alertUser", { $: () => error });
  alert("聊天标签布局暂不可用", "实时标签接口  异常 · 接口不存在\n备用标签读取  SQLite 布局读取失败");
  assert.equal(error.textContent, "聊天标签布局暂不可用");
  assert.match(error.title, /接口不存在/);
  alert("");
  assert.equal(error.title, "");
  assert.equal(error.textContent, "");
});

test("日志按需读取，剪贴板受限时选中全部文本，重新打开获取新快照", async () => {
  const part = script.slice(script.indexOf("  const logs ="), script.indexOf("  const temporarilyOpen"));
  const nodes = new Map(), $ = key => {
    if (!nodes.has(key)) nodes.set(key, {});
    return nodes.get(key);
  };
  let reads = 0, copied, selected = false;
  $("#logs").showModal = () => {};
  $("#logs-text").focus = () => {};
  $("#logs-text").select = () => { selected = true; };
  runInNewContext(part, { $, zh: true, tr: key => key, request: async (name, input) => {
    assert.equal(name, "diagnostics");
    assert.equal(input.zh, true);
    return "log " + ++reads;
  }, navigator: { clipboard: { writeText: async value => {
    if (reads > 1) throw Error("blocked");
    copied = value;
  } } } });
  assert.equal(reads, 0);
  await $("#logs-open").onclick();
  assert.equal($("#logs-text").scrollTop, 0);
  assert.equal(copied, undefined);
  await $("#logs-copy").onclick();
  assert.equal(copied, "log 1");
  assert.equal($("#logs-status").textContent, "copiedLogs");
  await $("#logs-open").onclick();
  await $("#logs-copy").onclick();
  assert.equal($("#logs-text").value, "log 2");
  assert.equal(selected, true);
  assert.equal($("#logs-status").textContent, "manualCopy");
});

test("无归属对话按 thread-home 分组，排除同名项目、普通文件夹和浮动工作区，保留真实工作区统计", async () => {
  const group = "folder-workspace:thread-home-one";
  const worktrees = [
    ["regular", "home"], ["folder:a", group], ["folder:b", group],
    ["folder:c", "folder-workspace:other"], ["global-floating-terminal", "global-floating-terminal"],
  ].map(([worktreeId, repoId]) => ({ worktreeId, repoId, displayName: "Home", agents: [] }));
  const snapshots = [];
  const usage = usageTracker(async () => [{ session: "folder:a", workspace: "folder:a", thread: "t", tokens: 17 }]);
  await usage.refresh();
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "home", displayName: "Home" }] };
    if (method === "worktree.ps") return { worktrees };
    if (method === "chat.inventory") return { complete: true, snapshots };
    throw Error(method);
  }, { usage });
  assert.deepEqual((await read()).projects.map(p => p.name), ["Home"]);
  for (const { worktreeId: worktree } of worktrees)
    snapshots.push({ worktree, tabs: [{ id: "tab-" + worktree, sessionId: worktree, type: "agent-session" }] });
  const { projects, unassigned: section } = await read();
  assert.equal(projects.length, 1);
  const [home] = projects;
  assert.equal(section.unassigned, true);
  assert.deepEqual(section.items.map(w => w.key), ["folder:a", "folder:b"]);
  assert.equal(section.tokens, 17);
  assert.equal(section.items[0].items[0].tokens, 17);
  assert.deepEqual(home.items.map(w => w.key), ["regular"]);
  worktrees[1].repoId = "home";
  const moved = await read();
  assert.deepEqual(moved.unassigned.items.map(w => w.key), ["folder:b"]);
  assert.deepEqual(moved.projects[0].items.map(w => w.key), ["regular", "folder:a"]);
});

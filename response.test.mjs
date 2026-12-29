import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, appendFile, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { readProgress, responseMonitor, responseStats } from "./response.mjs";

const now = Date.now();
function sampledMonitor(...args) {
  const monitor = responseMonitor(...args);
  return async (targets, time) => {
    await monitor.refresh(targets, time);
    return monitor.apply(targets, time);
  };
}
function line(type, time, extra = {}) {
  return (
    JSON.stringify({
      timestamp: new Date(time).toISOString(),
      type: type.startsWith("task_") ? "event_msg" : "response_item",
      payload: { type, ...extra },
    }) + "\n"
  );
}
async function fixture(t) {
  const dir = await mkdtemp(tmpdir() + "/rail-ai-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir + "/thread.jsonl";
}

test("首次取十轮，半行只入账一次，未变化复用缓存，截断重置", async (t) => {
  const path = await fixture(t);
  await writeFile(
    path,
    Array.from({ length: 11 }, (_, i) =>
      line("task_complete", now, { time_to_first_token_ms: i * 500 }),
    ).join("") +
      line("task_complete", now, { time_to_first_token_ms: null }) +
      line("task_complete", now, { time_to_first_token_ms: 222 }).trim(),
  );
  const first = await readProgress(path);
  const r = responseStats("done", first, [], now);
  assert.deepEqual(
    [r.trend.length, r.ms, r.median, r.p90, r.status],
    [10, 5000, 2750, 4500, "slowFirst"],
  );
  assert.deepEqual(
    r.trend,
    Array.from({ length: 10 }, (_, i) => 500 * (i + 1)),
  );
  assert.equal(await readProgress(path, first), first);
  await appendFile(path, "\n");
  const next = await readProgress(path, first);
  assert.deepEqual(
    next.samples.slice(0, 2).map((s) => s.ms),
    [222, 5000],
  );
  const idle = responseStats("done", next, [], now + 300000);
  assert.equal(idle.status, "idle");
  assert.equal(idle.ms, 222);
  await writeFile(path, line("task_started", now));
  assert.equal((await readProgress(path, next)).samples.length, 0);
});

test("并行工具全部返回后重新计时，输出清除重试，等待确认不报警", async (t) => {
  const path = await fixture(t);
  await writeFile(
    path,
    line("task_started", now - 80000) +
      line("function_call", now - 70000, { call_id: "a" }) +
      line("custom_tool_call", now - 60000, { call_id: "b" }) +
      line("function_call_output", now - 50000, { call_id: "a" }),
  );
  let data = await readProgress(path);
  assert.equal(responseStats("run", data, [], now).status, "tool");
  await appendFile(
    path,
    line("custom_tool_call_output", now, { call_id: "b" }),
  );
  data = await readProgress(path, data);
  for (const [delay, status] of [
    [0, "waiting"],
    [10000, "slow"],
    [30000, "stalled"],
  ])
    assert.equal(responseStats("run", data, [], now + delay).status, status);
  assert.equal(responseStats("wait", data, [], now + 40000).status, "confirm");
  const retries = [{ time: now + 100, attempt: 3 }];
  assert.equal(responseStats("run", data, retries, now + 200).attempt, 3);
  await appendFile(path, line("message", now + 300, { role: "assistant" }));
  data = await readProgress(path, data);
  assert.equal(responseStats("run", data, retries, now + 400).status, "output");
  assert.equal(responseStats("run", data, null, now + 400).retries, null);
});

test("批量采样隔离前后台，完成后不再查询，切换后不串状态", async () => {
  let batches = [];
  const monitor = sampledMonitor(
    async (ids) => {
      batches.push(ids);
      return ids.map((id) => ({
        id,
        session: id,
        path: homedir() + "/.codex/" + id + ".jsonl",
      }));
    },
    async () => [{ id: "b", time: now - 1000, attempt: 2 }],
    async (path) => ({
      samples: [],
      tools: new Map(),
      progress:
        path.endsWith("b.jsonl") && batches.length < 3 ? now - 35000 : null,
    }),
  );
  const a = { session: "a", state: "done", row: { active: true } };
  const b = { session: "b", state: "run", row: { active: false } };
  assert.equal((await monitor([a, b], now)).status, "idle");
  assert.equal(b.row.response.status, "retrying");
  b.row = { active: true };
  assert.equal((await monitor([b], now + 100)).attempt, 2);
  assert.equal((await monitor([b], now + 16000)).status, "stalled");
  b.state = "done";
  assert.equal((await monitor([b], now + 17000)).status, "idle");
  await monitor([b], now + 40000);
  assert.deepEqual(batches, [["a", "b"], ["b"], ["b"]]);
});

test("完成通知早于日志时补读一次，重试日志不可用不影响首 Token", async () => {
  let reads = 0;
  const monitor = sampledMonitor(
    async () => [
      { session: "a", id: "a", path: homedir() + "/.codex/a.jsonl" },
    ],
    async () => {
      throw Error("暂不可用");
    },
    async () =>
      ++reads === 1
        ? { samples: [], progress: now - 100, tools: new Map() }
        : {
            samples: [{ time: now, ms: 1234 }],
            progress: null,
            tools: new Map(),
          },
  );
  const targets = [{ session: "a", state: "done", row: { active: true } }];
  assert.equal((await monitor(targets, now)).ms, null);
  const result = await monitor(targets, now + 5000);
  assert.equal(result.ms, 1234);
  assert.equal(result.retries, null);
  await monitor(targets, now + 10000);
  assert.equal(reads, 2);
});

test("命令返回后更新推理阶段，不暴露工具输入", async (t) => {
  const path = await fixture(t);
  await writeFile(
    path,
    line("task_started", now - 2000) +
      line("custom_tool_call", now - 1000, {
        name: "exec",
        call_id: "a",
        input: "private",
      }),
  );
  let state = await readProgress(path);
  const stats = () => responseStats("run", state, [], now);
  assert.equal(stats().status, "command");
  assert.ok(!JSON.stringify(stats()).includes("private"));
  await appendFile(
    path,
    line("custom_tool_call_output", now - 500, { call_id: "a" }) +
      line("reasoning", now),
  );
  state = await readProgress(path, state);
  assert.equal(stats().status, "reasoning");
});

test("每条对话只显示自己主线程近 30 秒的输出速度，读增量不重复计数", async t => {
  const path = await fixture(t);
  const count = (time, output_tokens) => JSON.stringify({
    timestamp: new Date(time).toISOString(), type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { output_tokens } } },
  }) + "\n";
  await writeFile(path, count(now - 60000, 1000) + count(now - 1000, 1300));
  const monitor = sampledMonitor(
    async ids => ids.map(id => ({ id, session: id, path: homedir() + "/.codex/" + id + ".jsonl" })),
    async () => [],
    (file, prior) => file.endsWith("b.jsonl") ? readProgress(path, prior) :
      { samples: [{ time: now, ms: 1450 }], tools: new Map() },
  );
  const a = { session: "a", state: "done", row: { active: true } };
  const b = { session: "b", state: "run", row: {} };
  await monitor([a,b], now);
  assert.equal(a.row.response.ms, 1450);
  assert.equal(a.row.response.speed, undefined);
  assert.equal(b.row.response.speed, 10);
  await appendFile(path, count(now + 2000, 1360));
  await monitor([a,b], now + 5000);
  assert.equal(b.row.response.speed, 12);
  await monitor([a,b], now + 35000);
  assert.equal(b.row.response.speed, undefined);
});

test("状态连发即时更新，采样间隔内不重复读，不沿用上轮告警或探测", async () => {
  let lookups = 0, retries = 0, reads = 0;
  const monitor = sampledMonitor(
    async () => {
      lookups++;
      return [{ session: "a", id: "a", provider: "openai", path: homedir() + "/.codex/a.jsonl" }];
    },
    async () => { retries++; return []; },
    async () => ({
      samples: [{ time: now - 90000, ms: 1000 }],
      progress: ++reads === 1 ? now - 40000 : null, tools: new Map(),
    }),
  );
  const t = { session: "a", state: "run", started: now - 60000, row: { active: true } };
  assert.equal((await monitor([t], now)).probeSince, now - 40000);
  for (const [state, label] of [["wait", "confirm"], ["monitoring", "background"], ["fail", "failed"],
    ["interrupted", "interrupted"], ["cancelled", "cancelled"], ["superseded", "superseded"],
    ["unknownResult", "unknownResult"]]) {
    t.state = state;
    const r = await monitor([t], now + 100);
    assert.equal(r.status, label);
    assert.equal(r.probeSince, undefined);
  }
  t.state = "run";
  const old = await monitor([t], now + 150);
  assert.equal(old.waiting, null);
  assert.equal(old.status, "running");
  assert.equal(old.probeSince, undefined);
  t.started = now + 200;
  const resumed = await monitor([t], now + 300);
  assert.equal(resumed.waiting, t.started);
  assert.equal(resumed.probeSince, undefined);
  assert.deepEqual([lookups, retries, reads], [1, 1, 1]);
  t.state = "done";
  await monitor([t], now + 5000);
  await monitor([t], now + 10000);
  assert.deepEqual([lookups, retries, reads], [2, 2, 2]);
});

test("原生工具名仅补充执行中的未知工具，保留并行判断，不泄露名称", () => {
  const data = { samples: [], tools: new Map([["a", "tool"]]), progress: now - 40000 };
  const status = name => responseStats("run", data, [], now, 0, name).status;
  assert.equal(status("shell"), "command");
  assert.equal(status("private"), "tool");
  data.tools.set("b", "editing");
  assert.equal(status("shell"), "parallel");
  data.tools.delete("a");
  assert.equal(status("shell"), "editing");
  data.tools.clear();
  assert.equal(status("shell"), "stalled");
});

test("无开始时间的短回合不沿用旧卡顿，回到完成状态也会补读", async () => {
  let reads = 0;
  const monitor = sampledMonitor(
    async () => [{ session: "a", id: "a", provider: "openai", path: homedir() + "/.codex/a.jsonl" }],
    async () => [],
    async () => ({
      samples: [{ time: now - 60000, ms: ++reads * 1000 }],
      tools: new Map(), progress: null,
    }),
  );
  const t = { session: "a", state: "done", row: { active: true } };
  assert.equal((await monitor([t], now)).ms, 1000);
  t.state = "run";
  assert.equal((await monitor([t], now + 500)).probeSince, undefined);
  t.state = "done";
  assert.equal((await monitor([t], now + 700)).ms, 1000);
  assert.equal((await monitor([t], now + 5000)).ms, 2000);
});

test("慢采样不靠旧进展触发探测，切换和重开后丢弃旧结果", async () => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const monitor = responseMonitor(
    async ids => ids.map(id => ({ session: id, id, provider: "openai", path: homedir() + "/.codex/" + id + ".jsonl" })),
    async () => [],
    async () => {
      if (++reads === 2) await gate.promise;
      return { samples: [], tools: new Map(), progress: now - 7000, output: "output" };
    },
  );
  const a = { session: "a", state: "run", row: { active: true } };
  await monitor.refresh([a], now);
  const pending = monitor.refresh([a], now + 5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(monitor.apply([a], now + 5000).probeSince, undefined);
  assert.equal(monitor.apply([a], now + 30000).waiting, null);
  const b = { session: "b", state: "run", row: { active: true } };
  monitor.refresh([b], now + 31000);
  assert.equal(monitor.apply([b], now + 31000).probeSince, undefined);
  monitor.refresh([a], now + 32000);
  gate.resolve();
  await pending;
  assert.equal(monitor.apply([a], now + 32000).probeSince, undefined);
  assert.equal(reads, 2);
});

test("后台线程查询失败时不阻塞，下一轮恢复后显示最近输出", async () => {
  let attempts = 0;
  const monitor = responseMonitor(
    async () => {
      if (++attempts === 1) throw Error("offline");
      return [{ session: "a", id: "a", path: homedir() + "/.codex/a.jsonl" }];
    },
    async () => [],
    async () => ({ samples: [], tools: new Map(), progress: now + 4500, output: "output" }),
  );
  const targets = [{ session: "a", state: "run", row: { active: true } }];
  await monitor.refresh(targets, now);
  assert.match(monitor.apply(targets, now).hint, /暂不可用/);
  await monitor.refresh(targets, now + 5000);
  assert.equal(monitor.apply(targets, now + 10000).status, "output");
});

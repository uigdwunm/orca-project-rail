import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, appendFile, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { readProgress, responseMonitor, responseStats } from "./response.mjs";

const now = Date.now();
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
    [r.n, r.ms, r.median, r.p90, r.status],
    [10, 5000, 2750, 4500, "较慢"],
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
  assert.equal(idle.status, "空闲");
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
  assert.equal(responseStats("run", data, [], now).status, "工具执行");
  await appendFile(
    path,
    line("custom_tool_call_output", now, { call_id: "b" }),
  );
  data = await readProgress(path, data);
  for (const [delay, status] of [
    [0, "等待中"],
    [10000, "响应较慢"],
    [30000, "疑似卡住"],
  ])
    assert.equal(responseStats("run", data, [], now + delay).status, status);
  assert.equal(responseStats("wait", data, [], now + 40000).alert, null);
  const retries = [{ time: now + 100, attempt: 3 }];
  assert.equal(responseStats("run", data, retries, now + 200).attempt, 3);
  await appendFile(path, line("message", now + 300, { role: "assistant" }));
  data = await readProgress(path, data);
  assert.equal(responseStats("run", data, retries, now + 400).status, "已输出");
  assert.equal(responseStats("run", data, null, now + 400).retries, null);
});

test("批量采样隔离前后台，完成后不再查询，切换后不串状态", async () => {
  let batches = [];
  const monitor = responseMonitor(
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
  assert.equal((await monitor([a, b], now)).status, "空闲");
  assert.equal(b.row.networkAlert, "刚重试");
  b.row = { active: true };
  assert.equal((await monitor([b], now + 100)).attempt, 2);
  assert.equal((await monitor([b], now + 16000)).alert, "疑似卡住");
  b.state = "done";
  assert.equal((await monitor([b], now + 17000)).alert, null);
  assert.equal(b.row.networkAlert, undefined);
  await monitor([b], now + 40000);
  assert.deepEqual(batches, [["a", "b"], ["b"], ["b"]]);
});

test("完成通知早于日志时补读一次，重试日志不可用不影响首 Token", async () => {
  let reads = 0;
  const monitor = responseMonitor(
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
  assert.equal(stats().status, "执行命令");
  assert.ok(!JSON.stringify(stats()).includes("private"));
  await appendFile(
    path,
    line("custom_tool_call_output", now - 500, { call_id: "a" }) +
      line("reasoning", now),
  );
  state = await readProgress(path, state);
  assert.equal(stats().status, "推理更新");
});

test("每条对话只显示自己主线程近 30 秒的输出速度，读增量不重复计数", async t => {
  const path = await fixture(t);
  const count = (time, output_tokens) => JSON.stringify({
    timestamp: new Date(time).toISOString(), type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { output_tokens } } },
  }) + "\n";
  await writeFile(path, count(now - 60000, 1000) + count(now - 1000, 1300));
  const monitor = responseMonitor(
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

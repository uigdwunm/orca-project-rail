import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedUsage, usageTracker } from "./usage.mjs";
import { todayReader } from "./overview.mjs";

test("慢查询跨过 5 秒仍共享，过期后只刷新一次", async () => {
  let time = 0, calls = 0;
  const gate = Promise.withResolvers();
  const load = sharedUsage(async () => {
    calls++;
    await gate.promise;
    return { rows: [], missing: 0 };
  }, () => time);
  const first = load();
  time += 6000;
  const second = load();
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  await load();
  time += 4999;
  await load();
  assert.equal(calls, 2);
  time++;
  await load();
  assert.equal(calls, 3);
});

test("午夜前的慢查询结束后，今日概览重新读取 DSH 用量", async () => {
  let time = new Date(2026, 2, 15, 23, 59, 59).getTime(), calls = 0;
  const gate = Promise.withResolvers();
  const load = sharedUsage(async () => {
    const today = ++calls === 1 ? 90 : 2;
    await gate.promise;
    return { rows: [{ provider: "DSH", thread: "one", today }], missing: 0 };
  }, () => time);
  const previous = load();
  await Promise.resolve();
  time += 1000;
  const current = todayReader(load)(time);
  gate.resolve();
  await previous;
  assert.equal((await current).today, 2);
  assert.equal(calls, 2);
});

test("首次读取失败即提示，共享样本保持相同结果，成功后清除提示", async () => {
  let time = 0, calls = 0;
  const row = { session: "s", thread: "t", workspace: "w", tokens: 10 };
  const load = sharedUsage(async () => {
    if (++calls <= 2) throw Error("offline");
    return { rows: [{ ...row, tokens: 15 }], missing: 0 };
  }, () => time);
  const tracker = usageTracker(load);
  const display = async () => {
    await tracker.refresh();
    const chat = { sessionId: "s" };
    const warning = tracker.apply([], { items: [chat] });
    return [chat.tokens, !!warning];
  };
  assert.deepEqual(await display(), [null, true]);
  assert.deepEqual(await display(), [null, true]);
  assert.equal(calls, 1);
  time += 5000;
  assert.deepEqual(await display(), [null, true]);
  time += 5000;
  assert.deepEqual(await display(), [15, false]);
});

test("概览每 15 秒采集系统指标，期间今日用量随每轮刷新", async t => {
  const { channel } = await import("node:diagnostics_channel");
  const { overviewReader } = await import("./overview.mjs");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 2, 15, 12) });
  let commands = 0, ticks = 0;
  const processes = channel("child_process");
  const count = () => commands++;
  processes.subscribe(count);
  t.after(() => processes.unsubscribe(count));
  const read = overviewReader(async () => ({
    rows: [{ provider: "DSH", thread: "one", today: ++ticks }], missing: 0,
  }));
  const [first, concurrent] = await Promise.all([read(), read()]);
  assert.equal(first.usage.today, 1);
  assert.equal(concurrent.usage.today, 1);
  const initial = commands;
  assert.ok(initial > 0);
  for (const tick of [2, 3, 4]) {
    t.mock.timers.tick(5000);
    const data = await read();
    assert.equal(data.usage.today, tick);
    assert.equal(commands, tick === 4 ? initial * 2 : initial);
  }
  t.mock.timers.tick(60000);
  assert.equal(commands, initial * 2);
  await read();
  assert.equal(commands, initial * 3);
});

test("部分来源失败时保留缺失线程，已读到的值照常更新，恢复后清除过期数据", async () => {
  const main = { session: "s", workspace: "w", thread: "a", tokens: 30 };
  const child = { ...main, thread: "b", tokens: 10, state: "closed" };
  const dsh = { ...main, thread: "dsh:c", provider: "DSH", tokens: 20 };
  let sample = { rows: [main, child, child, dsh], missing: 0 };
  const tracker = usageTracker(async () => sample);
  async function display() {
    await tracker.refresh();
    const row = { sessionId: "s" };
    const project = { items: [{ key: "w", items: [row] }] };
    const warning = tracker.apply([project]);
    return [project.tokens, row.tokens, row.agents?.length ?? 0, !!warning];
  }
  assert.deepEqual(await display(), [60, 60, 1, false]);
  sample = { rows: [{ ...dsh, tokens: 25 }], missing: 1, incomplete: ["Codex"] };
  assert.deepEqual(await display(), [65, 65, 1, true]);
  // A successful Codex read can now drop the child even if DSH is offline.
  sample = { rows: [main], missing: 1, incomplete: ["DSH"] };
  assert.deepEqual(await display(), [55, 55, 0, true]);
  sample = { rows: [main, dsh], missing: 0 };
  assert.deepEqual(await display(), [50, 50, 0, false]);
});

test("当天新线程按数据库累计去重，非活跃线程无需日志，数值修正立即生效", async () => {
  const { tokenMeter } = await import("./overview.mjs");
  const meter = tokenMeter();
  const now = new Date(2026, 2, 15, 12).getTime();
  const row = {
    thread: "new", model: "test", created: new Date(now).setHours(0, 0, 0, 0) / 1000,
    updated: now / 1000 - 60, tokens: 720,
  };
  assert.deepEqual(await meter([row, row], now), {
    today: 720, parts: [{ provider: "Codex", model: "test", tokens: 720 }],
    speed: 0, missing: 0,
  });
  assert.equal((await meter([{ ...row, tokens: 480 }], now + 5000)).today, 480);
});

test("活跃新线程只回溯到速度基线，次日重新按午夜计算", async t => {
  const { tokenMeter } = await import("./overview.mjs");
  const { mkdtemp, writeFile, appendFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(tmpdir() + "/rail-speed-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = root + "/chat.jsonl", meter = tokenMeter(root);
  const midnight = new Date(2026, 2, 16).getTime();
  const event = (ms, total, out) => JSON.stringify({
    timestamp: new Date(midnight + ms).toISOString(), type: "event_msg",
    payload: { type: "token_count", info: {
      total_token_usage: { total_tokens: total, output_tokens: out },
    } },
  }) + "\n";
  // Malformed older data must not be parsed past the required baseline.
  await writeFile(path, '"token_count" "total_token_usage"\n' +
    event(-60000, 500, 100) + event(-5000, 800, 160));
  const row = { thread: "new", path, tokens: 850, created: midnight / 1000 - 120,
    updated: midnight / 1000 - 5 };
  const empty = await meter([{ ...row, tokens: 0, path: root + "/not-yet.jsonl" }], midnight - 5000);
  assert.deepEqual(empty, { today: 0, parts: [], speed: 0, missing: 0 });
  const first = await meter([row], midnight - 4000);
  assert.deepEqual([first.today, first.speed, first.missing], [850, 2, 0]);
  await appendFile(path, event(-3000, 900, 190));
  const next = await meter([{ ...row, tokens: 900 }], midnight - 2000);
  assert.deepEqual([next.today, next.speed], [900, 3]);
  await appendFile(path, event(1000, 1000, 220));
  const tomorrow = await meter([{ ...row, tokens: 1000, updated: midnight / 1000 + 1 }], midnight + 2000);
  assert.deepEqual([tomorrow.today, tomorrow.speed, tomorrow.missing], [100, 4, 0]);
});

test("新线程日志缺失只影响速度，今日累计随数据库更新并保留失败提示", async () => {
  const now = new Date(2026, 2, 15, 12).getTime();
  const row = { thread: "a", created: now / 1000 - 90, updated: now / 1000, tokens: 100 };
  const read = todayReader(async () => ({ rows: [row], missing: 0 }));
  assert.equal((await read(now)).today, 100);
  row.tokens = 220;
  const second = await read(now + 5000);
  assert.deepEqual([second.today, second.missing], [220, 1]);
  assert.equal((await read(now + 40000)).missing, 0);
});

test("概览重复读取同一失败样本始终显示缺失，恢复后可显示真实的零", async () => {
  let now = new Date(2026, 2, 15, 12).getTime(), calls = 0;
  const read = todayReader(sharedUsage(async () => {
    calls++;
    return { rows: [], missing: calls === 1 ? 1 : 0 };
  }, () => now));
  for (let i = 0; i < 2; i++) {
    const result = await read(now);
    assert.equal(result.missing, 1);
    assert.equal(result.today, null);
    assert.equal(result.speed, null);
    now += 500;
  }
  assert.equal(calls, 1);
  now += 5000;
  const result = await read(now);
  assert.deepEqual([result.today, result.speed, result.missing], [0, 0, 0]);
});

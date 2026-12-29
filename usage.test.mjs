import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedUsage, usageTracker } from "./usage.mjs";
import { todayReader } from "./overview.mjs";

test("Orca 原生统计按会话关联累计，今日直接计入外部用量，跨日不重复计算", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { orcaUsageReader } = await import("./usage.mjs");
  const dir = mkdtempSync(tmpdir() + "/rail-native-");
  t.after(() => rmSync(dir, { recursive: true }));
  const db = dir + "/orca.db", store = new DatabaseSync(db);
  store.exec(`CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE agent_session_past_conversations(session_id,provider,native_id);
    INSERT INTO agent_session_past_conversations VALUES ('a','muse','same'),('a','claude','same');`);
  for (const [session, provider, handle] of [
    ["a", "claude", { sessionId: "same" }], ["b", "opencode", { nativeId: "same" }],
    ["c", "opencode2", { nativeId: "second" }],
  ]) store.prepare("INSERT INTO agent_session_records VALUES (?,?)").run(session, JSON.stringify({
    provider, location: { workspaceId: "w", executionHostId: "local" }, providerHandleChain: [{ handle }],
  }));
  store.close();
  const read = orcaUsageReader(dir, db);
  const now = new Date(2026, 2, 15, 23, 59).getTime(), day = "2026-03-15";
  const write = (name, sessions, dailyAggregates, enabled = true) =>
    writeFileSync(dir + "/orca-" + name + "-usage.json", JSON.stringify({
      scanState: { enabled }, sessions, dailyAggregates,
    }));
  assert.equal((await read(now)).missing, 0);
  write("claude", [{ sessionId: "same", model: "A", totalInputTokens: 10, totalOutputTokens: 5,
    totalCacheReadTokens: 20, totalCacheWriteTokens: 4, totalCacheWrite1hTokens: 3 }],
    [{ day, model: "A", inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, cacheWrite1hTokens: 3 }]);
  write("muse", [{ sessionId: "same", primaryModel: "M", totalTokens: 21 }],
    [{ day, model: "M", totalTokens: 20 }, { day: "2026-03-16", model: "M", totalTokens: 3 }]);
  write("opencode", [{ sessionId: "same", totalTokens: 30 }, { sessionId: "second", totalTokens: 40 },
    { sessionId: "external", totalTokens: 999 }], [{ day, model: "O", totalTokens: 999 }]);
  write("codex", [], [{ day, totalTokens: 9999 }]);
  const load = async () => {
    const sample = await read(now);
    return { ...sample, rows: [...sample.rows, { provider: "DSH", thread: "dsh:same",
      session: "a", workspace: "w", tokens: 10, today: 5 }] };
  };
  const tracker = usageTracker(load);
  await tracker.refresh();
  const w = { key: "w", items: ["a", "b", "c"].map(sessionId => ({ sessionId })) };
  const p = { items: [w] };
  assert.equal(tracker.apply([p]), "");
  assert.deepEqual(w.items.map(chat => chat.tokens), [70, 30, 40]);
  assert.equal(p.tokens, 140);
  const today = await todayReader(load)(now);
  assert.equal(today.today, 1034);
  assert.equal(today.speed, 0);
  assert.equal(today.missing, 0);
  assert.equal(today.parts.find(p => p.model === "A").tokens, 10);
  const tomorrow = now + 60000;
  assert.equal((await todayReader(() => read(tomorrow))(tomorrow)).today, 3);
  write("muse", [], [{ day, totalTokens: 8888 }], false);
  write("opencode", [{ sessionId: "same", totalTokens: -1 }], []);
  const partial = await read(now);
  assert.deepEqual(partial.incomplete, ["OpenCode"]);
  assert.deepEqual(partial.rows.map(r => r.tokens), [39]);
  write("opencode", [{ sessionId: "same", totalTokens: 42 }], []);
  assert.equal((await read(now)).rows.find(r => r.session === "b").tokens, 42);
});

test("跨工具切换保留 Codex 子线程和 DSH 历史用量，切回后不重复计入", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { zstdCompressSync } = await import("node:zlib");
  const { readUsage, readDshLinks } = await import("./usage.mjs");
  const { dshReader } = await import("./dsh.mjs");
  const dir = mkdtempSync(tmpdir() + "/rail-switch-");
  const db = dir + "/orca.db", codex = dir + "/codex.db", orch = dir + "/orch.db";
  const store = new DatabaseSync(db);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const now = new Date(2026, 2, 15, 12).getTime();
  const start = now / 1000 - 120;
  const threads = new DatabaseSync(codex);
  threads.exec(`CREATE TABLE threads(id,tokens_used,agent_nickname,created_at,rollout_path,updated_at,model);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);
    INSERT INTO threads VALUES ('a',100,NULL,${start},NULL,${start},'gpt'),
      ('child',20,'Atlas',${start},NULL,${start},'gpt'), ('b',30,NULL,${start},NULL,${start},'gpt'),
      ('remote',999,NULL,${start},NULL,${start},'gpt');
    INSERT INTO thread_spawn_edges VALUES ('a','child','closed');`);
  threads.close();
  store.exec(`CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json);
    CREATE TABLE agent_session_past_conversations(session_id,provider,native_id);
    INSERT INTO agent_session_past_conversations VALUES ('s','claude','remote'), ('other','codex','remote'),
      ('deleted','codex','remote'), ('s','dsh','');
    INSERT INTO agent_session_records VALUES ('other','{"location":{"executionHostId":"remote","workspaceId":"w"}}');`);
  const save = (provider, handle) => store.prepare("INSERT OR REPLACE INTO agent_session_records VALUES (?,?)")
    .run("s", JSON.stringify({
      provider, location: { workspaceId: "w", executionHostId: "local" },
      providerHandleChain: [{ handle }, { handle }], options: { model: "current" },
    }));
  save("codex", { threadId: "a" });
  const codexRows = () => readUsage(db, codex);
  assert.equal((await codexRows()).reduce((n, row) => n + row.tokens, 0), 120);
  store.exec("INSERT INTO agent_session_past_conversations VALUES ('s','codex','a')");
  save("dsh", { nativeId: "session-x" });
  assert.deepEqual((await codexRows()).map(row => row.thread), ["a", "child"]);

  const root = dir + "/logs";
  mkdirSync(root + "/project/x", { recursive: true });
  const frame = e => zstdCompressSync(Buffer.from(JSON.stringify(e) + "\n"));
  writeFileSync(root + "/project/x/session.v4.jsonl.zstd", Buffer.concat([
    frame({ type: "session", id: "session-x" }),
    frame({ type: "assistant/message", time: now, data: { usage: { totalTokens: 50 } } }),
  ]));
  const links = () => readDshLinks(db, orch);
  const dsh = dshReader(links, root);
  let time = now;
  const sample = async () => {
    const result = await dsh(time);
    assert.equal(result.missing, 0);
    return { rows: [...await codexRows(), ...result.rows] };
  };
  const tracker = usageTracker(sample), today = todayReader(sample);
  async function totals(expected) {
    await tracker.refresh();
    const chat = { sessionId: "s" }, w = { key: "w", items: [chat] }, p = { items: [w] };
    assert.equal(tracker.apply([p]), "");
    assert.deepEqual([chat.tokens, w.tokens, p.tokens, (await today(time)).today], Array(4).fill(expected));
    assert.equal(chat.agents.length, 1);
    time += 31000; // Force a fresh DSH lookup after each switch.
  }
  await totals(170);
  const dispatches = new DatabaseSync(orch);
  dispatches.exec(`CREATE TABLE dispatch_contexts(creator_orca_session_id,assignee_orca_session_id,dispatched_at);
    INSERT INTO dispatch_contexts VALUES ('parent','s',1);`);
  dispatches.close();
  store.exec("INSERT INTO agent_session_past_conversations VALUES ('s','dsh','session-x')");
  save("codex", { threadId: "b" });
  await totals(200);
  const [historical] = await links();
  assert.equal(historical.model, null);
  assert.equal(historical.coordinator, "parent");
  store.exec("INSERT INTO agent_session_past_conversations VALUES ('s','codex','b')");
  save("codex", { threadId: "a" });
  await totals(200);
  save("dsh", { nativeId: "x" });
  assert.equal((await links()).length, 1);
  await totals(200);
  save("claude", { sessionId: "other" });
  await totals(200);
  store.exec("DROP TABLE agent_session_past_conversations");
  save("dsh", { nativeId: "session-x" });
  assert.deepEqual((await links()).map(row => row.id), ["x"]);
  assert.deepEqual(await codexRows(), []);
  store.exec("CREATE TABLE agent_session_past_conversations(session_id,provider)");
  await assert.rejects(codexRows(), /no such column/i);
});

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
  const states = [];
  const tracker = usageTracker(load, (key, state) => states.push([key, state]));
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
  assert.deepEqual(states, [["usage", "failed"], ["usage", "failed"], ["usage", "ok"]]);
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

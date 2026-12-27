import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { handshake, networkReader } from "./network.mjs";
import { responseMonitor } from "./response.mjs";

test("只建 TLS 连接，成功、解析错误、断开和超时都关闭连接", async () => {
  for (const [event, error] of [
    ["secureConnect", null],
    ["error", "解析失败"],
    ["close", "连接断开"],
    [null, "超时"],
  ]) {
    const socket = new EventEmitter();
    let destroyed = false;
    socket.destroy = () => {
      destroyed = true;
    };
    const result = handshake((options) => {
      assert.deepEqual(options, {
        host: "chatgpt.com",
        port: 443,
        servername: "chatgpt.com",
        rejectUnauthorized: true,
      });
      return socket;
    }, 20);
    if (event) socket.emit(event, { code: "ENOTFOUND" });
    const sample = await result;
    if (error) assert.equal(sample.error, error);
    else assert.ok(sample.ms >= 0);
    if (event !== "close") assert.ok(destroyed);
  }
});

test("不足十秒不探测，连续刷新共享结果，新进展后停止", async () => {
  let time = 20000,
    calls = 0;
  const read = networkReader(
    async () => ({ ms: ++calls }),
    () => time,
  );
  assert.equal(read(undefined), null);
  assert.equal(read(10001), null);
  const first = read(10000);
  assert.equal(read(10000), first);
  assert.equal((await first).ms, 1);
  time += 9999;
  assert.equal((await read(10000)).ms, 1);
  time++;
  assert.equal((await read(10000)).ms, 2);
  assert.equal(read(time), null);
  assert.equal(calls, 2);
});

test("仅当前对话达到等待阈值才触发，重试保留，工具、恢复、非目标提供商均跳过", async () => {
  const start = Date.now();
  let progress = start,
    provider = "custom",
    tools = new Map(),
    retries = [];
  const monitor = responseMonitor(
    async (ids) =>
      ids.map((id) => ({
        session: id,
        id,
        path: homedir() + "/.codex/" + id + ".jsonl",
        provider,
      })),
    async () => retries,
    async () => ({ samples: [], tools, progress }),
  );
  const row = { active: false };
  const snapshot = async (offset, state = "run") => {
    const targets = [{ session: "a", row, state, started: start }];
    await monitor.refresh(targets, start + offset);
    return monitor.apply(targets, start + offset);
  };
  assert.equal((await snapshot(10000)).probeSince, undefined);
  row.active = true;
  assert.equal((await snapshot(10001)).probeSince, start);
  retries = [{ time: start + 14000, id: "a", attempt: 1 }];
  const retry = await snapshot(15000);
  assert.equal(retry.status, "retrying");
  assert.equal(retry.probeSince, start);
  tools.set("tool", "command");
  assert.equal((await snapshot(20000)).probeSince, undefined);
  tools.clear();
  progress = start + 24000;
  assert.equal((await snapshot(25000)).probeSince, undefined);
  provider = "other";
  assert.equal((await snapshot(40000)).probeSince, undefined);
  assert.equal((await snapshot(45000, "done")).probeSince, undefined);
});

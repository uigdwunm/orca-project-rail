import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { win32, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, access, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { isSessionLog, orcaPaths } from "./platform.mjs";
import { nativeSql } from "./usage.mjs";

test("优先使用宿主提供的 CLI 绝对路径，其他资源仍按应用和配置目录定位", t => {
  const file = fs.statSync(process.execPath);
  t.mock.method(fs, "statSync", () => file);
  t.mock.method(fs, "accessSync", () => {});
  for (const [os, exe, command] of [
    ["darwin", "/Applications/Orca.app/Contents/MacOS/Orca", "/Volumes/外置 Disk/bin/orca"],
    ["linux", "/opt/Orca/orca", "/custom/bin/orca-ide"],
    ["win32", "C:\\Orca\\Orca.exe", "D:\\Program Files\\新版本\\orca.exe"],
  ]) {
    const original = orcaPaths(os, exe, {}, "/home/test");
    const actual = orcaPaths(os, exe, { ORCA_CLI_COMMAND: command }, "/home/test");
    assert.deepEqual(actual, { ...original, cli: command });
    if (os === "win32") assert.deepEqual(orcaPaths(os, exe, { ORCA_CLI_COMMAND: "\\bin\\orca.exe" }, "/home/test"), original);
    for (const value of ["", "orca", "./orca", command + "\0bad", undefined])
      assert.deepEqual(orcaPaths(os, exe, { ORCA_CLI_COMMAND: value }, "/home/test"), original);
  }
});

test("宿主 CLI 缺失、指向目录或不可执行时沿用原定位", async t => {
  const dir = await mkdtemp(join(tmpdir(), "rail-cli-"));
  t.after(() => rm(dir, { recursive: true }));
  const resolve = command => orcaPaths(process.platform, process.execPath, { ORCA_CLI_COMMAND: command }, dir).cli;
  const fallback = resolve(undefined);
  assert.equal(resolve(process.execPath), process.execPath);
  assert.equal(resolve(join(dir, "missing")), fallback);
  assert.equal(resolve(dir), fallback);
  if (process.platform !== "win32") {
    const file = join(dir, "orca");
    await writeFile(file, "", { mode: 0o600 });
    assert.equal(resolve(file), fallback);
  }
});

test("Windows 自定义安装目录下的 Electron 和 Bun Worker 找到同一套 Orca 文件", () => {
  const base = "D:\\Program Files\\Orca";
  const home = "C:\\Users\\小明";
  const env = { APPDATA: "F:\\Roaming" };
  const app = orcaPaths("win32", base + "\\Orca.exe", env, home);
  assert.equal(app.cli, base + "\\resources\\bin\\orca.exe");
  assert.equal(app.client, base + "\\resources\\app.asar.unpacked\\out\\cli\\runtime\\client.js");
  assert.equal(app.sessions, "F:\\Roaming\\orca\\agent-session-domain.db");
  const bun = base + "\\resources\\runtime\\bun-aot\\orca-runtime.exe";
  assert.deepEqual(orcaPaths("win32", bun, env, home), app);
  env.ORCA_USER_DATA_PATH = "E:\\我的工作区";
  assert.equal(orcaPaths("win32", bun, env, home).orchestration, "E:\\我的工作区\\orchestration.db");
});

test("macOS 从当前应用定位运行时，不要求安装在 Applications", () => {
  const base = "/Volumes/External/Orca.app/Contents";
  const paths = orcaPaths("darwin", base + "/MacOS/Orca", {}, "/Users/example");
  assert.equal(paths.cli, base + "/Resources/bin/orca");
  assert.equal(paths.profile, "/Users/example/Library/Application Support/Orca");
  assert.deepEqual(orcaPaths("darwin", base + "/Resources/runtime/bun-aot/orca-runtime", {}, "/Users/example"), paths);
});

test("Windows 日志兼容长路径和混用分隔符，拒绝跨盘及越界路径", () => {
  const root = "C:\\Users\\小明/.codex";
  for (const file of ["C:\\Users\\小明\\.codex\\a.jsonl", "\\\\?\\C:\\Users\\小明\\.codex\\a.jsonl", "c:/users/小明/.codex/logs/a.jsonl"])
    assert.ok(isSessionLog(root, file, win32), file);
  for (const file of [root + "/../a.jsonl", root + "-other/a.jsonl", "D:/Users/小明/.codex/a.jsonl", root + "/test.db", "a.jsonl"])
    assert.equal(isSessionLog(root, file, win32), false, file);
});

test("内置 SQLite 只读联查带空格和中文的文件，不创建缺失的数据库", async t => {
  const dir = await mkdtemp(join(tmpdir(), "rail-sql-"));
  t.after(() => rm(dir, { recursive: true }));
  const main = join(dir, "main.db"), second = join(dir, "用量 #1.db");
  for (const file of [main, second]) {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE stats(n); INSERT INTO stats VALUES(21)");
    db.close();
  }
  const attach = "ATTACH '" + pathToFileURL(second).href.replaceAll("'", "''") + "?mode=ro' AS aux;";
  const [row] = await nativeSql(main, "SELECT a.n + b.n AS total FROM stats a, aux.stats b", attach);
  assert.equal(row.total, 42);
  await assert.rejects(nativeSql(main, "DELETE FROM stats"), /readonly/i);
  await assert.rejects(nativeSql(main, "DELETE FROM aux.stats", attach), /readonly/i);
  const missing = join(dir, "missing.db");
  await assert.rejects(nativeSql(missing, "SELECT 1"));
  await assert.rejects(access(missing), { code: "ENOENT" });
});

test("Windows 诊断只显示运行目录类别、相对资源位置和模块名", async () => {
  const { ModuleDiagnostic } = await import("./platform.mjs");
  const exe = "C:\\Users\\alice\\daemon-host-profiles\\secret\\Orca.exe";
  const { client } = orcaPaths("win32", exe, {}, "C:\\Users\\alice");
  for (const [spec, expected] of [[client, "client.js"], ["ws", "ws"],
    ["https://private-host/secret", "?"], ["ws?token=secret", "?"]]) {
    const cause = Object.assign(Error("Cannot find module '" + spec + "'\nRequire stack: " + exe),
      { code: "ERR_MODULE_NOT_FOUND" });
    const error = new ModuleDiagnostic(cause, "远程调用", "session.tabs.activate", exe, client);
    assert.equal(error.cause, cause);
    assert.equal(error.message.split(" · ")[3], expected);
    assert.match(error.message, /daemon-host\/resources\/app.asar.unpacked\/out\/cli\/runtime\/client.js/);
    assert.doesNotMatch(error.message, /secret|alice|private-host|token|Require stack/);
  }
});

test("Windows Bun 在首次远程请求前启用 CLI 内联配对存储，重复初始化不重设", async () => {
  const { prepareRemoteStore } = await import("./platform.mjs");
  const client = "D:\\orca\\resources\\app.asar.unpacked\\out\\cli\\runtime\\client.js";
  let calls = 0;
  const store = {
    environmentStoreRunsInline: () => calls > 0,
    useInlineEnvironmentStoreForCli() { calls++; },
  };
  const load = file => {
    assert.equal(file, "D:\\orca\\resources\\app.asar.unpacked\\out\\shared\\remote-runtime\\host-store\\runtime-environment-store-execution.js");
    return store;
  };
  assert.equal(prepareRemoteStore(load, client, "win32", true), "inline");
  assert.equal(prepareRemoteStore(load, client, "win32", true), "inline");
  assert.equal(calls, 1);
  const missing = () => { throw Error("not installed"); };
  assert.equal(prepareRemoteStore(missing, client, "win32", true), "unavailable");
  assert.equal(prepareRemoteStore(missing, client, "win32", false), "default");
  assert.equal(prepareRemoteStore(missing, client, "darwin", true), "default");
  assert.equal(prepareRemoteStore(() => ({
    environmentStoreRunsInline: () => false,
    useInlineEnvironmentStoreForCli() { throw Error("sealed"); },
  }), client, "win32", true), "locked");
});

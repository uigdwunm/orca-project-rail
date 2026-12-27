import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chatInventory } from "./chat-tabs.mjs";
import { paths } from "./platform.mjs";
import { runtime, register } from "./worker.mjs";

function agent(id) {
  return { kind: "chat", worktreeId: "w", orcaSessionId: id,
    paneKey: "structured-agent-session-" + id + ":0", title: id,
    state: "working", lastAssistantMessage: "private" };
}

async function profile(t) {
  const root = await mkdtemp(join(tmpdir(), "rail-tabs-"));
  const original = { ...paths };
  t.after(async () => {
    Object.assign(paths, original);
    await rm(root, { recursive: true });
  });
  paths.profile = root;
  paths.sessions = join(root, "agent-session-domain.db");
  const dir = join(root, "profiles", "test-id");
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, "orca-profile-index.json"), JSON.stringify({ activeProfileId: "test-id" }));
  const db = new DatabaseSync(paths.sessions);
  db.exec("CREATE TABLE agent_session_tabs(tab_id TEXT, session_id TEXT); INSERT INTO agent_session_tabs VALUES ('tab-a','a'),('tab-b','b'),('stale','closed')");
  db.close();
  const layout = new DatabaseSync(join(dir, "profile-state.db"));
  layout.exec("CREATE TABLE profile_state_document_parts(domain TEXT, part_key TEXT, payload TEXT)");
  const insert = layout.prepare("INSERT INTO profile_state_document_parts VALUES ('workspaceSession',?,?)");
  insert.run('["activeGroupIdByWorktree","w"]', '"selected"');
  insert.run('["tabGroups","w"]', JSON.stringify([
    { id: "other", activeTabId: "tab-b" }, { id: "selected", activeTabId: "tab-a" },
  ]));
  layout.close();
}

test("只读布局选择激活组，忽略历史标签，短期保留已确认的切换后重新校准", async t => {
  await profile(t);
  let time = 0;
  const inventory = chatInventory(true, () => time);
  const read = async options => (await inventory.read(async () => ({
    agents: [{ ...agent("a"), paneKey: "tab-a:0" }, { ...agent("b"), paneKey: "tab-b:0" }, { kind: "terminal" }], truncated: false,
  }), options)).snapshots[0];
  const frame = await read();
  assert.equal(frame.activeTabId, "tab-a");
  assert.deepEqual(frame.tabs.map(t => t.id), ["tab-a", "tab-b"]);
  assert.ok(!JSON.stringify(frame).includes("private"));
  inventory.remember("w", "tab-b");
  time = 1400;
  assert.equal((await read()).activeTabId, "tab-b");
  time = 2100;
  assert.equal((await read()).activeTabId, "tab-a");
  inventory.remember("w", "tab-b");
  assert.equal((await read({ verifyAfterOpen: true })).activeTabId, "tab-a");
  assert.equal((await read()).activeTabId, "tab-a");
});

test("配对查询按环境读取 CLI，不套用同 ID 的本机布局或转发消息", async t => {
  await profile(t);
  const call = runtime("paired host", async (_, args) => {
    assert.deepEqual(args, ["agent", "list", "--environment", "paired host", "--json"]);
    return { stdout: JSON.stringify({ result: { agents: [agent("a")], truncated: false } }) };
  });
  const result = await call("chat.inventory");
  assert.equal(result.snapshots[0].tabs[0].id, "agent-session:a");
  assert.equal(result.snapshots[0].activeTabId, undefined);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("无本机布局时使用可核对的窗格标识，拒绝截断、错误和不明确的数据", async t => {
  await profile(t);
  await writeFile(join(paths.profile, "orca-profile-index.json"), '{"activeProfileId":"../other"}');
  const read = result => chatInventory(true).read(async () => result);
  const data = await read({ agents: [agent("new")], truncated: false });
  assert.equal(data.layoutUnavailable, true);
  assert.equal(data.snapshots[0].tabs[0].id, "agent-session:new");
  await assert.rejects(read({ agents: [], truncated: true }), /不完整/);
  await assert.rejects(read({ agents: [agent("a")], truncated: false }), /无法识别/);
  await assert.rejects(read({ agents: [null], truncated: false }), /记录无效/);
  await assert.rejects(read({ agents: [{ ...agent("new"), paneKey: "wrong" }], truncated: false }), /无法识别/);
});

test("最后一个聊天消失时，缺失的主机不记关闭，完整列表才确认关闭", async t => {
  const handlers = {};
  let open = true, omitted = [], hosts = ["local"];
  const dispose = register({
    panels: { handle: (k, f) => handlers[k] = f },
    storage: { get() {}, set() {} },
  }, async method => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "P" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", repoId: "p", agents: [] }] };
    if (method === "chat.inventory") return { complete: true, omitted, hosts, snapshots: open
      ? [{ worktree: "w", tabs: [{ id: "a", sessionId: "a", type: "agent-session" }] }] : [] };
    if (method === "session.tabs.close") { open = false; return {}; }
    throw Error(method);
  });
  t.after(dispose);
  const recent = async () => (await handlers.snapshot()).projects[0].recent;
  assert.deepEqual(await recent(), []);
  open = false;
  omitted = ["local"];
  assert.deepEqual(await recent(), []);
  omitted = [];
  hosts = ["other"];
  assert.deepEqual(await recent(), []);
  hosts = ["local"];
  open = true;
  await handlers.snapshot();
  assert.deepEqual(await handlers.action({ project: "p", workspace: "w", tab: "a", op: "close" }),
    { ok: true, closedSession: "a" });
  assert.equal((await recent())[0].session, "a");
});

test("从当前配置只读提取已读时间，空记录与无效数据分开处理", async t => {
  await profile(t);
  const db = new DatabaseSync(join(paths.profile, "profiles", "test-id", "profile-state.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)");
  const save = marks => db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('ui', ?)").run(
    JSON.stringify({ acknowledgedAgentsByPaneKey: marks, unrelated: "private" }));
  const call = runtime();
  save({ pane: 123 });
  assert.deepEqual(await call("chat.acknowledgements"), new Map([["pane", 123]]));
  assert.equal(await runtime("paired")("chat.acknowledgements"), null);
  save({});
  assert.equal((await call("chat.acknowledgements")).size, 0);
  save({ pane: "invalid" });
  await assert.rejects(call("chat.acknowledgements"), /已读时间无效/);
  save(undefined);
  await assert.rejects(call("chat.acknowledgements"), /已读记录不可用/);
});

test("本机布局使用窗格 ID，选择、关闭和激活回执统一使用原生会话标签 ID", async t => {
  await profile(t);
  const id = "4c7277b8-ef42-4796-a339-c3a9847ba983";
  const desktop = "structured-agent-session-" + id;
  const tab = "agent-session:" + id;
  const sessions = new DatabaseSync(paths.sessions);
  sessions.prepare("INSERT INTO agent_session_tabs VALUES (?,?)").run(desktop, id);
  sessions.close();
  const db = new DatabaseSync(join(paths.profile, "profiles", "test-id", "profile-state.db"));
  const setActive = value => db.prepare("UPDATE profile_state_document_parts SET payload=? WHERE part_key=?")
    .run(JSON.stringify([{ id: "selected", activeTabId: value }]), '["tabGroups","w"]');
  t.after(() => db.close());
  setActive(desktop);
  const inventory = chatInventory(true);
  const read = async () => (await inventory.read(async () => ({
    agents: [agent(id)], truncated: false,
  }))).snapshots[0];
  const frame = await read();
  assert.equal(frame.tabs[0].id, tab);
  assert.equal(frame.activeTabId, tab);
  setActive("another-tab");
  inventory.remember("w", tab);
  assert.equal((await read()).activeTabId, tab);
});

test("两库短暂被占用时，同一轮查询恢复标签、布局和已读时间", async t => {
  await profile(t);
  const sessions = new DatabaseSync(paths.sessions);
  const layout = new DatabaseSync(join(paths.profile, "profiles", "test-id", "profile-state.db"));
  t.after(() => { sessions.close(); layout.close(); });
  layout.exec(`CREATE TABLE profile_state_documents(domain TEXT, payload TEXT);
    INSERT INTO profile_state_documents VALUES ('ui','{"acknowledgedAgentsByPaneKey":{"pane":42}}')`);
  sessions.exec("BEGIN EXCLUSIVE");
  layout.exec("BEGIN EXCLUSIVE");
  const timer = setTimeout(() => {
    sessions.exec("ROLLBACK");
    layout.exec("ROLLBACK");
  }, 65);
  t.after(() => clearTimeout(timer));
  const [data, marks] = await Promise.all([
    chatInventory(true).read(async () => ({ agents: [{ ...agent("a"), paneKey: "tab-a:0" }], truncated: false })),
    runtime()("chat.acknowledgements"),
  ]);
  assert.equal(data.layoutUnavailable, false);
  assert.equal(data.tabIdsUnavailable, false);
  assert.equal(data.snapshots[0].activeTabId, "tab-a");
  assert.equal(marks.get("pane"), 42);
});

test("持续占用时区分标签 ID 和布局，释放后自动清除提示", async t => {
  await profile(t);
  const sessions = new DatabaseSync(paths.sessions);
  const layout = new DatabaseSync(join(paths.profile, "profiles", "test-id", "profile-state.db"));
  t.after(() => { sessions.close(); layout.close(); });
  const read = () => chatInventory(true).read(async () => ({ agents: [agent("new")], truncated: false }));
  sessions.exec("BEGIN EXCLUSIVE");
  const missingIds = await read();
  assert.equal(missingIds.tabIdsUnavailable, true);
  assert.equal(missingIds.layoutUnavailable, false);
  sessions.exec("ROLLBACK");
  layout.exec("BEGIN EXCLUSIVE");
  const missingLayout = await read();
  assert.equal(missingLayout.tabIdsUnavailable, false);
  assert.equal(missingLayout.layoutUnavailable, true);
  layout.exec("ROLLBACK");
  const restored = await read();
  assert.equal(restored.tabIdsUnavailable || restored.layoutUnavailable, false);
});

test("标签数据库暂时打不开时等待原文件恢复，不创建空数据库", async t => {
  await profile(t);
  const moved = paths.sessions + ".moved";
  await rename(paths.sessions, moved);
  const pending = chatInventory(true).read(async () => ({
    agents: [{ ...agent("a"), paneKey: "tab-a:0" }], truncated: false,
  }));
  const restore = new Promise(resolve => setTimeout(resolve, 240))
    .then(() => rename(moved, paths.sessions));
  const [result] = await Promise.all([pending, restore]);
  assert.equal(result.tabIdsUnavailable, false);
  assert.equal(result.snapshots[0].activeTabId, "tab-a");
});

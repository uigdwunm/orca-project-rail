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

test("兼容性摘要区分实时标签异常和备用读取，回退成功保持安静，恢复后清除警告", async t => {
  await profile(t);
  const host = process.env.ORCA_APP_VERSION;
  delete process.env.ORCA_APP_VERSION;
  t.after(() => { if (host !== undefined) process.env.ORCA_APP_VERSION = host; });
  paths.client = join(paths.profile, "client.cjs");
  await writeFile(paths.client, `exports.RuntimeClient = class {
    async call(method) {
      if (method === "window.list" && exports.windows)
        return { result: { windows: [{ live: true, windowKey: "main", claims: [] }] } };
      if (method === "session.tabs.listAll" && exports.data) return { result: exports.data };
      throw Object.assign(Error("private-user private-path"), { code: exports.code });
    }
  }`);
  const { default: client } = await import(paths.client);
  client.code = "unknown_method";
  let failWindow = false, failWorkspace = false, versions = 0;
  const call = runtime(null, async (_, args) => {
    if (args[0] === "--version") {
      versions++;
      return { stdout: "1.4.326\n" };
    }
    const results = {
      window: { windows: [{ live: true, windowKey: "main", claims: [] }] },
      agent: { agents: [agent("a")], truncated: false },
      repo: { repos: [{ id: "p", displayName: "private-repo", addedAt: 1 }] },
      worktree: { worktrees: [{ repoId: "p", worktreeId: "w", isActive: true, isArchived: false, agents: [] }] },
    };
    if (args[0] === "window" && failWindow) throw Error("private-path");
    if (args[0] === "worktree" && failWorkspace) return { stdout: '{"result":{}}' };
    return { stdout: JSON.stringify({ result: results[args[0]] }) };
  });
  const { windowNavigation } = await import("./window-navigation.mjs");
  const handlers = {};
  const stop = register({ panels: { handle: (k, fn) => handlers[k] = fn, post() {} } }, call,
    async () => [],
    undefined, { windows: windowNavigation(call) });
  t.after(stop);
  const read = () => handlers.snapshot({ zh: true });
  const summary = async () => (await handlers.diagnostics({ zh: true })).split("\n\n")[0];
  assert.equal(versions, 0);
  assert.match(await summary(), /^Orca 1\.4\.326 .*Project Rail[\s\S]*实时标签.*未检查/);
  assert.equal((await read()).warning, "");
  await new Promise(resolve => setImmediate(resolve));
  const fallback = await summary();
  assert.match(fallback, /工作区列表.*正常/);
  assert.match(fallback, /实时标签.*接口不存在/);
  assert.match(fallback, /备用标签.*正常.*SQLite/);
  assert.match(fallback, /窗口定位.*CLI.*接口不存在/);
  assert.match(fallback, /Token 统计.*正常/);
  assert.doesNotMatch(await handlers.diagnostics(), /private-|tab-a/);
  client.code = "runtime_timeout";
  await read();
  assert.match(await summary(), /实时标签.*超时/);
  client.data = { renamed: [] };
  await read();
  assert.match(await summary(), /实时标签.*格式/);
  await rename(join(paths.profile, "profiles"), join(paths.profile, "offline"));
  failWindow = true;
  const broken = await read();
  assert.match(broken.warning, /聊天标签布局暂不可用/);
  assert.match(broken.warning, /窗口定位/);
  assert.match(broken.warningDetails, /实时标签.*格式/);
  assert.match(broken.warningDetails, /备用标签.*布局/);
  assert.doesNotMatch(broken.warningDetails, /private-|tab-a/);
  client.data = { snapshots: [{ worktree: "w", activeTabId: "tab-a",
    tabs: [{ id: "tab-a", sessionId: "a", type: "agent-session" }] }] };
  client.windows = true;
  assert.equal((await read()).warning, "");
  assert.equal((await read()).warningDetails, undefined);
  const ok = await summary();
  assert.match(ok, /实时标签.*正常/);
  assert.match(ok, /备用标签.*未使用/);
  assert.match(ok, /窗口定位.*正常/);
  assert.doesNotMatch(ok, /异常|格式|超时/);
  assert.match(await handlers.diagnostics(), /Live tabs.*OK/);
  failWorkspace = true;
  await assert.rejects(read(), /工作区快照格式无效/);
  assert.match(await summary(), /工作区列表.*格式/);
  failWorkspace = false;
  assert.equal((await read()).warning, "");
  assert.equal(versions, 1);
});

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

test("旧标签仍在数据库时按实时窗格核对会话，保留同列表的其他聊天", async t => {
  await profile(t);
  const read = () => chatInventory(true).read(async () => ({
    agents: [agent("a"), { ...agent("b"), paneKey: "tab-b:0" }], truncated: false,
  }));
  const [frame] = (await read()).snapshots;
  assert.deepEqual(frame.tabs.map(tab => tab.id), ["agent-session:a", "tab-b"]);
  const db = new DatabaseSync(paths.sessions);
  db.exec("INSERT INTO agent_session_tabs VALUES ('structured-agent-session-a','other')");
  db.close();
  assert.equal((await read()).snapshots[0].tabs[0].id, null);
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

test("本机按工作区和会话采用实时标签，忽略旧选择、额外会话和其他主机，缺失时降级", async t => {
  await profile(t);
  const inventory = chatInventory(true);
  const agents = [agent("a"), agent("b"), { ...agent("c"), worktreeId: "remote", hostId: "other" }];
  const tabs = ["a", "b", "extra"].map(sessionId => ({
    sessionId, type: "agent-session", id: "live-" + sessionId, title: "private-runtime-title",
  }));
  const frame = { worktree: "w", activeTabId: "live-b", tabs };
  const read = async snapshots => inventory.read(async () => ({ agents, truncated: false }), {},
    async () => ({ snapshots }));
  inventory.remember("w", "live-a");
  const data = await read([frame, { worktree: "remote", activeTabId: "wrong",
    tabs: [{ id: "wrong", type: "agent-session", sessionId: "c" }] }]);
  assert.deepEqual(data.snapshots[0].tabs.map(t => t.id), ["live-a", "live-b"]);
  assert.equal(data.snapshots[0].activeTabId, "live-b");
  assert.equal(data.snapshots[1].tabs[0].id, "agent-session:c");
  assert.ok(!JSON.stringify(data).includes("private-runtime-title"));
  for (const invalid of [[], [null], [frame, frame], [{ ...frame, tabs: null }]]) {
    const fallback = (await read(invalid)).snapshots[0];
    assert.equal(fallback.tabs[0].id, "agent-session:a");
    assert.equal(fallback.activeTabId, "agent-session:a");
  }
});

test("实时查询失败回到只读布局，重复或错配的实时标签不能用于关闭", async t => {
  await profile(t);
  const inventory = chatInventory(true);
  const read = listTabs => inventory.read(async () => ({
    agents: [agent("a"), agent("b")], truncated: false,
  }), {}, listTabs);
  const fallback = await read(async () => { throw Error("runtime_timeout"); });
  assert.equal(fallback.snapshots[0].activeTabId, "agent-session:a");
  const tabs = ["a", "b"].map(sessionId => ({ sessionId, type: "agent-session", id: "same" }));
  const realtime = async () => ({ snapshots: [{ worktree: "w", activeTabId: tabs[0].id, tabs }] });
  assert.ok((await read(realtime)).snapshots[0].tabs.every(t => t.id === null));
  tabs[0].id = "agent-session:other";
  assert.equal((await read(realtime)).snapshots[0].tabs[0].id, null);
  tabs[0].id = "agent-session:a";
  await rename(paths.sessions, paths.sessions + ".offline");
  await rename(join(paths.profile, "profiles"), join(paths.profile, "offline"));
  const live = await read(realtime);
  assert.equal(live.tabIdsUnavailable, false);
  assert.equal(live.layoutUnavailable, false);
  assert.equal(live.snapshots[0].activeTabId, tabs[0].id);
});

test("跨区打开恢复旧对话时，实时标签优先于仍指向目标的数据库，补选一次", async t => {
  await profile(t);
  paths.client = join(paths.profile, "client.cjs");
  await writeFile(paths.client, `exports.RuntimeClient = class {
    async call(method, params, options) {
      if (method !== "session.tabs.listAll" || !(options?.timeoutMs > 0)) throw Error("unexpected");
      return { result: { snapshots: [exports.frame] } };
    }
  }`);
  const { default: client } = await import(paths.client);
  const tabs = ["a", "b"].map(sessionId => ({ sessionId, type: "agent-session", id: "agent-session:" + sessionId }));
  const frame = client.frame = { worktree: "w", activeTabId: tabs[1].id, tabs };
  // Persisted layout always points at A, including while the window shows B.
  const db = new DatabaseSync(join(paths.profile, "profiles", "test-id", "profile-state.db"));
  db.exec("UPDATE profile_state_document_parts SET payload=replace(payload,'tab-a','structured-agent-session-a')");
  db.close();
  const live = runtime(null, async () => ({ stdout: JSON.stringify({
    result: { agents: [agent("a"), agent("b")], truncated: false },
  }) }));
  let workspace = "other";
  const handlers = {}, activations = [];
  const dispose = register({
    panels: { handle: (k, f) => handlers[k] = f },
    host: { call() {
      workspace = "w";
      frame.activeTabId = tabs[1].id;
      return { opened: true };
    } },
  }, async (method, input) => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", repoId: "p", agents: [] }] };
    if (method === "client.workspace") return { hostId: "local", workspaceKey: workspace };
    if (method === "session.tabs.activate") {
      activations.push(input.tabId);
      frame.activeTabId = input.tabId;
      return structuredClone(frame);
    }
    return live(method, input);
  });
  t.after(dispose);
  await handlers.snapshot();
  const selected = await handlers.action({ op: "select", project: "p", workspace: "w", tab: tabs[0].id });
  assert.equal(selected.ok, true, selected.error);
  assert.equal(frame.activeTabId, tabs[0].id);
  assert.deepEqual(activations, [tabs[0].id, tabs[0].id]);
});

test("无本机布局时使用可核对的窗格标识，拒绝截断、错误和不明确的数据", async t => {
  await profile(t);
  await writeFile(join(paths.profile, "orca-profile-index.json"), '{"activeProfileId":"../other"}');
  const read = result => chatInventory(true).read(async () => result);
  const data = await read({ agents: [agent("new")], truncated: false });
  assert.equal(data.layoutUnavailable, true);
  assert.equal(data.snapshots[0].tabs[0].id, "agent-session:new");
  await assert.rejects(read({ agents: [], truncated: true }), /不完整/);
  const partial = await read({ agents: [null, { ...agent("a"), paneKey: agent("b").paneKey },
    { ...agent("new"), paneKey: "wrong" }, agent("ok")], truncated: false });
  assert.equal(partial.skipped, 1);
  assert.deepEqual(partial.snapshots[0].tabs.map(t => t.id), [null, null, "agent-session:ok"]);
});

test("冲突标签双方均不可操作，其他对话保留，刷新后自行恢复", async t => {
  await profile(t);
  const db = new DatabaseSync(paths.sessions);
  db.exec("INSERT INTO agent_session_tabs VALUES ('tab-a','b')");
  db.close();
  const inventory = chatInventory(true);
  const read = async paneKey => (await inventory.read(async () => ({
    agents: [{ ...agent("a"), paneKey: "tab-a:0" }, { ...agent("b"), paneKey }, agent("ok")],
    truncated: false,
  }))).snapshots[0].tabs;
  const tabs = await read("tab-a:1");
  assert.deepEqual(tabs.map(t => t.id), [null, null, "agent-session:ok"]);
  assert.ok(tabs.slice(0, 2).every(t => t.tabError === "duplicateTab"));
  assert.deepEqual((await read("tab-b:1")).map(t => t.id), ["tab-a", "tab-b", "agent-session:ok"]);
});

test("异常行不进入最近关闭，正常行仍可切换，缺失身份只提示数量", async t => {
  const handlers = {}, activated = [], inventory = chatInventory(false);
  let agents = [agent("a"), agent("b")];
  const dispose = register({
    panels: { handle: (k, f) => handlers[k] = f },
    storage: { get() {}, set() {} },
  }, async (method, input) => {
    if (method === "repo.list") return { repos: [{ id: "p", displayName: "P" }] };
    if (method === "worktree.ps") return { worktrees: [{ worktreeId: "w", repoId: "p", agents: [], isActive: true }] };
    if (method === "chat.inventory") return inventory.read(async () => ({ agents, truncated: false }));
    if (method === "session.tabs.activate") {
      activated.push(input.tabId);
      inventory.remember("w", input.tabId);
      return { activeTabId: input.tabId };
    }
    throw Error(method);
  });
  t.after(dispose);
  await handlers.snapshot();
  agents = [{ ...agent("a"), paneKey: "wrong" }, agent("b")];
  const p = (await handlers.snapshot()).projects[0];
  assert.deepEqual(p.recent, []);
  const row = p.items[0].items.find(t => t.sessionId === "a");
  assert.equal(row.tabError, "unmatchedTab");
  const select = tab => handlers.action({ op: "select", project: "p", workspace: "w", tab });
  assert.equal((await select(row.key)).ok, false);
  assert.equal((await select("agent-session:b")).ok, true);
  assert.deepEqual(activated, ["agent-session:b"]);
  agents = [agents[0]];
  assert.deepEqual((await handlers.snapshot()).projects[0].recent.map(r => r.session), ["b"]);
  agents = [null, agent("b")];
  const partial = await handlers.snapshot();
  assert.match(partial.warning, /1/);
  assert.deepEqual(partial.projects[0].recent, []);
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

test("未发消息的原生标签补入无归属和普通工作区，CLI 后续返回时不重复", async () => {
  const inventory = chatInventory(true);
  const agents = [agent("a")];
  const frame = (worktree, sessionId) => ({
    worktree, activeTabId: "agent-session:" + sessionId,
    tabs: [{ id: "agent-session:" + sessionId, type: "agent-session", sessionId, title: "New thread",
      lastAssistantMessage: "private" }, { type: "terminal", id: "term" }],
  });
  const folder = frame("folder:home", "blank"), normal = frame("w", "other");
  normal.tabs.push({ id: "agent-session:a", type: "agent-session", sessionId: "a" });
  const read = async () => inventory.read(async () => ({ agents, truncated: false }), {},
    async () => ({ snapshots: [folder, normal] }));
  const first = await read();
  const home = first.snapshots.find(f => f.worktree === "folder:home");
  assert.equal(home.activeTabId, "agent-session:blank");
  assert.equal(home.tabs[0].title, "New thread");
  assert.deepEqual(first.snapshots.find(f => f.worktree === "w").tabs.map(t => t.sessionId), ["a", "other"]);
  assert.ok(!JSON.stringify(first).includes("private"));
  const unavailable = await inventory.read(async () => ({ agents, truncated: false }), {},
    async () => { throw Error("runtime_timeout"); });
  assert.equal(unavailable.snapshots.find(f => f.worktree === folder.worktree).missingIdentity, true);
  agents.push({ ...agent("blank"), worktreeId: folder.worktree });
  assert.equal((await read()).snapshots.find(f => f.worktree === folder.worktree).tabs.length, 1);
});

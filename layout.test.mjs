import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { makeReader } from "./worker.mjs";

const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
const script = html.split("<script>")[1].split("</script>")[0];
const project = JSON.stringify(["root", "p"]);
const workspace = key => JSON.stringify([project, key]);

// Exercise the actual panel refresh, fold and reorder paths without a browser.
function panel(initial = {}) {
  let saved = initial, click, snapshot;
  const api = runInNewContext(script.replace("void init();", `
    render = () => {};
    showResponse = () => {};
    layout = initial;
    ({
      refresh,
      id: key => projects[0].items.find(w => w.key === key).id,
      move: (key, to) => move(projects[0].items, projects[0].items.find(w => w.key === key).id, to),
      flush: () => saves,
    })
  `), {
    initial, clearTimeout,
    document: {
      querySelector: () => ({ style: { setProperty() {} } }),
      addEventListener(name, fn) { if (name === "click") click = fn; },
    },
    window: { addEventListener() {} },
    ResizeObserver: class { observe() {} },
    orca: {
      plugin: { request: () => snapshot },
      host: { call: (_, { value }) => { saved = structuredClone(value); } },
    },
  });
  return {
    async show(keys, complete, extra = false) {
      snapshot = {
        layoutComplete: complete,
        warning: complete ? "" : "部分数据不可用",
        projects: [{ key: "p", items: keys.map(key => ({
          key, items: [{ key }, ...(extra && key === "a" ? [{ key: "new" }] : [])],
        })) }],
      };
      await api.refresh();
      await api.flush();
    },
    async fold(key) {
      click({ target: { closest: () => ({ dataset: { act: "fold", id: api.id(key) } }) } });
      await api.flush();
    },
    async move(key, to) {
      api.move(key, to);
      await api.flush();
    },
    get layout() { return saved; },
  };
}

test("工作区截断且消息时间不可用时，快照保留完整性标记和两项警告", async () => {
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [{ id: "p" }] };
    if (method === "worktree.ps")
      return { truncated: true, worktrees: [{ repoId: "p", worktreeId: "a", agents: [] }] };
    if (method === "session.tabs.listAll")
      return { snapshots: [{ worktree: "a", tabs: ["1", "2"].map(id => ({
        id, sessionId: id, type: "agent-session",
      })) }] };
    throw Error(method);
  });
  const result = await read();
  assert.equal(result.layoutComplete, false);
  assert.match(result.warning, /截断/);
  assert.equal(result.warning.match(/发送时间不可用/g)?.length, 1);
});

test("截断期间折叠和排序只改变可见项，缺失工作区保留原位置", async () => {
  const p = panel();
  await p.show(["b", "a", "c"], true);
  await p.fold("a");
  await p.show(["b", "c"], false);
  assert.equal(p.layout[workspace("a")].fold, true);
  await p.fold("b");
  await p.move("c", 0);
  assert.deepEqual(p.layout[project].order, ["c", "a", "b"]);
  await p.show(["a", "b", "c"], true);
  assert.deepEqual(p.layout[project].order, ["c", "a", "b"]);
  assert.equal(p.layout[workspace("a")].fold, true);
  assert.equal(p.layout[workspace("b")].fold, true);
});

test("截断启动后恢复旧对话不展开，新对话仍展开，完整列表移除时清理", async () => {
  const p = panel();
  await p.show(["a", "b"], true);
  await p.fold("a");
  const reload = panel(p.layout);
  await reload.show(["b"], false);
  await reload.show(["a", "b"], true);
  assert.equal(reload.layout[workspace("a")].fold, true);
  await reload.show(["b"], false);
  await reload.show(["a", "b", "c"], true, true);
  assert.equal(reload.layout[workspace("a")].fold, false);
  assert.deepEqual(reload.layout[project].order, ["a", "b", "c"]);
  await reload.show(["b", "c"], true);
  assert.equal(reload.layout[workspace("a")], undefined);
  assert.deepEqual(reload.layout[project].order, ["b", "c"]);
});

test("有主机未返回时保护布局，全部返回后允许清理", async () => {
  const omittedHostIds = ["offline"];
  const read = makeReader(async method => {
    if (method === "repo.list") return { repos: [] };
    if (method === "worktree.ps") return { worktrees: [], hostScope: { omittedHostIds } };
    if (method === "session.tabs.listAll") return { snapshots: [] };
    throw Error(method);
  });
  assert.equal((await read()).layoutComplete, false);
  omittedHostIds.length = 0;
  assert.equal((await read()).layoutComplete, true);
});

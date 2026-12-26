import assert from "node:assert/strict";
import { test } from "node:test";
import { createLayout } from "./layout.mjs";

function snapshot() {
  return {
    projects: ["a", "b"].map(key => ({ key, items: [{ key: "x" }, { key: "y" }] })),
    bots: {}, layoutComplete: false,
  };
}

function storage(saved) {
  return {
    get: key => structuredClone(saved[key] ?? null),
    set: (key, value) => { saved[key] = structuredClone(value); },
  };
}

test("新旧并存时校验新版各字段，保留其他有效值并丢弃运行期状态", async () => {
  const saved = {
    layout: { root: { order: ["a", "b"] } },
    layoutV2: {
      version: 2, projectOrder: ["b", "a", "b", 2, " "], revision: 3,
      projects: {
        a: { folded: true, workspaceOrder: {}, workspaces: { x: { folded: "yes" } } },
        b: { folded: "false", workspaceOrder: ["y", "x", "y"], workspaces: {
          y: { folded: true, temporary: true },
        } },
      },
      bots: { folded: true, pending: [] },
    },
  };
  const layout = createLayout(storage(saved));
  await layout.initialize();
  const { projects, bots } = layout.apply(snapshot());
  assert.deepEqual(projects.map(p => [p.key, p.fold, ...p.items.map(w => [w.key, w.fold])]), [
    ["b", false, ["y", true], ["x", false]],
    ["a", true, ["x", false], ["y", false]],
  ]);
  assert.equal(bots.fold, true);
  await layout.dispose();
  assert.deepEqual(saved.layoutV2.projectOrder, ["b", "a"]);
  assert.equal(saved.layoutV2.revision, undefined);
  assert.deepEqual(saved.layoutV2.projects.b.workspaces.y, { folded: true });
  assert.deepEqual(saved.layoutV2.bots, { folded: true });
});

for (const [original, warning] of [
  ["broken", /损坏/],
  [{ version: 2, projects: 0, projectOrder: "broken" }, /损坏/],
  [{ version: 9, projectOrder: ["a", "b"] }, /版本/],
]) {
  test(`原件受保护时可用旧版顺序导航并提示，手动操作和退出均不覆盖 ${JSON.stringify(original)}`, async () => {
    const saved = { layout: { root: { order: ["b", "a"] } }, layoutV2: original };
    const before = structuredClone(saved);
    const layout = createLayout(storage(saved));
    await layout.initialize();
    const result = layout.apply(snapshot());
    assert.match(result.warning, warning);
    assert.deepEqual(result.projects.map(p => p.key), ["b", "a"]);
    assert.ok(layout.dispatch({ type: "setBotsFold", folded: true }).ok);
    assert.equal(layout.apply(snapshot()).bots.fold, true);
    await layout.dispose();
    assert.deepEqual(saved, before);
  });
}

test("迁移写入失败时保持旧版顺序，提示未保存，重启可重新迁移", async () => {
  const saved = { layout: { root: { order: ["b", "a"] } } };
  const layout = createLayout({ ...storage(saved), set() { throw Error("offline"); } });
  await layout.initialize();
  await new Promise(resolve => setImmediate(resolve));
  const result = layout.apply(snapshot());
  assert.deepEqual(result.projects.map(p => p.key), ["b", "a"]);
  assert.match(result.warning, /未保存/);
  await layout.dispose();
  assert.equal(saved.layoutV2, undefined);
  const reload = createLayout(storage(saved));
  await reload.initialize();
  await reload.dispose();
  assert.deepEqual(saved.layoutV2.projectOrder, ["b", "a"]);
});

test("无布局时按默认顺序导航且不凭空迁移", async () => {
  const saved = {};
  const layout = createLayout(storage(saved));
  await layout.initialize();
  const result = layout.apply(snapshot(), { navigation: true });
  assert.deepEqual(result.projects.map(p => p.key), ["a", "b"]);
  await layout.dispose();
  assert.deepEqual(saved, {});
});

test("新键读取失败不能按旧版启动迁移或在退出时覆盖存储", async () => {
  const saved = { layout: { root: { order: ["b", "a"] } } };
  const layout = createLayout({
    ...storage(saved),
    get(key) {
      if (key === "layoutV2") throw Error("offline");
      return saved[key];
    },
  });
  await layout.initialize().catch(error => assert.match(error.message, /offline/));
  const result = layout.apply(snapshot(), { navigation: true });
  assert.deepEqual(result.projects.map(p => p.key), ["a", "b"]);
  await layout.dispose();
  assert.equal(saved.layoutV2, undefined);
});

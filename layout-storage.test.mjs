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

test("迁移写入失败时保持旧版顺序，提示未保存，重启可重新迁移", async t => {
  const tick = clock(t);
  const saved = { layout: { root: { order: ["b", "a"] } } };
  const layout = createLayout({ ...storage(saved), set() { throw Error("offline"); } });
  await layout.initialize();
  await tick(300);
  await tick(1000);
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

function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
}

test("最后一次修改后 300ms 合并保存，持续修改最多等待 2 秒", async t => {
  const tick = clock(t);
  const writes = [];
  const layout = createLayout({ get() {}, set: (_, value) => writes.push(value) });
  await layout.initialize();
  const fold = folded => layout.dispatch({ type: "setBotsFold", folded });
  layout.apply(snapshot());
  await tick(250);
  fold(true);
  await tick(299);
  assert.equal(writes.length, 0);
  await tick(1);
  assert.deepEqual(writes.map(value => value.bots.folded), [true]);
  for (let i = 0; i < 8; i++) {
    fold(i % 2 === 1);
    await tick(i === 7 ? 249 : 250);
  }
  assert.equal(writes.length, 1);
  await tick(1);
  assert.equal(writes.length, 2);
  await layout.dispose();
  assert.equal(writes.length, 2);
});

test("慢写入期间可立即操作和导航，只追加保存最新结果", async t => {
  const tick = clock(t);
  const writes = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const layout = createLayout({
    get() {},
    set(_, value) {
      writes.push(value);
      return blocked;
    },
  });
  await layout.initialize();
  layout.apply(snapshot());
  await tick(300);
  assert.ok(layout.dispatch({ type: "setBotsFold", folded: true }).ok);
  await tick(300);
  assert.ok(layout.dispatch({ type: "setProjectFold", projectId: "a", folded: true }).ok);
  await tick(300);
  assert.equal(layout.apply(snapshot(), { navigation: true }).projects[0].fold, true);
  assert.equal(writes.length, 1);
  release();
  await tick(0);
  assert.deepEqual(writes.map(v => [v.bots.folded, v.projects.a.folded]), [
    [false, false], [true, true],
  ]);
  await layout.dispose();
});

test("迁移连续失败按 1、3、10、30、30 秒重试，合并修改并在恢复后清除提示", async t => {
  const tick = clock(t);
  const saved = { layout: { root: { order: ["b", "a"] } } };
  const warnings = [];
  let attempts = 0;
  const layout = createLayout({
    ...storage(saved),
    set(key, value) {
      if (++attempts <= 5) throw Error("private");
      saved[key] = value;
    },
  }, message => warnings.push(message));
  await layout.initialize();
  await tick(300);
  const delays = [1000, 3000, 10000, 30000, 30000];
  for (const [index, delay] of delays.entries()) {
    if (index === 1) {
      assert.match(layout.apply(snapshot()).warning, /未保存/);
      assert.ok(layout.dispatch({ type: "setBotsFold", folded: true }).ok);
    }
    await tick(delay - 1);
    assert.equal(attempts, index + 1);
    await tick(1);
    assert.equal(attempts, index + 2);
  }
  assert.deepEqual(warnings, ["布局修改尚未保存"]);
  assert.equal(layout.apply(snapshot()).warning, undefined);
  await layout.dispose();
  const reload = createLayout(storage(saved));
  await reload.initialize();
  const result = reload.apply(snapshot());
  assert.deepEqual(result.projects.map(p => p.key), ["b", "a"]);
  assert.equal(result.bots.fold, true);
  await reload.dispose();
});

test("退出时等待旧写入并尝试保存最新结果，即使失败也不再重试", async t => {
  const tick = clock(t);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const writes = [];
  const layout = createLayout({
    get() {},
    set(_, value) {
      writes.push(value.bots.folded);
      if (writes.length === 1) return blocked;
      throw Error("offline");
    },
  });
  await layout.initialize();
  layout.apply(snapshot());
  await tick(300);
  layout.dispatch({ type: "setBotsFold", folded: true });
  const done = layout.dispose();
  release();
  await done;
  assert.deepEqual(writes, [false, true]);
  await tick(30000);
  assert.equal(writes.length, 2);
});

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
  const warnings = [], errors = [];
  let attempts = 0;
  const layout = createLayout({
    ...storage(saved),
    set(key, value) {
      if (++attempts <= 5) throw Error("private");
      saved[key] = value;
    },
  }, (message, error) => { warnings.push(message); errors.push(error); });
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
  assert.equal(errors[0].cause.message, "private");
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

test("读取失败期间仅折叠 B，恢复后首次写入失败仍可重载原顺序和折叠", async t => {
  const tick = clock(t);
  const errors = [];
  let reads = 0, writes = 0, saved = { version: 2, projectOrder: ["c", "a", "b"], bots: { folded: true } };
  const layout = createLayout({
    get() {
      if (++reads <= 5) throw Error("private");
      return saved;
    },
    set(_, value) {
      if (++writes === 1) throw Error("offline");
      saved = value;
    },
  }, (_, error) => errors.push(error));
  const list = () => ({ projects: ["a", "b", "c"].map(key => ({ key, items: [] })), bots: {}, layoutComplete: true });
  await layout.initialize();
  layout.apply(list());
  assert.ok(layout.dispatch({ type: "setProjectFold", projectId: "b", folded: true }).ok);
  assert.equal(layout.apply(list(), { navigation: true }).projects[1].fold, true);
  for (const [index, delay] of [1000, 3000, 10000, 30000, 30000].entries()) {
    await tick(delay - 1);
    assert.equal(reads, index + 1);
    if (index) assert.match(layout.apply(list()).warning, /未保存/);
    await tick(1);
    assert.equal(writes, 0);
  }
  assert.equal(layout.apply(list()).warning, undefined);
  await tick(300);
  await tick(1000);
  assert.equal(writes, 2);
  assert.equal(errors[0].cause.message, "private");
  await layout.dispose();
  const reload = createLayout(storage({ layoutV2: saved }));
  await reload.initialize();
  const result = reload.apply(list());
  assert.deepEqual(result.projects.map(p => [p.key, p.fold]), [["c", false], ["a", false], ["b", true]]);
  assert.equal(result.bots.fold, true);
  await reload.dispose();
});

test("挂起期间移动和折叠后截断，延迟恢复保留缺席项位置及首次发现顺序", async t => {
  const tick = clock(t);
  let resolve, saved;
  const layout = createLayout({
    get: () => new Promise(done => { resolve = done; }),
    set: (_, value) => { saved = value; },
  });
  const ready = layout.initialize();
  const list = keys => ({ bots: {}, projects: [{ key: "p", items: keys.map(key => ({ key })) }] });
  layout.apply(list(["x", "y", "z", "a"]));
  const move = { type: "move", level: "workspace", projectId: "p", id: "a", beforeId: "x",
    visibleIds: ["x", "y", "z", "a"] };
  assert.ok(layout.dispatch(move).ok);
  assert.ok(layout.dispatch({ type: "setWorkspaceFold", projectId: "p", workspaceId: "y", folded: true }).ok);
  assert.ok(layout.dispatch({ ...move, id: "z", beforeId: "a" }).ok);
  layout.apply(list(["a", "x"]));
  await tick(1000);
  assert.equal(saved, undefined);
  resolve({ version: 2, projects: { p: { workspaceOrder: ["y", "hidden", "x"] } } });
  await ready;
  await layout.dispose();
  assert.deepEqual(saved.projects.p.workspaceOrder, ["y", "hidden", "z", "a", "x"]);
  assert.equal(saved.projects.p.workspaces.y.folded, true);
});

test("完整清单确认删除后再截断，只重放目标与参照仍有效的移动", async () => {
  let resolve, saved;
  const layout = createLayout({
    get: () => new Promise(done => { resolve = done; }),
    set: (_, value) => { saved = value; },
  });
  const ready = layout.initialize();
  const list = keys => ({ bots: {}, layoutComplete: true, projects: keys.map(key => ({ key, items: [] })) });
  const visibleIds = ["a", "b", "c", "d"];
  layout.apply(list(visibleIds));
  for (const [id, beforeId] of [["c", "a"], ["a", "d"], ["d", "b"]])
    assert.ok(layout.dispatch({ type: "move", level: "project", visibleIds, id, beforeId }).ok);
  layout.apply(list(["a", "b", "c"]));
  layout.apply({ ...list(["b"]), layoutComplete: false });
  resolve({ version: 2, projectOrder: ["a", "b", "d", "c", "gone"] });
  await ready;
  assert.equal(layout.dispatch({ type: "setProjectFold", projectId: "a", folded: true }).ok, false);
  await layout.dispose();
  assert.deepEqual(saved.projectOrder, ["c", "a", "b"]);
});

test("读取一直挂起时仍可重试，恢复到高版本后忽略迟到的默认值", async t => {
  const tick = clock(t);
  let release, reads = 0, writes = 0;
  const layout = createLayout({
    get(key) {
      if (++reads === 1) return new Promise(done => { release = done; });
      if (key === "layoutV2") return { version: 9 };
    },
    set() { writes++; },
  });
  const first = layout.initialize();
  layout.apply(snapshot());
  assert.ok(layout.dispatch({ type: "setBotsFold", folded: true }).ok);
  await tick(10000);
  await tick(1000);
  assert.match(layout.apply(snapshot()).warning, /版本/);
  release({ version: 2, bots: { folded: false } });
  await first;
  assert.equal(layout.apply(snapshot()).bots.fold, true);
  await layout.dispose();
  assert.equal(writes, 0);
});

test("重复初始化共用读取，退出后即使延迟返回也不写入或重试", async t => {
  const tick = clock(t);
  let release, reads = 0, writes = 0;
  const delayed = new Promise(done => { release = done; });
  const layout = createLayout({
    get() { reads++; return delayed; },
    set() { writes++; },
  });
  const attempts = [layout.initialize(), layout.initialize()];
  layout.apply(snapshot());
  layout.dispatch({ type: "setBotsFold", folded: true });
  await layout.dispose();
  release({ version: 2, projectOrder: ["b", "a"] });
  await Promise.all(attempts);
  await tick(30000);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
});

test("读取挂起期间完整删除再添加的项目和工作区不继承原偏好或旧操作", async () => {
  let resolve;
  const layout = createLayout({ set() {}, get: () => new Promise(done => { resolve = done; }) });
  const ready = layout.initialize();
  const list = full => ({
    bots: {}, layoutComplete: true,
    projects: [
      ...(full ? [{ key: "a", items: [] }] : []),
      { key: "b", items: full ? [{ key: "x" }, { key: "y" }] : [{ key: "y" }] },
    ],
  });
  layout.apply(list(true));
  layout.dispatch({ type: "setProjectFold", projectId: "a", folded: true });
  layout.dispatch({ type: "setWorkspaceFold", projectId: "b", workspaceId: "x", folded: true });
  layout.apply(list(false));
  layout.apply(list(true));
  resolve({ version: 2, projectOrder: ["a", "b"], projects: {
    a: { folded: true }, b: { folded: true, workspaceOrder: ["x", "y"], workspaces: { x: { folded: true } } },
  } });
  await ready;
  const { projects } = layout.apply(list(true));
  assert.deepEqual(projects.map(p => [p.key, p.fold]), [["b", true], ["a", false]]);
  assert.deepEqual(projects[0].items.map(w => [w.key, w.fold]), [["y", false], ["x", false]]);
  await layout.dispose();
});

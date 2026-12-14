// 设备存储升级的分支（docs/specs/backup.md 5.1、docs/specs/questions.md 第 1 节，原则 7）：现在是第 3 版。
// Node 里没有 IndexedDB，这里用一个记下 createObjectStore 调用的假 db 测 upgrade() 的分支；
// 放进数据再升级、旧记录逐字节不变的版本在 app/test/store-v3.test.js；真实 IndexedDB 上的升级在整合时用浏览器跑，结果写进 PR。
import { test } from "node:test";
import assert from "node:assert/strict";
import { upgrade, DB_VERSION } from "../store.js";

function fakeDb(existing = []) {
  const stores = new Map(existing.map((n) => [n, "旧的"]));
  const made = [];
  return {
    stores, made,
    createObjectStore(name, opts) {
      if (stores.has(name)) throw new Error(`ConstraintError：${name} 已经有了`);
      stores.set(name, opts ?? {});
      made.push([name, opts ?? {}]);
    },
  };
}

test("版本号是 3", () => { assert.equal(DB_VERSION, 3); });

test("从 0 升级：建全部七个仓库，主键照规格（backup.md 5.1，questions.md 第 1 节）", () => {
  const db = fakeDb();
  upgrade(db, 0);
  assert.deepEqual(db.made.map((m) => m[0]).sort(), ["archive", "imports", "inbox", "meta", "receipts", "releases", "texts"]);
  assert.deepEqual(Object.fromEntries(db.made), {
    inbox: { autoIncrement: true },
    receipts: { keyPath: "event_id" },
    meta: {},
    imports: { keyPath: "batch_id" },
    archive: { autoIncrement: true },
    releases: { keyPath: "release_id" },
    texts: { keyPath: "text_id" },
  });
});

test("从 1 升级：只建新加的四个，旧仓库不碰", () => {
  const db = fakeDb(["inbox", "receipts", "meta"]);
  upgrade(db, 1);
  assert.deepEqual(db.made, [
    ["imports", { keyPath: "batch_id" }],
    ["archive", { autoIncrement: true }],
    ["releases", { keyPath: "release_id" }],
    ["texts", { keyPath: "text_id" }],
  ]);
  for (const n of ["inbox", "receipts", "meta"]) assert.equal(db.stores.get(n), "旧的", `${n} 没被重建`);
});

test("从 2 升级：只建 texts，旧仓库不碰", () => {
  const old = ["inbox", "receipts", "meta", "imports", "archive", "releases"];
  const db = fakeDb(old);
  upgrade(db, 2);
  assert.deepEqual(db.made, [["texts", { keyPath: "text_id" }]]);
  for (const n of old) assert.equal(db.stores.get(n), "旧的", `${n} 没被重建`);
});

test("反例：从 1 升级时如果去重建旧仓库会报错（假 db 能发现「改旧仓库」）", () => {
  const db = fakeDb(["inbox", "receipts", "meta"]);
  assert.throws(() => upgrade(db, 0), /ConstraintError/);
});

test("反例：从 2 升级时如果又去建 imports 等旧仓库会报错", () => {
  const db = fakeDb(["inbox", "receipts", "meta", "imports", "archive", "releases"]);
  assert.throws(() => upgrade(db, 1), /ConstraintError/);
});

test("已经是 3：什么都不建", () => {
  const db = fakeDb(["inbox", "receipts", "meta", "imports", "archive", "releases", "texts"]);
  upgrade(db, 3);
  assert.deepEqual(db.made, []);
});

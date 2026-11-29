// 6b-1（#86，docs/specs/questions.md 第 1、9 节）：设备存储第 3 版，只加 texts 仓库，旧仓库和旧数据一字不动。
// 验收测试的作者写，实现者不改（受保护路径）。用一个假的 IndexedDB 数据库：每个仓库带主键设置和记录，
// 重复建仓库会报 ConstraintError（和真的一样），删仓库、改仓库一律报错；记录是深冻结的，任何写入都会抛。
// 跑法：node --test app/test/store-v3.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { upgrade, DB_VERSION } from "../store.js";

const deepFreeze = (v) => {
  if (v !== null && typeof v === "object") { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); }
  return v;
};

/** 假数据库：existing 是 {仓库名: {opts, records}}，records 是 [[键, 值], ...]。 */
function fakeDb(existing = {}) {
  const stores = new Map();
  for (const [name, s] of Object.entries(existing)) stores.set(name, { opts: s.opts, records: deepFreeze(structuredClone(s.records)) });
  const made = [];
  return {
    stores, made,
    createObjectStore(name, opts) {
      if (stores.has(name)) throw new Error(`ConstraintError：${name} 已经有了`);
      stores.set(name, { opts: opts ?? {}, records: [] });
      made.push([name, opts ?? {}]);
    },
    deleteObjectStore(name) { throw new Error(`升级不许删仓库：${name}`); },
    objectStoreNames: { contains: (n) => stores.has(n) },
  };
}

/** 版本 1 的三个仓库里放进数据：收件原文、收据、身份、序号。 */
const V1 = {
  inbox: { opts: { autoIncrement: true }, records: [
    [1, '{"schema":"event/2","event_id":"evt_00000000000000000000000001","note":"原文，含中文与 \\u0000 转义"}'],
    [2, "不是 JSON 的东西，也要原样留着"],
    [3, '{"a":1,\n"b":[1,2,3]}  '],
  ] },
  receipts: { opts: { keyPath: "event_id" }, records: [
    ["evt_00000000000000000000000001", { event_id: "evt_00000000000000000000000001", recorded_at: "2026-11-29T08:00:01.000Z", source: "local" }],
    ["evt_00000000000000000000000002", { event_id: "evt_00000000000000000000000002", recorded_at: "2026-11-29T08:00:02.000Z", source: "sync", batch_id: "syn_00000000000000000000000001", clock_skew_ms: -250 }],
  ] },
  meta: { opts: {}, records: [
    ["identity", { learner_id: "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC", device_id: "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH" }],
    ["nextSeq", 42],
    ["caregiver", { id: "cg_02K9M4P7Q3R5T8V6WY0XCA1BDE" }],
  ] },
};

/** 版本 2 再加三个仓库和几个 meta 键：导入记录、带过来的、发布包、恢复密钥、上次备份、「上次恢复没做完」的标记。 */
const V2 = structuredClone(V1);
V2.meta.records.push(
  ["recoveryKey", { digits: "123456", confirmed_at: "2026-11-14T01:02:03.000Z" }],
  ["lastBackup", { at: "2026-11-28T10:00:00.000Z", file_name: "curio-backup-20261128-1800.curio" }],
  ["restoring", { file_created_at: "2026-11-13T10:30:00.000Z", file_device_id: "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH", file_salt: "AAAAAAAAAAAAAAAAAAAAAA==", file_learner_id: "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC", done: 500 }],
);
V2.imports = { opts: { keyPath: "batch_id" }, records: [
  ["imp_00000000000000000000000001", { schema: "import-record/1", batch_id: "imp_00000000000000000000000001", imported_at: "2026-11-14T00:00:00.000Z", source: "backup", partial: true, accepted: 7 }],
] };
V2.archive = { opts: { autoIncrement: true }, records: [
  [1, { kind: "receipt", v: { event_id: "evt_00000000000000000000000009", recorded_at: "2026-11-14T00:00:01.000Z", source: "import", batch_id: "imp_00000000000000000000000001" } }],
  [2, { kind: "import", v: { batch_id: "imp_00000000000000000000000001", partial: false } }],
] };
V2.releases = { opts: { keyPath: "release_id" }, records: [
  ["rel_" + "ab".repeat(32), { release_id: "rel_" + "ab".repeat(32), raw: '{"release_id":"rel_abab","内容":"发布包原文"}' }],
] };

/** 把每个仓库的主键设置和记录拍成一个字符串，升级前后逐字节比较。 */
const dump = (db, names) => JSON.stringify(names.map((n) => [n, db.stores.get(n).opts, db.stores.get(n).records]));

test("版本号是 3", () => { assert.equal(DB_VERSION, 3); });

test("从 0 升级（空设备）：建全部七个仓库，texts 的主键是 text_id", () => {
  const db = fakeDb();
  upgrade(db, 0);
  assert.deepEqual(db.made.map((m) => m[0]).sort(), ["archive", "imports", "inbox", "meta", "receipts", "releases", "texts"]);
  assert.deepEqual(db.stores.get("texts").opts, { keyPath: "text_id" });
  assert.deepEqual(db.stores.get("inbox").opts, { autoIncrement: true });
  assert.deepEqual(db.stores.get("receipts").opts, { keyPath: "event_id" });
  assert.deepEqual(db.stores.get("meta").opts, {});
  assert.deepEqual(db.stores.get("imports").opts, { keyPath: "batch_id" });
  assert.deepEqual(db.stores.get("archive").opts, { autoIncrement: true });
  assert.deepEqual(db.stores.get("releases").opts, { keyPath: "release_id" });
  assert.equal(db.stores.get("texts").records.length, 0);
});

test("从 1 升级：先放进数据，升完以后只多出 imports、archive、releases、texts，旧仓库逐字节不变", () => {
  const db = fakeDb(V1);
  const before = dump(db, Object.keys(V1));
  upgrade(db, 1);
  assert.deepEqual(db.made.map((m) => m[0]).sort(), ["archive", "imports", "releases", "texts"]);
  assert.deepEqual(db.stores.get("texts").opts, { keyPath: "text_id" });
  assert.equal(db.stores.get("texts").records.length, 0);
  assert.equal(dump(db, Object.keys(V1)), before);
  for (const n of ["imports", "archive", "releases"]) assert.equal(db.stores.get(n).records.length, 0, `${n} 应该是空的`);
});

test("从 2 升级：先放进数据，升完以后只多出 texts（空的），其余六个仓库逐字节不变", () => {
  const db = fakeDb(V2);
  const names = Object.keys(V2);
  assert.equal(names.length, 6);
  const before = dump(db, names);
  upgrade(db, 2);
  assert.deepEqual(db.made, [["texts", { keyPath: "text_id" }]]);
  assert.equal(db.stores.get("texts").records.length, 0);
  assert.equal(dump(db, names), before);
  // 抽几项逐字比较，防止 dump 本身写错
  assert.equal(db.stores.get("meta").records.find((r) => r[0] === "recoveryKey")[1].digits, "123456");
  assert.equal(db.stores.get("inbox").records[1][1], "不是 JSON 的东西，也要原样留着");
  assert.equal(db.stores.get("meta").records.find((r) => r[0] === "restoring")[1].done, 500);
});

test("已经是 3：什么都不建", () => {
  const db = fakeDb({ ...V2, texts: { opts: { keyPath: "text_id" }, records: [] } });
  upgrade(db, 3);
  assert.deepEqual(db.made, []);
});

test("反例：从 2 升级时如果去重建旧仓库，假数据库会报错（能发现「改旧仓库」）", () => {
  const db = fakeDb(V2);
  assert.throws(() => upgrade(db, 0), /ConstraintError/);
  const db1 = fakeDb(V1);
  assert.throws(() => upgrade(db1, 0), /ConstraintError/);
});

test("升级后 texts 在 0、1、2 三种起点上的主键设置一样", () => {
  const out = [];
  for (const [from, start] of [[0, {}], [1, V1], [2, V2]]) {
    const db = fakeDb(start);
    upgrade(db, from);
    out.push(JSON.stringify(db.stores.get("texts").opts));
  }
  assert.deepEqual(out, ['{"keyPath":"text_id"}', '{"keyPath":"text_id"}', '{"keyPath":"text_id"}']);
});

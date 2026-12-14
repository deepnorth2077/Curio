import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultSettings, editAddress, editKey, incrementCount, readSettings, saveSettings } from "../ai-settings.js";
import { buildBackup, decodeBackup, readBackup } from "../backup.js";
import { abandonRestore, planRestore, runRestore } from "../restore.js";
import { createFakeBackupStore } from "./fake-backup-store.js";

const vector = JSON.parse(readFileSync(new URL("../../kernel/vectors/ingest-sim-observed.json", import.meta.url)));
const events = vector.inputs.filter(row => row.expect === "accepted").map(row => ({ ...vector.base, ...row.event }));
const records = events.map(event => JSON.stringify(event));
const now = "2026-11-29T02:00:00.000Z";
const recoveryKey = "123456";
const batchId = "imp_00000000000000000000000001";

// 把同一份偏好交给 AI 设置接口，并放在浏览器的正常入口。恢复时即使只读不写也会留下记录。
function devicePreferences(t) {
  const values = new Map();
  const accesses = [];
  const storage = {
    getItem(key) { accesses.push(key); return values.get(key) ?? null; },
    setItem(key, value) { accesses.push(key); values.set(key, String(value)); },
    removeItem(key) { accesses.push(key); values.delete(key); },
    clear() { accesses.push(...values.keys()); values.clear(); },
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  return { storage, accesses, values };
}

function configure(device, name) {
  const url = `https://${name}.example/v1`;
  const key = `fake-key-for-${name}`;
  const settings = editKey(editAddress(defaultSettings(), url), key);
  assert.equal(saveSettings(device.storage, settings).ok, true);
  assert.equal(readSettings(device.storage).key, key);
  assert.equal(incrementCount(device.storage, Date.parse(now)), 1);
  device.accesses.length = 0;
  return { key, url };
}

function checkNoAiAccess(device) {
  assert.deepEqual(device.accesses.filter(key => key === "curio.ai" || key === "curio.ai.count"), []);
}

test("备份和恢复只搬学习记录，AI 设置和计数属于每台设备", async t => {
  const sourceDevice = devicePreferences(t);
  const { key, url } = configure(sourceDevice, "source-ai");
  const source = createFakeBackupStore({
    identity: { learner_id: vector.base.learner_id, device_id: vector.base.device_id },
    nextSeq: events.at(-1).device_seq + 1,
    inbox: records,
  });
  const file = await buildBackup(await source.snapshot(), {
    digits: recoveryKey, now, appCommit: "a123bcd", compression: "gzip", iterations: 100000,
    random: n => crypto.getRandomValues(new Uint8Array(n)),
  });
  assert.equal(file.ok, true);
  checkNoAiAccess(sourceDevice);

  await t.test("按文件头解密和解压，完整明文包含已知事件，排除 AI 地址、密钥和两项偏好", async () => {
    const decoded = await decodeBackup(file.bytes, recoveryKey);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.header.compression, "gzip");
    const decoder = new TextDecoder();
    const plain = decoder.decode(decoded.headerLine) + "\n" + decoder.decode(decoded.doc);
    assert.ok(plain.includes(events[0].event_id));
    for (const marker of [key, url, "curio.ai", "curio.ai.count"]) {
      assert.ok(!plain.includes(marker), `备份明文不应包含 ${marker}`);
    }
  });

  const decoded = await readBackup(file.bytes, recoveryKey);
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.backup.inbox, records);

  const cases = [
    { name: "干净设备恢复成功", clean: true },
    { name: "已有 AI 设置的设备恢复成功" },
    { name: "恢复事务失败", interrupted: true },
    { name: "取消未完成的恢复", interrupted: true, cancel: true },
  ];
  for (const { name, clean, interrupted, cancel } of cases) {
    await t.test(name, async subtest => {
      const device = devicePreferences(subtest);
      if (!clean) configure(device, "target-ai");
      const initial = new Map(device.values);
      const target = createFakeBackupStore({
        identity: { learner_id: vector.base.learner_id, device_id: "dev_00000000000000000000000002" }, nextSeq: 1,
      });
      const plan = planRestore(await target.snapshot(), decoded, { batchId, now, inputKey: recoveryKey });
      assert.equal(plan.ok, true);
      if (interrupted) target.failOn.restoreBatch = 1;
      const result = await runRestore(target, plan, { lockLost: () => false });
      if (interrupted) {
        assert.deepEqual(result, { ok: false, error: "store_failed", wrote: 0 });
        const unfinished = await target.snapshot();
        assert.equal(unfinished.restoring.batch_id, batchId);
        if (cancel) {
          assert.deepEqual(await abandonRestore(target, unfinished, { now }), { ok: true });
          const after = await target.snapshot();
          assert.equal(after.restoring, null);
          assert.equal(after.imports[0].partial, true);
        }
      } else {
        assert.deepEqual(result, { ok: true });
        assert.deepEqual((await target.snapshot()).inbox, records);
      }
      checkNoAiAccess(device);
      assert.deepEqual(device.values, initial);
      if (clean) assert.equal(readSettings(device.storage), null);
    });
  }
});

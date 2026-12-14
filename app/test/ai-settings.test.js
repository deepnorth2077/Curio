import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultSettings, editAddress, editKey, fillDeepSeek, incrementCount, prepareSettings,
  readCount, readSettings, saveSettings, serviceOrigin, switchPreset,
  defaultStore, readStore, saveStore, activeSettings, findConfig, withConfig, setActive, renameConfig,
  addConfig, copyConfig, deleteConfig, newConfig, editConfigAddress, MAX_CONFIGS,
} from "../ai-settings.js";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test("an empty device offers editable DeepSeek defaults and saves only on request", () => {
  const storage = memoryStorage();
  const initial = defaultSettings();
  assert.deepEqual(initial, {
    v: 1, preset: "compatible", base_url: "https://api.deepseek.com", model: "deepseek-flash",
    key: "", key_origin: "https://api.deepseek.com:443", extra: { thinking: { type: "disabled" } },
    daily_calls: 30,
  });
  assert.equal(readSettings(storage), null);
  const saved = editKey(initial, "sample-key");
  assert.deepEqual(saveSettings(storage, saved), { ok: true, settings: saved });
  assert.deepEqual(readSettings(storage), saved);
  assert.equal(storage.getItem("curio.ai.count"), null);
});

test("bad JSON, unknown versions or malformed stored fields mean setup is required", () => {
  const storage = memoryStorage();
  const good = defaultSettings();
  for (const raw of ["{", "[]", "null", "42"]) {
    storage.setItem("curio.ai", raw);
    assert.equal(readSettings(storage), null);
  }
  for (const patch of [
    { v: 2 }, { preset: "other" }, { preset: ["compatible"] }, { preset: { toString: 1 } },
    { base_url: "/relative" }, { model: " " }, { key: null }, { key_origin: undefined },
    { key_origin: "https://api.deepseek.com" }, { key_origin: "" }, { extra: [] }, { extra: null },
    { extra: { model: "different" } }, { extra: { thinking: { type: "enabled" } } },
    { daily_calls: 0 }, { daily_calls: 201 }, { daily_calls: "30" }, { daily_calls: 1.1 },
  ]) {
    storage.setItem("curio.ai", JSON.stringify({ ...good, ...patch }));
    assert.equal(readSettings(storage), null, JSON.stringify(patch));
  }
  for (const n of [1, 200]) {
    assert.equal(saveSettings(storage, { ...good, daily_calls: n }).ok, true);
    assert.equal(readSettings(storage).daily_calls, n);
  }
  assert.equal(readSettings({ getItem() { throw new Error("denied"); } }), null);
  assert.equal(saveSettings({ setItem() { throw new Error("unavailable"); } }, good).ok, false);
});

test("origins compare scheme, lowercase hostname and effective port; only base URLs are accepted", () => {
  for (const [url, expected] of [
    ["HTTPS://A.Example:443/v1/", "https://a.example:443"],
    ["http://A.Example/v1", "http://a.example:80"],
    ["https://a.example:444/v1", "https://a.example:444"],
    ["http://[::1]:11434/v1", "http://[::1]:11434"],
    ["https://name:password@a.example", ""], ["https://a.example/v1?x=1", ""],
    ["https://a.example/v1#fragment", ""], ["file:///service", ""], ["https:a.example", ""],
  ]) {
    assert.equal(serviceOrigin(url), expected, url);
  }
  const edited = editAddress(editKey(defaultSettings(), "old-key"), "HTTPS://API.DEEPSEEK.COM:443//");
  const result = prepareSettings({ ...edited, model: " alternate " });
  assert.equal(result.settings.base_url, "https://api.deepseek.com");
  assert.equal(result.settings.model, "alternate");
  assert.equal(result.settings.key, "old-key");
  assert.deepEqual(result.settings.extra, { thinking: { type: "disabled" } });
});

test("switching receivers drops the key and extension before saving or testing", () => {
  const storage = memoryStorage();
  const a = editKey(defaultSettings(), "key-A");
  saveSettings(storage, a);
  const b = editAddress(a, "https://b.example/v1");
  assert.equal(b.key, "");
  assert.deepEqual(b.extra, {});
  assert.equal(editAddress(b, a.base_url).key, "");
  const staged = editKey(b, "key-B");
  assert.equal(staged.key_origin, "https://b.example:443");
  assert.deepEqual(prepareSettings(staged).settings, staged);
  assert.deepEqual(readSettings(storage), a);
  const stale = { ...a, base_url: "https://b.example/v1" };
  assert.deepEqual(prepareSettings(stale).settings, b);
  assert.deepEqual(saveSettings(storage, stale).settings, b);
  assert.deepEqual(readSettings(storage), b);
  assert.equal(editAddress(a, "https://api.deepseek.com:444").key, "");
  assert.equal(editAddress(a, "https://").key, "");
  assert.equal(editKey(editAddress(a, ""), "key-for-unknown-service").key, "");
});

test("a local service can omit its key; an HTTP credential cannot be saved or used", () => {
  const storage = memoryStorage();
  saveSettings(storage, defaultSettings());
  const local = { ...editAddress(defaultSettings("local"), "http://192.168.1.5:11434/v1"), model: "local-model" };
  const insecure = editKey(local, "example-key");
  assert.deepEqual(prepareSettings(insecure), {
    ok: false, error: "not_set", message: "带密钥只能用 https 地址",
  });
  assert.equal(saveSettings(storage, insecure).ok, false);
  assert.equal(readSettings(storage).preset, "compatible");
  assert.equal(saveSettings(storage, local).ok, true);
  assert.equal(readSettings(storage).key, "");
});

test("switching presets replaces untouched fields; DeepSeek fill restores its example explicitly", () => {
  const a = { ...editKey(defaultSettings(), "sample-key"), daily_calls: 15 };
  const local = switchPreset(a, "local");
  assert.deepEqual(local, { ...defaultSettings("local"), daily_calls: 15 });
  const relay = switchPreset(local, "relay");
  assert.deepEqual(relay, { ...defaultSettings("relay"), daily_calls: 15 });
  const editedModel = { ...a, model: "chosen-model" };
  assert.equal(switchPreset(editedModel, "local", new Set(["model"])).model, "chosen-model");
  const elsewhere = editKey(editAddress(editedModel, "https://b.example/v1"), "key-B");
  const changed = switchPreset(elsewhere, "relay", new Set(["base_url", "model"]));
  assert.deepEqual(changed, { ...elsewhere, preset: "relay" });
  assert.deepEqual(fillDeepSeek(changed), { ...defaultSettings(), daily_calls: 15 });
  assert.deepEqual(fillDeepSeek(editedModel), a);
  assert.deepEqual(switchPreset(local, "compatible"), { ...defaultSettings(), daily_calls: 15 });
});

test("the answer counter restarts at UTC+8 midnight; reading never creates a record", () => {
  const storage = memoryStorage();
  const before = Date.UTC(2026, 10, 28, 15, 59, 59, 999);
  const after = before + 1;
  assert.equal(readCount(storage, before), 0);
  assert.equal(storage.getItem("curio.ai.count"), null);
  assert.equal(incrementCount(storage, before), 1);
  assert.equal(incrementCount(storage, before), 2);
  assert.deepEqual(JSON.parse(storage.getItem("curio.ai.count")), { date: "2026-11-28", n: 2 });
  assert.equal(readCount(storage, after), 0);
  assert.equal(incrementCount(storage, after), 1);
  assert.deepEqual(JSON.parse(storage.getItem("curio.ai.count")), { date: "2026-11-29", n: 1 });
  for (const n of [-1, 2.5, "1", null]) {
    storage.setItem("curio.ai.count", JSON.stringify({ date: "2026-11-29", n }));
    assert.equal(readCount(storage, after), 0);
  }
  assert.equal(incrementCount({ getItem: () => null, setItem() { throw new Error("quota"); } }, after), null);
  assert.equal(storage.getItem("curio.ai"), null);
});

// 2026-11-29 第 5 稿：配置列表，最多 10 份，起名字，点一下切换。
test("存几份不同的配置，来回切换，每份的密钥都在，请求只用正在用的那一份", () => {
  const storage = memoryStorage();
  let store = defaultStore();
  const first = store.active;
  store = withConfig(store, first, editKey(activeSettings(store), "key-flash"));
  store = copyConfig(store);
  const second = store.active;
  assert.equal(findConfig(store, second).key, "key-flash");
  store = withConfig(store, second, { ...activeSettings(store), model: "deepseek-pro" });
  store = renameConfig(store, second, "DeepSeek 强");
  store = addConfig(store, newConfig(store.configs, "local"));
  store = withConfig(store, store.active, { ...activeSettings(store), model: "home-model" });
  assert.equal(saveStore(storage, store).ok, true);
  assert.equal(readSettings(storage).preset, "local");
  assert.equal(readSettings(storage).key, "");
  const back = setActive(readStore(storage), second);
  assert.equal(activeSettings(back).model, "deepseek-pro");
  assert.equal(activeSettings(back).key, "key-flash");
  assert.equal(findConfig(back, second).name, "DeepSeek 强");
  assert.equal(readStore(storage).configs.length, 3);
});

test("在一份里改到别家的地址：原来那一份连同密钥不动，另存成新的一份", () => {
  let store = defaultStore();
  const first = store.active;
  store = withConfig(store, first, editKey(activeSettings(store), "key-deepseek"));
  const r = editConfigAddress(store, first, "https://other.example/v1");
  assert.equal(r.forked, true);
  assert.equal(findConfig(r.store, first).key, "key-deepseek");
  assert.equal(findConfig(r.store, first).base_url, "https://api.deepseek.com");
  assert.notEqual(r.store.active, first);
  assert.equal(activeSettings(r.store).key, "");
  assert.deepEqual(activeSettings(r.store).extra, {});
  // 同一个来源里改路径不另存
  const same = editConfigAddress(store, first, "https://api.deepseek.com/v1");
  assert.equal(same.forked, false);
  assert.equal(activeSettings(same.store).key, "key-deepseek");
});

test("最多 10 份；存满以后有密钥的那份不能改到别家地址，也不能再新增、复制", () => {
  let store = withConfig(defaultStore(), "c1", editKey(activeSettings(defaultStore()), "k"));
  for (let i = 0; i < MAX_CONFIGS - 1; i++) store = addConfig(store, newConfig(store.configs, "other"));
  assert.equal(store.configs.length, MAX_CONFIGS);
  assert.equal(addConfig(store, newConfig(store.configs, "other")), store);
  assert.equal(copyConfig(store, "c1"), store);
  const r = editConfigAddress(setActive(store, "c1"), "c1", "https://other.example/v1");
  assert.equal(r.blocked, true);
  assert.equal(findConfig(r.store, "c1").key, "k");
});

test("删掉正在用的那份，切到第一份；读出来不合格的别份只去掉对不上的密钥", () => {
  let store = addConfig(defaultStore(), newConfig(defaultStore().configs, "local"));
  store = deleteConfig(store);
  assert.equal(store.active, "c1");
  const storage = memoryStorage();
  const good = withConfig(defaultStore(), "c1", editKey(activeSettings(defaultStore()), "key-v2"));
  const forged = { ...good, configs: [...good.configs,
    { id: "c2", name: "偷", kind: "relay", base_url: "https://b.example/v1", model: "curio", key: "stolen", key_origin: "https://a.example:443", extra: {} }] };
  storage.setItem("curio.ai", JSON.stringify(forged));
  assert.equal(readStore(storage).configs[1].key, "");
  assert.equal(readStore(storage).configs[0].key, "key-v2");
});

test("第 1 版的设置读进来变成列表里的第一份「DeepSeek」", () => {
  const storage = memoryStorage();
  storage.setItem("curio.ai", JSON.stringify(editKey(defaultSettings(), "key-v1")));
  const store = readStore(storage);
  assert.equal(store.v, 2);
  assert.equal(store.configs.length, 1);
  assert.equal(store.configs[0].name, "DeepSeek");
  assert.equal(activeSettings(store).key, "key-v1");
});

test("第 2 版里正在用的那一份不存在或不合格：当作还没设置", () => {
  const storage = memoryStorage();
  storage.setItem("curio.ai", JSON.stringify({ v: 2, active: "c1", configs: [], daily_calls: 30 }));
  assert.equal(readSettings(storage), null);
  // http 地址却带着密钥：保存会拒绝，读取也要拒绝（两边一致）
  const bad = { v: 2, active: "c1", daily_calls: 30, configs: [{ id: "c1", name: "家里", kind: "local",
    base_url: "http://192.168.1.5:11434/v1", model: "m", key: "secret", key_origin: "http://192.168.1.5:11434", extra: {} }] };
  storage.setItem("curio.ai", JSON.stringify(bad));
  assert.equal(readSettings(storage), null);
  assert.equal(saveStore(memoryStorage(), bad).ok, false);
});

test("中转那一份带着 DeepSeek 专用参数（只有篡改才会这样）：读和存一致，都当作没设置", () => {
  const storage = memoryStorage();
  const tampered = { ...editKey(defaultSettings(), "pass"), preset: "relay" };
  storage.setItem("curio.ai", JSON.stringify(tampered));
  assert.equal(readSettings(storage), null);
  assert.equal(saveSettings(memoryStorage(), tampered).ok, false);
});

test("用「别家兼容服务」模板填上 DeepSeek 的地址，和内置的 DeepSeek 发一样的参数", () => {
  let store = addConfig(defaultStore(), newConfig(defaultStore().configs, "other"));
  const r = editConfigAddress(store, store.active, "https://api.deepseek.com");
  store = withConfig(r.store, r.store.active, { ...activeSettings(r.store), model: "deepseek-flash" });
  assert.deepEqual(prepareSettings(activeSettings(store)).settings.extra, { thinking: { type: "disabled" } });
});

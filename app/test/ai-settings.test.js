import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultSettings, editAddress, editKey, fillDeepSeek, incrementCount, prepareSettings,
  readCount, readSettings, saveSettings, serviceOrigin, switchPreset,
  defaultStore, readStore, saveStore, activeSettings, withProfile, setActive,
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

// 2026-11-29 第 4 稿：三种接法各存一份，单选只换正在用的那一格。
test("点单选在三种接法之间来回切换，填过的密钥一样不丢", () => {
  let store = defaultStore();
  store = withProfile(store, editKey(activeSettings(store), "key-deepseek"));
  store = setActive(store, "local");
  store = withProfile(store, { ...activeSettings(store), model: "home-model" });
  store = setActive(store, "relay");
  store = withProfile(store, editKey(editAddress(activeSettings(store), "https://relay.example/v1"), "family-pass"));
  store = setActive(store, "compatible");
  assert.equal(activeSettings(store).key, "key-deepseek");
  assert.equal(activeSettings(store, "relay").key, "family-pass");
  assert.equal(activeSettings(store, "local").model, "home-model");
});

test("保存时三格都留着；读出来只给正在用的那一格，别格的密钥不会混进请求", () => {
  const storage = memoryStorage();
  let store = withProfile(defaultStore(), editKey(activeSettings(defaultStore()), "key-deepseek"));
  store = setActive(store, "local");
  store = withProfile(store, { ...activeSettings(store), model: "home-model" });
  assert.equal(saveStore(storage, store).ok, true);
  const active = readSettings(storage);
  assert.equal(active.preset, "local");
  assert.equal(active.key, "");
  assert.deepEqual(active.extra, {});
  assert.equal(readStore(storage).profiles.compatible.key, "key-deepseek");
  assert.equal(prepareSettings(activeSettings(setActive(readStore(storage), "compatible"))).settings.key, "key-deepseek");
});

test("同一格里把地址改到别的服务，才清掉这一格的密钥", () => {
  let store = withProfile(defaultStore(), editKey(activeSettings(defaultStore()), "key-deepseek"));
  store = withProfile(store, editAddress(activeSettings(store), "https://other.example/v1"));
  assert.equal(activeSettings(store).key, "");
  store = withProfile(store, editAddress(activeSettings(store), "https://api.deepseek.com"));
  assert.equal(activeSettings(store).key, "");
});

test("第 1 版的设置读进来放进自己那一格；坏掉的别格只去掉对不上的密钥", () => {
  const storage = memoryStorage();
  const v1 = editKey(defaultSettings(), "key-v1");
  storage.setItem("curio.ai", JSON.stringify(v1));
  const store = readStore(storage);
  assert.equal(store.v, 2);
  assert.equal(store.active, "compatible");
  assert.equal(store.profiles.compatible.key, "key-v1");
  assert.equal(store.profiles.relay.key, "");

  const forged = { ...store, profiles: { ...store.profiles,
    relay: { base_url: "https://b.example/v1", model: "curio", key: "stolen", key_origin: "https://a.example:443", extra: {} } } };
  storage.setItem("curio.ai", JSON.stringify(forged));
  assert.equal(readStore(storage).profiles.relay.key, "");
  assert.equal(readStore(storage).profiles.compatible.key, "key-v1");
});

test("第 2 版里缺了正在用的那一格：当作还没设置，不悄悄换成 DeepSeek", () => {
  const storage = memoryStorage();
  storage.setItem("curio.ai", JSON.stringify({ v: 2, active: "compatible", profiles: {}, daily_calls: 30 }));
  assert.equal(readSettings(storage), null);
  storage.setItem("curio.ai", JSON.stringify({ v: 2, active: "relay", daily_calls: 30,
    profiles: { relay: { base_url: "https://relay.example/v1", model: "curio" } } }));
  assert.equal(readSettings(storage), null);
});

test("中转那一格就算地址是 DeepSeek，也不带 extra：迁移、保存、再读，结果一样", () => {
  const storage = memoryStorage();
  const v1 = { ...editKey(defaultSettings(), "pass"), preset: "relay" };
  storage.setItem("curio.ai", JSON.stringify(v1));
  const first = readSettings(storage);
  assert.deepEqual(first.extra, {});
  assert.equal(saveStore(storage, readStore(storage)).ok, true);
  assert.deepEqual(readSettings(storage).extra, {});
});

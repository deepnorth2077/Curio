// 家长页「AI 领航员」卡片：真的把卡片造出来、点单选、点更换、保存。
// #272 第一版因为一处变量名没改，卡片根本打不开；只测设置模块的纯函数抓不到这种错。
// 这里用一个很小的假页面（只认卡片模板里的 id 和三个单选），不引入任何依赖。
import test from "node:test";
import assert from "node:assert/strict";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (k) => (values.has(k) ? values.get(k) : null),
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k),
  };
}

class FakeElement {
  constructor(tag, attrs = {}) {
    Object.assign(this, { tagName: tag, value: "", hidden: false, disabled: false, checked: false, open: false,
      textContent: "", placeholder: "", children: [], listeners: {} }, attrs);
  }
  get valueAsNumber() { return Number(this.value); }
  setAttribute() {}
  addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
  focus() {}
  replaceChildren(...kids) { this.children = kids; }
  add(option) { this.children.push(option); }
}

function fakeCard() {
  const byId = new Map();
  const radios = [];
  const card = new FakeElement("section");
  Object.defineProperty(card, "innerHTML", {
    set(html) {
      for (const [, id] of html.matchAll(/id="([^"]+)"/g)) byId.set(id, new FakeElement("x", { id }));
      for (const [, value] of html.matchAll(/type="radio" name="preset" value="(\w+)"/g)) radios.push(new FakeElement("input", { value }));
    },
  });
  card.querySelector = (sel) => byId.get(sel.replace(/^#/, "")) ?? null;
  card.querySelectorAll = () => radios;
  return { card, byId, radios };
}

async function makeCard(storage) {
  let made;
  globalThis.document = { createElement: () => (made = fakeCard()).card };
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  globalThis.localStorage = storage;
  const { createAiCardForTest } = await import("../parent.js");
  const env = { app: { mode: "writable", pack: { nodes: [], activities: new Map() }, log: null, session: null, profile: null },
    holdsLock: () => true };
  const ai = createAiCardForTest(env);
  const $ = (id) => made.byId.get(id);
  const fire = (el, type) => { el["on" + type]?.({ preventDefault() {} }); for (const f of el.listeners[type] || []) f(); };
  const pick = (preset) => { const r = made.radios.find((x) => x.value === preset); for (const x of made.radios) x.checked = x === r; fire(r, "change"); };
  const type = (id, text) => { $(id).value = text; fire($(id), "input"); };
  const save = () => fire($("aiSettings"), "submit");
  const stored = () => JSON.parse(storage.getItem("curio.ai"));
  return { ai, $, pick, type, save, stored, fire };
}

test("空设备上卡片能打开：默认选中直连兼容服务，填好 DeepSeek，提示还没设置", async () => {
  const c = await makeCard(memoryStorage());
  assert.ok(c.ai.card, "卡片要造得出来");
  assert.equal(c.$("aiUrl").value, "https://api.deepseek.com");
  assert.equal(c.$("aiSettingStatus").textContent, "还没设置 AI 领航员。");
});

test("填了密钥，点别的接法再点回来，密钥还在；保存以后三格都留着", async () => {
  const c = await makeCard(memoryStorage());
  c.type("aiKey", "sk-test-1234");
  c.pick("local");
  assert.equal(c.$("aiKey").value, "");
  c.type("aiModel", "home-model");
  c.pick("compatible");
  assert.equal(c.$("aiKey").value, "sk-test-1234");
  c.save();
  assert.equal(c.stored().profiles.compatible.key, "sk-test-1234");
  assert.equal(c.stored().profiles.local.model, "home-model");
});

test("已经存好的设置：刷新以后来回切换，显示「已保存」的末 4 位", async () => {
  const storage = memoryStorage();
  const first = await makeCard(storage);
  first.type("aiKey", "sk-test-1234");
  first.save();
  const c = await makeCard(storage);
  c.pick("local");
  c.pick("compatible");
  assert.equal(c.$("aiMaskedKey").hidden, false);
  assert.match(c.$("aiKeySuffix").textContent, /1234/);
});

test("在同一种接法里把地址改到别的服务：密钥清空，提示重新填", async () => {
  const c = await makeCard(memoryStorage());
  c.type("aiKey", "sk-test-1234");
  c.type("aiUrl", "https://example.com/v1");
  assert.equal(c.$("aiKey").value, "");
  assert.equal(c.$("aiKeyNotice").hidden, false);
});

test("点了「更换」却没输入新密钥，切走再保存，原来的密钥照旧在", async () => {
  const storage = memoryStorage();
  const first = await makeCard(storage);
  first.type("aiKey", "sk-test-1234");
  first.save();
  const c = await makeCard(storage);
  c.fire(c.$("aiReplace"), "click");
  c.pick("local");
  c.type("aiModel", "home-model");
  c.save();
  assert.equal(c.stored().profiles.compatible.key, "sk-test-1234");
});

test("另一个标签页刚存的中转设置，不会被这张卡片保存时冲掉", async () => {
  const storage = memoryStorage();
  const tabB = await makeCard(storage);          // B 先打开
  const tabA = await makeCard(storage);          // A 存了中转
  tabA.pick("relay");
  tabA.type("aiUrl", "https://relay.example/v1");
  tabA.type("aiKey", "family-pass");
  tabA.save();
  tabB.type("aiModel", "another-model");         // B 只改了直连的模型名
  tabB.save();
  assert.equal(tabB.stored().profiles.relay.key, "family-pass");
  assert.equal(tabB.stored().profiles.relay.base_url, "https://relay.example/v1");
  assert.equal(tabB.stored().profiles.compatible.model, "another-model");
});

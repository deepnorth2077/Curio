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

async function makeCard(storage, lock = { held: true }) {
  let made;
  globalThis.document = { createElement: () => (made = fakeCard()).card };
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  globalThis.localStorage = storage;
  const { createAiCardForTest } = await import("../parent.js");
  const env = { app: { mode: "writable", pack: { nodes: [], activities: new Map() }, log: null, session: null, profile: null },
    holdsLock: () => lock.held };
  const ai = createAiCardForTest(env);
  const $ = (id) => made.byId.get(id);
  const fire = (el, type) => { el["on" + type]?.({ preventDefault() {} }); for (const f of el.listeners[type] || []) f(); };
  const pick = (id) => { $("aiConfig").value = id; fire($("aiConfig"), "change"); };
  const add = (template) => { $("aiTemplate").value = template; fire($("aiAdd"), "click"); };
  const type = (id, text) => { $(id).value = text; fire($(id), "input"); if (id === "aiUrl") fire($(id), "change"); };
  // 一个字一个字地打，只在最后离开输入框时算数
  const typeSlowly = (id, text) => { for (let i = 1; i <= text.length; i++) { $(id).value = text.slice(0, i); fire($(id), "input"); } fire($(id), "change"); };
  const save = () => fire($("aiSettings"), "submit");
  const stored = () => JSON.parse(storage.getItem("curio.ai"));
  return { ai, $, pick, add, type, typeSlowly, save, stored, fire };
}

test("空设备上卡片能打开：一份 DeepSeek，提示还没设置", async () => {
  const c = await makeCard(memoryStorage());
  assert.ok(c.ai.card, "卡片要造得出来");
  assert.equal(c.$("aiUrl").value, "https://api.deepseek.com");
  assert.equal(c.$("aiName").value, "DeepSeek");
  assert.equal(c.$("aiSettingStatus").textContent, "还没设置 AI 领航员。");
});

test("存三份配置，点下拉框来回切换，每份的密钥都还在", async () => {
  const c = await makeCard(memoryStorage());
  c.type("aiKey", "sk-flash-1111");
  c.fire(c.$("aiCopy"), "click");                 // 复制成第二份，改模型名
  c.type("aiName", "DeepSeek 强");
  c.type("aiModel", "deepseek-pro");
  c.add("local");                                  // 第三份：家里电脑
  c.type("aiModel", "home-model");
  c.save();
  const ids = c.stored().configs.map((x) => x.id);
  assert.equal(ids.length, 3);
  c.pick(ids[0]);
  assert.match(c.$("aiKeySuffix").textContent, /1111/);
  c.pick(ids[1]);
  assert.match(c.$("aiKeySuffix").textContent, /1111/);
  assert.equal(c.$("aiModel").value, "deepseek-pro");
  c.pick(ids[2]);
  assert.equal(c.$("aiKey").value, "");
  assert.equal(c.stored().configs[1].name, "DeepSeek 强");
});

test("在一份里把地址改成别家：原来那份和密钥不动，另存成新的一份", async () => {
  const c = await makeCard(memoryStorage());
  c.type("aiKey", "sk-test-1234");
  c.save();
  c.type("aiUrl", "https://example.com/v1");
  assert.equal(c.$("aiKeyNotice").hidden, false);
  assert.equal(c.$("aiKey").value, "");
  c.type("aiModel", "other-model");
  c.save();
  const [orig, fork] = c.stored().configs;
  assert.equal(orig.key, "sk-test-1234");
  assert.equal(orig.base_url, "https://api.deepseek.com");
  assert.equal(fork.base_url, "https://example.com/v1");
  assert.equal(fork.key, "");
});

test("点了「更换」：不输入、或输入后又删光，原来的密钥都照旧在", async () => {
  const storage = memoryStorage();
  const first = await makeCard(storage);
  first.type("aiKey", "sk-test-1234");
  first.save();
  const c = await makeCard(storage);
  c.fire(c.$("aiReplace"), "click");
  c.type("aiKey", "sk-new");
  c.type("aiKey", "");
  c.add("local");
  c.type("aiModel", "home-model");
  c.save();
  assert.equal(c.stored().configs[0].key, "sk-test-1234");
});

test("另一个标签页刚存的配置和新密钥，不会被这张卡片保存时冲掉", async () => {
  const storage = memoryStorage();
  const seed = await makeCard(storage);
  seed.type("aiKey", "sk-old");
  seed.save();
  const tabB = await makeCard(storage);           // B 先打开（拿着旧密钥的快照）
  const tabA = await makeCard(storage);
  tabA.fire(tabA.$("aiReplace"), "click");        // A 换了新密钥，又加了一份中转
  tabA.type("aiKey", "sk-new");
  tabA.add("relay");
  tabA.type("aiUrl", "https://relay.example/v1");
  tabA.type("aiKey", "family-pass");
  tabA.save();
  tabB.type("aiLimit", "40");                     // B 只改了每日上限
  tabB.save();
  const st = tabB.stored();
  assert.equal(st.configs[0].key, "sk-new");
  assert.equal(st.configs.find((x) => x.kind === "relay").key, "family-pass");
  assert.equal(st.daily_calls, 40);
});

test("只读窗口拿到写入权以后先重新读一遍：只改模型名保存，不会把别的窗口换的新密钥改回旧的", async () => {
  const storage = memoryStorage();
  const seed = await makeCard(storage);
  seed.type("aiKey", "sk-old");
  seed.save();
  const lockB = { held: false };
  const tabB = await makeCard(storage, lockB);    // B 只读，拿着旧密钥的快照
  const tabA = await makeCard(storage);
  tabA.fire(tabA.$("aiReplace"), "click");
  tabA.type("aiKey", "sk-new");
  tabA.save();
  lockB.held = true;                              // A 关掉，B 拿到写入权
  tabB.ai.refresh();
  tabB.type("aiModel", "deepseek-pro");
  tabB.save();
  assert.equal(tabB.stored().configs[0].key, "sk-new");
  assert.equal(tabB.stored().configs[0].model, "deepseek-pro");
});

// Codex #272 第三轮
test("删掉一份（正在更换密钥的那份）再新增：新的那份不会接上旧的密钥和「保留原密钥」的提示", async () => {
  const storage = memoryStorage();
  const first = await makeCard(storage);
  first.type("aiKey", "sk-first-123456");
  first.add("other");
  first.type("aiUrl", "https://a.example/v1");
  first.type("aiModel", "m");
  first.type("aiKey", "sk-a-secret-000");
  first.save();
  const c = await makeCard(storage);
  c.fire(c.$("aiReplace"), "click");             // 正在更换「别家服务」那份
  c.fire(c.$("aiDelete"), "click");               // 删掉它
  c.add("relay");                                  // 新增一份，可能用回同一个编号
  assert.equal(c.$("aiKey").placeholder, "");
  c.type("aiUrl", "https://relay.example/v1");
  c.type("aiKey", "x");
  c.type("aiKey", "");
  c.save();
  const relay = c.stored().configs.find((x) => x.kind === "relay");
  assert.equal(relay.key, "");
});

test("空设备上复制默认那份、改模型名、第一次保存：两份都留着", async () => {
  const c = await makeCard(memoryStorage());
  c.fire(c.$("aiCopy"), "click");                 // 原来那份一点没动
  c.type("aiModel", "deepseek-pro");
  c.save();
  assert.equal(c.stored().configs.length, 2);
  assert.deepEqual(c.stored().configs.map((x) => x.model), ["deepseek-flash", "deepseek-pro"]);
});

test("一个字一个字重打同一家的地址（只改路径）：不另存，密钥还在", async () => {
  const c = await makeCard(memoryStorage());
  c.type("aiKey", "sk-test-123456");
  c.save();
  c.typeSlowly("aiUrl", "https://api.deepseek.com/v1");
  c.save();
  assert.equal(c.stored().configs.length, 1);
  assert.equal(c.stored().configs[0].key, "sk-test-123456");
  assert.equal(c.stored().configs[0].base_url, "https://api.deepseek.com/v1");
});

test("很短的口令不显示末 4 位，只写「已保存」", async () => {
  const storage = memoryStorage();
  const first = await makeCard(storage);
  first.add("relay");
  first.type("aiUrl", "https://relay.example/v1");
  first.type("aiKey", "abcd");
  first.save();
  const c = await makeCard(storage);
  assert.equal(c.$("aiKeySuffix").textContent, "已保存");
  assert.ok(!c.$("aiKeySuffix").textContent.includes("abcd"));
});

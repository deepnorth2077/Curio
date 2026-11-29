import test from "node:test";
import assert from "node:assert/strict";
import { ask, createAi, parentErrorMessage, childErrorMessage } from "../ai-client.js";
import { defaultSettings, readCount, saveSettings } from "../ai-settings.js";

const time = Date.parse("2026-11-28T15:00:00Z");
const messages = [
  { role: "system", content: "给孩子一个线索。" },
  { role: "user", content: "它有多长？" },
];
const good = { choices: [{ message: { content: "  好！  " } }] };
const direct = { ...defaultSettings(), key: "example-key" };
const relay = {
  ...defaultSettings("relay"), base_url: "https://relay.example/v1", key_origin: "https://relay.example:443",
  key: "example-passphrase",
};
const local = { ...defaultSettings("local"), model: "home-model" };

function setup(handle = () => Response.json(good)) {
  const values = new Map();
  const sent = [];
  const timers = new Map();
  let now = time;
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const deps = {
    storage,
    now: () => now,
    fetch: (url, options) => {
      sent.push({ url, ...options, parsed: JSON.parse(options.body) });
      return handle(url, options);
    },
    setTimeout: (call, ms) => { timers.set(call, ms); return call; },
    clearTimeout: (call) => timers.delete(call),
  };
  return {
    values, sent, deps, timers, storage,
    count: () => readCount(storage, now),
    setTime: (next) => { now = next; },
  };
}

test("默认服务、同来源改模型、换来源和新密钥在每次发送前核对", async () => {
  const f = setup();
  const a = await ask(direct, messages, f.deps);
  assert.deepEqual(a, { ok: true, answer: "好！", ms: 0 });
  const first = f.sent[0];
  assert.equal(first.url, "https://api.deepseek.com/chat/completions");
  assert.deepEqual(first.headers, { "Content-Type": "application/json", Authorization: "Bearer example-key" });
  assert.deepEqual(first.parsed, {
    model: direct.model, messages, max_tokens: 400, stream: false, thinking: { type: "disabled" },
  });
  assert.equal(first.method, "POST");
  assert.equal(first.redirect, "error");
  assert.equal(first.credentials, "omit");

  await ask({ ...direct, model: "model-b" }, messages, f.deps);
  assert.equal(f.sent[1].parsed.model, "model-b");
  assert.equal(f.sent[1].headers.Authorization, first.headers.Authorization);
  assert.deepEqual(f.sent[1].parsed.thinking, first.parsed.thinking);

  const changed = { ...direct, base_url: "https://b.example/v1/" };
  await ask(changed, messages, f.deps);
  assert.equal(f.sent[2].url, "https://b.example/v1/chat/completions");
  assert.ok(!("Authorization" in f.sent[2].headers));
  assert.ok(!("thinking" in f.sent[2].parsed));
  await ask({ ...changed, key: "new-test-key", key_origin: "https://b.example:443", extra: {} }, messages, f.deps);
  assert.equal(f.sent[3].headers.Authorization, "Bearer new-test-key");
  assert.ok(!("thinking" in f.sent[3].parsed));
  assert.equal(f.count(), 4);
});

test("密钥加 HTTP、坏设置不发送；本地无密钥可发送", async () => {
  const f = setup();
  for (const settings of [null, {}, { ...local, key: "do-not-send" }]) {
    assert.equal((await ask(settings, messages, f.deps)).error, "not_set");
  }
  assert.equal(f.sent.length, 0);
  assert.equal(f.count(), 0);
  await ask(local, messages, f.deps);
  assert.equal(f.sent[0].url, "http://localhost:11434/v1/chat/completions");
  assert.ok(!("Authorization" in f.sent[0].headers));
});

test("入口校验能力名和 Unicode 码点，复用正常保存的设置和舰长年龄", async () => {
  const f = setup();
  saveSettings(f.storage, direct);
  const ai = createAi({ ...f.deps, getAgeBand: () => "G10-12" });
  assert.deepEqual(await ai.ask("other", { question: "好" }), { ok: false, error: "bad_request" });
  for (const question of ["", "   ", "汉".repeat(201), "🌟".repeat(201), null, 2]) {
    assert.deepEqual(await ai.ask("tutor.ask", { question }), { ok: false, error: "bad_request" });
  }
  assert.equal(f.sent.length, 0);
  const question = "🌟".repeat(200);
  const answer = await ai.ask("tutor.ask", { question: `  ${question}  `, context: null, history: [] });
  assert.equal(answer.ok, true);
  assert.equal(f.sent[0].parsed.messages.at(-1).content, question);
  assert.match(f.sent[0].parsed.messages[0].content, /高中/);
  assert.equal(f.count(), 1);
  const neverSetup = setup();
  assert.equal((await createAi(neverSetup.deps).ask("tutor.ask", { question: "好" })).error, "not_set");
});

test("HTTP 状态覆盖非 JSON 错误页，未知服务端文字不进孩子或家长的提示", async () => {
  for (const [status, error] of [[400, "bad_params"], [401, "bad_key"], [402, "no_balance"],
    [403, "forbidden"], [404, "not_found"], [422, "bad_params"], [429, "rate_limited"], [500, "upstream"]]) {
    const f = setup(() => new Response("<html>private diagnostic</html>", { status }));
    const result = await ask(direct, messages, f.deps);
    assert.deepEqual(result, { ok: false, error, status });
    assert.match(parentErrorMessage(result, direct), new RegExp(String(status)));
    assert.doesNotMatch(childErrorMessage(result), /private|HTTP/);
    assert.equal(f.count(), 0);
  }
  const foreign = setup(() => Response.json({ error: { code: "locked", message: "private diagnostic" } }, { status: 429 }));
  assert.deepEqual(await ask(direct, messages, foreign.deps), { ok: false, error: "rate_limited", status: 429 });
});

test("中转新旧错误格式都以已知码优先，缺少或读不到的 Retry-After 省略", async () => {
  for (const [status, code, error, hint] of [
    [502, "no_balance", "no_balance", /DeepSeek.*充值/], [429, "locked", "locked", /解锁/],
    [429, "daily_cap", "daily_cap", /中转今天/], [429, "monthly_cap", "monthly_cap", /下个月/],
    [401, "bad_passphrase", "bad_key", /家庭口令/], [500, "misconfigured", "upstream", /部署手册/],
  ]) {
    for (const body of [{ error: { code } }, { error: code }]) {
      const f = setup(() => Response.json(body, { status, headers: { "Retry-After": "900" } }));
      const result = await ask(relay, messages, f.deps);
      assert.deepEqual(result, { ok: false, error, status, code, retry_after: 900 });
      assert.match(parentErrorMessage(result, relay, time), hint);
      assert.doesNotMatch(childErrorMessage(result), /HTTP|[0-9]/);
      assert.equal(f.count(), 0);
    }
  }
  for (const [value, expected] of [
    [null, undefined], ["invalid", undefined], ["-2", undefined], ["0", 0], [new Date(time + 60000).toUTCString(), 60],
  ]) {
    const f = setup(() => Response.json({ error: { code: "locked" } }, {
      status: 429, headers: value === null ? {} : { "Retry-After": value },
    }));
    const result = await ask(relay, messages, f.deps);
    assert.equal(result.retry_after, expected);
    if (expected === undefined) {
      assert.ok(!("retry_after" in result));
      assert.match(parentErrorMessage(result, relay, time), /大约半小时/);
    }
  }
  const unknown = setup(() => Response.json({ error: "arbitrary raw text" }, { status: 429 }));
  assert.deepEqual(await ask(relay, messages, unknown.deps), { ok: false, error: "rate_limited", status: 429 });
});

test("2xx 的空白答案、错误的响应形状和非 JSON 均不计数", async () => {
  for (const body of [" ", "{}", '{"choices":[{"message":{"content":"  "}}]}', '{"choices":[{"message":{"content":[]}}]}']) {
    const f = setup(() => new Response(body, { status: 200 }));
    assert.deepEqual(await ask(direct, messages, f.deps), { ok: false, error: "upstream", status: 200 });
    assert.equal(f.count(), 0);
  }
});

test("网络失败和客户端自己的超时分别报告，包括收到响应头以后才超时", async () => {
  const network = setup(() => { throw new TypeError("CORS or network"); });
  assert.deepEqual(await ask(direct, messages, network.deps), { ok: false, error: "unreachable" });
  const otherAbort = setup(() => { throw new DOMException("External abort", "AbortError"); });
  assert.equal((await ask(direct, messages, otherAbort.deps)).error, "unreachable");
  for (const [settings, seconds] of [[direct, 20], [local, 60]]) {
    for (const duringBody of [false, true]) {
      const f = setup((url, { signal }) => {
        const wait = () => new Promise((resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return duringBody ? { status: 200, json: wait } : wait();
      });
      const pending = ask(settings, messages, f.deps);
      await Promise.resolve();
      const [[fire, timeoutMs]] = f.timers;
      assert.equal(timeoutMs, seconds * 1000);
      fire();
      const result = await pending;
      assert.equal(result.error, "timeout");
      assert.equal(result.status, duringBody ? 200 : undefined);
      assert.match(parentErrorMessage(result, settings), new RegExp(`${seconds} 秒`));
      assert.equal(f.count(), 0);
      assert.equal(f.timers.size, 0);
    }
  }
});

test("本机额度由成功收到回答的 UTC+8 日期决定；连通测试可使用当前表单且不占额度", async () => {
  const f = setup();
  f.values.set("curio.ai.count", JSON.stringify({ date: "2026-11-28", n: 30 }));
  const ai = createAi(f.deps);
  assert.deepEqual(await ai.ask("tutor.ask", { question: "好", settings: direct }), { ok: false, error: "daily_cap" });
  const lowered = { ...direct, daily_calls: 5 };
  const limit = await ai.ask("tutor.ask", { question: "好", settings: lowered });
  assert.equal(parentErrorMessage(limit, lowered, time, f.count()), "这台设备今天已经收到 30 次回答，上限 5 次。");
  assert.equal(f.sent.length, 0);
  const probe = await ai.testConnection(direct, { age_band: "G10-12" });
  assert.equal(probe.ok, true);
  assert.deepEqual(f.sent[0].parsed.messages.map(m => m.role), ["system", "user"]);
  assert.equal(f.sent[0].parsed.messages[1].content, "请只回复一个字：好");
  assert.equal(f.sent[0].parsed.max_tokens, 400);
  assert.deepEqual(f.sent[0].parsed.thinking, { type: "disabled" });
  assert.equal(f.count(), 30);
  f.setTime(Date.parse("2026-11-28T16:00:00.000Z"));
  assert.equal((await ai.ask("tutor.ask", { question: "好", settings: direct })).ok, true);
  assert.equal(f.count(), 1);
});

test("大小按序列化后的 UTF-8 字节；从最早的整轮开始移除，预览与真正发送的数据完全相同", async () => {
  const f = setup();
  const history = [
    { q: "老问题", a: '🌟"'.repeat(1800) }, { q: "第二问", a: "昨天" }, { q: "第三问", a: "雪".repeat(2100) },
  ];
  let preview;
  const ai = createAi(f.deps);
  const result = await ai.ask("tutor.ask", {
    question: "今天呢？", history, context: null, settings: direct, onMessages: (sent) => { preview = sent; },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(preview, f.sent[0].parsed.messages);
  assert.deepEqual(preview.slice(1).map(m => m.content), ["第二问", "昨天", "第三问", "雪".repeat(2100), "今天呢？"]);
  assert.ok(Buffer.byteLength(f.sent[0].body) <= 16384);
  assert.equal(history.length, 3);
  const base = [{ role: "system", content: "" }, { role: "user", content: "好" }];
  await ask(direct, base, f.deps);
  const free = 16384 - Buffer.byteLength(f.sent[1].body);
  const boundary = [{ role: "system", content: "a".repeat(free) }, base[1]];
  assert.equal((await ask(direct, boundary, f.deps)).ok, true);
  assert.equal(Buffer.byteLength(f.sent[2].body), 16384);
  const tooBig = [{ role: "system", content: boundary[0].content + "b" }, base[1]];
  let previews = 0;
  const rejected = await ask(direct, tooBig, { ...f.deps, onMessages: () => { previews++; } });
  assert.deepEqual(rejected, { ok: false, error: "too_large" });
  assert.equal(previews, 0);
  assert.equal(f.sent.length, 3);
});

test("同一入口只有一个在途请求，前一个完成后可以再问", async () => {
  let respond;
  const f = setup(() => new Promise(resolve => { respond = resolve; }));
  const ai = createAi(f.deps);
  const first = ai.ask("tutor.ask", { question: "第一次", settings: direct });
  const second = ai.ask("tutor.ask", { question: "第二次", settings: direct });
  assert.equal(f.sent.length, 1);
  f.setTime(time + 765);
  respond(Response.json(good));
  assert.deepEqual(await first, { ok: true, answer: "好！", ms: 765 });
  assert.deepEqual(await second, { ok: false, error: "busy" });
  assert.equal(f.count(), 1);
  const next = ai.ask("tutor.ask", { question: "下一问", settings: direct });
  assert.equal(f.sent.length, 2);
  respond(Response.json(good));
  await next;
  assert.equal(f.count(), 2);
});

test("回答按收到的日期计数；请求期间丢了写锁，仍交出回答并停止写入", async () => {
  const midnight = Date.parse("2026-11-28T16:00:00.000Z");
  for (const canWrite of [true, false]) {
    let lockHeld = true;
    const f = setup(() => {
      lockHeld = canWrite;
      f.setTime(midnight);
      return Response.json(good);
    });
    f.setTime(midnight - 1);
    const result = await ask(direct, messages, { ...f.deps, canWrite: () => lockHeld });
    assert.deepEqual(result, { ok: true, answer: "好！", ms: 1 });
    assert.equal(f.count(), canWrite ? 1 : 0);
    if (canWrite) assert.deepEqual(JSON.parse(f.values.get("curio.ai.count")), { date: "2026-11-29", n: 1 });
  }
});

test("localStorage 被浏览器禁用时返回已收到的回答，明确传入 null 时不再读取浏览器的存储", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let reads = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { reads++; throw new DOMException("storage blocked", "SecurityError"); },
  });
  try {
    const f = setup();
    const ai = createAi({ ...f.deps, storage: null });
    assert.equal((await ai.ask("tutor.ask", { question: "好" })).error, "not_set");
    assert.equal((await ai.ask("tutor.ask", { question: "好", settings: direct })).ok, true);
    assert.equal(reads, 0);
    const defaults = { ...f.deps };
    delete defaults.storage;
    assert.equal((await createAi(defaults).ask("tutor.ask", { question: "好" })).error, "not_set");
    assert.equal(reads, 1);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

// 外壳的 AI 接口。所有接法发同一种请求，服务端的原始错误不离开这里。
import { buildMessages } from "./ai-navigator.js";
import { prepareSettings, readSettings, readCount, incrementCount } from "./ai-settings.js";

const MAX_BYTES = 16384;
const encoder = new TextEncoder();
const RELAY_ERRORS = new Map([
  ["no_balance", "no_balance"], ["locked", "locked"], ["daily_cap", "daily_cap"],
  ["monthly_cap", "monthly_cap"], ["bad_passphrase", "bad_key"], ["misconfigured", "upstream"],
]);
const HTTP_ERRORS = new Map([
  [401, "bad_key"], [402, "no_balance"], [403, "forbidden"], [404, "not_found"],
  [400, "bad_params"], [422, "bad_params"], [429, "rate_limited"],
]);

export function questionText(input) {
  const text = typeof input === "string" ? input.trim() : "";
  return text && Array.from(text).length <= 200 ? text : null;
}

function prepareMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2 || messages.length > 8 || messages.length % 2) return null;
  const copy = [];
  for (const [index, message] of messages.entries()) {
    const role = index === 0 ? "system" : index % 2 === 1 ? "user" : "assistant";
    if (message?.role !== role || typeof message.content !== "string") return null;
    copy.push({ role, content: message.content });
  }
  const last = copy[copy.length - 1];
  last.content = questionText(last.content);
  return last.content ? copy : null;
}

function retryAfter(response, now) {
  const raw = response.headers?.get("Retry-After")?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // HTTP 日期也合法，统一换成给界面用的秒数。
  if (!/^[A-Za-z]{3}, /.test(raw)) return undefined;
  const target = Date.parse(raw);
  return Number.isFinite(target) ? Math.max(0, Math.ceil((target - now) / 1000)) : undefined;
}

function serviceFailure(response, body, preset, now) {
  const { status } = response;
  const candidate = typeof body?.error === "string" ? body.error : body?.error?.code;
  const code = preset === "relay" && RELAY_ERRORS.has(candidate) ? candidate : undefined;
  const result = { ok: false, error: RELAY_ERRORS.get(code) || HTTP_ERRORS.get(status) || "upstream", status };
  if (code) result.code = code;
  const retry = retryAfter(response, now);
  if (retry !== undefined) result.retry_after = retry;
  return result;
}

const timeoutSeconds = (settings) => settings?.preset === "local" ? 60 : 20;

function deviceStorage(deps) {
  if ("storage" in deps) return deps.storage;
  try { return globalThis.localStorage; } catch { return null; }
}

// 这里也核对来源；不能只依赖上一次点保存时做过的校验。
export async function ask(settings, messages, deps = {}) {
  const toSend = prepareMessages(messages);
  if (!toSend) return { ok: false, error: "bad_request" };
  if (!settings) return { ok: false, error: "not_set" };
  const checked = prepareSettings(settings);
  if (!checked.ok) return checked;
  const service = checked.settings;
  const storage = deviceStorage(deps);
  const now = deps.now ?? Date.now;
  const started = now();
  if (!deps.connectionTest && readCount(storage, started) >= service.daily_calls) {
    return { ok: false, error: "daily_cap" };
  }

  const request = { model: service.model, messages: toSend, max_tokens: 400, stream: false, ...service.extra };
  let body = JSON.stringify(request);
  while (encoder.encode(body).byteLength > MAX_BYTES) {
    if (toSend.length === 2) return { ok: false, error: "too_large" };
    toSend.splice(1, 2);
    body = JSON.stringify(request);
  }

  const headers = { "Content-Type": "application/json" };
  if (service.key) headers.Authorization = `Bearer ${service.key}`;
  const controller = new AbortController();
  const timer = (deps.setTimeout ?? setTimeout)(() => controller.abort(), timeoutSeconds(service) * 1000);
  let response;
  try {
    const fetcher = deps.fetch ?? globalThis.fetch;
    deps.onMessages?.(toSend);
    response = await fetcher(`${service.base_url}/chat/completions`, {
      method: "POST", headers, body, signal: controller.signal, redirect: "error", credentials: "omit",
    });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      // 非 JSON 的 HTTP 错误照样按状态码认；自己的超时包括读取响应体的时间。
      if (controller.signal.aborted) throw error;
    }
    const finished = now();
    if (response.status < 200 || response.status >= 300) return serviceFailure(response, data, service.preset, finished);
    const content = data?.choices?.[0]?.message?.content;
    const answer = typeof content === "string" ? content.trim() : "";
    if (!answer) return { ok: false, error: "upstream", status: response.status };
    if (!deps.connectionTest && (!deps.canWrite || deps.canWrite())) incrementCount(storage, finished);
    return { ok: true, answer, ms: Math.max(0, finished - started) };
  } catch {
    const error = controller.signal.aborted ? "timeout" : "unreachable";
    return response ? { ok: false, error, status: response.status } : { ok: false, error };
  } finally {
    (deps.clearTimeout ?? clearTimeout)(timer);
  }
}

// 每个页面入口只允许一个在途请求；连通测试可单独进行，不占本机次数。
export function createAi(deps = {}) {
  const pending = new Map();
  function run(entry, input) {
    const question = questionText(input?.question);
    if (!question) return Promise.resolve({ ok: false, error: "bad_request" });
    if (pending.has(entry)) return entry === "connection" ? pending.get(entry) : Promise.resolve({ ok: false, error: "busy" });
    const { context, history, onMessages } = input;
    const age_band = input.age_band ?? deps.getAgeBand?.();
    const messages = buildMessages({ question, context, history, age_band });
    const settings = input.settings === undefined ? readSettings(deviceStorage(deps)) : input.settings;
    const task = ask(settings, messages, { ...deps, onMessages, connectionTest: entry === "connection" })
      .finally(() => pending.delete(entry));
    pending.set(entry, task);
    return task;
  }
  return {
    ask(capability, input) {
      if (capability !== "tutor.ask") return Promise.resolve({ ok: false, error: "bad_request" });
      return run("tutor.ask", input);
    },
    testConnection(settings, options = {}) {
      return run("connection", { ...options, settings, question: "请只回复一个字：好", context: null, history: [] });
    },
  };
}

const PARENT_MESSAGES = {
  busy: "上一个问题还在等回答，请稍等。",
  bad_request: "问题要在 1 到 200 个字之间。",
  too_large: "这次要发的内容太长。",
  not_set: "还没设置 AI 领航员。",
  unreachable: "连不上。可能是地址不对、网络不通，或者这家服务不允许网页直接调用；用家里电脑上的模型时，见下面的说明。",
  bad_key: "密钥不对。",
  forbidden: "服务拒绝了：检查这把密钥有没有开通这个模型的权限。",
  no_balance: "余额不足，请给服务商充值。",
  not_found: "找不到这个接口：检查完整的服务地址，很多服务要带 /v1。",
  bad_params: "服务说请求不对：检查模型名；这个模型可能只支持流式调用或别的参数。",
  rate_limited: "服务商说太频繁。",
  upstream: "服务商出错。",
};

function parentReason(result, settings, now, receivedCount) {
  switch (result.code) {
    case "no_balance": return "DeepSeek 余额不足，请充值。";
    case "locked": {
      const until = new Date(now + result.retry_after * 1000);
      if (!Number.isFinite(until.getTime())) return "口令输错太多次，被锁住了，大约半小时后解锁。";
      const hm = until.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
      return `口令输错太多次，被锁住了，${hm} 解锁。`;
    }
    case "daily_cap": return "中转今天的次数用完了，明天再问，或者在中转的设置里调高。";
    case "monthly_cap": return "中转本月的花费到了上限，下个月 1 日恢复，或者在中转的设置里调高。";
    case "bad_passphrase": return "家庭口令不对。";
    case "misconfigured": return "中转的设置有误，按部署手册检查。";
  }
  switch (result.error) {
    case "daily_cap": return Number.isInteger(receivedCount)
      ? `这台设备今天已经收到 ${receivedCount} 次回答，上限 ${settings.daily_calls} 次。`
      : `这台设备今天收到的回答已达上限（${settings.daily_calls} 次）。`;
    case "timeout": return `等了 ${timeoutSeconds(settings)} 秒没有回答（服务商可能已经计费）。`;
    case "not_set": return result.message || PARENT_MESSAGES.not_set;
    default: return PARENT_MESSAGES[result.error] || PARENT_MESSAGES.upstream;
  }
}

export function parentErrorMessage(result, settings, now = Date.now(), receivedCount) {
  const detail = [];
  if (result.status !== undefined) detail.push(`HTTP ${result.status}`);
  if (result.code) detail.push(result.code);
  const reason = parentReason(result, settings, now, receivedCount);
  return detail.length ? `${reason}（${detail.join("，")}）` : reason;
}

export function childErrorMessage(result) {
  if (result.code === "misconfigured") return "AI 暂时用不了，请家长看看。";
  switch (result.error) {
    case "busy": return PARENT_MESSAGES.busy;
    case "daily_cap": return "今天的问题问完啦，明天再来。";
    case "monthly_cap": return "这个月的问题问完啦，请家长看看。";
    case "bad_request":
    case "too_large": return "问题太长啦，说短一点再问。";
    case "unreachable":
    case "timeout":
    case "upstream": return "信号没连上，等一下再试。";
    case "rate_limited": return "问得太快啦，等一下再问。";
    default: return "AI 暂时用不了，请家长看看。";
  }
}

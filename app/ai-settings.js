// These two device preferences stay outside the learning record and its backup.
const SETTINGS_KEY = "curio.ai";
const COUNT_KEY = "curio.ai.count";
const PRESETS = {
  compatible: { base_url: "https://api.deepseek.com", model: "deepseek-flash" },
  local: { base_url: "http://localhost:11434/v1", model: "" },
  relay: { base_url: "", model: "curio" },
};

function serviceUrl(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  // The client appends a path to this URL. Credentials belong only in the header.
  if (!/^https?:\/\/[^/]/i.test(text) || /[\\?#\s]/u.test(text)) return null;
  try {
    const url = new URL(text);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

/** Canonical origin with an explicit effective port, per ai.md §3. */
export function serviceOrigin(baseUrl) {
  const url = serviceUrl(baseUrl);
  if (!url) return "";
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${url.hostname}:${port}`;
}

function deepSeekExtra() {
  return { thinking: { type: "disabled" } };
}

export function defaultSettings(preset = "compatible") {
  const defaults = PRESETS[preset];
  return {
    v: 1, preset, ...defaults, key: "", key_origin: serviceOrigin(defaults.base_url),
    extra: preset === "compatible" ? deepSeekExtra() : {}, daily_calls: 30,
  };
}

/** Re-evaluate even an unfinished address. Switching back must never revive a discarded key. */
export function editAddress(settings, base_url) {
  const origin = serviceOrigin(base_url);
  if (!origin || settings.key_origin !== origin) {
    return { ...settings, base_url, key: "", key_origin: origin, extra: {} };
  }
  const isDeepSeek = serviceUrl(base_url).href.replace(/\/+$/, "") === PRESETS.compatible.base_url;
  return { ...settings, base_url, extra: isDeepSeek ? settings.extra : {} };
}

export function editKey(settings, key) {
  const origin = serviceOrigin(settings.base_url);
  return { ...editAddress(settings, settings.base_url), key: origin ? key : "", key_origin: origin };
}

export function switchPreset(settings, preset, edited = new Set()) {
  const defaults = defaultSettings(preset);
  const next = editAddress(settings, edited.has("base_url") ? settings.base_url : defaults.base_url);
  if (!edited.has("base_url")) next.extra = defaults.extra;
  return { ...next, preset, model: edited.has("model") ? settings.model : defaults.model };
}

export function fillDeepSeek(settings) {
  const defaults = defaultSettings();
  return { ...editAddress(settings, defaults.base_url), preset: defaults.preset,
    model: defaults.model, extra: defaults.extra };
}

function invalid(message = "还没设置 AI 领航员。") {
  return { ok: false, error: "not_set", message };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Shared by save, unsaved connection tests and the request client. */
export function prepareSettings(value) {
  if (!value || value.v !== 1 || typeof value.preset !== "string" || !Object.hasOwn(PRESETS, value.preset) ||
      typeof value.key !== "string" || typeof value.key_origin !== "string" || !isObject(value.extra)) {
    return invalid();
  }
  const url = serviceUrl(value.base_url);
  if (!url) return invalid("请填完整的 http 或 https 服务地址。");
  if (typeof value.model !== "string" || !value.model.trim()) return invalid("请填写模型名。");
  if (!Number.isInteger(value.daily_calls) || value.daily_calls < 1 || value.daily_calls > 200) {
    return invalid("每天最多收几次回答，请填 1 到 200 的整数。");
  }
  // key_origin in stored or caller-provided settings must itself be canonical.
  if (value.key_origin !== serviceOrigin(value.key_origin) || !value.key_origin) return invalid();
  const base_url = url.href.replace(/\/+$/, "");
  const origin = serviceOrigin(base_url);
  const sameOrigin = origin === value.key_origin;
  const key = sameOrigin ? value.key : "";
  if (key && url.protocol !== "https:") return invalid("带密钥只能用 https 地址");

  let extra = {};
  if (sameOrigin && Object.keys(value.extra).length) {
    const thinking = value.extra.thinking;
    if (base_url !== PRESETS.compatible.base_url || Object.keys(value.extra).length !== 1 ||
        !isObject(thinking) || Object.keys(thinking).length !== 1 || thinking.type !== "disabled") {
      return invalid();
    }
    extra = deepSeekExtra();
  }
  return { ok: true, settings: {
    v: 1, preset: value.preset, base_url, model: value.model.trim(),
    key, key_origin: origin, extra, daily_calls: value.daily_calls,
  } };
}

function readJson(storage, key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

export function readSettings(storage) {
  return prepareSettings(readJson(storage, SETTINGS_KEY)).settings ?? null;
}

export function saveSettings(storage, value) {
  const result = prepareSettings(value);
  if (result.ok) {
    try {
      storage.setItem(SETTINGS_KEY, JSON.stringify(result.settings));
    } catch {
      return invalid("这台设备无法保存 AI 设置。");
    }
  }
  return result;
}

function countDate(nowMs) {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

export function readCount(storage, nowMs) {
  const saved = readJson(storage, COUNT_KEY);
  return saved?.date === countDate(nowMs) && Number.isSafeInteger(saved.n) && saved.n >= 0
    ? saved.n : 0;
}

export function incrementCount(storage, nowMs) {
  const n = readCount(storage, nowMs) + 1;
  try {
    storage.setItem(COUNT_KEY, JSON.stringify({ date: countDate(nowMs), n }));
    return n;
  } catch {
    // A quota/storage failure must not turn an answer already received into a retry.
    return null;
  }
}

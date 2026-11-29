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

  // extra 只属于「直连兼容服务」那一格；别的接法一律不带（迁移、保存、读取三处结果一致）。
  let extra = {};
  if (sameOrigin && value.preset === "compatible" && Object.keys(value.extra).length) {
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

/* ---------- 三种接法各存一份（ai.md 第 3 节，2026-11-29 第 4 稿） ----------
 * curio.ai 第 2 版：{v: 2, active, profiles: {compatible, local, relay}, daily_calls}。
 * 每份 profile 是 {base_url, model, key, key_origin, extra}。单选只换 active，不改任何一份。
 * 第 1 版（只有一份）读进来时放进它自己那一格，其余两格用默认值。 */

const PROFILE_FIELDS = ["base_url", "model", "key", "key_origin", "extra"];

function defaultProfile(preset) {
  const { preset: _p, v: _v, daily_calls: _d, ...profile } = defaultSettings(preset);
  return profile;
}

export function defaultStore() {
  return { v: 2, active: "compatible", daily_calls: 30,
    profiles: Object.fromEntries(Object.keys(PRESETS).map((p) => [p, defaultProfile(p)])) };
}

function pickProfile(value) {
  return Object.fromEntries(PROFILE_FIELDS.map((f) => [f, value[f]]));
}

/** 把某一格的内容拼成第 1 版那种扁平的设置，交给 prepareSettings 和请求。 */
export function activeSettings(store, preset = store.active) {
  return { v: 1, preset, ...store.profiles[preset], daily_calls: store.daily_calls };
}

/** 把扁平的设置写回它自己那一格，active 跟着它。 */
export function withProfile(store, flat) {
  return { ...store, active: flat.preset, daily_calls: flat.daily_calls,
    profiles: { ...store.profiles, [flat.preset]: pickProfile(flat) } };
}

/** 只换正在用的那一格，三份内容都不动。 */
export function setActive(store, preset) {
  return Object.hasOwn(PRESETS, preset) ? { ...store, active: preset } : store;
}

/** 没在用的那几格可能没填完，照样保留；只去掉和自己地址对不上的密钥和 extra。 */
function tidyProfile(preset, profile) {
  const base = defaultProfile(preset);
  if (!isObject(profile)) return base;
  const out = { ...base };
  for (const f of ["base_url", "model", "key"]) if (typeof profile[f] === "string") out[f] = profile[f];
  const origin = serviceOrigin(out.base_url);
  out.key_origin = origin;
  if (profile.key_origin !== origin || (out.key && !out.base_url.trim().toLowerCase().startsWith("https://"))) out.key = "";
  const deepSeek = serviceUrl(out.base_url)?.href.replace(/\/+$/, "") === PRESETS.compatible.base_url;
  out.extra = preset === "compatible" && deepSeek && profile.key_origin === origin && isObject(profile.extra) &&
    profile.extra.thinking?.type === "disabled" ? deepSeekExtra() : {};
  return out;
}

/** 读出来的任何东西都整理成第 2 版；读不懂就是 null（「还没设置」）。 */
function toStore(raw) {
  if (!isObject(raw)) return null;
  if (raw.v === 1) {
    const checked = prepareSettings(raw);
    if (!checked.ok) return null;
    return withProfile(defaultStore(), checked.settings);
  }
  if (raw.v !== 2 || !Object.hasOwn(PRESETS, raw.active) || !isObject(raw.profiles)) return null;
  // 正在用的那一格必须是存下来的完整一份，不能拿默认值顶上（否则会悄悄变成 DeepSeek）。
  const own = raw.profiles[raw.active];
  if (!isObject(own) || !PROFILE_FIELDS.every((f) => f === "extra" ? isObject(own.extra) : typeof own[f] === "string")) return null;
  const store = { v: 2, active: raw.active, daily_calls: raw.daily_calls,
    profiles: Object.fromEntries(Object.keys(PRESETS).map((p) => [p, tidyProfile(p, raw.profiles[p])])) };
  return prepareSettings(activeSettings(store)).ok ? store : null;
}

export function readStore(storage) {
  return toStore(readJson(storage, SETTINGS_KEY));
}

export function readSettings(storage) {
  const store = readStore(storage);
  return store ? prepareSettings(activeSettings(store)).settings : null;
}

/** 保存整份：正在用的那一格必须合格，另外几格原样（整理过）留着。 */
export function saveStore(storage, store) {
  const result = prepareSettings(activeSettings(store));
  if (!result.ok) return result;
  const next = withProfile({ ...store, profiles: Object.fromEntries(Object.keys(PRESETS).map((p) =>
    [p, tidyProfile(p, store.profiles[p])])) }, result.settings);
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    return invalid("这台设备无法保存 AI 设置。");
  }
  return { ...result, store: next };
}

/** 保存一份扁平的设置：写进它自己那一格，别的格子保留原来存着的。 */
export function saveSettings(storage, value) {
  const checked = prepareSettings(value);
  if (!checked.ok) return checked;
  const r = saveStore(storage, withProfile(readStore(storage) ?? defaultStore(), checked.settings));
  return r.ok ? { ok: true, settings: r.settings } : r;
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

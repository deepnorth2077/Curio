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
    const isDeepSeek = settings.preset === "compatible" && serviceUrl(base_url)?.href.replace(/\/+$/, "") === PRESETS.compatible.base_url;
    return { ...settings, base_url, key: "", key_origin: origin, extra: isDeepSeek ? deepSeekExtra() : {} };
  }
  const isDeepSeek = settings.preset === "compatible" && serviceUrl(base_url).href.replace(/\/+$/, "") === PRESETS.compatible.base_url;
  return { ...settings, base_url, extra: isDeepSeek ? deepSeekExtra() : {} };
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

/** 读回旧配置时保留以前允许的模型名，家长仍能打开、修改它和其余配置。 */
function normalizeSettings(value) {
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
  // extra 不看存着的是什么，只按最后的地址推出来：直连兼容服务、地址正好是 DeepSeek 才带关思考的参数。
  // 这样不管从哪个模板起步，同一个地址发出的请求都一样（Codex #272 第三轮第 5 条）。
  const extra = value.preset === "compatible" && base_url === PRESETS.compatible.base_url ? deepSeekExtra() : {};
  // 地址没换来源时，存着的 extra 只能是空的，或者正好等于推出来的那个；别的内容说明被改过，当作没设置。
  if (sameOrigin && Object.keys(value.extra).length && JSON.stringify(value.extra) !== JSON.stringify(extra)) return invalid();
  return { ok: true, settings: {
    v: 1, preset: value.preset, base_url, model: value.model.trim(),
    key, key_origin: origin, extra, daily_calls: value.daily_calls,
  } };
}

/** 保存、测试连接和实际请求都受回答事件的模型名长度限制。 */
export function prepareSettings(value) {
  const result = normalizeSettings(value);
  if (result.ok && [...result.settings.model].length > 128) return invalid("模型名最多 128 个字符。");
  return result;
}

function readJson(storage, key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

/* ---------- 配置列表（ai.md 第 3 节，第 5 稿，Luka 2026-11-29 定） ----------
 * curio.ai 第 2 版：{v: 2, active: "<id>", daily_calls, configs: [{id, name, kind, base_url, model, key, key_origin, extra}]}。
 * 家长可以存最多 10 份配置，起名字，点一下切换。kind 是 compatible / local / relay，只决定提示和 extra。
 * 第 1 版（只有一份）读进来变成列表里的第一份。外壳发请求时只看正在用的那一份，拼成和第 1 版一样的扁平设置。 */

export const MAX_CONFIGS = 10;
const CONFIG_FIELDS = ["base_url", "model", "key", "key_origin", "extra"];

/** 新增时可选的模板。 */
export const TEMPLATES = {
  deepseek: { kind: "compatible", name: "DeepSeek", base_url: "https://api.deepseek.com", model: "deepseek-flash" },
  other: { kind: "compatible", name: "别家服务", base_url: "", model: "" },
  local: { kind: "local", name: "家里电脑", base_url: "http://localhost:11434/v1", model: "" },
  relay: { kind: "relay", name: "Curio 中转", base_url: "", model: "curio" },
};

function cleanName(name, fallback) {
  const text = typeof name === "string" ? name.trim() : "";
  return text ? Array.from(text).slice(0, 20).join("") : fallback;
}

// 新 id 总比列表里最大的大一，删掉的 id 不会马上被下一份接着用（Codex #272 第三轮第 1 条）。
function nextId(configs, floor = 0) {
  const top = Math.max(floor, 0, ...configs.map((c) => Number(/^c(\d+)$/.exec(c.id)?.[1] ?? 0)));
  return "c" + (top + 1);
}

/** 按模板造一份新配置（还没存）。 */
export function newConfig(configs, template = "deepseek") {
  const t = TEMPLATES[template] ?? TEMPLATES.deepseek;
  const isDeepSeek = template === "deepseek";
  return { id: nextId(configs), name: t.name, kind: t.kind, base_url: t.base_url, model: t.model,
    key: "", key_origin: serviceOrigin(t.base_url), extra: isDeepSeek ? deepSeekExtra() : {} };
}

/** 空设备上的样子：一份 DeepSeek，还没填密钥。 */
export function defaultStore() {
  const first = newConfig([], "deepseek");
  return { v: 2, active: first.id, daily_calls: 30, configs: [first] };
}

export function findConfig(store, id = store.active) {
  return store.configs.find((c) => c.id === id) ?? null;
}

/** 某一份拼成第 1 版那种扁平的设置，交给 prepareSettings 和请求。 */
export function activeSettings(store, id = store.active) {
  const c = findConfig(store, id);
  return c ? { v: 1, preset: c.kind, base_url: c.base_url, model: c.model, key: c.key,
    key_origin: c.key_origin, extra: c.extra, daily_calls: store.daily_calls } : null;
}

/** 把扁平的设置写回那一份（名字、id 不变）。 */
export function withConfig(store, id, flat) {
  return { ...store, configs: store.configs.map((c) => c.id !== id ? c : {
    ...c, kind: flat.preset, ...Object.fromEntries(CONFIG_FIELDS.map((f) => [f, flat[f]])) }) };
}

export function setActive(store, id) {
  return findConfig(store, id) ? { ...store, active: id } : store;
}

export function renameConfig(store, id, name) {
  return { ...store, configs: store.configs.map((c) => c.id === id ? { ...c, name } : c) };
}

/** 加一份并切到它；到了上限就原样返回。 */
export function addConfig(store, config) {
  if (store.configs.length >= MAX_CONFIGS) return store;
  return { ...store, configs: [...store.configs, config], active: config.id };
}

/** 复制一份：地址没变，密钥一起带过去。 */
export function copyConfig(store, id = store.active) {
  const c = findConfig(store, id);
  if (!c || store.configs.length >= MAX_CONFIGS) return store;
  return addConfig(store, { ...c, id: nextId(store.configs), name: cleanName(c.name + " 副本", "副本") });
}

export function deleteConfig(store, id = store.active) {
  const configs = store.configs.filter((c) => c.id !== id);
  const active = store.active === id ? (configs[0]?.id ?? null) : store.active;
  return { ...store, configs, active };
}

/**
 * 在一份里改地址：这一份有密钥、而新地址的来源不同时，**原来那一份原样留着**，
 * 自动另存成新的一份（密钥为空），并切到新的那份。没有密钥时就地改。
 * 返回 {store, forked}；已经存满 10 份时不改，返回 blocked: true。
 */
export function editConfigAddress(store, id, base_url) {
  const c = findConfig(store, id);
  if (!c) return { store, forked: false };
  const flat = activeSettings(store, id);
  const sameOrigin = serviceOrigin(base_url) && serviceOrigin(base_url) === c.key_origin;
  if (c.key && !sameOrigin && store.configs.length >= MAX_CONFIGS) return { store, forked: false, blocked: true };
  if (c.key && !sameOrigin) {
    const fork = { ...c, id: nextId(store.configs), name: cleanName(c.name + " 新地址", "新配置"), key: "", extra: {} };
    const next = addConfig(store, fork);
    return { store: withConfig(next, fork.id, editAddress({ ...flat, key: "", extra: {} }, base_url)), forked: true };
  }
  return { store: withConfig(store, id, editAddress(flat, base_url)), forked: false };
}

/** 没在用的那几份：只整理，不拒绝（可以没填完）；去掉和自己地址对不上的密钥、不该有的 extra。 */
function tidyConfig(raw, index) {
  if (!isObject(raw)) return null;
  const kind = Object.hasOwn(PRESETS, raw.kind) ? raw.kind : "compatible";
  const out = { id: typeof raw.id === "string" && /^c\d{1,3}$/.test(raw.id) ? raw.id : "c" + (index + 1),
    name: cleanName(raw.name, "配置 " + (index + 1)), kind, base_url: "", model: "", key: "", key_origin: "", extra: {} };
  for (const f of ["base_url", "model", "key"]) if (typeof raw[f] === "string") out[f] = raw[f];
  const origin = serviceOrigin(out.base_url);
  out.key_origin = origin;
  if (raw.key_origin !== origin || (out.key && !out.base_url.trim().toLowerCase().startsWith("https://"))) out.key = "";
  const deepSeek = serviceUrl(out.base_url)?.href.replace(/\/+$/, "") === PRESETS.compatible.base_url;
  out.extra = kind === "compatible" && deepSeek ? deepSeekExtra() : {};
  return out;
}

/** 检查存档里的活动配置，保留升级前可以保存的模型名。 */
function strictActive(raw, daily_calls) {
  if (!isObject(raw) || !CONFIG_FIELDS.every((f) => f === "extra" ? isObject(raw.extra) : typeof raw[f] === "string")) return false;
  const checked = normalizeSettings({ v: 1, preset: raw.kind, base_url: raw.base_url, model: raw.model, key: raw.key,
    key_origin: raw.key_origin, extra: raw.extra, daily_calls });
  return checked.ok && checked.settings.key === raw.key;
}

/** 读出来的任何东西都整理成第 2 版；读不懂、或者正在用的那一份不合格，就是 null（「还没设置」）。 */
function toStore(raw) {
  if (!isObject(raw)) return null;
  if (raw.v === 1) {
    const checked = normalizeSettings(raw);
    if (!checked.ok) return null;
    const t = checked.settings;
    const isDeepSeek = t.preset === "compatible" && t.base_url === PRESETS.compatible.base_url;
    const name = isDeepSeek ? "DeepSeek" : { compatible: "别家服务", local: "家里电脑", relay: "Curio 中转" }[t.preset];
    const c = { id: "c1", name, kind: t.preset, base_url: t.base_url, model: t.model, key: t.key, key_origin: t.key_origin, extra: t.extra };
    return { v: 2, active: "c1", daily_calls: t.daily_calls, configs: [c] };
  }
  if (raw.v !== 2 || !Array.isArray(raw.configs) || raw.configs.length > MAX_CONFIGS) return null;
  const activeRaw = raw.configs.find((c) => isObject(c) && c.id === raw.active);
  if (!strictActive(activeRaw, raw.daily_calls)) return null;
  const configs = [];
  raw.configs.forEach((c, i) => {
    const t = tidyConfig(c, i);
    if (t && !configs.some((x) => x.id === t.id)) configs.push(t);
  });
  return { v: 2, active: raw.active, daily_calls: raw.daily_calls, configs };
}

export function readStore(storage) {
  return toStore(readJson(storage, SETTINGS_KEY));
}

export function readSettings(storage) {
  const store = readStore(storage);
  return store ? prepareSettings(activeSettings(store)).settings ?? null : null;
}

/** 保存整份：正在用的那一份必须合格，别的整理后留着；最多 10 份。 */
export function saveStore(storage, store) {
  const flat = activeSettings(store);
  if (!flat) return invalid("请先选一份配置。");
  const result = prepareSettings(flat);
  if (!result.ok) return result;
  if (store.configs.length > MAX_CONFIGS) return invalid(`最多存 ${MAX_CONFIGS} 份配置。`);
  const configs = store.configs.map((c, i) => c.id === store.active
    ? { ...c, name: cleanName(c.name, "配置 " + (i + 1)), kind: result.settings.preset,
        ...Object.fromEntries(CONFIG_FIELDS.map((f) => [f, result.settings[f]])) }
    : tidyConfig(c, i));
  const next = { v: 2, active: store.active, daily_calls: result.settings.daily_calls, configs };
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    return invalid("这台设备无法保存 AI 设置。");
  }
  return { ...result, store: next };
}

/** 保存一份扁平的设置：写进正在用的那一份（没有就新增一份），别的配置保留。 */
export function saveSettings(storage, value) {
  const checked = prepareSettings(value);
  if (!checked.ok) return checked;
  let store = readStore(storage);
  if (!store) {
    store = defaultStore();
  }
  store = withConfig({ ...store, daily_calls: checked.settings.daily_calls }, store.active, checked.settings);
  const r = saveStore(storage, store);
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

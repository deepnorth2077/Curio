// 家长页（docs/specs/backup.md 第 10 节）：上次备份、记录指纹、恢复密钥（2.3）、做备份（第 7 节）、
// 导出成文字（第 9 节）、从备份恢复（6.3）、上次恢复没做完时的两个按钮。
// 只通过 env 拿外壳的状态（存储、日志、写锁），不在模块顶层碰 DOM，Node 里也能导入。
import { MESSAGES, generateKey, formatKey, parseKey, buildBackup, readBackup, fingerprint, buildExport } from "./backup.js";
import { planRestore, runRestore, abandonRestore, isClean } from "./restore.js";
import { replayInbox } from "../kernel/js/log.js";
import { sweepErased } from "./commit.js";
import { projectProfile, schoolYear, grade, currentGradeOf } from "../kernel/js/profile.js";
import { submitCaregiver } from "./session.js";
import { recordsHtml, readQuestions } from "./ask.js";
import { buildContext } from "./ai-navigator.js";
import { createAi, parentErrorMessage } from "./ai-client.js";
import { defaultStore, readStore, saveStore, activeSettings, findConfig, withConfig, setActive, renameConfig, addConfig,
  copyConfig, deleteConfig, newConfig, editConfigAddress, MAX_CONFIGS, prepareSettings, editKey, readCount } from "./ai-settings.js";

export { currentGradeOf };

/** 规格原话（2.3、6.1、第 7、10 节）。 */
export const TEXT = Object.freeze({
  askWriter: "请在正在用的那个窗口里做",
  keyDiffer: "和刚才的不一样，请对照纸上再看看",
  keyMismatch: "这台设备用的是另一把恢复密钥，两把都要留着",
  otherLearner: "这个备份是另一个孩子的，这台设备上已经有记录了",
  textConflict: "这个备份和这台设备上的问答对不上，没有恢复",
  otherRestore: "上次恢复的是另一个备份，请先用它恢复完，或者点『不恢复了』",
  noSpace: "这台设备的空间不够了",
  selfCheck: "备份没做成，请再试一次",
  keepSafe: "备份文件请存在只有你能打开的地方。",
  noSync: "恢复出来的设备和原来的不会自动同步（以后做了同步才会）。演练完以后，请只在一台设备上继续用。",
  mayClear: "这台设备可能会自动清理记录，请常备份",
  unfinished: "上次恢复没做完",
  cleanHint: "以前在别的设备上用过？请家长从备份恢复",
});
/** 舰长资料（docs/specs/profile.md 第 4 节）的原话。 */
export const PROFILE_TEXT = Object.freeze({
  title: "舰长资料",
  restoreFirst: "要从备份恢复的话，先恢复，资料会跟着回来",
  noRestoreAfter: "保存以后，这台设备就不能再从备份恢复",
  missing: "还没填舰长资料",
});
/** 教材代号 → 名字（profile.md 第 1 节的表）。 */
export const BOOKS = Object.freeze({ math: { renjiao: "人教版" }, science: { jiaoke: "教科版" } });
const SUBJECTS = [["math", "数学"], ["science", "科学"]];
const HOME_OFFSET_MS = 8 * 3600 * 1000;
const MISMATCH_FLAG = "curio.keyMismatch";
const RESTORED_NOTE = "curio.restored";
const DAY = 864e5;

export { isClean };

/** 指纹显示成两组：3fa9 c021。 @param {string} fp */
export const formatFingerprint = (fp) => `${fp.slice(0, 4)} ${fp.slice(4, 8)}`;

/**
 * 上次备份的说法（第 10 节）。
 * @param {{at: string}|null} last @param {number} nowMs
 * @returns {{text: string, loud: boolean}}
 */
export function lastBackupText(last, nowMs) {
  if (!last) return { text: "还没有备份", loud: true };
  const days = Math.max(0, Math.floor((nowMs - Date.parse(last.at)) / DAY));
  return { text: days === 0 ? "今天" : `${days} 天前`, loud: days > 30 };
}

/**
 * 入口旁边的小圆点（第 10 节、拍板第 4 条）：超过 30 天没备份。从没备份过时，从最早的一条记录算起。
 * @param {{clean: boolean, lastBackup: {at: string}|null, firstEventAt: string|null}} s @param {number} nowMs
 */
export function needsDot(s, nowMs) {
  if (s.clean) return false;
  const from = s.lastBackup ? s.lastBackup.at : s.firstEventAt;
  return !!from && nowMs - Date.parse(from) > 30 * DAY;
}

/* ============================================================
   舰长资料（docs/specs/profile.md 第 4、5 节）：纯函数，时间一律传时间戳
   ============================================================ */
/** 「这个学年：2026 年 9 月～2027 年 8 月」（学年按 UTC+8）。 @param {number} nowMs */
export function schoolYearText(nowMs) {
  const y = schoolYear(nowMs);
  return `这个学年：${y} 年 9 月～${y + 1} 年 8 月`;
}

/** 确认句：「这个学年读 3 年级，数学人教版，科学教科版」；越界时开头照实说「还没上小学」「已经毕业」。 @param {any} profile @param {number} nowMs */
export function profileSentence(profile, nowMs) {
  const g = grade(profile.entry_year, nowMs);
  const parts = [g < 1 ? "还没上小学" : g > 12 ? "已经毕业" : `这个学年读 ${g} 年级`];
  for (const [k, name] of SUBJECTS) {
    const code = profile.textbooks && profile.textbooks[k];
    const book = code && Object.prototype.hasOwnProperty.call(BOOKS[k], code) ? BOOKS[k][code] : null;
    if (book) parts.push(`${name}${book}`);
  }
  return parts.join("，");
}

/** 「11 月 21 日保存」：生效那条的 occurred_at，按 UTC+8。 @param {string} occurredAt */
export function savedDateText(occurredAt) {
  const d = new Date(Date.parse(occurredAt) + HOME_OFFSET_MS);
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日保存`;
}

/** 下拉默认选的年级：有资料时是当前年级（越界时取 1 或 12），没有时是 3。 @param {any} profile @param {number} nowMs */
export function defaultGrade(profile, nowMs) {
  if (!profile) return 3;
  return Math.min(12, Math.max(1, grade(profile.entry_year, nowMs)));
}

/**
 * 要写的 profile.set 的 payload：rev = 当前生效的 rev + 1（没有时 1），entry_year = schoolYear(现在) − N + 1。
 * @param {any} current 当前生效的资料（projectProfile(...).profile）或 null
 * @param {number} gradeN 1～12 @param {number} nowMs @param {Record<string, string>} textbooks
 */
export function profilePayload(current, gradeN, nowMs, textbooks) {
  if (!Number.isInteger(gradeN) || gradeN < 1 || gradeN > 12) throw new Error("年级要是 1～12");
  return { rev: current ? current.rev + 1 : 1, entry_year: schoolYear(nowMs) - gradeN + 1, textbooks: { ...textbooks } };
}

/** 家长入口的「还没填舰长资料」：不干净、而且还没有资料时才显示。 @param {{clean: boolean, profile: any}} s */
export const needsProfileHint = (s) => !s.clean && !s.profile;

/** 重新算 app.profile（profile/1 的投影）。 @param {any} app */
export function refreshProfile(app) {
  app.profile = projectProfile(app.log ? app.log.events() : []);
  return app.profile;
}

/** 这个窗口现在能不能保存资料：拿着写锁、可以写（不是「上次恢复没做完」）、会话已经开好。 @param {any} env */
const canSaveProfile = (env) => !!(env.holdsLock() && env.app.mode === "writable" && env.app.session && !env.app.session.committer.frozen);

/**
 * 保存舰长资料：写一条 profile.set（走 committer 的同一条写入路径），然后更新 app.profile。
 * @param {any} env 需要 app、holdsLock、ids（含 caregiver、event）、now；nowMs 可选（默认 Date.now）
 * @param {{grade: number, textbooks: Record<string, string>}} choice
 * @returns {Promise<{ok: true, raw: string}|{ok: false, error: "readonly"|"failed", cause?: any}>}
 */
export async function saveProfile(env, choice) {
  const app = env.app;
  if (!canSaveProfile(env)) return { ok: false, error: "readonly" };
  const nowMs = env.nowMs ? env.nowMs() : Date.now();
  const current = app.profile ? app.profile.profile : null;
  const payload = profilePayload(current, choice.grade, nowMs, choice.textbooks);
  try {
    const s = app.session;
    const { raw } = await submitCaregiver({ store: app.store, identity: s.identity, committer: s.committer }, { ids: env.ids, now: env.now }, { verb: "profile.set", payload });
    refreshProfile(app);
    app.clean = false;
    return { ok: true, raw };
  } catch (e) {
    return { ok: false, error: "failed", cause: e };
  }
}

/** 文件头里的 created_at 用这台设备的时间显示。 @param {string} utc */
function localTime(utc) {
  const d = new Date(utc);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const safeStorage = (kind) => { try { return kind === "local" ? globalThis.localStorage : globalThis.sessionStorage; } catch { return null; } };

/* ============================================================
   页面状态
   ============================================================ */
/** @type {any} */
let pv = { screen: "home" };
let token = 0;
let aiCard = null;
// 对话随页面清空，尚未结束的请求仍占用这个入口。
let aiRequestPending = false;
/** 正在恢复（写事务进行中）：不让别的按钮插进来 */
let running = false;

/** 问答记录里点了「删除」、还没确认的那一条 */
let confirmingQa = /** @type {string|null} */ (null);
/** 正显示着的问答记录（外壳在回答到达、别的窗口改了以后调用 refreshRecords 重画它） */
let records = /** @type {null|{env: any, el: HTMLElement, my: number}} */ (null);
export function refreshRecords() { if (records && records.my === token && records.el.isConnected) renderRecords(records.env, records.el, records.my); }

/** 离开家长页即丢弃本次试问，并让尚未完成的渲染和回复失效。 */
export function leaveParent() {
  token++;
  confirmingQa = null;
  aiCard?.dispose();
  aiCard = null;
}

/** 进入家长页时调用：回到首页（正在恢复时不打断）。 @param {{restoreOpen?: boolean}} [o] */
export function resetParent(o = {}) {
  if (running) return;
  leaveParent();
  freeUrl();
  pv = { screen: "home", restoreOpen: !!o.restoreOpen };
}
function freeUrl() { if (pv && pv.url) { try { URL.revokeObjectURL(pv.url); } catch { /* 无所谓 */ } } }

/**
 * @typedef {{
 *   app: any,
 *   main: HTMLElement,
 *   esc: (s: unknown) => string,
 *   now: () => string,
 *   newBatchId: () => string,
 *   holdsLock: () => boolean,
 *   reload: (toParent: boolean) => void,
 * }} Env
 */

/** 画家长页。 @param {Env} env */
export async function renderParent(env) {
  const my = ++token;
  const { app, main, esc } = env;
  if (!app.store) { main.innerHTML = `<section class="parent"><p>这个浏览器不能记录。</p></section>`; return; }
  const head = (title, back = true) => `<div class="p-head">${back ? `<a class="back" href="${app.home === "metro" ? "#metro" : "#"}" data-p="tochart" aria-label="回到${app.home === "metro" ? "地铁" : "星图"}"><span aria-hidden="true">←</span><span>${app.home === "metro" ? "地铁" : "星图"}</span></a>` : ""}<h1>${esc(title)}</h1></div>`;
  const msg = pv.msg ? `<p class="p-msg" role="alert">${esc(pv.msg)}</p>` : "";
  let html = "";

  if (pv.screen === "home") {
    let snap;
    try { snap = await app.store.snapshot(); } catch (e) { console.error(e); if (my === token) main.innerHTML = `<section class="parent">${head("家长")}<p class="p-msg" role="alert">读不出记录。请刷新页面。</p></section>`; return; }
    const events = app.log ? app.log.events() : [];
    const fp = await fingerprint(events.map((e) => e.event_id));
    let persisted = false;
    try { persisted = !!(navigator.storage && typeof navigator.storage.persisted === "function" && await navigator.storage.persisted()); } catch { persisted = false; }
    if (my !== token) return;
    const clean = isClean(snap);
    const last = lastBackupText(snap.lastBackup, Date.now());
    const mismatch = safeStorage("local")?.getItem(MISMATCH_FLAG) === "1";
    let restored = null;
    try { restored = JSON.parse(safeStorage("session")?.getItem(RESTORED_NOTE) || "null"); safeStorage("session")?.removeItem(RESTORED_NOTE); } catch { restored = null; }
    pv.snap = snap;
    const profileCard = profileCardHtml(env, clean);
    // 「AI 领航员」卡片和它下面的「问答记录」（questions.md 第 7 节）
    const aiMount = '<div data-p="aiMount"></div><div data-p="qaMount"></div>';
    const restoreForm = `<form class="p-form" data-p="restoreForm" autocomplete="off">
        <label class="p-label" for="rf">1. 选备份文件（名字像 curio-backup-….curio）</label>
        <input id="rf" name="file" type="file" class="p-file">
        <label class="p-label" for="rk">2. 输入恢复密钥（6 个数字）</label>
        <input id="rk" name="key" class="p-input" type="text" inputmode="numeric" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" maxlength="20" placeholder="例如 482 105">
        <p id="rmsg" class="p-msg" role="alert" hidden></p>
        <div class="btns start"><button class="btn ink big" type="submit">读备份</button></div>
      </form>`;
    html = `${head("家长")}
      ${snap.restoring ? `<div class="card warn-card"><h2>${TEXT.unfinished}</h2><p>可以选同一个备份文件再恢复一次，也可以不恢复了，就用现在这些。</p>
        <div class="btns start"><button class="btn ink big" type="button" data-p="openRestore">再恢复一次</button><button class="btn big" type="button" data-p="abandon">不恢复了，就用现在这些</button></div></div>` : ""}
      ${restored ? `<div class="card good-card" role="status"><h2>恢复好了</h2><p>${esc(restored)}</p><p class="muted small">请和原来那台设备对一对下面的指纹。</p></div>` : ""}
      ${mismatch ? `<div class="card warn-card"><p><b>${TEXT.keyMismatch}</b></p></div>` : ""}
      ${msg}
      <div class="card">
        <p class="p-stat">上次备份：<b class="${last.loud ? "loud" : ""}">${esc(last.text)}</b></p>
        <p class="p-stat">${events.length ? `记录 ${events.length} 条 · 指纹 <b class="mono">${formatFingerprint(fp)}</b>` : "还没有记录"}</p>
        ${persisted ? "" : `<p class="muted small">${TEXT.mayClear}</p>`}
      </div>
      ${clean ? `<div class="card main-card"><h2>从备份恢复</h2><p>以前在别的设备上用过？选那台设备做的备份文件，输入恢复密钥。</p>${restoreForm}</div>
        ${profileCard}
        <div class="card"><div class="btns start"><button class="btn" type="button" data-p="export">导出成文字</button></div></div>${aiMount}`
      : `${profileCard}<div class="card"><h2>备份</h2>
          <div class="btns start"><button class="btn ink big" type="button" data-p="backup">做一份备份</button></div>
          <p class="small">${TEXT.keepSafe}</p>
          <div class="btns start"><button class="btn" type="button" data-p="export">导出成文字</button>${snap.recoveryKey ? `<button class="btn" type="button" data-p="showKey">再看一次恢复密钥</button>` : ""}</div>
        </div>
        ${aiMount}
        <div class="card">${pv.restoreOpen ? `<h2>从备份恢复</h2>${restoreForm}` : `<p>从另一台设备做的备份里，把记录拿回来。</p><div class="btns start"><button class="btn big" type="button" data-p="openRestore">从备份恢复</button></div>`}</div>`}
      <p class="muted small p-note">${TEXT.noSync}</p>`;
  } else if (pv.screen === "key") {
    html = `${head("恢复密钥")}
      <div class="card">
        <p class="keybig mono" aria-label="恢复密钥 ${esc(pv.digits.split("").join(" "))}">${esc(formatKey(pv.digits))}</p>
        <p>${pv.purpose === "new" ? "请把这 6 个数字抄在两张纸上，放在两个地方。" : "这是这台设备的恢复密钥。"}</p>
        <p>换设备、恢复备份时要输入它。纸条丢了，备份就很难打开。</p>
        ${msg}
        <div class="btns start">
          <button class="btn big" type="button" data-p="print">打印</button>
          ${pv.purpose === "new" ? `<button class="btn ink big" type="button" data-p="copied">抄好了</button>` : `<button class="btn ink big" type="button" data-p="home">好了</button>`}
        </div>
      </div>`;
  } else if (pv.screen === "confirm") {
    html = `${head("确认恢复密钥")}
      <div class="card">
        <form class="p-form" data-p="confirmForm" autocomplete="off">
          <label class="p-label" for="ck">看着纸，把 6 个数字输一遍</label>
          <input id="ck" name="key" class="p-input" type="text" inputmode="numeric" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" maxlength="20">
          ${msg}
          <div class="btns start"><button class="btn ink big" type="submit">确定</button><button class="btn big" type="button" data-p="backToKey">回去再看</button></div>
        </form>
      </div>`;
  } else if (pv.screen === "working") {
    html = `${head(pv.title || "请稍等", false)}<div class="card"><p class="p-busy" role="status">${esc(pv.text)}</p></div>`;
  } else if (pv.screen === "backupDone") {
    html = `${head("备份做好了")}
      <div class="card">
        <p>文件：<span class="mono">${esc(pv.fileName)}</span></p>
        <div class="btns start">
          <a class="btn ink big" data-p="download" href="${esc(pv.url)}" download="${esc(pv.fileName)}">下载备份文件</a>
          ${pv.canShare ? `<button class="btn big" type="button" data-p="share">存到文件或网盘</button>` : ""}
        </div>
        <p class="small">${TEXT.keepSafe}</p>
        ${pv.saved ? `<p class="p-ok" role="status">${esc(pv.saved)}</p>` : ""}
        ${msg}
        <p class="p-stat">${pv.count ? `记录 ${pv.count} 条 · 指纹 <b class="mono">${formatFingerprint(pv.fp)}</b>` : "还没有记录"}</p>
        <p class="muted small">请记下指纹。换设备恢复以后，两边的指纹一样，记录就一样。</p>
        <div class="btns start"><button class="btn" type="button" data-p="home">回到家长页</button></div>
      </div>`;
  } else if (pv.screen === "exportDone") {
    html = `${head("导出好了")}
      <div class="card">
        <p>文件：<span class="mono">${esc(pv.fileName)}</span></p>
        <p class="small">这是文字版，谁都能打开看，不加密，也不能用来恢复。</p>
        <div class="btns start"><a class="btn ink big" href="${esc(pv.url)}" download="${esc(pv.fileName)}">下载文字文件</a><button class="btn" type="button" data-p="home">回到家长页</button></div>
      </div>`;
  } else if (pv.screen === "restoreConfirm") {
    const r = pv.plan.report;
    html = `${head("要恢复的备份")}
      <div class="card">
        <p>这个备份是 <b>${esc(localTime(pv.header.created_at))}</b> 做的。</p>
        <ul class="p-list">
          <li>新的记录 <b>${r.accepted}</b> 条</li>
          <li>重复 <b>${r.duplicate}</b> 条</li>
          ${r.not_yet_known ? `<li>这一版还看不懂的 <b>${r.not_yet_known}</b> 条（更新 Curio 以后会算上）</li>` : ""}
          ${r.quarantined_new ? `<li>有问题、先放到一边的 <b>${r.quarantined_new}</b> 条</li>` : ""}
        </ul>
        ${r.ownEarlier ? `<p>备份里有这台设备以前的记录。</p>` : ""}
        ${pv.plan.changeIdentity ? `<p>恢复以后，这台设备上的星星换成备份里的。</p>` : ""}
        ${pv.plan.keyMismatch ? `<p><b>${TEXT.keyMismatch}</b></p>` : ""}
        ${msg}
        <div class="btns start"><button class="btn ink big" type="button" data-p="doRestore">恢复</button><button class="btn big" type="button" data-p="home">先不恢复</button></div>
      </div>`;
  } else if (pv.screen === "restoreResult") {
    const r = pv.plan.report;
    html = pv.result.ok
      ? `${head("恢复好了", false)}<div class="card good-card" role="status"><p>新的记录 <b>${r.accepted}</b> 条，重复 <b>${r.duplicate}</b> 条。</p><p>点「好」，页面会重新打开。</p>
          <div class="btns start"><button class="btn ink big" type="button" data-p="reloadParent">好</button></div></div>`
      : `${head("恢复没做完", false)}<div class="card warn-card" role="alert"><p>${pv.result.error === "lock_lost" ? "这个窗口停止记录了。" : "写到一半出错了。"}已经写进去的不会坏。</p>
          <p>请刷新页面，然后在家长页点「再恢复一次」，或者「不恢复了，就用现在这些」。</p>
          <div class="btns start"><button class="btn ink big" type="button" data-p="reloadParent">刷新</button></div></div>`;
  }
  if (my !== token) return;
  main.innerHTML = `<section class="parent" aria-label="家长页">${html}</section>`;
  bind(env);
  const mount = main.querySelector('[data-p="aiMount"]');
  if (mount) {
    aiCard ??= createAiCard(env);
    mount.replaceWith(aiCard.card);
    aiCard.refresh();
  }
  const qa = main.querySelector('[data-p="qaMount"]');
  if (qa) renderRecords(env, /** @type {HTMLElement} */ (qa), my);
  const sel = pv.screen === "confirm" ? "#ck" : pv.screen === "home" && pv.profileConfirm ? '[data-p="profileYes"]' : pv.screen === "home" && pv.profileFocus ? "#profileCard" : "h1";
  const focus = /** @type {HTMLElement|null} */ (main.querySelector(sel) || main.querySelector("h1"));
  if (focus) { if (focus.tagName !== "BUTTON" && focus.tagName !== "INPUT") focus.setAttribute("tabindex", "-1"); focus.focus({ preventScroll: true }); }
  if (focus && focus.tagName !== "H1") focus.scrollIntoView({ block: "center" });
  else main.scrollTo({ top: 0 });
  pv.profileFocus = false;
}

/**
 * 问答记录（questions.md 第 7 节）：同信号站的列表，每条多一个「删除」。确认以后用家长身份提交一条 question.erased，
 * 同一个事务里删掉这个问题的全部文字（提交器按已接收的事件算删除范围）。列表每次从存储的快照重新读。
 */
async function renderRecords(env, el, my) {
  const { app } = env;
  let items = [];
  try {
    const snap = await app.store.snapshot();
    items = snap.identity ? readQuestions(snap) : [];
  } catch (e) { console.error(e); }
  if (my !== token || !el.isConnected) return;
  records = { env, el, my };
  const enabled = env.holdsLock() && app.mode === "writable" && !!app.session;
  const titleOf = (id) => app.pack?.nodes.find((n) => n.id === id)?.title || null;
  const focusId = /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.del || /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.delyes || null;
  el.innerHTML = recordsHtml({ items, titleOf, confirming: confirmingQa, enabled });
  const again = () => renderRecords(env, el, my);
  for (const b of el.querySelectorAll("[data-del]")) {
    b.addEventListener("click", () => { confirmingQa = /** @type {HTMLElement} */ (b).dataset.del || null; again(); });
  }
  el.querySelector("[data-delno]")?.addEventListener("click", () => { confirmingQa = null; again(); });
  const yes = /** @type {HTMLButtonElement|null} */ (el.querySelector("[data-delyes]"));
  if (yes) {
    if (focusId) yes.focus({ preventScroll: true });
    yes.addEventListener("click", async () => {
      const question_id = yes.dataset.delyes || "";
      yes.disabled = true;
      try {
        await submitCaregiver(app.session, { ids: env.ids, now: env.now }, { verb: "question.erased", payload: { question_id, reason: "requested" } });
        confirmingQa = null;
        env.forgetQuestion?.(question_id); // 这个窗口里正在等它的回答：「正在等」的那一句马上消失
        env.notifyQuestions?.();          // 别的窗口重新读，删掉的不留在它们的信号站里
      } catch (e) {
        console.error(e);
        const msg = document.createElement("p");
        msg.className = "p-msg";
        msg.setAttribute("role", "alert");
        msg.textContent = "没删掉，请刷新页面再试一次。";
        yes.closest(".qa")?.append(msg);
        return;
      }
      again();
    });
  }
}

/* 家长页的 AI 设置和试问台（ai.md 第 8 节）。这次访问的草稿和对话只随卡片存在。 */
function createAiCard(env) {
  const { app, holdsLock } = env;
  const storage = safeStorage("local");
  const canWrite = () => holdsLock() && app.mode === "writable";
  // 和孩子提问共用外壳的 AI 入口（#278 审查第 3 条）；单独测卡片时没有外壳，自己建一个
  const ai = env.ai || createAi({ storage, canWrite });
  // 配置列表（ai.md 第 3、8 节）：store 是整份，正在用的那一份由 store.active 指出。
  let savedStore = readStore(storage);
  let store = savedStore || defaultStore();
  const current = () => activeSettings(store);
  const cur = () => findConfig(store);
  // 这张卡片里改过、新增的配置 id，删掉的 id，以及是否改过每日上限。保存时盖到存储里最新的那份上。
  let dirty = new Set(), deleted = new Set(), dailyDirty = false;
  // 正在输入或更换密钥的那几份；更换时记下原来的密钥，没输入（或删光）就还用它。
  let typing = {}, replacing = {}, originalKey = {};
  let lastEnabled = null;
  let history = [];
  let conversationVersion = 0;
  let settingsVersion = 0;
  const card = document.createElement("section");
  card.id = "aiCard";
  card.className = "card";
  card.setAttribute("aria-labelledby", "aiTitle");
  card.innerHTML = `
    <h2 id="aiTitle">AI 领航员</h2>
    <form class="p-form" id="aiSettings" autocomplete="off" novalidate>
      <fieldset class="ai-fields" id="aiSettingsFields">
        <label for="aiConfig" class="p-label">用哪一份配置</label>
        <select id="aiConfig" class="p-select"></select>
        <div class="btns start">
          <select id="aiTemplate" class="p-select" aria-label="新增的模板">
            <option value="deepseek">DeepSeek</option><option value="other">别家兼容服务</option>
            <option value="local">家里电脑上的模型</option><option value="relay">Curio 中转</option>
          </select>
          <button class="btn" id="aiAdd" type="button">新增</button>
          <button class="btn" id="aiCopy" type="button">复制这一份</button>
          <button class="btn" id="aiDelete" type="button">删除这一份</button>
        </div>
        <p class="small muted" id="aiPresetHint"></p>
        <label for="aiName" class="p-label">名字</label>
        <input id="aiName" class="p-input" type="text" maxlength="20">
        <label for="aiUrl" class="p-label">服务地址</label>
        <input id="aiUrl" class="p-input" type="url" autocapitalize="none" spellcheck="false">
        <label for="aiModel" class="p-label">模型名</label>
        <input id="aiModel" class="p-input" type="text" autocapitalize="none" spellcheck="false">
        <label id="aiKeyLabel" for="aiKey" class="p-label">密钥</label>
        <div id="aiMaskedKey" hidden><span id="aiKeySuffix"></span> <button class="btn" id="aiReplace" type="button">更换</button></div>
        <input id="aiKey" class="p-input" type="password" autocomplete="off" autocapitalize="none" spellcheck="false">
        <p class="small p-msg" id="aiKeyNotice" role="status" hidden></p>
        <label for="aiLimit" class="p-label">这台设备每天最多收几次回答（所有配置共用）</label>
        <input id="aiLimit" class="p-input" type="number" inputmode="numeric" min="1" max="200" step="1">
        <p id="aiCount" class="small muted"></p>
        <div class="btns start"><button type="submit" class="btn ink">保存</button><button type="button" class="btn" id="aiTest">连通测试</button></div>
      </fieldset>
    </form>
    <p class="small muted">连通测试会发出真实请求，可能计费。它不计入这台设备的次数，使用中转时会计入中转的次数。</p>
    <p id="aiReadonly" class="muted small" hidden>请在正在用的那个窗口里做</p>
    <p id="aiSettingStatus" role="status"></p>
    <h3>试问台</h3>
    <form class="p-form" id="aiTrial" autocomplete="off" novalidate>
      <fieldset class="ai-fields" id="aiTrialFields">
        <label for="aiStar" class="p-label">选一颗星</label>
        <select id="aiStar" class="p-select"><option value="">不在任何星里</option></select>
        <div id="aiSimulation" hidden>
          <p id="aiExploration"></p>
          <label for="aiProgress" class="p-label">探索进度</label>
          <select id="aiProgress" class="p-select"><option value="unfinished">还没做完</option><option value="done">做完了</option></select>
        </div>
        <label for="aiQuestion" class="p-label">你的问题</label>
        <textarea class="p-input" id="aiQuestion" rows="2"></textarea>
        <div class="btns start"><button id="aiAsk" type="submit" class="btn ink">问</button><button id="aiNew" type="button" class="btn">新的对话</button></div>
      </fieldset>
    </form>
    <p id="aiTrialStatus" role="status"></p>
    <dl id="aiAnswers" aria-live="polite"></dl>
    <details id="aiSent" hidden><summary>看看发出去了什么</summary><p class="small" id="aiSentParts"></p><pre id="aiMessages"></pre></details>
    <p>孩子的问题和这颗星的要点会发给你选的服务，不带名字。</p>
    <p>密钥只存在这台设备上，不进备份。请用一把余额小、可以随时作废的密钥。</p>
    <details><summary>详细说明</summary>
      <p>按这次提问的情况，服务会收到年龄段、这颗星的要点、探索做到哪一步、挑战里答错过的想法、这个问题和最近三轮问答。请提醒孩子别在问题里写名字和学校。</p>
      <p>密钥末 4 位只是在页面上遮住。使用预付账户并关掉自动充值、不开后付费，余额才是最多会花的钱。第一次建议充 50 元。</p>
      <p>连通测试也是真请求。超时的请求可能已经计费。清掉浏览器数据或换一个浏览器，这台设备的次数会重新计算。</p>
      <p>就算在家里电脑上打开 Curio，也要让模型服务允许 Curio 的网址调用。Ollama 可设置 OLLAMA_ORIGINS。在 iPad 上，localhost 指的是 iPad 自己；请让服务监听电脑的局域网地址，在 iPad 上填那个地址。</p>
      <p>浏览器可能会挡住从 https 页面发往局域网 http 地址的请求。电脑 Chrome 142 起可为部分地址授予本地网络权限；iPad 上以连通测试为准。也可用 iPad 信任的 https 证书，主机名要匹配，再允许 Curio 的来源。Curio 中转会把问题发给 DeepSeek。</p>
    </details>`;

  const get = (id) => card.querySelector("#" + id);
  const configSel = get("aiConfig"), nameIn = get("aiName");
  const url = get("aiUrl"), model = get("aiModel"), key = get("aiKey"), limit = get("aiLimit");
  const star = get("aiStar"), progress = get("aiProgress"), question = get("aiQuestion");
  const settingsStatus = get("aiSettingStatus"), trialStatus = get("aiTrialStatus");
  const keyNotice = get("aiKeyNotice");
  const nodes = [...(app.pack?.nodes || [])].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
  for (const node of nodes) star.add(new Option(node.title, node.id));

  function contextFor(node) {
    return buildContext({
      card: node, activities: app.pack?.activities, events: app.log?.events() || [],
      learnerId: app.session?.identity.learner_id, profile: app.profile?.profile,
      nowMs: Date.now(), where: "star",
    });
  }
  function clearPreview() {
    get("aiSent").open = false;
    get("aiSent").hidden = true;
    get("aiSentParts").textContent = "";
    get("aiMessages").textContent = "";
  }
  function clearChat() {
    conversationVersion++;
    history = [];
    question.value = "";
    trialStatus.textContent = "";
    get("aiAnswers").replaceChildren();
    clearPreview();
    get("aiAsk").disabled = true;
  }
  function refresh() {
    const enabled = canWrite();
    // 只读的窗口拿到写入权以后，从存储重新读一遍（只读时改不了东西，不会丢掉什么）。
    if (enabled && lastEnabled === false && !dirty.size && !deleted.size && !dailyDirty) reload();
    lastEnabled = enabled;
    get("aiSettingsFields").disabled = !enabled;
    get("aiTrialFields").disabled = !enabled;
    get("aiAsk").disabled = aiRequestPending || !question.value.trim();
    get("aiTest").disabled = aiRequestPending;
    get("aiCount").textContent = `这台设备今天收到的回答：${readCount(storage, Date.now())} 次`;
    get("aiReadonly").hidden = enabled;
  }
  function reload() {
    savedStore = readStore(storage);
    store = savedStore || defaultStore();
    typing = {}; replacing = {}; originalKey = {};
    drawFields();
  }
  function drawFields() {
    const c = cur();
    configSel.replaceChildren(...store.configs.map((x) => new Option(`${x.name} · ${x.model || "还没填模型"}`, x.id)));
    configSel.value = store.active;
    nameIn.value = c.name;
    url.value = c.base_url;
    model.value = c.model;
    limit.value = store.daily_calls;
    const masked = !!c.key && !typing[c.id] && !replacing[c.id];
    key.hidden = masked;
    key.value = masked || replacing[c.id] ? (replacing[c.id] && c.key !== originalKey[c.id]?.key ? c.key : "") : c.key;
    key.placeholder = replacing[c.id] ? "输入新的密钥；不输入就保留原来的" : "";
    get("aiMaskedKey").hidden = !masked;
    const saved = savedStore && findConfig(savedStore, c.id)?.key === c.key;
    // 太短的密钥或口令，末 4 位就等于全部；这时只写「已保存」（Codex #272 第三轮第 4 条）。
    const tail = c.key.length >= 12 ? `，末 4 位 ${c.key.slice(-4)}` : "";
    get("aiKeySuffix").textContent = masked ? `${saved ? "已保存" : "已填好（还没保存）"}${tail}` : "";
    get("aiKeyLabel").textContent = c.kind === "relay" ? "家庭口令" : "密钥";
    get("aiAdd").disabled = get("aiCopy").disabled = store.configs.length >= MAX_CONFIGS;
    get("aiDelete").disabled = store.configs.length <= 1;
    get("aiPresetHint").textContent = {
      compatible: "服务须支持 OpenAI 兼容的非流式对话接口，并允许网页直接调用。仅支持流式调用的模型用不了。",
      local: "填家里电脑上的模型服务地址和模型名，密钥可以空着。",
      relay: "填中转地址，在末尾加 /v1。请先把 Curio 中转升级到有对话接口的版本。",
    }[c.kind];
  }
  function onDetailsEdit() {
    settingsVersion++;
    settingsStatus.textContent = "";
  }
  function touch(next) { store = next; dirty.add(store.active); onDetailsEdit(); }
  // 一份配置的编辑状态（正在输入、正在更换、更换前的密钥）只属于这一份；删掉、新建时都清掉，
  // 免得新的一份接上旧的一份的密钥（Codex #272 第三轮第 1 条）。
  function forget(id) { delete typing[id]; delete replacing[id]; delete originalKey[id]; }
  function notice(text) { keyNotice.hidden = !text; keyNotice.textContent = text || ""; }

  configSel.onchange = () => {
    commitUrl();
    if (configSel.value === store.active) return;
    clearChat();
    store = setActive(store, configSel.value);
    notice("");
    onDetailsEdit();
    drawFields();
  };
  get("aiAdd").onclick = () => {
    commitUrl();
    const next = addConfig(store, newConfig(store.configs, get("aiTemplate").value));
    if (next === store) return;
    forget(next.active);
    clearChat();
    touch(next);
    notice("");
    drawFields();
    nameIn.focus();
  };
  get("aiCopy").onclick = () => {
    commitUrl();
    const next = copyConfig(store);
    if (next === store) return;
    forget(next.active);
    clearChat();
    touch(next);
    notice("已复制。改个名字和模型名就行，密钥一起带过来了。");
    drawFields();
  };
  get("aiDelete").onclick = () => {
    commitUrl();
    if (store.configs.length <= 1) return;
    clearChat();
    deleted.add(store.active);
    dirty.delete(store.active);
    forget(store.active);
    store = deleteConfig(store);
    onDetailsEdit();
    notice("");
    drawFields();
  };
  nameIn.oninput = () => { touch(renameConfig(store, store.active, nameIn.value)); configSel.replaceChildren(...store.configs.map((x) => new Option(`${x.name} · ${x.model || "还没填模型"}`, x.id))); configSel.value = store.active; };
  // 地址要等输完（离开输入框、按回车，或者点别的按钮）才算数：打到一半时不判断是不是另一家服务，
  // 免得一个字一个字重打同一个地址时被另存出一份（Codex #272 第三轮第 3 条）。
  let urlPending = false;
  url.oninput = () => { urlPending = true; onDetailsEdit(); };
  function commitUrl() {
    if (!urlPending) return;
    urlPending = false;
    if (url.value === cur().base_url) return;
    const r = editConfigAddress(store, store.active, url.value);
    if (r.blocked) {
      url.value = cur().base_url;
      notice(`已经存了 ${MAX_CONFIGS} 份配置。要换成别的服务，先删掉一份，或者新增。`);
      return;
    }
    clearChat();
    if (r.forked) forget(r.store.active);
    touch(r.store);
    if (r.forked) {
      notice(`这是另一家服务的地址，已另存成新的一份「${cur().name}」，原来那一份连同密钥都没动。请给这一份填密钥。`);
      drawFields();
    }
  }
  url.onchange = commitUrl;
  model.oninput = () => { touch(withConfig(store, store.active, { ...current(), model: model.value })); };
  limit.oninput = () => { dailyDirty = true; store = { ...store, daily_calls: limit.valueAsNumber }; onDetailsEdit(); };
  get("aiReplace").onclick = () => {
    commitUrl();
    const c = cur();
    replacing[c.id] = true;
    originalKey[c.id] = { key: c.key, origin: c.key_origin };
    onDetailsEdit();
    drawFields();
    key.focus();
  };
  key.oninput = () => {
    const c = cur();
    if (replacing[c.id]) {
      // 删光了就还用原来那把；输入了才换。
      // 原来那把只在地址来源没变时才能拿回来。
      const orig = originalKey[c.id];
      const back = orig && orig.origin === c.key_origin ? orig.key : "";
      touch(withConfig(store, c.id, editKey(current(), key.value || back)));
      return;
    }
    typing[c.id] = true;
    touch(withConfig(store, c.id, editKey(current(), key.value)));
    if (key.value) notice("");
  };
  get("aiSettings").onsubmit = (e) => {
    e.preventDefault();
    if (!canWrite()) return;
    commitUrl();
    // 以存储里最新的为底：删掉这张卡片删的，盖上这张卡片改过和新增的，其余照旧。
    const fresh = readStore(storage);
    // 存储里还没有的时候，卡片上看到的每一份都要存下来（包括没动过的默认那份）。
    const freshList = fresh ? fresh.configs : store.configs.filter((x) => !deleted.has(x.id));
    const mine = new Map(store.configs.filter((x) => dirty.has(x.id)).map((x) => [x.id, x]));
    const configs = freshList.filter((x) => !deleted.has(x.id)).map((x) => mine.get(x.id) ?? x);
    for (const x of mine.values()) if (!configs.some((y) => y.id === x.id)) configs.push(x);
    if (!configs.some((x) => x.id === store.active)) { const own = findConfig(store); if (own) configs.push(own); }
    const merged = { v: 2, active: store.active, configs,
      daily_calls: dailyDirty || !fresh ? store.daily_calls : fresh.daily_calls };
    const r = saveStore(storage, merged);
    if (!r.ok) { settingsStatus.textContent = r.message; return; }
    savedStore = r.store;
    store = r.store;
    dirty = new Set(); deleted = new Set(); dailyDirty = false;
    typing = {}; replacing = {}; originalKey = {};
    notice("");
    drawFields();
    settingsStatus.textContent = "AI 领航员设置已保存。";
  };
  star.onchange = () => {
    clearChat();
    const exploration = contextFor(nodes.find((n) => n.id === star.value)).context?.exploration;
    get("aiSimulation").hidden = !exploration;
    get("aiExploration").textContent = exploration ? `模拟：动手探索「${exploration.title}」` : "";
    progress.value = "unfinished";
    refresh();
  };
  progress.onchange = () => { clearChat(); refresh(); };
  get("aiNew").onclick = () => { clearChat(); refresh(); question.focus(); };
  question.oninput = () => { get("aiAsk").disabled = aiRequestPending || !question.value.trim(); };

  async function request(test) {
    commitUrl();
    if (aiRequestPending || !canWrite()) return;
    if (!test) clearPreview();
    const flat = current();
    const checked = flat ? prepareSettings(flat) : { ok: false, message: "请先选一份配置。" };
    const status = test ? settingsStatus : trialStatus;
    if (!checked.ok) { status.textContent = checked.message; return; }
    const settings = checked.settings;
    const text = question.value.trim();
    if (!test && !text) return;
    const { age_band, context } = contextFor(test ? null : nodes.find((n) => n.id === star.value));
    if (context?.exploration) {
      context.progress.activity_completed = progress.value === "done";
      if (context.progress.activity_completed) {
        context.progress.completed_stations = Array.from({ length: context.exploration.station_count }, (_, i) => i + 1);
      }
    }
    const version = test ? settingsVersion : conversationVersion;
    aiRequestPending = true;
    refresh();
    status.textContent = test ? "正在测试连接……" : "领航员正在回答……";
    const onMessages = (messages) => {
      if (version !== conversationVersion) return;
      const parts = ["年龄段"];
      if (context) parts.push("这颗星的要点");
      if (context?.progress) parts.push("探索进度");
      if (context?.wrong_guesses.length) parts.push("挑战里的想法");
      parts.push(`${(messages.length - 2) / 2} 轮历史`);
      get("aiSentParts").textContent = "这次带了：" + parts.join("、");
      get("aiMessages").textContent = JSON.stringify(messages, null, 2);
      get("aiSent").hidden = false;
    };
    try {
      const r = test ? await ai.testConnection(settings, { age_band }) :
        await ai.ask("tutor.ask", { question: text, age_band, context, history, settings, onMessages });
      if (version !== (test ? settingsVersion : conversationVersion)) return;
      if (!r.ok) {
        const now = Date.now();
        status.textContent = parentErrorMessage(r, settings, now, readCount(storage, now));
        return;
      }
      if (test) { status.textContent = `通了，用了 ${r.ms} 毫秒，模型 ${settings.model}`; return; }
      history = [...history, { q: text, a: r.answer }].slice(-3);
      const turns = history.flatMap(({ q, a }) => {
        const term = document.createElement("dt"), answer = document.createElement("dd");
        term.textContent = q;
        answer.textContent = a;
        return [term, answer];
      });
      get("aiAnswers").replaceChildren(...turns);
      if (question.value.trim() === text) question.value = "";
      status.textContent = "";
    } finally {
      aiRequestPending = false;
      aiCard?.refresh();
    }
  }
  get("aiTest").onclick = () => request(true);
  get("aiTrial").onsubmit = (e) => { e.preventDefault(); request(false); };
  settingsStatus.textContent = savedStore ? "" : "还没设置 AI 领航员。";
  drawFields();
  lastEnabled = canWrite();
  return { card, refresh, dispose() { clearChat(); onDetailsEdit(); } };
}
/** 只给测试用：不经过整个家长页，直接造出 AI 卡片。 */
export const createAiCardForTest = createAiCard;

/** 「舰长资料」一块。 @param {Env} env @param {boolean} clean */
function profileCardHtml(env, clean) {
  const { app, esc } = env;
  const nowMs = Date.now();
  const prof = app.profile ? app.profile.profile : null;
  const can = canSaveProfile(env);
  const g = pv.pGrade ?? defaultGrade(prof, nowMs);
  const opts = Array.from({ length: 12 }, (_, i) => i + 1).map((n) => `<option value="${n}"${n === g ? " selected" : ""}>这个学年读 ${n} 年级</option>`).join("");
  const book = (k) => Object.entries(BOOKS[k]).map(([code, name]) => `<option value="${code}" selected>${esc(name)}</option>`).join("");
  const action = pv.profileConfirm && can
    ? `<div class="p-confirm" role="alertdialog" aria-labelledby="pcq"><p id="pcq"><b>${PROFILE_TEXT.noRestoreAfter}。</b>还要保存吗？</p>
        <div class="btns start"><button class="btn ink big" type="button" data-p="profileYes">保存</button><button class="btn big" type="button" data-p="profileNo">先不保存</button></div></div>`
    : `<div class="btns start p-row"><button class="btn ink big" type="submit"${can ? "" : " disabled"}>保存</button>${clean ? `<span class="small p-aside">${PROFILE_TEXT.noRestoreAfter}</span>` : ""}</div>`;
  return `<div class="card" id="profileCard"><h2>${PROFILE_TEXT.title}</h2>
    ${clean ? `<p>${PROFILE_TEXT.restoreFirst}</p>` : ""}
    ${prof ? `<p class="p-stat" data-p="profileSentence">${esc(profileSentence(prof, nowMs))}</p><p class="muted small">${esc(savedDateText(prof.occurred_at))}</p>` : ""}
    ${pv.profileMsg ? `<p class="p-msg" role="alert">${esc(pv.profileMsg)}</p>` : ""}
    <form class="p-form" data-p="profileForm" autocomplete="off">
      <p class="p-label" id="pyl">${esc(schoolYearText(nowMs))}</p>
      <select id="pg" name="grade" class="p-select" aria-labelledby="pyl">${opts}</select>
      <label class="p-label" for="pm">数学教材</label>
      <select id="pm" name="math" class="p-select">${book("math")}</select>
      <label class="p-label" for="ps">科学教材</label>
      <select id="ps" name="science" class="p-select">${book("science")}</select>
      ${action}
      ${can ? "" : `<p class="muted small">这个窗口现在只能看，不能保存。</p>`}
    </form></div>`;
}

/** 点保存（干净设备先确认）以后写资料。 @param {Env} env @param {(patch: any) => void} go */
async function doSaveProfile(env, go) {
  const form = /** @type {HTMLFormElement|null} */ (env.main.querySelector('[data-p="profileForm"]'));
  const val = (n) => form ? /** @type {HTMLSelectElement} */ (form.elements.namedItem(n)).value : "";
  const choice = { grade: Number(pv.pGrade ?? val("grade")), textbooks: { math: val("math") || "renjiao", science: val("science") || "jiaoke" } };
  running = true;
  let r;
  try { r = await saveProfile(env, choice); } finally { running = false; }
  if (!r.ok) return go({ profileConfirm: false, profileFocus: true, profileMsg: r.error === "readonly" ? "这个窗口现在只能看，不能保存。" : "没存上，请再试一次" });
  go({ profileConfirm: false, profileMsg: null, pGrade: null, profileFocus: true });
}

/* ============================================================
   动作
   ============================================================ */
/** @param {Env} env */
function bind(env) {
  const { main } = env;
  const go = (patch) => { pv = { ...pv, msg: null, ...patch }; renderParent(env); };
  const on = (name, fn) => main.querySelectorAll(`[data-p="${name}"]`).forEach((el) => el.addEventListener("click", (e) => { if (running && name !== "reloadParent") return; fn(e); }));
  on("tochart", (e) => { e.preventDefault(); if (running) return; location.hash = env.app.home === "metro" ? "#metro" : ""; });
  on("home", () => { freeUrl(); go({ screen: "home", url: null }); });
  on("openRestore", () => go({ screen: "home", restoreOpen: true }));
  on("abandon", () => abandonUnfinished(env, (m) => go({ msg: m })));
  on("backup", () => startBackup(env, go));
  on("showKey", () => {
    if (!env.holdsLock()) return go({ msg: TEXT.askWriter });
    const rk = pv.snap && pv.snap.recoveryKey;
    if (rk) go({ screen: "key", digits: rk.digits, purpose: rk.confirmed_at == null ? "new" : "again" });
  });
  on("print", () => printKey(pv.digits));
  on("copied", () => go({ screen: "confirm" }));
  on("backToKey", () => go({ screen: "key" }));
  on("export", () => doExport(env, go));
  on("download", () => markSaved(env, go, "已经开始下载。看到文件存好了，备份就做完了。"));
  on("share", () => shareFile(env, go));
  on("doRestore", () => doRestore(env, go));
  on("reloadParent", () => env.reload(true));
  on("profileYes", () => doSaveProfile(env, go));
  on("profileNo", () => go({ profileConfirm: false, profileFocus: true }));
  const pf = /** @type {HTMLFormElement|null} */ (main.querySelector('[data-p="profileForm"]'));
  if (pf) {
    const gs = /** @type {HTMLSelectElement} */ (pf.elements.namedItem("grade"));
    gs.addEventListener("change", () => { pv.pGrade = Number(gs.value); });
    pf.addEventListener("submit", (e) => {
      e.preventDefault();
      if (running) return;
      pv.pGrade = Number(gs.value);
      if (pv.snap && isClean(pv.snap)) go({ profileConfirm: true, profileMsg: null });
      else doSaveProfile(env, go);
    });
  }
  const cf = /** @type {HTMLFormElement|null} */ (main.querySelector('[data-p="confirmForm"]'));
  if (cf) cf.addEventListener("submit", (e) => { e.preventDefault(); confirmKey(env, go, /** @type {HTMLInputElement} */ (cf.elements.namedItem("key")).value); });
  const rf = /** @type {HTMLFormElement|null} */ (main.querySelector('[data-p="restoreForm"]'));
  if (rf) rf.addEventListener("submit", (e) => { e.preventDefault(); if (!running) readForRestore(env, go, rf); });
}

/** 第 7 节、2.3：做一份备份。还没有确认过的密钥时，先生成（先存后显示）、再确认。 */
async function startBackup(env, go) {
  const store = env.app.store;
  let snap;
  try { snap = await store.snapshot(); } catch { return go({ msg: TEXT.selfCheck }); }
  if (isClean(snap)) return go({ msg: null }); // 干净的设备不做备份（按钮本来就不出现）
  const rk = snap.recoveryKey;
  if (rk && rk.confirmed_at != null) return makeBackup(env, go, snap, rk.digits);
  if (!env.holdsLock()) return go({ msg: TEXT.askWriter });
  let digits = rk ? rk.digits : null;
  if (!digits) {
    const fresh = generateKey(() => crypto.getRandomValues(new Uint32Array(1))[0]);
    try { await store.createRecoveryKey(fresh); } catch { /* 已经有了（别处刚生成）：下面读出来用那一把 */ }
    try { digits = (await store.snapshot()).recoveryKey?.digits ?? null; } catch { digits = null; }
    if (!digits) return go({ msg: "没做成，请再试一次" });
  }
  go({ screen: "key", digits, purpose: "new" });
}

async function confirmKey(env, go, input) {
  const k = parseKey(input);
  if (!k.ok) return go({ msg: MESSAGES[k.error] });
  if (k.digits !== pv.digits) return go({ msg: TEXT.keyDiffer });
  if (!env.holdsLock()) return go({ msg: TEXT.askWriter });
  try {
    await env.app.store.confirmRecoveryKey(env.now());
    const snap = await env.app.store.snapshot();
    return makeBackup(env, go, snap, k.digits);
  } catch { return go({ msg: "没存上，请再试一次" }); }
}

async function makeBackup(env, go, snap, digits) {
  go({ screen: "working", title: "正在做备份", text: "正在做备份……大约要几秒，别关页面。" });
  const app = env.app;
  const sc = app.pack && app.pack.release && app.pack.release.source_commit;
  const appCommit = typeof sc === "string" && /^[0-9a-f]{7,40}$/.test(sc) ? sc : "0000000";
  let r;
  const events = replayInbox(snap.inbox).events();
  try {
    if (env.holdsLock()) await sweepErased(app.store, events, snap.identity.learner_id);
    r = await buildBackup(snap, {
      digits, now: env.now(), random: (n) => crypto.getRandomValues(new Uint8Array(n)), appCommit,
      compression: typeof CompressionStream === "function" ? "gzip" : "none",
    });
  } catch (e) { console.error(e); r = { ok: false }; }
  if (!r.ok) return go({ screen: "home", msg: TEXT.selfCheck });
  const ids = events.map((e) => e.event_id);
  const blob = new Blob([r.bytes], { type: "application/octet-stream" });
  let canShare = false, file = null;
  try {
    file = new File([r.bytes], r.fileName, { type: "application/octet-stream" });
    canShare = typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
  } catch { canShare = false; }
  go({ screen: "backupDone", fileName: r.fileName, url: URL.createObjectURL(blob), file, canShare, count: ids.length, fp: await fingerprint(ids), saved: null });
}

/** 下载或分享开始以后写 lastBackup（只在写锁窗口里写）。 */
async function markSaved(env, go, text) {
  if (env.holdsLock()) {
    try { await env.app.store.setLastBackup({ at: env.now(), file_name: pv.fileName }); } catch { /* 下次再记 */ }
  }
  // 不重画链接：点下载的那一下要照常进行
  const box = env.main.querySelector(".p-ok") || document.createElement("p");
  box.className = "p-ok"; box.setAttribute("role", "status"); box.textContent = text;
  if (!box.parentNode) env.main.querySelector(".card .small")?.after(box);
  pv.saved = text;
}

async function shareFile(env, go) {
  try {
    await navigator.share({ files: [pv.file], title: pv.fileName });
    await markSaved(env, go, "已经交给「文件」或网盘。看到文件存好了，备份就做完了。");
  } catch (e) {
    if (e && e.name === "AbortError") return; // 家长取消了
    go({ msg: "没能打开分享，请点「下载备份文件」" });
  }
}

async function doExport(env, go) {
  const app = env.app;
  try {
    const snap = await app.store.snapshot();
    if (!snap.identity) return go({ msg: "还没有记录" });
    const r = await buildExport(app.log ? app.log.raw() : [], { exportedAt: env.now(), learnerId: snap.identity.learner_id });
    freeUrl();
    go({ screen: "exportDone", fileName: r.fileName, url: URL.createObjectURL(new Blob([r.bytes], { type: "application/octet-stream" })) });
  } catch (e) { console.error(e); go({ msg: "没导出来，请再试一次" }); }
}

/** 6.3 第 1、2 步：读文件 → snapshot → planRestore → 查空间。出错只改表单下面那一句，选好的文件不丢。 */
async function readForRestore(env, go, form) {
  const say = (t) => { const m = /** @type {HTMLElement} */ (form.querySelector("#rmsg")); m.textContent = t; m.hidden = !t; };
  const btn = /** @type {HTMLButtonElement} */ (form.querySelector("[type=submit]"));
  const input = /** @type {HTMLInputElement} */ (form.elements.namedItem("file"));
  const keyInput = /** @type {HTMLInputElement} */ (form.elements.namedItem("key")).value;
  const f = input.files && input.files[0];
  if (!f) return say("请先选一个备份文件");
  if (!env.holdsLock()) return say(TEXT.askWriter);
  btn.disabled = true;
  btn.textContent = "正在读……";
  say("");
  try {
    let free = null;
    try {
      const est = navigator.storage && typeof navigator.storage.estimate === "function" ? await navigator.storage.estimate() : null;
      if (est && typeof est.quota === "number" && typeof est.usage === "number") free = Math.max(0, est.quota - est.usage);
    } catch { free = null; }
    const bytes = new Uint8Array(await f.arrayBuffer());
    const r = await readBackup(bytes, keyInput, { maxPlain: free == null ? undefined : Math.min(2 ** 30, free) });
    if (!r.ok) return say(MESSAGES[r.error] || MESSAGES.corrupt);
    const digits = /** @type {string} */ (parseKey(keyInput).digits);
    const snap = await env.app.store.snapshot();
    const plan = planRestore(snap, { header: r.header, backup: r.backup }, { batchId: env.newBatchId(), now: env.now(), inputKey: digits });
    if (!plan.ok) {
      if (plan.reason === "text_conflict") return say(TEXT.textConflict);
      return say(plan.reason === "other_learner" ? TEXT.otherLearner : TEXT.otherRestore);
    }
    if (free != null) {
      const enc = new TextEncoder();
      let need = 0;
      for (const it of plan.items) need += enc.encode(it.inbox ?? it.release?.raw ?? JSON.stringify(it.text ?? it.archive)).length;
      if (free < need * 3) return say(TEXT.noSpace);
    }
    go({ screen: "restoreConfirm", plan, header: r.header });
  } catch (e) {
    console.error(e);
    say(MESSAGES.corrupt);
  } finally {
    if (btn.isConnected) { btn.disabled = false; btn.textContent = "读备份"; }
  }
}

/** 6.3 第 3、4 步：家长点「恢复」以后才冻结 committer、开始写；结束后显示结果，再重新加载。 */
async function doRestore(env, go) {
  const app = env.app;
  if (!env.holdsLock()) return go({ msg: TEXT.askWriter });
  running = true;
  if (app.session) app.session.committer.freeze();
  go({ screen: "working", title: "正在恢复", text: "正在恢复……别关页面。" });
  let result;
  try { result = await runRestore(app.store, pv.plan, { lockLost: () => app.lockLost }); }
  catch (e) { console.error(e); result = { ok: false, error: "store_failed", wrote: 0 }; }
  if (result.ok) {
    const r = pv.plan.report;
    if (pv.plan.keyMismatch) safeStorage("local")?.setItem(MISMATCH_FLAG, "1");
    safeStorage("session")?.setItem(RESTORED_NOTE, JSON.stringify(`新的记录 ${r.accepted} 条，重复 ${r.duplicate} 条。`));
  }
  go({ screen: "restoreResult", result });
  if (location.hash !== "#parent") location.hash = "#parent";
}

/**
 * 6.3「不恢复了，就用现在这些」。外壳的横幅也用它。
 * @param {Env} env @param {(m: string) => void} say
 */
export async function abandonUnfinished(env, say) {
  const app = env.app;
  if (running) return;
  if (!env.holdsLock()) { say(TEXT.askWriter); return; }
  try {
    const snap = await app.store.snapshot();
    if (!snap.restoring) { env.reload(true); return; }
    running = true;
    if (app.session) app.session.committer.freeze();
    const r = await abandonRestore(app.store, snap, { now: env.now(), lockLost: () => !env.holdsLock() });
    running = false;
    if (!r.ok) { say("没做成，请刷新页面再试一次"); return; }
    env.reload(true);
  } catch (e) { running = false; console.error(e); say("没做成，请刷新页面再试一次"); }
}

/** 打印：只有密钥、日期和一句说明。 @param {string} digits */
function printKey(digits) {
  const sheet = document.getElementById("printSheet");
  if (!sheet) return;
  const d = new Date();
  sheet.innerHTML = `<h1>Curio 恢复密钥</h1><p class="print-key">${formatKey(digits)}</p><p>${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日</p><p>从备份恢复记录时要输入这 6 个数字。请和备份文件分开放好。</p>`;
  window.print();
}

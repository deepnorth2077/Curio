// 问领航员的界面（docs/specs/questions.md 第 4～7 节，#277）：星球页和动手探索旁边的问答面板、信号站、家长页的问答记录。
// 存取都走 6b-1 的 app/questions.js（先存问题、存成功才问 AI、回答提交前再查一次删除）；这里只管状态和画面。
// 显示用的数据每次都从同一份快照算（readQuestions），不另存缓存。模块顶层不碰 DOM，Node 里也能导入。
import { askQuestion, retryQuestion, readQuestions } from "./questions.js";
import { childErrorMessage } from "./ai-client.js";
import { FrozenError } from "./commit.js";

/** 给孩子看的话。句子短、说具体的事，不出现「学习」二字（AGENTS.md 产品规则）。 */
export const ASK_TEXT = Object.freeze({
  button: "问领航员",
  placeholder: "想问什么？打一句话",
  thinking: "领航员正在想……",
  saveFailed: "没存上，再点一次。",
  answerFailed: "回答没存上。",
  refresh: "记录没存好，请刷新页面。",
  keepHint: "问题先存着，等会儿可以在信号站点「再问一次」。",
  readonly: "请在正在用的那个窗口里问",
  missing: "这段文字不在这台设备上",
  noAnswer: "还没回答",
  retry: "再问一次",
  other: "别的问题",
  empty: "还没有问过问题。在星球笔记里点「问领航员」试试。",
  stationSub: "问过领航员的问题都在这里",
  you: "你问",
  pilot: "领航员",
  // 家长页（ADR-013）
  recordsTitle: "问答记录",
  recordsNote: "删掉的只从这台设备上消失；以前做的备份里还有。",
  recordsEmpty: "舰长还没有问过问题。",
  del: "删除",
  delConfirm: "确定删除",
  cancel: "不删了",
});

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** 「11月29日」：按这台设备的时区。 @param {string|null} at */
export function dayText(at) {
  if (!at) return "";
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 一颗星最近 n 条问答，从旧到新（星球页和活动旁边的面板）。items 是 readQuestions 的结果（已去掉被删的，从新到旧）。 */
export function recentFor(items, nodeId, n = 3) {
  return items.filter((q) => q.node_id === nodeId).slice(0, n).reverse();
}

/**
 * 信号站的分组（规格第 6 节）：按 node_id 分组，组按最近一次提问从新到旧，组内也从新到旧；null 归到「别的问题」。
 * @param {any[]} items readQuestions 的结果
 * @param {(id: string) => string|null} titleOf 发布包里的知识点标题；找不到时用 null
 */
export function stationGroups(items, titleOf) {
  const groups = new Map();
  for (const q of items) {
    const key = q.node_id ?? "";
    if (!groups.has(key)) groups.set(key, { node_id: q.node_id ?? null, title: q.node_id ? (titleOf(q.node_id) || q.node_id) : ASK_TEXT.other, items: [] });
    groups.get(key).items.push(q); // items 已经从新到旧，组的顺序就是第一次见到的顺序
  }
  return [...groups.values()];
}

/** 一条问答的 HTML（信号站、家长页、面板共用）。文字都转义；文字不在这台设备上的写「这段文字不在这台设备上」。 */
export function qaHtml(q, { retry = false, notice = "", del = null, compact = false } = {}) {
  const question = q.question_text ?? null, answer = q.answer ? (q.answer_text ?? null) : null;
  const qLine = question === null ? `<span class="qa-missing">${ASK_TEXT.missing}</span>` : esc(question);
  let aLine;
  if (!q.answer) {
    aLine = `<p class="qa-a none">${ASK_TEXT.noAnswer}</p>` +
      (retry ? `<button type="button" class="btn qa-retry" data-retry="${esc(q.question_id)}">${ASK_TEXT.retry}</button>` : "");
  } else {
    aLine = `<p class="qa-a">${answer === null ? `<span class="qa-missing">${ASK_TEXT.missing}</span>` : esc(answer)}</p>`;
  }
  const meta = [dayText(q.asked_at), q.answer?.model ? `<small class="qa-model">${esc(q.answer.model)}</small>` : ""].filter(Boolean).join(" · ");
  const delBtn = del ? del(q) : "";
  return `<li class="qa${compact ? " compact" : ""}" data-qid="${esc(q.question_id)}">
    <p class="qa-q"><span class="qa-who">${ASK_TEXT.you}</span>${qLine}</p>
    <div class="qa-body">${aLine}</div>
    ${notice ? `<p class="qa-notice" role="status">${esc(notice)}</p>` : ""}
    ${meta || delBtn ? `<p class="qa-meta">${meta}${delBtn}</p>` : ""}
  </li>`;
}

/**
 * 提问的状态机：一次只问一个（规格第 4 节第 3 条），草稿和提示按「位置」记（一颗星的面板、活动旁边、信号站的一条）。
 * 存取全部交给 questions.js；这里只决定显示什么。
 * - 点「问领航员」时草稿就清掉，那一句挪到「正在等」里显示；之后输入框里新打的字不受这一问结束的影响。
 * - 问题没存上：字放回输入框（框里已经有新打的字时不覆盖），提示「没存上，再点一次」。
 * - 问题存上了、回答没存上或问 AI 失败：不让孩子重新提问（会多出一条同样的问题），提示去信号站「再问一次」。
 * - 家长删掉一个问题：forget(question_id) 立刻清掉这一问「正在等」的显示（迟到的回答由提交器丢掉，6b-1）。
 * @param {{
 *   session: () => any,                    拿着写锁的会话；没有时不能问
 *   canAsk: () => boolean,                 现在能不能写（只读窗口、失锁、正在恢复时为 false）
 *   deps: () => {ids: any, now: () => string, getSettings: () => any, ai: any},
 *   contextFor: (nodeId: string|null, where: string) => {age_band: string, context: any},
 *   onChange: () => void,                  状态变了，调用方重画
 *   onSaved?: () => void,                  这一问结束（存下了问题或回答），通知别的窗口重读
 * }} o
 */
export function createAsker(o) {
  let pending = 0;                         // 在等的问题（存或问 AI），大于 0 时各处的提问按钮置灰
  /** @type {Map<string, string>} */ const drafts = new Map();
  /** @type {Map<string, string>} */ const notices = new Map();
  /** @type {Map<string, {text: string, qid: () => string|null}>} */ const waiting = new Map();

  /** 给这一问用的 deps：带上年龄段；记下生成的 question_id（删除时按它清掉「正在等」）。 */
  function depsFor(age_band, onId) {
    const d = o.deps();
    const make = d.ids.question;
    return { ...d, ids: { ...d.ids, question: () => { const id = make(); onId(id); return id; } },
      ai: { ask: (cap, input) => d.ai.ask(cap, { ...input, age_band }) } };
  }
  const saved = (qid) => !!qid && !!o.session()?.log.events().some((e) => e.verb === "question.asked" && e.payload.question_id === qid);
  const frozen = (e) => e instanceof FrozenError || e?.name === "LockLostError";
  const putBack = (key, text) => { if (text && !drafts.get(key)) drafts.set(key, text); };

  async function run(key, text, qidOf, job) {
    pending++;
    waiting.set(key, { text, qid: qidOf });
    notices.delete(key);
    o.onChange();
    let wrote = false;
    try {
      const r = await job();
      wrote = !!r.question_id;
      if (r.ok) notices.delete(key);
      else if (!r.question_id) { putBack(key, text); notices.set(key, childErrorMessage(r)); } // 没存（为空或太长）
      else if (r.error === "erased") notices.delete(key);
      else notices.set(key, `${childErrorMessage(r)}${ASK_TEXT.keepHint}`);
    } catch (e) {
      console.error(e);
      const qid = qidOf();
      if (frozen(e)) { notices.set(key, ASK_TEXT.refresh); if (!saved(qid)) putBack(key, text); }
      else if (saved(qid)) { wrote = true; notices.set(key, `${ASK_TEXT.answerFailed}${ASK_TEXT.keepHint}`); }
      else { putBack(key, text); notices.set(key, ASK_TEXT.saveFailed); }
    } finally {
      pending--;
      waiting.delete(key);
      o.onChange();
      if (wrote) o.onSaved?.();
    }
  }

  return {
    busy: () => pending > 0,
    draft: (key) => drafts.get(key) ?? "",
    setDraft: (key, text) => { if (text) drafts.set(key, text); else drafts.delete(key); },
    notice: (key) => notices.get(key) ?? "",
    waiting: (key) => waiting.get(key)?.text ?? null,
    /** 家长删掉了这个问题：「正在等」的显示和信号站这一条的提示都清掉。 */
    forget(qid) {
      let changed = notices.delete("q:" + qid);
      for (const [key, w] of waiting) if (w.qid() === qid) { waiting.delete(key); changed = true; }
      if (changed) o.onChange();
    },
    /**
     * 提一个新问题。fromModule：动手探索里模块发来的（孩子在模块里已经点了「发送」，按钮不归外壳管），
     * 正在等别的问题时照样先存，问 AI 回 busy，提示「先存着」（规格第 4 节第 3、5 条）。
     */
    async ask(key, { text, content, node_id, where, fromModule = false }) {
      if (!o.canAsk() || !o.session()) { notices.set(key, ASK_TEXT.readonly); o.onChange(); return; }
      if (!fromModule && pending > 0) return;
      const { age_band, context } = o.contextFor(node_id ?? content?.node_id ?? null, where);
      if (drafts.get(key)?.trim() === text.trim()) drafts.delete(key);
      let qid = /** @type {string|null} */ (null);
      const deps = depsFor(age_band, (id) => { qid = id; });
      await run(key, text.trim(), () => qid, () => askQuestion(o.session(), deps, { question: text, content, node_id, context }));
    },
    /** 再问一次：用存着的那条问题（同一个 question_id），不新建（规格第 4 节第 6 条）。 */
    async retry(key, { question_id, node_id, question_text }) {
      if (!o.canAsk() || !o.session()) { notices.set(key, ASK_TEXT.readonly); o.onChange(); return; }
      if (pending > 0) return;
      const { age_band, context } = o.contextFor(node_id ?? null, "star");
      await run(key, question_text ?? "", () => question_id, () => retryQuestion(o.session(), depsFor(age_band, () => {}), { question_id, context }));
    },
  };
}

/**
 * 问答面板（星球页、动手探索旁边）：这颗星最近 3 条，正在等的那一句，提示，输入框。
 * 返回 HTML；绑定交给 bindAskPanel（重画以后草稿和焦点由 asker 记着）。
 */
export function askPanelHtml({ key, title = "", items, asker, enabled, why, input = true }) {
  const wait = asker.waiting(key);
  const notice = asker.notice(key);
  const list = items.map((q) => qaHtml(q, { compact: true })).join("");
  const thinking = wait !== null ? `<li class="qa compact waiting"><p class="qa-q"><span class="qa-who">${ASK_TEXT.you}</span>${esc(wait)}</p><div class="qa-body"><p class="qa-a thinking" role="status">${ASK_TEXT.thinking}</p></div></li>` : "";
  const busy = asker.busy();
  return `<div class="askpanel" data-askkey="${esc(key)}">
    ${title ? `<h2>${esc(title)}</h2>` : ""}
    ${list || thinking ? `<ol class="qa-list">${list}${thinking}</ol>` : ""}
    ${notice ? `<p class="qa-notice" role="status">${esc(notice)}</p>` : ""}
    ${input ? `<form class="askform" data-askform>
      <textarea class="askin" rows="2" maxlength="200" placeholder="${ASK_TEXT.placeholder}" aria-label="${ASK_TEXT.placeholder}"${enabled ? "" : " disabled"}>${esc(asker.draft(key))}</textarea>
      <div class="askrow">${enabled ? "" : `<span class="muted small">${esc(why)}</span>`}<button type="submit" class="btn ink" data-askgo${enabled && !busy && asker.draft(key).trim() ? "" : " disabled"}>${ASK_TEXT.button}</button></div>
    </form>` : ""}
  </div>`;
}

/** 绑定面板的输入框和按钮。onAsk(text) 由调用方决定带不带 content、node_id。 */
export function bindAskPanel(root, { key, asker, enabled, onAsk }) {
  const form = root.querySelector("[data-askform]");
  if (!form) return;
  const ta = /** @type {HTMLTextAreaElement} */ (form.querySelector("textarea"));
  const go = /** @type {HTMLButtonElement} */ (form.querySelector("[data-askgo]"));
  const sync = () => { go.disabled = !enabled || asker.busy() || !ta.value.trim(); };
  ta.addEventListener("input", () => { asker.setDraft(key, ta.value); sync(); });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text || go.disabled) return;
    onAsk(text);
  });
  ta.addEventListener("keydown", (e) => { // 回车提问，Shift+回车换行；输入法正在选字时不算
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
}

/** 信号站的 HTML（规格第 6 节）。 */
export function stationHtml({ items, titleOf, asker }) {
  const groups = stationGroups(items, titleOf);
  const body = groups.length ? groups.map((g) => `<section class="sig-group">
      <h2>${g.node_id ? `<a class="wikilink" href="#chart" data-star="${esc(g.node_id)}">${esc(g.title)}</a>` : esc(g.title)}</h2>
      <ol class="qa-list">${g.items.map((q) => qaHtml(q, { retry: true, notice: asker.notice("q:" + q.question_id) })).join("")}</ol>
    </section>`).join("")
    : `<p class="muted sig-empty">${ASK_TEXT.empty}</p>`;
  return `<section class="signals" aria-labelledby="sigTitle">
    <div class="vhead"><div><h1 id="sigTitle" tabindex="-1">信号站</h1><p class="sub">${ASK_TEXT.stationSub}</p></div></div>
    <div class="sig-body">${body}</div>
  </section>`;
}

/** 家长页「问答记录」（规格第 7 节）：同信号站的列表，每条多一个「删除」；点了先变成「确定删除 / 不删了」。 */
export function recordsHtml({ items, titleOf, confirming, enabled }) {
  const groups = stationGroups(items, titleOf);
  const del = (q) => !enabled ? "" : confirming === q.question_id
    ? ` <span class="qa-del"><button type="button" class="btn danger" data-delyes="${esc(q.question_id)}">${ASK_TEXT.delConfirm}</button><button type="button" class="btn" data-delno>${ASK_TEXT.cancel}</button></span>`
    : ` <button type="button" class="btn qa-delbtn" data-del="${esc(q.question_id)}">${ASK_TEXT.del}</button>`;
  const body = groups.length ? groups.map((g) => `<h3 class="rec-star">${esc(g.title)}</h3><ol class="qa-list">${g.items.map((q) => qaHtml(q, { del })).join("")}</ol>`).join("")
    : `<p class="muted small">${ASK_TEXT.recordsEmpty}</p>`;
  return `<div class="card qa-records" id="qaRecords"><h2>${ASK_TEXT.recordsTitle}</h2><p class="muted small">${ASK_TEXT.recordsNote}</p>${body}</div>`;
}

export { readQuestions };

// 拿到写锁以后的「正在恢复」（竖切片 1 规格 6.3）：读存储 → 没有身份时建身份 → 重放收件表 → 建 committer →
// 给本设备上没结束、也没被判为不一致的尝试各补一条 attempt.abandoned。不碰 DOM，不读发布包。
import { replayInbox } from "../kernel/js/log.js";
import { projectMastery, groupAttempts } from "../kernel/js/mastery.js";
import { createCommitter, sweepErased } from "./commit.js";
import { projectNavigator } from "../kernel/js/navigator.js";

/**
 * @typedef {{learner_id: string, device_id: string}} Identity
 * @typedef {{learner: () => string, device: () => string, event: () => string, attempt?: () => string,
 *            caregiver?: () => string, question?: () => string, text?: () => string}} Ids
 */

/**
 * 本机事件的摄入收据 ingest-receipt/1（事件规格 5.3、schemas/ingest-receipt.schema.json）：source 是 local，不带 batch_id、clock_skew_ms。
 * @param {string} event_id
 * @param {string} recorded_at 写入时的本机 UTC 时间
 */
export const localReceipt = (event_id, recorded_at) => ({ event_id, recorded_at, source: "local" });

/** 外壳已经失去写锁时，传给 openSession 的 ids、now 抛这个错。 */
export class LockLostError extends Error {
  constructor() { super("已经失去写锁"); this.name = "LockLostError"; }
}

/**
 * 给 openSession 的依赖包一层：isLost() 为真以后，生成 ID、取时间一律抛 LockLostError。
 * openSession 每写一条（建身份、补写 abandoned）之前都要先生成 ID、取时间，所以失锁以后它不会再发起任何写入
 * （已经交给存储、正在进行的那一个事务除外）。
 * @param {{ids: Ids, now: () => string}} deps
 * @param {() => boolean} isLost
 * @returns {{ids: Ids, now: () => string, checkWrite: () => void}}
 */
export function guardDeps({ ids, now }, isLost) {
  const checkWrite = () => { if (isLost()) throw new LockLostError(); };
  const g = (fn) => (...a) => { checkWrite(); return fn(...a); };
  /** @type {any} */
  const gi = {};
  for (const [k, fn] of Object.entries(ids)) gi[k] = g(fn);
  return { ids: gi, now: g(now), checkWrite };
}

/**
 * 「组装一次，重试用同一条」的提交来源（slice-1 规格 §184，#278 补）：交给提交器的函数，排到时才拿序号组装。
 * 组装以后记住这条原文，「再试」交同一个函数还是拿到它；只有一种情况重新组装：上一次没存进去（日志里没有这个 event_id），
 * 而它等待重试期间别的事件先存下、序号已经过时。这时用同一个 event_id、新的序号再组装一次，不会产生重复记录；
 * 已经存进去的，照旧交出原来那条，提交器按「重复」处理。
 * @param {(device_seq: number) => string} build 按序号组装原文（event_id 等都在 build 里固定好）
 * @param {string} eventId
 * @param {{events: () => {event_id: string}[]}} log 已接收的日志
 * @returns {((device_seq: number) => string) & {raw: () => string|null}}
 */
export function stableSource(build, eventId, log) {
  let raw = /** @type {string|null} */ (null), seq = /** @type {number|null} */ (null);
  const source = /** @type {any} */ ((device_seq) => {
    if (raw !== null && (device_seq === seq || log.events().some((e) => e.event_id === eventId))) return raw;
    seq = device_seq;
    raw = build(device_seq);
    return raw;
  });
  source.raw = () => raw;
  return source;
}

/**
 * 组装一条本机事件的原始文字。只调用一次 JSON.stringify，重试时用同一条文字。
 * @param {{event_id: string, identity: Identity, device_seq: number, occurred_at: string, actor: {type: string, id: string},
 *          verb: string, attempt_id?: string, content?: object, payload: object}} f
 * @returns {string}
 */
export function assemble(f) {
  return JSON.stringify({
    schema: "event/2",
    event_id: f.event_id,
    learner_id: f.identity.learner_id,
    device_id: f.identity.device_id,
    device_seq: f.device_seq,
    occurred_at: f.occurred_at,
    actor: f.actor,
    verb: f.verb,
    attempt_id: f.attempt_id,
    content: f.content,
    payload: f.payload,
  });
}

/**
 * 组装一条「范围：无」的家长事件（如 profile.set，docs/specs/profile.md 第 1 节）：不带 attempt_id、content，
 * actor 是 {type: "caregiver", id}。和 assemble 一样只调用一次 JSON.stringify。
 * @param {{event_id: string, identity: Identity, device_seq: number, occurred_at: string, caregiver_id: string, verb: string, payload: object}} f
 * @returns {string}
 */
export function assembleCaregiver(f) {
  return JSON.stringify({
    schema: "event/2",
    event_id: f.event_id,
    learner_id: f.identity.learner_id,
    device_id: f.identity.device_id,
    device_seq: f.device_seq,
    occurred_at: f.occurred_at,
    actor: { type: "caregiver", id: f.caregiver_id },
    verb: f.verb,
    payload: f.payload,
  });
}

/**
 * 组装一条「范围：无」的孩子事件（如 navigator.chosen，docs/specs/navigators.md 第 3 节）：不带 attempt_id、content，
 * actor 是 {type: "learner", id: learner_id}（actor.id 必须等于 learner_id）。和 assemble 一样只调用一次 JSON.stringify。
 * @param {{event_id: string, identity: Identity, device_seq: number, occurred_at: string, verb: string, payload: object}} f
 * @returns {string}
 */
export function assembleLearner(f) {
  return JSON.stringify({
    schema: "event/2",
    event_id: f.event_id,
    learner_id: f.identity.learner_id,
    device_id: f.identity.device_id,
    device_seq: f.device_seq,
    occurred_at: f.occurred_at,
    actor: { type: "learner", id: f.identity.learner_id },
    verb: f.verb,
    payload: f.payload,
  });
}

/**
 * 写一条「范围：无」的孩子事件：组装（device_seq 等提交器排到时才取）→ 交给 committer（同一套摄入校验和串行写入）。
 * @param {{identity: Identity, committer: ReturnType<typeof createCommitter>}} s
 * @param {{ids: Ids, now: () => string}} deps
 * @param {{verb: string, payload: object}} what
 * @returns {Promise<{raw: string, result: "accepted"|"duplicate"}>}
 */
export async function submitLearner(s, { ids, now }, { verb, payload }) {
  const event_id = ids.event();
  const occurred_at = now();
  let raw;
  // device_seq 等提交器排到时才取（#277）：等回答的提问可能正排在前面
  const result = await s.committer.submit((device_seq) => {
    raw = assembleLearner({ event_id, identity: s.identity, device_seq, occurred_at, verb, payload });
    return raw;
  }, localReceipt(event_id, now()));
  return { raw, result };
}

/**
 * 写一条 navigator.chosen：rev 取当前生效的 rev 加 1（第一次是 1）。
 * @param {{identity: Identity, committer: ReturnType<typeof createCommitter>, log: {events: () => any[]}}} s
 * @param {{ids: Ids, now: () => string}} deps
 * @param {string} navigator_id
 */
export function submitNavigatorChoice(s, deps, navigator_id) {
  const rev = projectNavigator(s.log.events()).rev + 1;
  return submitLearner(s, deps, { verb: "navigator.chosen", payload: { rev, navigator_id } });
}

/**
 * 这台设备的家长 ID：meta 里有就用它，没有才生成一个存进去（只生成一次）。
 * @param {{getCaregiver: () => Promise<{id: string}|null>, ensureCaregiver: (cg: {id: string}) => Promise<{id: string}>}} store
 * @param {() => string} newId 生成 "cg_<ULID>"
 * @returns {Promise<string>}
 */
export async function caregiverId(store, newId) {
  const cur = await store.getCaregiver();
  if (cur) return cur.id;
  return (await store.ensureCaregiver({ id: newId() })).id;
}

/**
 * 写一条家长事件：取家长 ID → 组装（device_seq 取 committer.nextSeq）→ 交给 committer（同一套摄入校验、写锁里的串行写入、
 * durability: "strict" 的事务）。返回事件原文和 committer 的结果。
 * @param {{store: any, identity: Identity, committer: ReturnType<typeof createCommitter>}} s
 * @param {{ids: Ids, now: () => string}} deps
 * @param {{verb: string, payload: object}} what
 * @returns {Promise<{raw: string, result: "accepted"|"duplicate"|"erased"}>}
 */
export async function submitCaregiver(s, { ids, now }, { verb, payload }) {
  if (!ids.caregiver) throw new Error("没有生成家长 ID 的函数");
  const caregiver_id = await caregiverId(s.store, ids.caregiver);
  const event_id = ids.event();
  const occurred_at = now();
  let raw;
  const result = await s.committer.submit((device_seq) => {
    raw = assembleCaregiver({ event_id, identity: s.identity, device_seq, occurred_at, caregiver_id, verb, payload });
    return raw;
  }, localReceipt(event_id, now()));
  return { raw, result };
}

/**
 * 本设备上没有结束事件、也没被判为不一致的尝试，按第一条事件的 device_seq 排好。
 * @param {any[]} events
 * @param {string} device_id
 * @returns {any[][]} 每次尝试的事件（已按 device_seq 排序）
 */
export function unfinishedAttempts(events, device_id) {
  const bad = new Set(projectMastery(events).conflicts.map((c) => c.attempt_id));
  const out = [];
  for (const [att, evs] of groupAttempts(events)) {
    if (bad.has(att)) continue;
    if (evs[0].device_id !== device_id) continue;
    if (evs.some((e) => e.verb === "attempt.completed" || e.verb === "attempt.abandoned")) continue;
    out.push(evs);
  }
  out.sort((a, b) => a[0].device_seq - b[0].device_seq);
  return out;
}

/**
 * 外壳拿到写锁以后调用。全部补写存好以后才 resolve。
 * @param {import("./commit.js").Store} store
 * @param {{ids: Ids, now: () => string, checkWrite?: () => void}} deps
 * @returns {Promise<{store: any, identity: Identity, log: ReturnType<typeof replayInbox>, committer: ReturnType<typeof createCommitter>, abandoned: string[]}>}
 */
export async function openSession(store, { ids, now, checkWrite = () => {} }) {
  const data = await store.loadAll();
  let identity = data.identity;
  let nextSeq = data.nextSeq;
  if (!identity) {
    identity = { learner_id: ids.learner(), device_id: ids.device() };
    await store.init(identity);
    nextSeq = 1;
  }
  if (typeof nextSeq !== "number") throw new Error("存储里没有下一个序号");
  const log = replayInbox(data.inbox);
  await sweepErased(store, log.events(), identity.learner_id, checkWrite);
  const committer = createCommitter(store, log, { nextSeq });
  /** @type {string[]} */
  const abandoned = [];
  for (const evs of unfinishedAttempts(log.events(), identity.device_id)) {
    const f = evs[0];
    const event_id = ids.event();
    // 补写的事件从这次尝试的事件里复制 learner_id、device_id、attempt_id 和完整的 content（规格 6.3 第 3 步）
    const raw = assemble({
      event_id,
      identity: { learner_id: f.learner_id, device_id: f.device_id },
      device_seq: committer.nextSeq,
      occurred_at: now(),
      actor: { type: "system", id: "sys:shell" },
      verb: "attempt.abandoned",
      attempt_id: f.attempt_id,
      content: f.content,
      payload: { reason: "left" },
    });
    await committer.submit(raw, localReceipt(event_id, now()));
    abandoned.push(event_id);
  }
  return { store, identity, log, committer, abandoned };
}

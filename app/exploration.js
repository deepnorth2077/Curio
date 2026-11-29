// One verified release entry, one opaque iframe, one ordered stream of local writes.
import { groupAttempts, attemptRule } from "../kernel/js/mastery.js";
import { assemble, localReceipt } from "./session.js";
import { validPalette, resolvePalette } from "./theme.js";

export const SUPPORTED_CONTRACTS = Object.freeze(["activity/1.1", "activity/1.2"]);
// Released before station_count was available. Keep old packages and their progress readable.
const legacyStationCounts = new Map([
  ["act.simulation.cell-zoom-01", 4],
  ["act.simulation.chromosome-pack-01", 4],
  ["act.simulation.dna-book-01", 4],
  // 「0 和 1 之间」19 颗（#233）
  ["act.simulation.cross-cut-01", 3],
  ["act.simulation.fair-cut-01", 3],
  ["act.simulation.grow-shrink-01", 3],
  ["act.simulation.hop-line-01", 3],
  ["act.simulation.hundred-grid-01", 3],
  ["act.simulation.match-cuts-01", 3],
  ["act.simulation.measuring-cup-01", 3],
  ["act.simulation.mix-drink-01", 3],
  ["act.simulation.place-slots-01", 3],
  ["act.simulation.pour-cups-01", 3],
  ["act.simulation.ratio-chute-01", 3],
  ["act.simulation.recut-01", 3],
  ["act.simulation.share-table-01", 3],
  ["act.simulation.slide-rule-01", 3],
  ["act.simulation.stretch-bar-01", 3],
  ["act.simulation.stretch-frame-01", 3],
  ["act.simulation.three-rulers-01", 3],
  ["act.simulation.whose-half-01", 3],
  ["act.simulation.zoom-line-01", 3],
  // 「乘法的秘密」掰巧克力（#54）
  ["act.simulation.chocolate-split-01", 3],
]);
export function stationCount(id, manifest) {
  if (manifest && Object.hasOwn(manifest, "station_count")) {
    const count = manifest.station_count;
    if (manifest.id !== id || manifest.contract !== "activity/1.2" || manifest.type !== "simulation" ||
        manifest.pedagogy !== "explain" || !Array.isArray(manifest.emits) || !manifest.emits.includes("observed") ||
        !Number.isSafeInteger(manifest.kit) || manifest.kit < 1 ||
        !Number.isSafeInteger(count) || count < 1 || count > 256) return 0;
    return count;
  }
  return legacyStationCounts.get(id) ?? 0;
}
export const supportedExploration = (id, manifest) => stationCount(id, manifest) > 0;

/** 星球页和 AI 共用同一批已发布、可进入的活动，保留知识点卡上的顺序。 */
export function activityChoices(node, activities) {
  return (node.activities ?? []).map((id) => activities.get(id))
    .filter((a) => a && (a.module || (a.entry.kind === "quiz" && a.def)));
}

export const firstExploration = (choices) => choices.find((activity) => activity.module);

/**
 * 合格尝试里已保存的站包括中途退出前完成的站。通关只认单独的结束事件。
 * 按活动 id 重建，不看 activity_version（docs/specs/navigators.md 第 6 节、slice-5a）：模块改了字节加版本，舰长做过的站照样算；
 * 站号超出当前模块站数的不算。要让旧进度失效的大改，出新的活动 id。
 */
export function explorationProgress(events, learnerId, activityId, manifest) {
  const stations = new Set(), count = stationCount(activityId, manifest);
  for (const attempt of groupAttempts(events).values()) {
    const first = attempt[0];
    const content = first.content;
    if (first.learner_id !== learnerId || content?.activity_id !== activityId ||
        content.activity_kind !== "simulation" || attemptRule(attempt)) continue;
    if (attempt[attempt.length - 1].verb === "attempt.completed") {
      // 较早的记录只有整次完成。各站当时必须依次走完，重进时应能任选一站。
      return { doneStations: Array.from({ length: count }, (_, i) => i + 1), activityCompleted: true };
    }
    for (const e of attempt) {
      const value = e.payload.value;
      if (e.verb === "sim.observed" && e.payload.observable === "station.completed" &&
          Number.isInteger(value) && value >= 1 && value <= count) stations.add(value);
    }
  }
  return { doneStations: [...stations].sort((a,b) => a-b), activityCompleted: false };
}

const policy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data:", "base-uri 'none'", "form-action 'none'", "connect-src 'none'",
].join("; ");

function isolatedDocument(html) {
  if (typeof html !== "string" || !/^<!doctype html>/i.test(html)) throw new Error("活动入口格式有误");
  // srcdoc inherits its parent's base URL. Put restrictions before any source markup.
  return html.replace(/^<!doctype html>/i, (doctype) =>
    doctype + '<meta http-equiv="Content-Security-Policy" content="' + policy + '">');
}

function record(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function exact(value, keys) {
  return record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function stationNumber(n, count) {
  return Number.isInteger(n) && n >= 1 && n <= count;
}

const FACES = ["curious", "waiting", "surprised", "clap", "think", "wrong"];
/** init.navigator：{id, faces: {六张脸: 字符串}}，少一张或多一样都不发（模块照旧用自带的脸）。 */
export function navigatorPayload(n) {
  if (!record(n) || typeof n.id !== "string" || !exact(n.faces, FACES) ||
      !FACES.every((k) => typeof n.faces[k] === "string" && n.faces[k])) return null;
  return { id: n.id, faces: Object.fromEntries(FACES.map((k) => [k, n.faces[k]])) };
}

/** Mount only after the release loader verifies the manifest and HTML bytes. */
export function mountExploration({
  container, manifest, html, session, ids, now, content, mode = "first",
  doneStations = [], activityCompleted = false, onStatus = () => {}, navigator = null,
  scheme = "light", palette = null, muted = false, onQuestion = null,
}) {
  const contract = manifest.contract;
  const count = stationCount(manifest.id, manifest);
  if (!count || !SUPPORTED_CONTRACTS.includes(contract) ||
      manifest.type !== "simulation" || manifest.id !== content.activity_id ||
      manifest.version !== content.activity_version || content.activity_kind !== "simulation" ||
      !Array.isArray(manifest.targets) || !manifest.targets.includes(content.node_id) || !Array.isArray(manifest.emits) ||
      !manifest.emits.includes("observed")) throw new Error("活动清单和入口不符");
  // 选好的领航员（docs/specs/navigators.md 第 6 节）：外壳核对过哈希、按白名单查过、去掉了最外层 <svg>。形状不对就不发
  const pilot = navigatorPayload(navigator);
  // 提问只接 1.2 模块（questions.md 第 5 节）：外壳给了接收的地方才告诉模块能问
  const questions = contract === "activity/1.2" && typeof onQuestion === "function";
  const srcdoc = isolatedDocument(html);
  const doc = container.ownerDocument;
  let curScheme = scheme === "dark" ? "dark" : "light";
  let curMuted = !!muted;
  let curPalette = null;
  if (contract === "activity/1.2") {
    const candidate = palette !== null ? palette : resolvePalette(curScheme, doc);
    if (!validPalette(candidate)) throw new Error("活动配色表不合法");
    curPalette = { ...candidate };
  }
  const win = doc.defaultView;
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = manifest.title;
  frame.srcdoc = srcdoc;
  frame.inert = true;
  frame.style.visibility = "hidden";

  const previous = [...new Set(doneStations.filter((n) => stationNumber(n, count)))].sort((a,b) => a-b);
  const stations = new Set(previous);
  const attempt = activityCompleted ? null : ids.attempt();
  let phase = "loading", ready = false, loaded = false, accepting = true;
  let started = false, ended = false, aborted = false, startedAt, failure;
  let queue = Promise.resolve();
  let timer, animation, pendingHeight;

  // The event ID is assigned at the front of this queue; device_seq when the committer reaches it,
  // so a question saved from the side panel in between cannot take the same number (#277).
  async function write(verb, payload) {
    const event_id = ids.event(), occurred_at = now(), identity = session.identity;
    const source = (device_seq) => assemble({
      event_id, occurred_at, device_seq, identity,
      actor: { type: "learner", id: identity.learner_id }, verb, attempt_id: attempt, content, payload,
    });
    try {
      await session.committer.submit(source, localReceipt(event_id, now()));
    } catch (error) {
      // Do not let another activity claim a sequence after an uncertain transaction.
      session.committer.freeze();
      throw error;
    }
  }
  function detach() {
    accepting = false;
    win.clearTimeout(timer);
    if (animation !== undefined) win.cancelAnimationFrame(animation);
    win.removeEventListener("message", receive);
    frame.removeEventListener("load", load);
    frame.remove();
  }
  function enqueue(job) {
    queue = queue.then(() => { if (!aborted) return job(); }).catch((error) => {
      // The storage transaction may already have committed. Recovery replays the journal.
      if (aborted) return; // lock-loss teardown has already replaced this screen
      failure = error instanceof Error ? error : new Error("探索中断了");
      aborted = true;
      detach();
      onStatus("failed");
    });
    return queue;
  }
  function stop(status, reason) {
    if (!accepting) return queue;
    detach();
    // A pending start or checkpoint was accepted before leaving. Drain it first.
    return enqueue(async () => {
      if (started && !ended) {
        await write("attempt.abandoned", { reason });
        ended = true;
      }
      if (!aborted && status) onStatus(status);
    });
  }
  function activate() {
    if (!loaded || !ready || phase !== "loading") return;
    phase = "starting";
    win.clearTimeout(timer);
    enqueue(async () => {
      if (attempt) {
        startedAt = Date.now();
        await write("attempt.started", { mode });
        started = true;
      }
      if (!accepting) return;
      phase = "active";
      frame.contentWindow.postMessage({
        contract, type: "init", payload: {
          age_band: manifest.age_band, lang: "zh-CN", phase: "observe",
          completed_stations: previous, activity_completed: activityCompleted, question_available: questions,
          ...(pilot ? { navigator: pilot } : {}),
          ...(contract === "activity/1.2" ? { scheme: curScheme, palette: { ...curPalette }, muted: curMuted } : {}),
        },
      }, "*"); // sandboxed srcdoc has an opaque origin.
      frame.inert = false;
      frame.style.visibility = "";
      if (pendingHeight !== undefined) resize(pendingHeight);
      onStatus("active");
    });
  }
  function sendPreference(type, payload) {
    // 初始化前的切换由 init 发送。初始化后，无论站点是否正在存盘，沙箱都可接收偏好。
    if (accepting && phase !== "loading" && phase !== "starting") {
      frame.contentWindow.postMessage({ contract, type, payload }, "*");
    }
  }
  function load() {
    if (loaded) { stop("navigation", "error"); return; }
    loaded = true;
    activate();
  }
  function resize(height) {
    if (!Number.isFinite(height) || height <= 0) return;
    pendingHeight = Math.min(2400, Math.max(240, Math.ceil(height)));
    if ((phase !== "active" && phase !== "completed") || animation !== undefined) return;
    animation = win.requestAnimationFrame(() => {
      animation = undefined;
      if (accepting) frame.style.height = pendingHeight + "px";
    });
  }
  function receive(event) {
    if (!accepting || event.source !== frame.contentWindow || event.origin !== "null" || event.ports?.length) return;
    const m = event.data;
    if (!exact(m, ["contract", "type", "payload"]) || m.contract !== contract) return;
    const p = m.payload;
    if (m.type === "ready" && phase === "loading" && exact(p, [])) {
      ready = true;
      activate();
      return;
    }
    if (m.type === "resize" && exact(p, ["h"])) { resize(p.h); return; }
    // 孩子的提问交给外壳（questions.md 第 4、5 节）：领过星卡的重玩也能问，所以不看 attempt
    if (m.type === "note_question" && questions && exact(p, ["text"]) && typeof p.text === "string" &&
        (phase === "active" || phase === "completed")) { onQuestion(p.text); return; }
    // No handler for state, transient lesson observations, private text, AI, or grading.
    if (phase !== "active" || !attempt) return;
    if (m.type === "event" && exact(p, ["verb", "result"]) && p.verb === "observed" && manifest.emits.includes(p.verb)) {
      const result = p.result;
      if (!exact(result, ["station", "item"]) || result.item !== "station-complete" ||
          !stationNumber(result.station, count) || stations.has(result.station)) return;
      for (let n = 1; n < result.station; n++) if (!stations.has(n)) return;
      const value = result.station;
      stations.add(value);
      enqueue(() => write("sim.observed", { observable: "station.completed", value }));
    } else if (m.type === "complete" && exact(p, []) && stations.size === count) {
      phase = "finishing"; // Reserve the terminal event synchronously, including against a simultaneous leave.
      const duration_ms = Math.max(0, Date.now() - startedAt);
      enqueue(async () => {
        await write("attempt.completed", { duration_ms });
        ended = true;
        phase = "completed";
        if (accepting) {
          if (pendingHeight !== undefined) resize(pendingHeight);
          onStatus("completed");
        }
      });
    }
  }

  win.addEventListener("message", receive);
  frame.addEventListener("load", load);
  timer = win.setTimeout(() => stop("timeout", "timeout"), 3000);
  onStatus("loading");
  container.append(frame);
  return {
    async leave() {
      await stop(null, "left");
      if (failure) throw failure;
    },
    // On loss of writer ownership, queued and future writes must stop immediately.
    destroy() { aborted = true; detach(); },
    setTheme({ scheme: nextScheme, palette: nextPalette } = {}) {
      if (contract !== "activity/1.2") return;
      const scheme = nextScheme === "dark" ? "dark" : "light";
      const candidate = nextPalette ?? resolvePalette(scheme, doc);
      if (!validPalette(candidate)) throw new Error("活动配色表不合法");
      curScheme = scheme;
      curPalette = { ...candidate };
      sendPreference("theme", { scheme: curScheme, palette: { ...curPalette } });
    },
    setMuted(nextMuted) {
      if (contract !== "activity/1.2") return;
      curMuted = !!nextMuted;
      sendPreference("mute", { muted: curMuted });
    },
  };
}

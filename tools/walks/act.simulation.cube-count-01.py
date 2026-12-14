# Curio · 帮小算数方块走查。用法：python tools/walks/act.simulation.cube-count-01.py <index.html> <截图目录> [--only tablet|phone|desk]
# 只凭 prompts/act.simulation.cube-count-01.md（v3）第 0.2、4、5、8、9 节写成，期望值不得为了让模块通过而改。
# 三种屏幕都走「路线一」（乙式：先墙再层再片，猜 A，先搭 B，32 切 2×16 再切 4×4）；平板再走「路线二」（甲式：先层，猜 C，先搭 C，32 切 4×8）。
# 没有第 9 节写定的接缝时，用的是这份走查提议的接缝（见文末 SEAMS 注释），和实现者对齐后再动。
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import walklib  # noqa: E402

WalkError = walklib.WalkError

# ---------------------------------------------------------------------------
# 提议的接缝（设计说明第 9 节没写，走查按这些写；实现者没有就报告，不要让走查去迁就）
# SEAMS
#  S1  [data-knife="layer|wall|slice"]  第 1 站三把刀的刀柄（圆钮 + 触区那一个元素）；[data-knife="card"] 第 3 站的小刀刀柄
#  S2  #stage [data-preview-line]       按住刀柄时方块垛上的浅虚线，每道一个元素（切墙的刀应为 3 道）
#  S3  [data-bill="A|B|C"]              第 2 站货单（小圆钮那一个元素）；DOM 顺序 = 摆放顺序，第一个是最前面那张
#  S4  #stage [data-part="warehouse|machine|built"]  仓库那垛、搭积木机、机器搭出来的那垛（提问前不存在）
#  S5  #stage [data-card="<id>"] + data-value="<数>"  第 3 站数字卡，只给场上活着的卡，盖了勾的小卡片不带
#  S6  [data-kfocus="true"]             键盘光标正停在哪个刀/货单/数字卡上（元素同时带上面的 data-knife/data-bill/data-card）
#  S7  #ghost                           虚影手（第二级提示），出现时可见
#  S8  星卡 [data-cell="1|2|3"]：第 1 格里 [data-cut="layer|wall|slice"] 按切的先后；第 2 格里 [data-stack="A|B|C"] 按画的先后；
#      第 3 格里 [data-step="25×32"] 一张小卡一个（文字或属性值都行，因数顺序不限）
#  S9  #notebook 本身可点（窄屏展开），.nb-row 的数据属性见第 0.2 节
# 另：#cue 沿用骨架的提醒环；小计数的字是「已数 N 块」，小字是「我才数到 N 块」，货签和小牌的字出现在页面文字里。
# ---------------------------------------------------------------------------

LOG_JS = """(() => {
  const L = window.__log = {say: [], face: []};
  const snap = () => {
    const s = document.getElementById('say');
    if (s) { const t = s.innerText.replace(/\\s+/g, ''); if (t && L.say[L.say.length - 1] !== t) L.say.push(t); }
    const r = document.getElementById('robot');
    const f = r ? r.getAttribute('data-face') : null;
    if (f && L.face[L.face.length - 1] !== f) L.face.push(f);
  };
  setInterval(snap, 30);
  new MutationObserver(snap).observe(document.documentElement, {subtree: true, childList: true, attributes: true, characterData: true});
  snap();
})()"""

TEXT_JS = "(() => { const t = [document.body.innerText]; document.querySelectorAll('svg text').forEach(e => t.push(e.textContent)); return t.join(' '); })()"
ROWS_JS = """[...document.querySelectorAll('#notebook .nb-row')].map(r => ({
  f: (r.getAttribute('data-formula') || '').replace(/\\s+/g, '').replace(/，/g, ','),
  t: r.getAttribute('data-total'), r: r.getAttribute('data-robot'), m: r.getAttribute('data-match')}))"""
CARDS_JS = "[...document.querySelectorAll('#stage [data-card]')].map(c => Number(c.getAttribute('data-value')))"
STAR_JS = """(() => {
  const q = s => [...document.querySelectorAll(s)];
  const cell3 = document.querySelector('[data-cell="3"]');
  const cr = cell3 ? cell3.getBoundingClientRect() : null;
  const steps = q('[data-cell="3"] [data-step]');
  return {
    cells: q('[data-cell]').length,
    cuts: q('[data-cell="1"] [data-cut]').map(e => e.getAttribute('data-cut')),
    stacks: q('[data-cell="2"] [data-stack]').map(e => e.getAttribute('data-stack')),
    steps: steps.map(e => (e.getAttribute('data-step') || e.textContent).replace(/\\s+/g, '')),
    tops: steps.map(e => Math.round(e.getBoundingClientRect().top / 20)),
    inside: cr ? steps.every(e => { const r = e.getBoundingClientRect(); return r.left >= cr.left - 1 && r.right <= cr.right + 1; }) : false,
  };
})()"""

CUT_BTNS = ["30+2", "4×8", "2×16", "4×4", "2×8"]
DIRS = {"layer": (1, 0), "wall": (0, 1), "slice": (0, 1)}


def nospace(s):
    return re.sub(r"\s+", "", s or "")


def factors(step):
    return sorted(step.replace("=", "×").split("×"))


def play(w):
    name, rm, touch, page = w.name, w.rm, w.touch, w.page
    ev, check, shot = w.ev, w.check, w.shot
    sent, readout, said, grips, cue = w.sent, w.readout, w.said, w.grips, w.cue
    phone, tablet, desk = name == "phone", name == "tablet", name == "desk"
    ref = {}   # 星卡签名等跨路线的东西

    # ------------------------------------------------------------------ 小工具
    def until(fn, ms=4000, every=100, what="条件"):
        """有上限的等待（不是按键循环）：条件成立返回真值，超时返回 False，由调用的 check 报错。"""
        w.step(f"等待{what}")
        t = 0
        while True:
            v = fn()
            if v:
                return v
            if t >= ms:
                return False
            w.wait(every)
            t += every

    def text():
        return nospace(ev(TEXT_JS))

    def txt(i):
        js = "(()=>{const e=document.getElementById(%s);return e?(e.innerText!==undefined?e.innerText:e.textContent):null})()" % json.dumps(i)
        return nospace(ev(js) or "").replace("?", "？")

    def belly():
        return txt("robot-screen")

    def face():
        return ev("(()=>{const r=document.getElementById('robot');return r?r.getAttribute('data-face'):null})()")

    def rows():
        return ev(ROWS_JS)

    def cards():
        return ev(CARDS_JS)

    def count(sel):
        return ev("document.querySelectorAll(%s).length" % json.dumps(sel))

    def counter():
        m = re.search(r"已数(\d+)块", text())
        return int(m.group(1)) if m else None

    def mark():
        L = ev("window.__log")
        return (len(L["say"]), len(L["face"]))

    def heard(m, line, ms=3000):
        t = nospace(line)
        return until(lambda: any(t in s for s in ev("window.__log")["say"][m[0]:]) or t in nospace(said()), ms, 80, f"领航员说「{line}」")

    def not_heard(m, line):
        t = nospace(line)
        return not (any(t in s for s in ev("window.__log")["say"][m[0]:]) or t in nospace(said()))

    def saw_face(m, f, ms=3000):
        return until(lambda: f in ev("window.__log")["face"][m[1]:] or face() == f, ms, 60, f"小算表情 {f}")

    def rect(sel, i=0):
        js = ("(()=>{const e=document.querySelectorAll(%s)[%d];if(!e)return null;e.scrollIntoView({block:'nearest'});"
              "const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()") % (json.dumps(sel), i)
        r = ev(js)
        if r is None:
            raise WalkError(f"卡在这一步：找不到 {sel}（第 {i} 个）。{w.last}")
        return r

    def ctr(sel, i=0):
        x, y, bw, bh = rect(sel, i)
        return x + bw / 2, y + bh / 2

    def bx(label, wait=430, ms=2500):
        """和 w.btn 一样等 0.43 秒再点 #actions 里的按钮，但整串文字要对上（忽略空白），免得「一样多」点到「不一样多」。"""
        w.step(f"点「{label}」")
        w.wait(wait)
        pat = re.compile(r"^\s*" + r"\s*".join(re.escape(c) for c in nospace(label)) + r"\s*$")
        try:
            w.doc.locator("#actions button").filter(has_text=pat).first.click(timeout=ms)
        except Exception:
            raise WalkError(f"卡在这一步：点「{label}」。找不到这个按钮，现在的按钮：{w.buttons()}") from None
        w.wait(150)

    def wait_btn(label, ms=8000):
        t = nospace(label)
        if not until(lambda: t in w.buttons(), ms, 150, f"按钮「{label}」"):
            raise WalkError(f"卡在这一步：等「{label}」出现。现在的按钮：{w.buttons()}")

    def drag(p0, p1, label, mid=None, steps=12):
        pts = [(p0[0] + (p1[0] - p0[0]) * i / steps, p0[1] + (p1[1] - p0[1]) * i / steps) for i in range(steps + 1)]
        if touch:   # 平板和手机都用真实触摸事件（教训 25）
            w.touch_drag(pts, before_release=mid, no_scroll=f"拖{label}时页面不滚")
        else:
            w.mouse_drag(pts, before_release=mid)

    def click(x, y):
        page.mouse.click(x, y)
        w.wait(160)

    def stage_focus():
        page.locator("#stage").focus()

    def kfocus():
        return ev("(()=>{const e=document.querySelector('#stage [data-kfocus=\"true\"]');"
                  "return e?(e.getAttribute('data-knife')||e.getAttribute('data-bill')||e.getAttribute('data-card')):null})()")

    def key_select(sel, attr, val, label):
        """键盘移到某个元素：按 DOM 顺序数出差几格，按那么多次方向键（不是按到某个值为止），再核对光标真的在那里。"""
        order = ev("[...document.querySelectorAll(%s)].map(e=>e.getAttribute(%s))" % (json.dumps(sel), json.dumps(attr)))
        stage_focus()
        cur = ev("(()=>{const e=document.querySelector('#stage [data-kfocus=\"true\"]');const a=[...document.querySelectorAll(%s)];return e?a.indexOf(e):-1})()" % json.dumps(sel))
        tgt = order.index(str(val))
        if cur < 0:
            cur = 0
        for _ in range(abs(tgt - cur)):
            page.keyboard.press("ArrowRight" if tgt > cur else "ArrowLeft")
            w.wait(60)
        w.wait(100)
        got = ev("(()=>{const e=document.querySelector('#stage [data-kfocus=\"true\"]');return e?e.getAttribute(%s):null})()" % json.dumps(attr))
        check(f"键盘 ← → 把光标移到{label}", got == str(val), got)
        return got == str(val)

    def no_overflow(tag):
        check(f"{tag}：页面没有横向溢出", ev("document.documentElement.scrollWidth <= innerWidth"), ev("document.documentElement.scrollWidth"))

    def events():
        return [(m["payload"]["verb"], m["payload"]["result"]) for m in sent("event")]

    def last_state():
        s = sent("state")
        return s[-1]["payload"] if s else None

    # ------------------------------------------------------------------ 开场
    w.open()
    ev(LOG_JS)
    first = ev("window.__sent[0].type")
    check("ready 先于别的消息", first == "ready", first)
    shot("0-intro")
    check("开场：#actions 里只有「帮帮小算」", w.buttons() == ["帮帮小算"], w.buttons())
    check("开场：没有刀", count("[data-knife]") == 0, count("[data-knife]"))
    check("开场：实验本是空的", len(rows()) == 0, len(rows()))
    check("开场：小算在等着（data-face=wait）", face() == "wait", face())
    check("开场：小算肚子是「？块」", "？块" in belly(), belly())
    c1 = counter()
    w.wait(1400)
    c2 = counter()
    check("开场：小计数每秒加 1", c1 is not None and c2 is not None and 1 <= c2 - c1 <= 2, [c1, c2])
    check("开场：货单 7×25×4 在画面上", "7×25×4" in text(), None)
    board = txt("board")
    check("开场：「小算会算」牌上有三对好朋友", all(s in board for s in ("2×5=10", "4×25=100", "125×8=1000")), board)
    check("开场：领航员两句", heard((0, 0), "小算只会牌子上这几样。") and heard((0, 0), "它一块块数，要数到天黑。"), said())
    check("开场：没有「乘法结合律」", "乘法结合律" not in text(), None)
    no_overflow("开场")

    def run(R):
        T = R["tag"]
        P1 = T in ("1", "3")   # 这台屏幕上走的第一趟（平板先走乙，手机、电脑走路线一）；只查一次的断言和截图挂在它上面
        # ============================================================== 第 1 站
        m_s1 = mark()
        ev0 = len(events())   # 从头玩以后，前一趟的事件不算进这一趟
        until(lambda: "帮帮小算" in w.buttons() or "结果会变" in w.buttons(), 6000, 150, "开场或第 1 站提问")
        if "帮帮小算" in w.buttons():
            bx("帮帮小算")
        wait_btn(R["g1"][0])
        labels = w.buttons()
        check("第 1 站：三个选项按顺序", labels[:3] == ["结果会变", "一样多", "不能换，只能从左往右"], labels)
        check("第 1 站提问：没有刀、没有圆钮", count("[data-knife]") == 0 and grips() == 0, [count("[data-knife]"), grips()])
        check("第 1 站提问：领航员问先算 25×4 呢", heard(m_s1, "小算想先算7×25。先算25×4呢？"), said())
        check("第 1 站提问：实验本是空的", len(rows()) == 0, len(rows()))
        if P1:
            shot("1a-ask")
        w.guess(R["g1"][0])
        check(f"猜「{R['g1'][0]}」后领航员用反馈句", heard(m_s1, R["g1"][1]), said())
        pred = [e for e in events()[ev0:] if e[0] == "predicted"]
        check("第 1 站猜完：这一趟 predicted 只有 1 条，station=1，选择、对错、误区和路线一致",
              len(pred) == 1 and (pred[0][1].get("station"), pred[0][1].get("choice"), pred[0][1].get("correct"), pred[0][1].get("misconception")) == (1,) + R["p1"], pred)
        # ---- 三把刀
        got = until(lambda: count("[data-knife]") >= 3, 5000, 100, "三把刀出现")
        kinds = ev("[...document.querySelectorAll('[data-knife]')].map(e=>e.getAttribute('data-knife'))")
        check("第 1 站动手：三把刀 layer / wall / slice 都在", bool(got) and sorted(kinds) == ["layer", "slice", "wall"], kinds)
        w.wait(300)
        shot(f"1b-act-first-r{T}", first=P1)
        check("第 1 站第一屏：三个圆钮", grips() == 3, grips())
        check("第 1 站第一屏：实验本空，小算还在数", len(rows()) == 0 and "？块" in belly(), [len(rows()), belly()])
        if phone:
            sizes = [rect(f'[data-knife="{k}"]')[2:] for k in ("layer", "wall", "slice")]
            check("手机：每把刀柄触区至少 48 px", all(min(s) >= 47.5 for s in sizes), sizes)
        no_overflow("第 1 站")
        pos = {k: ctr(f'[data-knife="{k}"]') for k in ("layer", "wall", "slice")}
        # 设计说明第 5 节：切墙的刀和切片的刀至少隔一个圆钮直径（中心距 ≥ 圆钮直径，直径从页面上量）
        dia = ev("Math.max(...[...document.querySelectorAll('#dyn .gfill')].map(c=>c.getBoundingClientRect().width))")
        dws = ((pos["wall"][0] - pos["slice"][0]) ** 2 + (pos["wall"][1] - pos["slice"][1]) ** 2) ** .5
        check("切墙的刀和切片的刀隔开至少一个圆钮直径", dws >= dia, [round(dws, 1), round(dia, 1)])

        # ---- 按住切墙的刀柄不动：预览虚线（只在路线一的第一次试）
        if P1:
            seen = []
            x, y = pos["wall"]

            def hold_look():
                seen.append(count("#stage [data-preview-line]"))
                shot("1c-preview-wall")
            if touch:
                w.touch_drag([(x, y), (x, y + 2)], before_release=hold_look, no_scroll="按住刀柄看预览时页面不滚")
            else:
                w.mouse_drag([(x, y), (x, y + 2)], down_wait=250, before_release=hold_look)
            w.wait(700)
            check("按住切墙的刀柄：方块垛正面出现 3 道竖的虚线", seen == [3], seen)
            check("松手没过一半：没切，实验本还是空的，虚线收起", len(rows()) == 0 and count("#stage [data-preview-line]") == 0, [len(rows()), count("#stage [data-preview-line]")])

        # ---- 切三刀
        def do_cut(kind, shotname=None):
            mm = mark()
            layer_done = any(r["r"] == "ok" for r in rows())
            earlier = len(rows())
            c_before = counter()
            k0 = ctr(f'[data-knife="{kind}"]')
            sw, sh, iw, ih = ev("(()=>{const r=document.getElementById('stage').getBoundingClientRect();return [r.width,r.height,innerWidth,innerHeight]})()")
            dx, dy = DIRS[kind]
            end = (min(k0[0] + dx * sw * 0.9, iw - 4) if dx else k0[0], min(k0[1] + dy * sh * 0.9, ih - 4) if dy else k0[1])
            if desk and P1 and kind == "wall":
                # 键盘切一刀：← → 选刀，回车切
                key_select("[data-knife]:not([data-knife=\"card\"])", "data-knife", "wall", "切成墙的刀")
                page.keyboard.press("Enter")
            else:
                drag(k0, end, f"{kind} 的刀")
            ok = until(lambda: len(rows()) == earlier + 1, 5000, 100, f"{kind} 那一行写进实验本")
            check(f"切{kind}：实验本多一行", bool(ok), len(rows()))
            w.wait(1300)
            rs = rows()
            r = rs[-1]
            if shotname:
                shot(shotname)
            if kind == "wall" and P1 and R["cuts"][-1] != "wall":
                k1 = ctr(f'[data-knife="{kind}"]')   # 第三刀切完这一站就做完了，刀从 DOM 移除，所以只在这里取
                check("切完刀回到起点（才能再切一次）", abs(k1[0] - k0[0]) < 8 and abs(k1[1] - k0[1]) < 8, [k0, k1])
            check(f"切{kind}：state 记下 last", (last_state() or {}).get("station") == 1 and (last_state() or {}).get("last") == kind, last_state())
            if kind == "layer":
                check("切层：这一行是 4×25=100,100×7=700", r["f"] == "4×25=100,100×7=700", r["f"])
                check("切层：data-total=700、小算笑（ok）", r["t"] == "700" and r["r"] == "ok", r)
                check("切层：小算笑过", bool(saw_face(mm, "ok")), None)
                check("切层：肚子是 700 块", "700" in belly(), belly())
                check("切层：先前的墙、片那几行总数一起翻成 700，冒烟的表情留着",
                      all(x["t"] == "700" for x in rs) and all(x["r"] == "smoke" for x in rs[:-1]), rs)
                if earlier:
                    check("切层：先切了别的，领航员说「同一垛方块，一块没多没少。」", heard(mm, "同一垛方块，一块没多没少。"), said())
                else:
                    check("切层：先切层，不说「同一垛方块」", not_heard(mm, "同一垛方块，一块没多没少。"), said())
                ref["stop"] = counter()
                w.wait(1300)
                check("切层：小算算出 700 以后停下计数", counter() == ref["stop"], [ref["stop"], counter()])
            else:
                tag = "7×25" if kind == "wall" else "7×4=28"
                check(f"切{kind}：这一行的算式里有 {tag}", tag in r["f"], r["f"])
                check(f"切{kind}：小算冒烟（data-robot=smoke）", r["r"] == "smoke", r)
                check(f"切{kind}：小算冒过烟", bool(saw_face(mm, "smoke")), ev("window.__log")["face"])
                if layer_done:
                    check(f"切{kind}：层已算出，这一行马上是 700", r["t"] == "700", r)
                    check(f"切{kind}：肚子回到 700 块，计数不再动", "700" in belly() and counter() == c_before, [belly(), c_before, counter()])
                    check(f"切{kind}：不再说「同一垛方块」", not_heard(mm, "同一垛方块，一块没多没少。"), said())
                else:
                    check(f"切{kind}：没算出过，data-total 是空字符串", r["t"] == "", r)
                    check(f"切{kind}：肚子回「？块」", bool(until(lambda: "？块" in belly(), 3000, 100, "肚子回？块")), belly())
                    a = counter()
                    w.wait(1300)
                    b = counter()
                    check(f"切{kind}：计数接着走", a is not None and b is not None and b > a, [a, b])
                if kind == "wall":
                    check("切墙：货签「7×25 块」", "7×25块" in text(), None)
            check(f"切{kind}：全站还没有「乘法结合律」", "乘法结合律" not in text(), None)

        for i, kind in enumerate(R["cuts"]):
            do_cut(kind, shotname=f"1d-cut{i + 1}-{kind}-r{T}")
            if i == 1:
                # 同一把刀切两次（在第二刀之后测：第三刀切完这一站就做完了，刀从 DOM 移除）：不多一行
                again = R["cuts"][0]
                m_re = mark()
                k0 = ctr(f'[data-knife="{again}"]')
                sw, sh, iw, ih = ev("(()=>{const r=document.getElementById('stage').getBoundingClientRect();return [r.width,r.height,innerWidth,innerHeight]})()")
                dx, dy = DIRS[again]
                drag(k0, (min(k0[0] + dx * sw * 0.9, iw - 4) if dx else k0[0], min(k0[1] + dy * sh * 0.9, ih - 4) if dy else k0[1]), "同一把刀再切一次")
                w.wait(1500)
                check("同一把刀切两次：实验本不多一行", len(rows()) == 2, len(rows()))
        rs = rows()
        want = [("ok" if k == "layer" else "smoke") for k in R["cuts"]]
        check("三刀切完：实验本三行，总数都是 700", len(rs) == 3 and [x["t"] for x in rs] == ["700"] * 3, rs)
        check("三刀切完：data-robot 按切的先后依次是" + "/".join(want), [x["r"] for x in rs] == want, [x["r"] for x in rs])
        if T == "1":
            check("先墙再层再片：data-total 先空后变 700、data-robot smoke/ok/smoke",
                  [x["r"] for x in rs] == ["smoke", "ok", "smoke"] and [x["t"] for x in rs] == ["700"] * 3, rs)
        st = last_state() or {}
        check("三刀后 state：station=1，last=最后一刀，cuts 按切的先后", st.get("station") == 1 and st.get("last") == R["cuts"][-1] and list(st.get("cuts") or []) == R["cuts"], st)
        # ---- 说出规律
        wait_btn("都是 700 块")
        ans = w.buttons()
        check("说出规律：三个按钮按顺序", ans == ["不一样多", "只有切成层是700", "都是700块"], ans)
        check("说出规律：领航员问三种切法算出来怎样", heard(m_s1, "看看这三行，三种切法算出来怎样？"), said())
        ev_n = len(sent("event"))
        if P1:
            m_w = mark()
            bx("不一样多")
            w.wait(500)
            check("选「不一样多」：领航员让他看最右边的数", heard(m_w, "再看看三行最右边的数。"), said())
            check("选「不一样多」：三个按钮还在", w.buttons() == ans, w.buttons())
            check("选「不一样多」：没有新事件", len(sent("event")) == ev_n, [ev_n, len(sent("event"))])
            check("选「不一样多」：还没出现「乘法结合律」", "乘法结合律" not in text(), None)
            shot("1f-wrong-answer")
            bx("只有切成层是 700")
            w.wait(400)
            check("选「只有切成层是 700」：同样不发事件，按钮还在", len(sent("event")) == ev_n and w.buttons() == ans, [ev_n, len(sent("event")), w.buttons()])
        m_ok = mark()
        bx("都是 700 块")
        check("选对：领航员说「先乘哪两个，都是 700 块。」", heard(m_ok, "先乘哪两个，都是700块。"), said())
        check("选对：这一步还没说出名字", "乘法结合律" not in nospace(said()) and not_heard(m_ok, "乘法结合律"), said())
        wait_btn("接着说")
        bx("接着说")
        check("点「接着说」：领航员说「这叫乘法结合律。」", heard(m_ok, "这叫乘法结合律。"), said())
        shot(f"1g-reveal-r{T}")
        # ---- 揭晓
        tt = until(lambda: "如果1秒1块，要11分40秒" in nospace(ev("(document.getElementById('timebar')||{}).innerText||''")), 4000, 150, "时间条")
        check("揭晓：时间条连续写着「如果 1 秒 1 块，要 11 分 40 秒」", bool(tt), ev("(document.getElementById('timebar')||{}).innerText||''"))
        mm_ = re.search(r"我才数到(\d+)块", text())
        check("揭晓：「我才数到 N 块」的 N 等于小计数停下的数", bool(mm_) and int(mm_.group(1)) == ref["stop"], [mm_ and mm_.group(1), ref["stop"]])
        check("揭晓：领航员回头提他的猜测", heard(m_ok, R["g1"][2], 4000), ev("window.__log")["say"][-4:])
        if P1:
            w.check_rewards(1, 0)
        wait_btn("去第 2 站")
        bx("去第 2 站")

        # ============================================================== 第 2 站
        m2 = mark()
        wait_btn(R["g2"][0])
        check("第 2 站开场：三个选项按顺序", w.buttons()[:3] == ["25×4+25×8", "(25×4)×(25×8)", "(25×4)×8"], w.buttons())
        check("第 2 站开场：只有货单 25×(4×8)，没有方块、没有机器、没有货单卡",
              "25×(4×8)" in text() and count('#stage [data-part]') == 0 and count("[data-bill]") == 0, [count('#stage [data-part]'), count("[data-bill]")])
        check("第 2 站开场：没有圆钮，实验本清空（一站一页）", grips() == 0 and len(rows()) == 0, [grips(), len(rows())])
        check("第 2 站开场：领航员问「拆开算，该写成哪一个？」", heard(m2, "拆开算，该写成哪一个？"), said())
        if P1:
            shot("2a-ask")
        w.guess(R["g2"][0])
        check("猜完：领航员用反馈句", heard(m2, R["g2"][1]), said())
        pred = [e for e in events()[ev0:] if e[0] == "predicted"]
        check("这一趟 predicted 恰好两次（第 1、2 站）", [e[1].get("station") for e in pred] == [1, 2], pred)
        check("第 2 站 predicted 的选择、对错、误区和路线一致",
              len(pred) == 2 and (pred[1][1].get("choice"), pred[1][1].get("correct"), pred[1][1].get("misconception")) == R["p2"], pred)
        got = until(lambda: count("[data-bill]") == 3 and count('#stage [data-part="warehouse"]') == 1 and count('#stage [data-part="machine"]') == 1, 5000, 100, "仓库、机器和三张货单")
        order = ev("[...document.querySelectorAll('[data-bill]')].map(e=>e.getAttribute('data-bill'))")
        check("第 2 站动手：仓库、机器、三张货单都出现", bool(got) and sorted(order) == ["A", "B", "C"], order)
        check(f"第 2 站：孩子猜的 {R['front']} 摆在最前面", order[:1] == [R["front"]], order)
        check("第 2 站：没投货单以前没有「按住摇把」", "按住摇把" not in w.buttons(), w.buttons())
        check("第 2 站：出口是空的（还没搭出东西）", count('#stage [data-part="built"]') == 0, count('#stage [data-part="built"]'))
        w.wait(250)
        shot(f"2b-act-first-r{T}", first=P1)
        no_overflow("第 2 站")
        if desk and P1:
            check("第 2 站：刚进来还没提醒", not cue(), None)
            # 骨架开场 1.5 秒的圆钮提示环也算 cue()，所以等的是卡住提示那句话，再看环
            ok = until(lambda: heard(m2, "点一张货单试试。"), 24000, 250, "20 秒不碰后第一级提示")
            check("第 2 站：第一级提示「点一张货单试试。」", bool(ok), said())
            check("第 2 站：20 秒不碰，提醒环亮", cue(), None)
            shot("2c-cue")
            ok = until(lambda: ev("(()=>{const g=document.getElementById('ghost');if(!g)return false;const s=getComputedStyle(g);return s.display!=='none'&&s.visibility!=='hidden'})()"), 24000, 250, "再 20 秒虚影手出现")
            check("第 2 站：再 20 秒，虚影手出现", bool(ok), None)

        def build(letter, readtxt, total, match, keys=None, half=False, again=False):
            n0 = len(rows())
            m = mark()
            if keys:
                key_select("[data-bill]", "data-bill", letter, f"货单 {letter}")
                page.keyboard.press("Enter")
            else:
                bx_, by_ = ctr(f'[data-bill="{letter}"]')
                click(bx_, by_)
            check(f"点货单 {letter}：出现「按住摇把」", bool(until(lambda: "按住摇把" in w.buttons(), 3000, 100, "按住摇把")), w.buttons())
            if half:
                prog = lambda: ev("(()=>{const g=document.querySelector('#stage [data-part=\"built\"]');return g?parseFloat(g.getAttribute('data-progress')):0})()")
                hold(keys, fixed=500)
                p_a = prog()
                check("按住摇把一半就松手：读数还没出现，还能接着按", "仓库" not in nospace(readout()) and "按住摇把" in w.buttons() and "拆掉" not in w.buttons(), [readout(), w.buttons()])
                w.wait(700)
                p_b = prog()
                check("松手以后停在半路：进度大于 0、小于 1，过一会儿不变", 0 < p_a < 1 and p_b == p_a, [p_a, p_b])
                shot("2d-half")
                hold(keys, fixed=300)
                p_c = prog()
                check("再按接着搭：进度从停下的地方往上走，没有归零", p_c > p_b, [p_b, p_c])
            hold(keys)
            third = not again and len({x["f"] for x in rows()}) == 3   # 第三张搭完这一站就完成了：没有「拆掉」，直接揭晓
            if third:
                check(f"货单 {letter} 是第三张：搭完直接揭晓（出现「接着说」）", "接着说" in w.buttons(), w.buttons())
            else:
                check(f"货单 {letter} 搭完：出现「拆掉」", "拆掉" in w.buttons(), w.buttons())
            if not again:
                check(f"货单 {letter} 读数", nospace(readout()) == nospace(readtxt), readout())
            rs = rows()
            if again:
                check(f"同一张货单 {letter} 再搭一遍：不再记行", len(rs) == n0, [n0, len(rs)])
                return
            check(f"货单 {letter}：实验本多一行，data-total={total}、data-match={match}、data-robot=none",
                  len(rs) == n0 + 1 and rs[-1]["t"] == str(total) and rs[-1]["m"] == match and rs[-1]["r"] == "none", rs[-1:] if rs else rs)
            st = last_state() or {}
            check(f"货单 {letter}：state 是 station=2、last={letter}、total={total}", st.get("station") == 2 and st.get("last") == letter and str(st.get("total")) == str(total), st)
            want_built = list(dict.fromkeys(made + [letter]))   # 搭过的货单，按第一次搭的先后（重搭不重复记）
            check(f"货单 {letter}：state.built 按搭的先后是 {want_built}", list(st.get("built") or []) == want_built, st.get("built"))
            shot(f"2e-built-{letter}-r{T}")
            if letter == "A":
                check("A：平平一层，小牌「25×(4+8)」", "25×(4+8)" in text(), None)
                a, b = rect('#stage [data-part="built"]'), rect('#stage [data-part="warehouse"]')
                # 等距画法里 12 排的进深也占高度，包围盒高度比不出「一层」和「八层」；同一条地面上，比顶边：A 的顶要低于仓库的顶。
                # 「平平一层 vs 一层层摞」的厚度差，留给人工看截图 2e-built-A
                check("A：搭出来的顶比仓库的顶低（同一条地面）", a[1] > b[1] + 8 and abs((a[1] + a[3]) - (b[1] + b[3])) < 4, [a, b])
            if letter == "B":
                check("B：出口上方写「还在往上摞」", "还在往上摞" in text(), None)
                a, s_ = rect('#stage [data-part="built"]'), rect("#stage")
                check("B：冲出画面顶上", a[1] <= s_[1] + 2, [a, s_])
            if letter == "C":
                a, b = rect('#stage [data-part="built"]'), rect('#stage [data-part="warehouse"]')
                check("C：和仓库那垛等高、底边对齐", abs(a[3] - b[3]) <= 3 and abs((a[1] + a[3]) - (b[1] + b[3])) <= 3, [a, b])
            return m

        def hold(keys, fixed=None, max_ms=15000):
            """按住摇把：键盘按住空格（desk）或鼠标按住「按住摇把」按钮。到时间或「拆掉」出现才松手；max_ms 只是上限。"""
            w.step("按住摇把")
            if keys:
                stage_focus()
                page.keyboard.down("Space")
            else:
                hx, hy = ctr("#actions button.hold")
                page.mouse.move(hx, hy)
                page.mouse.down()
            t = 0
            while True:
                w.wait(100)
                t += 100
                if fixed is not None:
                    if t >= fixed:
                        break
                elif "拆掉" in w.buttons() or "接着说" in w.buttons() or t >= max_ms:
                    break
            if keys:
                page.keyboard.up("Space")
            else:
                page.mouse.up()
            w.wait(600)

        reads = {
            "A": ("25×4 + 25×8 = 300 · 仓库 800 · 少了 500 块", 300, "no"),
            "B": ("(25×4)×(25×8) = 20000 · 仓库 800 · 多了 19200 块", 20000, "no"),
            "C": ("(25×4)×8 = 800 · 和仓库一样多", 800, "yes"),
        }
        made = []
        first_line = True
        for j, letter in enumerate(R["builds"]):
            rd, tot, mt = reads[letter]
            again = letter in made
            m_b = mark()
            # 键盘：只在电脑上、路线一的前两张用（B 要先按一次 →，A 紧跟着回车）
            use_keys = desk and P1 and j == 0
            build(letter, rd, tot, mt, keys=(letter if use_keys else None), half=(P1 and j == 0), again=again)
            if not again:
                made.append(letter)
                if first_line:
                    check("搭完第一张：领航员说「再搭一张别的，看看会怎样。」", heard(m_b, "再搭一张别的，看看会怎样。"), said())
                    first_line = False
                done_n = len(made)
                obs = [e for e in events()[ev0:] if e[0] == "observed" and e[1].get("station") == 2]
                if done_n < 3:
                    check(f"搭了 {done_n} 张：这一站还没完成（没有 observed）", not obs, obs)
                    check(f"搭了 {done_n} 张：#actions 里有「拆掉」", "拆掉" in w.buttons(), w.buttons())
            if len(made) == 3 and not again:
                break
            bx("拆掉")
            w.wait(400)
            check("点「拆掉」：回到空出口，货单还在", count('#stage [data-part="built"]') == 0 and count("[data-bill]") == 3 and "按住摇把" not in w.buttons(), [count('#stage [data-part="built"]'), w.buttons()])
        check("A、B、C 三张都搭过：实验本三行 data-match 是 no/no/yes 各占一行", sorted(x["m"] for x in rows()) == ["no", "no", "yes"], rows())
        # ---- 揭晓
        m_r = mark()
        wait_btn("接着说")
        check("第 2 站揭晓：领航员说「括号里是乘号，一层层摞上去。」", heard(m2, "括号里是乘号，一层层摞上去。"), said())
        obs = [e for e in events()[ev0:] if e[0] == "observed" and e[1].get("station") == 2]
        check("第 2 站完成：observed 恰好一次", len(obs) == 1, obs)
        bx("接着说")
        check("点「接着说」：领航员说「括号里是加号，平平地拼在旁边。」", heard(m_r, "括号里是加号，平平地拼在旁边。"), said())
        check("揭晓读数：摞起来 / 拼在旁边", nospace(readout()) == nospace("摞起来：乘法结合律 · 拼在旁边：乘法分配律"), readout())
        check("揭晓：领航员回头提他的猜测", heard(m_r, R["g2"][2], 4000), ev("window.__log")["say"][-4:])
        shot(f"2f-reveal-r{T}")
        if P1:
            w.check_rewards(2, 0)
        wait_btn("去第 3 站")
        bx("去第 3 站")

        # ============================================================== 第 3 站
        m3 = mark()
        until(lambda: count("#stage [data-card]") == 3, 5000, 100, "三张数字卡")
        w.wait(250)
        shot(f"3a-act-first-r{T}", first=P1)
        check("第 3 站开场：实验本清空（一站一页）", len(rows()) == 0, len(rows()))
        check("第 3 站开场：第 1 张货单 4×13×25，数字卡三张", sorted(cards()) == [4, 13, 25], cards())
        check("第 3 站开场：小算肚子是「？」，没有刀", "？" in belly() and count('[data-knife="card"]') == 0, [belly(), count('[data-knife="card"]')])
        check("第 3 站开场：没有猜测题，一直有「拆回去」", "拆回去" in w.buttons() and not any(b in w.buttons() for b in ("25×4+25×8", "结果会变")), w.buttons())
        check("第 3 站开场：领航员说「帮小算把三张货单算完。」", heard(m3, "帮小算把三张货单算完。"), said())
        check("第 3 站开场：这一趟只有第 1、2 站各一条 predicted", [e[1].get("station") for e in events()[ev0:] if e[0] == "predicted"] == [1, 2], events()[ev0:])
        no_overflow("第 3 站")

        def pair(a, b, na=0, nb=0, settle=900):
            """点两张数字卡（按 data-value 找，同数值的用 na / nb 指第几张，按 DOM 顺序）。"""
            x, y = ctr('#stage [data-card][data-value="%s"]' % a, na)
            click(x, y)
            w.wait(200)
            x, y = ctr('#stage [data-card][data-value="%s"]' % b, nb)
            click(x, y)
            w.wait(settle)

        def want_cards(vals, what, ms=4500):
            ok = until(lambda: sorted(cards()) == sorted(vals), ms, 120, what)
            check(what, bool(ok), cards())

        def settle_cards(vals):
            until(lambda: sorted(cards()) == sorted(vals), 6000, 150, "下一张货单滑上来")

        # --- 货单 1：4×13×25
        m = mark()
        if desk and P1:
            # 键盘配对：光标移到 4，回车选中，→ 到 13，回车
            key_select("#stage [data-card]", "data-value", 4, "数字卡 4")
            page.keyboard.press("Enter")
            w.wait(200)
            key_select("#stage [data-card]", "data-value", 13, "数字卡 13")
            page.keyboard.press("Enter")
            w.wait(900)
        else:
            pair(4, 13)
        r = rows()[-1] if rows() else {}
        check("货单 1：点 4、点 13，小算冒烟，卡落回", bool(saw_face(m, "smoke")) and sorted(cards()) == [4, 13, 25], [cards(), face()])
        check("货单 1：实验本 4×13 · 算不动，data-total 是空字符串", "4×13" in r.get("f", "") and r.get("t") == "" and r.get("r") == "smoke", r)
        m = mark()
        pair(4, 25)
        want_cards([13, 100], "货单 1：点 4、点 25，合成新卡 100")
        check("货单 1：4 和 25 不挨着，第一次说「换个位置，一样多。这叫乘法交换律。」", heard(m, "换个位置，一样多。这叫乘法交换律。", 4000), said())
        r = rows()[-1]
        check("货单 1：实验本 4×25=100，小算笑", "4×25=100" in r["f"] and r["r"] == "ok", r)
        shot(f"3b-card1-100-r{T}")
        pair(100, 13)
        check("货单 1：肚子 1300", bool(until(lambda: "1300" in belly(), 4000, 100, "肚子亮 1300")), belly())
        # 窄屏实验本只露两行：第 1 站三刀切完时模块会自动展开给孩子看三行，所以挪到第 3 站货单 1 之后（本页已有 3 行）测
        if phone:
            nb = ev("(()=>{const n=document.getElementById('notebook').getBoundingClientRect();"
                    "return [...document.querySelectorAll('#notebook .nb-row')].filter(r=>{const b=r.getBoundingClientRect();return b.left>=n.left-2&&b.right<=n.right+2&&b.width>0}).length})()")
            check("窄屏：实验本只露最近两行", nb == 2, nb)
            cx, cy = ctr("#notebook")
            click(cx, cy)
            w.wait(400)
            nb2 = ev("(()=>{const n=document.getElementById('notebook').getBoundingClientRect();"
                     "return [...document.querySelectorAll('#notebook .nb-row')].filter(r=>{const b=r.getBoundingClientRect();return b.left>=n.left-2&&b.right<=n.right+2&&b.width>0}).length})()")
            check("窄屏：点纸带展开，三行都露出来", nb2 == 3, nb2)
            shot("3a-notebook-open")
            click(cx, cy)   # 收回去，免得挡住后面的操作
            w.wait(300)
        settle_cards([7, 8, 125])
        check("货单 1 盖勾后，货单 2 滑上来：125、7、8", sorted(cards()) == [7, 8, 125], cards())
        st = last_state() or {}
        check("第 3 站 state：station=3、order=2、cards 按顺序是 125、7、8", st.get("station") == 3 and st.get("order") == 2 and list(st.get("cards") or []) == [125, 7, 8], st)

        # --- 货单 2：125×7×8
        if P1:
            pair(7, 8)
            want_cards([56, 125], "货单 2：点 7、点 8，先得 56")
            check("货单 2：56 算得动，小算笑", rows()[-1]["r"] == "ok", rows()[-1])
            m = mark()
            pair(125, 56)
            check("货单 2：125×56 小算冒烟，卡落回", bool(saw_face(m, "smoke")) and sorted(cards()) == [56, 125], [cards(), face()])
            r = rows()[-1]
            check("货单 2：实验本 125×56 · 算不动，data-total 空", "125×56" in r["f"] and r["t"] == "" and r["r"] == "smoke", r)
            shot("3c-deadend")
            if phone:
                ok = heard(m, "走不通了，拆回去试试。", 25000)
                check("货单 2：20 秒不动，提示「走不通了，拆回去试试。」", bool(ok), ev("window.__log")["say"][-3:])
            if desk:
                stage_focus()
                page.keyboard.press("Backspace")
                w.wait(500)
            else:
                bx("拆回去")
            want_cards([7, 8, 125], "货单 2：拆回去，回到 125×7×8")
        pair(125, 8)
        want_cards([7, 1000], "货单 2：点 125、点 8，得 1000")
        pair(1000, 7)
        check("货单 2：肚子 7000", bool(until(lambda: "7000" in belly(), 4000, 100, "肚子亮 7000")), belly())
        settle_cards([25, 32])
        check("货单 2 盖勾后，货单 3 滑上来：25、32", sorted(cards()) == [25, 32], cards())

        # --- 货单 3：25×32
        m = mark()
        pair(25, 32)
        check("货单 3：点 25、点 32，小算冒烟", bool(saw_face(m, "smoke")), face())
        got = until(lambda: count('[data-knife="card"]') == 1, 4000, 100, "小刀出现")
        check("货单 3：冒烟后小刀出现", bool(got), count('[data-knife="card"]'))
        check("货单 3：领航员说「拿刚才的小刀，切开 32 试试。」", heard(m, "拿刚才的小刀，切开32试试。"), said())
        shot(f"3d-knife-r{T}")
        if phone:
            kb = rect('[data-knife="card"]')[2:]
            check("手机：小刀刀柄触区至少 48 px", min(kb) >= 47.5, kb)

        def knife_steady():
            """小刀刚出现时从左边滑进来，等它停稳再量起点。"""
            prev = None
            for _ in range(20):
                cur = ctr('[data-knife="card"]')
                if prev and abs(cur[0] - prev[0]) < 1 and abs(cur[1] - prev[1]) < 1:
                    return cur
                prev = cur
                w.wait(150)
            return prev

        def knife_to(val, nth=0):
            k0 = knife_steady()
            tgt = ctr('#stage [data-card][data-value="%s"]' % val, nth)
            drag(k0, tgt, f"小刀到 {val} 上")
            w.wait(800)
            return k0

        def cut_btns():
            return [b for b in w.buttons() if b in CUT_BTNS]

        if P1:
            m = mark()
            k0 = knife_to(25)
            back = until(lambda: (lambda k1: abs(k1[0] - k0[0]) < 6 and abs(k1[1] - k0[1]) < 6)(ctr('[data-knife="card"]')), 2500, 100, "刀弹回原处")   # 弹回有缓动，等它停下
            check("货单 3：刀拖到 25 上，刀弹回原处", bool(back), [k0, ctr('[data-knife="card"]')])
            check("货单 3：刀拖到 25 上，没有切法按钮、卡没变", cut_btns() == [] and sorted(cards()) == [25, 32], [cut_btns(), cards()])
            check("货单 3：第一次说「25 留着配好朋友。」", heard(m, "25留着配好朋友。"), said())
            knife_to(32)
            check("货单 3：刀落在 32 上，三个切法按钮", bool(until(lambda: cut_btns() == ["30+2", "4×8", "2×16"], 3000, 100, "三个切法按钮")), cut_btns())
            shot("3e-cut-buttons")
            m = mark()
            bx("30 + 2")
            lines = ev("[...document.querySelectorAll('#stage [data-sum-line]')].map(g=>[g.getAttribute('data-sum-line'),g.getAttribute('data-robot'),g.textContent.replace(/\\s+/g,'')])")
            check("货单 3：切成 30 + 2，画面上两行 25×30、+25×2，两行各自都算不动（smoke）",
                  [(l[0], l[1]) for l in lines] == [("1", "smoke"), ("2", "smoke")] and "25×30" in lines[0][2] and "25×2" in lines[1][2], lines)
            check("货单 3：小算冒过烟", bool(saw_face(m, "smoke")), face())
            check("货单 3：领航员说「也对，可这两步小算都算不动。」", heard(m, "也对，可这两步小算都算不动。"), said())
            wait_btn("拼回去")
            bx("拼回去")
            want_cards([25, 32], "货单 3：拼回去，变回 25×32")
            knife_to(32)
            wait_btn("2×16")
            bx("2×16")
            want_cards([2, 16, 25], "货单 3：切成 2×16，三张卡 25、2、16")
            check("货单 3：场上有 16，刀还在", bool(until(lambda: count('[data-knife="card"]') == 1, 3000, 100, "刀还在")), count('[data-knife="card"]'))
            knife_to(16)
            check("货单 3：刀落在 16 上，只有「4×4」「2×8」两个按钮", bool(until(lambda: cut_btns() == ["4×4", "2×8"], 3000, 100, "两个切法按钮")), cut_btns())
            bx("4×4")
            want_cards([2, 4, 4, 25], "货单 3：16 切成 4×4，卡是 25、2、4、4")
            check("货单 3：场上没有 32 和 16，刀收起", bool(until(lambda: count('[data-knife="card"]') == 0, 3000, 100, "刀收起")), count('[data-knife="card"]'))
            pair(4, 4, 0, 1)
            want_cards([2, 16, 25], "货单 3：点第一张 4 再点第二张 4，配成 16（按 id 认）")
            check("货单 3：又有 16，刀又出来", bool(until(lambda: count('[data-knife="card"]') == 1, 3000, 100, "刀又出来")), count('[data-knife="card"]'))
            bx("拆回去")
            want_cards([25, 32], "货单 3：拆回去，回到 25×32")
            knife_to(32)
            wait_btn("2×16")
            bx("2×16")
            want_cards([2, 16, 25], "货单 3（正式一遍）：切成 2×16")
            knife_to(16)
            wait_btn("4×4")
            bx("4×4")
            want_cards([2, 4, 4, 25], "货单 3（正式一遍）：切成 4×4")
            pair(25, 4)
            want_cards([2, 4, 100], "货单 3：25 和 4 配成 100")
            pair(100, 2)
            want_cards([4, 200], "货单 3：100 和 2 配成 200")
            pair(200, 4)
        else:
            knife_to(32)
            wait_btn("4×8")
            bx("4×8")
            want_cards([4, 8, 25], "货单 3：32 切成 4×8，卡是 25、4、8")
            pair(25, 4)
            want_cards([8, 100], "货单 3：25 和 4 配成 100")
            pair(100, 8)
        check("货单 3：肚子 800", bool(until(lambda: "800" in belly(), 4000, 100, "肚子亮 800")), belly())
        wow = until(lambda: ev("(()=>{const g=document.querySelector('#stage [data-part=\"wow-stack\"]');if(!g)return null;const r=g.getBoundingClientRect();return r.width>0&&r.height>0&&parseFloat(g.getAttribute('opacity')||'1')>0.05?g.getAttribute('data-layers'):null})()"), 4000, 100, "浮回来的那垛")
        check("货单 3：算出 800 时第 2 站那垛浮回来（看得见，8 层）", wow == "8", wow)
        check("货单 3：浮回来的那垛挂货签「800 块」", "800块" in ev("[...document.querySelectorAll('#stage text')].map(t=>t.textContent.replace(/\\s+/g,'')).join('|')").split("|"), None)
        check("货单 3：领航员说「就是刚才那垛」", heard(m3, "就是刚才那垛", 4000), said())
        check("货单 3：算完刀收起", bool(until(lambda: count('[data-knife="card"]') == 0, 3000, 100, "刀收起")), count('[data-knife="card"]'))
        shot(f"3f-wow-r{T}")
        if P1:
            w.check_rewards(3, 0)   # 第 3 张货单算完这一站就完成了（设计说明：三张货单都算完 = 做成了），还没进星卡
        # ---- 去星卡
        for _ in range(4):
            b = w.buttons()
            if "看我的星卡" in b:
                break
            if "接着说" in b:
                bx("接着说")
            else:
                w.wait(700)
        wait_btn("看我的星卡")
        if P1:
            w.check_rewards(3, 0)
        bx("看我的星卡")
        if P1:
            w.check_rewards(3, 1)
        w.wait(400)
        shot(f"4-card-r{T}")
        no_overflow("星卡")
        # ============================================================== 星卡
        S = ev(STAR_JS)
        check("星卡：三格都在", S["cells"] >= 3, S)
        check(f"星卡第 1 格：三刀按孩子切的先后排 {R['cuts']}", S["cuts"] == R["cuts"], S["cuts"])
        want2 = R["stacks"]
        check(f"星卡第 2 格：画的两垛是 {want2}", S["stacks"] == want2, S["stacks"])
        got_steps = [factors(s) for s in S["steps"]]
        want_steps = [factors(s) for s in R["steps"]]
        check(f"星卡第 3 格：{len(want_steps)} 张小卡，一步一张", got_steps == want_steps, S["steps"])
        nrows = len(set(S["tops"]))
        check("星卡第 3 格：超过 4 张就排两行，否则一行", nrows == (2 if len(want_steps) > 4 else 1), S["tops"])
        check("星卡第 3 格：小卡不撑出星卡框", S["inside"], S)
        rd = nospace(readout())
        for piece in ("三刀都是700块", "摞起来：(25×4)×8=800", R["read3"]):
            check(f"星卡读数含「{piece}」", piece in rd, readout())
        ref[f"sig{T}"] = (tuple(S["cuts"]), tuple(S["stacks"]), len(S["steps"]), R["read3"])
        evs = events()[ev0:]
        check("这一趟 observed 每站恰好一次", [e[1].get("station") for e in evs if e[0] == "observed"] == [1, 2, 3], evs)
        check("这一趟只有 predicted 和 observed，没有 answered", all(e[0] in ("predicted", "observed") for e in evs), evs)
        check("complete 只在第一次进星卡时发一次", len(sent("complete")) == 1, len(sent("complete")))
        return evs

    # 选项序号：第 1 站 0 结果会变 / 1 一样多 / 2 不能换；第 2 站 0 A / 1 B / 2 C。p1、p2 = (choice, correct, misconception)
    ROUTE1 = dict(   # 第 8 节「先切墙，再切层，再切片」；手机、电脑走这一条
        tag="1", p1=(1, True, None), p2=(0, False, "times-distribute"),
        g1=("一样多", "你挺有把握。切开来验一验。", "你一开始就猜对了。切成层，每层正好100。"),
        cuts=["wall", "layer", "slice"],
        g2=("25×4 + 25×8", "掰巧克力就是这么拆的，很顺手。搭出来看看。", "你猜的那张，拼成了平平一层。"), front="A",
        builds=["B", "A", "C"],
        stacks=["B", "C"],
        steps=["25×32", "25×2×16", "25×2×4×4", "100×2×4", "200×4", "800"], read3="我把32切成了2×4×4",
    )
    ROUTE2 = dict(   # 第 8 节「两个孩子」的甲：先切层，第 2 站猜 C、先搭 C，32 切成 4×8
        tag="2", p1=(0, False, "regroup-changes"), p2=(2, True, None),
        g1=("结果会变", "换了先后，像换了一道题。切开看看。", "换了先后，还是700。切成层，每层正好100。"),
        cuts=["layer", "wall", "slice"],
        g2=("(25×4)×8", "你把25和4凑在了一起。搭出来看看。", "你猜的那张，正好一样高。"), front="C",
        builds=["C", "C", "A", "B"],
        stacks=["C", "A"],
        steps=["25×32", "25×4×8", "100×8", "800"], read3="我把32切成了4×8",
    )

    ROUTE3 = dict(   # 第 8 节「两个孩子」的乙：先切片，第 2 站猜 B、先搭 B，32 先切 2×16 再把 16 切成 4×4
        tag="3", p1=(2, False, "left-to-right-only"), p2=(1, False, "multiply-both"),
        g1=("不能换，只能从左往右", "平时是从左往右。切开看看行不行。", "先算后两个也行。切成层，每层正好100。"),
        cuts=["slice", "layer", "wall"],
        g2=("(25×4)×(25×8)", "两边都乘25，看着挺公平。搭出来看看。", "你猜的那张，摞出了画面。"), front="B",
        builds=["B", "A", "C"],
        stacks=["B", "C"],
        steps=["25×32", "25×2×16", "25×2×4×4", "100×2×4", "200×4", "800"], read3="我把32切成了2×4×4",
    )

    run(ROUTE3 if tablet else ROUTE1)   # 平板走乙、再走甲，比两张星卡；手机、电脑走「先墙再层再片」

    # ---------------------------------------------------------------- 再玩一次 / 选站重玩
    def again_btn():
        for t in ("从头玩", "再玩一次"):
            if nospace(t) in w.buttons():
                return t
        return None

    b = w.buttons()
    check("星卡上能选站重玩，还有「从头玩」", again_btn() is not None and all(x in b for x in ("第1站", "第2站", "第3站")), b)
    if tablet:
        n_ev = len(sent("event"))
        bx(again_btn())
        w.wait(500)
        check("再玩一次：不再发 complete", len(sent("complete")) == 1, len(sent("complete")))
        check("再玩一次：实验本清空，没有刀", len(rows()) == 0 and count("[data-knife]") == 0, [len(rows()), count("[data-knife]")])
        shot("5a-replay")
        check("从头玩那一下不发任何事件", len(sent("event")) == n_ev, [(e[0], e[1].get("station")) for e in events()][n_ev:])
        run(ROUTE2)
        check("再玩一次走完：complete 仍然只有一次", len(sent("complete")) == 1, len(sent("complete")))
        s1, s2 = ref["sig3"], ref["sig2"]   # 乙、甲
        check("两个孩子：星卡第 1 格三刀先后不同", s1[0] != s2[0], [s1[0], s2[0]])
        check("两个孩子：星卡第 2 格画的两垛不同", s1[1] != s2[1], [s1[1], s2[1]])
        check("两个孩子：星卡第 3 格小卡数不同（6 张和 4 张）", s1[2] != s2[2] and (s1[2], s2[2]) == (6, 4), [s1[2], s2[2]])
        check("两个孩子：星卡第 3 格读数不同", s1[3] != s2[3], [s1[3], s2[3]])
    else:
        # 手机和电脑：选站重玩第 1 站，直接动手、不问猜测、实验本清空，不多记事件
        before = [(e[0], e[1].get("station")) for e in events()]
        bx("第 1 站")
        got = until(lambda: count("[data-knife]") == 3, 5000, 100, "重玩第 1 站三把刀")
        check("重玩第 1 站：跳过开场和猜测，直接动手", bool(got) and not any(x in w.buttons() for x in ("结果会变", "帮帮小算")), w.buttons())
        check("重玩第 1 站：这一站的实验本清空", len(rows()) == 0, len(rows()))
        k0 = ctr('[data-knife="layer"]')
        sw, iw = ev("(()=>{const r=document.getElementById('stage').getBoundingClientRect();return [r.width,innerWidth]})()")
        drag(k0, (min(k0[0] + sw * 0.9, iw - 4), k0[1]), "重玩时切层的刀")
        w.wait(1500)
        rs = rows()
        check("重玩第 1 站：切层记一行，小算算出 700", len(rs) == 1 and rs[0]["t"] == "700", rs)
        check("重玩一站：不多记 predicted / observed，不再发 complete",
              [(e[0], e[1].get("station")) for e in events()] == before and len(sent("complete")) == 1, [before, events()])
        shot("5b-replay-station1")
    no_overflow("走完")


if __name__ == "__main__":
    walklib.main(play)

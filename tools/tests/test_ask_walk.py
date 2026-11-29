"""6b-2（#277）问领航员界面的无头走查：照 issue「怎么验收」的步骤走一遍真页面（实现者测试，Claude 写）。

照 .github/workflows/pages.yml 组装网站（build_release + kernel、engine、app），用 Playwright 打开；AI 服务用假的（拦下
https://api.deepseek.com 的请求，回答「答：问题的前 12 个字」）。核对 Luka 看不到的东西：事件的形状、history、序号、
被删的文字。设 CURIO_SITE 可以用已经组装好的网站目录；设 CURIO_SHOTS 会把截图存到那里。
"""
import functools
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def build_site(dest):
    """和 pages.yml 的「竖切片 1 演示页」一步一样。"""
    subprocess.run([sys.executable, str(ROOT / "tools/build_release.py"), "--content", str(ROOT / "content"), "--out", str(dest / "release")],
                   check=True, cwd=ROOT, capture_output=True)
    for d in ("kernel/js", "engine/js"):
        shutil.copytree(ROOT / d, dest / d)
    (dest / "app").mkdir()
    for f in (ROOT / "app").iterdir():
        if f.is_file():
            shutil.copy(f, dest / "app" / f.name)


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@unittest.skipUnless(importlib.util.find_spec("playwright"), "走查需要 Playwright")
class AskWalk(unittest.TestCase):
    def test_walk(self):
        from playwright.sync_api import sync_playwright
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        site = Path(os.environ["CURIO_SITE"]) if os.environ.get("CURIO_SITE") else Path(tmp.name) / "site"
        if not os.environ.get("CURIO_SITE"):
            site.mkdir()
            build_site(site)
        SHOTS = os.environ.get("CURIO_SHOTS") or str(Path(tmp.name) / "shots")
        os.makedirs(SHOTS, exist_ok=True)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(site)))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        URL = f"http://127.0.0.1:{srv.server_port}/app/"

        sent, mode, held = [], {"v": "ok"}, []
        CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS"}
        def answer(route):
            body = json.loads(route.request.post_data or "{}")
            sent.append(body)
            q = body["messages"][-1]["content"]
            route.fulfill(status=200, headers={**CORS, "content-type": "application/json"},
                          body=json.dumps({"choices": [{"message": {"content": f"答：{q[:12]}"}}]}))

        def fake_ai(route):
            req = route.request
            if req.method == "OPTIONS":
                return route.fulfill(status=204, headers=CORS)
            if mode["v"] == "offline":
                return route.abort("internetdisconnected")
            if mode["v"] == "hold":  # 先不回答，等走查放行
                held.append(route)
                return None
            body = json.loads(req.post_data or "{}")
            sent.append(body)
            q = body["messages"][-1]["content"]
            return route.fulfill(status=200, headers={**CORS, "content-type": "application/json"},
                                 body=json.dumps({"choices": [{"message": {"content": f"答：{q[:12]}"}}]}))

        results = []
        def check(name, ok, detail=""):
            results.append((name, bool(ok), detail))
            print(("✓ " if ok else "✗ ") + name + (f"（{detail}）" if detail else ""), flush=True)


        with sync_playwright() as p:
            b = p.chromium.launch()
            ctx = b.new_context(viewport={"width": 820, "height": 1180}, device_scale_factor=1)
            ctx.route("https://api.deepseek.com/**", fake_ai)
            errs = []
            pg = ctx.new_page()
            pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
            pg.goto(URL)
            pg.wait_for_selector("#gsvg, .chart", timeout=15000)
            pg.evaluate("""async () => { const m = await import('/app/ai-settings.js'); const st = m.defaultStore();
                st.configs[0].key = 'sk-test-0000000000000000'; const r = m.saveStore(localStorage, st); if (!r.ok) throw new Error(r.message); }""")
            pg.reload(); pg.wait_for_selector("#gsvg, .chart", timeout=15000)

            def pick_if_asked(page):
                if page.locator(".pick [data-pick]").count():
                    page.locator(".pick [data-pick]").first.click(); page.locator('[data-act="pickGo"]').click()
                    page.wait_for_selector("#gsvg, .chart", timeout=8000)

            # 1. 导航里多了「信号站」
            check("左边工具条有「信号站」", pg.locator('.ribbon a[data-view="signals"]').is_visible())

            def open_star(name):
                if not pg.locator("#explorer [data-treeq]").is_visible():
                    pg.locator('.ribbon [data-act="search"]').click()
                pg.fill("#explorer [data-treeq]", name)
                pg.locator("#explorer [data-node]").filter(has_text=name).first.click()
                pg.wait_for_selector("#notepane .askpanel textarea", timeout=8000)

            def ask_on_star(text):
                ta = pg.locator("#notepane .askpanel textarea")
                ta.fill(text)
                pg.locator("#notepane [data-askgo]").click()
                pg.wait_for_function("t => [...document.querySelectorAll('#notepane .qa-a')].some(e => e.textContent.includes(t))",
                                     arg="答：" + text[:12], timeout=8000)

            # 2. 染色体的星球页问两轮
            open_star("染色体")
            pg.screenshot(path=f"{SHOTS}/ipad-note-empty.png")
            ask_on_star("为什么我的眼睛像妈妈？")
            ask_on_star("那为什么我的头发不像她？")
            second = sent[-1]["messages"]
            check("第二轮带着第一轮", any(m["content"] == "为什么我的眼睛像妈妈？" for m in second) and
                  any(m["content"].startswith("答：为什么我的眼睛像") for m in second), f"发出去 {len(second)} 条消息")
            check("星球页面板显示两轮", pg.locator("#notepane .qa").count() == 2)
            pg.screenshot(path=f"{SHOTS}/ipad-note-two.png")
            evs = pg.evaluate("""async () => { const { openStore } = await import('/app/store.js'); const s = await openStore({}); const snap = await s.snapshot(); s.close();
                return snap.inbox.map(r => JSON.parse(r)).filter(e => e.verb.startsWith('question.')); }""")
            asked = [e for e in evs if e["verb"] == "question.asked"]
            check("星球页的提问：没有 content，payload 有 node_id", all("content" not in e and e["payload"].get("node_id") == "biology.genetics.chromosome-intro" for e in asked))
            ans = [e for e in evs if e["verb"] == "question.answered"]
            check("回答：sys:navigator，带模型名", all(e["actor"] == {"type": "system", "id": "sys:navigator"} and e["payload"]["model"] == "deepseek-flash" for e in ans))

            # 3. 重开，进信号站（设备上有了记录：先挑领航员）
            pg.reload(); pg.wait_for_selector("#gsvg, .chart, .pick", timeout=15000)
            pick_if_asked(pg)
            pg.click('.ribbon a[data-view="signals"]')
            pg.wait_for_selector(".signals .sig-group", timeout=8000)
            grp = pg.locator(".sig-group").first
            check("信号站按星球分组，组名是染色体那颗星", "染色体" in grp.locator("h2").inner_text(), grp.locator("h2").inner_text())
            check("组内从新到旧，两轮都在", [t[:6] for t in grp.locator(".qa-q").all_inner_texts()] == ["你问那为什么", "你问为什么我"])
            check("回答下面有模型名", grp.locator(".qa-model").first.inner_text() == "deepseek-flash")
            pg.screenshot(path=f"{SHOTS}/ipad-signals.png", full_page=True)
            grp.locator("h2 a").click()
            pg.wait_for_selector("#notepane .askpanel", timeout=8000)
            check("点星球名回到那颗星的星球页", "染色体" in pg.locator("#noteTitle").inner_text(), pg.locator("#noteTitle").inner_text())
            # 审查第 7 条：在信号站里经知识索引打开一颗星，再点「信号站」能回去
            pg.click('.ribbon a[data-view="signals"]'); pg.wait_for_selector(".signals", timeout=8000)
            open_star("染色体")
            pg.click('.ribbon a[data-view="signals"]')
            pg.wait_for_selector(".signals .sig-group", timeout=8000)
            check("从信号站经索引开星球后，再点「信号站」能回去", pg.evaluate("location.hash") == "#signals")

            # 4. 动手探索（切分机，kit/2）里点「我有个问题」
            open_star("几分之一")
            pg.locator("#notepane [data-start]").first.click()
            pick_if_asked(pg)
            fr = pg.frame_locator(".workbench iframe")
            fr.locator("#qarea button").first.click(timeout=10000)
            fr.locator("#qarea textarea").fill("为什么分得越多每份越小？")
            fr.locator("#qarea .qbox button").click()
            pg.wait_for_function("() => [...document.querySelectorAll('.askside .qa-a')].some(e => e.textContent.includes('答：为什么分得越多'))", timeout=8000)
            check("回答出现在活动旁边的面板", pg.locator(".askside").is_visible())
            pg.screenshot(path=f"{SHOTS}/ipad-activity.png")
            evs = pg.evaluate("""async () => { const { openStore } = await import('/app/store.js'); const s = await openStore({}); const snap = await s.snapshot(); s.close();
                return snap.inbox.map(r => JSON.parse(r)); }""")
            act_q = [e for e in evs if e["verb"] == "question.asked"][-1]
            check("活动里的提问：带 content、不带 attempt_id、payload 没有 node_id",
                  act_q.get("content", {}).get("activity_id") == "act.simulation.fair-cut-01" and "attempt_id" not in act_q and "node_id" not in act_q["payload"])
            seqs = [e["device_seq"] for e in evs]
            check("所有事件的序号连着，没有撞号", seqs == list(range(1, len(seqs) + 1)), f"{len(seqs)} 条")
            pg.locator("#main [data-act=leave]").click()
            pg.wait_for_selector("#gsvg, .chart", timeout=8000)

            # 5. 断网时问
            mode["v"] = "offline"
            open_star("染色体")
            ta = pg.locator("#notepane .askpanel textarea"); ta.fill("断网时问一句")
            pg.locator("#notepane [data-askgo]").click()
            pg.wait_for_selector("#notepane .qa-notice", timeout=8000)
            note = pg.locator("#notepane .qa-notice").inner_text()
            check("断网时提示「问题先存着……」", "问题先存着" in note, note)
            pg.screenshot(path=f"{SHOTS}/ipad-offline.png")
            mode["v"] = "ok"
            pg.click('.ribbon a[data-view="signals"]'); pg.wait_for_selector(".signals [data-retry]", timeout=8000)
            before = pg.locator(".signals .qa").count()
            pg.locator(".signals [data-retry]").first.click()
            pg.wait_for_function("() => [...document.querySelectorAll('.signals .qa-a')].some(e => e.textContent.includes('答：断网时问一句'))", timeout=8000)
            check("再问一次：补上回答，问题没有变成两条", pg.locator(".signals .qa").count() == before and pg.locator(".signals [data-retry]").count() == 0)

            # 审查第 3、8 条：孩子的问题在等回答时进家长页：试问台回 busy；回答到了，问答记录不用重进就更新
            mode["v"] = "hold"
            open_star("染色体")
            pg.locator("#notepane .askpanel textarea").fill("等的时候家长也问")
            pg.locator("#notepane [data-askgo]").click()
            pg.wait_for_function("() => document.querySelector('#notepane .qa-a.thinking')", timeout=8000)
            pg.click('.ribbon a[data-view="parent"]')
            pg.wait_for_selector("#qaRecords .qa", timeout=8000)
            check("回答没到时，问答记录写着「还没回答」",
                  "还没回答" in pg.locator("#qaRecords .qa").filter(has_text="等的时候家长也问").inner_text())
            pg.select_option("#aiStar", label=pg.locator("#aiStar option").filter(has_text="染色体").first.inner_text())
            pg.fill("#aiQuestion", "家长试问")
            pg.click("#aiAsk")
            pg.wait_for_function("() => document.querySelector('#aiTrialStatus').textContent.includes('上一个问题还在等回答')", timeout=8000)
            check("试问台和孩子共用一个入口：孩子在等时家长试问回 busy", len(held) == 1, f"发出去 {len(held)} 个请求")
            mode["v"] = "ok"
            for r in held:
                answer(r)
            held.clear()
            pg.wait_for_function("() => [...document.querySelectorAll('#qaRecords .qa-a')].some(e => e.textContent.includes('答：等的时候家长也问'))", timeout=8000)
            check("回答到了，问答记录不用重进就更新", True)

            # 6. 家长页删掉第一轮（另开一个只读窗口停在信号站，看它跟着更新）
            ro2 = ctx.new_page()
            ro2.goto(URL + "#signals")
            ro2.wait_for_selector(".signals .sig-group", timeout=15000)
            check("只读窗口的信号站能看到要删的那一轮", "为什么我的眼睛像妈妈" in ro2.locator(".signals").inner_text())
            pg.click('.ribbon a[data-view="parent"]')
            pg.wait_for_selector("#qaRecords", timeout=8000)
            pg.locator("#qaRecords").scroll_into_view_if_needed()
            pg.screenshot(path=f"{SHOTS}/ipad-parent-records.png")
            row = pg.locator("#qaRecords .qa").filter(has_text="为什么我的眼睛像妈妈")
            row.locator("[data-del]").click()
            pg.locator("#qaRecords [data-delyes]").scroll_into_view_if_needed()
            pg.screenshot(path=f"{SHOTS}/ipad-parent-confirm.png")
            pg.locator("#qaRecords [data-delyes]").click()
            pg.wait_for_function("() => ![...document.querySelectorAll('#qaRecords .qa-q')].some(e => e.textContent.includes('为什么我的眼睛像妈妈'))", timeout=8000)
            check("家长页删除后列表里没有它", True)
            ro2.wait_for_function("() => !document.querySelector('.signals').textContent.includes('为什么我的眼睛像妈妈')", timeout=8000)
            check("审查第 1 条：别的窗口的信号站也跟着去掉被删的", True)
            ro2.close()
            pg.click('.ribbon a[data-view="signals"]'); pg.wait_for_selector(".signals", timeout=8000)
            check("信号站不再显示被删的", "为什么我的眼睛像妈妈" not in pg.locator(".signals").inner_text())
            open_star("染色体")
            ask_on_star("那眼睛的颜色呢？")
            hist = " ".join(m["content"] for m in sent[-1]["messages"])
            check("再问时 history 不提被删的那一轮", "为什么我的眼睛像妈妈" not in hist and "那为什么我的头发不像她" in hist)
            texts = pg.evaluate("""async () => { const { openStore } = await import('/app/store.js'); const s = await openStore({}); const snap = await s.snapshot(); s.close();
                return snap.texts.map(t => t.text); }""")
            check("被删的问题和回答文字都不在设备上", not any("为什么我的眼睛像妈妈" in t or t.startswith("答：为什么我的眼睛像") for t in texts))

            # 7. 第二个窗口：只读，提问置灰
            ro = ctx.new_page(); ro.goto(URL + "#chart"); ro.wait_for_selector("#gsvg, .chart", timeout=15000)
            if not ro.locator("#explorer [data-treeq]").is_visible(): ro.locator('.ribbon [data-act="search"]').click()
            ro.fill("#explorer [data-treeq]", "染色体"); ro.locator("#explorer [data-node]").filter(has_text="染色体").first.click()
            ro.wait_for_selector("#notepane .askpanel textarea", timeout=8000)
            check("只读窗口：输入框置灰、写着「请在正在用的那个窗口里问」",
                  ro.locator("#notepane .askpanel textarea").is_disabled() and "请在正在用的那个窗口里问" in ro.locator("#notepane .askpanel").inner_text())
            ro.screenshot(path=f"{SHOTS}/ipad-readonly.png")
            ro.close()

            # 截图：手机、电脑，浅色和深色
            for w, h, tag in [(390, 844, "phone"), (1280, 860, "desktop")]:
                pg.set_viewport_size({"width": w, "height": h})
                for theme in ["light", "dark"]:
                    pg.evaluate("t => { document.documentElement.dataset.theme = t; }", theme)
                    pg.goto(URL + "#chart"); pg.wait_for_selector("#gsvg, .chart", timeout=15000)
                    pg.evaluate("t => { document.documentElement.dataset.theme = t; }", theme)
                    pick_if_asked(pg)
                    pg.wait_for_timeout(300)
                    if not pg.locator("#notepane .askpanel").is_visible():
                        if tag == "phone":
                            pg.locator('.bottomnav [data-act="drawer"]').click(timeout=5000)
                            pg.fill("#drawer [data-treeq]", "染色体"); pg.locator("#drawer [data-node]").filter(has_text="染色体").first.click()
                        else:
                            open_star("染色体")
                    pg.wait_for_selector("#notepane .askpanel", timeout=8000)
                    pg.locator("#notepane .askpanel").scroll_into_view_if_needed()
                    pg.wait_for_timeout(500)
                    pg.screenshot(path=f"{SHOTS}/{tag}-{theme}-note.png")
                    pg.goto(URL + "#signals"); pg.wait_for_selector(".signals .sig-group", timeout=8000)
                    pg.evaluate("t => { document.documentElement.dataset.theme = t; }", theme)
                    pg.wait_for_timeout(300)
                    pg.screenshot(path=f"{SHOTS}/{tag}-{theme}-signals.png")
            check("界面上没有「学习」二字", "学习" not in pg.locator("body").inner_text())
            # 已知的两条：故意模拟的断网；冻结的 kit/2 模块在沙箱里自动聚焦输入框（原来就有）
            known = ("ERR_INTERNET_DISCONNECTED", "focus-without-user-activation")
            left = [e for e in errs if not any(k in e for k in known)]
            check("页面没有别的报错", not left, "; ".join(left[:3]))
            b.close()


        bad = [f"{n}（{d}）" for n, ok, d in results if not ok]
        self.assertEqual(bad, [], "走查没过的步骤")
        self.assertGreaterEqual(len(results), 20)


if __name__ == "__main__":
    unittest.main()

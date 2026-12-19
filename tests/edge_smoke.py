#!/usr/bin/env python3
"""在隔离的 Edge 用户目录中加载扩展，验证真实浏览器内的核心流程。

覆盖：设置页、保存/弹窗、后台词典、请求模板、悬停/划词的来源回退、
修饰键悬停、卡片样式，以及两种模式下的卡片内容。

用法:
  python tests/edge_smoke.py
  python tests/edge_smoke.py --screenshots
"""

from __future__ import annotations

import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import websocket


ROOT = Path(__file__).resolve().parents[1]
EDGE_CANDIDATES = [
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
]


ARTICLE_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>QT Smoke Article</title>
<style>
  body { margin: 42px 48px; max-width: 900px; font: 23px/1.9 Georgia, serif; color: #282a2b; background: #fbfaf6; }
  h1 { font-size: 30px; margin-bottom: 24px; }
  p { margin: 0 0 22px; }
</style></head>
<body><article>
  <h1>A short article for the smoke test</h1>
  <p id="p1">The committee decided to abandon the proposal after the river bank flooded.</p>
  <p id="p2">A quick brown fox jumps over the lazy dog.</p>
  <p id="p3">Good tools should stay out of the way while reading.</p>
</article></body></html>"""


class MockState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.ai_calls: list[dict] = []
        self.website_calls: list[str] = []

    def snapshot_ai(self) -> list[dict]:
        with self.lock:
            return list(self.ai_calls)

    def snapshot_website(self) -> list[str]:
        with self.lock:
            return list(self.website_calls)


def make_handler(state: MockState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def send_json(self, code: int, payload: object) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/article":
                raw = ARTICLE_HTML.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            if parsed.path == "/website":
                query = urllib.parse.parse_qs(parsed.query).get("q", [""])[0]
                with state.lock:
                    state.website_calls.append(query)
                if query == "FAILME":
                    self.send_json(502, {"error": {"message": "mock website failure"}})
                else:
                    self.send_json(200, {"result": "网站译文：" + query})
                return
            self.send_json(404, {"error": "not found"})

        def do_POST(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/v1/chat/completions":
                self.send_json(404, {"error": "not found"})
                return
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            messages = body.get("messages", [])
            system = messages[0].get("content", "") if messages else ""
            user = messages[1].get("content", "") if len(messages) > 1 else ""
            target_match = re.search(r"<target>(.*?)</target>", user, re.S)
            target = target_match.group(1) if target_match else ""
            context_match = re.search(r"<context>(.*?)</context>", user, re.S)
            context = context_match.group(1) if context_match else ""
            if "最贴切简体中文释义" in system:
                reply = f"语境义：{target}（本句）"
                kind = "readingWord"
            elif "完整翻译" in system:
                reply = f"AI选区：{target}"
                kind = "selection"
            elif "词典助手" in system:
                reply = f"AI学术：{target}\nvt. 测试义"
                kind = "academicWord"
            else:
                reply = "未知测试请求"
                kind = "other"
            with state.lock:
                state.ai_calls.append({
                    "kind": kind,
                    "target": target,
                    "context": context,
                    "model": body.get("model"),
                    "auth": self.headers.get("Authorization", ""),
                })
            self.send_json(200, {
                "id": "mock-chatcmpl-1",
                "object": "chat.completion",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
            })

    return Handler


class CDP:
    def __init__(self, ws_url: str, timeout: float = 15):
        self.ws = websocket.create_connection(ws_url, timeout=timeout, suppress_origin=True)
        self.next_id = 0

    def call(self, method: str, params: dict | None = None, timeout: float = 30):
        self.next_id += 1
        call_id = self.next_id
        self.ws.send(json.dumps({"id": call_id, "method": method, "params": params or {}}))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                message = json.loads(self.ws.recv())
            except websocket.WebSocketTimeoutException:
                continue
            if message.get("id") != call_id:
                continue
            if "error" in message:
                raise RuntimeError(f"CDP {method} failed: {message['error']}")
            return message.get("result", {})
        raise TimeoutError(f"CDP {method} timed out")

    def eval(self, expression: str, timeout: float = 30):
        result = self.call("Runtime.evaluate", {
            "expression": expression,
            "awaitPromise": True,
            "returnByValue": True,
            "userGesture": True,
        }, timeout=timeout)
        if "exceptionDetails" in result:
            raise RuntimeError("JS exception: " + json.dumps(result["exceptionDetails"], ensure_ascii=False)[:2000])
        return result.get("result", {}).get("value")

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


def http_json(url: str, method: str = "GET"):
    request = urllib.request.Request(url, method=method)
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for(description: str, fn, timeout: float = 10, interval: float = 0.08):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = fn()
            if value:
                return value
        except Exception as error:  # 页面切换/上下文重建时允许短暂失败
            last_error = error
        time.sleep(interval)
    raise AssertionError(f"等待超时：{description}" + (f"（最后错误：{last_error}）" if last_error else ""))


def wait_ready(cdp: CDP, timeout: float = 10):
    wait_for("页面 readyState=complete", lambda: cdp.eval("document.readyState") == "complete", timeout=timeout)


def js_literal(value) -> str:
    return json.dumps(value, ensure_ascii=False)


def new_tab(port: int, url: str = "about:blank") -> tuple[str, CDP]:
    info = http_json(f"http://127.0.0.1:{port}/json/new?about:blank", "PUT")
    cdp = CDP(info["webSocketDebuggerUrl"])
    cdp.call("Page.enable")
    cdp.call("Runtime.enable")
    cdp.call("Page.navigate", {"url": url})
    return info["id"], cdp


def set_viewport(cdp: CDP, width: int, height: int) -> None:
    cdp.call("Emulation.setDeviceMetricsOverride", {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False})


def deep_merge(base: dict, patch: dict) -> dict:
    result = dict(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def get_settings(opts: CDP) -> dict:
    return opts.eval(f"(async () => (await chrome.storage.local.get(QT_STORAGE_KEY))[QT_STORAGE_KEY])()")


def patch_settings(opts: CDP, patch: dict) -> dict:
    current = get_settings(opts)
    merged = deep_merge(current, patch)
    opts.eval(
        "(async () => { await chrome.storage.local.set({ [QT_STORAGE_KEY]: "
        + js_literal(merged) + " }); return true; })()"
    )
    return merged


CARD_STATE_JS = """(() => {
  const host = document.getElementById('qt-translate-host');
  if (!host) return null;
  const sr = host.shadowRoot;
  const card = sr.getElementById('qt-card');
  const cs = getComputedStyle(card);
  return {
    hidden: card.hidden,
    text: sr.getElementById('qt-text').textContent,
    term: sr.getElementById('qt-term').textContent,
    termHidden: sr.getElementById('qt-term').hidden,
    loading: sr.getElementById('qt-text').classList.contains('qt-loading'),
    background: cs.backgroundColor,
    color: cs.color,
    borderWidth: cs.borderTopWidth,
    borderColor: cs.borderTopColor,
    borderRadius: cs.borderRadius,
    fontSize: cs.fontSize,
    fontFamily: cs.fontFamily,
    fontWeight: cs.fontWeight,
    lineHeight: cs.lineHeight,
    padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join(' '),
    minWidth: cs.minWidth,
    whiteSpace: cs.whiteSpace
  };
})()"""


def word_center(page: CDP, selector: str, word: str) -> dict:
    return page.eval(
        "(() => { const el = document.querySelector(" + js_literal(selector) + ");"
        " const node = el.firstChild; const text = node.nodeValue;"
        " const at = text.indexOf(" + js_literal(word) + "); if (at < 0) throw new Error('word not found');"
        " const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + "
        + str(len(word)) + "); const rect = range.getBoundingClientRect();"
        " return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, right: rect.right, bottom: rect.bottom }; })()"
    )


def move_mouse(page: CDP, x: float, y: float, modifiers: int = 0) -> None:
    page.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "modifiers": modifiers, "button": "none", "buttons": 0, "pointerType": "mouse"})


def wait_card(page: CDP, timeout: float = 8) -> dict:
    def get_ready():
        state = page.eval(CARD_STATE_JS)
        if state and not state["hidden"] and not state["loading"]:
            return state
        return None
    return wait_for("翻译卡片显示最终结果", get_ready, timeout=timeout)


def wait_hidden(page: CDP, timeout: float = 5) -> None:
    wait_for("翻译卡片隐藏", lambda: (lambda s: bool(s and s["hidden"]))(page.eval(CARD_STATE_JS)), timeout=timeout)


def assert_contains(actual: str, expected: str, context: str) -> None:
    if expected not in (actual or ""):
        raise AssertionError(f"{context}：期望包含 {expected!r}，实际为 {actual!r}")


def trigger_selection(page: CDP, selector: str, start: int, end: int) -> None:
    page.eval(
        "(() => { const p = document.querySelector(" + js_literal(selector) + "); const t = p.firstChild;"
        " const r = document.createRange(); r.setStart(t, " + str(start) + "); r.setEnd(t, " + str(end) + ");"
        " const s = getSelection(); s.removeAllRanges(); s.addRange(r);"
        " const b = r.getBoundingClientRect();"
        " window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, clientX: b.left + 1, clientY: b.top + 2 }));"
        " window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window, button: 0, clientX: b.right - 1, clientY: b.bottom - 2 }));"
        " return s.toString(); })()"
    )


def click_blank(page: CDP) -> None:
    # 合成点击没有浏览器默认的“折叠选区”行为，测试里显式模拟。
    page.eval("getSelection().removeAllRanges(); window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, view: window, button: 0, clientX: 2, clientY: 2 })); window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, view: window, button: 0, clientX: 2, clientY: 2 }));")
    time.sleep(0.08)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots", action="store_true")
    parser.add_argument("--keep-profile", action="store_true")
    args = parser.parse_args()

    edge = next((path for path in EDGE_CANDIDATES if path.exists()), None)
    if not edge:
        print("找不到 Edge。")
        return 2
    extension_dir = ROOT / "extension"
    state = MockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    mock = f"http://127.0.0.1:{server.server_address[1]}"

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        debug_port = sock.getsockname()[1]
    profile = tempfile.mkdtemp(prefix="qt-edge-smoke-")
    log_path = Path(tempfile.gettempdir()) / "qt-edge-smoke.log"
    log_handle = log_path.open("w", encoding="utf-8")
    args_edge = [
        str(edge), "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--window-size=1100,900",
        f"--user-data-dir={profile}", f"--remote-debugging-port={debug_port}",
        f"--disable-extensions-except={extension_dir}", f"--load-extension={extension_dir}", "about:blank",
    ]
    process = subprocess.Popen(args_edge, stdout=log_handle, stderr=log_handle)
    opened: list[CDP] = []
    try:
        targets = wait_for(
            "Edge 调试端口",
            lambda: http_json(f"http://127.0.0.1:{debug_port}/json/list") or None,
            timeout=20,
        )
        ext_id = None
        for target in targets:
            if target.get("type") != "service_worker" or not str(target.get("url", "")).startswith("chrome-extension://"):
                continue
            if not str(target.get("url", "")).endswith("/background.js"):
                continue
            try:
                probe = CDP(target["webSocketDebuggerUrl"])
                name = probe.eval("chrome.runtime.getManifest().name")
                probe.close()
                if name == "轻译":
                    ext_id = urllib.parse.urlparse(target["url"]).hostname
                    break
            except Exception:
                continue
        assert ext_id, "Edge 中找不到已加载的轻译扩展（service worker）"
        print(f"扩展已加载：{ext_id} · Edge {process.pid} · mock {mock}")

        _, opts = new_tab(debug_port, f"chrome-extension://{ext_id}/options.html")
        opened.append(opts)
        set_viewport(opts, 1100, 900)
        wait_ready(opts)
        wait_for("设置页字典信息", lambda: "770,238" in opts.eval("document.getElementById('dictInfo').textContent"))
        dict_text = opts.eval("document.getElementById('dictInfo').textContent")
        assert_contains(dict_text, "770,238", "词典信息")
        order_titles = opts.eval("Array.from(document.querySelectorAll('#orderList .order-copy strong')).map(el => el.textContent)")
        assert order_titles == ["本地词典", "网站直翻", "AI 翻译"], order_titles
        print("设置页读取本地词典与默认顺序：通过")

        # 通过设置页真实表单添加并测试网站源，再配置和测试 AI。
        opts.eval("document.getElementById('addWebsite').click()")
        opts.eval(
            "(() => { const card = document.querySelector('.provider-card'); if (!card) throw new Error('no card');"
            " const set = (field, value) => { const el = card.querySelector('[data-field=\"' + field + '\"]'); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };"
            " set('name', '本地测试网站源'); set('url', " + js_literal(mock + "/website?q={text}") + "); set('responsePath', 'result'); return true; })()"
        )
        opts.eval("document.querySelector('.provider-card [data-act=\"test\"]').click()")
        website_test = wait_for("网站源测试成功", lambda: (lambda t: t if "测试成功" in t else None)(opts.eval("document.querySelector('.provider-card .test-result').textContent")), timeout=12)
        assert_contains(website_test, "网站译文：Knowledge is power.", "网站源测试结果")
        print("设置页网站源测试：通过 ·", website_test)

        opts.eval(
            "(() => { const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };"
            " set('aiEndpoint', " + js_literal(mock + "/v1") + "); set('aiModel', 'mock-model'); set('aiKey', 'test-key'); return true; })()"
        )
        opts.eval("document.getElementById('testAI').click()")
        ai_test = wait_for("AI 测试成功", lambda: (lambda t: t if "AI 可用" in t else None)(opts.eval("document.getElementById('aiTestResult').textContent")), timeout=12)
        assert_contains(ai_test, "语境义：abandon（本句）", "AI 测试结果")
        opts.eval("document.getElementById('saveBottom').click()")
        wait_for("设置保存提示", lambda: "已保存" in opts.eval("document.getElementById('toast').textContent"))
        saved = get_settings(opts)
        assert saved["sources"]["ai"]["model"] == "mock-model", saved["sources"]["ai"]
        assert saved["sources"]["websites"][0]["responsePath"] == "result"
        assert saved["sources"]["ai"]["apiKey"] == "test-key"
        print("设置页保存：通过 · AI 测试：", ai_test)

        # 弹窗：切换模式应写回设置。
        _, popup = new_tab(debug_port, f"chrome-extension://{ext_id}/popup.html")
        opened.append(popup)
        wait_ready(popup)
        wait_for("弹窗渲染", lambda: len(popup.eval("document.getElementById('routeHover')?.textContent || ''")) > 0)
        popup.eval("document.querySelector('input[name=\"mode\"][value=\"academic\"]').click()")
        wait_for("弹窗切换为学术模式", lambda: get_settings(opts)["mode"] == "academic")
        assert "本地" in popup.eval("document.getElementById('routeHover').textContent")
        popup.eval("document.querySelector('input[name=\"mode\"][value=\"reading\"]').click()")
        wait_for("弹窗切回阅读模式", lambda: get_settings(opts)["mode"] == "reading")
        print("弹窗模式切换：通过")
        popup.close()

        # 主流程测试页。
        _, page = new_tab(debug_port, mock + "/article")
        opened.append(page)
        set_viewport(page, 1100, 800)
        wait_ready(page)
        wait_for("内容脚本注入", lambda: page.eval("Boolean(document.getElementById('qt-translate-host')?.shadowRoot)"))
        patch_settings(opts, {"hover": {"delayMs": 50, "trigger": "always", "enabled": True}})
        time.sleep(0.15)
        point = word_center(page, "#p1", "abandon")

        ai_before = len(state.snapshot_ai())
        move_mouse(page, point["x"], point["y"])
        card = wait_card(page)
        assert card["text"] == "语境义：abandon（本句）", card
        assert card["termHidden"] is True, card
        assert len(state.snapshot_ai()) == ai_before + 1
        print("阅读模式悬停单词：通过 ·", card["text"])
        if args.screenshots:
            shots = ROOT / "tests" / "_screenshots"
            shots.mkdir(parents=True, exist_ok=True)
            shot = page.call("Page.captureScreenshot", {"format": "png"})
            (shots / "reading-card.png").write_bytes(base64.b64decode(shot["data"]))
        move_mouse(page, 3, 3)
        wait_hidden(page)

        # 学术悬停：本地命中，不调用 AI。
        patch_settings(opts, {"mode": "academic"})
        time.sleep(0.15)
        ai_before = len(state.snapshot_ai())
        move_mouse(page, point["x"], point["y"])
        card = wait_card(page)
        assert card["term"] == "abandon", card
        assert_contains(card["text"], "vt. 放弃", "本地词典学术卡片")
        assert card["termHidden"] is False
        assert len(state.snapshot_ai()) == ai_before, "本地命中时不应调用 AI"
        print("学术模式悬停单词（本地优先）：通过 ·", card["text"].splitlines()[0])
        move_mouse(page, 3, 3)
        wait_hidden(page)

        # 全局顺序改成网站优先：学术悬停不再命中本地，而是先尝试网站。
        patch_settings(opts, {"sourceOrder": ["website", "local", "ai"]})
        time.sleep(0.15)
        ai_before = len(state.snapshot_ai())
        move_mouse(page, point["x"], point["y"])
        card = wait_card(page)
        assert card["text"] == "网站译文：abandon", card
        assert card["term"] == "abandon"
        assert len(state.snapshot_ai()) == ai_before
        print("来源优先级改为网站优先：通过 ·", card["text"])
        move_mouse(page, 3, 3)
        wait_hidden(page)

        # 明确允许 AI 且把 AI 调到最前，才成为学术悬停来源。
        patch_settings(opts, {"sourceOrder": ["ai", "website", "local"], "aiFor": {"academicWord": True}})
        time.sleep(0.15)
        ai_before = len(state.snapshot_ai())
        move_mouse(page, point["x"], point["y"])
        card = wait_card(page)
        assert card["text"].startswith("AI学术：abandon"), card
        assert len(state.snapshot_ai()) == ai_before + 1
        print("AI 仅显式启用且按新顺序参与：通过 ·", card["text"].replace("\n", " / "))
        move_mouse(page, 3, 3)
        wait_hidden(page)

        # 阅读划词默认只走网站，不用 AI。
        patch_settings(opts, {
            "mode": "reading", "sourceOrder": ["local", "website", "ai"],
            "aiFor": {"academicWord": False, "academicSelection": False, "readingSelection": False},
        })
        time.sleep(0.15)
        click_blank(page)
        ai_before = len(state.snapshot_ai())
        website_before = len(state.snapshot_website())
        trigger_selection(page, "#p2", 2, 17)
        card = wait_card(page)
        assert card["text"] == "网站译文：quick brown fox", card
        assert card["termHidden"] is True
        assert len(state.snapshot_ai()) == ai_before
        assert len(state.snapshot_website()) == website_before + 1
        print("阅读模式划词（网站直翻，不调用 AI）：通过 ·", card["text"])
        click_blank(page)

        # 给阅读划词显式开启 AI 并排在前面，AI 返回整个选区译文。
        patch_settings(opts, {"sourceOrder": ["ai", "website", "local"], "aiFor": {"readingSelection": True}})
        time.sleep(0.15)
        ai_before = len(state.snapshot_ai())
        trigger_selection(page, "#p2", 2, 17)
        card = wait_card(page)
        assert card["text"] == "AI选区：quick brown fox", card
        assert len(state.snapshot_ai()) == ai_before + 1
        last_ai = state.snapshot_ai()[-1]
        assert_contains(last_ai["context"], "A quick brown fox jumps over the lazy dog.", "AI 划词携带的上下文")
        print("阅读模式划词（显式启用 AI）：通过 ·", card["text"])
        click_blank(page)

        # 学术模式划选也显示整个选区。
        patch_settings(opts, {"mode": "academic", "sourceOrder": ["website", "local", "ai"], "aiFor": {"readingSelection": False, "academicSelection": False}})
        time.sleep(0.15)
        trigger_selection(page, "#p2", 18, 28)
        card = wait_card(page)
        assert card["text"] == "网站译文：jumps over", card
        assert card["termHidden"] is True
        print("学术模式划选句子片段：通过 ·", card["text"])
        click_blank(page)

        # 恢复阅读模式，测试修饰键悬停。
        patch_settings(opts, {
            "mode": "reading", "sourceOrder": ["local", "website", "ai"],
            "hover": {"trigger": "modifier", "modifier": "ctrl", "delayMs": 0},
        })
        time.sleep(0.15)
        click_blank(page)
        jumps = word_center(page, "#p2", "jumps")
        ai_before = len(state.snapshot_ai())
        move_mouse(page, jumps["x"], jumps["y"], modifiers=0)
        time.sleep(0.25)
        state_now = page.eval(CARD_STATE_JS)
        assert state_now["hidden"] is True, "未按修饰键不应出现卡片"
        assert len(state.snapshot_ai()) == ai_before
        move_mouse(page, jumps["x"], jumps["y"], modifiers=2)  # CDP: Alt=1, Ctrl=2, Meta=4, Shift=8
        card = wait_card(page)
        assert card["text"] == "语境义：jumps（本句）", card
        assert len(state.snapshot_ai()) == ai_before + 1
        move_mouse(page, jumps["x"], jumps["y"], modifiers=0)
        wait_hidden(page, timeout=2)
        print("按住 Ctrl 才悬停、松开隐藏：通过")

        # 外观设置即时生效并限制在指定属性上。
        patch_settings(opts, {
            "hover": {"trigger": "always", "delayMs": 0},
            "style": {
                "backgroundColor": "#123456", "backgroundOpacity": 0.5, "textColor": "#fedcba",
                "borderColor": "#abcdef", "borderWidth": 3, "fontSize": 22,
            },
        })
        time.sleep(0.2)
        move_mouse(page, point["x"], point["y"])
        card = wait_card(page)
        assert card["background"] == "rgba(18, 52, 86, 0.5)", card
        assert card["color"] == "rgb(254, 220, 186)", card
        assert card["borderWidth"] == "3px", card
        assert card["borderColor"] == "rgb(171, 205, 239)", card
        assert card["fontSize"] == "22px", card
        assert card["borderRadius"] == "10px", card
        assert_contains(card["fontFamily"], "Times New Roman", "西文字体")
        assert "SimSun" in card["fontFamily"] or "宋体" in card["fontFamily"], card["fontFamily"]
        print("外观设置即时生效：通过 ·", card["background"], card["fontSize"], card["borderRadius"])

        # 回归：设置页预览必须与实际卡片使用同一套视觉尺寸，不能因 HTML 空白或不同的 padding/最小宽度而走样。
        reading_actual = card
        move_mouse(page, 3, 3)
        wait_hidden(page)
        patch_settings(opts, {"mode": "academic"})
        time.sleep(0.15)
        move_mouse(page, point["x"], point["y"])
        academic_actual = wait_card(page)
        assert academic_actual["term"] == "abandon"
        opts.call("Page.bringToFront")
        time.sleep(0.2)
        opts.eval(
            "(() => { const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };"
            " set('styleBgColor', '#123456'); set('styleOpacity', '50'); set('styleTextColor', '#fedcba');"
            " set('styleBorderColor', '#abcdef'); set('styleBorderWidth', '3'); set('styleFontSize', '22'); return true; })()"
        )
        preview = opts.eval(
            "(() => { const read = (id) => { const card = document.getElementById(id); const cs = getComputedStyle(card);"
            " return { background: cs.backgroundColor, color: cs.color, borderWidth: cs.borderTopWidth, borderColor: cs.borderTopColor,"
            " borderRadius: cs.borderRadius, fontSize: cs.fontSize, fontFamily: cs.fontFamily, fontWeight: cs.fontWeight,"
            " lineHeight: cs.lineHeight, padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join(' '),"
            " minWidth: cs.minWidth, whiteSpace: cs.whiteSpace, width: card.getBoundingClientRect().width,"
            " blankTextNodes: Array.from(card.childNodes).filter(n => n.nodeType === 3 && !n.textContent.trim()).length }; };"
            " return { reading: read('previewReading'), academic: read('previewAcademic') }; })()"
        )
        shared_props = ["background", "color", "borderWidth", "borderColor", "borderRadius", "fontSize", "fontFamily", "fontWeight", "lineHeight", "padding", "whiteSpace"]
        for prop in shared_props:
            assert preview["reading"][prop] == reading_actual[prop], f"阅读预览 {prop}: {preview['reading'][prop]!r} != {reading_actual[prop]!r}"
            assert preview["academic"][prop] == academic_actual[prop], f"学术预览 {prop}: {preview['academic'][prop]!r} != {academic_actual[prop]!r}"
        assert preview["reading"]["blankTextNodes"] == 0
        assert preview["academic"]["blankTextNodes"] == 0, "学术预览含被 pre-wrap 放大的空白文本节点"
        assert preview["academic"]["width"] >= 250, preview["academic"]
        assert academic_actual["minWidth"] == "250px"
        print("预览与实际卡片样式一致（含边框、内边距、最小宽度、空白文本隔离）：通过")

        if args.screenshots:
            opts.call("Page.bringToFront")
            time.sleep(0.25)
            opts.eval("window.scrollTo(0, 0)")
            metrics = opts.call("Page.getLayoutMetrics")
            width = metrics["cssContentSize"]["width"]
            height = metrics["cssContentSize"]["height"]
            shot = opts.call("Page.captureScreenshot", {
                "format": "png",
                "captureBeyondViewport": True,
                "clip": {"x": 0, "y": 0, "width": width, "height": height, "scale": 1},
            })
            shots = ROOT / "tests" / "_screenshots"
            shots.mkdir(parents=True, exist_ok=True)
            (shots / "settings.png").write_bytes(base64.b64decode(shot["data"]))
            print("截图已保存到", shots)

        print(json.dumps({
            "ok": True,
            "aiCalls": len(state.snapshot_ai()),
            "websiteCalls": len(state.snapshot_website()),
        }, ensure_ascii=False))
        return 0
    finally:
        for cdp in opened:
            cdp.close()
        server.shutdown()
        server.server_close()
        try:
            process.terminate()
            process.wait(timeout=8)
        except Exception:
            process.kill()
        log_handle.close()
        if not args.keep_profile:
            shutil.rmtree(profile, ignore_errors=True)
        else:
            print("保留测试 profile:", profile)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as failure:
        print("SMOKE FAILED:", failure)
        raise

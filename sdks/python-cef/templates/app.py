# -*- coding: utf-8 -*-
"""
Codock Python + CEF Desktop Starter Application.

Runs a native Chromium Embedded Framework (cefpython3) desktop window,
or off-screen headless verification mode when `--headless` / `CODOCK_HEADLESS=1` is set.
"""
import base64
import json
import os
import sys

from ui_generated import build_codock_cef_spec, build_codock_html


def make_data_uri(html_str):
    encoded = base64.b64encode(html_str.encode("utf-8")).decode("ascii")
    return "data:text/html;charset=utf-8;base64," + encoded


class HeadlessLoadHandler(object):
    def __init__(self, state):
        self.state = state

    def OnLoadingStateChange(self, browser, is_loading, **_kwargs):
        if not is_loading and not self.state["done"]:
            self.state["loaded"] = True

    def OnLoadError(self, browser, frame, error_code, error_text_out, failed_url):
        self.state["error"] = "LoadError {}: {}".format(error_code, failed_url)


class HeadlessDisplayHandler(object):
    def __init__(self, state, cef_mod):
        self.state = state
        self.cef = cef_mod

    def OnConsoleMessage(self, browser, message, **_kwargs):
        print("[CEF_CONSOLE] {}".format(message), flush=True)
        if "[CEF_JS_DOM]" in message:
            self.state["dom_text"] = message.split("[CEF_JS_DOM]", 1)[1].strip()
            self.state["done"] = True
            browser.CloseBrowser(True)
            self.cef.QuitMessageLoop()
        return True


class HeadlessRenderHandler(object):
    def GetViewRect(self, rect_out, **_kwargs):
        rect_out.extend([0, 0, 800, 600])
        return True

    def OnPaint(self, browser, element_type, paint_buffer, **_kwargs):
        pass


def run_cef(headless=False):
    from cefpython3 import cefpython as cef

    spec = build_codock_cef_spec()
    for msg in spec.get("logs", []):
        print("[PYTHON_LOG] {}".format(msg), flush=True)

    html_doc = build_codock_html(spec)
    data_url = make_data_uri(html_doc)
    ver = cef.GetVersion()
    print("[CEF_RUNTIME] cef={} chrome={}".format(ver.get("cef_version"), ver.get("chrome_version")), flush=True)

    sys.excepthook = cef.ExceptHook
    settings = {
        "windowless_rendering_enabled": bool(headless),
    }
    switches = {
        "disable-gpu": "",
        "disable-gpu-compositing": "",
        "no-sandbox": "",
    }
    cef.Initialize(settings=settings, switches=switches)

    if headless:
        state = {"loaded": False, "done": False, "dom_text": "", "error": None}
        window_info = cef.WindowInfo()
        window_info.SetAsOffscreen(0)
        browser = cef.CreateBrowserSync(
            window_info=window_info,
            url=data_url,
            window_title=spec["window_title"],
        )
        browser.SetClientHandler(HeadlessLoadHandler(state))
        browser.SetClientHandler(HeadlessDisplayHandler(state, cef))
        browser.SetClientHandler(HeadlessRenderHandler())
        browser.SendFocusEvent(True)
        browser.WasResized()
        cef.MessageLoop()
        del browser
        cef.Shutdown()
        print("[PYTHON_CEF_RESULT] {}".format(json.dumps(state, ensure_ascii=False)), flush=True)
        return 0 if state["dom_text"] == "Hello, Codock!" else 2
    else:
        cef.CreateBrowserSync(url=data_url, window_title=spec["window_title"])
        cef.MessageLoop()
        cef.Shutdown()
        return 0


def main():
    headless = ("--headless" in sys.argv) or (os.environ.get("CODOCK_HEADLESS") == "1")
    code = run_cef(headless=headless)
    sys.exit(code)


if __name__ == "__main__":
    main()

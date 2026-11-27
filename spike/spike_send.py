# -*- coding: utf-8 -*-
"""P0 门槛二：发送通道验证（发文件传输助手 + DB 回读 + 抢前台判定）

前置：微信 4.x 已登录小号，窗口可响应（未最小化到不响应状态）。
用法：
    python spike_send.py [--text 内容]
产出：WxResponse 全量 + 是否抢前台 + 发送时延；exit 0=成功。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

try:
    os.system("chcp 65001 >nul 2>&1")
except Exception:
    pass
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

import win32gui
from wechatauto import quick_send


def fg() -> str:
    try:
        h = win32gui.GetForegroundWindow()
        return f"hwnd={h} title={win32gui.GetWindowText(h)!r}"
    except Exception as e:
        return f"<error {e}>"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", default=None, help="消息内容（默认带时间戳）")
    args = ap.parse_args()
    text = args.text or f"[spike-gate2] {time.strftime('%Y-%m-%d %H:%M:%S')}"

    before = fg()
    print(f"[1/3] 前台窗口（发送前）: {before}")
    print(f"[2/3] quick_send → 文件传输助手（verify=True DB 回读）: {text!r}")
    t0 = time.time()
    r = quick_send(text, "文件传输助手", verify=True)
    elapsed = round(time.time() - t0, 1)
    after = fg()

    d = r.to_dict() if hasattr(r, "to_dict") else dict(r)
    print(f"[3/3] 响应（{elapsed}s）: {json.dumps(d, ensure_ascii=False, default=str)}")
    print(f"      前台窗口（发送后）: {after}")
    stole = before != after
    print(f"      抢前台: {'是（发送需要激活微信窗口）' if stole else '否（零焦点通道）'}")

    summary = {
        "gate": "send-verify",
        "ok": bool(r.is_success),
        "seconds": elapsed,
        "stole_foreground": stole,
        "response": d,
    }
    print("SUMMARY: " + json.dumps(summary, ensure_ascii=False, default=str))
    return 0 if r.is_success() else 1


if __name__ == "__main__":
    sys.exit(main())

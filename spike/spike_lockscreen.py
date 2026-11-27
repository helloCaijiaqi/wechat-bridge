# -*- coding: utf-8 -*-
"""P0 加测：真锁屏（Win+L）下发送验证

机制：脚本先倒计时（默认 30s），你在此期间按 Win+L 锁屏；
倒计时结束后脚本尝试发送到文件传输助手并 DB 回读——进程在锁屏下继续运行。
用法：
    python spike_lockscreen.py [--wait 30] [--text 内容]
判定：exit 0 且 ok=true → 真锁屏可发；失败原因码写入 SUMMARY。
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

from wechatauto import quick_send


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", type=int, default=30, help="锁屏倒计时秒数")
    ap.add_argument("--text", default=None)
    args = ap.parse_args()
    text = args.text or f"[spike-lockscreen] {time.strftime('%Y-%m-%d %H:%M:%S')}"

    print(f"[1/2] {args.wait}s 后发送。请现在按 Win+L 锁屏！（Ctrl+C 取消）")
    for left in range(args.wait, 0, -10):
        print(f"      剩余 {left}s ...")
        time.sleep(min(10, left))
    print(f"[2/2] 尝试锁屏下发送: {text!r}")
    t0 = time.time()
    try:
        r = quick_send(text, "文件传输助手", verify=True)
        d = r.to_dict() if hasattr(r, "to_dict") else dict(r)
        ok = bool(r.is_success)
    except Exception as e:
        d = {"exception": type(e).__name__, "message": str(e)[:200]}
        ok = False
    elapsed = round(time.time() - t0, 1)

    summary = {
        "gate": "send-lockscreen",
        "ok": ok,
        "seconds": elapsed,
        "response": d,
    }
    print(f"结果（{elapsed}s）: " + json.dumps(summary, ensure_ascii=False, default=str))
    print("SUMMARY: " + json.dumps(summary, ensure_ascii=False, default=str))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

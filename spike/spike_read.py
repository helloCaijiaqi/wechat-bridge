# -*- coding: utf-8 -*-
"""P0 门槛一：DB 解密读验证（不依赖 UI）

前置：微信 4.x 已登录小号（首次运行需从进程内存提取密钥）。
用法：
    python spike_read.py [--who 会话名]     # --who 指定会话（默认自动找第一个群）
产出：最近 5 条消息 + 群消息可读性判定 + 初始化时延。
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

from wechatauto import WeChatDB


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--who", default=None, help="会话名（默认自动选第一个群）")
    args = ap.parse_args()

    print("[1/3] 初始化 WeChatDB（含进程内存密钥提取 + DB 解密）...")
    t0 = time.time()
    db = WeChatDB()
    init_s = round(time.time() - t0, 1)
    print(f"      初始化 {init_s}s，账号目录：{db.account}")

    info = db.get_self_info()
    print(f"[2/3] 账号：{info.get('nick_name')}（{info.get('username')}）")

    who = args.who
    if not who:
        groups = []
        try:
            groups = db.get_groups() or []
        except Exception as e:
            print(f"      get_groups 异常（不影响判定）：{e}")
        if groups:
            who = groups[0]
            print(f"[3/3] 自动选择群：{who}")
        else:
            sessions = db.get_sessions(limit=5)
            who = sessions[0]["username"] if sessions else None
            print(f"[3/3] 无群可选，回退第一会话：{who}")
    else:
        print(f"[3/3] 指定会话：{who}")

    if not who:
        print("FAIL: 没有任何可用会话")
        return 1

    msgs = db.get_messages(who, limit=5)
    print("-" * 60)
    print(f"最近 {len(msgs)} 条消息（{who}）：")
    group_read = False
    for m in reversed(msgs):
        t = time.strftime("%m-%d %H:%M", time.localtime(m["create_time"]))
        content = (m.get("content") or "").replace("\n", " ")
        # 4.x 群消息 content 格式：sender_wxid:\n正文
        group_read = group_read or (":\n" in (m.get("content") or ""))
        print(f"  [{t}] sender_id={m.get('sender_id')} [{m.get('type')}] {content[:60]}")

    summary = {
        "gate": "read-db",
        "ok": bool(msgs),
        "init_seconds": init_s,
        "rows": len(msgs),
        "target": who,
        "group_message_read": group_read,
    }
    print("-" * 60)
    print("SUMMARY: " + json.dumps(summary, ensure_ascii=False))
    return 0 if msgs else 1


if __name__ == "__main__":
    sys.exit(main())

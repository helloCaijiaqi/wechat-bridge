# -*- coding: utf-8 -*-
"""wxread.py — DB 解密读封装（P1 驱动层）

- WeChatDB 懒加载（未登录时 /health 报 wxLogin=false，不抛异常）
- 全会话增量拉取：get_sessions → get_new_messages(user, since_seq)
- 映射网关契约：{id, ts, convKind, convId, senderId, senderName, text, atMe, raw}
  id = shard:local_id（DB 行定位组合主键，跨拉取稳定——评审阻断项④）
- per-user sort_seq 水位持久化（state/watermark.json，重启不重放）
- 群消息 @机器人 预过滤 + 群白名单
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time

from wechatauto import WeChatDB

DEFAULT_SKIP_USERS = {"newsapp", "weixin", "floatbottle", "qmessage"}


def _err(msg: str) -> None:
    print(f"[wxread] {msg}", file=sys.stderr)


class WxReader:
    def __init__(self, state_dir: str, bot_nickname: str = "", group_whitelist=None,
                 require_at: bool = True, skip_users=None):
        self.state_dir = state_dir
        self.bot_nickname = bot_nickname
        self.group_whitelist = set(group_whitelist or [])
        self.require_at = require_at
        self.skip_users = DEFAULT_SKIP_USERS | set(skip_users or [])
        self._db: WeChatDB | None = None
        self._db_err: str | None = None
        self._lock = threading.Lock()
        self._wm_path = os.path.join(state_dir, "watermark.json")
        self._watermark = self._load_watermark()

    @property
    def db(self) -> WeChatDB | None:
        with self._lock:
            if self._db is None:
                try:
                    self._db = WeChatDB()
                    self._db_err = None
                except Exception as e:
                    self._db_err = f"{type(e).__name__}: {e}"[:200]
            return self._db

    @property
    def db_error(self) -> str | None:
        return self._db_err if self._db is None else None

    def login_ok(self) -> bool:
        db = self.db
        if db is None:
            return False
        try:
            info = db.get_self_info()
            return bool(info and info.get("username"))
        except Exception:
            return False

    def bot_username(self) -> str:
        db = self.db
        if db is None:
            return ""
        try:
            return db.get_self_info().get("username") or ""
        except Exception:
            return ""

    def _load_watermark(self) -> dict:
        try:
            with open(self._wm_path, "r", encoding="utf-8") as f:
                j = json.load(f)
            if j.get("v") == 1 and isinstance(j.get("users"), dict):
                return dict(j["users"])
        except FileNotFoundError:
            pass
        except Exception as e:
            _err(f"watermark 加载异常（按空水位启动）：{e}")
        return {}

    def _save_watermark(self) -> None:
        tmp = self._wm_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"v": 1, "users": self._watermark, "updatedAt": int(time.time())},
                      f, ensure_ascii=False, indent=1)
        os.replace(tmp, self._wm_path)

    def watermark_token(self) -> str:
        return json.dumps({"v": 1, "users": self._watermark}, ensure_ascii=False,
                          separators=(",", ":"))

    def watermark_summary(self) -> int:
        return len(self._watermark)

    def _initial_seq(self, db: WeChatDB, user: str) -> int:
        """新会话以最新一条水位起步（跳过历史，不回放）"""
        try:
            msgs = db.get_messages(user, limit=1)
            if msgs:
                return int(msgs[0]["sort_seq"])
        except Exception:
            pass
        return 0

    @staticmethod
    def _conv_kind(user: str) -> str:
        return "group" if user.endswith("@chatroom") else "private"

    def _map_message(self, db: WeChatDB, conv_id: str, m: dict) -> dict | None:
        content = m.get("content") or ""
        mtype = m.get("type") or ""
        is_group = self._conv_kind(conv_id) == "group"

        # 群消息正文剥离 sender 前缀（4.x DB 格式 sender_wxid:\n正文）
        text = content
        if is_group and ":\n" in content:
            text = content.split(":\n", 1)[1]
        if mtype not in ("文本", "Text"):
            text = f"[{mtype}] {text}".strip()

        sender_wxid = m.get("sender_username") or ""
        sender_name = ""
        if sender_wxid:
            try:
                sender_name = db.get_nickname(sender_wxid) or sender_wxid
            except Exception:
                sender_name = sender_wxid
        elif m.get("sender_id") == 2:
            sender_name = self.bot_nickname or "self"

        at_me = is_group and bool(self.bot_nickname) and (f"@{self.bot_nickname}" in text)

        return {
            "id": f"{m.get('shard', 'x')}:{m.get('local_id')}",
            "ts": int(m.get("create_time") or 0),
            "convKind": "group" if is_group else "private",
            "convId": conv_id,
            "senderId": sender_wxid or str(m.get("sender_id") or ""),
            "senderName": (sender_name or "")[:64],
            "text": text[:8000],
            "atMe": at_me,
            "raw": {"type": mtype, "sortSeq": m.get("sort_seq")},
        }

    def _group_allowed(self, conv_id: str) -> bool:
        if not self.group_whitelist:
            return True  # P1 开发口径：白名单空=全放行；P2 收紧
        return conv_id in self.group_whitelist

    def _collect_window(self, db, user: str, upto_seq: int, n: int,
                        exclude_id: str) -> list:
        """采集同会话最近 n 条消息窗口（wx 统一窗口模式）。

        取 sort_seq < upto_seq 的尾部 n 条（即触发消息之前的上下文，排除触发
        消息自身），经 _map_message 映射后裁剪为 gateway 契约形状
        {senderName, text, ts}（ts 秒级；text 截 200 字）。任何异常返回空表——
        窗口是增强信息，绝不阻塞上行链。"""
        if n <= 0:
            return []
        try:
            # 水位 seq 是「已见最大 sort_seq」；取其前 n 条 = since_seq 用 upto_seq-n-1
            msgs = db.get_new_messages(user, since_seq=max(0, upto_seq - n - 1),
                                       limit=n + 2)
        except Exception as e:
            _err(f"窗口采集({user}) 异常：{e}")
            return []
        out = []
        for m in msgs:
            msg = self._map_message(db, user, m)
            if msg is None or msg["id"] == exclude_id:
                continue
            out.append({"senderName": msg["senderName"], "text": msg["text"][:200],
                        "ts": msg["ts"]})
        return out[-n:]

    def poll_new(self, since: dict | None = None, limit_per_conv: int = 50,
                 max_sessions: int = 200, window_size: int = 0) -> tuple:
        """拉全部会话新消息。since=None 用持久化水位。返回 (messages, watermark 令牌)。
        水位推进并持久化（重启不重放）。"""
        db = self.db
        if db is None:
            return [], self.watermark_token()

        base = dict(self._watermark) if since is None else dict(since or {})
        out = []
        try:
            sessions = db.get_sessions(limit=max_sessions)
        except Exception as e:
            _err(f"get_sessions 异常：{e}")
            return [], self.watermark_token()

        new_wm = {k: int(v) for k, v in base.items()}
        for s in sessions:
            user = s.get("username") or ""
            if not user or user in self.skip_users:
                continue
            if self._conv_kind(user) == "group" and not self._group_allowed(user):
                continue
            if user not in new_wm:
                new_wm[user] = self._initial_seq(db, user)
                continue
            try:
                msgs = db.get_new_messages(user, since_seq=new_wm[user],
                                           limit=limit_per_conv)
            except Exception as e:
                _err(f"get_new_messages({user}) 异常：{e}")
                continue
            for m in msgs:
                seq = int(m.get("sort_seq") or 0)
                if seq > new_wm[user]:
                    new_wm[user] = seq
                msg = self._map_message(db, user, m)
                if msg is None:
                    continue
                if msg["convKind"] == "group" and self.require_at and not msg["atMe"]:
                    continue  # 群 @ 预过滤（4.3）
                if window_size > 0:
                    # 统一窗口快照（私聊+群聊）：附触发消息之前的同会话上下文，
                    # raw.sortSeq 为该消息水位锚点（窗口 = 锚点前 n 条）
                    msg["window"] = self._collect_window(
                        db, user, int(msg.get("raw", {}).get("sortSeq") or 0),
                        window_size, msg["id"])
                out.append(msg)

        out.sort(key=lambda x: (x["ts"], x["id"]))
        self._watermark = new_wm
        try:
            self._save_watermark()
        except Exception as e:
            _err(f"watermark 持久化异常：{e}")
        return out, self.watermark_token()

    def parse_since(self, since_param):
        """解析 ?since= 令牌；空/非法 → None（用持久化水位）"""
        if not since_param:
            return None
        try:
            j = json.loads(since_param)
            if isinstance(j, dict) and isinstance(j.get("users"), dict):
                return {k: int(v) for k, v in j["users"].items()}
        except Exception:
            pass
        return None

    def resolve_display_name(self, conv_id: str) -> str:
        """convId → 微信显示名（发送通道 UIA 搜索需要昵称/备注而非 wxid）"""
        db = self.db
        if db is None:
            return conv_id
        try:
            return db.get_nickname(conv_id) or conv_id
        except Exception:
            return conv_id

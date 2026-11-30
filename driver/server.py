# -*- coding: utf-8 -*-
"""server.py — wechat-driver 回环 HTTP 服务（P1，计划书 §4.1 三接口）

仅回环监听（127.0.0.1），无鉴权——文档记录该决策（计划书 §4.1，
跨机部署不在本期边界 §7）。仅用标准库 http.server，无第三方 web 框架。

接口：
    GET  /health                        → {ok, wxLogin, uiaReady, watermark, ...}
    GET  /messages?since=<token>&limit= → {messages:[...], watermark}
    POST /send {convId, convKind, text} → {ok, channel, verified, reason?, seconds?}
                                          队列满 → HTTP 429 {ok:false, reason:'rate_limited'}

发送节流：wxsend.SendThrottler 内置 >=10s/条 错峰（计划书 §4.1）。
群消息回读口径未验（P0 私聊结论），群发送 verify=False。

用法：
    python server.py [--port 8377] [--state-dir ../state]
环境变量（均可被 CLI 覆盖）：
    WXDRIVER_PORT / WXDRIVER_STATE_DIR / WX_BOT_NICKNAME / WX_GROUP_WHITELIST / WX_REQUIRE_AT
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

try:
    os.system("chcp 65001 >nul 2>&1")
except Exception:
    pass
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wxread import WxReader, _err       # noqa: E402
from wxsend import SendThrottler     # noqa: E402


def _enum_wechat_windows() -> int:
    """枚举标题含「微信」的可见顶层窗口数（UIA 就绪的朴素口径：
    窗口存在即视为可响应；最小化到不响应的细分状态由库原因码自愈）。"""
    try:
        import win32gui
        count = 0

        def _cb(hwnd, _):
            if win32gui.IsWindowVisible(hwnd):
                title = win32gui.GetWindowText(hwnd) or ""
                if "微信" in title:
                    count += 1

        win32gui.EnumWindows(_cb, None)
        return count
    except Exception:
        return 0


class Driver:
    def __init__(self, state_dir: str, bot_nickname: str = "",
                 group_whitelist=None, require_at: bool = True):
        os.makedirs(state_dir, exist_ok=True)
        self.reader = WxReader(state_dir, bot_nickname=bot_nickname,
                               group_whitelist=group_whitelist,
                               require_at=require_at)
        self.throttler = SendThrottler()
        self.started_at = int(time.time())

    def health(self) -> dict:
        wx_login = self.reader.login_ok()
        wins = _enum_wechat_windows()
        try:
            bot_wxid = self.reader.bot_username() or ""
        except Exception:
            bot_wxid = ""
        return {
            "ok": True,
            "wxLogin": wx_login,
            "uiaReady": wx_login and wins > 0,
            "botWxid": bot_wxid,
            "requireAt": bool(self.reader.require_at),
            "watermark": self.reader.watermark_summary(),
            "sendPending": self.throttler.pending(),
            "uptimeS": int(time.time()) - self.started_at,
        }

    def messages(self, since_param, limit: int, window_size: int = 0) -> dict:
        since = self.reader.parse_since(since_param)
        msgs, token = self.reader.poll_new(since=since, limit_per_conv=min(limit, 200),
                                           window_size=max(0, min(int(window_size), 100)))
        return {"messages": msgs[:limit], "watermark": token}

    def send(self, body: dict) -> tuple:
        conv_id = str(body.get("convId") or "").strip()
        conv_kind = str(body.get("convKind") or "").strip()
        text = str(body.get("text") or "")
        if not conv_id or not text.strip():
            return {"ok": False, "reason": "bad_request: convId/text required"}, 400
        if not self.reader.login_ok():
            return {"ok": False, "reason": "wx_not_logged_in"}, 503
        # UIA 搜索通道需要显示名/备注而非 wxid（wxread 已封装 DB 反查）
        display_name = self.reader.resolve_display_name(conv_id)
        # 回读校验：私聊口径已验（P0）；群回读未验，不启用（wechatauto 库内群口径
        # 待实测）——显式标注 verifySkipped 供上游观测，绝不阻塞发送链。
        verify = conv_kind != "group"
        result = self.throttler.enqueue({"conv_id": conv_id,
                                         "display_name": display_name,
                                         "text": text, "verify": verify})
        if conv_kind == "group":
            result["verifySkipped"] = "group"
        return result, (429 if result.get("reason") == "rate_limited" else 200)

    def send_image(self, body: dict) -> tuple:
        """图片发送（2026-11-28，对齐 qq send_image）：桥侧已完成三源归一
        （fileRef 白名单 / url 下载 / base64），驱动只收**本地路径** + 走同一
        发送队列（同一错峰纪律）。caption 由桥拆成独立文本任务——微信无
        「图+文」原子发送。图片用完即删（桥侧临时文件）。"""
        conv_id = str(body.get("convId") or "").strip()
        conv_kind = str(body.get("convKind") or "").strip()
        image = str(body.get("image") or "").strip()
        if not conv_id or not image:
            return {"ok": False, "reason": "bad_request: convId/image required"}, 400
        if not os.path.isfile(image):
            return {"ok": False, "reason": "bad_request: image 路径不存在"}, 400
        if not self.reader.login_ok():
            return {"ok": False, "reason": "wx_not_logged_in"}, 503
        display_name = self.reader.resolve_display_name(conv_id)
        verify = False  # 图片回读口径未验（DB 回读 sender_id=2 是文本惯例）——
        #                 不阻塞发送链，真机验证后再启用
        result = self.throttler.enqueue({"conv_id": conv_id,
                                         "display_name": display_name,
                                         "image": image, "text": "", "verify": verify})
        if conv_kind == "group":
            result["verifySkipped"] = "group"
        return result, (429 if result.get("reason") == "rate_limited" else 200)

    def send_voice(self, body: dict) -> tuple:
        """语音发送（2026-11-28，对齐 qq send_voice）：桥侧 fileRef 白名单校验，
        驱动只收**本地路径** + 走同一发送队列（同一错峰纪律）。wav 是 memory
        资产唯一份（media/qq/audio/ma_xxx.out.wav）——**成功不删**（与图片临时
        文件相反）。"""
        conv_id = str(body.get("convId") or "").strip()
        conv_kind = str(body.get("convKind") or "").strip()
        voice = str(body.get("voice") or "").strip()
        if not conv_id or not voice:
            return {"ok": False, "reason": "bad_request: convId/voice required"}, 400
        if not os.path.isfile(voice):
            return {"ok": False, "reason": "bad_request: voice 路径不存在"}, 400
        if not self.reader.login_ok():
            return {"ok": False, "reason": "wx_not_logged_in"}, 503
        display_name = self.reader.resolve_display_name(conv_id)
        result = self.throttler.enqueue({"conv_id": conv_id,
                                         "display_name": display_name,
                                         "voice": voice, "text": "", "verify": False})
        return result, (200 if result.get("ok") else 422)


class Handler(BaseHTTPRequestHandler):
    driver: Driver = None  # 由 main 注入

    def log_message(self, fmt, *args):  # 静默默认 stderr 访问日志
        pass

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        try:
            if u.path == "/health":
                self._json(200, self.driver.health())
                return
            if u.path == "/debug/window":
                # 2026-11-28 只读窗口探针：直查运行中驱动的窗口采集行为
                # （排障时独立进程实测无法代表运行进程状态）。不推进水位。
                q = parse_qs(u.query)
                user = str((q.get("user") or [""])[0])
                n = min(int((q.get("n") or ["5"])[0] or 5), 10)
                if not user:
                    self._json(400, {"ok": False, "reason": "missing ?user=wxid"})
                    return
                db = self.driver.reader.db
                if db is None:
                    self._json(200, {"ok": False, "dbError": self.driver.reader.db_error})
                    return
                msgs = db.get_new_messages(user, since_seq=0, limit=n + 1)
                anchor = int(msgs[-1].get("sort_seq") or 0) if msgs else 0
                window = self.driver.reader._collect_window(db, user, anchor, n, "probe")
                self._json(200, {"ok": True, "user": user, "anchor": anchor,
                                 "windowCount": len(window), "window": window})
                return
            if u.path in ("/recent", "/unread"):
                # 2026-11-28 AI 读取工具的数据端点（chat_wx_get_recent / chat_wx_get_unread
                # 的桥→驱动数据源，语义对齐 qq chat_qq_get_recent / get_unread）：
                #   /recent  ?user=wxid&limit≤100  会话最近消息（时间正序，含自己发言）
                #   /unread  ?user=wxid&limit≤100  水位之后的增量（驱动 per-user watermark
                #                                    即「已消费」游标，与 poll 共享）
                # 只读，不推进水位。回环无鉴权（文件头决策不变）。
                q = parse_qs(u.query)
                user = str((q.get("user") or [""])[0])
                limit = min(int((q.get("limit") or ["20"])[0] or 20), 100)
                if not user:
                    self._json(400, {"ok": False, "reason": "missing ?user=wxid"})
                    return
                db = self.driver.reader.db
                if db is None:
                    self._json(200, {"ok": False, "error": {"code": "E_PLATFORM",
                                                            "message": self.driver.reader.db_error or "db unavailable"}})
                    return
                if u.path == "/recent":
                    raw = db.get_messages(user, limit=limit)
                else:
                    since_seq = int(self.driver.reader._watermark.get(user) or 0)
                    raw = db.get_new_messages(user, since_seq=since_seq, limit=limit)
                mapped = [m for m in (self.driver.reader._map_message(db, user, x)
                                      for x in (raw or [])) if m]
                mapped.sort(key=lambda m: int((m.get("raw") or {}).get("sortSeq") or 0))
                payload = {"ok": True, "user": user, "count": len(mapped), "messages": mapped}
                if u.path == "/unread":
                    payload["sinceSeq"] = int(self.driver.reader._watermark.get(user) or 0)
                self._json(200, payload)
                return
            if u.path == "/contacts":
                # 2026-11-29 跨会话目标解析（chat_wx_list_contacts 的桥→驱动数据源）：
                # AI 在白名单会话内被要求「给某群/某人发消息」时，先把昵称/群名解析成
                # convId 再拼 key 发送。返回 convId（发送场景必须持有会话标识——与
                # /members 的「名单场景裁剪 wxid」不同，这里的语义就是「拿到发送目标」）。
                # allowed 由桥侧白名单复核（这里只做 keyword 检索，不做白名单裁决）。
                q = parse_qs(u.query)
                keyword = str((q.get("q") or [""])[0]).strip()
                db = self.driver.reader.db
                if db is None:
                    self._json(200, {"ok": False, "error": {"code": "E_PLATFORM",
                                                            "message": self.driver.reader.db_error or "db unavailable"}})
                    return
                items = []
                # 群聊：get_groups 全量 → 关键词过滤（群名）。
                # 双向包含（2026-11-30）：用户口令常比群名多后缀——口令「机器人
                # 测试群」↔ 群名「机器人测试」，单向 contains 会把正确目标滤掉，
                # AI 便解析不到（只能硬拼群名 key 被白名单拒）。
                try:
                    for g in (db.get_groups() or [])[:200]:
                        if not isinstance(g, dict):
                            continue
                        gid = str(g.get("username") or g.get("group_id") or "")
                        gname = str(g.get("name") or g.get("nick_name") or g.get("remark") or "").strip()
                        if not gid.endswith("@chatroom"):
                            continue
                        if keyword and keyword not in gname and keyword not in gid \
                                and not (gname and gname in keyword):
                            continue
                        items.append({"kind": "group", "convId": gid,
                                      "displayName": gname or gid})
                except Exception as exc:
                    self._json(200, {"ok": False, "error": {"code": "E_PLATFORM", "message": f"群列表: {str(exc)[:150]}"}})
                    return
                # 私聊联系人：search_contact 关键词检索（q 为空跳过——全量联系人太大）
                if keyword:
                    try:
                        for c in (db.search_contact(keyword) or [])[:40]:
                            if not isinstance(c, dict):
                                continue
                            cid = str(c.get("username") or "")
                            if not cid or cid.endswith("@chatroom") or cid.startswith("gh_"):
                                continue
                            display = str(c.get("nick_name") or c.get("remark") or "").strip()
                            items.append({"kind": "private", "convId": cid,
                                          "displayName": display or cid})
                    except Exception as exc:
                        _err(f"/contacts search_contact 失败: {type(exc).__name__}: {str(exc)[:120]}")
                self._json(200, {"ok": True, "q": keyword, "count": len(items), "items": items[:60]})
                return
            if u.path == "/members":
                # 2026-11-29 AI 读取工具（chat_wx_get_group_members 的桥→驱动数据源，
                # 语义对齐 qq chat_qq_get_group_members）：指定群聊成员列表。
                # 静态读库可轮询；只读不推进水位；回环无鉴权（文件头决策不变）。
                q = parse_qs(u.query)
                user = str((q.get("user") or [""])[0])
                if not user.endswith("@chatroom"):
                    self._json(400, {"ok": False, "reason": "?user= 需为群 wxid（xxx@chatroom）"})
                    return
                db = self.driver.reader.db
                if db is None:
                    self._json(200, {"ok": False, "error": {"code": "E_PLATFORM",
                                                            "message": self.driver.reader.db_error or "db unavailable"}})
                    return
                try:
                    members = db.get_group_members(user) or []
                except Exception as exc:
                    self._json(200, {"ok": False, "error": {"code": "E_PLATFORM", "message": str(exc)[:200]}})
                    return
                # wxid 不外泄给 AI（安全规则：不透露联系人标识）；displayName 取
                # 群昵称 > 备注 > wxid 尾段，isOwner/isBot 标记身份（bot 自身对齐
                # 消息信封 sender.roles=['bot'] 的语义）。
                try:
                    bot_wxid = self.driver.reader.bot_username() or ""
                except Exception:
                    bot_wxid = ""
                safe = []
                for m in members:
                    if not isinstance(m, dict):
                        continue
                    tail = str(m.get("username") or "")
                    display = str(m.get("nick_name") or m.get("remark") or "").strip()
                    if not display:
                        display = f"user-{tail[-6:]}" if tail else "unknown"
                    safe.append({
                        "displayName": display,
                        "isOwner": m.get("is_owner") is True,
                        "isBot": bool(tail) and tail == bot_wxid,
                    })
                safe.sort(key=lambda x: (not x["isOwner"], x["displayName"]))
                self._json(200, {"ok": True, "user": user, "count": len(safe), "members": safe})
                return
            if u.path == "/messages":
                q = parse_qs(u.query)
                limit = min(int((q.get("limit") or ["200"])[0] or 200), 200)
                # 窗口快照条数（wx 统一窗口模式）：bridge 每轮 poll 传入（面板可热调），
                # 0 = 关闭窗口采集（兼容旧 bridge）。驱动侧封顶 10。
                window_size = int((q.get("windowSize") or ["0"])[0] or 0)
                result = self.driver.messages((q.get("since") or [None])[0], limit,
                                              window_size=window_size)
                # 运行时观测（有消息才打，防 poll 刷屏）：定位窗口断点
                if result.get("messages"):
                    from wxread import _err
                    _err(f"/messages 返回 {len(result['messages'])} 条 (windowSize={window_size})")
                self._json(200, result)
                return
            self._json(404, {"ok": False, "reason": "not_found"})
        except Exception as e:
            # 2026-11-28 兜底：handler 异常此前直接炸掉连接（stderr 丢失时连
            # traceback 都看不见），返回 500 + 原因并落盘日志。
            from wxread import _err
            _err(f"GET {u.path} handler 异常: {type(e).__name__}: {e}")
            try:
                self._json(500, {"ok": False, "reason": f"{type(e).__name__}: {e}"})
            except Exception:
                pass

    def do_POST(self):
        path_name = urlparse(self.path).path
        if path_name not in ("/send", "/send-image", "/send-voice"):
            self._json(404, {"ok": False, "reason": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception as e:
            self._json(400, {"ok": False, "reason": f"bad_json: {type(e).__name__}"})
            return
        try:
            # /send-image：图片文件发送成功即删（桥侧临时文件，单一份在 memory
            # 白名单根或临时目录）——失败保留供排障/重试。
            # /send-voice：wav 是 memory 资产唯一份，成功**不删**。
            if path_name == "/send-image":
                payload, code = self.driver.send_image(body)
                if payload.get("ok"):
                    try:
                        img = str(body.get("image") or "")
                        if img and os.path.isfile(img):
                            os.remove(img)
                    except Exception:
                        pass
            elif path_name == "/send-voice":
                payload, code = self.driver.send_voice(body)
            else:
                payload, code = self.driver.send(body)
        except Exception as e:
            # 2026-11-28 兜底：与 do_GET 同口径（异常落盘 + 500）
            from wxread import _err
            _err(f"POST {path_name} handler 异常: {type(e).__name__}: {e}")
            payload, code = {"ok": False, "reason": f"{type(e).__name__}: {e}"}, 500
        self._json(code, payload)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int,
                    default=int(os.environ.get("WXDRIVER_PORT") or 8377))
    ap.add_argument("--state-dir",
                    default=os.environ.get("WXDRIVER_STATE_DIR")
                    or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                    "state"))
    ap.add_argument("--bot-nickname", default=os.environ.get("WX_BOT_NICKNAME") or "")
    ap.add_argument("--group-whitelist",
                    default=os.environ.get("WX_GROUP_WHITELIST") or "",
                    help="逗号分隔群 id 白名单；空=全放行（P1 开发口径）")
    ap.add_argument("--require-at", action="store_true",
                    default=(os.environ.get("WX_REQUIRE_AT") or "on").strip().lower()
        not in ("off", "0", "false"))
    args = ap.parse_args()

    whitelist = [w.strip() for w in args.group_whitelist.split(",") if w.strip()]
    driver = Driver(args.state_dir, bot_nickname=args.bot_nickname,
                    group_whitelist=whitelist, require_at=args.require_at)
    Handler.driver = driver

    # 仅回环监听（计划书 §4.1 决策）；ThreadingHTTP 支持 /send 长阻塞不拖死 /health
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"[server] wechat-driver listening on 127.0.0.1:{args.port} "
          f"(state={args.state_dir}, groups_whitelisted={len(whitelist)}, require_at={args.require_at})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("[server] shutdown")
    return 0


if __name__ == "__main__":
    sys.exit(main())


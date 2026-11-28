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

import hashlib
import json
import os
import shutil
import sys
import threading
import time

from wechatauto import WeChatDB
from wechatauto.media import MediaDownloader

DEFAULT_SKIP_USERS = {"newsapp", "weixin", "floatbottle", "qmessage"}

# 2026-11-28 图片接收（对齐 qq media-placeholder 范式）：
# - 落盘共享目录 media/wx/img（与 qq 的 media/qq 同构，memory-mcp 媒体层同树）
# - 命名 ma_<id>.in.<ext>，id = ma_ + sha1(sha256hex)[:12]（内容寻址，与 qq
#   mediaIdFromHash 同规则——同图同 id，memory 层只认 id 不认类型词）
# - 提取失败一律降级为 [图片] 文本占位（qq 同款降级纪律），绝不阻塞上行主链
MEDIA_SHARED_DIR = os.environ.get(
    "WX_MEDIA_DIR", r"C:\memory-mcp\state\data\media\wx\img")
MEDIA_STAGING_DIR = os.path.join(MEDIA_SHARED_DIR, ".staging")
# 语音落盘子树（与 qq 的 media/qq/audio 同构；memory ASR loadAudio 白名单内）
VOICE_SHARED_DIR = os.environ.get(
    "WX_VOICE_DIR", r"C:\memory-mcp\state\data\media\wx\audio")
VOICE_STAGING_DIR = os.path.join(VOICE_SHARED_DIR, ".staging")
MAX_MEDIA_BYTES = 50 * 1024 * 1024  # 对齐 qq MAX_MEDIA_BYTES


def media_id_from_bytes(data: bytes) -> str:
    """ma_<id>：sha256 hex → sha1 前 12 位（与 qq mediaIdFromHash 同规则）。"""
    sha256hex = hashlib.sha256(data).hexdigest()
    return "ma_" + hashlib.sha1(sha256hex.encode()).hexdigest()[:12]


def _err(msg: str) -> None:
    # 2026-11-28 落盘：Hidden 启动时 stderr 丢失，窗口采集/水位异常全部静默
    # （排障实测教训）——追加写 state/driver.log，stderr 保留兜底。
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} [wxread] {msg}"
    print(line, file=sys.stderr)
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "..", "state", "driver.log"),
                  "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass  # 日志失败不影响主链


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
        self._downloader: MediaDownloader | None = None  # 图片解密（懒加载，跟 db 生命周期）
        self._media_cache: dict = {}  # msg_id → media 项（窗口/重复拉取免重复解密）

    @property
    def downloader(self) -> MediaDownloader | None:
        """图片解密器（懒加载；db 不可用时 None）。密钥三源：cfgDword 派生 →
        本地缓存 → Weixin.exe 内存扫描（首图无密钥时可能秒级，之后缓存）。"""
        with self._lock:
            if self._downloader is None and self._db is not None:
                try:
                    os.makedirs(MEDIA_STAGING_DIR, exist_ok=True)
                    self._downloader = MediaDownloader(self._db, save_dir=MEDIA_STAGING_DIR)
                except Exception as e:
                    _err(f"MediaDownloader 初始化失败: {type(e).__name__}: {e}")
            return self._downloader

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
        # 2026-11-28：持久化异常自捕获并落盘（此前由调用方 except 吞到丢失的
        # stderr——实测 watermark 停更 6 小时无人知晓）
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"v": 1, "users": self._watermark, "updatedAt": int(time.time())},
                          f, ensure_ascii=False, indent=1)
            os.replace(tmp, self._wm_path)
        except Exception as e:
            _err(f"watermark 持久化失败（内存水位不受影响）: {type(e).__name__}: {e}")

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

    def _extract_image(self, db: WeChatDB, conv_id: str, m: dict) -> dict | None:
        """图片消息 → 解密落盘 memory 共享目录，返回 {kind,id,fileRef} 或 None。

        只读本机已有档位（tier='best'：原图 _h.dat > 压缩版 .dat > 缩略图），
        绝不驱动微信界面下载——本机没有 .dat 就降级占位。内容寻址命名（同图
        同 id 复用），成功后清理 staging。任何异常返回 None（降级纪律）。"""
        local_id = m.get("local_id")
        if not local_id:
            return None
        cache_key = f"{conv_id}:{m.get('shard', 'x')}:{local_id}"
        hit = self._media_cache.get(cache_key)
        if hit and os.path.isfile(hit.get("fileRef") or ""):
            return hit
        md = self.downloader
        if md is None:
            return None
        src = None
        try:
            src = md.download_image(conv_id, int(local_id), save_dir=MEDIA_STAGING_DIR,
                                    tier="best", shard=m.get("shard") or None)
        except Exception as e:
            # ImageKeyUnavailable（密钥未缓存且扫描失败）等——降噪落盘，主链不受影响
            _err(f"图片提取 {conv_id}/{local_id} 失败: {type(e).__name__}: {e}"[:180])
            return None
        if not src or not os.path.isfile(src):
            return None
        try:
            with open(src, "rb") as f:
                data = f.read()
            os.remove(src)  # staging 一次性：读走即删，防目录膨胀
            if not data or len(data) > MAX_MEDIA_BYTES:
                return None
            mid = media_id_from_bytes(data)
            ext = os.path.splitext(src)[1].lower() or ".bin"
            os.makedirs(MEDIA_SHARED_DIR, exist_ok=True)
            dest = os.path.join(MEDIA_SHARED_DIR, f"{mid}.in{ext}")
            if not os.path.isfile(dest):  # 内容寻址：同图复用唯一份
                with open(dest, "wb") as f:
                    f.write(data)
            item = {"kind": "image", "id": mid, "fileRef": dest, "bytes": len(data)}
            if len(self._media_cache) > 512:
                self._media_cache.clear()  # 简单防膨胀
            self._media_cache[cache_key] = item
            return item
        except Exception as e:
            _err(f"图片落盘 {conv_id}/{local_id} 失败: {type(e).__name__}: {e}"[:180])
            try:
                if src and os.path.isfile(src):
                    os.remove(src)
            except Exception:
                pass
            return None

    def _extract_voice(self, db: WeChatDB, conv_id: str, m: dict) -> dict | None:
        """语音消息 → SILK 解码 WAV 落盘 memory 共享目录，返回 {kind,id,fileRef} 或 None。

        SILK 为明文流（与图片密钥体系无关），silkdec.exe（包内自带）转 24kHz
        WAV——memory 后台 ASR 只吃 wav/silk 解码失败即降级（silk 无法直转写）。
        限制（库内实测）：微信只把界面上播放/接收过的语音写入 VoiceInfo，
        未落盘的取不到 → 降级占位。内容寻址命名同图片（同音同 id）。"""
        local_id = m.get("local_id")
        if not local_id:
            return None
        cache_key = f"v:{conv_id}:{m.get('shard', 'x')}:{local_id}"
        hit = self._media_cache.get(cache_key)
        if hit and os.path.isfile(hit.get("fileRef") or ""):
            return hit
        md = self.downloader
        if md is None:
            return None
        src = None
        try:
            os.makedirs(VOICE_STAGING_DIR, exist_ok=True)
            src = md.download_voice(conv_id, int(local_id),
                                    save_dir=VOICE_STAGING_DIR, to_wav=True)
        except Exception as e:
            _err(f"语音提取 {conv_id}/{local_id} 失败: {type(e).__name__}: {e}"[:180])
            return None
        if not src or not os.path.isfile(src):
            return None  # 未播放/未落盘（VoiceInfo 缺失）或 SILK 解码失败
        if not src.lower().endswith(".wav"):
            # silkdec 不可用退回 .silk——ASR 链吃不了，按降级纪律放弃
            _err(f"语音 {conv_id}/{local_id} 仅得 SILK（解码器缺失），降级")
            try:
                os.remove(src)
            except Exception:
                pass
            return None
        try:
            with open(src, "rb") as f:
                data = f.read()
            os.remove(src)  # staging 一次性：读走即删
            if not data or len(data) > MAX_MEDIA_BYTES:
                return None
            mid = media_id_from_bytes(data)
            os.makedirs(VOICE_SHARED_DIR, exist_ok=True)
            dest = os.path.join(VOICE_SHARED_DIR, f"{mid}.in.wav")
            if not os.path.isfile(dest):  # 内容寻址：同音复用唯一份
                with open(dest, "wb") as f:
                    f.write(data)
            item = {"kind": "voice", "id": mid, "fileRef": dest, "bytes": len(data)}
            if len(self._media_cache) > 512:
                self._media_cache.clear()
            self._media_cache[cache_key] = item
            return item
        except Exception as e:
            _err(f"语音落盘 {conv_id}/{local_id} 失败: {type(e).__name__}: {e}"[:180])
            try:
                if src and os.path.isfile(src):
                    os.remove(src)
            except Exception:
                pass
            return None

    def _map_message(self, db: WeChatDB, conv_id: str, m: dict) -> dict | None:
        content = m.get("content") or ""
        mtype = m.get("type") or ""
        is_group = self._conv_kind(conv_id) == "group"

        # 群消息正文剥离 sender 前缀（4.x DB 格式 sender_wxid:\n正文）
        text = content
        if is_group and ":\n" in content:
            text = content.split(":\n", 1)[1]

        # 图片消息：解密落盘 + ma_ 占位符原位替换（对齐 qq 入站范式）；失败降级
        # [图片] 前缀。占位符 id 随后经 memory-mcp 识别工具（chat_media_describe）看图。
        # 语音消息：SILK→WAV 落盘 + [语音|ma_xxx] 占位符；memory 后台 ASR 自动
        # 转写 desc（登记即解析），DSH 经 chat_media_get 读文字（与 qq 全同构）。
        media_items: list = []
        if mtype == "图片" and m.get("local_id"):
            item = self._extract_image(db, conv_id, m)
            if item:
                media_items.append(item)
                text = f"[图片|{item['id']}]"
            else:
                text = "[图片]"
        elif mtype == "语音" and m.get("local_id"):
            item = self._extract_voice(db, conv_id, m)
            if item:
                media_items.append(item)
                text = f"[语音|{item['id']}]"
            else:
                text = "[语音]"
        elif mtype not in ("文本", "Text"):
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
            # media 元数据（图片提取成功时非空）：桥侧转信封 media refs + 落库存
            # fileRef；窗口快照条目不带 media（占位符 id 已内嵌 text）。
            **({"media": media_items} if media_items else {}),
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
        {senderName, text, ts}（ts 秒级；text 截 2000 字，对齐 qq 快照条目
        text ≤2000）。总预算裁剪（qq wakeMaxChars=6000）由 bridge 侧统一做。
        任何异常返回空表——窗口是增强信息，绝不阻塞上行链。"""
        if n <= 0:
            return []
        try:
            # 2026-11-28 根因修复：wx 的 sort_seq 是毫秒时间戳（相邻消息差可达数万），
            # 原「upto_seq - n - 1 偏移」假设小整数连续 seq（qq msgId 模式），在 wx
            # 下只往前够 n+1 毫秒——历史消息一条都够不着，永远采集 0 条。
            # 改为取会话最新 n+2 条，按锚点过滤出触发消息之前的 n 条。
            msgs = db.get_messages(user, limit=n + 2)
        except Exception as e:
            _err(f"窗口采集({user}) 异常：{e}")
            return []
        out = []
        for m in msgs:
            if int(m.get("sort_seq") or 0) >= upto_seq:
                continue  # 触发消息自身及其后的消息不进窗口
            msg = self._map_message(db, user, m)
            if msg is None or msg["id"] == exclude_id:
                continue
            out.append({"senderName": msg["senderName"], "text": msg["text"][:2000],
                        "ts": msg["ts"]})
        # get_messages 返回最新在前 → 反转成时间正序，取尾部 n 条
        return out[-n:][::-1]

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
            self._sess_fail = 0
        except Exception as e:
            # 2026-11-28 自愈：连续失败（DB 锁被偷/凭证过期）达阈值即强制重建
            # WeChatDB（db property 只在 None 时重建，句柄僵死不会自愈）
            self._sess_fail = getattr(self, "_sess_fail", 0) + 1
            _err(f"get_sessions 异常（连续第 {self._sess_fail} 次）: {type(e).__name__}: {e}")
            if self._sess_fail >= 5:
                with self._lock:
                    _err("连续 5 次失败，强制重建 WeChatDB 连接")
                    self._db = None
                    self._downloader = None  # 跟 db 生命周期一起重建
                self._sess_fail = 0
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
                # 回环过滤（2026-11-28）：机器人自己发送的消息（sender_id==2 为
                # DB 自发送惯例；sender==bot 为 wxid 口径）不上行——否则自己
                # 的回复被当新消息回来，产生无意义 turn 烧 token（实测事故）。
                _bot = self.bot_username()
                if m.get("sender_id") == 2 or (_bot and msg.get("senderId") == _bot):
                    continue
                if msg["convKind"] == "group" and self.require_at and not msg["atMe"]:
                    continue  # 群 @ 预过滤（4.3）
                if window_size > 0:
                    # 统一窗口快照（私聊+群聊）：附触发消息之前的同会话上下文，
                    # raw.sortSeq 为该消息水位锚点（窗口 = 锚点前 n 条）
                    win = self._collect_window(
                        db, user, int(msg.get("raw", {}).get("sortSeq") or 0),
                        window_size, msg["id"])
                    msg["window"] = win
                    # 运行时观测：窗口采集结果落盘（探针只能证明 _collect_window
                    # 本身正常，定位 poll 链路断点必须看真实调用）
                    _err(f"窗口采集: {user} msg={msg['id']} window_size={window_size} "
                         f"采集 {len(win)} 条")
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

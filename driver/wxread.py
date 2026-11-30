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
import re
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


# ── XML 泄露兜底闸（2026-11-29，一次性排除所有原始标签进文本的情况）────────
# 背景：引用回复实测事故（appmsg XML 泄露）后逐类型打了补丁（引用/链接摘要、
# 系统消息摘要、图片/语音占位替换），但微信还有表情(type47)/语音通话(voip)/
# 位置/视频号等十几种 XML 载荷类型，未知/未来类型都会走 [{mtype}] {原文} 兜底。
# 与其继续逐类型打补丁，不如在 _map_message 出口统一兜底：
#   - 文档级特征判定（<?xml 头 / <msg> 完整文档结构）——正常聊天文本不会出现，
#     用户手打的 <div>/<img> 单标签不受影响（技术群聊真实场景）；
#   - 命中即整段视为协议载荷：剥标签 + 反转义实体 + 压空白；
#   - 剥完为空 → [{mtype}] 类型占位（如 [表情]），绝不返回空文本。
# 已摘好的分支（占位符/摘要）不含标签，过闸零损伤。
XML_DECL_RE = re.compile(r"<\?xml\b[^>]*\?>", re.I)
XML_DOC_RE = re.compile(r"<(/?)(msg|appmsg|sysmsg|refermsg|emoji|voipmsg|voipvideo|videomsg|voicemsg|revokemsg|location|poivideo|finderFeed|stream|appmsgext|sendersName)\b[^>]*>", re.I)
XML_TAG_RE = re.compile(r"<[^<>]{1,200}>")
XML_ENTITY_RE = re.compile(r"&lt;|&gt;|&quot;|&#39;|&apos;|&amp;")


def strip_xml_leak(text: str, mtype: str = "") -> str:
    """协议 XML 载荷兜底净化：文档级特征命中才动，否则原样返回。"""
    if not text:
        return text
    has_xml_decl = bool(XML_DECL_RE.search(text))
    tag_hits = len(XML_DOC_RE.findall(text))
    has_entity = bool(XML_ENTITY_RE.search(text))
    # 触发条件（文档级特征，正常聊天文本不会凑齐）：
    #   <?xml 声明头；或 ≥2 处协议标签（如 <msg>…<emoji …/> 无头载荷）；
    #   或 1 处协议标签 + 实体残留（转义嵌套）。单发一个 <msg> 字样（聊天
    #   手打/代码讨论）不触发，避免误伤。
    if not (has_xml_decl or tag_hits >= 2 or (tag_hits >= 1 and has_entity)):
        return text
    stripped = XML_DECL_RE.sub(" ", text)
    for ent, ch in (("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'),
                    ("&#39;", "'"), ("&apos;", "'"), ("&amp;", "&")):
        stripped = stripped.replace(ent, ch)
    # 反转义后再剥一遍标签（两轮）：refermsg.content 内嵌的 &lt;msgsource&gt;
    # 等实体反转义后才暴露为标签——单轮剥不到（实测踩过）。
    for _ in range(2):
        stripped = XML_TAG_RE.sub(" ", stripped)
    stripped = " ".join(stripped.split()).strip()
    if not stripped:
        stripped = f"[{mtype}]" if mtype else "[消息]"
    return stripped[:8000]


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
        # bot 身份名集合（昵称+备注名；DB 自动补，__init__ 时 DB 未连先留空）
        self._bot_names = set()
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

    def _appmsg_summary(self, content: str) -> str | None:
        """appmsg（type 49 大类：引用回复/链接/卡片）→ 单行人类可读摘要。

        2026-11-29 实测事故：群友引用 bot 消息评论，wechatauto 把引用归为
        「文件/链接/卡片」，走 [{mtype}] {原文} 兜底——整段 appmsg XML（含
        refermsg 嵌套的 msgsource 签名/membercount）原样进消息文本，污染
        上下文且泄露 wxid。解析规则：
          - 带 refermsg：`[引用 {displayname}：{原话≤200字}] {title}`——title
            是引用者的新发言（往往带 @bot，at_me 文本匹配照常生效）；
          - 无 refermsg：`[链接/卡片] {title}`。
        解析失败返回 None（走原兜底，绝不因摘要失败丢消息）。"""
        try:
            import xml.etree.ElementTree as ET
            root = ET.fromstring(content)
            appmsg = root.find("appmsg") if root.tag == "msg" else root
            if appmsg is None:
                return None
            title = " ".join((appmsg.findtext("title") or "").split())
            refer = appmsg.find("refermsg")
            if refer is not None:
                ref_name = (refer.findtext("displayname") or "").strip()
                ref_content = (refer.findtext("content") or "")
                # 原话可能是嵌套 XML（引用的是引用/带 msgsource）——剥标签压行
                if "<" in ref_content:
                    ref_content = re.sub(r"<[^>]+>", " ", ref_content)
                ref_content = " ".join(ref_content.split())[:200]
                head = f"[引用 {ref_name}：{ref_content}]" if ref_name else "[引用]"
                return f"{head} {title}".strip() or head
            if title:
                return f"[链接/卡片] {title}"
            return None
        except Exception:
            return None

    @staticmethod
    def _sysmsg_summary(content: str) -> str:
        """系统消息 XML → 单行人类可读摘要（进窗口快照用）。

        sysmsgtemplate（入群邀请等）：取 <template> 模板文本，用 link_list 的
        成员 nickname 填充 $变量$（多人按 separator 连接）——只保留昵称，wxid
        不外泄。其余类型取全部 CDATA 纯文本兜底。解析失败返回 '[系统消息]'。"""

        def one(s: str) -> str:
            return " ".join(re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", s or "", flags=re.S).split())

        try:
            tpl = re.search(r"<template><!\[CDATA\[(.*?)\]\]></template>", content, re.S)
            if tpl:
                out = tpl.group(1)
                for link in re.finditer(r'<link name="([^"]+)"[^>]*>(.*?)</link>', content, re.S):
                    name, body = link.group(1), link.group(2)
                    members = re.findall(r"<nickname><!\[CDATA\[(.*?)\]\]></nickname>", body)
                    sep = re.search(r"<separator><!\[CDATA\[(.*?)\]\]></separator>", body)
                    if members:
                        out = out.replace(f"${name}$", (sep.group(1) if sep else "、").join(members))
                return (one(out)[:160] or "[系统消息]")
            texts = re.findall(r"<!\[CDATA\[(.*?)\]\]>", content, re.S)
            joined = one(" ".join(t for t in texts if t.strip()))[:160]
            return joined or "[系统消息]"
        except Exception:
            return "[系统消息]"

    def _map_message(self, db: WeChatDB, conv_id: str, m: dict) -> dict | None:
        content = m.get("content") or ""
        mtype = m.get("type") or ""
        is_group = self._conv_kind(conv_id) == "group"

        # 系统消息（type 10000）友好化（2026-11-29）：原始 sysmsg XML 进快照既
        # 污染模型上下文又泄露 wxid（入群邀请 sysmsgtemplate 带成员 wxid/nickname）。
        # 压成单行人类可读摘要；此类消息不作为触发消息（poll 循环按 raw.type 跳过），
        # 只经 _collect_window 进窗口快照。
        if mtype == "系统消息" and "<sysmsg" in content:
            return {
                "id": f"{m.get('shard', 'x')}:{m.get('local_id')}",
                "ts": int(m.get("create_time") or 0),
                "convKind": "group" if is_group else "private",
                "convId": conv_id,
                "senderId": "sys",
                "senderName": "系统",
                "text": self._sysmsg_summary(content),
                "atMe": False,
                "raw": {"type": mtype, "sortSeq": m.get("sort_seq"), "sys": True},
            }

        # 群消息正文剥离 sender 前缀（4.x DB 格式 sender_wxid:\n正文）
        text = content
        if is_group and ":\n" in content:
            text = content.split(":\n", 1)[1]

        # 图片消息：解密落盘 + ma_ 占位符原位替换（对齐 qq 入站范式）；失败降级
        # [图片] 前缀。占位符 id 随后经 memory-mcp 识别工具（chat_image_describe）看图。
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
            # 引用/链接/卡片（appmsg）友好化（2026-11-29）：引用 bot 被归「文件/
            # 链接/卡片」，原 XML 泄露进文本（含 wxid）——压成单行摘要。解析
            # 失败走原兜底。其余未知类型保持 [{mtype}] 前缀。
            # 注意传 text（群前缀已剥离）——content 带 `wxid:\n` 头会让
            # ElementTree 解析必然失败（实测踩过）。
            summary = None
            if "<appmsg" in text or "<msg>" in text:
                summary = self._appmsg_summary(text)
            text = (summary or f"[{mtype}] {text}").strip()

        sender_wxid = m.get("sender_username") or ""
        sender_name = ""
        if sender_wxid:
            try:
                sender_name = db.get_nickname(sender_wxid) or sender_wxid
            except Exception:
                sender_name = sender_wxid
        elif m.get("sender_id") == 2:
            sender_name = self.bot_nickname or "self"

        # bot 身份名零配置（2026-11-29 对齐 qq）：qq 的 atMention 读 OneBot 协议
        # 事件无需配置；微信 DB 无结构化 at 数据（wechatauto 未暴露 BytesExtra），
        # 只能文本匹配 @名字——这里从 DB 自动拉自己的昵称/备注名（get_self_info），
        # 未配 WX_BOT_NICKNAME 也能正确判定 at_me（qq get_login_info 同款零配置）。
        if is_group and not self._bot_names and self._db is not None:
            try:
                info = self._db.get_self_info()
                self._bot_names = {n for n in (info.get("nick_name"), info.get("remark")) if n}
            except Exception:
                self._bot_names = set()
        if self.bot_nickname:
            self._bot_names.add(self.bot_nickname)
        at_me = is_group and any(f"@{n}" in text for n in self._bot_names)

        # XML 泄露兜底闸（2026-11-29，一次性排除）：所有类型映射分支的出口统一
        # 过一道——未知/未来 XML 载荷类型（表情/voip/位置/视频号…）走 [{mtype}]
        # 兜底时不会再漏原始标签；已摘好的分支（占位符/摘要）零损伤。
        # 放在 at_me 之后：@判定基于未净化文本不受影响；净化后若剥出 @ 也在
        # 引用头里（appmsg 摘要已含 title 的 @），下一轮快照重放会正确判定。
        text = strip_xml_leak(text, str(mtype))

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
                # 系统消息不作为触发消息（2026-11-29）：入群邀请/撤回提示/拍一拍等
                # 只经 _collect_window 进快照（友好化单行文本），不触发 turn。
                # raw.type 来自 _map_message 映射（mtype 是其内部局部变量，poll 循环
                # 作用域拿不到——曾用 mtype 引发 NameError 500，2026-11-29 修复）。
                _raw_type = msg.get("raw", {}).get("type")
                if _raw_type == "系统消息":
                    continue
                # 媒体消息豁免 @ 预过滤（2026-11-29 媒体水位设计，防御纵深）：
                # 占位符无 @ 特征，预过滤会把图/语音挡在 bridge 引擎之前且水位
                # 照推（判定丢弃=已消费语义对媒体不成立——占位符必须登记成资产
                # 才有意义）。媒体恒上行，唤醒判定交给桥（引擎有 media 兜底）。
                if msg["convKind"] == "group" and self.require_at \
                        and not msg["atMe"] and _raw_type not in ("图片", "语音"):
                    _err(f"群@预过滤: {user} {msg['id']} type={_raw_type} "
                         f"text={(msg['text'] or '')[:30]!r}")
                    continue  # 群 @ 预过滤（4.3，媒体豁免）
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

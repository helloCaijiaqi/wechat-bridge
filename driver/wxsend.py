# -*- coding: utf-8 -*-
"""wxsend.py — 发送封装（P1 驱动层）

主通道 = wechatauto.quick_send（激活窗口 + 坐标 + OCR + 剪贴板粘贴），
verify=True 自动 DB 回读（sender_id=2）确认落地。库按原因码自愈
（UIA gate 被微信重启清零等），本层不吞原因码——原样透传给 server/bridge。

节流纪律（计划书 §4.1）：发送队列内置 ≥SEND_MIN_INTERVAL_S/条 错峰——
P0 实测「发送抢前台 + A 模式运维基线」，连发会连续抢前台，错峰防风控。
锁屏语义（P0 结论）：真锁屏不可发（secure desktop），失败原因码原样上抛，
由运维侧保证 A 模式（禁自动锁屏 + 关显示器），驱动不做锁屏补偿。

响应形状（与计划书 §4.1 对齐）：
    {"ok": bool, "channel": "bg"|"uia"|"keyboard"|"ocr",
     "verified": bool, "reason"?: str, "seconds"?: float}
"""
from __future__ import annotations

import os
import queue
import struct
import threading
import time

from wechatauto import quick_send
from wechatauto.guia import WeChatGUI

# 相邻两条发送的最小间隔（防风控错峰；计划书要求 ≥10s）
SEND_MIN_INTERVAL_S = 10.0
# 队列积压上限：超过直接 429（rate_limited），不做无限排队
SEND_QUEUE_MAX = 5

_CHANNEL_FALLBACK = "uia"  # quick_send 的主通道口径（激活窗口+坐标+OCR+粘贴）


class SendThrottler:
    """发送队列节流：worker 线程逐条出队，相邻两条间隔 ≥SEND_MIN_INTERVAL_S。

    enqueue() 在调用线程内同步等待「自己那条」发送完成——server 层 HTTP
    响应直接携带该条的 ok/verified/reason，无需回执查询通道。
    积压超过 SEND_QUEUE_MAX 时立即拒绝（rate_limited）。
    """

    def __init__(self, min_interval_s: float = SEND_MIN_INTERVAL_S,
                 max_pending: int = SEND_QUEUE_MAX, sender=None):
        self._min_interval = min_interval_s
        self._max_pending = max_pending
        self._send = sender or _quick_send_one
        self._q: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._last_sent_at = 0.0
        self._pending = 0
        self._worker = threading.Thread(target=self._run, daemon=True,
                                        name="wxsend-worker")
        self._worker.start()

    def pending(self) -> int:
        with self._lock:
            return self._pending

    def enqueue(self, task: dict) -> dict:
        """task = {conv_id, display_name, text, verify} → 单条发送结果 dict。

        同步等待完成；队列满时返回 rate_limited（不排队、不发送）。
        """
        with self._lock:
            if self._pending >= self._max_pending:
                return {"ok": False, "channel": _CHANNEL_FALLBACK,
                        "verified": False, "reason": "rate_limited",
                        "queued": False}
            self._pending += 1
        done = threading.Event()
        self._q.put({"task": task, "done": done})
        done.wait()  # worker 出队后置位；worker 是 daemon，异常也置位
        return task.get("_result") or {"ok": False, "reason": "worker_lost"}

    def _run(self) -> None:
        while True:
            item = self._q.get()
            task, done = item["task"], item["done"]
            try:
                # 错峰：距上一条实际发送不足间隔时，先睡满差额再发
                with self._lock:
                    wait = self._min_interval - (time.time() - self._last_sent_at)
                if wait > 0:
                    time.sleep(wait)
                result = self._send(task)
                with self._lock:
                    self._last_sent_at = time.time()
                task["_result"] = result
            except Exception as e:  # 任何异常都翻译成结构化失败，不丢回执
                task["_result"] = {"ok": False, "channel": _CHANNEL_FALLBACK,
                                   "verified": False,
                                   "reason": f"driver_error:{type(e).__name__}",
                                   "error": str(e)[:200]}
            finally:
                with self._lock:
                    self._pending -= 1
                done.set()


def _image_to_dib(image_path: str) -> bytes:
    """图片文件 → Windows DIB（CF_DIB）字节。

    库内 quick_send_image 走 CF_HDROP（文件句柄）——微信粘贴为**文件卡片**
    （实测 sender 消息 type=文件/链接/卡片），不是图片气泡。真图片消息要用
    位图（CF_DIB）粘贴：PIL 解码 → 24 位 BGR bottom-up + BITMAPINFOHEADER。
    GIF/动图取首帧（位图无动图语义）。"""
    from PIL import Image

    with Image.open(image_path) as img:
        img.load()
        if img.mode not in ("RGB",):
            img = img.convert("RGB")
        width, height = img.size
        # DIB 像素要求 bottom-up、BGR、每行 4 字节对齐
        flipped = img.transpose(Image.FLIP_TOP_BOTTOM)
        raw = flipped.tobytes("raw", "BGR")
        row_size = (width * 3 + 3) & ~3
        padding = b"\x00" * (row_size - width * 3)
        if padding:
            rows = [raw[y * width * 3:(y + 1) * width * 3] + padding
                    for y in range(height)]
            pixels = b"".join(rows)
        else:
            pixels = raw
    header = struct.pack(
        "<IiiHHIIiiII", 40, width, height, 1, 24, 0,
        len(pixels), 0, 0, 0, 0)  # biSizeImage/分辨率/色表全零（BI_RGB 可省）
    return header + pixels


def _set_dib_clipboard(dib: bytes) -> bool:
    import win32clipboard

    try:
        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            win32clipboard.SetClipboardData(win32clipboard.CF_DIB, dib)
        finally:
            win32clipboard.CloseClipboard()
        return True
    except Exception:
        return False


class _BitmapPasteChat(WeChatGUI):
    """覆写剪贴板写入为 CF_DIB 位图：复用 send_image 的全套 UIA 流程
    （会话切换/输入框探测/UIA 键序/草稿检测/回车），仅替换字节来源——
    微信把位图粘贴为**图片消息**（气泡），而库默认的 CF_HDROP 是文件卡片。"""

    _dib_bytes: bytes | None = None

    def copy_files_to_clipboard(self, paths):  # noqa: N802（覆写库内驼峰）
        if not self._dib_bytes:
            return False
        return _set_dib_clipboard(self._dib_bytes)


def _quick_send_image_one(task: dict) -> dict:
    """图片发送（CF_DIB 位图路线，2026-11-28）：图片气泡而非文件卡片。"""
    path = task["image"]
    if not os.path.isfile(path):
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": "image 路径不存在"}
    try:
        dib = _image_to_dib(path)
    except Exception as e:
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": f"image_decode_error:{type(e).__name__}",
                "error": str(e)[:200]}
    t0 = time.time()
    wx = _BitmapPasteChat()
    wx._dib_bytes = dib
    r = wx.send_image(path, task["display_name"],
                      verify=bool(task.get("verify", False)))
    elapsed = round(time.time() - t0, 2)
    d = r.to_dict() if hasattr(r, "to_dict") else dict(r)
    ok = bool(r.is_success) if hasattr(r, "is_success") else bool(d.get("ok"))
    reason = d.get("reason") or d.get("error") or (None if ok else "send_failed")
    return {
        "ok": ok,
        "channel": d.get("channel") or _CHANNEL_FALLBACK,
        "verified": bool(d.get("verify", d.get("verified", False))),
        "seconds": elapsed,
        **({"reason": str(reason)[:120]} if reason else {}),
    }


def _quick_send_one(task: dict) -> dict:
    """单条发送：quick_send 主通道 + verify 回读。原因码原样透传。"""
    t0 = time.time()
    # 2026-11-28 图片发送（对齐 qq sendImageV2）：task 带 image 路径时走
    # _quick_send_image_one（CF_DIB 位图 → 图片气泡）——同一队列/同一错峰
    # 纪律；caption 随图配文由桥侧拆成独立文本任务（微信无「图+文」原子发送）。
    if task.get("image"):
        return _quick_send_image_one(task)
    r = quick_send(task["text"], task["display_name"],
                   verify=bool(task.get("verify", True)))
    elapsed = round(time.time() - t0, 2)
    d = r.to_dict() if hasattr(r, "to_dict") else dict(r)
    ok = bool(r.is_success) if hasattr(r, "is_success") else bool(d.get("ok"))
    reason = d.get("reason") or d.get("error") or (None if ok else "send_failed")
    return {
        "ok": ok,
        "channel": d.get("channel") or _CHANNEL_FALLBACK,
        "verified": bool(d.get("verify", d.get("verified", False))),
        "seconds": elapsed,
        **({"reason": str(reason)[:120]} if reason else {}),
    }

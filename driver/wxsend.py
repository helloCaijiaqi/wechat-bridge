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


# ---------------------------------------------------------------------------
# 语音发送（2026-11-28 spike 定案）：微信 PC 有语音气泡通道——长按「发语音」
# 按钮（UIA mmui::XButton，鼠标 down 保持）→ 松手出录音浮层 → 点绿色发送。
# 录音源 = 默认录音设备；memory 合成 wav 注入走 VB-Cable 虚拟声卡：
#   临时切默认录音设备为 CABLE Output → 播放 wav 进 CABLE Input → 恢复原设备。
# spike 实测：键盘右 Alt 注入无效（自绘窗口不收）；外放拾音被静音裁剪不可用。
VOICE_RECORD_BTN_SUBSTR = "发语音"
VOICE_MAX_SECONDS = 55.0  # 微信单条语音上限 60s，留余量；>25s 会超 gateway 投递超时


def _find_cable_capture_id() -> str | None:
    """VB-Cable 录音端点 ID（{0.0.1.00000000}.{guid} 形态）；未装/禁用返回 None。"""
    import winreg

    base = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture"
    try:
        root = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, base)
    except OSError:
        return None
    with root:
        i = 0
        while True:
            try:
                guid = winreg.EnumKey(root, i)
            except OSError:
                break
            i += 1
            try:
                with winreg.OpenKey(root, guid) as k:
                    if winreg.QueryValueEx(k, "DeviceState")[0] != 1:
                        continue  # 只认 ACTIVE
                    with winreg.OpenKey(k, "Properties") as pk:
                        name = winreg.QueryValueEx(
                            pk, "{b3f8fa53-0004-438e-9003-51a46e139bfc},6")[0]
                if "CABLE" in str(name).upper():
                    return f"{{0.0.1.00000000}}.{guid}"
            except OSError:
                continue
    return None


def _default_capture_id() -> str | None:
    """当前默认录音设备端点 ID（发完恢复用）。COM IMMDeviceEnumerator。"""
    try:
        import comtypes
        from comtypes import CLSCTX_ALL, COMMETHOD, GUID, HRESULT
        from ctypes import POINTER, c_void_p
        from ctypes.wintypes import LPCWSTR

        class IMMDevice(comtypes.IUnknown):
            _iid_ = GUID('{D666063F-1587-4E43-81F1-B948E807363F}')
            _methods_ = [
                COMMETHOD([], HRESULT, 'Activate', (['in'], c_void_p), (['in'], c_void_p), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'OpenPropertyStore', (['in'], c_void_p), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'GetId', (['out'], POINTER(LPCWSTR))),
                COMMETHOD([], HRESULT, 'GetState', (['out'], POINTER(c_void_p))),
            ]

        class IMMDeviceEnumerator(comtypes.IUnknown):
            _iid_ = GUID('{A95664D2-9614-4F35-A746-DE8DB63617E6}')
            _methods_ = [
                COMMETHOD([], HRESULT, 'EnumAudioEndpoints', (['in'], c_void_p), (['in'], c_void_p), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'GetDefaultAudioEndpoint', (['in'], c_void_p), (['in'], c_void_p), (['out'], POINTER(IMMDevice))),
                COMMETHOD([], HRESULT, 'GetDevice', (['in'], LPCWSTR), (['out'], POINTER(IMMDevice))),
            ]

        enum = comtypes.CoCreateInstance(
            GUID('{BCDE0395-E52F-467C-8E3D-C4579291692E}'),
            interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
        dev = enum.GetDefaultAudioEndpoint(1, 0)  # eCapture=1, eConsole=0
        return str(dev.GetId())
    except Exception:
        return None


def _set_default_capture(endpoint_id: str) -> bool:
    """PolicyConfig COM 设默认录音设备（三个 role 全设，微信任一口径都跟随）。"""
    if not endpoint_id:
        return False
    try:
        import comtypes
        from comtypes import CLSCTX_ALL, COMMETHOD, GUID, HRESULT
        from ctypes import c_int, POINTER, c_void_p
        from ctypes.wintypes import LPCWSTR

        class IPolicyConfig(comtypes.IUnknown):
            _iid_ = GUID('{F8679F50-850A-41CF-9C72-430F290290C8}')
            _methods_ = [
                COMMETHOD([], HRESULT, 'GetMixFormat', (['in'], LPCWSTR), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'GetDeviceFormat', (['in'], LPCWSTR), (['in'], c_int), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'ResetDeviceFormat', (['in'], LPCWSTR)),
                COMMETHOD([], HRESULT, 'SetDeviceFormat', (['in'], LPCWSTR), (['in'], c_void_p), (['in'], c_void_p)),
                COMMETHOD([], HRESULT, 'GetProcessingPeriod', (['in'], LPCWSTR), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'SetProcessingPeriod', (['in'], LPCWSTR), (['in'], c_void_p)),
                COMMETHOD([], HRESULT, 'GetShareMode', (['in'], LPCWSTR), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'SetShareMode', (['in'], LPCWSTR), (['in'], c_void_p)),
                COMMETHOD([], HRESULT, 'GetPropertyValue', (['in'], LPCWSTR), (['in'], c_void_p), (['out'], POINTER(c_void_p))),
                COMMETHOD([], HRESULT, 'SetPropertyValue', (['in'], LPCWSTR), (['in'], c_void_p), (['in'], c_void_p)),
                COMMETHOD([], HRESULT, 'SetDefaultEndpoint', (['in'], LPCWSTR), (['in'], c_int)),
                COMMETHOD([], HRESULT, 'SetEndpointVisibility', (['in'], LPCWSTR), (['in'], c_int)),
            ]

        pcl = comtypes.CoCreateInstance(
            GUID('{870af99c-48d1-428c-92a5-16d2444f16c7e}'),
            interface=IPolicyConfig, clsctx=CLSCTX_ALL)
        for role in (0, 1, 2):  # Console / Multimedia / Communications
            pcl.SetDefaultEndpoint(endpoint_id, role)
        return True
    except Exception:
        return False


def _play_wav_on_device(wav_path: str, name_substr: str = "CABLE Input") -> bool:
    """wav 在指定输出设备上同步播放（sounddevice，wheel 自带 PortAudio）。"""
    import wave

    import sounddevice as sd

    dev_idx = None
    for idx, d in enumerate(sd.query_devices()):
        if d.get("max_output_channels", 0) > 0 and \
                name_substr.lower() in str(d.get("name", "")).lower():
            dev_idx = idx
            break
    if dev_idx is None:
        return False
    with wave.open(wav_path, "rb") as w:
        rate, ch, sw, frames = (w.getframerate(), w.getnchannels(),
                                w.getsampwidth(), w.readframes(w.getnframes()))
    dtype = {1: "int8", 2: "int16", 4: "int32"}.get(sw, "int16")
    out = sd.OutputStream(samplerate=rate, channels=ch, dtype=dtype,
                          device=dev_idx)
    out.start()
    try:
        out.write(frames)
    finally:
        out.stop()
        out.close()
    return True


def _quick_send_voice_one(task: dict) -> dict:
    """语音发送（2026-11-28）：VB-Cable 注入 + 长按录音按钮 + 浮层点发送。

    流程：找 CABLE 端点 → 记原默认录音设备 → 切 CABLE → 长按「发语音」→
    同步播放 wav（松手晚于播完 +0.3s）→ 点浮层发送 → finally 恢复原设备。
    VB-Cable 未装/禁用时显式失败（reason=vb_cable_missing），绝不静默降级。"""
    path = task.get("voice") or ""
    if not path or not os.path.isfile(path):
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": "voice 路径不存在"}

    import wave

    import ctypes

    try:
        with wave.open(path, "rb") as w:
            dur = w.getnframes() / max(1, w.getframerate())
    except Exception as e:
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": f"wav_invalid:{type(e).__name__}"}
    if dur <= 0.5:
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": "wav_too_short"}
    if dur > VOICE_MAX_SECONDS:
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": f"wav_too_long({dur:.0f}s>55s)"}

    cable_id = _find_cable_capture_id()
    if not cable_id:
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": "vb_cable_missing"}
    orig_id = _default_capture_id()

    u32 = ctypes.windll.user32
    DOWN, UP = 0x0002, 0x0004
    t0 = time.time()
    wx = WeChatGUI()
    ok = False
    reason = None
    try:
        if not wx.ensure_visible():
            return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                    "reason": "微信窗口不可见（可能锁屏/会话断开）"}
        display = task["display_name"]
        if display != getattr(wx, "_current_chat", None) or not wx.get_input_box():
            if not wx._open_chat_and_settle(display):
                return {"ok": False, "channel": _CHANNEL_FALLBACK,
                        "verified": False, "reason": f"无法打开会话：{display}"}
            wx._current_chat = display
        uia = wx._get_uia()
        win = uia._win
        btn = None
        for cand in (win.ButtonControl(searchDepth=30,
                                       Name='发语音 ( 按住右 Alt )'),):
            if cand.Exists(0.5, 0.1):
                btn = cand
                break
        if btn is None:
            btn = win.ButtonControl(searchDepth=30, Name='发语音(按住右 Alt)')
            if not btn.Exists(0.5, 0.1):
                return {"ok": False, "channel": _CHANNEL_FALLBACK,
                        "verified": False, "reason": "voice_btn_missing"}
        r = btn.BoundingRectangle
        x, y = (r.left + r.right) // 2, (r.top + r.bottom) // 2

        if not _set_default_capture(cable_id):
            return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                    "reason": "capture_switch_failed"}
        time.sleep(0.6)  # 等微信跟随默认设备切换
        try:
            u32.SetCursorPos(x, y)
            time.sleep(0.15)
            u32.mouse_event(DOWN, 0, 0, 0, 0)
            try:
                # 长按期间同步播放（播放完再撑 0.3s 确保松手前录音完整）
                _play_wav_on_device(path)
                time.sleep(0.3)
            finally:
                u32.mouse_event(UP, 0, 0, 0, 0)
            time.sleep(1.0)  # 等录音浮层出现
            send_btn = win.ButtonControl(searchDepth=30, Name='发送')
            if send_btn.Exists(1.0, 0.2):
                sr = send_btn.BoundingRectangle
                sx, sy = (sr.left + sr.right) // 2, (sr.top + sr.bottom) // 2
            else:
                sx, sy = x + 72, y  # 兜底：浮层发送在录音按钮右侧（spike 实测 +72）
            u32.SetCursorPos(sx, sy)
            time.sleep(0.15)
            u32.mouse_event(DOWN, 0, 0, 0, 0)
            u32.mouse_event(UP, 0, 0, 0, 0)
            ok = True
        finally:
            if orig_id:
                _set_default_capture(orig_id)  # 无论成败恢复原录音设备
    except Exception as e:
        reason = f"driver_error:{type(e).__name__}"
    elapsed = round(time.time() - t0, 2)
    return {
        "ok": ok,
        "channel": _CHANNEL_FALLBACK,
        "verified": False,  # DB 回读校验由 server 层补（口径同图片 verify=False）
        "seconds": elapsed,
        **({"reason": reason} if reason else {}),
    }


def _quick_send_one(task: dict) -> dict:
    """单条发送：quick_send 主通道 + verify 回读。原因码原样透传。"""
    t0 = time.time()
    # 2026-11-28 图片发送（对齐 qq sendImageV2）：task 带 image 路径时走
    # _quick_send_image_one（CF_DIB 位图 → 图片气泡）——同一队列/同一错峰
    # 纪律；caption 随图配文由桥侧拆成独立文本任务（微信无「图+文」原子发送）。
    # 语音发送（对齐 qq chat_voice_send）：task 带 voice 路径走
    # _quick_send_voice_one（VB-Cable 注入 → 语音气泡，spike 定案）。
    if task.get("image"):
        return _quick_send_image_one(task)
    if task.get("voice"):
        return _quick_send_voice_one(task)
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

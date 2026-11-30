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


def _dbg(msg: str) -> None:
    """mmsys 切默认设备诊断日志（2026-11-28 临时；恢复稳定后可降噪）。"""
    try:
        from wxread import _err
        _err(f"[mmsys] {msg}")
    except Exception:
        pass

# 相邻两条发送的最小间隔（防风控错峰；计划书要求 ≥10s）
SEND_MIN_INTERVAL_S = 10.0
# 队列积压上限：超过直接 429（rate_limited），不做无限排队
SEND_QUEUE_MAX = 5
# 内容级去重窗口（2026-11-29 实测事故：私聊单 turn 内 AI 两次 tool call 发送
# 逐字相同的文本——gateway actions 幂等按 callId 挡不住不同 callId 的重复调用，
# 两条都真实发出（间隔 14s=错峰间隔+UI 耗时，用户看到复读）。同会话+同文本在
# 窗口内重复入队 → 直接返回成功（deduped 回执，verified=true——内容确实已在
# 窗口里），不真发。窗口略小于错峰间隔即可覆盖「连发复读」；正常重发场景
# （用户说没收到）AI 会换措辞，不受影响。
SEND_DEDUP_WINDOW_S = 25.0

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
        # 内容级去重（send_text）：{conv_id: [(text_norm, ts), ...]}
        self._recent_texts: dict = {}
        self._worker = threading.Thread(target=self._run, daemon=True,
                                        name="wxsend-worker")
        self._worker.start()

    def pending(self) -> int:
        with self._lock:
            return self._pending

    def enqueue(self, task: dict) -> dict:
        """task = {conv_id, display_name, text, verify} → 单条发送结果 dict。

        同步等待完成；队列满时返回 rate_limited（不排队、不发送）——
        带 retryAfterMs（2026-11-29 重试语义）：按当前积压粗估队列清空时间
        （pending × 错峰间隔，下限一个间隔），让 AI 能区分「稍后可重试」与
        「真失败」，而不是按工具纪律直接放弃那条消息。
        """
        with self._lock:
            # 内容级去重（仅文本；图片/语音走 mediaId 内容寻址天然幂等）：
            # 同会话同文本在窗口内重复入队 → 返回 deduped 成功回执不真发。
            # 实测事故：单 turn 内模型两次 tool call 发逐字相同文案，两条都
            # 落库（间隔 14s）——callId 级幂等挡不住，必须在内容层兜底。
            # 两态语义：入队登记 pending（挡住发送中的重复调用）；worker 发送
            # 成功转 sent（继续挡窗口内复读），失败删除记录（合法重发放行）。
            text_norm = " ".join(str(task.get("text") or "").split())
            if text_norm and not task.get("media_path"):
                now_ts = time.time()
                bucket = self._recent_texts.setdefault(str(task.get("conv_id")), [])
                bucket[:] = [r for r in bucket
                             if now_ts - r[1] < SEND_DEDUP_WINDOW_S]
                if any(r[0] == text_norm for r in bucket):
                    return {"ok": True, "channel": _CHANNEL_FALLBACK,
                            "verified": True, "reason": "deduped",
                            "queued": False}
                bucket.append((text_norm, now_ts, task))
            if self._pending >= self._max_pending:
                eta_ms = int(self._pending * self._min_interval * 1000)
                return {"ok": False, "channel": _CHANNEL_FALLBACK,
                        "verified": False, "reason": "rate_limited",
                        "queued": False,
                        "retryAfterMs": max(int(self._min_interval * 1000), eta_ms)}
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
                    # 去重两态结算（2026-11-29）：发送成功 → pending 转 sent
                    #（记录留窗口内继续挡复读）；失败 → 删除记录（同文本合法
                    # 重发放行，不会因前次失败被 deduped 误吞）。
                    if result.get("ok"):
                        bucket = self._recent_texts.setdefault(
                            str(task.get("conv_id")), [])
                        for r in bucket:
                            if r[2] is task:
                                bucket[bucket.index(r)] = (r[0], r[1], "sent")
                                break
                    else:
                        bucket = self._recent_texts.get(str(task.get("conv_id")), [])
                        bucket[:] = [r for r in bucket if r[2] is not task]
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
    """当前默认录音设备端点 ID（发完恢复用）。pycaw 的 IMMDeviceEnumerator
    （comtypes 1.4.17 手写接口的接口 out 参数会被拒——pycaw 定义经大版本验证）。"""
    try:
        from comtypes import CLSCTX_ALL, CoCreateInstance

        from pycaw.constants import CLSID_MMDeviceEnumerator, EDataFlow, ERole
        from pycaw.pycaw import IMMDeviceEnumerator

        enum = CoCreateInstance(CLSID_MMDeviceEnumerator,
                                interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
        dev = enum.GetDefaultAudioEndpoint(EDataFlow.eCapture.value,
                                           ERole.eConsole.value)
        return str(dev.GetId())
    except Exception:
        return None


def _default_capture_name() -> str | None:
    """当前默认录音设备的 FriendlyName（mmsys 恢复用）。"""
    try:
        eid = _default_capture_id()
        if not eid or "." not in eid:
            return None
        guid = eid.rsplit(".", 1)[-1]
        import winreg

        key = winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE,
            rf"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{{{guid}}}"
            if not guid.startswith("{") else
            rf"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{guid}")
        with key, winreg.OpenKey(key, "Properties") as pk:
            # mmsys 列表项 Name = 端点 device description（如「麦克风」/
            # 「CABLE Output」），非 FriendlyName——恢复匹配必须用同字段
            return str(winreg.QueryValueEx(
                pk, "{a45c254e-df1c-4efd-8020-67d146a850e0},2")[0])
    except Exception:
        return None


def _set_default_capture(name_substr: str) -> bool:
    """mmsys.cpl UIA 设默认录音设备（PolicyConfig COM 在本机未注册，
    CoCreateInstance REGDB_E_CLASSNOTREV——声音控制面板是唯一官方路）。

    流程：开录制选项卡 → 选中名称匹配的列表项 → 「设为默认值」→ 确定。"""
    if not name_substr:
        return False
    try:
        import subprocess

        import comtypes

        import uiautomation as auto

        comtypes.CoInitialize()  # 发送在 worker 线程跑——COM 必须按线程初始化

        subprocess.Popen("control.exe mmsys.cpl,,1", shell=True)
        win = None
        deadline = time.time() + 8
        while time.time() < deadline and win is None:
            for c in auto.GetRootControl().GetChildren():
                if c.ClassName == "#32770" and "声音" in (c.Name or ""):
                    win = c
                    break
            if win is None:
                time.sleep(0.4)
        if win is None:
            _dbg(f"set_default({name_substr}): 未找到声音对话框")
            return False
        win.SetActive()  # Alt+S 快捷键发给前台窗口——必须先激活对话框
        time.sleep(0.3)
        lst = win.ListControl(searchDepth=6, AutomationId="1000")
        if not lst.Exists(2, 0.3):
            _dbg(f"set_default({name_substr}): 列表未找到")
            return False
        target = None
        for item in lst.GetChildren():
            if item.ControlTypeName == "ListItemControl" and \
                    name_substr.lower() in (item.Name or "").lower():
                target = item
                break
        if target is None:
            _dbg(f"set_default({name_substr}): 列表项未找到")
            return False
        try:
            target.GetSelectionItemPattern().Select()  # 不依赖前台
        except Exception as e:
            _dbg(f"set_default({name_substr}): Select 异常 {type(e).__name__}")
        time.sleep(0.4)
        # 「设为默认值」SplitButton（aid=1002）：优先 Invoke，Alt+S 兜底
        switched = False
        try:
            btn = win.ButtonControl(searchDepth=8, AutomationId="1002")
            if btn.Exists(1, 0.3) and btn.IsEnabled:
                btn.GetInvokePattern().Invoke()
                switched = True
        except Exception as e:
            _dbg(f"set_default({name_substr}): 按钮 Invoke 异常 {type(e).__name__}")
        if not switched:
            _dbg(f"set_default({name_substr}): 走 Alt+S 兜底")
            win.SendKeys("{Alt}s")
        time.sleep(0.4)
        ok_btn = win.ButtonControl(searchDepth=4, Name="确定")
        if ok_btn.Exists(1, 0.3):
            try:
                ok_btn.GetInvokePattern().Invoke()
            except Exception:
                win.SendKeys("{Enter}")
        return True
    except Exception as e:
        try:
            from wxread import _err
            _err(f"_set_default_capture({name_substr}) 异常: {type(e).__name__}: {e}")
        except Exception:
            pass
        return False


def _play_wav_on_device(wav_path: str, name_substr: str = "CABLE Input") -> bool:
    """wav 在 VB-Cable 播放端同步播放（sounddevice / PortAudio）。

    2026-11-28 真机教训（语音气泡「时长对但内容静音」的根因）：
    - 同一 CABLE Input 在 sd 枚举里有 MME / DirectSound / WASAPI 多份副本，
      必须选 **Windows WASAPI 版**；MME 版写入不进虚拟线，微信录到静音；
    - 必须按驱动原生 **48000 Hz** 播放（控制面板 Internal SR；其它采样率
      在 WASAPI 端点上是 Invalid sample rate 或交付静音）；
    - wav 非 48k 时逐通道线性重采样（语音可懂度足够，避免额外依赖）。
    验证：WASAPI 播 × WASAPI 原生捕获（微信同款 API）满幅录回。
    """
    import wave

    import numpy as np
    import sounddevice as sd

    RATE = 48000
    hostapis = [sd.query_hostapis(i)["name"]
                for i in range(len(sd.query_hostapis()))]
    candidates = []
    for idx, d in enumerate(sd.query_devices()):
        if d.get("max_output_channels", 0) > 0 and \
                name_substr.lower() in str(d.get("name", "")).lower():
            candidates.append((idx, hostapis[d["hostapi"]]))
    pick = next((x for x in candidates if "WASAPI" in x[1]),
                candidates[0] if candidates else None)
    if pick is None:
        return False
    dev_idx, dev_api = pick
    _dbg(f"[voice] play device=[{dev_idx}] {dev_api} rate={RATE}")

    with wave.open(wav_path, "rb") as w:
        rate, ch, sw, frames = (w.getframerate(), w.getnchannels(),
                                w.getsampwidth(), w.readframes(w.getnframes()))
    # WAV 采样宽度 → sounddevice/numpy dtype（8bit 为 unsigned；24bit 罕见不支持）
    np_dtype = {1: np.uint8, 2: np.int16, 4: np.int32}.get(sw)
    if np_dtype is None:
        return False  # GPT-SoVITS 产物 16/32bit，24bit 不支持
    data = np.frombuffer(frames, dtype=np_dtype)
    if ch > 1:
        data = data.reshape(-1, ch)
    if rate != RATE:
        n_out = max(1, int(round(len(data) * RATE / rate)))
        src_x = np.arange(len(data))
        dst_x = np.linspace(0, len(data) - 1, n_out)
        if ch > 1:
            data = np.stack([np.interp(dst_x, src_x, data[:, c].astype(np.float64))
                             for c in range(ch)], axis=1)
        else:
            data = np.interp(dst_x, src_x, data.astype(np.float64))
        data = np.round(data).astype(np_dtype)
    sd_dtype = {1: "uint8", 2: "int16", 4: "int32"}[sw]
    out = sd.OutputStream(samplerate=RATE, channels=ch, dtype=sd_dtype,
                          device=dev_idx)
    out.start()
    try:
        out.write(np.ascontiguousarray(data))
    finally:
        out.stop()
        out.close()
    return True


def _wait_wechat_capture_active(cable_id: str, wx_pid: int, timeout: float = 15.0):
    """轮询微信捕获会话在 CABLE Output 上变 active（2026-11-28 时序修复）。

    真机实测：默认设备切换后微信录音流建立可滞后 10s+（综合会话监控证据：
    切换完成 13:44:43 → 微信会话 active 13:44:55）；此前「长按即播放」会把
    整段 wav 播在微信尚未开始录音的空窗里——气泡只剩 2s 静音。
    返回等待秒数；超时返回 None（调用方仍继续播放兜底）。"""
    import comtypes
    import ctypes

    from comtypes import CLSCTX_ALL, CoCreateInstance, POINTER
    from pycaw.constants import CLSID_MMDeviceEnumerator
    from pycaw.pycaw import (IAudioSessionControl2, IAudioSessionEnumerator,
                             IAudioSessionManager, IAudioSessionManager2,
                             IMMDeviceEnumerator)
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            comtypes.CoInitialize()
            en = CoCreateInstance(CLSID_MMDeviceEnumerator,
                                  interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
            dev = en.GetDevice(cable_id)
            mgr = ctypes.cast(dev.Activate(IAudioSessionManager._iid_, CLSCTX_ALL, None),
                              POINTER(IAudioSessionManager)).QueryInterface(
                                  IAudioSessionManager2)
            enum = mgr.GetSessionEnumerator()
            for i in range(enum.GetCount()):
                try:
                    ctl2 = enum.GetSession(i).QueryInterface(IAudioSessionControl2)
                    if ctl2.GetProcessId() == wx_pid and ctl2.GetState() == 1:
                        return round(time.time() - t0, 1)
                except Exception:
                    continue
        except Exception:
            pass
        time.sleep(0.4)
    return None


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

    if not _find_cable_capture_id():
        return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                "reason": "vb_cable_missing"}
    import comtypes

    comtypes.CoInitialize()  # worker 线程 COM 初始化（pycaw/uiautomation 都依赖）
    orig_name = _default_capture_name()  # 切换前记录（mmsys 恢复用显示名）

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

        if not _set_default_capture("CABLE Output"):
            return {"ok": False, "channel": _CHANNEL_FALLBACK, "verified": False,
                    "reason": "capture_switch_failed"}
        time.sleep(0.6)  # 等微信跟随默认设备切换
        # 注：曾尝试 soundcard 预热捕获通路——与 sounddevice 同进程冲突导致
        # PortAudio C 层崩溃（driver 进程直接死亡），严禁在同进程混用两者。
        # mmsys 对话框抢过前台：重新前置微信（长按按钮需要前台）
        u32.SetForegroundWindow(int(wx.main_hwnd))
        time.sleep(0.5)
        try:
            # 注：曾试「按住右 Alt」键盘方案——按住 Alt 使前台窗口进入 Win32
            # 菜单模态循环、阻塞消息泵，PortAudio/WASAPI 初始化直接死锁，
            # 微信 UI 也被卡住（录音会话从不 active）。禁用，保留鼠标长按。
            u32.SetCursorPos(x, y)
            time.sleep(0.15)
            u32.mouse_event(DOWN, 0, 0, 0, 0)
            try:
                # 时序修复：等微信录音会话真正 active 再播放
                # （否则整段 wav 播在微信录音流建立前的空窗 → 气泡只剩静音）
                wx_pid = ctypes.c_ulong(0)
                u32.GetWindowThreadProcessId(int(wx.main_hwnd),
                                             ctypes.byref(wx_pid))
                waited = _wait_wechat_capture_active(_find_cable_capture_id(),
                                                     wx_pid.value, timeout=15.0)
                if waited is None:
                    try:
                        from wxread import _err
                        _err("send_voice 微信录音会话 15s 未 active，照常播放兜底")
                    except Exception:
                        pass
                else:
                    _dbg(f"[voice] 微信录音 active（等 {waited}s）→ 开始播放")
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
            if orig_name and not _set_default_capture(orig_name):
                try:  # 恢复失败必须可见（默认设备滞留 CABLE 影响用户麦克风）
                    from wxread import _err
                    _err(f"send_voice 录音设备恢复失败: {orig_name}")
                except Exception:
                    pass
    except Exception as e:
        import traceback

        reason = f"driver_error:{type(e).__name__}"
        try:
            from wxread import _err
            _err(f"send_voice traceback: {traceback.format_exc()[-800:]}")
        except Exception:
            pass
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

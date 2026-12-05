# -*- coding: utf-8 -*-
"""发送期间综合监控：三 role 默认捕获设备 + CABLE/麦克风端点会话时间线。"""
import comtypes
import ctypes
import json
import sys
import threading
import time
import urllib.request

sys.path.insert(0, r'C:\wechat-bridge\driver')
from comtypes import CLSCTX_ALL, CoCreateInstance, POINTER  # noqa: E402
from pycaw.constants import CLSID_MMDeviceEnumerator  # noqa: E402
from pycaw.pycaw import (IMMDeviceEnumerator, IAudioSessionManager,  # noqa: E402
                         IAudioSessionManager2, IAudioSessionEnumerator,
                         IAudioSessionControl2)

from wxsend import _find_cable_capture_id, _default_capture_id  # noqa: E402

CABLE_ID = _find_cable_capture_id()
# 麦克风 id（注册表/枚举：找非 CABLE 的捕获端点）
comtypes.CoInitialize()
en = CoCreateInstance(CLSID_MMDeviceEnumerator, interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
coll = en.EnumAudioEndpoints(1, 1)  # eCapture, ACTIVE
mic_id = None
for i in range(coll.GetCount()):
    d = coll.Item(i)
    if d.GetId() != CABLE_ID:
        mic_id = d.GetId()
        break
print(f'CABLE={CABLE_ID[-16:]}  MIC={str(mic_id)[-16:] if mic_id else None}')


def sessions_on(device_id):
    en2 = CoCreateInstance(CLSID_MMDeviceEnumerator, interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
    try:
        dev = en2.GetDevice(device_id)
    except Exception:
        return {}
    try:
        mgr_raw = dev.Activate(IAudioSessionManager._iid_, CLSCTX_ALL, None)
        mgr = ctypes.cast(mgr_raw, POINTER(IAudioSessionManager)).QueryInterface(IAudioSessionManager2)
        enum = mgr.GetSessionEnumerator()
        out = {}
        for i in range(enum.GetCount()):
            try:
                ctl2 = enum.GetSession(i).QueryInterface(IAudioSessionControl2)
                out[ctl2.GetProcessId()] = ctl2.GetState()
            except Exception:
                continue
        return out
    except Exception:
        return {}


def role_default(role):
    try:
        d = en.GetDefaultAudioEndpoint(1, role)
        return d.GetId()[-16:]
    except Exception:
        return '?'


stop = threading.Event()


def monitor():
    comtypes.CoInitialize()
    while not stop.is_set():
        try:
            r = [role_default(0)[-6:] == CABLE_ID[-6:], role_default(1)[-6:] == CABLE_ID[-6:],
                 role_default(2)[-6:] == CABLE_ID[-6:]]
            cs = sessions_on(CABLE_ID)
            ms = sessions_on(mic_id) if mic_id else {}
            wx_c = {p: s for p, s in cs.items() if p != 0}
            wx_m = {p: s for p, s in ms.items() if p != 0}
            print(f'{time.strftime("%H:%M:%S")} roles[con/mul/com]={r} '
                  f'CABLE会话={wx_c} MIC会话={wx_m}')
        except Exception as e:
            print('monitor err', type(e).__name__)
        time.sleep(0.8)


th = threading.Thread(target=monitor)
th.start()
body = json.dumps({"convId": "filehelper", "convKind": "private",
                   "voice": r"C:\memory-mcp\audios\deepseek-whale\calm.wav"}).encode()
req = urllib.request.Request('http://127.0.0.1:8377/send-voice', data=body,
                             headers={'Content-Type': 'application/json'})
t0 = time.time()
with urllib.request.urlopen(req, timeout=120) as resp:
    print('send:', resp.read().decode(), f'({time.time()-t0:.1f}s)')
time.sleep(1.5)
stop.set()
th.join()

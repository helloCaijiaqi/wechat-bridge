# -*- coding: utf-8 -*-
"""微信录音期间监控 CABLE Output 捕获端点的音频会话（进程 pid）。

判定：微信 pid 出现=微信跟随切换在读线（静音→读静音问题）；
     不出现=微信没跟随切换（仍在录麦克风）。
"""
import ctypes
import sys
import threading
import time

sys.path.insert(0, r'C:\wechat-bridge\driver')
import comtypes  # noqa: E402
from comtypes import CLSCTX_ALL, CoCreateInstance, GUID, POINTER, IUnknown  # noqa: E402
from pycaw.constants import CLSID_MMDeviceEnumerator  # noqa: E402
from pycaw.pycaw import (IMMDeviceEnumerator, IAudioSessionManager,  # noqa: E402
                         IAudioSessionManager2, IAudioSessionEnumerator,
                         IAudioSessionControl2)
import json
import urllib.request  # noqa: E402

from wxsend import _find_cable_capture_id  # noqa: E402


def sessions_on(device_id: str):
    comtypes.CoInitialize()
    en = CoCreateInstance(CLSID_MMDeviceEnumerator,
                          interface=IMMDeviceEnumerator, clsctx=CLSCTX_ALL)
    try:
        dev = en.GetDevice(device_id)
    except Exception:
        return {}
    mgr_raw = dev.Activate(IAudioSessionManager._iid_, CLSCTX_ALL, None)
    mgr = ctypes.cast(mgr_raw, POINTER(IAudioSessionManager)).QueryInterface(
        IAudioSessionManager2)
    enum = mgr.GetSessionEnumerator()
    out = {}
    for i in range(enum.GetCount()):
        try:
            ctl = enum.GetSession(i)
            ctl2 = ctl.QueryInterface(IAudioSessionControl2)
            pid = ctl2.GetProcessId()
            st = ctl2.GetState()
            out[pid] = st
        except Exception:
            continue
    return out


def pid_name(pid):
    try:
        import psutil
        return psutil.Process(pid).name()
    except Exception:
        try:
            import subprocess
            r = subprocess.run(f'tasklist /FI "PID eq {pid}" /FO CSV /NH',
                               shell=True, capture_output=True, text=True, timeout=5)
            line = r.stdout.strip().splitlines()
            return line[0].split('","')[0].strip('"') if line else str(pid)
        except Exception:
            return str(pid)


cable_id = _find_cable_capture_id()
print('CABLE Output id:', cable_id)

seen = {}
stop = threading.Event()


def monitor():
    while not stop.is_set():
        try:
            cur = sessions_on(cable_id)
            for pid, st in cur.items():
                if pid not in seen:
                    seen[pid] = True
                    print(f'>>> 会话出现: pid={pid} {pid_name(pid)} state={st} t={time.strftime("%H:%M:%S")}')
        except Exception:
            pass
        time.sleep(0.4)


th = threading.Thread(target=monitor)
th.start()

body = json.dumps({"convId": "filehelper", "convKind": "private",
                   "voice": r"C:\memory-mcp\audios\deepseek-whale\calm.wav"}).encode()
req = urllib.request.Request('http://127.0.0.1:8377/send-voice', data=body,
                             headers={'Content-Type': 'application/json'})
t0 = time.time()
with urllib.request.urlopen(req, timeout=120) as resp:
    print('send:', resp.read().decode(), f'({time.time()-t0:.1f}s)')
time.sleep(2)
stop.set()
th.join()
if not seen:
    print('>>> 全程没有任何进程会话挂在 CABLE Output 上——微信没跟随切换！')

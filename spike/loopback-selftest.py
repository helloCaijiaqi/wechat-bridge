# -*- coding: utf-8 -*-
"""spike v7c：端点音量检查/修复 + 回环重测。"""
import ctypes
import sys
import time

sys.path.insert(0, r'C:\wechat-bridge\driver')
import numpy as np  # noqa: E402
import sounddevice as sd  # noqa: E402

from pycaw.pycaw import AudioUtilities, IAudioEndpointVolume  # noqa: E402
import warnings  # noqa: E402

warnings.filterwarnings('ignore')
from wxsend import _set_default_capture  # noqa: E402


def endpoint_vol(name_substr):
    for d in AudioUtilities.GetAllDevices():
        if name_substr.lower() in str(getattr(d, 'FriendlyName', '')).lower():
            raw = d._dev.Activate(IAudioEndpointVolume._iid_, 1, None)
            return ctypes.cast(raw, ctypes.POINTER(IAudioEndpointVolume))
    return None


for name in ('CABLE Input', 'CABLE Output'):
    vol = endpoint_vol(name)
    if vol is None:
        print(f'{name}: 端点未找到')
        continue
    v, m = vol.GetMasterVolumeLevelScalar(), vol.GetMute()
    print(f'{name}: vol={v:.2f} mute={m}')
    if v < 0.99 or m:
        vol.SetMute(0, None)
        vol.SetMasterVolumeLevelScalar(1.0, None)
        print(f'  → 已修复: vol={vol.GetMasterVolumeLevelScalar():.2f} mute={vol.GetMute()}')

# 回环重测
recs = [i for i, d in enumerate(sd.query_devices())
        if d.get('max_input_channels', 0) > 0 and 'cable output' in d['name'].lower()]
plays = [i for i, d in enumerate(sd.query_devices())
         if d.get('max_output_channels', 0) > 0 and 'cable input' in d['name'].lower()]
print('切 CABLE:', _set_default_capture('CABLE Output'))
time.sleep(0.8)
rate, ch, dur = 48000, 1, 3.0
rec = sd.InputStream(samplerate=rate, channels=ch, dtype='int16', device=recs[0])
play = sd.OutputStream(samplerate=rate, channels=ch, dtype='int16', device=plays[0])
t = np.arange(int(rate * dur)) / rate
tone = (np.sin(2 * np.pi * 440 * t) * 20000).astype(np.int16)
try:
    rec.start()
    play.start()
    play.write(tone)
    time.sleep(dur)
finally:
    data, _ = rec.read(int(rate * dur))
    rec.stop(); play.stop(); rec.close(); play.close()
arr = data.flatten().astype(np.float64)
rms = float(np.sqrt(np.mean(arr ** 2)))
print(f'回环 RMS: {rms:.0f} ({rms/32768*100:.2f}% FS) peak={float(np.max(np.abs(arr))):.0f}')
print('恢复麦克风:', _set_default_capture('麦克风'))
print('判定:', '✅ 回环通了（端点音量问题）' if rms > 400 else '❌ 仍无信号（另有原因）')

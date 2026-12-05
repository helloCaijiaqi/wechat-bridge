# -*- coding: utf-8 -*-
"""修复后端到端自环：24kHz wav → _play_wav_on_device → WASAPI 捕获录回。"""
import sys
import threading
import time
import wave

sys.path.insert(0, r'C:\wechat-bridge\driver')
from wxsend import _play_wav_on_device  # noqa: E402  (comtypes 需最先初始化 COM)
import numpy as np  # noqa: E402
import soundcard as sc  # noqa: E402

WAV = r'C:\wechat-bridge\spike\test-24k.wav'
SR, DUR = 24000, 2.3
t = np.arange(int(SR * DUR)) / SR
sig = (np.sin(2 * np.pi * 440 * t) * 18000).astype(np.int16)
with wave.open(WAV, 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes(sig.tobytes())
print(f'测试 wav: 24kHz {DUR}s mono')

result = {}


def player():
    result['play_ok'] = _play_wav_on_device(WAV)


th = threading.Thread(target=player)
th.start()
time.sleep(0.8)
mic = next(m for m in sc.all_microphones()
           if 'CABLE Output' in m.name and not m.isloopback)
with mic.recorder(samplerate=48000, channels=1) as r:
    data = r.record(numframes=int(48000 * 1.4))
th.join()
arr = data[:, 0] * 32768
rms = float(np.sqrt(np.mean(arr ** 2)))
print(f'play_ok={result.get("play_ok")}  录回 RMS={rms:.0f} peak={float(np.max(np.abs(arr))):.0f}')
print('判定:', '修复生效——微信同款 WASAPI 捕获能读到内容!' if rms > 1000 else '仍静音')

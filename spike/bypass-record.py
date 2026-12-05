# -*- coding: utf-8 -*-
"""旁路录音：发送全程录 CABLE Output，逐秒 RMS 时间戳还原时间线。"""
import json
import sys
import threading
import time
import urllib.request

sys.path.insert(0, r'C:\Users\user\AppData\Local\Programs\Python\Python310\Lib\site-packages')
import numpy as np  # noqa: E402
import soundcard as sc  # noqa: E402

RATE = 16000
TOTAL = 60
mic = next(m for m in sc.all_microphones()
           if 'CABLE Output' in m.name and not m.isloopback)
print(f'{time.strftime("%H:%M:%S")} 旁路录音开始（{TOTAL}s）')


def sender():
    time.sleep(1.0)
    body = json.dumps({"convId": "filehelper", "convKind": "private",
                       "voice": r"C:\memory-mcp\audios\deepseek-whale\calm.wav"}).encode()
    req = urllib.request.Request('http://127.0.0.1:8377/send-voice', data=body,
                                 headers={'Content-Type': 'application/json'})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=150) as resp:
        print(f'{time.strftime("%H:%M:%S")} send: {resp.read().decode()} ({time.time()-t0:.1f}s)')


th = threading.Thread(target=sender)
th.start()
time.sleep(1.0)
with mic.recorder(samplerate=RATE, channels=1) as rec:
    for i in range(TOTAL):
        data = rec.record(numframes=RATE)
        arr = data[:, 0] * 32768
        rms = float(np.sqrt(np.mean(arr ** 2)))
        bar = '#' * min(60, int(rms / 300))
        if rms > 50 or i % 5 == 0:
            print(f'{time.strftime("%H:%M:%S")} t={i:02d}s RMS={rms:7.0f} {bar}')
th.join()
print('结束')

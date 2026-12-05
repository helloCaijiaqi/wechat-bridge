# -*- coding: utf-8 -*-
"""spike v7h：进程分离验证——A 进程播放进 CABLE Input，B 进程从 CABLE Output 录。"""
import subprocess
import sys
import time

sys.path.insert(0, r'C:\wechat-bridge\driver')
import numpy as np  # noqa: E402
import sounddevice as sd  # noqa: E402

from wxsend import _default_capture_id, _set_default_capture  # noqa: E402

PY = r'C:\Users\user\AppData\Local\Programs\Python\Python310\python.exe'

PLAYER = r'''
import sys, numpy as np, sounddevice as sd
plays = [i for i, d in enumerate(sd.query_devices())
         if d.get("max_output_channels", 0) > 0 and "cable input" in d["name"].lower()]
rate, dur = 48000, 5.0
t = np.arange(int(rate*dur))/rate
tone = (np.sin(2*np.pi*440*t)*25000).astype(np.int16)
play = sd.OutputStream(samplerate=rate, channels=1, dtype="int16", device=plays[0])
play.start(); play.write(tone); time.sleep(dur); play.stop(); play.close()
'''.replace('import sys', 'import time, sys')

print('切 CABLE:', _set_default_capture('CABLE Output'))
time.sleep(1.0)

proc = subprocess.Popen([PY, '-c', PLAYER])
time.sleep(1.5)  # 等播放开始

rate, dur = 48000, 3.0
recs = [i for i, d in enumerate(sd.query_devices())
        if d.get('max_input_channels', 0) > 0 and 'cable output' in d['name'].lower()]
apis = [sd.query_hostapis(i)['name'] for i in range(len(sd.query_hostapis()))]
for rec_idx in recs:
    api = apis[sd.query_devices(rec_idx)['hostapi']]
    if 'KS' in api:
        continue
    try:
        rec = sd.InputStream(samplerate=rate, channels=2, dtype='int16', device=rec_idx)
        rec.start()
        time.sleep(dur)
        data, _ = rec.read(int(rate * dur))
        rec.stop(); rec.close()
        arr = data.reshape(-1, 2).astype(np.float64)
        rms = float(np.sqrt(np.mean(arr ** 2)))
        print(f'分离进程 录音[{rec_idx}]({api}): RMS={rms:.0f} {"✅有信号" if rms > 400 else "无"}')
    except Exception as e:
        print(f'分离进程 录音[{rec_idx}]({api}) 异常: {type(e).__name__}: {str(e)[:70]}')

proc.wait()
print('播放进程退出:', proc.returncode)
print('恢复麦克风:', _set_default_capture('麦克风'))

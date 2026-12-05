# -*- coding: utf-8 -*-
"""直接调用 asr-svc 转写落盘语音，定位解析失败环节。"""
import base64
import json
import sys
import urllib.request
import wave

p = r'C:\memory-mcp\state\data\media\wx\audio\ma_10a1e14ab3d2.in.wav'
with wave.open(p, 'rb') as w:
    print('wav: rate=%d ch=%d sw=%d dur=%.2fs' % (
        w.getframerate(), w.getnchannels(), w.getsampwidth(),
        w.getnframes() / w.getframerate()))
    data = w.readframes(w.getnframes())

body = json.dumps({'audioBase64': base64.b64encode(data).decode(),
                   'mime': 'audio/wav'}).encode()
req = urllib.request.Request('http://127.0.0.1:18102/transcribe', data=body,
                             headers={'Content-Type': 'application/json'})
try:
    with urllib.request.urlopen(req, timeout=60) as resp:
        print('asr:', resp.read().decode())
except Exception as e:
    body_txt = ''
    if hasattr(e, 'read'):
        try:
            body_txt = e.read().decode()
        except Exception:
            pass
    print('asr fail:', e, body_txt)

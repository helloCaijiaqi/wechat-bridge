"""探测 wechatauto 库：消息行是否有 BytesExtra / 结构化 at 数据。"""
import inspect
import re
from wechatauto import WeChatDB

src = inspect.getsource(WeChatDB)
for pat in ('bytes_extra', 'BytesExtra', 'at_user', 'atuser', 'atlist', 'at_wxid', 'extra_buffer'):
    hits = re.findall(pat, src, re.I)
    print(f"{pat}: {len(hits)} 处")

# SELECT 列清单
m = re.search(r"SELECT\s+([^\"']{50,400})FROM", src)
if m:
    print('SELECT 列片段:', m.group(1)[:400].replace('\n', ' '))

# _msg_row_to_dict 返回的字段（找 return dict / "xxx": 模式）
src2 = inspect.getsource(WeChatDB._msg_row_to_dict)
fields = re.findall(r'"(\w+)":', src2)
print('消息行字段:', sorted(set(fields)))

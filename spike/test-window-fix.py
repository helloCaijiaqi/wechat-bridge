import sys
sys.path.insert(0, 'driver')
from wxread import WeChatDB, WxReader

db = WeChatDB()
reader = WxReader.__new__(WxReader)
reader._db = db
user = 'wxid_q2r28tywkc0k22'
msgs = db.get_messages(user, limit=1)  # 最新在前：msgs[0] 为会话最新一条
m = msgs[0]
anchor = int(m['sort_seq'])
mid = f"{m['shard']}:{m['local_id']}"
win = reader._collect_window(db, user, anchor, 10, mid)
print(f"anchor={anchor} exclude={mid} 采集 {len(win)} 条")
for w in win[-3:]:
    print(f"  [{w['senderName']}] {w['text'][:40]}")

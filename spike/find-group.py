"""查群名对应的 chatroom id（contact 库按昵称/备注名模糊匹配）。"""
from wechatauto import WeChatDB

db = WeChatDB()
target = "机器人测试"
rows = []
for rel, path, _ in getattr(db, "_db_files", []):
    if "contact" not in rel:
        continue
    import sqlite3
    conn = db._open(rel)
    try:
        cur = conn.execute(
            "SELECT username, nick_name, remark FROM contact "
            "WHERE username LIKE '%@chatroom' AND (nick_name LIKE ? OR remark LIKE ?) LIMIT 5",
            (f"%{target}%", f"%{target}%"),
        )
        rows = cur.fetchall()
    finally:
        conn.close()
    if rows:
        break

for r in rows:
    print(f"id={r[0]}  昵称={r[1]}  备注={r[2]}")
if not rows:
    print("未找到匹配群——打印所有 chatroom 会话（前 10）供人工确认：")
    for rel, path, _ in getattr(db, "_db_files", []):
        if "contact" not in rel:
            continue
        import sqlite3
        conn = db._open(rel)
        cur = conn.execute(
            "SELECT username, nick_name FROM contact WHERE username LIKE '%@chatroom' LIMIT 10"
        )
        for r in cur.fetchall():
            print(f"  id={r[0]}  昵称={r[1]}")
        conn.close()
        break

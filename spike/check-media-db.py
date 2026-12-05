# -*- coding: utf-8 -*-
import sqlite3

db = sqlite3.connect(r'file:C:\memory-mcp\state\data\memory.db?mode=ro', uri=True)
q = ("SELECT id,kind,status,substr(desc,1,40),substr(source_path,-40) "
     "FROM media_asset WHERE platform='wx' ORDER BY rowid DESC LIMIT 6")
for row in db.execute(q):
    print(row)

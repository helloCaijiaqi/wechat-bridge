import sqlite3
db = sqlite3.connect(r'file:C:\memory-mcp\state\data\memory.db?mode=ro', uri=True)
rows = list(db.execute("SELECT id,kind,status,substr(desc,1,30),source_path FROM media_asset WHERE id='ma_d33b42682dfd'"))
print('asset:', rows if rows else 'NOT FOUND')

"""Dựng khuôn Postgres từ mọi migration của cây đang thử. Chạy: python khuon.py <cây> <tên khuôn>
Dùng ``khuon_924.py`` (chép từ ``AVER-TIEN-DO/muc-cho-antigravity/kem-lo31/1024-khung/c24/khung/khuon_924.py.txt``)."""
import os, sys, pathlib, subprocess
for _bien in ('PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'):
    os.environ.pop(_bien, None)
_chan = pathlib.Path(__file__).resolve().parent / 'chan.sh'
if subprocess.run(['bash', str(_chan), '^tpl_[a-z0-9_]+$', sys.argv[2]]).returncode:
    sys.exit(2)
PG_PORT = os.environ.get('PG_PORT', '5989')
PG_USER = os.environ.get('PG_USER', 'postgres')
os.environ['TEST_PG_URL'] = f'postgres://{PG_USER}@127.0.0.1:{PG_PORT}/postgres'
import khuon_924 as k
k.TEST_PG_URL = os.environ['TEST_PG_URL']
k.MIGRATIONS = pathlib.Path(sys.argv[1]) / 'backend' / 'migrations'
ten = k._build_template()
k._must(k._psql('postgres', '-c', f'DROP DATABASE IF EXISTS {sys.argv[2]}'))
k._must(k._psql('postgres', '-c', f'ALTER DATABASE {ten} RENAME TO {sys.argv[2]}'))
print('khuon', sys.argv[2])

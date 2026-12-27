"""Dựng khuôn Postgres từ mọi migration của cây đang thử. Chạy: python khuon.py <cây> <tên khuôn>"""
import os, sys, pathlib, subprocess
os.environ['TEST_PG_URL'] = 'postgres://postgres@127.0.0.1:5989/postgres'
import khuon_924 as k
k.TEST_PG_URL = os.environ['TEST_PG_URL']
k.MIGRATIONS = pathlib.Path(sys.argv[1]) / 'backend' / 'migrations'
ten = k._build_template()
k._must(k._psql('postgres', '-c', f'DROP DATABASE IF EXISTS {sys.argv[2]}'))
k._must(k._psql('postgres', '-c', f'ALTER DATABASE {ten} RENAME TO {sys.argv[2]}'))
print('khuon', sys.argv[2])

"""Gieo dữ liệu GIẢ cho khung chạy thật qua route quản trị thật. Ghi mã các bài vào $KHUNG_DIR/gieo.json."""
import json, os, pathlib, subprocess, sys
# Chạy thẳng tệp này cũng ghi dữ liệu: kiểm đúng cụm Postgres tạm trước, và không để psql đi sang máy khác.
for _bien in ('PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'):
    os.environ.pop(_bien, None)
if subprocess.run(['bash', str(pathlib.Path(__file__).resolve().parent / 'khung' / 'chan.sh'), '^g[0-9]+$', os.environ.get('PG_DB', 'g1')]).returncode:
    sys.exit(2)
KHUNG_DIR = os.environ['KHUNG_DIR']
API_PORT = os.environ.get('API_PORT', '8100')
PG_PORT = os.environ.get('PG_PORT', '5989')
PG_DB = os.environ.get('PG_DB', 'g1')
PG_USER = os.environ.get('PG_USER', 'postgres')
PSQL_BIN = os.environ.get('PSQL_BIN', 'psql')
sys.path.insert(0, KHUNG_DIR)
import cua, httpx, yaml
A = f'http://127.0.0.1:{API_PORT}'
uid = lambda n: f'00000000-0000-4000-8000-{n:012d}'
ADMIN = uid(900)

def sql(q, *files):
    r = subprocess.run([PSQL_BIN, '-h', '127.0.0.1', '-p', PG_PORT, '-U', PG_USER, '-d', PG_DB, '-XqAt', '-v', 'ON_ERROR_STOP=1'], input=q, text=True, capture_output=True)
    if r.returncode: raise SystemExit(r.stderr)
    return r.stdout.strip()

# ── Người dùng: 900 quản trị; 1–12 học viên lớp, bật giao diện mới; 20–21 chưa bật.
HV = list(range(1, 13)) + [20, 21]
rows = [(ADMIN, 'admin@example.test', 'Quản trị thử', 'admin', '{}')] + [
    (uid(n), f'hv{n}@example.test', f'Học viên {n}', 'user', '{"learner_v2":true}' if n < 20 else '{"learner_v2":false}') for n in HV]
q = 'BEGIN;'
for i, e, n, r, f in rows:
    q += f"INSERT INTO auth.users(id,email) VALUES('{i}','{e}') ON CONFLICT DO NOTHING; INSERT INTO users(id,email,display_name,role,is_active,onboarding_completed,feature_flags) VALUES('{i}','{e}','{n}','{r}',true,true,'{f}') ON CONFLICT(id) DO UPDATE SET email=excluded.email,display_name=excluded.display_name,feature_flags=excluded.feature_flags;"
    if r == 'user':
        # Như một học viên đã nhập mã kích hoạt.
        q += f"INSERT INTO access_codes(code,is_used,used_by,used_at,permissions) VALUES('GIA-{i[-3:]}',true,'{i}',now(),'{{practice_single,practice_part,practice_full,writing,reading,listening}}') ON CONFLICT DO NOTHING; INSERT INTO user_code_assignments(user_id,code_id,is_active) SELECT '{i}',id,true FROM access_codes WHERE code='GIA-{i[-3:]}';"
sql(q + 'COMMIT;')
co = sql("INSERT INTO cohorts(name) VALUES('Lớp giả 1024') RETURNING id")
VAO_SAU = {20}  # hồ sơ có sẵn nhưng chưa thuộc lớp nào: hành trình 1 thêm em này vào lớp trên màn
sv = {}
for n in HV:
    if n in VAO_SAU:
        sv[n] = sql(f"INSERT INTO students(student_code,full_name,user_id) VALUES('G{n:03d}','Học viên {n}','{uid(n)}') RETURNING id")
        continue
    sv[n] = sql(f"INSERT INTO students(student_code,full_name,user_id,cohort_id) VALUES('G{n:03d}','Học viên {n}','{uid(n)}','{co}') RETURNING id")
    sql(f"INSERT INTO student_cohort_memberships(student_id,cohort_id) VALUES('{sv[n]}','{co}') ON CONFLICT DO NOTHING")

c = httpx.Client(base_url=A, timeout=60, trust_env=False, headers={'Authorization': 'Bearer ' + cua.session(ADMIN, 'admin@example.test')['access_token']})
def go(m, p, **k):
    r = c.request(m, p, **k)
    if r.status_code >= 300: raise SystemExit(f'{m} {p} {r.status_code} {r.text[:900]}')
    return r.json() if r.content else None

# ── Reading: 40 câu, chín dạng.
PARA = 'This invented paragraph {k} describes the paper town of Venlow, where every shop once sold only string. ' * 4
def reading(code, title, minutes=60, public=True):
    n, ps = 0, []
    def q(kind, prompt, ans, **k):
        nonlocal n; n += 1
        return dict(q_num=n, question_type=kind, prompt=prompt, answer=ans, skill_tag='detail', explanation=f'Giải thích giả câu {n}.', **k)
    abcd = lambda: [dict(label=x, text=f'invented choice {x} of question {n + 1}') for x in 'ABCD']
    for p in (1, 2, 3):
        qs = []
        if p == 1:
            qs += [q('true_false_not_given', f'Invented statement {i} about Venlow.', ['TRUE', 'FALSE', 'NOT GIVEN'][i % 3]) for i in range(5)]
            qs += [q('mcq_single', f'Which invented choice fits statement {i}?', 'B', options=abcd()) for i in range(4)]
            qs += [q('short_answer', f'What was sold in shop number {i}?', f'string{i}') for i in range(4)]
        elif p == 2:
            heads = [dict(label=r, text=f'Invented heading {r}') for r in ('i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii')]
            qs += [q('matching_headings', f'Paragraph {x}', r, options=heads) for x, r in zip('ABCDE', ('ii', 'iv', 'i', 'vi', 'iii'))]
            qs += [q('sentence_completion', f'The town kept its rope in a {{{{{n + 1}}}}} box.', f'wooden{i}') for i in range(4)]
            qs += [q('yes_no_not_given', f'The writer claims invented view {i}.', ['YES', 'NO', 'NOT GIVEN'][i % 3]) for i in range(4)]
        else:
            s = n + 1
            t = dict(summary_text=f'In Venlow the {{{{{s}}}}} tower fell, the {{{{{s+1}}}}} river froze and the {{{{{s+2}}}}} market closed.')
            qs += [q('summary_completion', '(see summary above)', w, template=t) for w in ('red', 'narrow', 'winter')]
            qs += [q('mcq_single', f'Which invented choice fits claim {i}?', 'C', options=abcd()) for i in range(5)]
            qs += [q('matching_information', f'a mention of invented fact {i}', x, options=[dict(label=y, text=f'Paragraph {y}') for y in 'ABCDEF']) for i, x in enumerate('ACEBF')]
            qs += [q('short_answer', 'What closed the last shop?', 'fog')]
        body = '\n\n'.join(f'**{x}** ' + PARA.format(k=x) for x in 'ABCDEF')
        ps.append(dict(passage_order=p, slug=f'{code.lower()}-p{p}', title=f'Invented passage {p}', body_markdown=body, questions=qs))
    fm = dict(content_type='reading_full_test', test_id=code, title=title, module='academic', time_limit_minutes=minutes, passage_count=3, total_questions=n, published=True, passages=ps)
    r = go('POST', '/admin/reading/content/import?dry_run=false', files={'file': (code + '.md', '---\n' + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False) + '---\nx\n')})
    if r['validation_errors'] or not r['committed_id']: raise SystemExit(('reading', r['validation_errors'][:5]))
    return dict(id=r['committed_id'], code=code, dap_an={str(x['q_num']): x['answer'] for y in ps for x in y['questions']}, loai={str(x['q_num']): x['question_type'] for y in ps for x in y['questions']})

# ── Listening: 4 phần, 40 câu, tiếng bíp dài đủ ngưỡng.
def tieng(path, giay):
    import wave, math, array
    if not os.path.exists(path): subprocess.run([FF, '-y', '-v', 'error', '-f', 'lavfi', '-i', f'sine=frequency=330:duration={giay}', '-ac', '1', '-ar', '22050', '-b:a', '32k', path], check=True)
    return open(path, 'rb').read()
FF = os.environ.get('FFMPEG') or subprocess.run('command -v ffmpeg', shell=True, capture_output=True, text=True).stdout.strip() or 'ffmpeg'
def listening(code, title, giay=420):
    qp, ak, blk, tr, secs, da, loai = [f'# IELTS LISTENING — {code}', '', f'**Test title:** {title}  ', '**Target band:** 6.0  ', '', '---', ''], ['## Quick Answer Key', '', '| Section 1 | Section 2 | Section 3 | Section 4 |', '|---|---|---|---|'], [], ['# Transcript (bản đọc)', ''], [], {}, {}
    per = giay / 4
    for s in range(1, 5):
        a = (s - 1) * 10
        qp += [f'## SECTION {s}', '']; tr += [f'## SECTION {s}', '']; qs, turns = {}, []
        for i in range(1, 11):
            n = a + i
            if s in (2, 3): da[str(n)] = 'ABC'[n % 3]; loai[str(n)] = 'mcq_single'
            else: da[str(n)] = f'word{n}'; loai[str(n)] = 'short_answer'
            x, y = round((i - 1) * (per / 10) + 1, 2), round(i * (per / 10) - .5, 2)
            qs[str(n)] = dict(start=x, end=y, turn=i - 1); turns.append(dict(idx=i - 1, start=x, end=y, questions=[n]))
            blk.append(f'### Q{n}\n**Answer:** {da[str(n)]}\n**🔊 Re-listen:** [Nghe](audio://full_test.mp3?start={(s-1)*per+x}&end={(s-1)*per+y}&q={n}&section=S{s})\n**Vì sao đúng:** Giải thích giả câu {n}.\n**📜 Script:** Speaker says {da[str(n)]} (Q{n}).')
            tr.append(f'**Speaker:** Invented line for (Q{n}).\n')
        if s in (2, 3):
            qp += [f'### Questions {a+1}-{a+10}', '', '> Choose the correct letter, A, B or C.', '']
            for n in range(a + 1, a + 11): qp += [f'**{n}.** The invented fact {n} is:', *[f'   - **{x}** made-up option {x}{n}.' for x in 'ABC'], '']
        else:
            qp += [f'### Questions {a+1}-{a+10}', '', '> Answer the questions below.', '> Write ONE WORD OR A NUMBER for each answer.', '']
            for n in range(a + 1, a + 11): qp += [f'**{n}.** What is invented item {n}? ___________', '']
        secs.append(dict(id=f'S{s}', duration=per, questions=qs, turns=turns, events=[]))
    for i in range(1, 11): ak.append('| ' + ' | '.join(f'**{(s-1)*10+i}.** {da[str((s-1)*10+i)]}' for s in range(1, 5)) + ' |')
    tim = dict(test_id=code, timebase='seconds', full_test=dict(section_offsets={f'S{s}': (s - 1) * per for s in range(1, 5)}), sections=secs)
    f = {'question_paper': ('q.md', '\n'.join(qp)), 'solution': ('s.md', '\n'.join(ak) + '\n\n' + '\n\n'.join(blk) + '\n\n' + '\n'.join(tr)), 'timings': ('timings.json', json.dumps(tim)), 'audio': ('full.mp3', tieng(os.path.join(KHUNG_DIR, f'bip{giay}.mp3'), giay), 'audio/mpeg')}
    r = go('POST', '/admin/listening/import-fulltest/commit', files=f)
    go('PATCH', f"/admin/listening/tests/{r['id']}/status", json={'status': 'published'})
    go('PATCH', f"/admin/exam-content/listening/{r['id']}/visibility", json={'is_public': True})
    return dict(id=r['id'], code=code, dap_an=da, loai=loai, giay=giay)

def prompt(t, title, exam=False):
    r = go('POST', '/admin/writing/prompts', json=dict(task_type=t, title=title, prompt_text=f'Invented prompt "{title}". Some people prefer paper towns. Discuss both views and give your own opinion.', difficulty='intermediate', exam_only=exam))
    return r['id']

if __name__ == '__main__':
    g = dict(lop=co, sv=sv)
    g['reading'] = [reading(f'GIA-R{i}', f'Invented Reading {i}') for i in (1, 2)]
    g['listening'] = [listening(f'GIA-L{i}', f'Invented Listening {i}') for i in (1, 2)]
    g['w'] = [prompt('task1_academic', 'Invented chart A'), prompt('task2', 'Invented essay B'), prompt('task2', 'Invented essay C')]
    # Bài Writing được giao: một bài có giờ (Task 2, 40 phút), một bài không giờ (Task 1).
    import uuid
    for ten, pr, them in (('Bài giả có giờ', g['w'][1], dict(is_timed=True, time_limit_minutes=40)), ('Bài giả không giờ', g['w'][0], {})):
        go('POST', '/admin/writing/assignments', json=dict(request_id=str(uuid.uuid4()), prompt_ids=[pr], student_ids=list(sv.values()), name=ten, **them))
    # Bài tập theo buổi có hai câu tự luận, thuộc khoá của lớp: hành trình 4 giao, trả lại và nộp lại.
    khoa = sql("INSERT INTO courses(code,name) VALUES('GIA-KHOA','Khoá giả 1212') RETURNING id")
    sql(f"UPDATE cohorts SET course_id='{khoa}' WHERE id='{co}'")
    bank = sql(f"INSERT INTO quiz_banks(code,title,skill_area,is_published,course_id,lesson_no) VALUES('GIA-B1','Bài tập giả buổi 1','course',true,'{khoa}',1) RETURNING id")
    for i in (1, 2):
        sql(f"""INSERT INTO quiz_questions(bank_id,qid,item_key,type,input,skill,prompt,explain,"order") VALUES('{bank}','w{i}','w{i}','writing','text','writing','Invented sentence task {i}','Lời giải giả {i}',{i})""")
    g['khoa_viet'] = dict(id=bank, cau=['w1', 'w2'])
    # Kỳ thi thử khung cũ (chưa bật phòng 'mock'): một kỳ có giám thị, một kỳ tự làm liền mạch.
    g['mock'] = {}
    for ma, mode in (('GIA-MOCK-GT', 'live'), ('GIA-MOCK-TL', 'sequential')):
        x = go('POST', '/admin/mock-exams', json=dict(code=ma, title=f'Kỳ thi giả {ma[-2:]}', exam_mode=mode, listening_test_id=g['listening'][1]['id'], reading_test_id=g['reading'][1]['id'], writing_task1_prompt_id=g['w'][0], writing_task2_prompt_id=g['w'][2], reading_minutes=60, writing_minutes=60, cohort_id=co))
        go('PATCH', f"/admin/mock-exams/{x['id']}", json={'status': 'published'}); g['mock'][ma] = x['id']
    # Sản phẩm khoá online mở bán (bảng course_products của khuôn trống) — phục vụ hành trình 5.
    khoa_online = sql("INSERT INTO courses(code,name,kind) VALUES('GIA-ONLINE-1212','Khoá online giả 1212','online') RETURNING id")
    prod_id = sql(
        f"INSERT INTO course_products(course_id,slug,kind,title,status,is_public,tuition_vnd,access_days,ai_credits,credit_valid_days,features) "
        f"VALUES('{khoa_online}','gia-khoa-online-1212','online','Khoá Online Giả 1212','open',true,1500000,90,10,90,ARRAY['writing','speaking']) RETURNING id"
    )
    g['product'] = dict(id=prod_id, slug='gia-khoa-online-1212', title='Khoá Online Giả 1212', tuition_vnd=1500000, access_days=90, ai_credits=10, credit_valid_days=90)
    json.dump(g, open(os.path.join(KHUNG_DIR, 'gieo.json'), 'w')); print({k: (v if isinstance(v, str) else len(v)) for k, v in g.items()})

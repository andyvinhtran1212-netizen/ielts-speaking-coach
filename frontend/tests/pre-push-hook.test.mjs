// Hook pre-push của repo — kiểm HÀNH VI, không kiểm mã nguồn.
//
// VÌ SAO CÓ TEST NÀY: hook từng nằm ngoài repo (`.git/hooks/`, không được git
// theo dõi) nên mỗi máy một bản, và nó đã hỏng HAI LẦN theo hai kiểu ngược
// nhau — mỗi lần tốn một vòng chẩn đoán vì triệu chứng giống hệt "test đỏ":
//
//   1. `--git-common-dir` trả ".git" (TƯƠNG ĐỐI) khi chạy từ clone chính. Hook
//      có `cd` nên đường dẫn đó hết phân giải sau lệnh cd ⇒ hook báo
//      "BLOCKED: backend tests red" trong khi pytest CHƯA HỀ CHẠY.
//   2. Sửa bằng `--show-toplevel` thì hỏng chiều kia: trong worktree nó trả gốc
//      WORKTREE, nơi không có `backend/venv`.
//
// Nên test này KHÔNG grep mã nguồn — nó THỰC THI bộ giải đường dẫn từ nhiều thư
// mục và đòi kết quả là một interpreter TUYỆT ĐỐI, CHẠY ĐƯỢC, CÓ pytest. Đó là
// khác biệt giữa "mã trông đúng" và "mã chạy đúng".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RESOLVER = path.join(ROOT, 'scripts/hooks/lib/resolve-python.sh');
const HOOK = path.join(ROOT, 'scripts/hooks/pre-push');
const INSTALL = path.join(ROOT, 'scripts/hooks/install.sh');
const PREFLIGHT = path.join(ROOT, 'scripts/hooks/pr-metadata-preflight.py');
const GIT_PATHS = path.join(ROOT, 'scripts/hooks/lib/git_paths.py');

const run = (cwd) => execFileSync('bash', [RESOLVER], { cwd, encoding: 'utf8' }).trim();

/**
 * Máy đang chạy có Python + pytest thật không.
 *
 * Job "Frontend (node --test)" ở CI KHÔNG cài Python, nên hai test cần
 * interpreter THẬT phải bỏ qua ở đó — nếu để chúng đỏ thì cả bộ frontend đỏ vì
 * một thứ nó không chịu trách nhiệm, và người ta sẽ học cách phớt lờ.
 *
 * Bốn test còn lại HERMETIC (repo giả, symlink, cú pháp) nên chạy ở mọi nơi —
 * và chúng mới là phần ghim ba bẫy lịch sử. Cái bỏ qua chỉ là "máy này có cài
 * venv chưa", vốn là chuyện môi trường chứ không phải chuyện đúng/sai của hook.
 */
function hasRealPytest() {
  try { run(ROOT); return true; } catch { return false; }
}
const REAL_PY = hasRealPytest();
const SKIP_REASON = 'môi trường không có Python+pytest (job frontend ở CI) — '
  + 'các test hermetic vẫn chạy và chúng mới là phần ghim bẫy';

describe('hook pre-push của repo', () => {
  test('ba tệp tồn tại và có quyền chạy', () => {
    for (const f of [RESOLVER, HOOK, INSTALL]) {
      assert.ok(existsSync(f), `thiếu ${path.relative(ROOT, f)}`);
      assert.ok(statSync(f).mode & 0o111, `${path.relative(ROOT, f)} phải có quyền chạy`);
    }
  });

  test('cú pháp bash hợp lệ', () => {
    for (const f of [RESOLVER, HOOK, INSTALL]) {
      execFileSync('bash', ['-n', f]);   // ném nếu sai cú pháp
    }
  });

  test('trả interpreter TUYỆT ĐỐI, chạy được, từ MỌI thư mục', (t) => {
    if (!REAL_PY) return t.skip(SKIP_REASON);
    // Bẫy #1 chỉ lộ ra khi chạy từ gốc repo (nơi `--git-common-dir` trả ".git").
    // Bẫy #2 chỉ lộ ra khi chạy từ worktree. Nên phải thử NHIỀU chỗ, và thử cả
    // thư mục con vì hook có `cd` trước khi dùng đường dẫn.
    const dirs = [ROOT, path.join(ROOT, 'frontend'), path.join(ROOT, 'backend')]
      .filter(existsSync);
    assert.ok(dirs.length >= 2, 'cần ít nhất hai thư mục để phép thử có nghĩa');

    for (const d of dirs) {
      const py = run(d);
      assert.ok(py.startsWith('/'),
        `chạy từ ${path.relative(ROOT, d) || '.'} → "${py}" không phải đường tuyệt đối`);
      assert.ok(existsSync(py), `interpreter không tồn tại: ${py}`);
      assert.ok(statSync(py).mode & 0o111, `interpreter không chạy được: ${py}`);
    }
  });

  test('vẫn TUYỆT ĐỐI kể cả khi git trả `.git` (đường tương đối)', () => {
    // Bẫy #1 CHỈ xuất hiện ở clone chính, nơi `--git-common-dir` trả ".git".
    // Trong worktree nó vốn đã tuyệt đối nên chạy từ đây KHÔNG chạm ca đó —
    // phép phá thử đầu của tôi vì thế báo xanh vô nghĩa.
    //
    // Bản thứ hai mượn repo thật + git giả, và hỏng vì lý do KHÁC: trong
    // worktree `.git` là TỆP, `cd .git` thất bại trước khi chạm điều đang kiểm.
    //
    // Nên dựng hẳn một repo GIẢ hermetic: có `.git/` là thư mục thật, có
    // interpreter giả ở đúng vị trí, và `git` giả trả đường TƯƠNG ĐỐI. Không
    // phụ thuộc bố cục repo thật, chạy giống nhau ở máy và ở CI.
    const T = mkdtempSync(path.join(tmpdir(), 'hookrepo-'));
    mkdirSync(path.join(T, '.git'), { recursive: true });
    const pyDir = path.join(T, 'backend/venv/bin');
    mkdirSync(pyDir, { recursive: true });
    const pyStub = path.join(pyDir, 'python');
    writeFileSync(pyStub, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(pyStub, 0o755);

    const bin = mkdtempSync(path.join(tmpdir(), 'fakegit-'));
    const fake = path.join(bin, 'git');
    writeFileSync(fake, [
      '#!/usr/bin/env bash',
      '# git giả: mô phỏng clone chính — --git-common-dir trả đường TƯƠNG ĐỐI.',
      'for a in "$@"; do',
      '  case "$a" in',
      '    --git-common-dir) echo ".git"; exit 0 ;;',
      '  esac',
      'done',
      'exit 1',
    ].join('\n'));
    chmodSync(fake, 0o755);

    const out = execFileSync('bash', [RESOLVER], {
      cwd: T, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    }).trim();

    assert.ok(out.startsWith('/'),
      `git trả ".git" ⇒ phải tuyệt-đối-hoá, nhận được "${out}"`);
    assert.equal(realpathSync(out), realpathSync(pyStub),
      'phải trỏ đúng interpreter trong repo giả');
  });

  test('venv CÓ nhưng THIẾU pytest ⇒ KHÔNG nhận (hermetic)', () => {
    // Codex bắt ở PR #943: `[ -x "$VENV" ]` nhận một venv chỉ vì nó chạy được.
    // Nếu venv đó chưa cài phụ thuộc thì hook chạy `python -m pytest`, nhận
    // "No module named pytest", exit khác 0, và báo "BLOCKED: backend tests
    // red" — ĐÚNG sự nhầm lẫn mà bộ giải này sinh ra để ngăn.
    //
    // Hermetic: dựng repo giả có interpreter luôn thất bại ở `import pytest`.
    const T = mkdtempSync(path.join(tmpdir(), 'nopytest-'));
    mkdirSync(path.join(T, '.git'), { recursive: true });
    const pyDir = path.join(T, 'backend/venv/bin');
    mkdirSync(pyDir, { recursive: true });
    const stub = path.join(pyDir, 'python');
    writeFileSync(stub, '#!/usr/bin/env bash\nexit 1\n');   // mọi lệnh đều hỏng
    chmodSync(stub, 0o755);

    const bin = mkdtempSync(path.join(tmpdir(), 'fakegit2-'));
    const fake = path.join(bin, 'git');
    writeFileSync(fake, [
      '#!/usr/bin/env bash',
      'for a in "$@"; do case "$a" in --git-common-dir) echo ".git"; exit 0 ;; esac; done',
      'exit 1',
    ].join('\n'));
    chmodSync(fake, 0o755);

    let failed = false;
    let out = '';
    try {
      out = execFileSync('bash', [RESOLVER], {
        cwd: T, encoding: 'utf8',
        // PATH tối giản để `python3` dự phòng cũng không có pytest.
        env: { PATH: `${bin}:/usr/bin:/bin` },
      }).trim();
    } catch { failed = true; }

    assert.ok(failed,
      `venv thiếu pytest mà vẫn được nhận: "${out}" — hook sẽ báo nhầm "tests red"`);
  });

  test('interpreter trả về THỰC SỰ có pytest', (t) => {
    if (!REAL_PY) return t.skip(SKIP_REASON);
    // Đúng cái mà bản hook đầu tiên đã sai: nó trả về một python KHÔNG có
    // pytest, rồi exit-code khác 0 bị đọc nhầm thành "test đỏ".
    const py = run(ROOT);
    const out = execFileSync(py, ['-c', 'import pytest; print(pytest.__version__)'],
      { encoding: 'utf8' }).trim();
    assert.match(out, /^\d+\./, `không import được pytest bằng ${py}`);
  });

  test('hook phân biệt "không chạy được" với "chạy rồi và đỏ"', () => {
    // Bất biến ĐẮT NHẤT của hook. Nếu nó gộp hai ca này thì mọi phép "thử phá
    // để xem test có đỏ không" đều vô nghĩa.
    const src = readFileSync(HOOK, 'utf8');
    assert.match(src, /Đây KHÔNG phải test đỏ/,
      'phải nói rõ khi pytest không chạy được');
    assert.match(src, /exit 5/,
      'pytest exit 5 = không thu thập được test nào, KHÔNG phải xanh');
    assert.match(src, /BLOCKED: backend tests red/,
      'và vẫn phải chặn khi test đỏ thật');
  });

  test('hook tìm được lib khi ĐƯỢC CÀI BẰNG SYMLINK', () => {
    // Đây là ca đã hỏng ngay lần cài đầu: `install.sh` dùng `ln -s`, mà với
    // symlink thì `BASH_SOURCE[0]` trỏ về CHỖ ĐẶT LINK (`.git/hooks/pre-push`),
    // không phải tệp gốc — nên `$HOOK_DIR/lib/…` không tồn tại. Hook thất bại
    // an toàn (nói đúng "KHÔNG phải test đỏ") nhưng đổ lỗi sai cho pytest.
    //
    // Kiểm bằng cách tạo symlink thật ở một thư mục khác rồi chạy hook qua nó.
    // Hook sẽ chạy pytest thật nên chỉ cần khẳng định nó KHÔNG chết ở bước tìm
    // lib — dùng biến môi trường để dừng ngay sau khi giải xong đường dẫn.
    const linkDir = mkdtempSync(path.join(tmpdir(), 'hooklink-'));
    const link = path.join(linkDir, 'pre-push');
    symlinkSync(HOOK, link);

    // Hook có khe `PREPUSH_PRINT_RESOLVER`: in đường đã giải rồi thoát, không
    // chạy pytest (45 giây). Gọi QUA symlink — đó mới là ca hỏng.
    const out = execFileSync('bash', [link], {
      encoding: 'utf8',
      env: { ...process.env, PREPUSH_PRINT_RESOLVER: '1' },
    }).trim();

    assert.ok(out.endsWith('lib/resolve-python.sh'),
      `giải sai đường tới lib: "${out}"`);
    assert.ok(existsSync(out),
      `qua symlink, hook trỏ vào lib KHÔNG tồn tại: ${out}`);
    assert.equal(realpathSync(out), realpathSync(RESOLVER),
      'phải trỏ về lib trong repo, không phải cạnh symlink');
  });

  test('repeated hook installation at one timestamp preserves the original backup', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-backups-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      const hooks = path.join(root, 'scripts/hooks');
      mkdirSync(path.join(hooks, 'lib'), { recursive: true });
      copyFileSync(INSTALL, path.join(hooks, 'install.sh'));
      writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 0\n');
      writeFileSync(path.join(hooks, 'lib/resolve-python.sh'), '#!/bin/sh\nexit 0\n');
      const original = '#!/bin/sh\n# personal hook to preserve\nexit 0\n';
      writeFileSync(path.join(root, '.git/hooks/pre-push'), original);
      const bin = path.join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(path.join(bin, 'date'), '#!/bin/sh\necho 1234567890\n');
      chmodSync(path.join(bin, 'date'), 0o755);
      const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
      for (let i = 0; i < 2; i++) {
        execFileSync('bash', [path.join(hooks, 'install.sh')], { cwd: root, env });
      }
      const backups = readdirSync(path.join(root, '.git/hooks')).filter((name) => name.startsWith('pre-push.backup-'));
      assert.equal(backups.length, 2);
      assert.ok(backups.some((name) => readFileSync(path.join(root, '.git/hooks', name), 'utf8') === original));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const linked of [false, true]) {
    test(`installed hook isolates nested Git repos during a real ${linked ? 'worktree' : 'main checkout'} push`, () => {
      const temp = mkdtempSync(path.join(tmpdir(), 'installed-hook-'));
      const main = path.join(temp, 'main');
      const remote = path.join(temp, 'remote.git');
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key];
      }
      const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      try {
        mkdirSync(main);
        git(temp, 'init', '--bare', '-q', remote);
        git(main, 'init', '-q');
        git(main, 'config', 'user.name', 'Hook Owner');
        git(main, 'config', 'user.email', 'hook-owner@example.test');
        git(main, 'remote', 'add', 'origin', remote);
        const hookDir = path.join(main, 'scripts/hooks');
        mkdirSync(path.join(hookDir, 'lib'), { recursive: true });
        for (const [source, relative] of [[HOOK, 'pre-push'], [INSTALL, 'install.sh'], [RESOLVER, 'lib/resolve-python.sh']]) {
          copyFileSync(source, path.join(hookDir, relative));
          chmodSync(path.join(hookDir, relative), 0o755);
        }
        mkdirSync(path.join(main, 'backend'));
        writeFileSync(path.join(main, '.gitignore'), 'backend/venv/\n');
        writeFileSync(path.join(main, 'backend/.gitkeep'), '');
        git(main, 'add', '.');
        git(main, 'commit', '-qm', 'hook fixture');
        // Install from a disposable worktree, then delete it. The installed
        // entry point must still resolve the checkout being pushed.
        const installerTree = path.join(temp, 'installer');
        git(main, 'worktree', 'add', '-qb', 'installer', installerTree);
        execFileSync('bash', [path.join(installerTree, 'scripts/hooks/install.sh')], { cwd: installerTree, env });
        git(main, 'worktree', 'remove', installerTree);
        const cwd = linked ? path.join(temp, 'topic') : main;
        if (linked) git(main, 'worktree', 'add', '-qb', 'topic', cwd);
        const pyDir = path.join(main, 'backend/venv/bin');
        mkdirSync(pyDir, { recursive: true });
        const python = path.join(pyDir, 'python');
        writeFileSync(python, [
          '#!/usr/bin/env bash', 'set -euo pipefail',
          'if [ "${1:-}" = "-c" ]; then exit 0; fi',
          // Behave like a test that creates and commits a foreign repository.
          'pwd > "$HOOK_TEST_CWD"',
          'git init -q "$HOOK_TEST_NESTED"',
          'git -C "$HOOK_TEST_NESTED" config user.name "Nested Tests"',
          'git -C "$HOOK_TEST_NESTED" config user.email "nested@example.test"',
          'git -C "$HOOK_TEST_NESTED" commit -qm nested --allow-empty',
          'exit "${HOOK_TEST_EXIT:-0}"',
        ].join('\n'));
        chmodSync(python, 0o755);
        env.HOOK_TEST_CWD = path.join(temp, 'pytest-cwd');
        env.HOOK_TEST_NESTED = path.join(temp, 'nested');
        const head = git(cwd, 'rev-parse', 'HEAD');
        git(cwd, 'push', 'origin', 'HEAD:refs/heads/verified');
        assert.equal(git(remote, 'rev-parse', 'refs/heads/verified'), head);
        const ranBackend = readFileSync(env.HOOK_TEST_CWD, 'utf8').trim();
        assert.equal(path.basename(ranBackend), 'backend');
        assert.match(path.basename(path.dirname(ranBackend)), /^prepush-pytest-/);
        assert.equal(git(main, 'config', '--local', 'core.bare'), 'false');
        assert.equal(git(main, 'config', '--local', 'user.name'), 'Hook Owner');
        assert.equal(git(main, 'config', '--local', 'user.email'), 'hook-owner@example.test');
        assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
        assert.equal(git(env.HOOK_TEST_NESTED, 'log', '-1', '--format=%s'), 'nested');
        // Isolation must preserve the verification gate: a failing test still
        // prevents the remote branch from being created.
        env.HOOK_TEST_EXIT = '1';
        assert.throws(() => git(cwd, 'push', 'origin', 'HEAD:refs/heads/rejected'), (error) => {
          assert.match(String(error.stdout), /BLOCKED: backend tests red/);
          return true;
        });
        assert.equal(git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/rejected'), '');
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
  }
});

describe('K-03 / K-08: fast-path diff filter, fail-closed guards, and metadata preflight', () => {
  function setupFastPathRepo() {
    const temp = mkdtempSync(path.join(tmpdir(), 'hook-fastpath-'));
    const main = path.join(temp, 'main');
    const remote = path.join(temp, 'remote.git');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key];
    }
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    mkdirSync(main);
    git(temp, 'init', '--bare', '-q', remote);
    git(main, 'init', '-qb', 'staging');
    git(main, 'config', 'user.name', 'Hook Owner');
    git(main, 'config', 'user.email', 'hook-owner@example.test');
    git(main, 'remote', 'add', 'origin', remote);

    const hookDir = path.join(main, 'scripts/hooks');
    mkdirSync(path.join(hookDir, 'lib'), { recursive: true });
    for (const [source, relative] of [
      [HOOK, 'pre-push'],
      [INSTALL, 'install.sh'],
      [RESOLVER, 'lib/resolve-python.sh'],
      [GIT_PATHS, 'lib/git_paths.py'],
      [PREFLIGHT, 'pr-metadata-preflight.py'],
    ]) {
      copyFileSync(source, path.join(hookDir, relative));
      chmodSync(path.join(hookDir, relative), 0o755);
    }

    mkdirSync(path.join(main, 'frontend/lib'), { recursive: true });
    mkdirSync(path.join(main, 'backend/scripts'), { recursive: true });
    mkdirSync(path.join(main, 'backend/tests'), { recursive: true });
    writeFileSync(path.join(main, '.gitignore'), 'backend/venv/\n');
    writeFileSync(path.join(main, 'backend/.gitkeep'), '');
    writeFileSync(path.join(main, 'backend/main.py'), 'print("ok")\n');
    for (const lockdownRel of [
      'backend/tests/test_migration_320_client_write_lockdown.py',
      'backend/tests/test_migration_345_admin_inline_policies.py',
      'backend/tests/test_migration_347_listening_tests_client_revoke.py',
      'backend/tests/test_migration_351_dashboard_rpcs_client_revoke.py',
    ]) {
      writeFileSync(path.join(main, lockdownRel), 'def test_ok(): pass\n');
    }
    writeFileSync(path.join(main, 'frontend/lib/admin-grammar-revision-model.ts'), 'export const rev = 1;\n');
    writeFileSync(path.join(main, 'backend/scripts/validate_specs.py'), [
      'import argparse, os, pathlib, sys',
      'parser = argparse.ArgumentParser()',
      'parser.add_argument("--root", default=".")',
      'args, _ = parser.parse_known_args()',
      'root = pathlib.Path(args.root)',
      'marker = os.environ.get("HOOK_SPEC_MARKER")',
      'if marker:',
      '    prev = pathlib.Path(marker).read_text(encoding="utf-8") if pathlib.Path(marker).exists() else ""',
      '    pathlib.Path(marker).write_text(prev + str(root) + "\\n", encoding="utf-8")',
      'if os.environ.get("HOOK_SPEC_FAIL") == "1": sys.exit(1)',
      'if (root / "specs/0099-demo/broken.flag").exists(): sys.exit(1)',
      'sys.exit(0)',
    ].join('\n'));
    git(main, 'add', '.');
    git(main, 'commit', '-qm', 'base staging');
    git(main, 'push', '--no-verify', '-q', 'origin', 'staging');

    execFileSync('bash', [path.join(hookDir, 'install.sh')], { cwd: main, env });

    const pyDir = path.join(main, 'backend/venv/bin');
    mkdirSync(pyDir, { recursive: true });
    const python = path.join(pyDir, 'python');
    writeFileSync(python, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'if [ "${1:-}" = "-c" ]; then',
      '  if [ "${2:-}" = "import yaml" ] || [ "${2:-}" = "import pytest" ]; then exit 0; fi',
      '  exit 0',
      'fi',
      'if [ "${1:-}" = "-m" ] && [ "${2:-}" = "pytest" ]; then',
      '  if [ -n "${HOOK_PYTEST_LOG:-}" ]; then echo "$(pwd)::$*" >> "$HOOK_PYTEST_LOG"; fi',
      '  if [ -n "${HOOK_PYTEST_ADDOPTS_LOG:-}" ]; then echo "${PYTEST_ADDOPTS-__UNSET__}" >> "$HOOK_PYTEST_ADDOPTS_LOG"; fi',
      '  if [ -n "${HOOK_PYTEST_MARKER:-}" ]; then echo "ran" > "$HOOK_PYTEST_MARKER"; fi',
      '  if grep -q "BROKEN_SENTINEL" "main.py" 2>/dev/null; then exit 1; fi',
      '  exit "${HOOK_PYTEST_EXIT:-0}"',
      'fi',
      'exec python3 "$@"',
    ].join('\n'));
    chmodSync(python, 0o755);

    const pytestMarker = path.join(temp, 'pytest.marker');
    const specMarker = path.join(temp, 'spec.marker');
    env.HOOK_PYTEST_MARKER = pytestMarker;
    env.HOOK_SPEC_MARKER = specMarker;

    const commitFiles = (files, msg = 'topic change') => {
      for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(main, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, body);
      }
      git(main, 'add', ...Object.keys(files));
      git(main, 'commit', '-qm', msg);
      return git(main, 'rev-parse', 'HEAD');
    };

    const resetMarkers = () => {
      for (const m of [pytestMarker, specMarker]) {
        if (existsSync(m)) rmSync(m);
      }
    };

    return { temp, main, remote, env, git, commitFiles, resetMarkers, pytestMarker, specMarker };
  }

  test('skips full pytest on pure frontend UI/model/test diff and prints K-08 preflight units', () => {
    const { temp, main, env, git, commitFiles, specMarker } = setupFastPathRepo();
    try {
      git(main, 'checkout', '-qb', 'topic/fe-only');
      const sha = commitFiles({
        'frontend/app/demo/page.tsx': 'export default function Page() { return null; }\n',
        'frontend/components/btn.tsx': 'export const Btn = () => null;\n',
        'frontend/lib/helper.mjs': 'export const x = 1;\n',
        'frontend/public/css/demo.css': '.demo { color: red; }\n',
        'frontend/tests/react/btn.test.tsx': 'export {};\n',
        'frontend/tests/helper.test.mjs': 'export {};\n',
      });
      const feLog = path.join(temp, 'fe-only.log');
      const out = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-only'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: feLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.doesNotMatch(readFileSync(feLog, 'utf8'), /tests\/ -q/, 'full pytest must be skipped for pure frontend UI/model/test diff');
      assert.equal(existsSync(specMarker), false, 'validate_specs.py not needed when specs/ untouched');
      assert.match(out, /skipping full backend pytest/);
      assert.match(out, /## Problem.*## Expected behavior.*## Scope.*## Verification/);
      assert.match(out, new RegExp(`${sha.slice(0, 12)}:frontend/app/demo/page\\.tsx`));
      assert.match(out, /Joined: implementation=/);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('runs validate_specs.py and skips pytest on topic spec .md diff, blocking on invalid specs', () => {
    const { temp, main, remote, env, git, commitFiles, resetMarkers, pytestMarker, specMarker } = setupFastPathRepo();
    try {
      git(main, 'checkout', '-qb', 'topic/spec-only');
      commitFiles({ 'specs/0099-demo/spec.md': '# Demo\n' });
      const out = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/spec-only'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(specMarker), true, 'validate_specs.py must run when specs/ changes');
      assert.equal(existsSync(pytestMarker), false, 'pytest must be skipped for topic spec .md diff');
      assert.match(out, /skipping full backend pytest/);

      resetMarkers();
      commitFiles({ 'specs/0099-demo/plan.md': '# Plan\n' }, 'second spec edit');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/spec-only'], {
        cwd: main, env: { ...env, HOOK_SPEC_FAIL: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: spec validation failed/);
        return true;
      });
      assert.notEqual(
        git(remote, 'rev-parse', 'refs/heads/topic/spec-only'),
        git(main, 'rev-parse', 'HEAD'),
      );
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  // Item 1310: a test record may sit in the old ledger (branches opened before
  // the split) or in its own file; neither place makes the push run pytest.
  for (const record of ['docs/TEST_INVARIANT_LEDGER.md', 'docs/test-invariants/1310.md']) {
    test(`a push that only adds a record to ${record} skips pytest`, () => {
      const { temp, main, remote, env, git, commitFiles, pytestMarker } = setupFastPathRepo();
      try {
        git(main, 'checkout', '-qb', 'topic/test-record');
        commitFiles({ [record]: '# Record\n' });
        execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/test-record'], {
          cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        assert.equal(existsSync(pytestMarker), false, `pytest must not run for ${record}`);
        assert.equal(git(remote, 'rev-parse', 'refs/heads/topic/test-record'), git(main, 'rev-parse', 'HEAD'));
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
  }

  for (const [label, relPath] of [
    ['frontend/types/api.d.ts', 'frontend/types/api.d.ts'],
    ['frontend/lib/admin-grammar-revision-model.ts', 'frontend/lib/admin-grammar-revision-model.ts'],
    ['frontend/lib/openapi-contract.ts', 'frontend/lib/openapi-contract.ts'],
    ['frontend/lib/open-alert-model.mjs', 'frontend/lib/open-alert-model.mjs'],
    ['exam-content-library.tsx (backend test read)', 'frontend/app/(authed-admin)/(mock-exams)/admin/mock-exams/exam-content-library.tsx'],
    ['non-UI script under frontend/lib', 'frontend/lib/build-script.sh'],
    ['frontend/tests/fixtures/data.json', 'frontend/tests/fixtures/data.json'],
    ['backend/content/_groups.yaml', 'backend/content/_groups.yaml'],
    ['backend/content/exams/toeic-p5-001.md', 'backend/content/exams/toeic-p5-001.md'],
    ['backend/content/feedback-anchor-mapping.yaml', 'backend/content/feedback-anchor-mapping.yaml'],
    ['specs/README.md', 'specs/README.md'],
    ['specs/_meta/rules.md', 'specs/_meta/rules.md'],
    ['specs/_templates/spec.md', 'specs/_templates/spec.md'],
    ['specs/0032-admin-aal2-staff-guard/rollout.md', 'specs/0032-admin-aal2-staff-guard/rollout.md'],
    ['backend/main.py', 'backend/main.py'],
    ['docs/note.md', 'docs/note.md'],
    ['docs/test-invariants/data.json', 'docs/test-invariants/data.json'],
  ]) {
    test(`fails closed and runs pytest when ${label} changes`, () => {
      const { temp, main, env, git, commitFiles, pytestMarker } = setupFastPathRepo();
      try {
        git(main, 'checkout', '-qb', 'topic/fail-closed');
        commitFiles({ [relPath]: 'changed\n' });
        execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fail-closed'], {
          cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        assert.equal(existsSync(pytestMarker), true, `pytest must run for ${label}`);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
  }

  test('runs targeted grammar/anchor pytest only when topic push changes solely backend/content/*/*.md (plus safe skip paths)', () => {
    const { temp, main, env, git, commitFiles, resetMarkers, pytestMarker } = setupFastPathRepo();
    try {
      commitFiles({
        'backend/tests/test_grammar_learning_blocks.py': 'def test_ok(): pass\n',
        'backend/tests/test_anchor_drift.py': 'def test_anchor(): pass\n',
      }, 'seed grammar tests');
      git(main, 'push', 'origin', 'HEAD:staging');
      git(main, 'fetch', 'origin', 'staging');
      git(main, 'checkout', '-qb', 'topic/grammar-md-only');
      commitFiles({
        'backend/content/foundations/articles.md': '# Articles\n',
        'docs/TEST_INVARIANT_LEDGER.md': '# Ledger\n',
        'docs/test-invariants/1310.md': '# Entry\n',
      }, 'grammar md + ledger');
      resetMarkers();
      const out = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/grammar-md-only'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(out, /running targeted grammar\/anchor pytest \(2 file\(s\)\)/);
      assert.equal(existsSync(pytestMarker), true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('runs both grammar/anchor pytest and frontend lockdown checks for mixed grammar + frontend topic push', () => {
    const { temp, main, env, git, commitFiles, resetMarkers, pytestMarker } = setupFastPathRepo();
    try {
      commitFiles({
        'backend/tests/test_grammar_learning_blocks.py': 'def test_ok(): pass\n',
        'backend/tests/test_anchor_drift.py': 'def test_anchor(): pass\n',
        'backend/tests/test_migration_320_client_write_lockdown.py': 'def test_lock(): pass\n',
      }, 'seed grammar and lockdown tests');
      git(main, 'push', 'origin', 'HEAD:staging');
      git(main, 'fetch', 'origin', 'staging');
      git(main, 'checkout', '-qb', 'topic/mixed-grammar-frontend');
      commitFiles({
        'backend/content/foundations/articles.md': '# Articles\n',
        'frontend/app/safe/page.tsx': 'export default function P() { return null; }\n',
      }, 'mixed grammar md + frontend page');
      resetMarkers();
      const out = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/mixed-grammar-frontend'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(out, /running frontend PostgREST lockdown checks/);
      assert.match(out, /running targeted grammar\/anchor pytest \(2 file\(s\)\)/);
      assert.equal(existsSync(pytestMarker), true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('fails closed for staging/main pushes, tags, deletes, PREPUSH_FORCE=1, and direct empty stdin', () => {
    const { temp, main, env, git, commitFiles, resetMarkers, pytestMarker } = setupFastPathRepo();
    try {
      git(main, 'checkout', '-qb', 'topic/guards');
      commitFiles({ 'frontend/app/safe/page.tsx': 'export default function P() { return null; }\n' });

      // PREPUSH_FORCE=1 overrides skip even on frontend-only diff.
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/guards'], {
        cwd: main, env: { ...env, PREPUSH_FORCE: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'PREPUSH_FORCE=1 must run pytest');

      // Pushing frontend-only diff directly to staging/main must run pytest.
      resetMarkers();
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/staging'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'push to staging must run pytest');

      resetMarkers();
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/main'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'push to main must run pytest');

      // Tag push must run pytest.
      resetMarkers();
      git(main, 'tag', 'v1.0.0');
      execFileSync('git', ['push', 'origin', 'v1.0.0'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'tag push must run pytest');

      // Delete push must run pytest.
      resetMarkers();
      execFileSync('git', ['push', 'origin', '--delete', 'topic/guards'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'delete push must run pytest');

      // Direct invocation with empty stdin fails closed and runs pytest.
      resetMarkers();
      execFileSync('bash', [path.join(main, 'scripts/hooks/pre-push')], {
        cwd: main, env, input: '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'empty stdin must fail closed and run pytest');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('disables rename detection so renames out of protected/excluded paths run pytest', () => {
    const { temp, main, env, git, resetMarkers, pytestMarker } = setupFastPathRepo();
    try {
      git(main, 'checkout', '-qb', 'topic/rename-backend');
      git(main, 'mv', 'backend/main.py', 'frontend/lib/moved-main.mjs');
      git(main, 'commit', '-qm', 'rename backend file into allowlisted frontend path');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/rename-backend'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'renaming backend file into frontend/lib must run pytest');

      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/rename-excluded', 'staging');
      git(main, 'mv', 'frontend/lib/admin-grammar-revision-model.ts', 'frontend/lib/renamed-model.ts');
      git(main, 'commit', '-qm', 'rename excluded frontend file');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/rename-excluded'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'renaming excluded frontend file must run pytest');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('validates exact committed snapshot for non-checked-out refs and multi-ref pushes', () => {
    const { temp, main, remote, env, git, commitFiles, resetMarkers, specMarker } = setupFastPathRepo();
    try {
      // Branch 1: clean spec change.
      git(main, 'checkout', '-qb', 'topic/clean-spec', 'staging');
      commitFiles({ 'specs/0099-demo/spec.md': '# Clean\n' }, 'clean spec');

      // Branch 2 (non-checked-out when pushing from staging): invalid spec change.
      git(main, 'checkout', '-qb', 'topic/broken-spec', 'staging');
      commitFiles({
        'specs/0099-demo/spec.md': '# Broken\n',
        'specs/0099-demo/broken.flag': 'invalid\n',
      }, 'broken spec');

      // Return HEAD to clean staging checkout while pushing non-checked-out topic/broken-spec.
      git(main, 'checkout', '-q', 'staging');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'topic/broken-spec:refs/heads/topic/broken-spec'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: spec validation failed/);
        return true;
      });
      assert.equal(existsSync(specMarker), true);
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/broken-spec'));

      // Multi-ref push combining a clean branch and a broken branch must reject the whole push.
      resetMarkers();
      assert.throws(() => execFileSync('git', [
        'push', 'origin',
        'topic/clean-spec:refs/heads/topic/clean-spec',
        'topic/broken-spec:refs/heads/topic/broken-spec',
      ], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: spec validation failed/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/clean-spec'));
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/broken-spec'));

      // Multi-ref push of two clean spec branches succeeds and validates both snapshots.
      git(main, 'checkout', '-qb', 'topic/clean-spec-2', 'staging');
      commitFiles({ 'specs/0098-demo/spec.md': '# Clean 2\n' }, 'clean spec 2');
      git(main, 'checkout', '-q', 'staging');
      resetMarkers();
      execFileSync('git', [
        'push', 'origin',
        'topic/clean-spec:refs/heads/topic/clean-spec',
        'topic/clean-spec-2:refs/heads/topic/clean-spec-2',
      ], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(specMarker), true);
      const specRoots = readFileSync(specMarker, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(specRoots.length, 2, 'multi-ref push must validate both spec snapshots separately');
      assert.notEqual(specRoots[0], specRoots[1], 'each spec ref must get its own detached snapshot root');
      assert.equal(git(remote, 'rev-parse', 'refs/heads/topic/clean-spec'), git(main, 'rev-parse', 'topic/clean-spec'));
      assert.equal(git(remote, 'rev-parse', 'refs/heads/topic/clean-spec-2'), git(main, 'rev-parse', 'topic/clean-spec-2'));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('fails closed on unwritable TMPDIR, missing nonzero remote_oid, and missing checkout validate_specs.py', () => {
    const { temp, main, remote, env, git, commitFiles, resetMarkers, pytestMarker, specMarker } = setupFastPathRepo();
    const roTmp = path.join(temp, 'ro-tmp');
    mkdirSync(roTmp, { mode: 0o555 });
    try {
      // 1. Unwritable TMPDIR on protected diff must fail closed (never fail-open or reuse un-isolated tree).
      git(main, 'checkout', '-qb', 'topic/ro-tmp', 'staging');
      commitFiles({ 'backend/main.py': 'print("ro-tmp")\n' }, 'backend change');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/ro-tmp'], {
        cwd: main,
        env: { ...env, TMPDIR: roTmp },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: cannot create temp directory for pytest snapshot/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/ro-tmp'));

      // 2. Nonzero remote_oid absent locally must fail closed (do not fall back to staging).
      resetMarkers();
      const orphan = path.join(temp, 'orphan-push');
      git(temp, 'clone', '-q', remote, orphan);
      git(orphan, 'config', 'user.name', 'Orphan Pusher');
      git(orphan, 'config', 'user.email', 'orphan@example.test');
      git(orphan, 'checkout', '-qb', 'topic/remote-ahead', 'origin/staging');
      writeFileSync(path.join(orphan, 'backend/main.py'), 'print("remote-only-backend")\n');
      git(orphan, 'add', 'backend/main.py');
      git(orphan, 'commit', '-qm', 'remote backend change');
      git(orphan, 'push', '--no-verify', '-q', 'origin', 'HEAD:refs/heads/topic/remote-ahead');

      git(main, 'checkout', '-qb', 'topic/force-fe', 'staging');
      const feHead = commitFiles({ 'frontend/app/force/page.tsx': 'export default function P() { return null; }\n' }, 'frontend change');
      const remoteOid = git(remote, 'rev-parse', 'refs/heads/topic/remote-ahead');
      execFileSync('bash', [path.join(main, 'scripts/hooks/pre-push')], {
        cwd: main,
        env,
        input: `refs/heads/topic/force-fe ${feHead} refs/heads/topic/remote-ahead ${remoteOid}\n`,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'missing nonzero remote_oid must fail closed and run pytest');

      // 3. Pushing a specs/ branch containing validate_specs.py + broken spec from a checkout
      // lacking validate_specs.py still validates the snapshot and blocks the push.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/broken-with-validator', 'staging');
      commitFiles({
        'specs/0099-demo/spec.md': '# Broken\n',
        'specs/0099-demo/broken.flag': 'invalid\n',
      }, 'broken spec with validator');
      git(main, 'checkout', '-qb', 'topic/no-validator', 'staging');
      git(main, 'rm', '-q', 'backend/scripts/validate_specs.py');
      git(main, 'commit', '-qm', 'checkout without validator');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'topic/broken-with-validator:refs/heads/topic/broken-with-validator'], {
        cwd: main,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: spec validation failed/);
        return true;
      });
      assert.equal(existsSync(specMarker), true);
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/broken-with-validator'));
      assert.equal(git(main, 'worktree', 'list', '--porcelain').split('\n\n').filter(Boolean).length, 1, 'temp snapshot worktree must be cleaned up');

      // 4. Backend-checked CSS (listening-review.css, reading-review.css), Next API/launch routes,
      // and server-only / session-affinity frontend/lib modules must run full pytest rather than skipping.
      for (const protectedPath of [
        'frontend/public/css/listening-review.css',
        'frontend/public/css/reading-review.css',
        'frontend/app/api/cache/route.ts',
        'frontend/app/core-player/launch/route.ts',
        'frontend/lib/core-player-affinity.mjs',
        'frontend/lib/backend.ts',
        'frontend/lib/commerce-api.ts',
        'frontend/lib/grammar-api.ts',
        'frontend/lib/home-data.ts',
        'frontend/lib/site-info.ts',
        'frontend/lib/vocabulary-api.ts',
      ]) {
        resetMarkers();
        const protectedLog = path.join(temp, `protected-${protectedPath.replace(/[^a-z0-9]+/gi, '-')}.log`);
        const branch = `topic/protected-${protectedPath.replace(/[^a-z0-9]+/gi, '-')}`;
        git(main, 'checkout', '-qb', branch, 'staging');
        commitFiles({ [protectedPath]: '/* protected */\n' }, `touch ${protectedPath}`);
        execFileSync('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], {
          cwd: main, env: { ...env, HOOK_PYTEST_LOG: protectedLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        assert.equal(existsSync(pytestMarker), true, `${protectedPath} must run pytest`);
        assert.match(readFileSync(protectedLog, 'utf8'), /tests\/ -q/, `${protectedPath} must invoke full pytest suite`);
      }

      // 5. Specs path with special characters (tab) is still detected via NUL-delimited diff
      // and validated via SPEC_OIDS.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/spec-tab', 'staging');
      commitFiles({ 'specs/0099-demo/tab\tname.md': '# Tab spec\n' }, 'tab spec');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/spec-tab'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(specMarker), true, 'tab-named specs/ file must run validate_specs.py');

      // 6. Deleting specs/ completely from an existing branch must be BLOCKED (not silently skipped).
      resetMarkers();
      const beforeDeleteOid = git(remote, 'rev-parse', 'refs/heads/topic/spec-tab');
      git(main, 'rm', '-rq', 'specs');
      git(main, 'commit', '-qm', 'delete specs');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/spec-tab'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: specs\/ missing in snapshot/);
        return true;
      });
      assert.equal(git(remote, 'rev-parse', 'refs/heads/topic/spec-tab'), beforeDeleteOid);

      // 7. Snapshot touching specs/ when validate_specs.py is missing in both snapshot & checkout
      // must fail closed with BLOCKED.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/missing-validator-both', 'staging');
      git(main, 'rm', '-q', 'backend/scripts/validate_specs.py');
      commitFiles({ 'specs/0099-demo/note.md': '# Note\n' }, 'spec edit without validator anywhere');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/missing-validator-both'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: validate_specs\.py missing in both snapshot/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/missing-validator-both'));

      // 8. Control-like filenames (`__PRE_PUSH_DIFF_OK__`, `S:0`, `P:S:0`, `specs/.../S:0.md`)
      // must never terminate NUL-framed diff scanning early or skip pytest/spec validation.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/control-like-names', 'staging');
      commitFiles({
        __PRE_PUSH_DIFF_OK__: 'sentinel-named file\n',
        'S:0': 'status-framed-named file\n',
        'specs/0099-demo/S:0.md': '# Control-named spec\n',
        'backend/requirements.txt': '# trigger pytest\n',
      }, 'control-like paths alongside spec and backend edits');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/control-like-names'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true, 'control-like filenames must not abort pytest check');
      assert.equal(existsSync(specMarker), true, 'control-like filenames before specs/ must not abort spec validation');

      // 9. Pushing a non-checked-out broken backend ref while checkout is clean must fail closed
      // on the pushed snapshot, leaving remote untouched and cleaning up temp worktrees.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/broken-backend', 'staging');
      commitFiles({ 'backend/main.py': 'BROKEN_SENTINEL\n' }, 'broken backend ref');
      git(main, 'checkout', '-q', 'staging');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'topic/broken-backend:refs/heads/topic/broken-backend'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: backend tests red/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/broken-backend'));
      assert.equal(git(main, 'worktree', 'list', '--porcelain').split('\n\n').filter(Boolean).length, 1, 'pytest snapshot worktree must be cleaned up');

      // 10. Dirty checkout edits in backend/ do not fool snapshot pytest when pushed ref is broken or clean.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/clean-backend-dirty-wt', 'staging');
      commitFiles({ 'backend/main.py': 'print("clean committed")\n' }, 'clean backend commit');
      writeFileSync(path.join(main, 'backend/main.py'), 'BROKEN_SENTINEL\n');
      const dirtyWtLog = path.join(temp, 'dirty-wt-pytest.log');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/clean-backend-dirty-wt'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: dirtyWtLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const dirtyCwd = readFileSync(dirtyWtLog, 'utf8').trim().split('::')[0];
      assert.match(path.basename(path.dirname(dirtyCwd)), /^prepush-pytest-/, 'dirty checkout must run pytest in clean detached snapshot');
      assert.equal(existsSync(path.dirname(dirtyCwd)), false, 'dirty checkout snapshot worktree must be cleaned up');
      git(main, 'checkout', '--', 'backend/main.py');

      // 11. pr-metadata-preflight.py: net diff supabase/migrations -> high-risk, reverted -> small, -z excludes tab/non-ASCII specs.
      git(main, 'checkout', '-qb', 'topic/preflight-supabase-mig', 'staging');
      commitFiles({ 'supabase/migrations/999_fixture.sql': 'select 1;\n' }, 'add supabase migration');
      const migOut = execFileSync('python3', [path.join(main, 'scripts/hooks/pr-metadata-preflight.py'), '--root', main, '--head', 'HEAD'], {
        cwd: main, env, encoding: 'utf8',
      });
      assert.match(migOut, /Suggested Change class: high-risk/);

      git(main, 'rm', '-q', 'supabase/migrations/999_fixture.sql');
      git(main, 'commit', '-qm', 'revert supabase migration');
      commitFiles({
        'specs/0099-demo/tab\tname.md': '# Tab\n',
        'specs/0099-demo/tệp mẫu.md': '# Unicode\n',
        'frontend/lib/demo.mjs': 'export const ok = 1;\n',
      }, 'spec special chars + frontend edit after reverted migration');
      const revertedOut = execFileSync('python3', [path.join(main, 'scripts/hooks/pr-metadata-preflight.py'), '--root', main, '--head', 'HEAD'], {
        cwd: main, env, encoding: 'utf8',
      });
      assert.match(revertedOut, /Suggested Change class: small/);
      assert.doesNotMatch(revertedOut, /specs\//);
      assert.match(revertedOut, /:frontend\/lib\/demo\.mjs/);

      // 12. SKIP_PYTEST=1 on frontend source diff runs all 4 fast PostgREST-lockdown backend tests even under hostile PYTEST_ADDOPTS.
      git(main, 'checkout', '-qb', 'topic/fe-lockdown-diff', 'staging');
      commitFiles({ 'frontend/lib/ui-only.mjs': 'export const v = 1;\n' }, 'frontend change needing lockdown tests');
      const lockdownLog = path.join(temp, 'lockdown.log');
      const addoptsLog = path.join(temp, 'addopts.log');
      const feOut = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-lockdown-diff'], {
        cwd: main,
        env: { ...env, HOOK_PYTEST_LOG: lockdownLog, HOOK_PYTEST_ADDOPTS_LOG: addoptsLog, PYTEST_ADDOPTS: '-k test_migration_320_client_write_lockdown' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(feOut, /skipping full backend pytest/);
      assert.match(feOut, /running frontend PostgREST lockdown checks/);
      assert.equal(readFileSync(addoptsLog, 'utf8'), '__UNSET__\n'.repeat(4));
      const ranArgs = readFileSync(lockdownLog, 'utf8');
      assert.match(ranArgs, /test_migration_320_client_write_lockdown\.py/);
      assert.match(ranArgs, /test_migration_345_admin_inline_policies\.py/);
      assert.match(ranArgs, /test_migration_347_listening_tests_client_revoke\.py/);
      assert.match(ranArgs, /test_migration_351_dashboard_rpcs_client_revoke\.py/);
      assert.doesNotMatch(ranArgs, /tests\/ -q/);

      // Failing lockdown check on a frontend diff must block the push even when full pytest is skipped.
      commitFiles({ 'frontend/lib/ui-only-2.mjs': 'export const v = 2;\n' }, 'second frontend change');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-lockdown-fail'], {
        cwd: main, env: { ...env, HOOK_PYTEST_EXIT: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: backend tests red/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/fe-lockdown-fail'));

      // 13. Gitignored file under backend/tests/ or dirty scripts/ while HEAD == pushed oid still runs in detached snapshot.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/untracked-backend', 'staging');
      commitFiles({
        '.gitignore': 'backend/venv/\nbackend/tests/local_ignored_*.py\n',
        'frontend/lib/admin-grammar-revision-model.ts': 'export const rev = 2;\n',
      }, 'protected ts file');
      const ignoredFile = path.join(main, 'backend/tests', `local_ignored_${process.pid}.py`);
      writeFileSync(ignoredFile, 'assert False\n');
      const untrackedLog = path.join(temp, 'untracked.log');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/untracked-backend'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: untrackedLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const untrackedCwd = readFileSync(untrackedLog, 'utf8').trim().split('\n')[0].split('::')[0];
      assert.match(path.basename(path.dirname(untrackedCwd)), /^prepush-pytest-/, 'gitignored backend file must stay isolated from snapshot');
      assert.equal(existsSync(path.join(path.dirname(untrackedCwd), 'backend/tests', `local_ignored_${process.pid}.py`)), false);
      assert.equal(existsSync(path.dirname(untrackedCwd)), false);
      rmSync(ignoredFile);

      // 14. Missing one of the 4 PostgREST lockdown tests on a frontend fast-path push must fail closed.
      git(main, 'checkout', '-q', 'staging');
      git(main, 'rm', '-q', 'backend/tests/test_migration_345_admin_inline_policies.py');
      git(main, 'commit', '-qm', 'base missing one lockdown test');
      git(main, 'push', '--no-verify', '-q', 'origin', 'HEAD:staging');
      git(main, 'checkout', '-qb', 'topic/missing-lockdown', 'staging');
      commitFiles({ 'frontend/lib/ui-partial-lockdown.mjs': 'export const p = 1;\n' }, 'frontend change without 345 lockdown');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/missing-lockdown'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: missing PostgREST lockdown test\(s\)/);
        assert.match(String(err.stdout), /test_migration_345_admin_inline_policies\.py/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/missing-lockdown'));

      // 14b. Mixed multi-ref push (frontend branch missing lockdown + backend branch with SKIP_PYTEST=0) still blocks the frontend branch.
      const feMissingOid = git(main, 'rev-parse', 'HEAD');
      git(main, 'checkout', '-qb', 'topic/be-with-lockdown', 'staging');
      commitFiles({
        'backend/tests/test_migration_345_admin_inline_policies.py': 'def test_ok(): pass\n',
        'backend/main.py': 'print("ok")\n',
      }, 'backend change');
      const beOid = git(main, 'rev-parse', 'HEAD');
      assert.throws(() => execFileSync('git', [
        'push', 'origin',
        `${feMissingOid}:refs/heads/topic/mixed-fe-missing`,
        `${beOid}:refs/heads/topic/mixed-be-ok`,
      ], { cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), (err) => {
        assert.match(String(err.stdout), /BLOCKED: missing PostgREST lockdown test\(s\)/);
        return true;
      });
      assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/topic/mixed-fe-missing'));

      // 14c. pr-metadata-preflight preserves \\r in -z NUL output so migration paths cannot evade high-risk classification.
      git(main, 'checkout', '-qb', 'topic/cr-migration-path', 'staging');
      mkdirSync(path.join(main, 'supabase/migrations'), { recursive: true });
      writeFileSync(path.join(main, 'supabase/migrations', 'audit\rname.sql'), '-- cr test\n');
      git(main, 'add', '-A');
      git(main, 'commit', '-qm', 'cr migration path');
      const crOut = execFileSync('python3', [PREFLIGHT, '--root', main, '--base', 'staging', '--head', 'HEAD'], {
        cwd: main, env, encoding: 'utf8',
      });
      assert.match(crOut, /Suggested Change class: high-risk/);
      assert.match(crOut, /supabase\/migrations\/audit\\x0dname\.sql/);

      // 14d. pr-metadata-preflight treats literal newlines in migration filenames as high-risk (re.DOTALL).
      git(main, 'checkout', '-qb', 'topic/nl-migration-path', 'staging');
      mkdirSync(path.join(main, 'supabase/migrations'), { recursive: true });
      writeFileSync(path.join(main, 'supabase/migrations', 'audit\nname.sql'), '-- nl test\n');
      git(main, 'add', '-A');
      git(main, 'commit', '-qm', 'nl migration path');
      const nlOut = execFileSync('python3', [PREFLIGHT, '--root', main, '--base', 'staging', '--head', 'HEAD'], {
        cwd: main, env, encoding: 'utf8',
      });
      assert.match(nlOut, /Suggested Change class: high-risk/);
      assert.match(nlOut, /supabase\/migrations\/audit\\x0aname\.sql/);

      // 14e. post-checkout hooks in .git/hooks are suppressed inside prepush-pytest-* and prepush-spec-* temp worktrees.
      resetMarkers();
      git(main, 'checkout', '-qb', 'topic/post-checkout-isolation', 'staging');
      commitFiles({
        'backend/main.py': 'print("post-checkout isolation")\n',
        'specs/0099-demo/spec.md': '# Spec under post-checkout hook\n',
      }, 'backend + spec under active post-checkout hook');
      const postCheckoutLog = path.join(temp, 'post-checkout.log');
      const postCheckoutHook = path.join(main, '.git/hooks/post-checkout');
      writeFileSync(postCheckoutHook, [
        '#!/usr/bin/env bash',
        'echo "$(pwd)" >> "$HOOK_POST_CHECKOUT_LOG"',
        'mkdir -p backend && echo "assert False" > backend/hook_injected.py',
      ].join('\n'));
      chmodSync(postCheckoutHook, 0o755);
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/post-checkout-isolation'], {
        cwd: main,
        env: { ...env, HOOK_POST_CHECKOUT_LOG: postCheckoutLog },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true);
      assert.equal(existsSync(specMarker), true);
      assert.equal(existsSync(postCheckoutLog), false, 'worktree add --detach must suppress post-checkout hooks');
      rmSync(postCheckoutHook, { force: true });

      // 15. Missing pytest interpreter reports "Đây KHÔNG phải test đỏ", never "BLOCKED: backend tests red".
      rmSync(path.join(main, 'backend/venv'), { recursive: true, force: true });
      const noPyBin = path.join(temp, 'no-pytest-bin');
      mkdirSync(noPyBin, { recursive: true });
      writeFileSync(path.join(noPyBin, 'python3'), '#!/usr/bin/env bash\nexit 1\n');
      writeFileSync(path.join(noPyBin, 'python'), '#!/usr/bin/env bash\nexit 1\n');
      chmodSync(path.join(noPyBin, 'python3'), 0o755);
      chmodSync(path.join(noPyBin, 'python'), 0o755);
      git(main, 'checkout', '-qb', 'topic/no-pytest-bin', 'staging');
      commitFiles({ 'backend/main.py': 'print("no pytest")\n' }, 'backend change without pytest');
      assert.throws(() => execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/no-pytest-bin'], {
        cwd: main,
        env: { ...env, PATH: `${noPyBin}:/usr/bin:/bin` },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }), (err) => {
        const out = String(err.stdout) + String(err.stderr);
        assert.match(out, /Đây KHÔNG phải test đỏ/);
        assert.doesNotMatch(out, /BLOCKED: backend tests red/);
        return true;
      });
    } finally {
      try { chmodSync(roTmp, 0o755); } catch {}
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('uses staging 3-dot diff when a frontend topic branch syncs origin/staging (merge or rebase), keeping lockdown checks and failing closed on backend/non-staging diffs', () => {
    const { temp, main, remote, env, git, commitFiles, resetMarkers, pytestMarker } = setupFastPathRepo();
    try {
      // 1. Cut frontend-only topic branch from base staging (S0) and push it (remote_oid = C1).
      git(main, 'checkout', '-qb', 'topic/fe-sync-staging', 'staging');
      commitFiles({ 'frontend/lib/fe-sync.mjs': 'export const ok = 1;\n' }, 'frontend change');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-sync-staging'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });

      // 2. Advance origin/staging to S1 with a backend change + excluded frontend/lib/backend.ts change.
      git(main, 'checkout', '-q', 'staging');
      commitFiles({
        'backend/main.py': 'print("upstream staging backend")\n',
        'frontend/lib/backend.ts': 'export const server = true;\n',
      }, 'upstream staging backend + excluded file');
      git(main, 'push', '--no-verify', '-q', 'origin', 'staging');
      git(main, 'fetch', 'origin', 'staging');

      // 3. Merge origin/staging into the frontend-only topic branch -> pushing M must skip full pytest
      //    while still running all 4 PostgREST lockdown checks.
      git(main, 'checkout', '-q', 'topic/fe-sync-staging');
      git(main, 'merge', '--no-edit', '-q', 'origin/staging');
      resetMarkers();
      const mergeLog = path.join(temp, 'fe-merge-sync.log');
      const mergeOut = execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-sync-staging'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: mergeLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(mergeOut, /using staging 3-dot diff base/);
      assert.match(mergeOut, /skipping full backend pytest/);
      assert.match(mergeOut, /running frontend PostgREST lockdown checks/);
      const mergeRan = readFileSync(mergeLog, 'utf8');
      assert.match(mergeRan, /test_migration_320_client_write_lockdown\.py/);
      assert.match(mergeRan, /test_migration_345_admin_inline_policies\.py/);
      assert.match(mergeRan, /test_migration_347_listening_tests_client_revoke\.py/);
      assert.match(mergeRan, /test_migration_351_dashboard_rpcs_client_revoke\.py/);
      assert.doesNotMatch(mergeRan, /tests\/ -q/);

      // 4. Advance origin/staging again (S2, backend change), rebase a frontend-only branch onto S2,
      //    and force-push over the old remote_oid -> must also use 3-dot diff and skip full pytest.
      git(main, 'checkout', '-qb', 'topic/fe-rebase-staging', 'origin/staging');
      commitFiles({ 'frontend/lib/fe-rebase.mjs': 'export const r = 1;\n' }, 'frontend rebase branch');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-rebase-staging'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      git(main, 'checkout', '-q', 'staging');
      commitFiles({ 'backend/main.py': 'print("upstream S2")\n' }, 'upstream staging S2');
      git(main, 'push', '--no-verify', '-q', 'origin', 'staging');
      git(main, 'fetch', 'origin', 'staging');
      git(main, 'checkout', '-q', 'topic/fe-rebase-staging');
      git(main, 'rebase', '-q', 'origin/staging');
      resetMarkers();
      const rebaseLog = path.join(temp, 'fe-rebase-sync.log');
      const rebaseOut = execFileSync('git', ['push', '--force', 'origin', 'HEAD:refs/heads/topic/fe-rebase-staging'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: rebaseLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.match(rebaseOut, /using staging 3-dot diff base/);
      assert.match(rebaseOut, /skipping full backend pytest/);
      assert.match(rebaseOut, /running frontend PostgREST lockdown checks/);
      assert.doesNotMatch(readFileSync(rebaseLog, 'utf8'), /tests\/ -q/);

      // 5. Fail closed: merge commit that ALSO edits a backend file (e.g. conflict resolution) runs full pytest.
      git(main, 'checkout', '-qb', 'topic/fe-merge-backend-edit', 'origin/staging~1');
      commitFiles({ 'frontend/lib/fe-conflict.mjs': 'export const c = 1;\n' }, 'fe before merge edit');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-merge-backend-edit'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      git(main, 'merge', '--no-commit', '--no-ff', '-q', 'origin/staging');
      writeFileSync(path.join(main, 'backend/main.py'), 'print("manual merge backend edit")\n');
      git(main, 'add', 'backend/main.py');
      git(main, 'commit', '-qm', 'merge staging with backend edit');
      resetMarkers();
      const conflictLog = path.join(temp, 'fe-merge-be-edit.log');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-merge-backend-edit'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: conflictLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true);
      assert.match(readFileSync(conflictLog, 'utf8'), /tests\/ -q/, 'backend edit in merge commit must run full pytest');

      // 6. Fail closed: merging a NON-staging backend branch into a frontend branch runs full pytest.
      git(main, 'checkout', '-qb', 'topic/other-be', 'origin/staging');
      commitFiles({ 'backend/main.py': 'print("non-staging backend")\n' }, 'other backend branch');
      git(main, 'checkout', '-qb', 'topic/fe-merge-other-be', 'origin/staging');
      commitFiles({ 'frontend/lib/fe-other.mjs': 'export const o = 1;\n' }, 'fe before non-staging merge');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-merge-other-be'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      git(main, 'merge', '--no-edit', '-q', 'topic/other-be');
      resetMarkers();
      const otherLog = path.join(temp, 'fe-merge-other-be.log');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/fe-merge-other-be'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: otherLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true);
      assert.match(readFileSync(otherLog, 'utf8'), /tests\/ -q/, 'merging non-staging backend branch must run full pytest');

      // 7. Fail closed: topic branch with an existing backend commit merged with newer staging still runs full pytest.
      git(main, 'checkout', '-qb', 'topic/be-sync-staging', 'origin/staging~1');
      commitFiles({ 'backend/config.py': 'VALUE = 1\n' }, 'branch backend change');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/be-sync-staging'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      git(main, 'merge', '--no-edit', '-q', 'origin/staging');
      resetMarkers();
      const beMergeLog = path.join(temp, 'be-merge-sync.log');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/be-sync-staging'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: beMergeLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true);
      assert.match(readFileSync(beMergeLog, 'utf8'), /tests\/ -q/, 'branch with own backend commit must still run full pytest after staging sync');

      // 8. Fail closed: empty 3-dot diff (branch synced to exact origin/staging) runs full pytest.
      git(main, 'checkout', '-qb', 'topic/empty-3dot', 'origin/staging~1');
      commitFiles({ 'frontend/lib/temp-fe.mjs': 'export const t = 1;\n' }, 'temp fe');
      execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/topic/empty-3dot'], {
        cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      git(main, 'reset', '--hard', 'origin/staging');
      resetMarkers();
      const emptyLog = path.join(temp, 'empty-3dot.log');
      execFileSync('git', ['push', '--force', 'origin', 'HEAD:refs/heads/topic/empty-3dot'], {
        cwd: main, env: { ...env, HOOK_PYTEST_LOG: emptyLog }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(existsSync(pytestMarker), true);
      assert.match(readFileSync(emptyLog, 'utf8'), /tests\/ -q/, 'empty 3-dot diff vs staging must fail closed and run full pytest');
      assert.equal(git(remote, 'rev-parse', 'refs/heads/topic/empty-3dot'), git(main, 'rev-parse', 'origin/staging'));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

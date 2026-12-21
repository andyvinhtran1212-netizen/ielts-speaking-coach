// CHROME-DRAFT-CAP-WATCH-1 (#424, D-460): monthly check comparing Chrome macOS
// stable against the live draft persistence allowlist by calling
// isLearnerTabPersistenceSupported directly (never parses its source regex).
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isLearnerTabPersistenceSupported } from '../lib/learner-tab-draft-support.mjs';

export const CHROME_STABLE_VERSIONS_URL =
  'https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions';
export const ISSUE_TITLE = 'Chrome draft cap: stable vượt trần';
export const ISSUE_LABEL = 'chrome-draft-cap';

const MAJOR_RE = /^(\d+)(?:\.\d+){1,3}$/;

function buildMacChromeUa(major) {
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function writeGithubOutput(outputPath, fields) {
  if (!outputPath) return;
  const lines = [];
  for (const [key, value] of Object.entries(fields)) {
    const text = String(value ?? '');
    let delimiter = `EOF_${randomUUID()}`;
    while (text.includes(delimiter)) delimiter = `EOF_${randomUUID()}`;
    lines.push(`${key}<<${delimiter}`);
    lines.push(text);
    lines.push(delimiter);
  }
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function parseStableVersion(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.versions) || payload.versions.length === 0) {
    return { ok: false, reason: 'JSON thiếu danh sách versions hoặc rỗng.' };
  }
  const first = payload.versions[0];
  const version = typeof first?.version === 'string' ? first.version.trim() : '';
  const match = MAJOR_RE.exec(version);
  if (!match) {
    return { ok: false, reason: `Không tách được major version từ "${version || '(trống)'}".` };
  }
  return { ok: true, version, major: Number(match[1]) };
}

/**
 * Check current Chrome macOS stable against isLearnerTabPersistenceSupported.
 *
 * Returns:
 * - { status: 'ok', exitCode: 0, major, version, message }
 * - { status: 'exceeded', exitCode: 1, major, version, message }
 * - { status: 'invalid', exitCode: 1, major: null, version: null, message }
 * - { status: 'network_error', exitCode: 0, major: null, version: null, message }
 */
export async function checkChromeDraftCap({
  fetchImpl = globalThis.fetch,
  url = CHROME_STABLE_VERSIONS_URL,
  log = (msg) => console.log(msg),
  warn = (msg) => console.log(`::warning::${msg}`),
  isSupported = isLearnerTabPersistenceSupported,
} = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const message = `Lỗi mạng khi đọc Chrome versionhistory (${detail}); bỏ qua lần kiểm này để tránh báo đỏ giả.`;
    warn(message);
    return { status: 'network_error', exitCode: 0, major: null, version: null, message };
  }

  if (!response || !response.ok) {
    const code = response?.status ?? 'unknown';
    const message = `Chrome versionhistory trả HTTP ${code} (lỗi dữ liệu/dịch vụ, cần kiểm tra).`;
    log(message);
    return { status: 'invalid', exitCode: 1, major: null, version: null, message };
  }

  let payload;
  try {
    payload = await response.json();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const message = `Phản hồi JSON từ Chrome versionhistory không hợp lệ (${detail}).`;
    log(message);
    return { status: 'invalid', exitCode: 1, major: null, version: null, message };
  }

  const parsed = parseStableVersion(payload);
  if (!parsed.ok) {
    const message = `Phản hồi Chrome versionhistory sai dạng: ${parsed.reason}`;
    log(message);
    return { status: 'invalid', exitCode: 1, major: null, version: null, message };
  }

  const ua = buildMacChromeUa(parsed.major);
  if (isSupported({ navigator: { userAgent: ua } })) {
    const message = `OK: Chrome stable ${parsed.major} (${parsed.version}) nằm trong trần lưu nháp tab.`;
    log(message);
    return { status: 'ok', exitCode: 0, major: parsed.major, version: parsed.version, message };
  }

  const message =
    `Chrome stable ${parsed.major} chưa đo, bản nháp tab đang tắt cho Chrome mới nhất; ` +
    'đo bằng spec learner-draft-isolation trên Mac mini rồi thêm vào trần';
  log(message);
  return { status: 'exceeded', exitCode: 1, major: parsed.major, version: parsed.version, message };
}

async function main() {
  const result = await checkChromeDraftCap();
  writeGithubOutput(process.env.GITHUB_OUTPUT, {
    status: result.status,
    major: result.major ?? '',
    version: result.version ?? '',
    message: result.message,
  });
  process.exitCode = result.exitCode;
}

const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  await main();
}

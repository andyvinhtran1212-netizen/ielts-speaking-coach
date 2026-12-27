// Đứng trước Next (3000 → 3001). Chỉ làm một việc: kho tệp của khung chạy bằng http (bản thật là https), nên nới CSP cho đúng địa chỉ đó.
import http from 'node:http';
http.createServer((q, s) => {
  const r = http.request({ host: '127.0.0.1', port: 3001, method: q.method, path: q.url, headers: q.headers }, (x) => {
    const h = { ...x.headers }; for (const t of ['content-security-policy', 'content-security-policy-report-only']) if (h[t]) h[t] = String(h[t]).replace(/(media-src|img-src|connect-src) /g, '$1 http://127.0.0.1:3300 ');
    s.writeHead(x.statusCode, h); x.pipe(s);
  });
  r.on('error', () => { s.statusCode = 502; s.end(); }); q.pipe(r); s.on('close', () => r.destroy());
}).listen(3000);

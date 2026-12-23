// COURSELESSON-0064 FR-040 / FR-049 (H102): `renderLessonBody` moved from the lesson page to `lib/`. The expected
// strings below are the output of the function BEFORE the move for the same inputs, so this file also shows that
// the move changed nothing: same HTML, same heading ids, raw HTML and unsafe links still dropped. The table case changed on purpose with item 520.
import { expect, it } from 'vitest';

import { headingIds, tableOfContents } from '@/lib/course-learner-model.mjs';
import { renderLessonBody } from '@/lib/lesson-body';

const CASES: Record<string, [string, string]> = {
  "paragraphs": ["Đoạn một.\n\nĐoạn hai có **đậm** và *nghiêng*.\n", "<p>Đoạn một.</p>\n<p>Đoạn hai có <strong>đậm</strong> và <em>nghiêng</em>.</p>\n"],
  "headings": ["# Tiêu đề\n## Mở đầu\nA\n\n### Ví dụ\nB\n\n#### Sâu hơn\nC\n\n## Mở đầu\nD\n", "<h1>Tiêu đề</h1>\n<h2 id=\"muc-mo-dau\">Mở đầu</h2>\n<p>A</p>\n<h3 id=\"muc-vi-du\">Ví dụ</h3>\n<p>B</p>\n<h4>Sâu hơn</h4>\n<p>C</p>\n<h2 id=\"muc-mo-dau-2\">Mở đầu</h2>\n<p>D</p>\n"],
  "lists": ["- một\n- hai\n  - lồng\n\n1. a\n2. b\n", "<ul>\n<li>một</li>\n<li>hai<ul>\n<li>lồng</li>\n</ul>\n</li>\n</ul>\n<ol>\n<li>a</li>\n<li>b</li>\n</ol>\n"],
  "links": ["Xem [trang này](https://example.com/a?b=1) và [mail](mailto:a@b.co) và [x](javascript:alert(1)).\n", "<p>Xem <a href=\"https://example.com/a?b=1\">trang này</a> và <a href=\"mailto:a@b.co\">mail</a> và <a>x</a>.</p>\n"],
  // Item 520: the table is inside a numbered region that scrolls on its own; the <table> itself is unchanged.
  "table": ["| a | b |\n|---|---|\n| 1 | 2 |\n", "<div class=\"lesson-table\" role=\"region\" aria-label=\"Bảng 1, cuộn ngang để xem hết\" tabindex=\"0\">\n<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n<tbody><tr>\n<td>1</td>\n<td>2</td>\n</tr>\n</tbody></table>\n</div>\n"],
  "code": ["`inline` và\n\n```js\nconst a = 1 < 2;\n```\n", "<p><code>inline</code> và</p>\n<pre><code class=\"language-js\">const a = 1 &lt; 2;\n</code></pre>\n"],
  "empty": ["", ""],
  "hostile": ["<script>window.pwned=1</script>\n\n<b onclick=\"x()\">thô</b>\n\n<img src=x onerror=alert(1)>\n\n<style>p{display:none}</style>\n\n<form action=/x><input name=a></form>\n\n<iframe src=\"https://evil.example\"></iframe>\n\n[click](javascript:alert(1))\n", "<p>thô</p>\n<p><a>click</a></p>\n"],
  "image": ["![alt](https://example.com/i.png \"t\")\n", "<p><img src=\"https://example.com/i.png\" alt=\"alt\" title=\"t\"></p>\n"],
  "quote": ["> trích dẫn\n\nhết\n", "<blockquote>\n<p>trích dẫn</p>\n</blockquote>\n<p>hết</p>\n"],
  "vietnamese": ["## Thì quá khứ đơn\nChúng ta dùng *did* + động từ nguyên mẫu.\n", "<h2 id=\"muc-thi-qua-khu-don\">Thì quá khứ đơn</h2>\n<p>Chúng ta dùng <em>did</em> + động từ nguyên mẫu.</p>\n"]
};

it.each(Object.entries(CASES))('renders %s exactly as expected', (_name, [markdown, html]) => {
  expect(renderLessonBody(markdown)).toBe(html);
});

it('the heading ids on the page are the ids the "Trong bài này" list links to', () => {
  const markdown = CASES.headings[0];
  const html = renderLessonBody(markdown);
  const linked = tableOfContents(markdown).map((h: { id: string }) => h.id);
  expect(linked).toEqual(headingIds(markdown));
  for (const id of linked) expect(html).toContain(`id="${id}"`);
});

it('nothing active survives: no script, handler, style, form, frame or javascript: link', () => {
  const html = renderLessonBody(CASES.hostile[0]);
  expect(html).not.toMatch(/<script|onclick|onerror|<style|<form|<input|<iframe|javascript:/i);
});

function draw(markdown: string) {
  const page = document.createElement('div');
  page.innerHTML = renderLessonBody(markdown);
  return page;
}

it('each table is its own named, focusable region, numbered from 1 in every lesson', () => {
  const two = '| a |\n|---|\n| 1 |\n\nGiữa.\n\n> | b |\n> |---|\n> | 2 |\n';
  for (let lesson = 0; lesson < 2; lesson += 1) {
    const regions = [...draw(two).querySelectorAll('.lesson-table')];
    expect(regions.map((region) => region.getAttribute('aria-label')))
      .toEqual(['Bảng 1, cuộn ngang để xem hết', 'Bảng 2, cuộn ngang để xem hết']);
    for (const region of regions) {
      expect(region.getAttribute('role')).toBe('region');
      expect(region.getAttribute('tabindex')).toBe('0');
      expect(region.querySelectorAll('table')).toHaveLength(1);
    }
  }
});

it('column alignment written in the Markdown is kept', () => {
  const page = draw('| a | b | c |\n|:--|:-:|---|\n| 1 | 2 | 3 |\n');
  expect([...page.querySelectorAll('th, td')].map((cell) => cell.getAttribute('align')))
    .toEqual(['left', 'center', null, 'left', 'center', null]);
});

it('nothing active survives inside a table cell', () => {
  const page = draw('| <b onclick="x()">a</b> | <img src=x onerror=alert(1)> |\n|---|---|\n| <script>window.pwned=1</script> | [bấm](javascript:alert(1)) |\n');
  expect(page.querySelectorAll('td')).toHaveLength(2);
  expect(page.querySelector('script, img, b')).toBeNull();
  expect(page.innerHTML).not.toMatch(/onclick|onerror|javascript:/i);
  expect(page.querySelector('td a')?.getAttribute('href')).toBeNull();
});

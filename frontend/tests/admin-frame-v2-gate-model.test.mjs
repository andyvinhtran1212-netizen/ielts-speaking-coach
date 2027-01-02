import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { adminLearnerProfileHref } from '../lib/admin-profile-link-model.mjs';
import { liveHref } from '../lib/admin-todo-model.mjs';
import { ROUTES, routeFor } from '../lib/route-registry.mjs';

// ADMIN-FRAME-V2-GATE-1 (D-310)
const FRAME_V2_ROUTES = [
  '/admin/learners',
  '/admin/learners/[ref]',
  '/admin/credits',
  '/admin/incidents',
  '/admin/incidents/[source]/[fingerprint]',
  '/admin/reports',
  '/admin/settings',
  '/admin/mock-tests/new',
  '/admin/mock-tests/[examId]',
  '/admin/mock-tests/[examId]/setup',
  // Item 432 (G09-T38 lát 1): the Speaking queue is a page of the new frame.
  '/admin/speaking/grading',
  // Item 1411 (D-1875): hidden manual import pages exist only under ADMIN_FRAME_V2.
  '/admin/reading/import',
  '/admin/writing/tips/import',
];
const CONCRETE = {
  '/admin/learners/[ref]': '/admin/learners/s-1',
  '/admin/incidents/[source]/[fingerprint]': '/admin/incidents/error_logs/abc123',
  '/admin/mock-tests/[examId]': '/admin/mock-tests/e1',
  '/admin/mock-tests/[examId]/setup': '/admin/mock-tests/e1/setup',
};
const concrete = (route) => CONCRETE[route] ?? route;

describe('route registry frameV2 data', () => {
  test('exactly the thirteen new-frame pages are marked frameV2', () => {
    const marked = ROUTES.filter((e) => e.frameV2 === true).map((e) => e.route).sort();
    assert.deepEqual(marked, [...FRAME_V2_ROUTES].sort());
  });
});

describe('liveHref with the ADMIN_FRAME_V2 flag', () => {
  test('flag off: every new-frame page gives no link', () => {
    for (const route of FRAME_V2_ROUTES) {
      assert.equal(liveHref(concrete(route), { frameV2: false }), null, route);
      assert.equal(routeFor(concrete(route))?.route, route, `${concrete(route)} resolves to ${route}`);
    }
  });

  test('flag on: every new-frame page keeps its link, query included', () => {
    for (const route of FRAME_V2_ROUTES) {
      assert.equal(liveHref(concrete(route), { frameV2: true }), concrete(route), route);
    }
    assert.equal(liveHref('/admin/reports?tab=hoat-dong', { frameV2: true }), '/admin/reports?tab=hoat-dong');
    assert.equal(liveHref('/admin/reports?tab=hoat-dong', { frameV2: false }), null);
  });

  test('ordinary pages do not change with the flag', () => {
    for (const href of ['/admin/classes', '/admin/classes/c-1', '/admin/writing/queue', '/admin/ai-models', '/admin/students']) {
      assert.equal(liveHref(href, { frameV2: false }), href, href);
      assert.equal(liveHref(href, { frameV2: true }), href, href);
    }
  });

  test('without options the earlier behaviour stays (the to-do list renders only with the flag on)', () => {
    assert.equal(liveHref('/admin/learners'), '/admin/learners');
    assert.equal(liveHref('/admin/writing/queue'), '/admin/writing/queue');
  });

  test('unknown, empty and planned targets still give no link', () => {
    assert.equal(liveHref(null), null);
    assert.equal(liveHref(''), null);
    assert.equal(liveHref('/admin/not-a-page'), null);
  });
});

describe('adminLearnerProfileHref', () => {
  test('flag on: the new profile page, by ref', () => {
    assert.equal(adminLearnerProfileHref({ ref: 's-1', name: 'Lan' }, { frameV2: true }), '/admin/learners/s-1');
    assert.equal(adminLearnerProfileHref({ name: 'Lan' }, { frameV2: true }), null);
  });

  test('flag off: old roster search by learner code, else by full name, else no link', () => {
    assert.equal(adminLearnerProfileHref({ ref: 's-1', code: ' HV01 ', name: 'Lan' }, { frameV2: false }),
      '/admin/students?q=HV01');
    assert.equal(adminLearnerProfileHref({ ref: 's-1', code: ' ', name: 'Lan' }, { frameV2: false }),
      '/admin/students?q=Lan');
    assert.equal(adminLearnerProfileHref({ ref: 's-1', name: ' Nguyễn Lan ' }, { frameV2: false }),
      `/admin/students?q=${encodeURIComponent('Nguyễn Lan')}`);
    assert.equal(adminLearnerProfileHref({ ref: 's-1', code: ' ', name: null }, { frameV2: false }), null);
    assert.equal(adminLearnerProfileHref({ ref: 's-1' }, { frameV2: false }), null);
    assert.equal(adminLearnerProfileHref(undefined, { frameV2: false }), null);
  });

  test('flag off: an e-mail is never the search term (the roster search does not match e-mails)', () => {
    assert.equal(adminLearnerProfileHref({ ref: 's-1', email: 'a@b.test' }, { frameV2: false }), null);
    assert.equal(adminLearnerProfileHref({ ref: 's-1', email: 'a@b.test', name: 'Lan' }, { frameV2: false }),
      '/admin/students?q=Lan');
  });

  test('flag off never produces an /admin/learners link', () => {
    const href = adminLearnerProfileHref({ ref: 's-1', code: 'HV01', name: 'Lan' }, { frameV2: false });
    assert.ok(!href.startsWith('/admin/learners'));
  });
});

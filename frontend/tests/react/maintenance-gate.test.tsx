// PUBLICSITE-0059 FR-016: the learner page shows the maintenance screen when the
// transport announces a maintenance 503, and never for another 503.
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { MaintenanceGate } from '@/components/maintenance-gate';
import { isMaintenanceError, MAINTENANCE_EVENT } from '@/lib/maintenance-model.mjs';

describe('maintenance gate', () => {
  it('shows nothing until the event, then the screen with a retry and a reading way out', () => {
    render(<MaintenanceGate />);
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent(MAINTENANCE_EVENT)); });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Aver Learning đang bảo trì')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở Thư viện' }).getAttribute('href')).toBe('/library');
    expect(document.body.textContent).not.toMatch(/\b503\b/);
  });

  it('only the maintenance 503 counts', () => {
    expect(isMaintenanceError({ status: 503, code: 'maintenance' })).toBe(true);
    expect(isMaintenanceError({ status: 503, code: null })).toBe(false);
    expect(isMaintenanceError({ status: 500, code: 'maintenance' })).toBe(false);
    expect(isMaintenanceError(null)).toBe(false);
  });

  it('styles work under both design systems: every v2 token has a legacy or plain fallback', () => {
    const css = readFileSync('components/maintenance-gate.module.css', 'utf8');
    const bare = css.match(/var\(--av2-[a-z-]+\)/g);
    expect(bare).toBeNull(); // never a v2 token without a fallback
    expect(css).toMatch(/var\(--av-surface-page/);
    expect(css).toMatch(/var\(--av-text-primary/);
    const gate = readFileSync('components/maintenance-gate.tsx', 'utf8');
    expect(gate).not.toMatch(/ui\/(page-state|button)/); // both are v2-only
  });

  it('the shared transport announces it with the same event name', () => {
    const api = readFileSync('public/js/api.js', 'utf8');
    expect(api).toContain(`response.status === 503 && code === 'maintenance'`);
    expect(api).toContain(`'${MAINTENANCE_EVENT}'`);
  });
});

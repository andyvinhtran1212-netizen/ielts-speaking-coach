'use client';

// V2 parts of the activation-code pages (mục 674 · D-820) that the shared kit
// in `@/components/admin/v2` does not have.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { adminV2Styles } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import { PERMISSIONS } from '../users/admin-user-types';

import styles from './activation-codes.module.css';

export function SortButton({ field, sort, onSort, children }: {
  field: string;
  sort: { field: string; order: 'asc' | 'desc' };
  onSort: (field: string) => void;
  children: ReactNode;
}) {
  const active = sort.field === field;
  return (
    <button
      className={cx(styles.sort, active && styles.sortActive)}
      type="button"
      aria-label={`Sắp xếp theo ${String(children)}`}
      onClick={() => onSort(field)}
    >
      {children}<span aria-hidden="true">{active ? (sort.order === 'asc' ? '↑' : '↓') : '↕'}</span>
    </button>
  );
}

export function PermissionsPicker({ value, onChange, disabled = false }: {
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const toggle = (permission: string, checked: boolean) => {
    const next = checked ? [...new Set([...value, permission])] : value.filter((item) => item !== permission);
    onChange(next);
  };
  return (
    <fieldset className={styles.permissions} disabled={disabled}>
      <legend>Quyền truy cập</legend>
      <div className={styles.checkGrid}>
        {PERMISSIONS.map(([permission, label]) => (
          <label key={permission}>
            <input type="checkbox" checked={value.includes(permission)} onChange={(event) => toggle(permission, event.target.checked)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export type RowMenuItem = {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabledReason?: string;
};

// ADMINIA-0074 FR-055: the row "⋯" menu, same behaviour as `RowMenu` in
// `../users/admin-user-ui.tsx` (still v1 for /admin/users). The list is a
// fixed-position portal because the table scrolls inside its own box; it goes
// to the page's `.av2-root` so the v2 tokens and fonts reach it.
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  const [anchor, setAnchor] = useState<null | { top: number; right: number; root: Element }>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const open = Boolean(anchor);

  const close = (restoreFocus: boolean) => {
    setAnchor(null);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return undefined;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setAnchor(null);
    };
    // Follow the trigger on scroll/resize instead of closing: a scroll can
    // arrive right after the click that opened the menu.
    const onMove = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) { setAnchor(null); return; }
      setAnchor((current) => current && { ...current, top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right) });
    };
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]);

  // Open upwards when the row sits near the bottom of the window.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!anchor || !menu || !rect) return;
    const height = menu.offsetHeight;
    menu.style.top = `${rect.bottom + 4 + height > window.innerHeight - 8
      ? Math.max(8, rect.top - 4 - height)
      : anchor.top}px`;
  }, [anchor]);

  const toggle = () => {
    if (open) { close(false); return; }
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    setAnchor({ top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right), root: trigger.closest('.av2-root') ?? document.body });
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      close(event.key === 'Escape');
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nodes = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []);
    if (!nodes.length) return;
    const current = nodes.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? nodes.length - 1
        : event.key === 'ArrowDown' ? (current + 1) % nodes.length
          : (current - 1 + nodes.length) % nodes.length;
    nodes[next]?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cx(adminV2Styles.actionButton, styles.menuTrigger)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={toggle}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {anchor && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          className={styles.menu}
          style={{ top: anchor.top, right: anchor.right }}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={cx(styles.menuItem, item.danger && styles.menuDanger)}
              aria-disabled={item.disabledReason ? true : undefined}
              onClick={() => {
                if (item.disabledReason) return;
                close(true);
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
              {item.disabledReason && <small>{item.disabledReason}</small>}
            </button>
          ))}
        </div>,
        anchor.root,
      )}
    </>
  );
}

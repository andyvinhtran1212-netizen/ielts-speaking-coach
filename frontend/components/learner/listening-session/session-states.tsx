'use client';

import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';

/** The page's own words stay; a bare status code or a browser's network text becomes something to act on. */
export const learnerText = (error: string) => error
  .replace(/\bHTTP \d+\b.*$/, 'Máy chủ đang bận. Bạn thử lại sau ít phút.')
  .replace(/\b(?:Failed to fetch|Load failed|NetworkError\b.*)$/, 'Bạn kiểm tra kết nối mạng rồi thử lại.');

export type BackLink = { label: string; href: string };

export function CambridgeLocked({ back }: { back: BackLink }) {
  return (
    <PageState
      kind="locked"
      label="Chưa mở"
      title="Đề này chưa mở cho bạn"
      body={<>Đề Cambridge chỉ dành cho học viên đang thuộc lớp. Bạn vẫn xem lại được <a href="/listening/analytics#recent-list">các bài đã làm</a>.</>}
      action={<Button variant="secondary" href={back.href}>{back.label}</Button>}
    />
  );
}

export function ClosedAttempt({ children, back }: { children: ReactNode; back: BackLink }) {
  return (
    <PageState
      kind="locked"
      label="Không làm tiếp được"
      title="Lượt làm này thuộc phiên bản cũ"
      body={children}
      action={<Button variant="secondary" href={back.href}>{back.label}</Button>}
    />
  );
}

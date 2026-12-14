import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/font/google', () => ({
  JetBrains_Mono: () => ({ variable: '--font-mono', className: 'font-mono' }),
  Lora: () => ({ variable: '--font-serif', className: 'font-serif' }),
  Plus_Jakarta_Sans: () => ({ variable: '--font-sans', className: 'font-sans' }),
}));

import { metadata } from '@/app/layout';
import manifest from '@/app/manifest';

async function readPngDimensions(relPublicPath: string) {
  const abs = resolve(process.cwd(), 'public', relPublicPath.replace(/^\//, ''));
  const buf = await readFile(abs);
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('PWA-HOMESCREEN-1 manifest, root icons metadata, and public PNG assets', () => {
  it('configures manifest with stable id, /home start_url, SVG icon, and 192/512/maskable PNG icons', () => {
    const data = manifest();
    expect(data.id).toBe('/');
    expect(data.start_url).toBe('/home');
    expect(data.display).toBe('standalone');
    expect(data.name).toBe('Aver Learning — IELTS Practice');
    expect(data.short_name).toBe('Aver Learning');
    expect(data.theme_color).toBe('#0f766e');

    const icons = data.icons ?? [];
    expect(icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/icon-192-v1.png', sizes: '192x192', type: 'image/png' }),
        expect.objectContaining({ src: '/icons/icon-512-v1.png', sizes: '512x512', type: 'image/png' }),
        expect.objectContaining({ src: '/icons/icon-512-maskable-v1.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
        expect.objectContaining({ src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' }),
      ]),
    );
  });

  it('declares apple-touch-icon alongside favicon.svg and manifest in root layout metadata', () => {
    expect(metadata.manifest).toBe('/manifest.webmanifest');
    expect(metadata.icons).toEqual({
      icon: '/favicon.svg',
      apple: '/icons/apple-touch-icon-180-v1.png',
    });
  });

  it('ships valid PNG and SVG files on disk matching every manifest and apple icon path', async () => {
    const data = manifest();
    const icons = data.icons ?? [];

    for (const icon of icons) {
      const abs = resolve(process.cwd(), 'public', icon.src.replace(/^\//, ''));
      await access(abs);
      if (icon.type === 'image/png' && typeof icon.sizes === 'string') {
        const [expectedW, expectedH] = icon.sizes.split('x').map(Number);
        const dims = await readPngDimensions(icon.src);
        expect(dims).toEqual({ width: expectedW, height: expectedH });
      }
    }

    const appleIcon = (metadata.icons as { apple?: string })?.apple;
    expect(appleIcon).toBe('/icons/apple-touch-icon-180-v1.png');
    expect(await readPngDimensions(appleIcon!)).toEqual({ width: 180, height: 180 });
  });
});

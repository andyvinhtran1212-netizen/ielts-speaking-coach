import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Aver Learning — IELTS Practice',
    short_name: 'Aver Learning',
    description:
      'Luyện IELTS Speaking, Writing, Reading, Listening, Grammar và Từ vựng trên một nền tảng.',
    start_url: '/home',
    display: 'standalone',
    background_color: '#f7f8f7',
    theme_color: '#0f766e',
    lang: 'vi',
    icons: [
      {
        src: '/icons/icon-192-v1.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512-v1.png',
        sizes: '512x512',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512-maskable-v1.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/favicon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
      },
    ],
  };
}

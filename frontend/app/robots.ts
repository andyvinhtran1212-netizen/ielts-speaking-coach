import type { MetadataRoute } from 'next';

const PRIVATE_PREFIXES = [
  '/account',
  '/activate',
  '/admin',
  '/api',
  '/core-player',
  '/course/',
  '/courses/*/enroll', // G05-T16: under the allowed /courses; the page is noindex too
  '/enroll',
  '/exercises',
  '/help',
  '/home',
  '/instructor',
  '/listening',
  '/login',
  '/mock-exam', // G07-T11: '/mock' bỏ theo spec; '/mock-exam' giữ tới đợt 7b (T12b) vì tiền tố '/mock' từng chặn cả nó
  '/next-probe',
  '/onboarding',
  '/pages/',
  '/practice',
  '/pricing',
  '/profile',
  '/progress',
  '/quiz',
  '/reading',
  '/recorder-spike',
  '/result',
  '/speaking',
  '/start',
  '/teacher-resources',
  '/tests',
  '/vocabulary/exam',
  '/vocabulary/fill-in',
  '/vocabulary/flashcards',
  '/vocabulary/hub',
  '/vocabulary/learn',
  '/writing',
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: ['/', '/grammar/', '/vocabulary', '/library', '/courses', '/terms', '/privacy', '/contact', '/about'],
      disallow: PRIVATE_PREFIXES,
    },
    sitemap: 'https://www.averlearning.com/sitemap.xml',
    host: 'https://www.averlearning.com',
  };
}

import { init, type ExhaustiveDataCollection } from '@sentry/nextjs';
import { EDGE_INTEGRATIONS, sentryServerOptions } from './lib/sentry-server.mjs';

const options = sentryServerOptions({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.AVER_SENTRY_ENVIRONMENT,
  release: process.env.AVER_SENTRY_RELEASE,
});

if (options) init({
  ...options,
  dataCollection: options.dataCollection satisfies ExhaustiveDataCollection,
  integrations: (defaults) => defaults.filter(({ name }) => EDGE_INTEGRATIONS.has(name)),
});

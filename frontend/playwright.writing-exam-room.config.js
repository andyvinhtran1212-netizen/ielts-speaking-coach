// EXAMWRITE-0068 T003: the Writing exam-room journeys. Needs a production build
// made with `AVER_ENVIRONMENT=test` (no VERCEL_ENV), like the other native suites:
//   npx playwright test -c playwright.writing-exam-room.config.js
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests',
  testMatch: 'writing-exam-room.spec.js',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: 0,
  reporter: 'list',
  webServer: {
    command: 'npm run start',
    url: 'http://127.0.0.1:3213/writing/dashboard',
    env: { PORT: '3213', HOSTNAME: '127.0.0.1' },
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
  use: { baseURL: 'http://127.0.0.1:3213', browserName: 'chromium', viewport: { width: 1280, height: 800 }, trace: 'off', screenshot: 'only-on-failure' },
});

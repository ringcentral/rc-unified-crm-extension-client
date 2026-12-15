import { defineConfig } from '@playwright/test';

const joint = process.env.AC_JOINT_E2E === '1';

export default defineConfig({
  testDir: './e2e',
  grep: joint ? /@joint/ : undefined,
  grepInvert: joint ? undefined : /@joint/,
  outputDir: joint ? 'test-results-joint' : undefined,
  timeout: 90 * 1000,
  expect: {
    timeout: 15 * 1000,
  },
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    trace: joint ? 'retain-on-failure' : 'on-first-retry',
  },
});

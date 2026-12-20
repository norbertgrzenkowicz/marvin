import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile';
import { web } from '@e2e-dev/web';

const marvinUrl = process.env.MARVIN_URL ?? 'http://127.0.0.1:18787';

export default {
  projectId: 'marvin',
  tests: 'tests/**/*.e2e.ts',
  output: process.env.MARVIN_E2E_OUTPUT ?? '.e2e',
  timeout: 120_000,
  actionTimeout: 15_000,
  assertionTimeout: 15_000,
  cleanupTimeout: 30_000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  cache: 'off',
  trace: 'retain-on-failure',
  video: 'off',
  reporters: ['list', 'junit'],
  targets: [
    {
      name: 'web-desktop',
      engine: web({ viewport: { width: 1440, height: 900 } }),
      app: { url: marvinUrl },
    },
    {
      name: 'ios-iphone-17-pro',
      engine: mobile({ platform: 'ios', device: process.env.MARVIN_IOS_DEVICE ?? 'iPhone 17 Pro',
        session: process.env.MARVIN_IOS_DEVICE && `marvin-${process.env.MARVIN_IOS_DEVICE}` }),
      app: { bundleId: process.env.MARVIN_IOS_BUNDLE ?? 'app.marvin.local' },
    },
  ],
} satisfies E2EConfig;

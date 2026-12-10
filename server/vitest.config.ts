import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: { DATA_DIR: path.join(os.tmpdir(), `navigator-one-test-${process.pid}`) },
  },
});

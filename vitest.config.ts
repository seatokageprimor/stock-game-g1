import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Rng 重現性測試會跑 120 步×2，預設 5 秒會逾時
    testTimeout: 30000,
  },
});

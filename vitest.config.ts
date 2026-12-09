import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Rng 重現性測試會跑 120 步×2（18 檔股票約 30 秒），預設 5 秒會逾時
    testTimeout: 60000,
  },
});

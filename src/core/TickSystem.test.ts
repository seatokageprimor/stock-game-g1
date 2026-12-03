import { describe, expect, it } from 'vitest';
import { TickSystem } from './TickSystem';

describe('TickSystem', () => {
  it('計算正確的漲跌停價（含跨級距）', () => {
    // 平盤 100 元：漲停 110，跌停 90
    expect(TickSystem.calcLimitUp(100)).toBe(110);
    expect(TickSystem.calcLimitDown(100)).toBe(90);

    // 平盤 50 元：1.1倍 = 55（50以上跳0.1）；0.9倍 = 45（50以下跳0.05）
    expect(TickSystem.calcLimitUp(50)).toBe(55);
    expect(TickSystem.calcLimitDown(50)).toBe(45);

    // 平盤 48 元：1.1倍 = 52.8（跨過50後跳0.1）；0.9倍 = 43.2（40~50跳0.05）
    expect(TickSystem.calcLimitUp(48)).toBe(52.8);
    expect(TickSystem.calcLimitDown(48)).toBe(43.2);
  });

  it('驗證委託價格合法性', () => {
    const up = 55;
    const down = 45;
    expect(TickSystem.isValidPrice(50.1, up, down)).toBe(true);
    expect(TickSystem.isValidPrice(50.05, up, down)).toBe(false); // 50以上不能跳0.05
    expect(TickSystem.isValidPrice(49.95, up, down)).toBe(true);  // 50以下可以跳0.05
    expect(TickSystem.isValidPrice(55.1, up, down)).toBe(false);  // 超過漲停
  });
});
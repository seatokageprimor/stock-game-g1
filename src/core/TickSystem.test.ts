import { describe, expect, it } from 'vitest';
import { TickSystem } from './TickSystem';

describe('TickSystem', () => {
  it('計算正確的漲跌停價（含跨級距與期貨 1 點級距）', () => {
    expect(TickSystem.calcLimitUp(100)).toBe(110);
    expect(TickSystem.calcLimitDown(100)).toBe(90);

    expect(TickSystem.calcLimitUp(50)).toBe(55);
    expect(TickSystem.calcLimitDown(50)).toBe(45);

    expect(TickSystem.calcLimitUp(48)).toBe(52.8);
    expect(TickSystem.calcLimitDown(48)).toBe(43.2);

    expect(TickSystem.calcLimitUp(20000, true)).toBe(22000);
    expect(TickSystem.calcLimitDown(20000, true)).toBe(18000);
  });

  it('驗證委託價格合法性（現貨千金股 5 元一跳 vs 期貨 1 點一跳）', () => {
    const up = 55;
    const down = 45;
    expect(TickSystem.isValidPrice(50.1, up, down)).toBe(true);
    expect(TickSystem.isValidPrice(50.05, up, down)).toBe(false);
    expect(TickSystem.isValidPrice(49.95, up, down)).toBe(true);
    expect(TickSystem.isValidPrice(55.1, up, down)).toBe(false);

    // 現貨 1380 元（1000元以上）為 5 元一跳
    expect(TickSystem.isValidPrice(1381, 1515, 1245, false)).toBe(false);
    expect(TickSystem.isValidPrice(1385, 1515, 1245, false)).toBe(true);

    // 期貨 20001 點為 1 點一跳
    expect(TickSystem.isValidPrice(20001, 22000, 18000, true)).toBe(true);
  });

  it('跨級距上下跳檔與價格對齊', () => {
    expect(TickSystem.stepDown(50)).toBe(49.95);
    expect(TickSystem.stepUp(49.95)).toBe(50);
    expect(TickSystem.stepDown(100)).toBe(99.9);
    expect(TickSystem.stepUp(99.9)).toBe(100);
    expect(TickSystem.snapPrice(50.04)).toBe(50);
    expect(TickSystem.snapPrice(50.06)).toBe(50.1);

    expect(TickSystem.stepUp(20000, true)).toBe(20001);
    expect(TickSystem.stepDown(20000, true)).toBe(19999);
  });
});
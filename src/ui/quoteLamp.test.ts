import { describe, expect, it } from 'vitest';
import type { OrderBookSnapshot } from '../types/market';
import { resolveQuoteLamp } from './quoteLamp';

function book(overrides: Partial<OrderBookSnapshot>): OrderBookSnapshot {
  return {
    symbol: '2330',
    timestamp: 0,
    bids: [],
    asks: [],
    lastPrice: 100,
    limitUp: 110,
    limitDown: 90,
    spread: 0,
    midPrice: 100,
    ...overrides,
  };
}

describe('resolveQuoteLamp', () => {
  it('試撮有模擬成交價且在漲停時亮紅燈', () => {
    const r = resolveQuoteLamp(
      book({ isSimulated: true, simulatedPrice: 110, simulatedVolume: 500 }),
      false
    );
    expect(r.activePrice).toBe(110);
    expect(r.isLimitUp).toBe(true);
    expect(r.isLimitDown).toBe(false);
  });

  it('試撮有模擬成交價且在跌停時亮綠燈', () => {
    const r = resolveQuoteLamp(
      book({ isSimulated: true, simulatedPrice: 90, simulatedVolume: 500 }),
      false
    );
    expect(r.isLimitDown).toBe(true);
    expect(r.isLimitUp).toBe(false);
  });

  it('收盤試撮鎖漲停、無模擬成交價時，用最後成交價也要亮燈', () => {
    const r = resolveQuoteLamp(
      book({ isSimulated: true, lastPrice: 110, simulatedPrice: undefined }),
      false
    );
    expect(r.activePrice).toBe(110);
    expect(r.isLimitUp).toBe(true);
  });

  it('試撮無成交且最後成交價未觸及漲跌停時不亮燈', () => {
    const r = resolveQuoteLamp(
      book({ isSimulated: true, lastPrice: 100, simulatedPrice: undefined }),
      false
    );
    expect(r.activePrice).toBe(100);
    expect(r.isLimitUp).toBe(false);
    expect(r.isLimitDown).toBe(false);
  });

  it('盤中最後成交價跌停時亮綠燈', () => {
    const r = resolveQuoteLamp(book({ lastPrice: 90 }), false);
    expect(r.isLimitDown).toBe(true);
  });

  it('指數不亮個股漲跌停燈', () => {
    const r = resolveQuoteLamp(
      book({ isSimulated: true, simulatedPrice: 110, limitUp: 1000000, limitDown: 0 }),
      true
    );
    expect(r.isLimitUp).toBe(false);
    expect(r.isLimitDown).toBe(false);
  });
});

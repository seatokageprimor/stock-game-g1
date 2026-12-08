import { describe, expect, it } from 'vitest';
import { MatchingEngine } from './MatchingEngine';

describe('MatchingEngine', () => {
  it('同價位時間優先成交與五檔彙整', () => {
    const engine = new MatchingEngine('2330', 100);
    const s1 = engine.submitOrder({ accountId: 'a1', side: 'SELL', type: 'LIMIT', price: 101, quantity: 2, timestamp: 1000 });
    const s2 = engine.submitOrder({ accountId: 'a2', side: 'SELL', type: 'LIMIT', price: 101, quantity: 3, timestamp: 2000 });

    expect(engine.getOrderBookSnapshot().asks[0]).toEqual({
      price: 101,
      quantity: 5,
      visibleQuantity: 5,
      orderCount: 2,
      isMarket: false,
    });

    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'LIMIT', price: 101, quantity: 3, timestamp: 3000 });
    expect(s1.quantity - s1.filledQuantity).toBe(0);
    expect(s2.quantity - s2.filledQuantity).toBe(2);
    expect(engine.getOrderBookSnapshot().asks[0]).toEqual({
      price: 101,
      quantity: 2,
      visibleQuantity: 2,
      orderCount: 1,
      isMarket: false,
    });
  });

  it('跨價位市價單掃貨與冰山單隱藏數量', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.submitOrder({
      accountId: 'mm',
      side: 'SELL',
      type: 'ICEBERG',
      price: 100.5,
      quantity: 10,
      displayQuantity: 2,
      timestamp: 1000,
    });

    const snapBefore = engine.getOrderBookSnapshot();
    expect(snapBefore.asks[0].visibleQuantity).toBe(2);
    expect(snapBefore.asks[0].quantity).toBe(10);

    const buyMarket = engine.submitOrder({ accountId: 'p1', side: 'BUY', type: 'MARKET', quantity: 5, timestamp: 1002 });
    expect(buyMarket.status).toBe('FILLED');
    expect(engine.getOrderBookSnapshot().asks[0].visibleQuantity).toBe(1);
    expect(engine.getOrderBookSnapshot().asks[0].quantity).toBe(5);
  });

  it('冰山單當前批次吃完補單時，時間優先權排到同價位一般掛單之後', () => {
    const engine = new MatchingEngine('2330', 100);
    const ice = engine.submitOrder({
      accountId: 'mm',
      side: 'SELL',
      type: 'ICEBERG',
      price: 101,
      quantity: 6,
      displayQuantity: 2,
      timestamp: 1000,
    });
    const normal = engine.submitOrder({
      accountId: 'retail',
      side: 'SELL',
      type: 'LIMIT',
      price: 101,
      quantity: 3,
      timestamp: 1001,
    });

    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'MARKET', quantity: 4, timestamp: 1002 });

    expect(ice.filledQuantity).toBe(2);
    expect(normal.filledQuantity).toBe(2);
  });

  it('台股規則：無對手單時市價單以漲停價掛入委託簿，且優先於限價單成交', () => {
    const engine = new MatchingEngine('2330', 100);
    const limitBuy = engine.submitOrder({ accountId: 'p1', side: 'BUY', type: 'LIMIT', price: 110, quantity: 3, timestamp: 1000 });
    const mktBuy = engine.submitOrder({ accountId: 'p2', side: 'BUY', type: 'MARKET', quantity: 2, timestamp: 1001 });

    const snap = engine.getOrderBookSnapshot();
    expect(snap.bids[0]).toEqual({
      price: 110,
      quantity: 2,
      visibleQuantity: 2,
      orderCount: 1,
      isMarket: true,
    });
    expect(snap.bids[1]).toEqual({
      price: 110,
      quantity: 3,
      visibleQuantity: 3,
      orderCount: 1,
      isMarket: false,
    });

    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 110, quantity: 2, timestamp: 1002 });
    expect(mktBuy.filledQuantity).toBe(2);
    expect(limitBuy.filledQuantity).toBe(0);
  });

  it('成交明細精準記錄當下買一價、賣一價與內外盤方向', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'LIMIT', price: 99.5, quantity: 5, timestamp: 1000 });
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 100.5, quantity: 5, timestamp: 1001 });

    // 主動買進吃賣一（外盤 BUY）
    engine.submitOrder({ accountId: 'b2', side: 'BUY', type: 'MARKET', quantity: 2, timestamp: 1002 });
    const trades = engine.getRecentTrades(5);
    expect(trades).toHaveLength(1);
    expect(trades[0].bestBid).toBe(99.5);
    expect(trades[0].bestAsk).toBe(100.5);
    expect(trades[0].price).toBe(100.5);
    expect(trades[0].quantity).toBe(2);
    expect(trades[0].aggressorSide).toBe('BUY');
  });

  it('收盤換日（startNewTradingDay）清除未成交掛單並依最後成交價重置漲跌停', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 110, quantity: 10, timestamp: 1000 });
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'MARKET', quantity: 5, timestamp: 1001 });
    // 還有 5 張掛在 110 未成交，最後成交價 110
    expect(engine.getOpenOrders()).toHaveLength(1);
    expect(engine.getOrderBookSnapshot().lastPrice).toBe(110);

    const nextDay = engine.startNewTradingDay();
    expect(nextDay.refPrice).toBe(110);
    expect(nextDay.limitUp).toBe(121);
    expect(nextDay.limitDown).toBe(99);
    expect(engine.getOpenOrders()).toHaveLength(0);
    expect(engine.getOrderBookSnapshot().limitUp).toBe(121);
    expect(engine.getOrderBookSnapshot().limitDown).toBe(99);
  });

  it('讀檔還原（restoreOrders）與獨立傳入平盤參考價不改變當日漲跌停', () => {
    const engine = new MatchingEngine('2330', 100, 108);
    expect(engine.getOrderBookSnapshot().lastPrice).toBe(108);
    expect(engine.getOrderBookSnapshot().limitUp).toBe(110);
    expect(engine.getOrderBookSnapshot().limitDown).toBe(90);

    engine.restoreOrders([
      {
        id: 'ord_saved_1',
        accountId: 'player_1',
        symbol: '2330',
        side: 'BUY',
        type: 'LIMIT',
        price: 105,
        quantity: 10,
        filledQuantity: 3,
        status: 'PARTIAL',
        timestamp: 1000,
      },
    ]);

    expect(engine.getOpenOrders('player_1')).toHaveLength(1);
    expect(engine.getOrderBookSnapshot().bids[0].price).toBe(105);
    expect(engine.getOrderBookSnapshot().bids[0].quantity).toBe(7);
  });

  it('試撮集合競價：市價買單超量時成交價收漲停（台股規則）', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.setCallAuctionMode(true);
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'MARKET', quantity: 100_000 });
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 100, quantity: 10_000 });

    expect(engine.simulateCallAuction()).toEqual({ price: 110, volume: 10_000 });
  });

  it('試撮集合競價：市價賣單超量時成交價收跌停', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.setCallAuctionMode(true);
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'MARKET', quantity: 100_000 });
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'LIMIT', price: 100, quantity: 10_000 });

    expect(engine.simulateCallAuction()).toEqual({ price: 90, volume: 10_000 });
  });

  it('試撮集合競價：一般限價單仍以可全數滿足的價格撮合', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.setCallAuctionMode(true);
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'LIMIT', price: 101, quantity: 5 });
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 100, quantity: 5 });

    expect(engine.simulateCallAuction()).toEqual({ price: 100, volume: 5 });
  });

  it('試撮集合競價：無交集時不撮合', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.setCallAuctionMode(true);
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'LIMIT', price: 100, quantity: 5 });
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 105, quantity: 5 });

    expect(engine.simulateCallAuction()).toBeNull();
  });

  it('試撮成交執行：市價買超以漲停價成交，剩餘市價買單留倉', () => {
    const engine = new MatchingEngine('2330', 100);
    engine.setCallAuctionMode(true);
    engine.submitOrder({ accountId: 'b1', side: 'BUY', type: 'MARKET', quantity: 100_000 });
    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 100, quantity: 10_000 });

    const trades = engine.executeCallAuction(1000);
    expect(trades).toHaveLength(1);
    expect(trades[0].price).toBe(110);
    expect(trades[0].quantity).toBe(10_000);
    expect(engine.getOrderBookSnapshot().lastPrice).toBe(110);

    const open = engine.getOpenOrders('b1');
    expect(open).toHaveLength(1);
    expect(open[0].quantity - open[0].filledQuantity).toBe(90_000);
  });

  it('PostOnly 跨盤自動撤單與超過漲停價拒絕', () => {
    const engine = new MatchingEngine('2330', 100);
    expect(() =>
      engine.submitOrder({ accountId: 'p1', side: 'BUY', type: 'LIMIT', price: 110.5, quantity: 1 })
    ).toThrow();

    engine.submitOrder({ accountId: 's1', side: 'SELL', type: 'LIMIT', price: 101, quantity: 2 });
    const postOnly = engine.submitOrder({
      accountId: 'p1',
      side: 'BUY',
      type: 'LIMIT',
      price: 101,
      quantity: 1,
      isPostOnly: true,
    });
    expect(postOnly.status).toBe('CANCELED');
  });
});
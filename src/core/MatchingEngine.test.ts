import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MatchingEngine } from './MatchingEngine';

describe('MatchingEngine', () => {
  it('同價位時間優先成交與五檔彙整', () => {
    const engine = new MatchingEngine(100);
    const s1 = engine.submitOrder('SELL', 'LIMIT', 101, 2, 1000);
    const s2 = engine.submitOrder('SELL', 'LIMIT', 101, 3, 2000);

    assert.deepEqual(engine.getOrderBookSnapshot().asks[0], { price: 101, quantity: 5 });

    engine.submitOrder('BUY', 'LIMIT', 101, 3, 3000);
    assert.equal(s1.remainingQty, 0);
    assert.equal(s2.remainingQty, 2);
    assert.deepEqual(engine.getOrderBookSnapshot().asks[0], { price: 101, quantity: 2 });
  });

  it('跨價位市價單掃貨', () => {
    const engine = new MatchingEngine(100);
    engine.submitOrder('SELL', 'LIMIT', 100.5, 2, 1000);
    engine.submitOrder('SELL', 'LIMIT', 101, 4, 1001);

    const buyMarket = engine.submitOrder('BUY', 'MARKET', 0, 5, 1002);
    assert.equal(buyMarket.remainingQty, 0);
    assert.equal(engine.getOrderBookSnapshot().lastPrice, 101);
    assert.deepEqual(engine.getOrderBookSnapshot().asks[0], { price: 101, quantity: 1 });
  });

  it('超過漲停價委託遭拒與刪單功能', () => {
    const engine = new MatchingEngine(100);
    assert.throws(() => engine.submitOrder('BUY', 'LIMIT', 110.5, 1));

    const order = engine.submitOrder('BUY', 'LIMIT', 99, 5);
    assert.equal(engine.cancelOrder(order.id), true);
    assert.equal(engine.getOrderBookSnapshot().bids.length, 0);
  });
});
import type { IMarketAdapter } from '../interfaces/IMarketAdapter';
import type {
  AccountState,
  Candle,
  Order,
  OrderBookSnapshot,
  OrderSide,
  OrderType,
  Trade,
} from '../types/market';
import { AccountManager } from '../state/AccountManager';
import { CandleAggregator } from './CandleAggregator';
import { MatchingEngine } from './MatchingEngine';

export class LocalMarketAdapter implements IMarketAdapter {
  private engine: MatchingEngine;
  private account: AccountManager;
  private aggregator: CandleAggregator;

  constructor(refPrice = 100, initialCash = 1_000_000, candleIntervalMs = 2000) {
    this.engine = new MatchingEngine(refPrice);
    this.account = new AccountManager(initialCash, refPrice);
    this.aggregator = new CandleAggregator(candleIntervalMs);

    // 訂閱成交事件，自動更新帳戶與 K 線
    this.engine.onTrade((trade, buyOrder, sellOrder) => {
      this.account.onTrade(trade, buyOrder, sellOrder);
      this.aggregator.onTrade(trade);
    });
  }

  placeOrder(side: OrderSide, type: OrderType, price: number, quantity: number): Order {
    return this.engine.submitOrder(side, type, price, quantity, Date.now(), false);
  }

  /**
   * 預留給階段四主力 AI 送單使用
   */
  placeBotOrder(side: OrderSide, type: OrderType, price: number, quantity: number): Order {
    return this.engine.submitOrder(side, type, price, quantity, Date.now(), true);
  }

  cancelOrder(orderId: string): boolean {
    return this.engine.cancelOrder(orderId);
  }

  getOrderBook(): OrderBookSnapshot {
    return this.engine.getOrderBookSnapshot();
  }

  getOpenOrders(): Order[] {
    return this.engine.getOpenOrders(false);
  }

  getRecentTrades(limit = 30): Trade[] {
    return this.engine.getRecentTrades(limit);
  }

  getCandles(): Candle[] {
    return this.aggregator.getCandles();
  }

  getAccountState(): AccountState {
    return this.account.getState();
  }
}
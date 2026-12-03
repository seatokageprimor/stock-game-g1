import type { Order, OrderBookSnapshot, OrderSide, OrderType, Trade } from '../types/market';import { OrderBook } from './OrderBook';
import { TickSystem } from './TickSystem';

export type TradeListener = (trade: Trade, buyOrder: Order, sellOrder: Order) => void;

export class MatchingEngine {
  private orderBook = new OrderBook();
  private lastPrice: number;
  private limitUp: number;
  private limitDown: number;
  private orderSeq = 0;
  private tradeSeq = 0;
  private trades: Trade[] = [];
  private listeners: TradeListener[] = [];

  constructor(refPrice: number) {
    this.lastPrice = refPrice;
    this.limitUp = TickSystem.calcLimitUp(refPrice);
    this.limitDown = TickSystem.calcLimitDown(refPrice);
  }

  onTrade(listener: TradeListener): void {
    this.listeners.push(listener);
  }

  submitOrder(
    side: OrderSide,
    type: OrderType,
    price: number,
    quantity: number,
    timestamp = Date.now(),
    isBot = false
  ): Order {
    if (quantity <= 0 || !Number.isInteger(quantity)) {
      throw new Error('委託張數必須為正整數');
    }
    if (type === 'LIMIT' && !TickSystem.isValidPrice(price, this.limitUp, this.limitDown)) {
      throw new Error(`委託價格 ${price} 不符合跳動單位或超出漲跌停範圍 (${this.limitDown} ~ ${this.limitUp})`);
    }

    const order: Order = {
      id: `ORD-${++this.orderSeq}`,
      side,
      type,
      price: type === 'MARKET' ? 0 : price,
      quantity,
      remainingQty: quantity,
      timestamp,
      isBot,
    };

    if (side === 'BUY') {
      this.matchBuyOrder(order, timestamp);
    } else {
      this.matchSellOrder(order, timestamp);
    }

    this.orderBook.pruneFilled();

    // 限價單若還有剩餘張數則掛入委託簿；市價單未完全成交則直接取消剩餘部分
    if (order.remainingQty > 0 && order.type === 'LIMIT') {
      this.orderBook.addOrder(order);
    }

    return order;
  }

  cancelOrder(orderId: string): boolean {
    return this.orderBook.removeOrder(orderId);
  }

  getOrderBookSnapshot(): OrderBookSnapshot {
    return this.orderBook.getSnapshot(this.lastPrice, this.limitUp, this.limitDown);
  }

  getOpenOrders(includeBot = false): Order[] {
    return this.orderBook.getOpenOrders(includeBot);
  }

  getRecentTrades(limit = 50): Trade[] {
    return this.trades.slice(-limit);
  }

  private matchBuyOrder(buyOrder: Order, timestamp: number): void {
    while (buyOrder.remainingQty > 0) {
      const bestAsk = this.orderBook.getBestAsk();
      if (!bestAsk) break;
      if (buyOrder.type === 'LIMIT' && buyOrder.price < bestAsk.price) break;

      const fillQty = Math.min(buyOrder.remainingQty, bestAsk.remainingQty);
      const fillPrice = bestAsk.price; // 掛單方價格成交

      buyOrder.remainingQty -= fillQty;
      bestAsk.remainingQty -= fillQty;
      this.lastPrice = fillPrice;

      this.recordTrade(fillPrice, fillQty, buyOrder, bestAsk, timestamp);
    }
  }

  private matchSellOrder(sellOrder: Order, timestamp: number): void {
    while (sellOrder.remainingQty > 0) {
      const bestBid = this.orderBook.getBestBid();
      if (!bestBid) break;
      if (sellOrder.type === 'LIMIT' && sellOrder.price > bestBid.price) break;

      const fillQty = Math.min(sellOrder.remainingQty, bestBid.remainingQty);
      const fillPrice = bestBid.price; // 掛單方價格成交

      sellOrder.remainingQty -= fillQty;
      bestBid.remainingQty -= fillQty;
      this.lastPrice = fillPrice;

      this.recordTrade(fillPrice, fillQty, bestBid, sellOrder, timestamp);
    }
  }

  private recordTrade(price: number, quantity: number, buyOrder: Order, sellOrder: Order, timestamp: number): void {
    const trade: Trade = {
      id: `TRD-${++this.tradeSeq}`,
      price,
      quantity,
      buyerOrderId: buyOrder.id,
      sellerOrderId: sellOrder.id,
      timestamp,
    };
    this.trades.push(trade);
    for (const listener of this.listeners) {
      listener(trade, buyOrder, sellOrder);
    }
  }
}
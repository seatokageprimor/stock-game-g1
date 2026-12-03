import type { Order, OrderBookLevel, OrderBookSnapshot } from '../types/market';
export class OrderBook {
  private bids: Order[] = []; // 買單佇列
  private asks: Order[] = []; // 賣單佇列
  private orderMap: Map<string, Order> = new Map();

  addOrder(order: Order): void {
    if (order.remainingQty <= 0) return;
    this.orderMap.set(order.id, order);

    if (order.side === 'BUY') {
      this.bids.push(order);
      // 買單：價格高優先，同價位時間早優先
      this.bids.sort((a, b) => (b.price !== a.price ? b.price - a.price : a.timestamp - b.timestamp));
    } else {
      this.asks.push(order);
      // 賣單：價格低優先，同價位時間早優先
      this.asks.sort((a, b) => (a.price !== b.price ? a.price - b.price : a.timestamp - b.timestamp));
    }
  }

  removeOrder(orderId: string): boolean {
    const order = this.orderMap.get(orderId);
    if (!order) return false;

    this.orderMap.delete(orderId);
    if (order.side === 'BUY') {
      this.bids = this.bids.filter((o) => o.id !== orderId);
    } else {
      this.asks = this.asks.filter((o) => o.id !== orderId);
    }
    return true;
  }

  /**
   * 清除已完全成交（remainingQty === 0）的委託單
   */
  pruneFilled(): void {
    this.bids = this.bids.filter((o) => {
      if (o.remainingQty <= 0) {
        this.orderMap.delete(o.id);
        return false;
      }
      return true;
    });

    this.asks = this.asks.filter((o) => {
      if (o.remainingQty <= 0) {
        this.orderMap.delete(o.id);
        return false;
      }
      return true;
    });
  }

  getBestBid(): Order | undefined {
    return this.bids[0];
  }

  getBestAsk(): Order | undefined {
    return this.asks[0];
  }

  getOpenOrders(includeBot = false): Order[] {
    const all = [...this.bids, ...this.asks];
    return includeBot ? all : all.filter((o) => !o.isBot);
  }

  getSnapshot(lastPrice: number, limitUp: number, limitDown: number): OrderBookSnapshot {
    return {
      bids: this.aggregateLevels(this.bids, 5),
      asks: this.aggregateLevels(this.asks, 5),
      lastPrice,
      limitUp,
      limitDown,
    };
  }

  private aggregateLevels(orders: Order[], depth: number): OrderBookLevel[] {
    const levels: OrderBookLevel[] = [];
    for (const order of orders) {
      const last = levels[levels.length - 1];
      if (last && last.price === order.price) {
        last.quantity += order.remainingQty;
      } else if (levels.length < depth) {
        levels.push({ price: order.price, quantity: order.remainingQty });
      } else {
        break;
      }
    }
    return levels;
  }
}
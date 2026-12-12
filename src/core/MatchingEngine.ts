import type {
  CallAuctionQuote,
  Order,
  OrderBookLevel,
  OrderBookSnapshot,
  OrderSide,
  OrderType,
  TraderTier,
  Trade,
} from '../types/market';
import { TickSystem } from './TickSystem';

type TradeListener = (trade: Trade, buyOrder: Order, sellOrder: Order) => void;
type StopTriggerValidator = (order: Order) => boolean;

export interface SubmitOrderInput {
  accountId: string;
  side: OrderSide;
  type: OrderType;
  price?: number;
  quantity: number;
  timestamp?: number;
  traderTier?: TraderTier;
  displayQuantity?: number;
  isPostOnly?: boolean;
}

export class MatchingEngine {
  readonly symbol: string;
  readonly isFutures: boolean;
  private bids: Order[] = [];
  private asks: Order[] = [];
  private stopOrders: Order[] = [];
  private trades: Trade[] = [];
  private listeners: TradeListener[] = [];
  private stopValidator?: StopTriggerValidator;
  private refPrice: number;
  private lastPrice: number;
  private limitUp: number;
  private limitDown: number;
  /** 單日漲跌幅上限（0.1＝±10%）；槓桿 ETF 由 LocalMarketAdapter 依槓桿倍數放大。 */
  readonly limitRatio: number;
  /** 固定跳動單位；ETF 用 0.1（不看台股價格級距），個股／期貨不設。 */
  readonly tickSize?: number;
  private seq = 0;
  private callAuctionMode = false;
  private lastSimulatedQuote: CallAuctionQuote | null = null;
  private bookDirty = true;
  private cachedSnapshot5: OrderBookSnapshot | null = null;

  constructor(
    symbol: string,
    refPrice: number,
    currentLastPrice?: number,
    isFutures = false,
    limitRatio = 0.1,
    tickSize?: number
  ) {
    this.symbol = symbol;
    this.isFutures = isFutures;
    this.limitRatio = isFutures ? 0.1 : limitRatio;
    this.tickSize = !isFutures && tickSize && tickSize > 0 ? tickSize : undefined;
    const safeRef = Number.isFinite(refPrice) && refPrice > 0 ? refPrice : 100;
    this.refPrice = safeRef;
    this.lastPrice =
      currentLastPrice !== undefined && Number.isFinite(currentLastPrice) && currentLastPrice > 0
        ? currentLastPrice
        : safeRef;
    this.limitUp = TickSystem.calcLimitUp(safeRef, this.isFutures, this.limitRatio, this.tickSize);
    this.limitDown = TickSystem.calcLimitDown(safeRef, this.isFutures, this.limitRatio, this.tickSize);
  }

  getRefPrice(): number {
    return this.refPrice;
  }

  setCallAuctionMode(enabled: boolean): void {
    this.callAuctionMode = enabled;
    if (!enabled) {
      this.lastSimulatedQuote = null;
    }
    this.bookDirty = true;
  }

  isCallAuctionMode(): boolean {
    return this.callAuctionMode;
  }

  onTrade(listener: TradeListener): void {
    this.listeners.push(listener);
  }

  setStopTriggerValidator(validator: StopTriggerValidator): void {
    this.stopValidator = validator;
  }

  simulateCallAuction(): CallAuctionQuote | null {
    if (this.bids.length === 0 || this.asks.length === 0) return null;

    const candidatePrices = new Set<number>([this.lastPrice, this.refPrice]);
    for (const o of this.bids) {
      if (o.price !== undefined) candidatePrices.add(o.price);
    }
    for (const o of this.asks) {
      if (o.price !== undefined) candidatePrices.add(o.price);
    }

    // 台股集合競價（證交所營業細則 58-3）：
    // 1. 滿足最大成交量，且高於決定價格的買單、低於決定價格的賣單須全部成交。
    // 2. 決定價格的買賣申報至少一方全部滿足。
    // 3. 多個價位符合時，取最接近當市最近一次成交價者。
    // 市價單已以漲停／跌停價掛入（submitOrder 的 effectivePrice），
    // 因此市價買單在低於漲停的價位都算「更積極的買單」，只有漲停價能全部滿足它，
    // 買氣大量失衡時成交價自然收到漲停（賣方過量時同理收到跌停）。
    let bestPrice: number | null = null;
    let maxMatchedVol = 0;
    let minDiffFromLast = Infinity;

    for (const p of candidatePrices) {
      if (p < this.limitDown || p > this.limitUp) continue;

      let cumBid = 0;
      let strictBid = 0;
      for (const b of this.bids) {
        const rem = b.quantity - b.filledQuantity;
        if (rem <= 0) continue;
        const px = b.type === 'MARKET' ? this.limitUp : b.price!;
        if (px >= p) cumBid += rem;
        if (px > p) strictBid += rem;
      }

      let cumAsk = 0;
      let strictAsk = 0;
      for (const a of this.asks) {
        const rem = a.quantity - a.filledQuantity;
        if (rem <= 0) continue;
        const px = a.type === 'MARKET' ? this.limitDown : a.price!;
        if (px <= p) cumAsk += rem;
        if (px < p) strictAsk += rem;
      }

      const matched = Math.min(cumBid, cumAsk);
      if (matched <= 0) continue;

      // 規則 1：決定價之上（下）的積極申報必須全部成交。
      if (strictBid > matched || strictAsk > matched) continue;
      // 規則 2：至少一方在決定價全部滿足。
      if (cumBid !== matched && cumAsk !== matched) continue;

      const diffFromLast = Math.abs(p - this.lastPrice);
      if (matched > maxMatchedVol || (matched === maxMatchedVol && diffFromLast < minDiffFromLast)) {
        maxMatchedVol = matched;
        minDiffFromLast = diffFromLast;
        bestPrice = p;
      }
    }

    if (bestPrice === null || maxMatchedVol <= 0) return null;
    const quote = { price: bestPrice, volume: maxMatchedVol };
    this.lastSimulatedQuote = quote;
    return quote;
  }

  executeCallAuction(timestamp = Date.now()): Trade[] {
    const quote = this.simulateCallAuction();
    this.callAuctionMode = false;
    this.lastSimulatedQuote = null;

    if (!quote || quote.volume <= 0) {
      return [];
    }

    const clearingPrice = quote.price;
    const executedTrades: Trade[] = [];
    let guard = 0;

    while (this.bids.length > 0 && this.asks.length > 0 && guard++ < 1000) {
      const bestBid = this.bids[0];
      const bestAsk = this.asks[0];

      const bidEligible = bestBid.type === 'MARKET' || bestBid.price! >= clearingPrice;
      const askEligible = bestAsk.type === 'MARKET' || bestAsk.price! <= clearingPrice;
      if (!bidEligible || !askEligible) break;

      const snapBid = bestBid.price;
      const snapAsk = bestAsk.price;
      const bidRem = bestBid.quantity - bestBid.filledQuantity;
      const askRem = bestAsk.quantity - bestAsk.filledQuantity;
      const tradeQty = Math.min(bidRem, askRem);

      if (tradeQty <= 0) break;

      bestBid.filledQuantity += tradeQty;
      bestAsk.filledQuantity += tradeQty;
      bestBid.status = bestBid.filledQuantity >= bestBid.quantity ? 'FILLED' : 'PARTIAL';
      bestAsk.status = bestAsk.filledQuantity >= bestAsk.quantity ? 'FILLED' : 'PARTIAL';

      const makerId = bestBid.timestamp <= bestAsk.timestamp ? bestBid.id : bestAsk.id;
      const aggressor: OrderSide = clearingPrice >= this.lastPrice ? 'BUY' : 'SELL';

      const trade = this.recordTrade(
        clearingPrice,
        tradeQty,
        timestamp,
        bestBid,
        bestAsk,
        makerId,
        snapBid,
        snapAsk,
        aggressor
      );
      executedTrades.push(trade);

      if (bestBid.filledQuantity >= bestBid.quantity) {
        this.bids.shift();
      } else if (bestBid.type === 'ICEBERG' && bestBid.displayQuantity !== undefined) {
        const rem = bestBid.quantity - bestBid.filledQuantity;
        bestBid.peakRemaining = Math.min(rem, bestBid.displayQuantity);
      }

      if (bestAsk.filledQuantity >= bestAsk.quantity) {
        this.asks.shift();
      } else if (bestAsk.type === 'ICEBERG' && bestAsk.displayQuantity !== undefined) {
        const rem = bestAsk.quantity - bestAsk.filledQuantity;
        bestAsk.peakRemaining = Math.min(rem, bestAsk.displayQuantity);
      }
    }

    this.evaluateStopOrders(timestamp);
    this.bookDirty = true;
    return executedTrades;
  }

  startNewTradingDay(): { refPrice: number; limitUp: number; limitDown: number } {
    for (const o of [...this.bids, ...this.asks, ...this.stopOrders]) {
      o.status = 'CANCELED';
    }
    this.bids = [];
    this.asks = [];
    this.stopOrders = [];
    this.trades = [];
    this.lastSimulatedQuote = null;
    this.bookDirty = true;

    const nextRef = TickSystem.snapPrice(this.lastPrice, this.isFutures, this.tickSize);
    this.refPrice = nextRef;
    this.lastPrice = nextRef;
    this.limitUp = TickSystem.calcLimitUp(nextRef, this.isFutures, this.limitRatio, this.tickSize);
    this.limitDown = TickSystem.calcLimitDown(nextRef, this.isFutures, this.limitRatio, this.tickSize);

    return {
      refPrice: this.refPrice,
      limitUp: this.limitUp,
      limitDown: this.limitDown,
    };
  }

  /** 新局開場價隨機化：把參考價、最新價、漲跌停一起重設（讀檔不呼叫）。 */
  resetOpeningQuote(price: number): void {
    const safe = TickSystem.snapPrice(Math.max(1, price), this.isFutures, this.tickSize);
    this.refPrice = safe;
    this.lastPrice = safe;
    this.limitUp = TickSystem.calcLimitUp(safe, this.isFutures, this.limitRatio, this.tickSize);
    this.limitDown = TickSystem.calcLimitDown(safe, this.isFutures, this.limitRatio, this.tickSize);
    this.bids = [];
    this.asks = [];
    this.stopOrders = [];
    this.trades = [];
    this.lastSimulatedQuote = null;
    this.bookDirty = true;
  }

  restoreOrders(savedOrders: Order[]): void {
    for (const raw of savedOrders) {
      const o: Order = structuredClone(raw);
      if (o.quantity - o.filledQuantity <= 0) continue;

      if (o.type === 'STOP') {
        this.stopOrders.push(o);
      } else if (o.side === 'BUY') {
        this.bids.push(o);
      } else {
        this.asks.push(o);
      }
    }
    this.sortBids();
    this.sortAsks();
    this.bookDirty = true;
  }

  submitOrder(input: SubmitOrderInput): Order {
    const {
      accountId,
      side,
      type,
      price,
      quantity,
      timestamp = Date.now(),
      traderTier = 'RETAIL',
      displayQuantity,
      isPostOnly = false,
    } = input;

    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('委託數量無效');
    }

    if (type !== 'MARKET') {
      if (
        price === undefined ||
        !Number.isFinite(price) ||
        !TickSystem.isValidPrice(price, this.limitUp, this.limitDown, this.isFutures, this.tickSize)
      ) {
        throw new Error(`委託價格 ${price} 超出漲跌停或不符合跳動單位`);
      }
    }

    const resolvedDisplayQty =
      type === 'ICEBERG'
        ? Math.max(1, Math.min(quantity, displayQuantity ?? Math.ceil(quantity / 4)))
        : undefined;

    const effectivePrice =
      type === 'MARKET'
        ? side === 'BUY'
          ? this.limitUp
          : this.limitDown
        : price;

    const order: Order = {
      id: `ord_${this.symbol}_${++this.seq}_${timestamp}`,
      accountId,
      symbol: this.symbol,
      side,
      type,
      price: effectivePrice,
      quantity,
      filledQuantity: 0,
      status: 'OPEN',
      timestamp,
      traderTier,
      displayQuantity: resolvedDisplayQty,
      peakRemaining: resolvedDisplayQty,
      isPostOnly,
    };

    if (this.callAuctionMode) {
      if (type === 'STOP') {
        this.stopOrders.push(order);
        return order;
      }
      if (order.isPostOnly && this.wouldCrossBook(order)) {
        order.status = 'CANCELED';
        return order;
      }
      if (order.side === 'BUY') {
        this.insertBid(order);
      } else {
        this.insertAsk(order);
      }
      this.bookDirty = true;
      return order;
    }

    if (type === 'STOP') {
      const stopPrice = price!;
      const alreadyTriggered =
        (side === 'BUY' && this.lastPrice >= stopPrice) ||
        (side === 'SELL' && this.lastPrice <= stopPrice);

      if (!alreadyTriggered) {
        this.stopOrders.push(order);
        return order;
      }
      if (this.stopValidator && !this.stopValidator(order)) {
        order.status = 'CANCELED';
        return order;
      }
      order.type = 'MARKET';
      order.price = side === 'BUY' ? this.limitUp : this.limitDown;
    }

    if (order.isPostOnly && (order.type === 'LIMIT' || order.type === 'ICEBERG')) {
      if (this.wouldCrossBook(order)) {
        order.status = 'CANCELED';
        return order;
      }
    }

    this.processOrder(order, timestamp);
    return order;
  }

  cancelOrder(orderId: string): boolean {
    const cancelFrom = (list: Order[]): boolean => {
      const idx = list.findIndex((o) => o.id === orderId);
      if (idx !== -1) {
        list[idx].status = 'CANCELED';
        list.splice(idx, 1);
        return true;
      }
      return false;
    };

    const removed = cancelFrom(this.bids) || cancelFrom(this.asks) || cancelFrom(this.stopOrders);
    if (removed) this.bookDirty = true;
    return removed;
  }

  getOrderBookSnapshot(depth = 5): OrderBookSnapshot {
    if (depth === 5 && !this.bookDirty && this.cachedSnapshot5) {
      return this.cachedSnapshot5;
    }

    const bids = this.aggregateLevels(this.bids, depth);
    const asks = this.aggregateLevels(this.asks, depth);
    const bestBid = bids[0]?.price ?? this.lastPrice;
    const bestAsk = asks[0]?.price ?? this.lastPrice;
    const spread = bids.length > 0 && asks.length > 0 ? TickSystem.roundPrice(bestAsk - bestBid) : 0;
    const midPrice =
      bids.length > 0 && asks.length > 0
        ? TickSystem.roundPrice((bestBid + bestAsk) / 2)
        : this.lastPrice;

    let simQuote: CallAuctionQuote | null = null;
    if (this.callAuctionMode) {
      simQuote =
        this.simulateCallAuction() ??
        (this.lastSimulatedQuote
          ? { price: this.lastSimulatedQuote.price, volume: 0 }
          : null);
    }

    const snap: OrderBookSnapshot = {
      symbol: this.symbol,
      timestamp: Date.now(),
      bids,
      asks,
      lastPrice: this.lastPrice,
      limitUp: this.limitUp,
      limitDown: this.limitDown,
      spread,
      midPrice,
      isSimulated: this.callAuctionMode,
      simulatedPrice: simQuote?.price,
      simulatedVolume: simQuote?.volume,
      tickSize: this.getPriceTick(),
    };

    if (depth === 5) {
      this.cachedSnapshot5 = snap;
      this.bookDirty = false;
    }
    return snap;
  }

  /** 這一檔目前的跳動單位（ETF 固定 0.1、期貨 1、個股依價格級距）。 */
  getPriceTick(): number {
    return TickSystem.getTickSize(this.lastPrice, this.isFutures, this.tickSize);
  }

  forEachBookOrder(cb: (order: Order) => void): void {
    for (let i = 0; i < this.bids.length; i++) {
      cb(this.bids[i]);
    }
    for (let i = 0; i < this.asks.length; i++) {
      cb(this.asks[i]);
    }
  }

  getOpenOrders(accountId?: string): Order[] {
    const all = [...this.bids, ...this.asks, ...this.stopOrders].filter(
      (o) => o.quantity - o.filledQuantity > 0 && (o.status === 'OPEN' || o.status === 'PARTIAL')
    );
    return accountId ? all.filter((o) => o.accountId === accountId) : all;
  }

  getRecentTrades(limit = 30): Trade[] {
    return this.trades.slice(-limit);
  }

  private wouldCrossBook(order: Order): boolean {
    if (order.price === undefined) return true;
    if (order.side === 'BUY') {
      return this.asks.length > 0 && order.price >= this.asks[0].price!;
    }
    return this.bids.length > 0 && order.price <= this.bids[0].price!;
  }

  private processOrder(order: Order, timestamp: number): void {
    if (order.side === 'BUY') {
      this.matchBuyOrder(order, timestamp);
      const rem = order.quantity - order.filledQuantity;
      if (rem > 0 && (order.type === 'LIMIT' || order.type === 'ICEBERG' || order.type === 'MARKET')) {
        if (order.type === 'ICEBERG' && order.displayQuantity !== undefined) {
          order.peakRemaining = Math.min(rem, order.displayQuantity);
        }
        this.insertBid(order);
      }
    } else {
      this.matchSellOrder(order, timestamp);
      const rem = order.quantity - order.filledQuantity;
      if (rem > 0 && (order.type === 'LIMIT' || order.type === 'ICEBERG' || order.type === 'MARKET')) {
        if (order.type === 'ICEBERG' && order.displayQuantity !== undefined) {
          order.peakRemaining = Math.min(rem, order.displayQuantity);
        }
        this.insertAsk(order);
      }
    }

    this.evaluateStopOrders(timestamp);
    this.bookDirty = true;
  }

  private compareBid(a: Order, b: Order): number {
    if (b.price! !== a.price!) return b.price! - a.price!;
    const aMkt = a.type === 'MARKET' ? 0 : 1;
    const bMkt = b.type === 'MARKET' ? 0 : 1;
    if (aMkt !== bMkt) return aMkt - bMkt;
    return a.timestamp - b.timestamp;
  }

  private compareAsk(a: Order, b: Order): number {
    if (a.price! !== b.price!) return a.price! - b.price!;
    const aMkt = a.type === 'MARKET' ? 0 : 1;
    const bMkt = b.type === 'MARKET' ? 0 : 1;
    if (aMkt !== bMkt) return aMkt - bMkt;
    return a.timestamp - b.timestamp;
  }

  private insertBid(order: Order): void {
    const list = this.bids;
    const n = list.length;
    if (n === 0 || this.compareBid(list[n - 1], order) <= 0) {
      list.push(order);
      return;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compareBid(list[mid], order) <= 0) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, order);
  }

  private insertAsk(order: Order): void {
    const list = this.asks;
    const n = list.length;
    if (n === 0 || this.compareAsk(list[n - 1], order) <= 0) {
      list.push(order);
      return;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compareAsk(list[mid], order) <= 0) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, order);
  }

  private sortBids(): void {
    this.bids.sort((a, b) => this.compareBid(a, b));
  }

  private sortAsks(): void {
    this.asks.sort((a, b) => this.compareAsk(a, b));
  }

  private matchBuyOrder(buyOrder: Order, timestamp: number): void {
    let guard = 0;
    while (buyOrder.filledQuantity < buyOrder.quantity && this.asks.length > 0 && guard++ < 500) {
      const bestAsk = this.asks[0];
      if (buyOrder.type !== 'MARKET' && buyOrder.price! < bestAsk.price!) break;

      const snapBid = this.bids[0]?.price;
      const snapAsk = bestAsk.price;

      const buyRem = buyOrder.quantity - buyOrder.filledQuantity;
      const askRem = bestAsk.quantity - bestAsk.filledQuantity;
      const availableSlice =
        bestAsk.type === 'ICEBERG' && bestAsk.peakRemaining !== undefined
          ? Math.min(askRem, bestAsk.peakRemaining)
          : askRem;

      const tradeQty = Math.min(buyRem, availableSlice);

      buyOrder.filledQuantity += tradeQty;
      bestAsk.filledQuantity += tradeQty;

      buyOrder.status = buyOrder.filledQuantity >= buyOrder.quantity ? 'FILLED' : 'PARTIAL';
      bestAsk.status = bestAsk.filledQuantity >= bestAsk.quantity ? 'FILLED' : 'PARTIAL';

      this.recordTrade(bestAsk.price!, tradeQty, timestamp, buyOrder, bestAsk, bestAsk.id, snapBid, snapAsk, 'BUY');

      if (bestAsk.filledQuantity >= bestAsk.quantity) {
        this.asks.shift();
      } else if (bestAsk.type === 'ICEBERG' && bestAsk.peakRemaining !== undefined) {
        bestAsk.peakRemaining -= tradeQty;
        if (bestAsk.peakRemaining <= 0) {
          const newRem = bestAsk.quantity - bestAsk.filledQuantity;
          bestAsk.peakRemaining = Math.min(newRem, bestAsk.displayQuantity ?? newRem);
          bestAsk.timestamp = timestamp + 0.001 * this.seq;
          this.sortAsks();
        }
      }
    }
  }

  private matchSellOrder(sellOrder: Order, timestamp: number): void {
    let guard = 0;
    while (sellOrder.filledQuantity < sellOrder.quantity && this.bids.length > 0 && guard++ < 500) {
      const bestBid = this.bids[0];
      if (sellOrder.type !== 'MARKET' && sellOrder.price! > bestBid.price!) break;

      const snapBid = bestBid.price;
      const snapAsk = this.asks[0]?.price;

      const sellRem = sellOrder.quantity - sellOrder.filledQuantity;
      const bidRem = bestBid.quantity - bestBid.filledQuantity;
      const availableSlice =
        bestBid.type === 'ICEBERG' && bestBid.peakRemaining !== undefined
          ? Math.min(bidRem, bestBid.peakRemaining)
          : bidRem;

      const tradeQty = Math.min(sellRem, availableSlice);

      sellOrder.filledQuantity += tradeQty;
      bestBid.filledQuantity += tradeQty;

      sellOrder.status = sellOrder.filledQuantity >= sellOrder.quantity ? 'FILLED' : 'PARTIAL';
      bestBid.status = bestBid.filledQuantity >= bestBid.quantity ? 'FILLED' : 'PARTIAL';

      this.recordTrade(bestBid.price!, tradeQty, timestamp, bestBid, sellOrder, bestBid.id, snapBid, snapAsk, 'SELL');

      if (bestBid.filledQuantity >= bestBid.quantity) {
        this.bids.shift();
      } else if (bestBid.type === 'ICEBERG' && bestBid.peakRemaining !== undefined) {
        bestBid.peakRemaining -= tradeQty;
        if (bestBid.peakRemaining <= 0) {
          const newRem = bestBid.quantity - bestBid.filledQuantity;
          bestBid.peakRemaining = Math.min(newRem, bestBid.displayQuantity ?? newRem);
          bestBid.timestamp = timestamp + 0.001 * this.seq;
          this.sortBids();
        }
      }
    }
  }

  private evaluateStopOrders(timestamp: number): void {
    const triggered: Order[] = [];
    this.stopOrders = this.stopOrders.filter((stopOrder) => {
      const stopPrice = stopOrder.price!;
      const hit =
        (stopOrder.side === 'BUY' && this.lastPrice >= stopPrice) ||
        (stopOrder.side === 'SELL' && this.lastPrice <= stopPrice);
      if (hit) {
        triggered.push(stopOrder);
        return false;
      }
      return true;
    });

    for (const order of triggered) {
      if (this.stopValidator && !this.stopValidator(order)) {
        order.status = 'CANCELED';
        continue;
      }
      order.type = 'MARKET';
      order.price = order.side === 'BUY' ? this.limitUp : this.limitDown;
      this.processOrder(order, timestamp);
    }
  }

  private recordTrade(
    price: number,
    quantity: number,
    timestamp: number,
    buyOrder: Order,
    sellOrder: Order,
    makerOrderId: string,
    bestBid?: number,
    bestAsk?: number,
    aggressorSide?: OrderSide
  ): Trade {
    this.lastPrice = price;
    const trade: Trade = {
      id: `trd_${this.symbol}_${++this.seq}_${timestamp}`,
      symbol: this.symbol,
      price,
      quantity,
      bestBid,
      bestAsk,
      aggressorSide,
      buyerOrderId: buyOrder.id,
      sellerOrderId: sellOrder.id,
      buyerAccountId: buyOrder.accountId,
      sellerAccountId: sellOrder.accountId,
      makerOrderId,
      timestamp,
    };

    this.trades.push(trade);
    if (this.trades.length > 200) {
      this.trades.shift();
    }

    for (const listener of this.listeners) {
      listener(trade, buyOrder, sellOrder);
    }
    return trade;
  }

  private aggregateLevels(orders: Order[], depth: number): OrderBookLevel[] {
    const map = new Map<string, OrderBookLevel>();

    for (const o of orders) {
      const rem = o.quantity - o.filledQuantity;
      if (rem <= 0 || o.price === undefined) continue;

      const visible =
        o.type === 'ICEBERG' && o.peakRemaining !== undefined
          ? Math.min(rem, o.peakRemaining)
          : rem;

      const isMarketTier = o.type === 'MARKET';
      const key = `${o.price}_${isMarketTier ? 'MKT' : 'LMT'}`;

      const existing = map.get(key);
      if (existing) {
        existing.quantity += rem;
        existing.visibleQuantity += visible;
        existing.orderCount += 1;
      } else if (map.size < depth) {
        map.set(key, {
          price: o.price,
          quantity: rem,
          visibleQuantity: visible,
          orderCount: 1,
          isMarket: isMarketTier,
        });
      }
    }

    return Array.from(map.values());
  }
}
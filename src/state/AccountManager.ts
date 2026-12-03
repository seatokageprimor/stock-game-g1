import type { AccountState, Order, Trade } from '../types/market';

export class AccountManager {
  private cash: number;
  private position = 0; // 正數＝多單張數，負數＝空單張數
  private avgCost = 0;  // 持倉平均成本（元/股）
  private realizedPnL = 0;
  private lastPrice: number;

  private readonly FEE_RATE = 0.001425; // 手續費 0.1425%
  private readonly TAX_RATE = 0.003;    // 證交稅 0.3%（賣出時課徵）
  private readonly SHARES_PER_LOT = 1000;

  constructor(initialCash: number, initialPrice: number) {
    this.cash = initialCash;
    this.lastPrice = initialPrice;
  }

  /**
   * 綁定撮合引擎的成交事件，自動結算玩家帳務
   */
  onTrade(trade: Trade, buyOrder: Order, sellOrder: Order): void {
    this.lastPrice = trade.price;

    if (!buyOrder.isBot) {
      this.settleBuy(trade.price, trade.quantity);
    }
    if (!sellOrder.isBot) {
      this.settleSell(trade.price, trade.quantity);
    }
  }

  updateMarketPrice(price: number): void {
    this.lastPrice = price;
  }

  getState(): AccountState {
    let unrealizedPnL = 0;
    if (this.position > 0) {
      unrealizedPnL = (this.lastPrice - this.avgCost) * this.position * this.SHARES_PER_LOT;
    } else if (this.position < 0) {
      unrealizedPnL = (this.avgCost - this.lastPrice) * Math.abs(this.position) * this.SHARES_PER_LOT;
    }

    return {
      cash: Math.round(this.cash),
      position: this.position,
      avgCost: Math.round(this.avgCost * 100) / 100,
      unrealizedPnL: Math.round(unrealizedPnL),
      realizedPnL: Math.round(this.realizedPnL),
    };
  }

  private settleBuy(price: number, qty: number): void {
    const grossAmount = price * qty * this.SHARES_PER_LOT;
    const fee = Math.max(20, Math.floor(grossAmount * this.FEE_RATE));
    this.cash -= grossAmount + fee;
    this.realizedPnL -= fee;

    if (this.position >= 0) {
      // 加碼多單或空手買進：重新計算加權平均成本
      const totalCost = this.avgCost * this.position + price * qty;
      this.position += qty;
      this.avgCost = totalCost / this.position;
    } else {
      // 回補空單
      const shortQty = Math.abs(this.position);
      if (qty <= shortQty) {
        this.realizedPnL += (this.avgCost - price) * qty * this.SHARES_PER_LOT;
        this.position += qty;
        if (this.position === 0) this.avgCost = 0;
      } else {
        // 空單全數回補後反手轉多單
        this.realizedPnL += (this.avgCost - price) * shortQty * this.SHARES_PER_LOT;
        this.position = qty - shortQty;
        this.avgCost = price;
      }
    }
  }

  private settleSell(price: number, qty: number): void {
    const grossAmount = price * qty * this.SHARES_PER_LOT;
    const fee = Math.max(20, Math.floor(grossAmount * this.FEE_RATE));
    const tax = Math.floor(grossAmount * this.TAX_RATE);
    this.cash += grossAmount - fee - tax;
    this.realizedPnL -= fee + tax;

    if (this.position <= 0) {
      // 加空或空手無券放空：計算空單均價
      const shortQty = Math.abs(this.position);
      const totalProceeds = this.avgCost * shortQty + price * qty;
      this.position -= qty;
      this.avgCost = totalProceeds / Math.abs(this.position);
    } else {
      // 賣出平倉多單
      if (qty <= this.position) {
        this.realizedPnL += (price - this.avgCost) * qty * this.SHARES_PER_LOT;
        this.position -= qty;
        if (this.position === 0) this.avgCost = 0;
      } else {
        // 多單全數賣光後反手轉空單
        this.realizedPnL += (price - this.avgCost) * this.position * this.SHARES_PER_LOT;
        this.position = -(qty - this.position);
        this.avgCost = price;
      }
    }
  }
}
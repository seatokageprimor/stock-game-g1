import type { Candle, Trade } from '../types/market';

export class CandleAggregator {
  private candles: Candle[] = [];
  private readonly intervalMs: number;

  /**
   * @param intervalMs 單根 K 線的時間長度（毫秒），30 倍時間下 1 分 K 為 2000ms
   */
  constructor(intervalMs = 2000) {
    this.intervalMs = intervalMs;
  }

  onTrade(trade: Trade): void {
    const bucketTime = Math.floor(trade.timestamp / this.intervalMs) * this.intervalMs;
    const current = this.candles[this.candles.length - 1];

    if (!current || current.timestamp !== bucketTime) {
      this.candles.push({
        timestamp: bucketTime,
        open: trade.price,
        high: trade.price,
        low: trade.price,
        close: trade.price,
        volume: trade.quantity,
      });
    } else {
      current.high = Math.max(current.high, trade.price);
      current.low = Math.min(current.low, trade.price);
      current.close = trade.price;
      current.volume += trade.quantity;
    }
  }

  getCandles(): Candle[] {
    return this.candles;
  }

  loadCandles(saved: Candle[]): void {
    this.candles = [...saved];
  }
}
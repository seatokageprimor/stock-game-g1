import type { Candle, CandleTimeframe, IntradayPoint, Trade } from '../types/market';

export class CandleAggregator {
  private series: Record<CandleTimeframe, Candle[]> = {
    '1m': [],
    '5m': [],
    '1D': [],
    '1W': [],
    '1M': [],
  };

  // 當日分時走勢明細（09:00 ~ 13:00 共 240 分鐘，隨交易日重置）
  private intradayPoints: IntradayPoint[] = [];
  private dayTotalTurnover = 0;
  private dayTotalVolume = 0;

  static readonly TRADING_MINUTES_PER_DAY = 240; // 09:00 ~ 13:00
  static readonly DAYS_PER_WEEK = 5;
  static readonly DAYS_PER_MONTH = 20;

  /**
   * 依據交易日編號與當日盤中進度（0 ~ 240 分鐘）寫入分時走勢與多週期 K 線
   */
  onTradeWithMarketClock(
    trade: Trade,
    dayIndex: number,
    intradayMinute: number
  ): void {
    const safeDay = Math.max(0, dayIndex);
    const clampedMin = Math.max(0, Math.min(CandleAggregator.TRADING_MINUTES_PER_DAY, Math.floor(intradayMinute)));
    const totalMarketMin = safeDay * CandleAggregator.TRADING_MINUTES_PER_DAY + clampedMin;

    const buckets: Record<CandleTimeframe, number> = {
      '1m': totalMarketMin,
      '5m': Math.floor(totalMarketMin / 5),
      '1D': safeDay,
      '1W': Math.floor(safeDay / CandleAggregator.DAYS_PER_WEEK),
      '1M': Math.floor(safeDay / CandleAggregator.DAYS_PER_MONTH),
    };

    (Object.keys(buckets) as CandleTimeframe[]).forEach((tf) => {
      this.pushToSeries(tf, buckets[tf], trade.price, trade.quantity);
    });

    // 更新當日分時走勢與累計成交均價（VWAP）
    this.dayTotalTurnover += trade.price * trade.quantity;
    this.dayTotalVolume += trade.quantity;
    const vwap = this.dayTotalVolume > 0 ? this.dayTotalTurnover / this.dayTotalVolume : trade.price;

    const lastPt = this.intradayPoints[this.intradayPoints.length - 1];
    if (!lastPt || lastPt.minuteIndex !== clampedMin) {
      this.intradayPoints.push({
        minuteIndex: clampedMin,
        price: trade.price,
        vwap,
        volume: trade.quantity,
      });
    } else {
      lastPt.price = trade.price;
      lastPt.vwap = vwap;
      lastPt.volume += trade.quantity;
    }
  }

  resetIntraday(): void {
    this.intradayPoints = [];
    this.dayTotalTurnover = 0;
    this.dayTotalVolume = 0;
  }

  getIntradayPoints(): IntradayPoint[] {
    return this.intradayPoints;
  }

  getCandles(tf: CandleTimeframe = '1m'): Candle[] {
    return this.series[tf] ?? [];
  }

  exportAll(): {
    candles: Record<CandleTimeframe, Candle[]>;
    intraday: IntradayPoint[];
    dayTotalTurnover: number;
    dayTotalVolume: number;
  } {
    return {
      candles: structuredClone(this.series),
      intraday: structuredClone(this.intradayPoints),
      dayTotalTurnover: this.dayTotalTurnover,
      dayTotalVolume: this.dayTotalVolume,
    };
  }

  loadAll(saved?: {
    candles?: Partial<Record<CandleTimeframe, Candle[]>>;
    intraday?: IntradayPoint[];
    dayTotalTurnover?: number;
    dayTotalVolume?: number;
  }): void {
    if (!saved) return;
    if (saved.candles) {
      (['1m', '5m', '1D', '1W', '1M'] as CandleTimeframe[]).forEach((tf) => {
        if (Array.isArray(saved.candles![tf])) {
          this.series[tf] = [...saved.candles![tf]!];
        }
      });
      if (!Array.isArray(saved.candles['1W']) && this.series['1D'].length > 0) {
        this.series['1W'] = [];
        for (const d of this.series['1D']) {
          const wk = Math.floor(d.timestamp / CandleAggregator.DAYS_PER_WEEK);
          const last = this.series['1W'][this.series['1W'].length - 1];
          if (!last || last.timestamp !== wk) {
            this.series['1W'].push({
              timestamp: wk,
              open: d.open,
              high: d.high,
              low: d.low,
              close: d.close,
              volume: d.volume,
            });
          } else {
            last.high = Math.max(last.high, d.high);
            last.low = Math.min(last.low, d.low);
            last.close = d.close;
            last.volume += d.volume;
          }
        }
      }
    }
    if (Array.isArray(saved.intraday)) {
      this.intradayPoints = [...saved.intraday];
    }
    this.dayTotalTurnover = Number.isFinite(saved.dayTotalTurnover) ? saved.dayTotalTurnover! : 0;
    this.dayTotalVolume = Number.isFinite(saved.dayTotalVolume) ? saved.dayTotalVolume! : 0;
  }

  private pushToSeries(tf: CandleTimeframe, bucketKey: number, price: number, volume: number): void {
    const list = this.series[tf];
    const current = list[list.length - 1];

    if (!current || current.timestamp !== bucketKey) {
      list.push({
        timestamp: bucketKey,
        open: price,
        high: price,
        low: price,
        close: price,
        volume,
      });

      if (list.length > 300) {
        list.shift();
      }
    } else {
      current.high = Math.max(current.high, price);
      current.low = Math.min(current.low, price);
      current.close = price;
      current.volume += volume;
    }
  }
}
export class TickSystem {
  /**
   * 單一級距的跳動單位。
   * `tickSize` 有值時直接覆寫台股級距表（ETF 固定 0.1，不看價格區間）；期貨固定 1 點。
   */
  static getTickSize(price: number, isFutures = false, tickSize?: number): number {
    if (isFutures) return 1;
    if (tickSize && tickSize > 0) return tickSize;
    if (price < 10) return 0.01;
    if (price < 50) return 0.05;
    if (price < 100) return 0.1;
    if (price < 500) return 0.5;
    if (price < 1000) return 1;
    return 5;
  }

  static roundPrice(price: number): number {
    return Math.round(price * 100) / 100;
  }

  /**
   * 將任意價格對齊到所屬級距的合法跳動單位（期貨固定對齊整數 1 點；現貨依台股級距對齊，
   * 傳入 `tickSize` 時改用該固定跳動單位）
   */
  static snapPrice(price: number, isFutures = false, tickSize?: number): number {
    if (isFutures) {
      return Math.max(1, Math.round(price));
    }
    const safePrice = Math.max(0.01, this.roundPrice(price));
    const tickCents = Math.round(this.getTickSize(safePrice, false, tickSize) * 100);
    const priceCents = Math.round(safePrice * 100);
    return (Math.round(priceCents / tickCents) * tickCents) / 100;
  }

  /**
   * 往上跳一檔（自動處理跨級距）
   */
  static stepUp(price: number, isFutures = false, tickSize?: number): number {
    const snapped = this.snapPrice(price, isFutures, tickSize);
    if (isFutures) return snapped + 1;
    const upTick = this.getTickSize(snapped, false, tickSize);
    return this.snapPrice(snapped + upTick, false, tickSize);
  }

  /**
   * 往下退一檔（自動處理跨級距：如 50.0 -> 49.95、100.0 -> 99.9；期貨直接 -1 點）
   */
  static stepDown(price: number, isFutures = false, tickSize?: number): number {
    const snapped = this.snapPrice(price, isFutures, tickSize);
    if (isFutures) return Math.max(1, snapped - 1);
    const downTick =
      tickSize && tickSize > 0
        ? tickSize
        : snapped <= 10
          ? 0.01
          : snapped <= 50
            ? 0.05
            : snapped <= 100
              ? 0.1
              : snapped <= 500
                ? 0.5
                : snapped <= 1000
                  ? 1
                  : 5;
    return this.snapPrice(snapped - downTick, false, tickSize);
  }

  /**
   * 計算當日漲停價
   * `limitRatio` 為單日漲跌幅上限（0.1＝±10%）；槓桿 ETF 依槓桿倍數放大，
   * 例如正三倍 ETF 為 ±30%。期貨固定 10%，不受此參數影響。
   */
  static calcLimitUp(refPrice: number, isFutures = false, limitRatio = 0.1, tickSize?: number): number {
    if (isFutures) {
      return Math.floor(refPrice * 1.1);
    }
    const factorCents = Math.round((1 + limitRatio) * 100);
    const rawMaxCents = Math.floor(Math.round(refPrice * factorCents));
    const rawMax = rawMaxCents / 100;
    const tickCents = Math.round(this.getTickSize(rawMax, false, tickSize) * 100);
    return (Math.floor(rawMaxCents / tickCents) * tickCents) / 100;
  }

  /**
   * 計算當日跌停價（`limitRatio` 同上，正三倍 ETF 為 ±30%）
   */
  static calcLimitDown(refPrice: number, isFutures = false, limitRatio = 0.1, tickSize?: number): number {
    if (isFutures) {
      return Math.ceil(refPrice * 0.9);
    }
    const factorCents = Math.round((1 - limitRatio) * 100);
    const rawMinCents = Math.ceil(Math.round(refPrice * factorCents));
    const rawMin = rawMinCents / 100;
    const tickCents = Math.round(this.getTickSize(rawMin, false, tickSize) * 100);
    return (Math.ceil(rawMinCents / tickCents) * tickCents) / 100;
  }

  static isValidPrice(
    price: number,
    limitUp: number,
    limitDown: number,
    isFutures = false,
    tickSize?: number
  ): boolean {
    if (price < limitDown || price > limitUp) return false;
    if (isFutures) {
      return Number.isInteger(Math.round(price * 100) / 100);
    }
    const tick = this.getTickSize(price, false, tickSize);
    const priceInCents = Math.round(price * 100);
    const tickInCents = Math.round(tick * 100);
    return priceInCents % tickInCents === 0;
  }
}

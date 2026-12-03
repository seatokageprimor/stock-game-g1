export class TickSystem {
  static getTickSize(price: number): number {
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
   * 計算當日漲停價（無迴圈：直接依目標價級距無條件捨去）
   */
  static calcLimitUp(refPrice: number): number {
    const rawMaxCents = Math.floor(Math.round(refPrice * 110));
    const rawMax = rawMaxCents / 100;
    const tickCents = Math.round(this.getTickSize(rawMax) * 100);
    return Math.floor(rawMaxCents / tickCents) * tickCents / 100;
  }

  /**
   * 計算當日跌停價（無迴圈：直接依目標價級距無條件進位）
   */
  static calcLimitDown(refPrice: number): number {
    const rawMinCents = Math.ceil(Math.round(refPrice * 90));
    const rawMin = rawMinCents / 100;
    const tickCents = Math.round(this.getTickSize(rawMin) * 100);
    return Math.ceil(rawMinCents / tickCents) * tickCents / 100;
  }

  static isValidPrice(price: number, limitUp: number, limitDown: number): boolean {
    if (price < limitDown || price > limitUp) return false;
    const tick = this.getTickSize(price);
    const priceInCents = Math.round(price * 100);
    const tickInCents = Math.round(tick * 100);
    return priceInCents % tickInCents === 0;
  }
}
export class TickSystem {
  /**
   * 依據台股現股跳動單位規則取得該價位的最小跳動檔位
   */
  static getTickSize(price: number): number {
    if (price < 10) return 0.01;
    if (price < 50) return 0.05;
    if (price < 100) return 0.1;
    if (price < 500) return 0.5;
    if (price < 1000) return 1;
    return 5;
  }

  /**
   * 修正浮點數精度問題（避免 10.05 + 0.05 變成 10.100000000000001）
   */
  static roundPrice(price: number): number {
    return Math.round(price * 100) / 100;
  }

  /**
   * 計算當日漲停價（平盤價 + 10%，無條件捨去至合法跳動檔位）
   */
  static calcLimitUp(refPrice: number): number {
    const rawMax = this.roundPrice(refPrice * 1.1);
    let current = refPrice;
    while (true) {
      const tick = this.getTickSize(current);
      const next = this.roundPrice(current + tick);
      if (next > rawMax) break;
      current = next;
    }
    return current;
  }

  /**
   * 計算當日跌停價（平盤價 - 10%，無條件進位至合法跳動檔位）
   */
  static calcLimitDown(refPrice: number): number {
    const rawMin = this.roundPrice(refPrice * 0.9);
    let current = refPrice;
    while (true) {
      // 往下跳一檔時，需注意剛好踩在級距邊界（如 50 元往下跳是 0.05 而非 0.1）
      const probe = this.roundPrice(current - 0.01);
      const tick = this.getTickSize(probe);
      const next = this.roundPrice(current - tick);
      if (next < rawMin || next <= 0) break;
      current = next;
    }
    return current;
  }

  /**
   * 檢查委託價格是否符合台股跳動檔位且未超出漲跌停範圍
   */
  static isValidPrice(price: number, limitUp: number, limitDown: number): boolean {
    if (price < limitDown || price > limitUp) return false;
    const tick = this.getTickSize(price);
    // 乘以 100 轉為整數（分）再取餘數，避免小數點誤差
    const priceInCents = Math.round(price * 100);
    const tickInCents = Math.round(tick * 100);
    return priceInCents % tickInCents === 0;
  }
}
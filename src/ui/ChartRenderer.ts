import type { Candle } from '../types/market';

export class ChartRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('無法初始化 Canvas 2D 環境');
    this.ctx = context;
  }

  render(candles: Candle[], lastPrice: number): void {
    const { width, height } = this.canvas;
    const ctx = this.ctx;

    // 清空背景
    ctx.fillStyle = '#121417';
    ctx.fillRect(0, 0, width, height);

    const visible = candles.slice(-100);
    if (visible.length === 0) {
      ctx.fillStyle = '#888';
      ctx.font = '14px monospace';
      ctx.fillText('等待第一筆成交以產生 K 線...', 20, height / 2);
      return;
    }

    const chartHeight = height * 0.72;
    const volHeight = height * 0.22;
    const padRight = 60;
    const plotWidth = width - padRight;

    // 計算可視區間最高與最低價
    let maxPrice = Math.max(...visible.map((c) => c.high));
    let minPrice = Math.min(...visible.map((c) => c.low));
    if (maxPrice === minPrice) {
      maxPrice += 1;
      minPrice -= 1;
    }
    const priceSpan = maxPrice - minPrice;
    const maxVol = Math.max(...visible.map((c) => c.volume), 1);

    const priceToY = (p: number) => 16 + ((maxPrice - p) / priceSpan) * (chartHeight - 24);
    const barSlot = plotWidth / Math.max(visible.length, 30);
    const barWidth = Math.max(3, barSlot * 0.65);

    // 繪製參考格線與右側價格標籤
    ctx.strokeStyle = '#22262c';
    ctx.fillStyle = '#8a939e';
    ctx.font = '11px monospace';
    for (let i = 0; i <= 4; i++) {
      const p = minPrice + (priceSpan * i) / 4;
      const y = priceToY(p);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotWidth, y);
      ctx.stroke();
      ctx.fillText(p.toFixed(2), plotWidth + 6, y + 4);
    }

    // 繪製每根 K 棒與成交量柱
    visible.forEach((c, idx) => {
      const xCenter = idx * barSlot + barSlot / 2;
      const isUp = c.close >= c.open;
      const color = isUp ? '#ef5350' : '#26a69a'; // 台股紅漲綠跌

      ctx.strokeStyle = color;
      ctx.fillStyle = color;

      // 上下影線
      ctx.beginPath();
      ctx.moveTo(xCenter, priceToY(c.high));
      ctx.lineTo(xCenter, priceToY(c.low));
      ctx.stroke();

      // 實體柱
      const yOpen = priceToY(c.open);
      const yClose = priceToY(c.close);
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(2, Math.abs(yClose - yOpen));
      ctx.fillRect(xCenter - barWidth / 2, bodyTop, barWidth, bodyH);

      // 下方成交量柱
      const vH = (c.volume / maxVol) * volHeight;
      ctx.fillRect(xCenter - barWidth / 2, height - vH - 4, barWidth, vH);
    });

    // 最新成交價虛線
    const lastY = priceToY(lastPrice);
    ctx.strokeStyle = '#ffd54f';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, lastY);
    ctx.lineTo(plotWidth, lastY);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}
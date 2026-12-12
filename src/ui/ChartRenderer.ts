import type { Candle, CandleTimeframe, IntradayPoint } from '../types/market';

export interface CandleRenderOptions {
  timeframe?: CandleTimeframe;
  showMa5?: boolean;
  showMa20?: boolean;
  showMa60?: boolean;
  showMa120?: boolean;
  showTradeMarks?: boolean;
  tradeMarks?: Record<number, 'B' | 'S' | 'T'>;
}

export class ChartRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cachedMaKey = '';
  private cachedMa5: (number | null)[] = [];
  private cachedMa20: (number | null)[] = [];
  private cachedMa60: (number | null)[] = [];
  private cachedMa120: (number | null)[] = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('無法初始化 Canvas 2D 環境');
    this.ctx = context;
  }

  private formatVolLabel(vol: number, unit: string): string {
    return unit === '億' ? `${vol.toFixed(2)}億` : `${Math.round(vol)}${unit}`;
  }

  private calcSMA(candles: Candle[], period: number): (number | null)[] {
    const result: (number | null)[] = new Array(candles.length).fill(null);
    let sum = 0;
    for (let i = 0; i < candles.length; i++) {
      sum += candles[i].close;
      if (i >= period) {
        sum -= candles[i - period].close;
      }
      if (i >= period - 1) {
        result[i] = sum / period;
      }
    }
    return result;
  }

  /**
   * 繪製台股經典即時分時走勢圖（09:00 ~ 13:30 含收盤集合競價，支援十字準星查價）
   */
  renderIntraday(
    points: IntradayPoint[],
    refPrice: number,
    limitUp: number,
    limitDown: number,
    lastPrice: number,
    hoverX: number | null = null,
    volUnit = '張'
  ): void {
    const { width, height } = this.canvas;
    const ctx = this.ctx;

    ctx.fillStyle = '#07080a';
    ctx.fillRect(0, 0, width, height);

    const padLeft = 74;
    const padRight = 16;
    const padTop = 14;
    const padBottom = 26;
    const plotLeft = padLeft;
    const plotRight = width - padRight;
    const plotWidth = plotRight - plotLeft;
    const plotTop = padTop;
    const plotBottom = height - padBottom;
    const plotHeight = plotBottom - plotTop;

    const span = Math.max(0.01, limitUp - limitDown);
    const priceToY = (p: number) => {
      const clamped = Math.max(limitDown, Math.min(limitUp, p));
      return plotTop + ((limitUp - clamped) / span) * plotHeight;
    };

    const steps = 8;
    ctx.font = 'bold 12px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (let i = 0; i <= steps; i++) {
      const p = limitDown + (span * i) / steps;
      const y = priceToY(p);

      ctx.strokeStyle = '#1f2329';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();

      if (i > 0 && i < steps && Math.abs(p - refPrice) > span * 0.045) {
        ctx.fillStyle = p > refPrice ? '#ef5350' : '#26a69a';
        ctx.fillText(p.toFixed(2), plotLeft - 6, y);
      }
    }

    const refY = priceToY(refPrice);
    ctx.strokeStyle = '#3a414d';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plotLeft, refY);
    ctx.lineTo(plotRight, refY);
    ctx.stroke();

    ctx.strokeStyle = '#3a414d';
    ctx.beginPath();
    ctx.moveTo(plotLeft, plotTop);
    ctx.lineTo(plotLeft, plotBottom);
    ctx.stroke();

    const drawBadge = (y: number, text: string, bg: string) => {
      const boxW = padLeft - 4;
      const boxH = 18;
      const boxY = Math.max(0, Math.min(height - boxH, y - boxH / 2));
      ctx.fillStyle = bg;
      ctx.fillRect(2, boxY, boxW, boxH);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 12px monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, plotLeft - 6, boxY + boxH / 2);
    };

    drawBadge(plotTop, limitUp.toFixed(2), '#d32f2f');
    drawBadge(refY, refPrice.toFixed(2), '#1565c0');
    drawBadge(plotBottom, limitDown.toFixed(2), '#2e7d32');

    const totalMinutes = 270;
    const resolveMinute = (m: number) => (m >= 240 ? 270 : m);
    const minToX = (m: number) =>
      plotLeft + (Math.max(0, Math.min(totalMinutes, resolveMinute(m))) / totalMinutes) * plotWidth;

    const hourMarks = [
      { min: 0, label: '09:00', dashed: false },
      { min: 60, label: '10:00', dashed: false },
      { min: 120, label: '11:00', dashed: false },
      { min: 180, label: '12:00', dashed: false },
      { min: 240, label: '13:00', dashed: true },
    ];

    ctx.font = 'bold 12px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    hourMarks.forEach((hm) => {
      const x = plotLeft + (hm.min / totalMinutes) * plotWidth;
      ctx.strokeStyle = hm.dashed ? '#343b48' : '#1f2329';
      if (hm.dashed) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, plotTop);
      ctx.lineTo(x, plotBottom);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = hm.dashed ? '#9aa5be' : '#ffd54f';
      ctx.fillText(hm.label, x, plotBottom + 6);
    });

    if (points.length === 0) {
      ctx.fillStyle = '#888';
      ctx.font = '13px monospace';
      ctx.textAlign = 'left';
      ctx.fillText('試撮中（09:00 開盤後繪製即時走勢）...', plotLeft + 16, refY - 14);
      return;
    }

    const maxVol = Math.max(...points.map((pt) => pt.volume), 0.01);
    const volMaxHeight = Math.max(12, plotBottom - refY);
    ctx.strokeStyle = '#3b5bdb';
    ctx.lineWidth = 1.5;

    for (const pt of points) {
      const x = minToX(pt.minuteIndex);
      const vH = pt.volume > 0 ? Math.max(2, (pt.volume / maxVol) * volMaxHeight) : 0;
      if (vH > 0) {
        ctx.beginPath();
        ctx.moveTo(x, plotBottom);
        ctx.lineTo(x, plotBottom - vH);
        ctx.stroke();
      }
    }

    for (let i = 1; i < points.length; i++) {
      const p0 = points[i - 1];
      const p1 = points[i];
      const x0 = minToX(p0.minuteIndex);
      const y0 = priceToY(p0.price);
      const x1 = minToX(p1.minuteIndex);
      const y1 = priceToY(p1.price);

      const drawSegment = (
        sx0: number,
        sy0: number,
        sx1: number,
        sy1: number,
        isAbove: boolean
      ) => {
        const lineColor = isAbove ? '#ef5350' : '#26a69a';
        const fillGrad = ctx.createLinearGradient(0, Math.min(sy0, sy1, refY), 0, Math.max(sy0, sy1, refY));
        if (isAbove) {
          fillGrad.addColorStop(0, 'rgba(239, 83, 80, 0.32)');
          fillGrad.addColorStop(1, 'rgba(239, 83, 80, 0.04)');
        } else {
          fillGrad.addColorStop(0, 'rgba(38, 166, 154, 0.04)');
          fillGrad.addColorStop(1, 'rgba(38, 166, 154, 0.32)');
        }

        ctx.fillStyle = fillGrad;
        ctx.beginPath();
        ctx.moveTo(sx0, refY);
        ctx.lineTo(sx0, sy0);
        ctx.lineTo(sx1, sy1);
        ctx.lineTo(sx1, refY);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(sx0, sy0);
        ctx.lineTo(sx1, sy1);
        ctx.stroke();
      };

      const above0 = p0.price >= refPrice;
      const above1 = p1.price >= refPrice;

      if (above0 === above1) {
        drawSegment(x0, y0, x1, y1, above1);
      } else {
        const t = (refPrice - p0.price) / (p1.price - p0.price);
        const xm = x0 + (x1 - x0) * t;
        drawSegment(x0, y0, xm, refY, above0);
        drawSegment(xm, refY, x1, y1, above1);
      }
    }

    if (points.length >= 2) {
      ctx.strokeStyle = 'rgba(229, 231, 235, 0.85)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      points.forEach((pt, idx) => {
        const x = minToX(pt.minuteIndex);
        const y = priceToY(pt.vwap);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    const firstPt = points[0];
    ctx.fillStyle = firstPt.price >= refPrice ? '#ef5350' : '#26a69a';
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(firstPt.price.toFixed(2), minToX(firstPt.minuteIndex) + 3, priceToY(firstPt.price) - 4);

    const lastPt = points[points.length - 1];
    const lastX = minToX(lastPt.minuteIndex);
    const lastY = priceToY(lastPrice);
    const isUp = lastPrice >= refPrice;

    ctx.fillStyle = isUp ? '#ef5350' : '#26a69a';
    ctx.beginPath();
    ctx.arc(lastX, lastY, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = 'bold 12px monospace';
    ctx.textAlign = lastX > plotRight - 65 ? 'right' : 'left';
    ctx.textBaseline = 'top';
    const labelX = lastX > plotRight - 65 ? lastX - 6 : lastX + 6;
    ctx.fillText(lastPrice.toFixed(2), labelX, Math.min(plotBottom - 16, lastY + 4));

    if (hoverX !== null && hoverX >= plotLeft && hoverX <= plotRight) {
      const targetMin = ((hoverX - plotLeft) / plotWidth) * totalMinutes;
      let nearest = points[0];
      let minDiff = Math.abs(resolveMinute(nearest.minuteIndex) - targetMin);
      for (const pt of points) {
        const diff = Math.abs(resolveMinute(pt.minuteIndex) - targetMin);
        if (diff < minDiff) {
          minDiff = diff;
          nearest = pt;
        }
      }

      const cx = minToX(nearest.minuteIndex);
      const cy = priceToY(nearest.price);
      const ptUp = nearest.price >= refPrice;
      const ptColor = ptUp ? '#ef5350' : '#26a69a';

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, plotTop);
      ctx.lineTo(cx, plotBottom);
      ctx.moveTo(plotLeft, cy);
      ctx.lineTo(plotRight, cy);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = ptColor;
      ctx.beginPath();
      ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      const totalMinFrom9 = resolveMinute(nearest.minuteIndex);
      const hh = String(9 + Math.floor(totalMinFrom9 / 60)).padStart(2, '0');
      const mm = String(totalMinFrom9 % 60).padStart(2, '0');
      const diffVal = nearest.price - refPrice;
      const diffPct = refPrice > 0 ? (diffVal / refPrice) * 100 : 0;
      const sign = diffVal > 0 ? '+' : '';
      const volText = this.formatVolLabel(nearest.volume, volUnit);

      const hudText = `${hh}:${mm}  價:${nearest.price.toFixed(2)} (${sign}${diffVal.toFixed(2)} / ${sign}${diffPct.toFixed(2)}%)  均:${nearest.vwap.toFixed(2)}  量:${volText}`;
      ctx.font = 'bold 12px monospace';
      const textW = ctx.measureText(hudText).width;
      const boxW = textW + 16;
      const boxH = 22;
      const boxX = Math.min(plotRight - boxW - 4, Math.max(plotLeft + 6, cx - boxW / 2));
      const boxY = plotTop + 4;

      ctx.fillStyle = 'rgba(18, 22, 29, 0.92)';
      ctx.fillRect(boxX, boxY, boxW, boxH);
      ctx.strokeStyle = ptColor;
      ctx.lineWidth = 1;
      ctx.strokeRect(boxX, boxY, boxW, boxH);

      ctx.fillStyle = '#f3f4f6';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(hudText, boxX + 8, boxY + boxH / 2);
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  private getCachedMAs(candles: Candle[]): {
    ma5: (number | null)[];
    ma20: (number | null)[];
    ma60: (number | null)[];
    ma120: (number | null)[];
  } {
    const first = candles[0];
    const last = candles[candles.length - 1];
    const key = `${candles.length}_${first?.timestamp ?? 0}_${last?.timestamp ?? 0}_${last?.close ?? 0}`;
    if (key !== this.cachedMaKey) {
      this.cachedMaKey = key;
      this.cachedMa5 = this.calcSMA(candles, 5);
      this.cachedMa20 = this.calcSMA(candles, 20);
      this.cachedMa60 = this.calcSMA(candles, 60);
      this.cachedMa120 = this.calcSMA(candles, 120);
    }
    return {
      ma5: this.cachedMa5,
      ma20: this.cachedMa20,
      ma60: this.cachedMa60,
      ma120: this.cachedMa120,
    };
  }

  private formatCandleTimeLabels(
    ts: number,
    timeframe: CandleTimeframe
  ): { axis: string; hud: string } {
    if (timeframe === '1m') {
      const day = Math.floor(ts / 240) + 1;
      const minInDay = Math.max(0, ts % 240);
      const hh = String(9 + Math.floor(minInDay / 60)).padStart(2, '0');
      const mm = String(minInDay % 60).padStart(2, '0');
      return { axis: `D${day}`, hud: `Day ${day} ${hh}:${mm}` };
    }
    if (timeframe === '5m') {
      const day = Math.floor(ts / 48) + 1;
      const minInDay = Math.max(0, (ts % 48) * 5);
      const hh = String(9 + Math.floor(minInDay / 60)).padStart(2, '0');
      const mm = String(minInDay % 60).padStart(2, '0');
      return { axis: `D${day}`, hud: `Day ${day} ${hh}:${mm}` };
    }
    if (timeframe === '1W') {
      const startDay = ts * 5 + 1;
      return { axis: `W${ts + 1}`, hud: `W${ts + 1} (D${startDay}~${startDay + 4})` };
    }
    if (timeframe === '1M') {
      const startDay = ts * 20 + 1;
      return { axis: `M${ts + 1}`, hud: `M${ts + 1} (D${startDay}~${startDay + 19})` };
    }
    const day = ts + 1;
    return { axis: `D${day}`, hud: `Day ${day}` };
  }

  /**
   * 繪製多週期 K 線圖（支援 MA5 / MA20 / MA60 / MA120 均線與開關、Day X 標記、滾輪縮放與拖曳平移、十字準星查價）
   */
  renderCandles(
    candles: Candle[],
    lastPrice: number,
    hoverX: number | null = null,
    volUnit = '張',
    visibleCount = 100,
    panOffset = 0,
    opts: CandleRenderOptions = {}
  ): void {
    const { width, height } = this.canvas;
    const ctx = this.ctx;
    const timeframe = opts.timeframe ?? '1D';
    const showMa5 = opts.showMa5 ?? true;
    const showMa20 = opts.showMa20 ?? true;
    const showMa60 = opts.showMa60 ?? true;
    const showMa120 = opts.showMa120 ?? true;
    const showTradeMarks = opts.showTradeMarks ?? true;
    const tradeMarks = opts.tradeMarks;

    ctx.fillStyle = '#121417';
    ctx.fillRect(0, 0, width, height);

    if (candles.length === 0) {
      ctx.fillStyle = '#888';
      ctx.font = '14px monospace';
      ctx.fillText('等待第一筆成交以產生 K 線...', 20, height / 2);
      return;
    }

    const { ma5: fullMa5, ma20: fullMa20, ma60: fullMa60, ma120: fullMa120 } = this.getCachedMAs(candles);

    const clampedVisible = Math.max(10, Math.min(240, Math.round(visibleCount)));
    const maxPan = Math.max(0, candles.length - clampedVisible);
    const clampedPan = Math.max(0, Math.min(maxPan, Math.round(panOffset)));
    const endIdx = candles.length - clampedPan;
    const startIdx = Math.max(0, endIdx - clampedVisible);
    const visible = candles.slice(startIdx, endIdx);
    const ma5 = fullMa5.slice(startIdx, endIdx);
    const ma20 = fullMa20.slice(startIdx, endIdx);
    const ma60 = fullMa60.slice(startIdx, endIdx);
    const ma120 = fullMa120.slice(startIdx, endIdx);

    const chartHeight = height * 0.67;
    const axisY = height * 0.71;
    const volTop = height * 0.74;
    const volHeight = height * 0.22;
    const padRight = 68;
    const plotWidth = width - padRight;

    const allPrices: number[] = [];
    for (let i = 0; i < visible.length; i++) {
      allPrices.push(visible[i].high, visible[i].low);
      if (showMa5 && ma5[i] !== null) allPrices.push(ma5[i]!);
      if (showMa20 && ma20[i] !== null) allPrices.push(ma20[i]!);
      if (showMa60 && ma60[i] !== null) allPrices.push(ma60[i]!);
      if (showMa120 && ma120[i] !== null) allPrices.push(ma120[i]!);
    }

    let maxPrice = Math.max(...allPrices);
    let minPrice = Math.min(...allPrices);
    if (maxPrice === minPrice) {
      maxPrice += 1;
      minPrice -= 1;
    }
    const priceSpan = maxPrice - minPrice;
    const maxVol = Math.max(...visible.map((c) => c.volume), 0.01);

    const priceToY = (p: number) => 28 + ((maxPrice - p) / priceSpan) * (chartHeight - 36);
    const barSlot = plotWidth / Math.max(visible.length, 10);
    const barWidth = Math.max(3, Math.min(36, barSlot * 0.65));

    ctx.strokeStyle = '#22262c';
    ctx.fillStyle = '#8a939e';
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const p = minPrice + (priceSpan * i) / 4;
      const y = priceToY(p);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotWidth, y);
      ctx.stroke();
      ctx.fillText(p.toFixed(2), plotWidth + 6, y + 4);
    }

    ctx.strokeStyle = '#2a2e35';
    ctx.beginPath();
    ctx.moveTo(0, volTop - 4);
    ctx.lineTo(width, volTop - 4);
    ctx.stroke();

    ctx.fillStyle = '#6e7681';
    ctx.fillText(this.formatVolLabel(maxVol, volUnit), plotWidth + 6, volTop + 8);
    ctx.fillText(this.formatVolLabel(maxVol / 2, volUnit), plotWidth + 6, volTop + volHeight / 2 + 4);
    ctx.fillText(`0${volUnit}`, plotWidth + 6, height - 4);

    let maxVolIdx = 0;
    let maxHighIdx = 0;
    let minLowIdx = 0;
    visible.forEach((c, idx) => {
      if (c.volume >= visible[maxVolIdx].volume) maxVolIdx = idx;
      if (c.high >= visible[maxHighIdx].high) maxHighIdx = idx;
      if (c.low <= visible[minLowIdx].low) minLowIdx = idx;
    });

    visible.forEach((c, idx) => {
      const xCenter = idx * barSlot + barSlot / 2;
      const isUp = c.close >= c.open;
      const color = isUp ? '#ef5350' : '#26a69a';

      ctx.strokeStyle = color;
      ctx.fillStyle = color;

      ctx.beginPath();
      ctx.moveTo(xCenter, priceToY(c.high));
      ctx.lineTo(xCenter, priceToY(c.low));
      ctx.stroke();

      const yOpen = priceToY(c.open);
      const yClose = priceToY(c.close);
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(2, Math.abs(yClose - yOpen));
      ctx.fillRect(xCenter - barWidth / 2, bodyTop, barWidth, bodyH);

      const vH = Math.max(2, (c.volume / maxVol) * (volHeight - 14));
      const volBarTop = height - vH - 4;
      ctx.fillRect(xCenter - barWidth / 2, volBarTop, barWidth, vH);

      const isLast = idx === visible.length - 1;
      const isPeak = idx === maxVolIdx;
      if (barSlot >= 16 || isLast || isPeak) {
        ctx.fillStyle = isLast || isPeak ? '#ffd54f' : '#9ca3af';
        ctx.font = '10px monospace';
        ctx.textAlign = 'center';
        const barNum = volUnit === '億' ? c.volume.toFixed(1) : String(Math.round(c.volume));
        ctx.fillText(barNum, xCenter, volBarTop - 2);
      }
    });

    const drawMaLine = (series: (number | null)[], color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < series.length; i++) {
        const val = series[i];
        if (val === null) {
          started = false;
          continue;
        }
        const x = i * barSlot + barSlot / 2;
        const y = priceToY(val);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    };

    if (showMa5) drawMaLine(ma5, '#ffd54f');
    if (showMa20) drawMaLine(ma20, '#e040fb');
    if (showMa60) drawMaLine(ma60, '#29b6f6');
    if (showMa120) drawMaLine(ma120, '#fb923c');

    // 玩家買賣點標記（B=買進、S=賣出、T=同根既有買又有賣）
    if (showTradeMarks && tradeMarks) {
      ctx.font = 'bold 10px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let idx = 0; idx < visible.length; idx++) {
        const mark = tradeMarks[visible[idx].timestamp];
        if (!mark) continue;
        const xCenter = idx * barSlot + barSlot / 2;
        const yMarker =
          mark === 'B'
            ? Math.min(axisY - 12, priceToY(visible[idx].low) + 12)
            : Math.max(30, priceToY(visible[idx].high) - 12);
        const bgColor = mark === 'B' ? '#d32f2f' : mark === 'S' ? '#15803d' : '#d97706';
        ctx.fillStyle = bgColor;
        ctx.beginPath();
        ctx.roundRect(xCenter - 7, yMarker - 7, 14, 14, 3);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(mark, xCenter, yMarker + 0.5);
      }
      ctx.textBaseline = 'alphabetic';
    }

    // 圖內可視區間最高價與最低價標記
    const drawExtremePriceTag = (idx: number, price: number, isHigh: boolean) => {
      const xCenter = idx * barSlot + barSlot / 2;
      const tipY = priceToY(price);
      const markOnBar = showTradeMarks && tradeMarks ? tradeMarks[visible[idx].timestamp] : undefined;
      const hasTopBadge = markOnBar === 'S' || markOnBar === 'T';
      const hasBottomBadge = markOnBar === 'B';

      let tagY: number;
      if (isHigh) {
        tagY = hasTopBadge
          ? tipY - 26 >= 22
            ? tipY - 26
            : tipY + 14
          : Math.max(22, tipY - 12);
      } else {
        tagY = hasBottomBadge
          ? tipY + 26 <= axisY - 12
            ? tipY + 26
            : tipY - 14
          : Math.min(axisY - 12, tipY + 12);
      }

      const text = isHigh ? `▼ ${price.toFixed(2)}` : `▲ ${price.toFixed(2)}`;
      ctx.font = 'bold 10.5px monospace';
      const textW = ctx.measureText(text).width;
      const boxW = textW + 8;
      const boxH = 15;
      const boxX = Math.max(2, Math.min(plotWidth - boxW - 2, xCenter - boxW / 2));
      const boxY = tagY - boxH / 2;

      ctx.fillStyle = 'rgba(11, 14, 20, 0.84)';
      ctx.strokeStyle = isHigh ? 'rgba(248, 113, 113, 0.6)' : 'rgba(74, 222, 128, 0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(boxX, boxY, boxW, boxH, 3);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isHigh ? '#fca5a5' : '#86efac';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, boxX + boxW / 2, tagY + 0.5);
    };

    if (visible.length > 0) {
      drawExtremePriceTag(maxHighIdx, visible[maxHighIdx].high, true);
      drawExtremePriceTag(minLowIdx, visible[minLowIdx].low, false);
      ctx.textBaseline = 'alphabetic';
    }

    // X 軸 Day X 刻度標記
    const labelCount = Math.min(visible.length, Math.max(2, Math.floor(plotWidth / 110)));
    ctx.fillStyle = '#6e7681';
    ctx.font = '10px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let lastAxisText = '';
    for (let s = 0; s < labelCount; s++) {
      const idx =
        labelCount === 1 ? 0 : Math.min(visible.length - 1, Math.round((s / (labelCount - 1)) * (visible.length - 1)));
      const axisText = this.formatCandleTimeLabels(visible[idx].timestamp, timeframe).axis;
      if (axisText === lastAxisText && s !== labelCount - 1) continue;
      lastAxisText = axisText;
      const x = idx * barSlot + barSlot / 2;
      ctx.fillText(axisText, Math.max(18, Math.min(plotWidth - 18, x)), axisY);
    }
    ctx.textBaseline = 'alphabetic';

    ctx.textAlign = 'left';

    const lastY = priceToY(lastPrice);
    ctx.strokeStyle = '#ffd54f';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, lastY);
    ctx.lineTo(plotWidth, lastY);
    ctx.stroke();
    ctx.setLineDash([]);

    const activeIdx =
      hoverX !== null && hoverX >= 0 && hoverX <= plotWidth
        ? Math.min(visible.length - 1, Math.max(0, Math.floor(hoverX / barSlot)))
        : visible.length - 1;

    const activeMa5 = ma5[activeIdx];
    const activeMa20 = ma20[activeIdx];
    const activeMa60 = ma60[activeIdx];
    const activeMa120 = ma120[activeIdx];
    const activeTimeLabel = this.formatCandleTimeLabels(visible[activeIdx].timestamp, timeframe).hud;

    if (hoverX !== null && hoverX >= 0 && hoverX <= plotWidth) {
      const candle = visible[activeIdx];
      const cx = activeIdx * barSlot + barSlot / 2;
      const cy = priceToY(candle.close);
      const isUp = candle.close >= candle.open;
      const cColor = isUp ? '#ef5350' : '#26a69a';

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, height);
      ctx.moveTo(0, cy);
      ctx.lineTo(plotWidth, cy);
      ctx.stroke();
      ctx.setLineDash([]);

      const volText = this.formatVolLabel(candle.volume, volUnit);
      const activeMark = showTradeMarks && tradeMarks ? tradeMarks[candle.timestamp] : undefined;
      const markSuffix =
        activeMark === 'B'
          ? '  [買:B]'
          : activeMark === 'S'
            ? '  [賣:S]'
            : activeMark === 'T'
              ? '  [雙向:T]'
              : '';
      const hudText = `${activeTimeLabel}  開:${candle.open.toFixed(2)}  高:${candle.high.toFixed(2)}  低:${candle.low.toFixed(2)}  收:${candle.close.toFixed(2)}  量:${volText}${markSuffix}`;
      ctx.font = 'bold 12px monospace';
      const boxW = ctx.measureText(hudText).width + 16;
      const boxH = 22;
      const boxX = 8;
      const boxY = 6;

      ctx.fillStyle = 'rgba(18, 22, 29, 0.92)';
      ctx.fillRect(boxX, boxY, boxW, boxH);
      ctx.strokeStyle = cColor;
      ctx.strokeRect(boxX, boxY, boxW, boxH);

      ctx.fillStyle = '#f3f4f6';
      ctx.textBaseline = 'middle';
      ctx.fillText(hudText, boxX + 8, boxY + boxH / 2);

      let legX = 10;
      const legY = 38;
      ctx.font = 'bold 11.5px monospace';
      const items = [
        { label: `MA5:${activeMa5 !== null ? activeMa5.toFixed(2) : '-'}`, color: '#ffd54f', on: showMa5 },
        { label: `MA20:${activeMa20 !== null ? activeMa20.toFixed(2) : '-'}`, color: '#e040fb', on: showMa20 },
        { label: `MA60:${activeMa60 !== null ? activeMa60.toFixed(2) : '-'}`, color: '#29b6f6', on: showMa60 },
        { label: `MA120:${activeMa120 !== null ? activeMa120.toFixed(2) : '-'}`, color: '#fb923c', on: showMa120 },
      ];
      for (const it of items) {
        if (!it.on) continue;
        ctx.fillStyle = it.color;
        ctx.fillText(it.label, legX, legY);
        legX += ctx.measureText(it.label).width + 14;
      }
      ctx.textBaseline = 'alphabetic';
    } else {
      let legX = 10;
      const legY = 14;
      ctx.font = 'bold 12px monospace';
      ctx.textBaseline = 'middle';
      const items = [
        { label: activeTimeLabel, color: '#9aa5be', on: true },
        { label: `MA5: ${activeMa5 !== null ? activeMa5.toFixed(2) : '-'}`, color: '#ffd54f', on: showMa5 },
        { label: `MA20: ${activeMa20 !== null ? activeMa20.toFixed(2) : '-'}`, color: '#e040fb', on: showMa20 },
        { label: `MA60: ${activeMa60 !== null ? activeMa60.toFixed(2) : '-'}`, color: '#29b6f6', on: showMa60 },
        { label: `MA120: ${activeMa120 !== null ? activeMa120.toFixed(2) : '-'}`, color: '#fb923c', on: showMa120 },
      ];
      for (const it of items) {
        if (!it.on) continue;
        ctx.fillStyle = it.color;
        ctx.fillText(it.label, legX, legY);
        legX += ctx.measureText(it.label).width + 16;
      }
      ctx.textBaseline = 'alphabetic';
    }
  }
}
import { LocalMarketAdapter, type SimulationStepEvent } from './core/LocalMarketAdapter';
import { TickSystem } from './core/TickSystem';
import { ChartRenderer } from './ui/ChartRenderer';
import { MarketMakerBot } from './ai/MarketMakerBot';
import { SaveManager } from './storage/SaveManager';
import {
  FUTURES_MARGIN_RATE,
  FUTURES_MULTIPLIER,
  INDEX_SYMBOL,
} from './config/stocks';
import type { ChartViewMode, OrderSide, OrderType, PerformanceStats, SectorId } from './types/market';

const STEP_SEC = 0.5;
const BASE_REAL_SPEED = 30; // 原本遊戲預設速度即為現實時間的 30x
const DEFAULT_SPEED = 30;
const FRAME_BUDGET_MS = 12;
const MAX_PENDING_STEPS = 1560; // 約 1 個遊戲日
const BOT_TICK_EVERY: Record<number, number> = { 1: 1, 10: 1, 30: 1, 100: 1, 300: 1 };

const SECTOR_SHORT_NAME: Record<SectorId, string> = {
  SEMI: '半導體',
  AI_HW: 'AI硬體',
  IC_DESIGN: 'IC設計',
  FINANCE: '金融',
  SHIPPING: '航運',
  PHARMA: '生技醫藥',
};

const CATEGORY_META: Record<string, { label: string; bg: string }> = {
  EARNINGS: { label: '營收財報', bg: '#7048e8' },
  MACRO: { label: '央行利率', bg: '#1971c2' },
  SECTOR: { label: '產業板塊', bg: '#0ca678' },
  FLASH: { label: '突發快訊', bg: '#d9480f' },
};

let market: LocalMarketAdapter;
let bot: MarketMakerBot;
let currentSymbol = '1001';
let currentViewMode: ChartViewMode = 'INTRADAY';
let gameStarted = false;
let speed = DEFAULT_SPEED;
let pendingSteps = 0;
let stepCounter = 0;
let isStepping = false;
let flowOpenedByAuto = false;

let chartHoverX: number | null = null;
let perfChartHoverX: number | null = null;
let lastPerfFingerprint = '';
let flowSelectedSymbol = INDEX_SYMBOL;
let flowSelectedDay: number | null = null;
const prevStopOrderIds = new Set<string>();

function formatLotsCompact(lots: number): string {
  if (lots >= 10_000) {
    return `${(lots / 10_000).toFixed(1)}萬張`;
  }
  return `${lots.toLocaleString()}張`;
}

function formatBillions(amountNtd: number): string {
  const billions = amountNtd / 100_000_000;
  return `${billions.toFixed(2)} 億`;
}

function formatAccountMoney(amountNtd: number): string {
  if (Math.abs(amountNtd) >= 1_000_000_000) {
    return `${(amountNtd / 100_000_000).toFixed(2)}億`;
  }
  return Math.round(amountNtd).toLocaleString();
}

function boot() {
  const canvas = document.getElementById('chart') as HTMLCanvasElement;
  const renderer = new ChartRenderer(canvas);

  const startModal = document.getElementById('start-modal') as HTMLDivElement;
  const flowModal = document.getElementById('flow-modal') as HTMLDivElement;
  const flowTabsEl = document.getElementById('flow-tabs') as HTMLDivElement;
  const flowDaySliderEl = document.getElementById('flow-day-slider') as HTMLInputElement;
  const flowDayLabelEl = document.getElementById('flow-day-label') as HTMLSpanElement;
  const flowDayPrevBtn = document.getElementById('btn-flow-day-prev') as HTMLButtonElement;
  const flowDayNextBtn = document.getElementById('btn-flow-day-next') as HTMLButtonElement;
  const flowTheadEl = document.getElementById('flow-thead') as HTMLTableSectionElement;
  const flowTbodyEl = document.getElementById('flow-tbody') as HTMLTableSectionElement;
  const flowTitleEl = document.getElementById('flow-title') as HTMLDivElement;
  const flowSubtitleEl = document.getElementById('flow-subtitle') as HTMLDivElement;

  const newsModal = document.getElementById('news-modal') as HTMLDivElement;
  const newsListEl = document.getElementById('news-list') as HTMLDivElement;
  const newsTickerEl = document.getElementById('news-ticker') as HTMLDivElement;
  const newsTickerBadgeEl = document.getElementById('news-ticker-badge') as HTMLSpanElement;
  const newsTickerTextEl = document.getElementById('news-ticker-text') as HTMLSpanElement;

  const perfModal = document.getElementById('perf-modal') as HTMLDivElement;
  const perfSubtitleEl = document.getElementById('perf-subtitle') as HTMLDivElement;
  const perfKpiGridEl = document.getElementById('perf-kpi-grid') as HTMLDivElement;
  const perfTbodyEl = document.getElementById('perf-tbody') as HTMLTableSectionElement;
  const perfPnlCanvas = document.getElementById('perf-pnl-canvas') as HTMLCanvasElement;
  const perfChartHudEl = document.getElementById('perf-chart-hud') as HTMLSpanElement;

  const tradesModal = document.getElementById('trades-modal') as HTMLDivElement;
  const tradesModalTitleEl = document.getElementById('trades-modal-title') as HTMLDivElement;
  const tradesModalTbodyEl = document.getElementById('trades-modal-tbody') as HTMLTableSectionElement;

  const symbolSelect = document.getElementById('symbol-select') as HTMLSelectElement;
  const leverageSelect = document.getElementById('leverage-select') as HTMLSelectElement;
  const leverageWrapEl = document.getElementById('leverage-wrap') as HTMLDivElement;
  const qtyUnitLabelEl = document.getElementById('qty-unit-label') as HTMLSpanElement;
  const futuresMarginPreviewEl = document.getElementById('futures-margin-preview') as HTMLDivElement;

  const priceInput = document.getElementById('order-price') as HTMLInputElement;
  const qtyInput = document.getElementById('order-qty') as HTMLInputElement;
  const typeSelect = document.getElementById('order-type') as HTMLSelectElement;
  const postOnlyCheckbox = document.getElementById('post-only') as HTMLInputElement;
  const actualSpeedLabelEl = document.getElementById('actual-speed-label') as HTMLSpanElement;
  const msgEl = document.getElementById('msg')!;

  const qhBadgeEl = document.getElementById('qh-badge')!;
  const qhCodeEl = document.getElementById('qh-code')!;
  const qhPriceEl = document.getElementById('qh-price')!;
  const qhSubEl = document.getElementById('qh-sub')!;
  const qhChangeEl = document.getElementById('qh-change')!;
  const qhPctEl = document.getElementById('qh-pct')!;
  const orderPanelEl = document.getElementById('order-panel')!;

  function syncSpeedButtons() {
    document.querySelectorAll<HTMLButtonElement>('#speed-group .btn-speed').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.speed) === speed);
    });
  }

  function syncPriceInputStep(price: number) {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    const isFut = market.isFuturesSymbol(currentSymbol);
    const ref = price > 0 ? price : market.getOrderBook(currentSymbol).lastPrice;
    priceInput.step = String(TickSystem.getTickSize(ref, isFut));
  }

  function fillOrderPrice(price: number) {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    if (!Number.isFinite(price) || price <= 0) return;
    priceInput.value = String(price);
    syncPriceInputStep(price);
    if (typeSelect.value === 'MARKET') {
      typeSelect.value = 'LIMIT';
    }
    msgEl.textContent = `已帶入委託價格：${price.toFixed(2)}`;
  }

  const bindBookClick = (containerId: string) => {
    document.getElementById(containerId)!.onmousedown = (e) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>('[data-price]');
      if (!target) return;
      const p = Number(target.dataset.price);
      if (Number.isFinite(p) && p > 0) {
        fillOrderPrice(p);
      }
    };
  };
  bindBookClick('asks');
  bindBookClick('bids');
  bindBookClick('trade-tape');

  document.getElementById('last-price')!.onmousedown = () => {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    const ob = market.getOrderBook(currentSymbol);
    const activeP =
      ob.isSimulated && ob.simulatedPrice !== undefined ? ob.simulatedPrice : ob.lastPrice;
    fillOrderPrice(activeP);
  };

  function renderTradesModal() {
    if (!gameStarted) return;
    if (market.isIndexSymbol(currentSymbol)) {
      tradesModalTitleEl.textContent = `🕒 ${currentSymbol} 指數無逐筆成交明細`;
      tradesModalTbodyEl.innerHTML =
        '<tr><td colspan="6" style="text-align:center;color:#8b98b8;padding:18px;">大盤與板塊指數由成分股加權計算，無個別逐筆明細</td></tr>';
      return;
    }

    const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
    const trades = market.getRecentTrades(currentSymbol, 150);
    tradesModalTitleEl.textContent = `🕒 ${currentSymbol} 過去 ${trades.length} 筆逐筆成交明細（上限 150 筆）`;

    if (trades.length === 0) {
      tradesModalTbodyEl.innerHTML =
        '<tr><td colspan="6" style="text-align:center;color:#8b98b8;padding:18px;">尚無成交明細</td></tr>';
      return;
    }

    tradesModalTbodyEl.innerHTML = [...trades]
      .reverse()
      .map((t) => {
        const timeStr = t.timeLabel ?? '-';
        const bidStr = t.bestBid !== undefined ? t.bestBid.toFixed(2) : '-';
        const askStr = t.bestAsk !== undefined ? t.bestAsk.toFixed(2) : '-';
        const tickCls =
          t.aggressorSide === 'BUY'
            ? 'tick-up'
            : t.aggressorSide === 'SELL'
              ? 'tick-down'
              : 'tick-flat';
        const sideLabel =
          t.aggressorSide === 'BUY'
            ? '外盤買'
            : t.aggressorSide === 'SELL'
              ? '內盤賣'
              : '集合競價';
        return `<tr class="clickable-trade-row" data-price="${t.price}" title="點擊帶入成交價 ${t.price.toFixed(2)}">
          <td style="color:#8b98b8;">${timeStr}</td>
          <td class="bid">${bidStr}</td>
          <td class="ask">${askStr}</td>
          <td class="${tickCls}">${t.price.toFixed(2)}</td>
          <td class="${tickCls}">${sideLabel}</td>
          <td class="${tickCls}">${t.quantity.toLocaleString()} ${unit}</td>
        </tr>`;
      })
      .join('');
  }

  document.getElementById('btn-open-trades')!.onclick = () => {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    renderTradesModal();
    tradesModal.style.display = 'flex';
  };
  document.getElementById('btn-trades-close')!.onclick = () => {
    tradesModal.style.display = 'none';
  };
  tradesModalTbodyEl.onmousedown = (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-price]');
    if (!tr) return;
    const p = Number(tr.dataset.price);
    if (Number.isFinite(p) && p > 0) {
      fillOrderPrice(p);
      tradesModal.style.display = 'none';
    }
  };

  function renderPerfHistoryChart(stats: PerformanceStats) {
    const ctx = perfPnlCanvas.getContext('2d');
    if (!ctx) return;
    const { width, height } = perfPnlCanvas;

    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, width, height);

    const pts = stats.equityHistory;
    if (!pts || pts.length === 0) return;

    const netSeries = pts.map((p) => p.equity - stats.initialCapital);
    const realizedSeries = pts.map((p) => p.realizedPnl);
    const allVals = [...netSeries, ...realizedSeries, 0];

    let maxVal = Math.max(...allVals);
    let minVal = Math.min(...allVals);
    if (maxVal === minVal) {
      maxVal += 10_000;
      minVal -= 10_000;
    }
    const pad = (maxVal - minVal) * 0.12;
    maxVal += pad;
    minVal -= pad;
    const span = maxVal - minVal;

    const padLeft = 78;
    const padRight = 16;
    const padTop = 14;
    const padBottom = 22;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const valToY = (v: number) => padTop + ((maxVal - v) / span) * plotH;
    const idxToX = (i: number) =>
      pts.length <= 1 ? padLeft + plotW / 2 : padLeft + (i / (pts.length - 1)) * plotW;

    ctx.font = '11px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 3; i++) {
      const v = minVal + (span * i) / 3;
      const y = valToY(v);
      ctx.strokeStyle = '#1b2336';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      ctx.fillStyle = v > 0 ? '#ff6b6b' : v < 0 ? '#20c997' : '#8b98b8';
      const sign = v > 0 ? '+' : '';
      ctx.fillText(`${sign}${formatAccountMoney(v)}`, padLeft - 6, y);
    }

    const zeroY = valToY(0);
    ctx.strokeStyle = '#4c5b7a';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padLeft, zeroY);
    ctx.lineTo(width - padRight, zeroY);
    ctx.stroke();
    ctx.setLineDash([]);

    if (pts.length >= 2) {
      ctx.strokeStyle = '#ffd54f';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      realizedSeries.forEach((v, idx) => {
        const x = idxToX(idx);
        const y = valToY(v);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.beginPath();
      netSeries.forEach((v, idx) => {
        const x = idxToX(idx);
        const y = valToY(v);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    pts.forEach((_, idx) => {
      const x = idxToX(idx);
      const yNet = valToY(netSeries[idx]);
      ctx.fillStyle = netSeries[idx] >= 0 ? '#ff4d4f' : '#18c964';
      ctx.beginPath();
      ctx.arc(x, yNet, 3, 0, Math.PI * 2);
      ctx.fill();
    });

    ctx.fillStyle = '#8b98b8';
    ctx.font = '10.5px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(pts[0].day === 0 ? '初始' : `Day ${pts[0].day}`, padLeft, height - 16);
    if (pts.length > 1) {
      ctx.textAlign = 'right';
      ctx.fillText(`Day ${pts[pts.length - 1].day}`, width - padRight, height - 16);
    }

    const activeIdx =
      perfChartHoverX !== null && perfChartHoverX >= padLeft && perfChartHoverX <= width - padRight
        ? pts.length <= 1
          ? 0
          : Math.min(pts.length - 1, Math.max(0, Math.round(((perfChartHoverX - padLeft) / plotW) * (pts.length - 1))))
        : pts.length - 1;

    const activePt = pts[activeIdx];
    const activeNet = netSeries[activeIdx];
    const cx = idxToX(activeIdx);
    const cy = valToY(activeNet);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, padTop);
    ctx.lineTo(cx, height - padBottom);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
    ctx.fill();

    const dayLabel = activePt.day === 0 ? '初始本金' : `Day ${activePt.day}`;
    const netSign = activeNet > 0 ? '+' : '';
    const realSign = activePt.realizedPnl > 0 ? '+' : '';
    const daySign = activePt.dailyPnl > 0 ? '+' : '';
    perfChartHudEl.innerHTML = `${dayLabel} ｜ 總損益:<b style="color:${activeNet >= 0 ? '#ff4d4f' : '#18c964'}">${netSign}${formatAccountMoney(activeNet)}</b> ｜ 已實現:<b style="color:#ffd54f">${realSign}${formatAccountMoney(activePt.realizedPnl)}</b> ｜ 當日:<b style="color:${activePt.dailyPnl >= 0 ? '#ff4d4f' : '#18c964'}">${daySign}${formatAccountMoney(activePt.dailyPnl)}</b>`;
  }

  perfPnlCanvas.addEventListener('mousemove', (e) => {
    const rect = perfPnlCanvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    perfChartHoverX = (e.clientX - rect.left) * (perfPnlCanvas.width / rect.width);
    lastPerfFingerprint = '';
    renderPerfModal();
  });
  perfPnlCanvas.addEventListener('mouseleave', () => {
    perfChartHoverX = null;
    lastPerfFingerprint = '';
    renderPerfModal();
  });

  function renderPerfModal(force = false) {
    if (!gameStarted) return;
    const stats = market.getPlayerPerformanceStats();
    const fingerprint = `${stats.currentEquity}_${stats.totalClosedTrades}_${stats.equityHistory.length}_${perfChartHoverX ?? 'none'}`;
    if (!force && fingerprint === lastPerfFingerprint) return;
    lastPerfFingerprint = fingerprint;

    const totalPnl = stats.currentEquity - stats.initialCapital;
    const pnlSign = totalPnl > 0 ? '+' : '';
    const pnlCls = totalPnl > 0 ? 'c-up' : totalPnl < 0 ? 'c-down' : 'c-flat';
    const retSign = stats.netReturnPct > 0 ? '+' : '';

    perfSubtitleEl.textContent = `初始本金 ${formatAccountMoney(stats.initialCapital)} 元 ｜ 當前總淨值 ${formatAccountMoney(stats.currentEquity)} 元`;

    const pfText =
      stats.profitFactor !== null
        ? `${stats.profitFactor.toFixed(2)}`
        : stats.grossProfit > 0
          ? '∞ (尚無虧損)'
          : '-';
    const pfColor =
      stats.profitFactor === null
        ? stats.grossProfit > 0
          ? '#ff4d4f'
          : '#e6ebf5'
        : stats.profitFactor >= 1.5
          ? '#ff4d4f'
          : stats.profitFactor >= 1.0
            ? '#ffd54f'
            : '#18c964';

    const expSign = stats.expectancyPerTrade > 0 ? '+' : '';
    const expColor =
      stats.expectancyPerTrade > 0 ? '#ff4d4f' : stats.expectancyPerTrade < 0 ? '#18c964' : '#e6ebf5';

    perfKpiGridEl.innerHTML = `
      <div class="perf-card">
        <div class="perf-card-label">總資產淨損益（含未實現）</div>
        <div class="perf-card-val ${pnlCls}">${pnlSign}${formatAccountMoney(totalPnl)}</div>
        <div class="perf-card-sub">總報酬率：${retSign}${stats.netReturnPct.toFixed(2)}%</div>
      </div>
      <div class="perf-card">
        <div class="perf-card-label">已平倉勝率</div>
        <div class="perf-card-val" style="color:#ffd54f;">${stats.winRatePct.toFixed(1)}%</div>
        <div class="perf-card-sub">${stats.winTrades} 勝 / ${stats.lossTrades} 敗（共 ${stats.totalClosedTrades} 筆）</div>
      </div>
      <div class="perf-card">
        <div class="perf-card-label">盈虧比（Profit Factor）</div>
        <div class="perf-card-val" style="color:${pfColor};">${pfText}</div>
        <div class="perf-card-sub">均賺 ${formatAccountMoney(stats.avgWin)} / 均賠 ${formatAccountMoney(stats.avgLoss)}</div>
      </div>
      <div class="perf-card">
        <div class="perf-card-label">最大回撤（MDD）</div>
        <div class="perf-card-val c-down">-${stats.maxDrawdownPct.toFixed(2)}%</div>
        <div class="perf-card-sub">回撤金額：-${formatAccountMoney(stats.maxDrawdownAmount)} 元</div>
      </div>
      <div class="perf-card" style="grid-column: span 2;">
        <div class="perf-card-label">單筆平均期望值（Expectancy）</div>
        <div class="perf-card-val" style="color:${expColor};">${expSign}${stats.expectancyPerTrade.toLocaleString()} 元 / 筆</div>
        <div class="perf-card-sub">累計毛利 +${stats.grossProfit.toLocaleString()} ｜ 累計毛損 -${stats.grossLoss.toLocaleString()}</div>
      </div>
      <div class="perf-card" style="grid-column: span 2;">
        <div class="perf-card-label">累計交易摩擦成本（手續費＋證交稅）</div>
        <div class="perf-card-val" style="color:#94a3b8;">${(stats.totalFeesPaid + stats.totalTaxPaid).toLocaleString()} 元</div>
        <div class="perf-card-sub">手續費淨額：${stats.totalFeesPaid.toLocaleString()} 元 ｜ 證交稅／期交稅：${stats.totalTaxPaid.toLocaleString()} 元</div>
      </div>
    `;

    renderPerfHistoryChart(stats);

    if (stats.recentClosedTrades.length === 0) {
      perfTbodyEl.innerHTML =
        '<tr><td colspan="8" style="text-align:center;color:#8b98b8;padding:18px;">尚無已平倉交易紀錄（平倉或反手後自動計入統計）</td></tr>';
      return;
    }

    perfTbodyEl.innerHTML = stats.recentClosedTrades
      .map((r) => {
        const unit = market.isFuturesSymbol(r.symbol) ? '口' : '張';
        const dirBadge =
          r.direction === 'LONG'
            ? '<span style="color:#ff4d4f;font-weight:bold;">做多平倉</span>'
            : '<span style="color:#18c964;font-weight:bold;">放空回補</span>';
        const netCls = r.netPnl > 0 ? 'c-up' : r.netPnl < 0 ? 'c-down' : 'c-flat';
        const sign = r.netPnl > 0 ? '+' : '';
        const cumVal = r.cumulativeRealizedPnl ?? 0;
        const cumCls = cumVal > 0 ? 'c-up' : cumVal < 0 ? 'c-down' : 'c-flat';
        const cumSign = cumVal > 0 ? '+' : '';
        return `<tr>
          <td style="font-weight:bold;color:#e6ebf5;">${r.symbol}</td>
          <td>${dirBadge}</td>
          <td>${r.quantity.toLocaleString()} ${unit}</td>
          <td>${r.entryPrice.toFixed(2)}</td>
          <td>${r.exitPrice.toFixed(2)}</td>
          <td style="color:#8b98b8;">${r.feeAndTax.toLocaleString()}</td>
          <td class="${netCls}" style="font-weight:bold;">${sign}${r.netPnl.toLocaleString()}</td>
          <td class="${cumCls}">${cumSign}${cumVal.toLocaleString()}</td>
        </tr>`;
      })
      .join('');
  }

  document.getElementById('btn-open-perf')!.onclick = () => {
    renderPerfModal(true);
    perfModal.style.display = 'flex';
  };
  document.getElementById('btn-perf-close')!.onclick = () => {
    perfModal.style.display = 'none';
  };

  function renderNewsModal() {
    if (!gameStarted) return;
    const feed = market.getNewsFeed(30);
    if (feed.length === 0) {
      newsListEl.innerHTML =
        '<div style="color:#8b98b8;text-align:center;padding:24px;">目前尚無重大消息紀錄（將於 Day 15 迎來首次全市場月營收公布）</div>';
      return;
    }
    newsListEl.innerHTML = feed
      .map((item) => {
        const meta = CATEGORY_META[item.category] ?? { label: '快訊', bg: '#25334d' };
        const borderCol =
          item.sentimentScore > 0.05 ? '#ff4d4f' : item.sentimentScore < -0.05 ? '#18c964' : '#4dabf7';
        const sentText =
          item.sentimentScore > 0.05
            ? `利多 (+${item.sentimentScore.toFixed(2)})`
            : item.sentimentScore < -0.05
              ? `利空 (${item.sentimentScore.toFixed(2)})`
              : '中性 (0.00)';
        return `<div class="news-card" style="border-left-color:${borderCol};">
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:#8b98b8;margin-bottom:4px;">
            <div>
              <span class="news-badge" style="background:${meta.bg};color:#fff;margin-right:6px;">${meta.label}</span>
              <span style="color:#ffd54f;font-weight:bold;">[${item.targetLabel}]</span>
            </div>
            <div>Day ${item.day} ${item.timeLabel} ｜ <span style="color:${borderCol};font-weight:bold;">${sentText}</span></div>
          </div>
          <div style="font-size:13px;color:#f1f5f9;line-height:1.45;">${item.headline}</div>
        </div>`;
      })
      .join('');
  }

  newsTickerEl.onclick = () => {
    renderNewsModal();
    newsModal.style.display = 'flex';
  };
  document.getElementById('btn-news-close')!.onclick = () => {
    newsModal.style.display = 'none';
  };

  function renderFlowModalContent() {
    if (!gameStarted) return;
    const clock = market.getGameClock();
    const isClosed = clock.session === 'CLOSED';
    const realRemSec = Math.ceil((clock.remainingRealSec * BASE_REAL_SPEED) / speed);
    const historyDays = market.getAvailableFlowDays();

    if (flowSelectedDay !== null && !historyDays.includes(flowSelectedDay)) {
      flowSelectedDay = null;
    }

    const oldestAvailableDay =
      historyDays.length > 0 ? historyDays[historyDays.length - 1] : clock.tradingDay;
    const minDay = Math.max(1, oldestAvailableDay);
    const maxDay = Math.max(minDay, clock.tradingDay);

    const activeDay =
      flowSelectedDay === null
        ? maxDay
        : Math.max(minDay, Math.min(maxDay, flowSelectedDay));

    flowSelectedDay = activeDay === maxDay ? null : activeDay;

    flowTitleEl.textContent =
      flowSelectedDay !== null
        ? `📊 第 ${flowSelectedDay} 天 歷史籌碼買賣超日報（六大角色）`
        : isClosed
          ? `📊 第 ${clock.tradingDay} 天 盤後籌碼買賣超日報（六大角色）`
          : `📊 第 ${clock.tradingDay} 天 盤中即時籌碼買賣超（六大角色）`;

    flowSubtitleEl.textContent =
      flowSelectedDay !== null
        ? `檢視歷史交易日（第 ${flowSelectedDay} 天）封存籌碼紀錄（最多保留近 60 個交易日）`
        : isClosed
          ? `盤後休息結算中（剩 ${realRemSec}s 自動進入次日交易）`
          : `目前時段：${clock.sessionLabel}（權值看外資｜中型看投信與主力｜小型看主力｜自營商避險短沖）`;

    const instruments = market.getSelectableInstruments();
    flowTabsEl.innerHTML = instruments
      .map((inst) => {
        const activeCls = inst.symbol === flowSelectedSymbol ? 'active' : '';
        const label =
          inst.symbol === INDEX_SYMBOL
            ? '全市場總計'
            : inst.isFutures
              ? `${inst.symbol} 指數期貨`
              : inst.isSectorIndex
                ? inst.name.replace('指數', '板塊')
                : `${inst.symbol} ${inst.name}`;
        return `<button class="flow-tab ${activeCls}" data-flow-sym="${inst.symbol}">${label}</button>`;
      })
      .join('');

    flowDaySliderEl.min = String(minDay);
    flowDaySliderEl.max = String(maxDay);
    flowDaySliderEl.value = String(activeDay);
    flowDaySliderEl.disabled = minDay === maxDay;

    flowDayPrevBtn.disabled = activeDay <= minDay;
    flowDayNextBtn.disabled = activeDay >= maxDay;
    flowDayLabelEl.textContent =
      flowSelectedDay === null
        ? `第 ${maxDay} 天（今日即時）`
        : `第 ${activeDay} 天`;

    const rows = market.getDailyInstitutionalFlow(
      flowSelectedSymbol,
      flowSelectedDay ?? undefined
    );
    const isAggregatedIndex = market.isIndexSymbol(flowSelectedSymbol);

    if (isAggregatedIndex) {
      flowTheadEl.innerHTML = `<tr>
        <th>參與角色</th>
        <th>買進金額</th>
        <th>賣出金額</th>
        <th>淨買賣超（億）</th>
      </tr>`;

      flowTbodyEl.innerHTML = rows
        .map((r) => {
          const netCls = r.netAmount > 1000 ? 'c-up' : r.netAmount < -1000 ? 'c-down' : 'c-flat';
          const netBillions = r.netAmount / 100_000_000;
          const netPrefix = netBillions > 0.0001 ? '+' : '';
          const roleHighlight = r.group === 'PLAYER' ? 'color:#ffd54f;font-weight:bold;' : 'font-weight:600;';

          return `<tr>
            <td style="${roleHighlight}">${r.label}</td>
            <td class="c-up">${formatBillions(r.buyAmount)}</td>
            <td class="c-down">${formatBillions(r.sellAmount)}</td>
            <td class="${netCls}" style="font-weight:bold;">${netPrefix}${netBillions.toFixed(2)} 億</td>
          </tr>`;
        })
        .join('');
    } else {
      const unit = market.isFuturesSymbol(flowSelectedSymbol) ? '口' : '張';
      flowTheadEl.innerHTML = `<tr>
        <th>參與角色</th>
        <th>買進${unit}數</th>
        <th>買進均價</th>
        <th>賣出${unit}數</th>
        <th>賣出均價</th>
        <th>淨買賣超</th>
      </tr>`;

      flowTbodyEl.innerHTML = rows
        .map((r) => {
          const netCls = r.netQty > 0 ? 'c-up' : r.netQty < 0 ? 'c-down' : 'c-flat';
          const netPrefix = r.netQty > 0 ? '+' : '';
          const buyAvgText = r.buyQty > 0 ? r.avgBuyPrice.toFixed(2) : '-';
          const sellAvgText = r.sellQty > 0 ? r.avgSellPrice.toFixed(2) : '-';
          const roleHighlight = r.group === 'PLAYER' ? 'color:#ffd54f;font-weight:bold;' : 'font-weight:600;';

          return `<tr>
            <td style="${roleHighlight}">${r.label}</td>
            <td class="c-up">${r.buyQty.toLocaleString()} ${unit}</td>
            <td>${buyAvgText}</td>
            <td class="c-down">${r.sellQty.toLocaleString()} ${unit}</td>
            <td>${sellAvgText}</td>
            <td class="${netCls}" style="font-weight:bold;">${netPrefix}${r.netQty.toLocaleString()} ${unit}</td>
          </tr>`;
        })
        .join('');
    }
  }

  function openFlowModal(defaultSym?: string, isAuto = false) {
    if (!gameStarted) return;
    flowSelectedSymbol = defaultSym ?? currentSymbol;
    flowOpenedByAuto = isAuto;
    renderFlowModalContent();
    flowModal.style.display = 'flex';
  }

  flowTabsEl.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-flow-sym]');
    if (!btn) return;
    flowSelectedSymbol = btn.dataset.flowSym ?? INDEX_SYMBOL;
    renderFlowModalContent();
  };

  flowDaySliderEl.oninput = () => {
    if (!gameStarted) return;
    const picked = Number(flowDaySliderEl.value);
    const maxDay = Number(flowDaySliderEl.max);
    flowSelectedDay = picked >= maxDay ? null : picked;
    renderFlowModalContent();
  };

  flowDayPrevBtn.onclick = () => {
    if (!gameStarted) return;
    const cur = Number(flowDaySliderEl.value);
    const minDay = Number(flowDaySliderEl.min);
    if (cur > minDay) {
      flowSelectedDay = cur - 1;
      renderFlowModalContent();
    }
  };

  flowDayNextBtn.onclick = () => {
    if (!gameStarted) return;
    const cur = Number(flowDaySliderEl.value);
    const maxDay = Number(flowDaySliderEl.max);
    if (cur < maxDay) {
      const next = cur + 1;
      flowSelectedDay = next >= maxDay ? null : next;
      renderFlowModalContent();
    }
  };

  document.getElementById('btn-open-flow')!.onclick = () => openFlowModal(undefined, false);
  document.getElementById('btn-flow-close')!.onclick = () => {
    flowOpenedByAuto = false;
    flowModal.style.display = 'none';
  };

  function updateChartPointer(clientX: number) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const scaleX = canvas.width / rect.width;
    chartHoverX = (clientX - rect.left) * scaleX;
  }

  canvas.addEventListener('mousemove', (e) => updateChartPointer(e.clientX));
  canvas.addEventListener('mousedown', (e) => updateChartPointer(e.clientX));
  canvas.addEventListener('mouseleave', () => {
    chartHoverX = null;
  });
  canvas.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length > 0) updateChartPointer(e.touches[0].clientX);
    },
    { passive: true }
  );
  canvas.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length > 0) updateChartPointer(e.touches[0].clientX);
    },
    { passive: true }
  );

  function persistNow() {
    if (!gameStarted) return;
    SaveManager.save(market, bot?.exportPhases());
  }

  function buildGroupedSymbolOptions(): string {
    const instruments = market.getSelectableInstruments();
    const futures = instruments.find((i) => i.isFutures);
    const taiex = instruments.find((i) => i.symbol === INDEX_SYMBOL);
    const sectorIndices = instruments.filter((i) => i.isSectorIndex);
    const stocks = instruments.filter((i) => !i.isIndex && !i.isFutures);

    const futuresOpt = futures
      ? `<optgroup label="指數期貨（一點100元 / 保證金10%）"><option value="${futures.symbol}">${futures.name}</option></optgroup>`
      : '';

    const marketOpt = taiex
      ? `<optgroup label="大盤指數"><option value="${taiex.symbol}">${taiex.name}</option></optgroup>`
      : '';

    const sectorOpts = `<optgroup label="六大板塊指數">${sectorIndices
      .map((s) => `<option value="${s.symbol}">${s.name}</option>`)
      .join('')}</optgroup>`;

    const stockOpts = `<optgroup label="個股標的">${stocks
      .map((s) => {
        const tag = s.sector ? `[${SECTOR_SHORT_NAME[s.sector]}] ` : '';
        return `<option value="${s.symbol}">${tag}${s.name}</option>`;
      })
      .join('')}</optgroup>`;

    return `${futuresOpt}${marketOpt}${sectorOpts}${stockOpts}`;
  }

  async function initGame(
    initialCash: number,
    savedSnapshot?: NonNullable<ReturnType<typeof SaveManager.load>>['snapshot']
  ) {
    market = new LocalMarketAdapter(initialCash);
    bot = new MarketMakerBot(market);
    prevStopOrderIds.clear();
    flowSelectedDay = null;
    speed = DEFAULT_SPEED;
    pendingSteps = 0;
    stepCounter = 0;
    syncSpeedButtons();
    actualSpeedLabelEl.style.display = 'none';

    if (savedSnapshot) {
      market.importSnapshotData(savedSnapshot);
      bot.importPhases(savedSnapshot.ecoState);

      for (const o of market.getOpenOrders()) {
        if (o.type === 'STOP') {
          prevStopOrderIds.add(o.id);
        }
      }
    }

    const instruments = market.getSelectableInstruments();
    const firstStock = instruments.find((i) => !i.isIndex && !i.isFutures) ?? instruments[0];
    currentSymbol = firstStock.symbol;

    symbolSelect.innerHTML = buildGroupedSymbolOptions();
    symbolSelect.value = currentSymbol;

    leverageSelect.value = String(market.getAccountState().leverage);
    const initPrice = market.getOrderBook(currentSymbol).lastPrice;
    priceInput.value = String(initPrice);

    await bot.tick();
    gameStarted = true;
    syncPriceInputStep(initPrice);
    if (!savedSnapshot) {
      SaveManager.save(market, bot.exportPhases());
    } else if (market.getGameClock().session === 'CLOSED') {
      openFlowModal(INDEX_SYMBOL, true);
    }
  }

  const saved = SaveManager.load();
  if (saved) {
    void initGame(1_000_000, saved.snapshot);
  } else {
    startModal.style.display = 'flex';
    startModal.querySelectorAll<HTMLButtonElement>('.btn-capital').forEach((btn) => {
      btn.onclick = () => {
        const chosenCash = Number(btn.dataset.cash) || 1_000_000;
        startModal.style.display = 'none';
        void initGame(chosenCash);
      };
    });
  }

  document.getElementById('tf-group')!.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tf]');
    if (!btn) return;
    currentViewMode = btn.dataset.tf as ChartViewMode;
    document.querySelectorAll('#tf-group .btn-tf').forEach((el) => {
      el.classList.toggle('active', el === btn);
    });
  };

  document.getElementById('speed-group')!.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
    if (!btn) return;
    const nextSpeed = Number(btn.dataset.speed);
    if (!Number.isFinite(nextSpeed) || nextSpeed <= 0) return;
    speed = nextSpeed;
    pendingSteps = 0;
    syncSpeedButtons();
    if (speed <= DEFAULT_SPEED) {
      actualSpeedLabelEl.style.display = 'none';
    }
  };

  symbolSelect.onchange = () => {
    if (!gameStarted) return;
    currentSymbol = symbolSelect.value;
    if (!market.isIndexSymbol(currentSymbol)) {
      const p = market.getOrderBook(currentSymbol).lastPrice;
      priceInput.value = String(p);
      syncPriceInputStep(p);
    }
    msgEl.textContent = '';
  };

  priceInput.onchange = () => {
    syncPriceInputStep(Number(priceInput.value));
  };

  leverageSelect.onchange = async () => {
    if (!gameStarted) return;
    try {
      await market.setLeverage(market.getDefaultPlayerId(), Number(leverageSelect.value));
      msgEl.textContent = '';
      persistNow();
    } catch (err) {
      leverageSelect.value = String(market.getAccountState().leverage);
      msgEl.textContent = (err as Error).message;
    }
  };

  setInterval(() => {
    persistNow();
  }, 3000);

  document.getElementById('btn-reset')!.onclick = () => {
    SaveManager.clear();
    location.reload();
  };

  let lastOrderTime = 0;

  async function submitSide(side: OrderSide) {
    if (!gameStarted) return;
    if (market.isIndexSymbol(currentSymbol)) {
      msgEl.textContent = '指數僅供看盤參考，請先切換至個股或指數期貨再下單';
      return;
    }

    const now = Date.now();
    if (now - lastOrderTime < 120) return;
    lastOrderTime = now;

    const type = typeSelect.value as OrderType;
    const quantity = Math.floor(Number(qtyInput.value));
    const price = type === 'MARKET' ? undefined : Number(priceInput.value);

    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 499) {
      msgEl.textContent = '單筆委託數量必須為 1 至 499 的整數';
      return;
    }

    try {
      const order = await market.placeOrder({
        accountId: market.getDefaultPlayerId(),
        symbol: currentSymbol,
        side,
        type,
        price,
        quantity,
        traderTier: 'RETAIL',
        isPostOnly: postOnlyCheckbox.checked && (type === 'LIMIT' || type === 'ICEBERG'),
      });
      const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
      msgEl.textContent =
        order.status === 'CANCELED'
          ? 'Post-Only 委託已跨盤觸價，系統已自動撤單避免吃單手續費'
          : `✅ 委託送出成功（${side === 'BUY' ? '買進' : '賣出'} ${quantity} ${unit}，狀態：${order.status}）`;
      persistNow();
    } catch (err) {
      msgEl.textContent = `❌ ${(err as Error).message}`;
    }
  }

  document.getElementById('btn-buy')!.onclick = () => void submitSide('BUY');
  document.getElementById('btn-sell')!.onclick = () => void submitSide('SELL');

  document.querySelectorAll<HTMLButtonElement>('.quick-qty').forEach((btn) => {
    btn.onclick = () => {
      qtyInput.value = btn.dataset.qty ?? '1';
    };
  });

  document.getElementById('btn-close-pos')!.onclick = async () => {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    try {
      const closed = await market.closePositionMarket(currentSymbol);
      const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
      msgEl.textContent = `⚡ 已市價全平 ${currentSymbol} 共 ${closed} ${unit}`;
      persistNow();
    } catch (err) {
      msgEl.textContent = `❌ ${(err as Error).message}`;
    }
  };

  document.getElementById('btn-reverse-pos')!.onclick = async () => {
    if (!gameStarted || market.isIndexSymbol(currentSymbol)) return;
    try {
      const res = await market.reversePositionMarket(currentSymbol);
      const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
      msgEl.textContent = `🔄 已反手操作：平倉 ${res.closedQty} ${unit}，反向建立 ${res.openedReverseQty} ${unit}`;
      persistNow();
    } catch (err) {
      msgEl.textContent = `❌ ${(err as Error).message}`;
    }
  };

  document.getElementById('positions-tbody')!.onclick = async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-close-sym]');
    if (!btn || !gameStarted) return;
    const sym = btn.dataset.closeSym!;
    try {
      const closed = await market.closePositionMarket(sym);
      const unit = market.isFuturesSymbol(sym) ? '口' : '張';
      msgEl.textContent = `⚡ 已市價平倉 ${sym} ${closed} ${unit}`;
      persistNow();
    } catch (err) {
      msgEl.textContent = `❌ ${(err as Error).message}`;
    }
  };

  document.getElementById('orders-tbody')!.onclick = async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-cancel-id]');
    if (!btn || !gameStarted) return;
    const ok = await market.cancelOrder(btn.dataset.cancelId!);
    msgEl.textContent = ok ? '🗑 已撤銷委託單' : '無法撤銷該委託單（可能已成交或休市中）';
    persistNow();
  };

  function handleSimEvents(events: SimulationStepEvent[]) {
    for (const ev of events) {
      msgEl.textContent = ev.text;
      if (ev.session === 'CLOSED') {
        openFlowModal(INDEX_SYMBOL, true);
      } else if (ev.session === 'PRE_OPEN' && flowOpenedByAuto) {
        flowOpenedByAuto = false;
        flowModal.style.display = 'none';
      }
    }
  }

  let lastFrameMs = performance.now();
  let speedMeasureStartMs = performance.now();
  let speedMeasureSimSec = 0;

  async function advanceSimulationFrame(nowMs: number) {
    const dtSec = Math.min(0.1, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;

    if (!gameStarted || isStepping) return;

    const simMultiplier = speed / BASE_REAL_SPEED;
    pendingSteps = Math.min(MAX_PENDING_STEPS, pendingSteps + (dtSec * simMultiplier) / STEP_SEC);

    if (pendingSteps < 1) return;

    isStepping = true;
    const budgetStart = performance.now();
    const botStride = BOT_TICK_EVERY[speed] ?? 1;

    try {
      while (pendingSteps >= 1 && performance.now() - budgetStart < FRAME_BUDGET_MS) {
        pendingSteps -= 1;
        stepCounter += 1;

        const { events } = market.stepSimulation(STEP_SEC);
        speedMeasureSimSec += STEP_SEC * BASE_REAL_SPEED;
        if (events.length > 0) {
          handleSimEvents(events);
        }

        if (stepCounter % botStride === 0) {
          await bot.tick();
        }
        await market.triggerLiquidationCheck();
      }
    } finally {
      isStepping = false;
    }

    if (speed > DEFAULT_SPEED) {
      const elapsedReal = (nowMs - speedMeasureStartMs) / 1000;
      if (elapsedReal >= 0.8) {
        const actualEffSpeed = Math.round(speedMeasureSimSec / elapsedReal);
        actualSpeedLabelEl.style.display = 'inline';
        actualSpeedLabelEl.textContent = `(實測 ${actualEffSpeed}x)`;
        speedMeasureStartMs = nowMs;
        speedMeasureSimSec = 0;
      }
    }
  }

  function renderUI() {
    if (!gameStarted) return;

    const clock = market.getGameClock();
    document.getElementById('clock-display')!.textContent =
      `${clock.formattedTime} (${clock.sessionLabel})`;

    const sent = market.getMarketSentiment();
    const sentColor =
      sent.fearIndex >= 68 ? '#18c964' : sent.fearIndex <= 26 ? '#ff4d4f' : '#ffd54f';
    const sentEl = document.getElementById('sentiment-display')!;
    sentEl.innerHTML = `情緒恐慌：<b style="color:${sentColor};">${sent.fearIndex.toFixed(1)}</b>（${sent.label}）`;

    const feed = market.getNewsFeed(1);
    if (feed.length > 0) {
      const topNews = feed[0];
      const meta = CATEGORY_META[topNews.category] ?? { label: '快訊', bg: '#25334d' };
      newsTickerBadgeEl.textContent = meta.label;
      newsTickerBadgeEl.style.background = meta.bg;
      newsTickerTextEl.textContent = `[Day ${topNews.day} ${topNews.timeLabel}] ${topNews.headline}`;
    }

    const isIdx = market.isIndexSymbol(currentSymbol);
    const isFut = market.isFuturesSymbol(currentSymbol);
    const refPrice = market.getRefPrice(currentSymbol);
    const ob = market.getOrderBook(currentSymbol, 5);
    const displayPrice =
      ob.isSimulated && ob.simulatedPrice !== undefined ? ob.simulatedPrice : ob.lastPrice;
    const diff = displayPrice - refPrice;
    const diffPct = refPrice > 0 ? (diff / refPrice) * 100 : 0;
    const cls = diff > 0.0001 ? 'c-up' : diff < -0.0001 ? 'c-down' : 'c-flat';
    const sign = diff > 0.0001 ? '+' : '';

    const instMeta = market
      .getSelectableInstruments()
      .find((i) => i.symbol === currentSymbol);
    qhCodeEl.textContent = `${currentSymbol} ${instMeta?.name ?? ''}`;
    qhPriceEl.textContent = displayPrice.toFixed(2);
    qhPriceEl.className = `qh-price ${cls}`;
    qhChangeEl.textContent = `${sign}${diff.toFixed(2)}`;
    qhChangeEl.className = `qh-change ${cls}`;
    qhPctEl.textContent = `(${sign}${diffPct.toFixed(2)}%)`;
    qhPctEl.className = `qh-pct ${cls}`;

    const valBarEl = document.getElementById('valuation-bar')!;
    if (isIdx) {
      qhBadgeEl.textContent = market.isSectorIndexSymbol(currentSymbol) ? '產業板塊指數' : '大盤加權指數';
      const comps = market.getSectorComponents(currentSymbol);
      qhSubEl.textContent =
        comps.length > 0
          ? `成分股：${comps.map((c) => `${c.symbol} ${c.name}`).join('、')}`
          : '全市場六檔現貨成分股總市值加權計算';
      valBarEl.innerHTML = '僅供看盤與觀察板塊輪動';
      orderPanelEl.style.opacity = '0.55';
    } else if (isFut) {
      qhBadgeEl.textContent = '指數期貨';
      const settle = market.getFuturesSettlementInfo();
      qhSubEl.textContent = `一點 ${FUTURES_MULTIPLIER} 元 ｜ 原始保證金 10% ｜ 每 ${settle.settleIntervalDays} 日結算（距結算 ${settle.daysUntilSettlement} 日）`;
      valBarEl.innerHTML = settle.isSettlementDay
        ? '<b style="color:#ffd54f;">⚖️ 今日 13:30 為期貨強制結算日</b>'
        : `目前基準指數：<b>${market.getIndexQuote().lastPoints.toFixed(2)}</b>`;
      orderPanelEl.style.opacity = '1';
    } else {
      const capTier = market.getStockCapTier(currentSymbol);
      qhBadgeEl.textContent =
        capTier === 'LARGE' ? '大型權值' : capTier === 'MID' ? '中型成長' : '小型題材';
      const val = market.getStockValuation(currentSymbol);
      if (val) {
        qhSubEl.textContent = `股本 ${formatLotsCompact(val.fundamental.totalCapitalLots)} ｜ 流通 ${formatLotsCompact(val.fundamental.floatLots)} ｜ 市值 ${val.marketCapBillion.toFixed(1)}億`;
        const premSign = val.premiumPct > 0 ? '+' : '';
        valBarEl.innerHTML = `${val.fundamental.model} <b>${val.currentMultiple}x</b>（區間 ${val.fundamental.minMultiple}~${val.fundamental.maxMultiple}x）<br/>合理區間：${val.fairValueLow.toFixed(1)} ~ ${val.fairValueHigh.toFixed(1)}（溢價 ${premSign}${val.premiumPct.toFixed(1)}%）`;
      }
      orderPanelEl.style.opacity = '1';
    }

    leverageWrapEl.style.display = isFut ? 'none' : 'flex';
    qtyUnitLabelEl.textContent = isFut ? '口' : '張';
    if (isFut) {
      const q = Math.max(1, Math.floor(Number(qtyInput.value) || 1));
      const p = Number(priceInput.value) || displayPrice;
      const reqMargin = Math.round(p * FUTURES_MULTIPLIER * FUTURES_MARGIN_RATE * q);
      futuresMarginPreviewEl.style.display = 'block';
      futuresMarginPreviewEl.textContent = `預估所需原始保證金（10%）：${reqMargin.toLocaleString()} 元（斷頭線：剩餘保證金 < 30%）`;
    } else {
      futuresMarginPreviewEl.style.display = 'none';
    }

    const borrowEl = document.getElementById('borrow-info')!;
    if (!isIdx && !isFut) {
      const bStat = market.getStockBorrowStatus(currentSymbol);
      borrowEl.textContent = `自營商可用放空券源：${bStat.availableBorrowLots.toLocaleString()} 張（券源池 ${bStat.targetPoolLots.toLocaleString()} 張）`;
    } else {
      borrowEl.textContent = '';
    }

    const volUnit = isIdx ? '億' : isFut ? '口' : '張';
    if (currentViewMode === 'INTRADAY') {
      renderer.renderIntraday(
        market.getIntradayPoints(currentSymbol),
        refPrice,
        ob.limitUp,
        ob.limitDown,
        displayPrice,
        chartHoverX,
        volUnit
      );
    } else {
      renderer.renderCandles(
        market.getCandles(currentSymbol, 120, currentViewMode),
        displayPrice,
        chartHoverX,
        volUnit
      );
    }

    const obLimitsEl = document.getElementById('ob-limits')!;
    const asksEl = document.getElementById('asks')!;
    const bidsEl = document.getElementById('bids')!;
    const lastPriceEl = document.getElementById('last-price')!;
    const tapeEl = document.getElementById('trade-tape')!;

    if (isIdx) {
      obLimitsEl.textContent = `漲停 ${ob.limitUp.toFixed(2)} / 跌停 ${ob.limitDown.toFixed(2)}`;
      asksEl.innerHTML = '<div style="color:#64748b;padding:12px;text-align:center;">指數無五檔委託簿</div>';
      bidsEl.innerHTML = '';
      lastPriceEl.innerHTML = `<span>指數：${displayPrice.toFixed(2)}</span><span></span>`;
      tapeEl.innerHTML = '';
    } else {
      obLimitsEl.textContent = `漲停 ${ob.limitUp.toFixed(2)} / 跌停 ${ob.limitDown.toFixed(2)}`;
      const maxVol = Math.max(
        1,
        ...ob.asks.map((a) => a.visibleQuantity),
        ...ob.bids.map((b) => b.visibleQuantity)
      );

      const paddedAsks = [...ob.asks].reverse();
      asksEl.innerHTML =
        paddedAsks.length === 0
          ? '<div style="color:#64748b;padding:8px;text-align:center;">無賣盤掛單</div>'
          : paddedAsks
              .map((lvl) => {
                const wPct = Math.min(100, Math.round((lvl.visibleQuantity / maxVol) * 100));
                const mktTag = lvl.isMarket ? ' [市]' : '';
                return `<div class="ob-row" data-price="${lvl.price}">
                  <div class="ob-bar ask" style="width:${wPct}%;"></div>
                  <span class="ask">${lvl.price.toFixed(2)}${mktTag}</span>
                  <span style="text-align:right;color:#e2e8f0;">${lvl.visibleQuantity.toLocaleString()}</span>
                  <span style="text-align:right;color:#64748b;">(${lvl.orderCount})</span>
                </div>`;
              })
              .join('');

      bidsEl.innerHTML =
        ob.bids.length === 0
          ? '<div style="color:#64748b;padding:8px;text-align:center;">無買盤掛單</div>'
          : ob.bids
              .map((lvl) => {
                const wPct = Math.min(100, Math.round((lvl.visibleQuantity / maxVol) * 100));
                const mktTag = lvl.isMarket ? ' [市]' : '';
                return `<div class="ob-row" data-price="${lvl.price}">
                  <div class="ob-bar bid" style="width:${wPct}%;"></div>
                  <span class="bid">${lvl.price.toFixed(2)}${mktTag}</span>
                  <span style="text-align:right;color:#e2e8f0;">${lvl.visibleQuantity.toLocaleString()}</span>
                  <span style="text-align:right;color:#64748b;">(${lvl.orderCount})</span>
                </div>`;
              })
              .join('');

      const simTag =
        ob.isSimulated && ob.simulatedPrice !== undefined
          ? `試撮 ${ob.simulatedPrice.toFixed(2)} (${ob.simulatedVolume ?? 0}${volUnit})`
          : `成交 ${ob.lastPrice.toFixed(2)}`;
      lastPriceEl.innerHTML = `<span class="${cls}">${simTag}</span><span style="font-size:11px;color:#94a3b8;">價差 ${ob.spread.toFixed(2)}</span>`;

      const recentTrades = market.getRecentTrades(currentSymbol, 18);
      tapeEl.innerHTML = [...recentTrades]
        .reverse()
        .map((t) => {
          const tCls =
            t.aggressorSide === 'BUY'
              ? 'tick-up'
              : t.aggressorSide === 'SELL'
                ? 'tick-down'
                : 'tick-flat';
          return `<div class="trade-row" data-price="${t.price}">
            <span style="color:#64748b;">${t.timeLabel ?? ''}</span>
            <span class="${tCls}" style="text-align:right;font-weight:bold;">${t.price.toFixed(2)}</span>
            <span class="${tCls}" style="text-align:right;">${t.quantity} ${volUnit}</span>
          </div>`;
        })
        .join('');
    }

    const acc = market.getAccountState();
    document.getElementById('acc-equity')!.textContent = formatAccountMoney(acc.equity);
    document.getElementById('acc-cash')!.textContent = formatAccountMoney(acc.freeCash);
    const realEl = document.getElementById('acc-realized')!;
    realEl.textContent = `${acc.realizedPnl > 0 ? '+' : ''}${formatAccountMoney(acc.realizedPnl)}`;
    realEl.className = `acc-val ${acc.realizedPnl > 0 ? 'c-up' : acc.realizedPnl < 0 ? 'c-down' : 'c-flat'}`;

    const mrText = acc.marginRatio !== null ? ` / 維持率 ${acc.marginRatio.toFixed(1)}%` : '';
    document.getElementById('acc-bp')!.textContent = `${formatAccountMoney(acc.buyingPower)}${mrText}`;

    const posEntries = Object.values(acc.positions).filter((p) => p.quantity !== 0);
    const posTbody = document.getElementById('positions-tbody')!;
    if (posEntries.length === 0) {
      posTbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">目前空手無持倉</td></tr>';
    } else {
      posTbody.innerHTML = posEntries
        .map((p) => {
          const unit = p.isFutures ? '口' : '張';
          const curP = market.getOrderBook(p.symbol, 1).lastPrice;
          const dirStr =
            p.quantity > 0
              ? `<span class="c-up">多 ${p.quantity} ${unit}</span>`
              : `<span class="c-down">空 ${Math.abs(p.quantity)} ${unit}</span>`;
          const uCls = p.unrealizedPnl > 0 ? 'c-up' : p.unrealizedPnl < 0 ? 'c-down' : 'c-flat';
          const uSign = p.unrealizedPnl > 0 ? '+' : '';
          const liqStr = p.liquidationPrice !== undefined ? p.liquidationPrice.toFixed(2) : '-';
          return `<tr>
            <td style="font-weight:bold;">${p.symbol}</td>
            <td>${dirStr}</td>
            <td>${p.averageEntryPrice.toFixed(2)}</td>
            <td>${curP.toFixed(2)}</td>
            <td class="${uCls}" style="font-weight:bold;">${uSign}${p.unrealizedPnl.toLocaleString()}</td>
            <td style="color:#94a3b8;">${liqStr}</td>
            <td><button class="btn-mini" data-close-sym="${p.symbol}">平倉</button></td>
          </tr>`;
        })
        .join('');
    }

    const openOrders = market.getOpenOrders();
    const ordTbody = document.getElementById('orders-tbody')!;
    if (openOrders.length === 0) {
      ordTbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#64748b;">尚無未成交委託單</td></tr>';
    } else {
      ordTbody.innerHTML = openOrders
        .map((o) => {
          const unit = market.isFuturesSymbol(o.symbol) ? '口' : '張';
          const sideTag =
            o.side === 'BUY'
              ? '<span class="c-up">買進</span>'
              : '<span class="c-down">賣出</span>';
          const pText = o.type === 'MARKET' ? '市價' : (o.price?.toFixed(2) ?? '-');
          return `<tr>
            <td style="font-weight:bold;">${o.symbol}</td>
            <td>${sideTag} (${o.type})</td>
            <td>${pText}</td>
            <td>${o.filledQuantity} / ${o.quantity} ${unit}</td>
            <td>${o.status}</td>
            <td><button class="btn-mini" data-cancel-id="${o.id}">撤單</button></td>
          </tr>`;
        })
        .join('');
    }

    if (flowModal.style.display === 'flex') {
      renderFlowModalContent();
    }
    if (perfModal.style.display === 'flex') {
      renderPerfModal();
    }
  }

  function frameLoop(nowMs: number) {
    void advanceSimulationFrame(nowMs).then(() => {
      renderUI();
      requestAnimationFrame(frameLoop);
    });
  }

  requestAnimationFrame(frameLoop);
}

boot();
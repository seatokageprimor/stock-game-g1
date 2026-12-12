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
import type { ChartViewMode, OrderBookSnapshot, OrderSide, OrderType, PerformanceStats, SectorId } from './types/market';
import type { MacroRateType } from './config/news';

/**
 * 決定報價顯示用的價格，以及要不要亮漲跌停燈。
 *
 * 試撮有模擬成交價時以模擬價為準；沒有模擬價（例如漲停鎖死、對手方掛單為零）時沿用最後成交價。
 * 最後成交價若已在漲跌停，一樣要亮燈——收盤試撮常遇到鎖漲停／鎖跌停、沒有新成交的狀況。
 * 昨收不會等於今天的漲跌停（漲跌停以昨收推算），所以不必擔心拿昨收冒充。
 */
function resolveQuoteLamp(
  ob: OrderBookSnapshot
): { activePrice: number; isLimitUp: boolean; isLimitDown: boolean } {
  const hasSimQuote = ob.isSimulated === true && ob.simulatedPrice !== undefined;
  const activePrice = hasSimQuote ? ob.simulatedPrice! : ob.lastPrice;
  return {
    activePrice,
    isLimitUp: activePrice >= ob.limitUp,
    isLimitDown: activePrice <= ob.limitDown,
  };
}

const STEP_SEC = 0.5;
const BASE_REAL_SPEED = 30; // 原本遊戲預設速度即為現實時間的 30x
const DEFAULT_SPEED = 30;
const FRAME_BUDGET_MS = 12;
const MAX_PENDING_STEPS = 1560; // 約 1 個遊戲日
const BOT_TICK_EVERY: Record<number, number> = { 1: 1, 10: 1, 30: 1, 100: 2, 300: 3 };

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
let chartVisibleCount = 100;
let chartPanOffset = 0;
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

/**
 * Console 除錯介面（2026-12-08 老大要）：在瀏覽器 console 打 G1.assets() 看全場資產。
 * 只讀 market 的公開查詢，不碰撮合／AI 邏輯。開槓桿的帳戶一樣準：
 * 淨值＝現金＋持股市值＋期貨未實現損益，槓桿只會反映在「借貸」與「維持率」。
 * 現金含空單賣出價金，實際可動用看 freeCash。
 */
const PARTICIPANT_GROUP_LABEL: Record<string, string> = {
  PLAYER: '玩家',
  FOREIGN: '外資法人',
  TRUST: '投信法人',
  DEALER: '自營商',
  WHALE: '主力大戶',
  RETAIL: '散戶群',
};

interface ConsoleAccountRow {
  角色: string;
  名稱: string;
  帳戶: string;
  現金億: number;
  可用現金億: number;
  圈存億: number;
  借貸億: number;
  期初淨值億: number;
  淨值億: number;
  '報酬%': number | null;
  維持率: number | null;
  已實現億: number;
  未實現億: number;
  持股檔數: number;
}

interface ConsoleGroupRow {
  角色: string;
  帳戶數: number;
  現金億: number;
  可用現金億: number;
  圈存億: number;
  借貸億: number;
  淨值億: number;
  已實現億: number;
  未實現億: number;
}

interface ConsoleAccountDetail {
  summary: Record<string, number | string | null>;
  positions: Record<string, number | string>[];
}

interface ConsoleFlowRow {
  代碼: string;
  名稱: string;
  單位: string;
  玩家: number;
  外資: number;
  投信: number;
  自營商: number;
  主力: number;
  散戶: number;
}

interface ConsoleAccountFlowRow {
  代碼: string;
  帳號ID: string;
  角色: string;
  名稱: string;
  買進: number;
  賣出: number;
  淨買賣超: number;
}

interface ConsoleWhaleStateRow {
  代碼: string;
  帳號ID: string;
  名稱: string;
  狀態: string;
  目前張數: number;
  目標張數: number | string;
  剩餘Tick: number;
  冷卻至日: number | string;
}

declare global {
  interface Window {
    G1?: {
      readonly market: LocalMarketAdapter;
      readonly bot: MarketMakerBot;
      assets(): ConsoleAccountRow[];
      groups(): ConsoleGroupRow[];
      account(accountId: string): ConsoleAccountDetail | null;
      flows(target?: string | number): ConsoleFlowRow[] | ConsoleAccountFlowRow[];
      whales(target?: string): ConsoleWhaleStateRow[];
      ids(): string[];
      help(): void;
      金融海嘯(): void;
      中東戰事(): void;
      中東停火(): void;
      升息循環(): void;
      降息循環(): void;
      央行決議(type?: MacroRateType): void;
      超級循環(symbol?: string): void;
    };
  }
}

function toYi(n: number): number {
  return Math.round(n / 1_000_000) / 100;
}

function collectConsoleAccounts(): ConsoleAccountRow[] {
  const entries: { id: string; name: string; group: string }[] = [
    { id: market.getDefaultPlayerId(), name: '玩家（你）', group: 'PLAYER' },
    ...market.getBotProfiles().map((b) => ({ id: b.id, name: b.name, group: b.group })),
  ];

  return entries.map((e) => {
    const st = market.getAccountState(e.id);
    const positions = Object.values(st.positions).filter((p) => p.quantity !== 0);
    const unrealized = positions.reduce((sum, p) => sum + p.unrealizedPnl, 0);
    return {
      角色: PARTICIPANT_GROUP_LABEL[e.group] ?? e.group,
      名稱: e.name,
      帳戶: e.id,
      現金億: toYi(st.cash),
      可用現金億: toYi(st.freeCash),
      圈存億: toYi(st.cash - st.freeCash),
      借貸億: toYi(st.borrowedAmount),
      期初淨值億: toYi(st.initialEquity ?? st.equity),
      淨值億: toYi(st.equity),
      '報酬%':
        st.initialEquity && st.initialEquity > 0
          ? Math.round((st.equity / st.initialEquity - 1) * 1000) / 10
          : null,
      維持率: st.marginRatio,
      已實現億: toYi(st.realizedPnl),
      未實現億: toYi(unrealized),
      持股檔數: positions.length,
    };
  });
}

function installConsoleApi(): void {
  const ready = (): boolean => {
    if (!gameStarted || !market) {
      console.warn('G1：遊戲還沒開始，先選本金進場。');
      return false;
    }
    return true;
  };

  const ids = (): string[] => [
    market.getDefaultPlayerId(),
    ...market.getBotProfiles().map((b) => b.id),
  ];

  const assets = (): ConsoleAccountRow[] => {
    if (!ready()) return [];
    const rows = collectConsoleAccounts();
    console.table(rows);
    return rows;
  };

  const groups = (): ConsoleGroupRow[] => {
    if (!ready()) return [];
    const agg = new Map<string, ConsoleGroupRow>();
    for (const r of collectConsoleAccounts()) {
      const g =
        agg.get(r.角色) ??
        ({
          角色: r.角色,
          帳戶數: 0,
          現金億: 0,
          可用現金億: 0,
          圈存億: 0,
          借貸億: 0,
          淨值億: 0,
          已實現億: 0,
          未實現億: 0,
        } satisfies ConsoleGroupRow);
      g.帳戶數 += 1;
      g.現金億 += r.現金億;
      g.可用現金億 += r.可用現金億;
      g.圈存億 += r.圈存億;
      g.借貸億 += r.借貸億;
      g.淨值億 += r.淨值億;
      g.已實現億 += r.已實現億;
      g.未實現億 += r.未實現億;
      agg.set(r.角色, g);
    }
    const rows = [...agg.values()].map((g) => ({
      ...g,
      現金億: Math.round(g.現金億 * 100) / 100,
      可用現金億: Math.round(g.可用現金億 * 100) / 100,
      圈存億: Math.round(g.圈存億 * 100) / 100,
      借貸億: Math.round(g.借貸億 * 100) / 100,
      淨值億: Math.round(g.淨值億 * 100) / 100,
      已實現億: Math.round(g.已實現億 * 100) / 100,
      未實現億: Math.round(g.未實現億 * 100) / 100,
    }));
    console.table(rows);
    return rows;
  };

  const account = (accountId: string): ConsoleAccountDetail | null => {
    if (!ready()) return null;
    if (!ids().includes(accountId)) {
      console.warn(`G1：找不到帳戶「${accountId}」。可用 id：`, ids());
      return null;
    }
    const st = market.getAccountState(accountId);
    const held = Object.values(st.positions).filter((p) => p.quantity !== 0);
    const unrealized = held.reduce((sum, p) => sum + p.unrealizedPnl, 0);
    const summary: Record<string, number | string | null> = {
      帳戶: accountId,
      現金: st.cash,
      可用現金億: toYi(st.freeCash),
      圈存億: toYi(st.cash - st.freeCash),
      期初淨值: st.initialEquity ?? st.equity,
      淨值: st.equity,
      '報酬%':
        st.initialEquity && st.initialEquity > 0
          ? Math.round((st.equity / st.initialEquity - 1) * 1000) / 10
          : null,
      已實現損益: st.realizedPnl,
      未實現損益: unrealized,
      槓桿倍數: st.leverage,
      借貸金額: st.borrowedAmount,
      可用購買力: st.buyingPower,
      已用保證金: st.usedMargin,
      維持保證金: st.maintenanceMargin,
      維持率: st.marginRatio,
    };
    const positions: Record<string, number | string>[] = held.map((p) => ({
      代碼: p.symbol,
      方向: p.quantity > 0 ? '多' : '空',
      數量: Math.abs(p.quantity),
      均價: p.averageEntryPrice,
      現價: market.getOrderBook(p.symbol).lastPrice,
      未實現損益: p.unrealizedPnl,
      類別: p.isFutures ? '期貨' : '現貨',
      斷頭價: p.liquidationPrice ?? '-',
    }));
    console.log(`G1.account('${accountId}')（金額單位：元）`);
    console.table([summary]);
    if (positions.length > 0) {
      console.table(positions);
    } else {
      console.info('目前空手');
    }
    return { summary, positions };
  };

  const buildAccountFlowRows = (symbol?: string): ConsoleAccountFlowRow[] => {
    const metaMap = new Map<string, { name: string; group: string }>([
      [market.getDefaultPlayerId(), { name: '玩家（你）', group: 'PLAYER' }],
      ...market.getBotProfiles().map((b): [string, { name: string; group: string }] => [
        b.id,
        { name: b.name, group: b.group },
      ]),
    ]);
    return market
      .getDailyAccountFlows(symbol)
      .filter((r) => r.buyQty > 0 || r.sellQty > 0)
      .map((r) => {
        const meta = metaMap.get(r.accountId);
        return {
          代碼: r.symbol,
          帳號ID: r.accountId,
          角色: meta?.group ?? '-',
          名稱: meta?.name ?? r.accountId,
          買進: r.buyQty,
          賣出: r.sellQty,
          淨買賣超: r.netQty,
        };
      })
      .sort((a, b) =>
        symbol ? b.淨買賣超 - a.淨買賣超 : Math.abs(b.淨買賣超) - Math.abs(a.淨買賣超)
      );
  };

  const flows = (target?: string | number): ConsoleFlowRow[] | ConsoleAccountFlowRow[] => {
    if (typeof target === 'string') {
      const sym = target.trim().toUpperCase();
      const rows = buildAccountFlowRows(sym);
      console.log(`G1.flows('${sym}') — 第 ${market.getGameClock().tradingDay} 天 各帳號 ID 買賣超（依淨買超排序）`);
      console.table(rows);
      return rows;
    }

    const day = typeof target === 'number' ? target : undefined;
    const instruments = market
      .getSelectableInstruments()
      .filter((inst) => !market.isIndexSymbol(inst.symbol));
    const groupRows: ConsoleFlowRow[] = instruments.map((inst) => {
      const byGroup = new Map(
        market.getDailyInstitutionalFlow(inst.symbol, day).map((r) => [r.group, r.netQty])
      );
      return {
        代碼: inst.symbol,
        名稱: inst.name,
        單位: market.isFuturesSymbol(inst.symbol) ? '口' : '張',
        玩家: byGroup.get('PLAYER') ?? 0,
        外資: byGroup.get('FOREIGN') ?? 0,
        投信: byGroup.get('TRUST') ?? 0,
        自營商: byGroup.get('DEALER') ?? 0,
        主力: byGroup.get('WHALE') ?? 0,
        散戶: byGroup.get('RETAIL') ?? 0,
      };
    });
    const label = day !== undefined ? `第 ${day} 天` : `第 ${market.getGameClock().tradingDay} 天（今日即時）`;
    console.log(`G1.flows — ${label} 全標的六大角色淨買賣超（現貨：張／期貨：口）`);
    console.table(groupRows);

    if (day === undefined) {
      const accRows = buildAccountFlowRows();
      console.log(`G1.flows — 今日全市場各帳號 ID × 逐檔淨買賣超（依 |淨買超| 排序，抓拉漲停用）`);
      console.table(accRows);
      return accRows;
    }
    return groupRows;
  };

  const whales = (target?: string): ConsoleWhaleStateRow[] => {
    const nameMap = new Map(market.getBotProfiles().map((b) => [b.id, b.name]));
    const phaseLabel = (phase: string, dumpStage?: 'EARLY' | 'LATE'): string => {
      if (phase === 'ACCUMULATE') return '吸籌 (ACCUMULATE)';
      if (phase === 'PUMP') return '拉抬 (PUMP)';
      if (phase === 'DUMP') return dumpStage === 'LATE' ? '出貨-後期 (DUMP)' : '出貨-前期 (DUMP)';
      if (phase === 'COVER') return '回補 (COVER)';
      if (phase === 'COOLDOWN') return '冷卻 (COOLDOWN)';
      return phase;
    };

    const q = target?.trim();
    const qUpper = q?.toUpperCase();
    const raw = bot.getWhaleStatesSnapshot();
    const filtered = raw.filter((r) => {
      if (!q) return r.qty !== 0 || r.phase !== 'COOLDOWN' || (r.cooldownUntilDay ?? 0) > 0;
      return r.symbol === qUpper || r.accountId === q;
    });

    const rows: ConsoleWhaleStateRow[] = filtered
      .map((r) => ({
        代碼: r.symbol,
        帳號ID: r.accountId,
        名稱: nameMap.get(r.accountId) ?? r.accountId,
        狀態: phaseLabel(r.phase, r.dumpStage),
        目前張數: r.qty,
        目標張數: r.targetLots ?? '-',
        剩餘Tick: r.ticksLeft,
        冷卻至日: r.cooldownUntilDay ?? '-',
      }))
      .sort((a, b) => a.代碼.localeCompare(b.代碼) || Math.abs(b.目前張數) - Math.abs(a.目前張數));

    const label = q ? `篩選：${q}` : '全場運作中／持倉／冷卻中';
    console.log(`G1.whales — 第 ${market.getGameClock().tradingDay} 天 主力與對沖基金狀態（${label}）`);
    console.table(rows);
    return rows;
  };

  const help = (): void => {
    console.log(
      [
        'G1 除錯指令（只讀，不改遊戲）：',
        '  G1.assets()        全場帳戶資產表（億元；維持率＝淨值／總名目部位）',
        '  G1.groups()        按角色合計（玩家／外資／投信／自營商／主力／散戶）',
        '  G1.account(id)     單一帳戶明細＋逐檔部位（金額單位：元）',
        '  G1.flows()         今日全標的各角色彙總 ＋ 全帳號 ID 逐檔買賣超',
        "  G1.flows('1001')   指定個股今日每個帳號 ID 的買進／賣出／淨買賣超",
        '  G1.flows(2)        查詢第 2 天歷史六大角色買賣超',
        '  G1.whales()        查看各主力／對沖基金目前狀態（吸籌／拉抬／出貨／冷卻）',
        "  G1.whales('1001')  查看指定個股或帳號 ID 的主力／對沖基金狀態",
        '  G1.ids()           列出所有帳戶 id',
        '  G1.金融海嘯()      觸發金融海嘯（估值打折＋恐慌轉空＋主力倒貨）',
        '  G1.中東戰事()      觸發中東戰事（非航運利空 -0.73／航運利多 +0.65）',
        '  G1.中東停火()      結束中東戰事並觸發停火大利多（+0.95）',
        '  G1.升息循環()      啟動 60 天升息循環（提高升息機率）',
        '  G1.降息循環()      啟動 60 天降息循環（提高降息機率）',
        "  G1.央行決議(type?) 召開央行決議（可選 'HIKE_1'|'HIKE_2'|'HIKE_3'|'HOLD'|'CUT_1'|'CUT_2'|'CUT_3'）",
        "  G1.超級循環(sym?)  觸發漲價缺貨超級循環（預設隨機抽 1010/1015/1018）",
        '  G1.market / G1.bot 原始物件（進階除錯）',
      ].join('\n')
    );
  };

  const 金融海嘯 = (): void => {
    market.triggerFinancialCrisis();
    bot.panicWhales();
    console.info('金融海嘯已觸發：估值打折、全市場轉空、主力轉 DUMP');
  };
  (window as unknown as { 金融海嘯: () => void }).金融海嘯 = 金融海嘯;

  const 中東戰事 = (): void => {
    const headline = market.triggerMiddleEastWar();
    console.info(headline);
  };
  const 中東停火 = (): void => {
    const headline = market.triggerMiddleEastPeace();
    console.info(headline);
  };
  const 升息循環 = (): void => {
    const headline = market.triggerRateCycle('HIKE');
    console.info(headline);
  };
  const 降息循環 = (): void => {
    const headline = market.triggerRateCycle('CUT');
    console.info(headline);
  };
  const 央行決議 = (type?: MacroRateType): void => {
    const headline = market.triggerMacroRateDecision(type);
    console.info(headline);
  };
  const 超級循環 = (symbol?: string): void => {
    const headline = market.triggerSuperCycle(symbol);
    console.info(headline);
  };

  window.G1 = {
    get market() {
      return market;
    },
    get bot() {
      return bot;
    },
    assets,
    groups,
    account,
    flows,
    whales,
    ids,
    help,
    金融海嘯,
    中東戰事,
    中東停火,
    升息循環,
    降息循環,
    央行決議,
    超級循環,
  };
  console.info('G1 除錯指令已就緒：打 G1.help() 看用法');
}

function boot() {
  installConsoleApi();
  const canvas = document.getElementById('chart') as HTMLCanvasElement;
  const renderer = new ChartRenderer(canvas);
  const chartModal = document.getElementById('chart-modal') as HTMLDivElement;
  const chartModalCanvas = document.getElementById('chart-modal-canvas') as HTMLCanvasElement;
  const modalRenderer = new ChartRenderer(chartModalCanvas);
  const chartModalTitleEl = document.getElementById('chart-modal-title') as HTMLSpanElement;
  const chartModalQuoteEl = document.getElementById('chart-modal-quote') as HTMLSpanElement;
  let chartModalHoverX: number | null = null;
  const maVisibility = {
    showMa5: true,
    showMa20: true,
    showMa60: true,
    showMa120: true,
    showTradeMarks: true,
  };

  const startModal = document.getElementById('start-modal') as HTMLDivElement;
  const flowModal = document.getElementById('flow-modal') as HTMLDivElement;
  const flowSymbolSelect = document.getElementById('flow-symbol-select') as HTMLSelectElement;
  const flowDaySliderEl = document.getElementById('flow-day-slider') as HTMLInputElement;
  const flowDayLabelEl = document.getElementById('flow-day-label') as HTMLSpanElement;
  const flowDayPrevBtn = document.getElementById('btn-flow-day-prev') as HTMLButtonElement;
  const flowDayNextBtn = document.getElementById('btn-flow-day-next') as HTMLButtonElement;
  const flowTheadEl = document.getElementById('flow-thead') as HTMLTableSectionElement;
  const flowTbodyEl = document.getElementById('flow-tbody') as HTMLTableSectionElement;
  const brokerFlowSectionEl = document.getElementById('broker-flow-section') as HTMLDivElement;
  const brokerFlowTbodyEl = document.getElementById('broker-flow-tbody') as HTMLTableSectionElement;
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

  const overviewModal = document.getElementById('overview-modal') as HTMLDivElement;
  const overviewTbodyEl = document.getElementById('overview-tbody') as HTMLTableSectionElement;
  const overviewWrapEl = document.getElementById('overview-table-wrap') as HTMLDivElement;
  const overviewTheadRow = document.getElementById('overview-thead-row') as HTMLTableRowElement;
  type OverviewSortKey = 'symbol' | 'name' | 'price' | 'pct' | 'vol' | 'pct3d' | 'pct10d';
  let overviewSortKey: OverviewSortKey = 'symbol';
  let overviewSortDir: 'asc' | 'desc' = 'asc';

  const holdingsModal = document.getElementById('holdings-modal') as HTMLDivElement;
  const holdingsTbodyEl = document.getElementById('holdings-tbody') as HTMLTableSectionElement;
  const holdingsWrapEl = document.getElementById('holdings-table-wrap') as HTMLDivElement;
  const holdingsTheadRow = document.getElementById('holdings-thead-row') as HTMLTableRowElement;
  const holdingsTotalCostEl = document.getElementById('holdings-total-cost') as HTMLDivElement;
  const holdingsCountSubEl = document.getElementById('holdings-count-sub') as HTMLDivElement;
  const holdingsTotalValueEl = document.getElementById('holdings-total-value') as HTMLDivElement;
  const holdingsNetExposureSubEl = document.getElementById('holdings-net-exposure-sub') as HTMLDivElement;
  const holdingsTotalPnlEl = document.getElementById('holdings-total-pnl') as HTMLDivElement;
  const holdingsTotalPnlPctEl = document.getElementById('holdings-total-pnl-pct') as HTMLDivElement;
  const holdingsRealizedPnlEl = document.getElementById('holdings-realized-pnl') as HTMLDivElement;
  const holdingsAvailCashEl = document.getElementById('holdings-avail-cash') as HTMLDivElement;
  type HoldingsSortKey = 'symbol' | 'name' | 'qty' | 'avgPrice' | 'lastPrice' | 'cost' | 'marketValue' | 'unrealizedPnl' | 'pnlPct';
  let holdingsSortKey: HoldingsSortKey = 'unrealizedPnl';
  let holdingsSortDir: 'asc' | 'desc' = 'desc';

  const symbolSelect = document.getElementById('symbol-select') as HTMLSelectElement;
  const leverageSelect = document.getElementById('leverage-select') as HTMLSelectElement;
  const leverageWrapEl = document.getElementById('leverage-wrap') as HTMLDivElement;
  const qtyUnitLabelEl = document.getElementById('qty-unit-label') as HTMLSpanElement;
  const futuresMarginPreviewEl = document.getElementById('futures-margin-preview') as HTMLDivElement;

  const priceInput = document.getElementById('order-price') as HTMLInputElement;
  const qtyInput = document.getElementById('order-qty') as HTMLInputElement;
  const typeSelect = document.getElementById('order-type') as HTMLSelectElement;
  const postOnlyCheckbox = document.getElementById('post-only') as HTMLInputElement;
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
    // ETF 固定 0.1 一檔（不看台股級距），其餘照價格級距。
    priceInput.step = String(
      market.isEtfSymbol(currentSymbol) ? market.getPriceTickSize(currentSymbol) : TickSystem.getTickSize(ref, isFut)
    );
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

  const tradesModalSubtitleEl = document.getElementById('trades-modal-subtitle')!;
  const tradesModalTheadRowEl = document.getElementById('trades-modal-thead-row')!;
  const btnTradesTabTape = document.getElementById('btn-trades-tab-tape') as HTMLButtonElement;
  const btnTradesTabProfile = document.getElementById('btn-trades-tab-profile') as HTMLButtonElement;
  let tradesModalTab: 'TAPE' | 'PROFILE' = 'TAPE';

  function syncTradesTabButtons() {
    const isTape = tradesModalTab === 'TAPE';
    btnTradesTabTape.style.borderColor = isTape ? '#38bdf8' : '#2b3447';
    btnTradesTabTape.style.background = isTape ? 'rgba(56,189,248,0.2)' : '#1b2333';
    btnTradesTabTape.style.color = isTape ? '#e0f2fe' : '#94a3b8';
    btnTradesTabProfile.style.borderColor = !isTape ? '#38bdf8' : '#2b3447';
    btnTradesTabProfile.style.background = !isTape ? 'rgba(56,189,248,0.2)' : '#1b2333';
    btnTradesTabProfile.style.color = !isTape ? '#e0f2fe' : '#94a3b8';
  }

  function renderTradesModal() {
    if (!gameStarted) return;
    syncTradesTabButtons();
    if (market.isIndexSymbol(currentSymbol)) {
      tradesModalTitleEl.textContent = `🕒 ${currentSymbol} 指數無逐筆成交明細`;
      tradesModalTbodyEl.innerHTML =
        '<tr><td colspan="6" style="text-align:center;color:#8b98b8;padding:18px;">大盤與板塊指數由成分股加權計算，無個別逐筆明細</td></tr>';
      return;
    }

    const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
    if (tradesModalTab === 'PROFILE') {
      const levels = market.getDailyPriceVolumeDistribution(currentSymbol);
      const totalDayVol = levels.reduce((s, r) => s + r.totalQty, 0);
      const maxLevelVol = levels.reduce((m, r) => Math.max(m, r.totalQty), 1);
      const ob = market.getOrderBook(currentSymbol);
      const intradayPts = market.getIntradayPoints(currentSymbol);
      const openPrice = intradayPts.length > 0 ? intradayPts[0].price : null;
      tradesModalTitleEl.textContent = `📊 ${currentSymbol} 當日全天分價量表（總成交 ${totalDayVol.toLocaleString()} ${unit}）`;
      tradesModalSubtitleEl.textContent = '依成交價由高到低排列（★＝現價、開＝開盤價、紅＝外盤買、綠＝內盤賣、灰＝集合競價；點擊列可帶入價格）';
      tradesModalTheadRowEl.innerHTML =
        '<th>成交價</th><th>總量</th><th>佔比</th><th>外盤買 / 內盤賣</th><th>量能分布</th>';

      if (levels.length === 0) {
        tradesModalTbodyEl.innerHTML =
          '<tr><td colspan="5" style="text-align:center;color:#8b98b8;padding:18px;">今日尚無成交紀錄</td></tr>';
        return;
      }

      tradesModalTbodyEl.innerHTML = levels
        .map((r) => {
          const sharePct = totalDayVol > 0 ? ((r.totalQty / totalDayVol) * 100).toFixed(1) : '0.0';
          const barW = Math.max(2, (r.totalQty / maxLevelVol) * 100);
          const buyW = r.totalQty > 0 ? (r.buyQty / r.totalQty) * barW : 0;
          const sellW = r.totalQty > 0 ? (r.sellQty / r.totalQty) * barW : 0;
          const neutW = Math.max(0, barW - buyW - sellW);
          const isLast = Math.abs(r.price - ob.lastPrice) < 1e-6;
          const isOpen = openPrice !== null && Math.abs(r.price - openPrice) < 1e-6;
          const openBadge = isOpen
            ? ' <span style="display:inline-block;padding:0 4px;border-radius:3px;background:rgba(56,189,248,0.22);color:#38bdf8;font-size:11px;font-weight:700;">開</span>'
            : '';
          const priceTag = `${r.price.toFixed(2)}${isLast ? ' ★' : ''}${openBadge}`;
          return `<tr class="clickable-trade-row" data-price="${r.price}" title="點擊帶入成交價 ${r.price.toFixed(2)}">
            <td style="font-weight:${isLast ? '700' : '500'};color:${isLast ? '#fbbf24' : '#e6ebf5'};">${priceTag}</td>
            <td style="font-weight:600;">${r.totalQty.toLocaleString()} ${unit}</td>
            <td style="color:#94a3b8;">${sharePct}%</td>
            <td><span class="tick-up">${r.buyQty.toLocaleString()}</span> / <span class="tick-down">${r.sellQty.toLocaleString()}</span></td>
            <td style="min-width:160px;">
              <div style="display:flex;height:10px;width:100%;background:#0f1624;border-radius:3px;overflow:hidden;">
                <div style="width:${buyW.toFixed(1)}%;background:#ff4d4f;"></div>
                <div style="width:${sellW.toFixed(1)}%;background:#18c964;"></div>
                <div style="width:${neutW.toFixed(1)}%;background:#64748b;"></div>
              </div>
            </td>
          </tr>`;
        })
        .join('');
      return;
    }

    const trades = market.getRecentTrades(currentSymbol, 150);
    tradesModalTitleEl.textContent = `🕒 ${currentSymbol} 過去 ${trades.length} 筆逐筆成交明細（上限 150 筆）`;
    tradesModalSubtitleEl.textContent = '由新到舊排列（點擊任一成交列可快速帶入價格至下單框）';
    tradesModalTheadRowEl.innerHTML =
      '<th>時間</th><th>買價</th><th>賣價</th><th>成交價</th><th>內外盤</th><th>量能</th>';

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

  btnTradesTabTape.onclick = () => {
    tradesModalTab = 'TAPE';
    renderTradesModal();
  };
  btnTradesTabProfile.onclick = () => {
    tradesModalTab = 'PROFILE';
    renderTradesModal();
  };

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

  let newsCategoryFilter: 'ALL' | 'EARNINGS' | 'OTHER' = 'ALL';
  const newsFilterBarEl = document.getElementById('news-filter-bar') as HTMLDivElement;

  newsFilterBarEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-news-cat]');
    if (!btn) return;
    newsCategoryFilter = (btn.dataset.newsCat as 'ALL' | 'EARNINGS' | 'OTHER') ?? 'ALL';
    newsFilterBarEl.querySelectorAll<HTMLButtonElement>('button[data-news-cat]').forEach((el) => {
      el.classList.toggle('active', el === btn);
    });
    renderNewsModal();
  });

  function renderNewsModal() {
    if (!gameStarted) return;
    const allFeed = market.getNewsFeed(50);
    const feed =
      newsCategoryFilter === 'EARNINGS'
        ? allFeed.filter((item) => item.category === 'EARNINGS')
        : newsCategoryFilter === 'OTHER'
          ? allFeed.filter((item) => item.category !== 'EARNINGS')
          : allFeed;
    if (feed.length === 0) {
      newsListEl.innerHTML =
        allFeed.length === 0
          ? '<div style="color:#8b98b8;text-align:center;padding:24px;">目前尚無重大消息紀錄（將於 Day 15 迎來首次全市場月營收公布）</div>'
          : '<div style="color:#8b98b8;text-align:center;padding:24px;">此分類目前尚無消息紀錄</div>';
      return;
    }
    newsListEl.innerHTML = feed
      .map((item) => {
        const meta = CATEGORY_META[item.category] ?? { label: '快訊', bg: '#25334d' };
        return `<div class="news-card" style="border-left-color:#3b82f6;">
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:#8b98b8;margin-bottom:4px;">
            <div>
              <span class="news-badge" style="background:${meta.bg};color:#fff;margin-right:6px;">${meta.label}</span>
              <span style="color:#ffd54f;font-weight:bold;">[${item.targetLabel}]</span>
            </div>
            <div>Day ${item.day} ${item.timeLabel}</div>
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

  const THREE_INST_GROUPS = new Set(['FOREIGN', 'TRUST', 'DEALER']);

  function renderFlowModalContent() {
    if (!gameStarted) return;
    const clock = market.getGameClock();
    const isClosed = clock.session === 'CLOSED';
    const realRemSec = Math.ceil((clock.remainingRealSec * BASE_REAL_SPEED) / speed);
    const historyDays = market.getAvailableFlowDays();
    const hasPublishedDay = isClosed || historyDays.length > 0;

    if (flowSelectedDay !== null && !historyDays.includes(flowSelectedDay)) {
      flowSelectedDay = null;
    }

    const oldestAvailableDay =
      historyDays.length > 0 ? historyDays[historyDays.length - 1] : clock.tradingDay;
    const latestPublishedDay = isClosed
      ? clock.tradingDay
      : historyDays.length > 0
        ? historyDays[0]
        : clock.tradingDay;
    const minDay = Math.max(1, oldestAvailableDay);
    const maxDay = Math.max(minDay, latestPublishedDay);
    const activeDay =
      flowSelectedDay === null
        ? maxDay
        : Math.max(minDay, Math.min(maxDay, flowSelectedDay));

    flowSelectedDay = isClosed && activeDay === maxDay ? null : activeDay;

    flowTitleEl.textContent = !hasPublishedDay
      ? `📊 第 ${clock.tradingDay} 天 盤後三大法人買賣超日報`
      : isClosed && activeDay === clock.tradingDay
        ? `📊 第 ${clock.tradingDay} 天 盤後三大法人買賣超日報`
        : `📊 第 ${activeDay} 天 歷史三大法人買賣超日報`;

    flowSubtitleEl.textContent = !hasPublishedDay
      ? `目前時段：${clock.sessionLabel}（今日三大法人買賣超將於 13:30 盤後公布）`
      : isClosed && activeDay === clock.tradingDay
        ? `盤後休息結算中（剩 ${realRemSec}s 自動進入次日交易）`
        : `檢視已盤後公布之三大法人買賣超（第 ${activeDay} 天；今日盤中不即時更新）`;

    if (flowSymbolSelect.value !== flowSelectedSymbol) {
      flowSymbolSelect.value = flowSelectedSymbol;
    }
    if (flowSymbolSelect.value === '') {
      flowSelectedSymbol = INDEX_SYMBOL;
      flowSymbolSelect.value = flowSelectedSymbol;
    }

    flowDaySliderEl.min = String(minDay);
    flowDaySliderEl.max = String(maxDay);
    flowDaySliderEl.value = String(activeDay);
    flowDaySliderEl.disabled = !hasPublishedDay || minDay === maxDay;
    flowDayPrevBtn.disabled = !hasPublishedDay || activeDay <= minDay;
    flowDayNextBtn.disabled = !hasPublishedDay || activeDay >= maxDay;
    flowDayLabelEl.textContent = !hasPublishedDay
      ? `第 ${clock.tradingDay} 天（待盤後公布）`
      : isClosed && activeDay === clock.tradingDay
        ? `第 ${activeDay} 天（今日盤後）`
        : `第 ${activeDay} 天`;

    const queryDay = !hasPublishedDay
      ? -1
      : isClosed && activeDay === clock.tradingDay
        ? undefined
        : activeDay;
    const rows = market
      .getDailyInstitutionalFlow(flowSelectedSymbol, queryDay)
      .filter((r) => THREE_INST_GROUPS.has(r.group));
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

          return `<tr>
            <td style="font-weight:600;">${r.label}</td>
            <td class="c-up">${formatBillions(r.buyAmount)}</td>
            <td class="c-down">${formatBillions(r.sellAmount)}</td>
            <td class="${netCls}" style="font-weight:bold;">${netPrefix}${netBillions.toFixed(2)} 億</td>
          </tr>`;
        })
        .join('');
      brokerFlowSectionEl.style.display = 'none';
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

          return `<tr>
            <td style="font-weight:600;">${r.label}</td>
            <td class="c-up">${r.buyQty.toLocaleString()} ${unit}</td>
            <td>${buyAvgText}</td>
            <td class="c-down">${r.sellQty.toLocaleString()} ${unit}</td>
            <td>${sellAvgText}</td>
            <td class="${netCls}" style="font-weight:bold;">${netPrefix}${r.netQty.toLocaleString()} ${unit}</td>
          </tr>`;
        })
        .join('');

      if (market.isFuturesSymbol(flowSelectedSymbol)) {
        brokerFlowSectionEl.style.display = 'none';
      } else {
        const brokerRows = market.getDailyBrokerFlows(flowSelectedSymbol, queryDay);
        const topBuyBrokers = brokerRows.filter((r) => r.netQty > 0).slice(0, 3);
        const topSellBrokers = brokerRows
          .filter((r) => r.netQty < 0)
          .sort((a, b) => a.netQty - b.netQty)
          .slice(0, 3);
        brokerFlowSectionEl.style.display = 'block';
        brokerFlowTbodyEl.innerHTML = [0, 1, 2]
          .map((idx) => {
            const b = topBuyBrokers[idx];
            const s = topSellBrokers[idx];
            const bName = b
              ? `${b.name} <span style="font-size:11px;color:${b.region === 'FOREIGN' ? '#f59e0b' : '#60a5fa'};">(${b.region === 'FOREIGN' ? '外' : '內'})</span>`
              : '<span style="color:#64748b;">-</span>';
            const bNet = b ? `+${b.netQty.toLocaleString()} 張` : '-';
            const bAvg = b && b.buyQty > 0 ? b.avgBuyPrice.toFixed(2) : '-';
            const sName = s
              ? `${s.name} <span style="font-size:11px;color:${s.region === 'FOREIGN' ? '#f59e0b' : '#60a5fa'};">(${s.region === 'FOREIGN' ? '外' : '內'})</span>`
              : '<span style="color:#64748b;">-</span>';
            const sNet = s ? `${s.netQty.toLocaleString()} 張` : '-';
            const sAvg = s && s.sellQty > 0 ? s.avgSellPrice.toFixed(2) : '-';

            return `<tr>
              <td style="color:#8b98b8;">#${idx + 1}</td>
              <td style="font-weight:600;">${bName}</td>
              <td class="${b ? 'c-up' : 'c-flat'}" style="font-weight:bold;">${bNet}</td>
              <td>${bAvg}</td>
              <td style="font-weight:600;">${sName}</td>
              <td class="${s ? 'c-down' : 'c-flat'}" style="font-weight:bold;">${sNet}</td>
              <td>${sAvg}</td>
            </tr>`;
          })
          .join('');
      }
    }
  }

  function openFlowModal(defaultSym?: string, isAuto = false) {
    if (!gameStarted) return;
    flowSelectedSymbol = defaultSym ?? currentSymbol;
    flowOpenedByAuto = isAuto;
    renderFlowModalContent();
    flowModal.style.display = 'flex';
  }

  flowSymbolSelect.onchange = () => {
    flowSelectedSymbol = flowSymbolSelect.value || INDEX_SYMBOL;
    renderFlowModalContent();
  };

  flowDaySliderEl.oninput = () => {
    if (!gameStarted) return;
    const picked = Number(flowDaySliderEl.value);
    const maxDay = Number(flowDaySliderEl.max);
    const isClosed = market.getGameClock().session === 'CLOSED';
    flowSelectedDay = isClosed && picked >= maxDay ? null : picked;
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
    const isClosed = market.getGameClock().session === 'CLOSED';
    if (cur < maxDay) {
      const next = cur + 1;
      flowSelectedDay = isClosed && next >= maxDay ? null : next;
      renderFlowModalContent();
    }
  };

  document.getElementById('btn-open-flow')!.onclick = () => openFlowModal(undefined, false);
  document.getElementById('btn-flow-close')!.onclick = () => {
    flowOpenedByAuto = false;
    flowModal.style.display = 'none';
  };

  function bindChartInteractions(
    targetCanvas: HTMLCanvasElement,
    setHoverX: (x: number | null) => void
  ): void {
    const updatePointer = (clientX: number) => {
      const rect = targetCanvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const scaleX = targetCanvas.width / rect.width;
      setHoverX((clientX - rect.left) * scaleX);
    };

    let isDragging = false;
    let dragStartX = 0;
    let dragStartPan = 0;

    targetCanvas.addEventListener('mousemove', (e) => {
      updatePointer(e.clientX);
      if (isDragging && currentViewMode !== 'INTRADAY') {
        const rect = targetCanvas.getBoundingClientRect();
        if (rect.width > 0) {
          const plotW = Math.max(100, targetCanvas.width - 68);
          const dxCanvas = (e.clientX - dragStartX) * (targetCanvas.width / rect.width);
          const barSlot = plotW / Math.max(chartVisibleCount, 10);
          const deltaBars = Math.round(dxCanvas / barSlot);
          const maxPan = Math.max(0, market.getCandles(currentSymbol, 360, currentViewMode).length - chartVisibleCount);
          chartPanOffset = Math.max(0, Math.min(maxPan, dragStartPan + deltaBars));
        }
      }
    });
    targetCanvas.addEventListener('mousedown', (e) => {
      updatePointer(e.clientX);
      if (e.button === 0 && currentViewMode !== 'INTRADAY') {
        isDragging = true;
        dragStartX = e.clientX;
        dragStartPan = chartPanOffset;
      }
    });
    window.addEventListener('mouseup', () => {
      isDragging = false;
    });
    targetCanvas.addEventListener('mouseleave', () => {
      setHoverX(null);
    });
    targetCanvas.addEventListener(
      'wheel',
      (e) => {
        if (currentViewMode === 'INTRADAY') return;
        e.preventDefault();
        const totalAvail = market.getCandles(currentSymbol, 360, currentViewMode).length;
        const minCount = 10;
        const maxCount = Math.max(minCount, Math.min(240, totalAvail || 240));
        const effectiveOld = Math.min(chartVisibleCount, maxCount);
        const step = Math.max(2, Math.round(effectiveOld * 0.16));
        const nextCount =
          e.deltaY < 0
            ? Math.max(minCount, effectiveOld - step)
            : Math.min(maxCount, effectiveOld + step);
        if (nextCount === chartVisibleCount && nextCount === effectiveOld) return;

        // 若已往左平移查看歷史，依游標相對位置保持錨點比例；靠右最新時維持貼齊右側
        if (chartPanOffset > 0) {
          const rect = targetCanvas.getBoundingClientRect();
          const plotW = Math.max(100, targetCanvas.width - 68);
          const pointerX = rect.width > 0 ? (e.clientX - rect.left) * (targetCanvas.width / rect.width) : plotW;
          const rightRatio = Math.max(0, Math.min(1, 1 - pointerX / plotW));
          const deltaCount = effectiveOld - nextCount;
          const maxPan = Math.max(0, totalAvail - nextCount);
          chartPanOffset = Math.max(0, Math.min(maxPan, Math.round(chartPanOffset + deltaCount * rightRatio)));
        }
        chartVisibleCount = nextCount;
      },
      { passive: false }
    );
    targetCanvas.addEventListener('dblclick', () => {
      if (currentViewMode === 'INTRADAY') return;
      chartVisibleCount = 100;
      chartPanOffset = 0;
    });
    targetCanvas.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length > 0) updatePointer(e.touches[0].clientX);
      },
      { passive: true }
    );
    targetCanvas.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length > 0) updatePointer(e.touches[0].clientX);
      },
      { passive: true }
    );
  }

  bindChartInteractions(canvas, (x) => {
    chartHoverX = x;
  });
  bindChartInteractions(chartModalCanvas, (x) => {
    chartModalHoverX = x;
  });

  function syncChartModalCanvasSize(): void {
    const rect = chartModalCanvas.getBoundingClientRect();
    if (rect.width > 200 && rect.height > 150) {
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (chartModalCanvas.width !== nextW || chartModalCanvas.height !== nextH) {
        chartModalCanvas.width = nextW;
        chartModalCanvas.height = nextH;
      }
    }
  }

  function openChartModal(): void {
    if (!gameStarted) return;
    chartModal.style.display = 'flex';
    syncChartModalCanvasSize();
  }

  function closeChartModal(): void {
    chartModal.style.display = 'none';
    chartModalHoverX = null;
  }

  function handleMaToggleClick(e: Event): void {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-ma]');
    if (!btn) return;
    const key = btn.dataset.ma as keyof typeof maVisibility | undefined;
    if (!key || !(key in maVisibility)) return;
    maVisibility[key] = !maVisibility[key];
    document.querySelectorAll<HTMLButtonElement>(`button[data-ma="${key}"]`).forEach((el) => {
      el.classList.toggle('active', maVisibility[key]);
    });
  }

  document.getElementById('ma-toggle-group')!.addEventListener('click', handleMaToggleClick);
  document.getElementById('chart-modal-ma-group')!.addEventListener('click', handleMaToggleClick);

  document.getElementById('btn-chart-expand')!.onclick = () => {
    if (chartModal.style.display === 'flex') {
      closeChartModal();
    } else {
      openChartModal();
    }
  };
  document.getElementById('btn-chart-close')!.onclick = closeChartModal;
  chartModal.addEventListener('click', (e) => {
    if (e.target === chartModal) closeChartModal();
  });
  window.addEventListener('resize', () => {
    if (chartModal.style.display === 'flex') {
      syncChartModalCanvasSize();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (!gameStarted) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      if (chartModal.style.display === 'flex') closeChartModal();
      else openChartModal();
    } else if (e.key === 'Escape' && chartModal.style.display === 'flex') {
      closeChartModal();
    }
  });

  function persistNow() {
    if (!gameStarted) return;
    SaveManager.save(market, bot?.exportPhases());
  }

  function buildGroupedSymbolOptions(): string {
    const instruments = market.getSelectableInstruments();
    const futures = instruments.find((i) => i.isFutures);
    const taiex = instruments.find((i) => i.symbol === INDEX_SYMBOL);
    const sectorIndices = instruments.filter((i) => i.isSectorIndex);
    const stocks = instruments.filter((i) => !i.isIndex && !i.isFutures && !i.isEtf);
    const etfs = instruments.filter((i) => i.isEtf);

    const futuresOpt = futures
      ? `<optgroup label="指數期貨（一點100元 / 保證金10%）"><option value="${futures.symbol}">${futures.symbol} ${futures.name}</option></optgroup>`
      : '';

    const marketOpt = taiex
      ? `<optgroup label="大盤指數"><option value="${taiex.symbol}">${taiex.symbol} ${taiex.name}</option></optgroup>`
      : '';

    const sectorOpts = `<optgroup label="六大板塊指數">${sectorIndices
      .map((s) => `<option value="${s.symbol}">${s.symbol} ${s.name}</option>`)
      .join('')}</optgroup>`;

    const stockOpts = `<optgroup label="個股標的">${stocks
      .map((s) => {
        const tag = s.sector ? `[${SECTOR_SHORT_NAME[s.sector]}] ` : '';
        return `<option value="${s.symbol}">${s.symbol} ${tag}${s.name}</option>`;
      })
      .join('')}</optgroup>`;

    const etfOpts =
      etfs.length > 0
        ? `<optgroup label="大盤 ETF（原型／槓桿）">${etfs
            .map((s) => {
              const lev = s.etfLeverage === 3 ? '正3倍' : '原型';
              return `<option value="${s.symbol}">${s.symbol} [ETF·${lev}] ${s.name}</option>`;
            })
            .join('')}</optgroup>`
        : '';

    return `${futuresOpt}${marketOpt}${sectorOpts}${stockOpts}${etfOpts}`;
  }

  function buildFlowSymbolOptions(): string {
    const instruments = market.getSelectableInstruments();
    const futures = instruments.filter((i) => i.isFutures);
    const taiex = instruments.find((i) => i.symbol === INDEX_SYMBOL);
    const sectorIndices = instruments.filter((i) => i.isSectorIndex);
    const stocks = instruments.filter((i) => !i.isIndex && !i.isFutures && !i.isEtf);
    const etfs = instruments.filter((i) => i.isEtf);

    const groups: string[] = [];

    if (futures.length > 0) {
      groups.push(
        `<optgroup label="指數期貨">${futures
          .map((f) => `<option value="${f.symbol}">${f.symbol} ${f.name}</option>`)
          .join('')}</optgroup>`
      );
    }

    if (taiex) {
      groups.push(
        `<optgroup label="大盤"><option value="${taiex.symbol}">${taiex.name}（全市場總計）</option></optgroup>`
      );
    }

    if (sectorIndices.length > 0) {
      groups.push(
        `<optgroup label="六大板塊">${sectorIndices
          .map((s) => `<option value="${s.symbol}">${s.name.replace('指數', '板塊')}</option>`)
          .join('')}</optgroup>`
      );
    }

    if (stocks.length > 0) {
      groups.push(
        `<optgroup label="個股">${stocks
          .map((s) => {
            const tag = s.sector ? `[${SECTOR_SHORT_NAME[s.sector]}] ` : '';
            return `<option value="${s.symbol}">${s.symbol} ${tag}${s.name}</option>`;
          })
          .join('')}</optgroup>`
      );
    }

    if (etfs.length > 0) {
      groups.push(
        `<optgroup label="指數 ETF">${etfs
          .map((s) => {
            const lev = s.etfLeverage === 3 ? '正3倍' : '原型';
            return `<option value="${s.symbol}">${s.symbol} [${lev}] ${s.name}</option>`;
          })
          .join('')}</optgroup>`
      );
    }

    return groups.join('');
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

    flowSymbolSelect.innerHTML = buildFlowSymbolOptions();
    flowSymbolSelect.value = flowSelectedSymbol;
    if (flowSymbolSelect.value !== flowSelectedSymbol) {
      flowSelectedSymbol = INDEX_SYMBOL;
      flowSymbolSelect.value = flowSelectedSymbol;
    }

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

  function applyTimeframeSelection(tf: ChartViewMode): void {
    currentViewMode = tf;
    chartPanOffset = 0;
    document.querySelectorAll<HTMLButtonElement>('#tf-group .btn-tf, #chart-modal-tf-group .btn-tf').forEach((el) => {
      el.classList.toggle('active', el.dataset.tf === tf);
    });
  }

  document.getElementById('tf-group')!.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tf]');
    if (!btn) return;
    applyTimeframeSelection(btn.dataset.tf as ChartViewMode);
  };
  document.getElementById('chart-modal-tf-group')!.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tf]');
    if (!btn) return;
    applyTimeframeSelection(btn.dataset.tf as ChartViewMode);
  };

  document.getElementById('speed-group')!.onmousedown = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
    if (!btn) return;
    const nextSpeed = Number(btn.dataset.speed);
    if (!Number.isFinite(nextSpeed) || nextSpeed <= 0) return;
    speed = nextSpeed;
    pendingSteps = 0;
    syncSpeedButtons();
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

  async function sendOrder(side: OrderSide, overrideType?: OrderType) {
    if (!gameStarted) return;
    const now = Date.now();
    if (now - lastOrderTime < 250) return;
    lastOrderTime = now;

    try {
      const type = overrideType ?? (typeSelect.value as OrderType);
      const price = Number(priceInput.value);
      const qty = Number(qtyInput.value);

      const placed = await market.placeOrder({
        accountId: market.getDefaultPlayerId(),
        symbol: currentSymbol,
        side,
        type,
        price: type === 'MARKET' ? undefined : price,
        quantity: qty,
        traderTier: 'RETAIL',
        displayQuantity: type === 'ICEBERG' ? Math.max(1, Math.floor(qty / 3)) : undefined,
        isPostOnly: postOnlyCheckbox.checked,
      });

      if (type === 'STOP' && placed.status === 'OPEN') {
        prevStopOrderIds.add(placed.id);
      }
      msgEl.textContent = '';
      persistNow();
    } catch (err) {
      msgEl.textContent = (err as Error).message;
    }
  }

  document.getElementById('btn-buy')!.onclick = () => void sendOrder('BUY');
  document.getElementById('btn-sell')!.onclick = () => void sendOrder('SELL');
  document.getElementById('btn-mkt-buy')!.onclick = () => void sendOrder('BUY', 'MARKET');
  document.getElementById('btn-mkt-sell')!.onclick = () => void sendOrder('SELL', 'MARKET');

  document.getElementById('btn-close-all')!.onclick = async () => {
    if (!gameStarted) return;
    try {
      const closed = await market.closePositionMarket(currentSymbol);
      const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
      msgEl.textContent = `⚡ 已市價全平 ${currentSymbol} 共 ${closed.toLocaleString()} ${unit}`;
      persistNow();
    } catch (err) {
      msgEl.textContent = (err as Error).message;
    }
  };

  document.getElementById('btn-reverse')!.onclick = async () => {
    if (!gameStarted) return;
    try {
      const res = await market.reversePositionMarket(currentSymbol);
      const unit = market.isFuturesSymbol(currentSymbol) ? '口' : '張';
      msgEl.textContent = `🔄 一鍵反手完成：平倉 ${res.closedQty.toLocaleString()} ${unit}，反向建立 ${res.openedReverseQty.toLocaleString()} ${unit}`;
      persistNow();
    } catch (err) {
      msgEl.textContent = (err as Error).message;
    }
  };

  document.getElementById('open-orders')!.onmousedown = (e) => {
    if (!gameStarted) return;
    const btn = (e.target as HTMLElement).closest('button[data-id]');
    if (!btn) return;
    const orderId = btn.getAttribute('data-id');
    if (orderId) {
      prevStopOrderIds.delete(orderId);
      void market.cancelOrder(orderId).then(() => persistNow());
      btn.remove();
    }
  };

  function renderOverviewModal() {
    if (!gameStarted) return;
    const clock = market.getGameClock();
    const historyDays = market.getAvailableFlowDays();
    const prevDay = historyDays.length > 0 ? historyDays[0] : null;

    const calcMultiDayPct = (sym: string, currPx: number, days: number, sref: number): number | null => {
      if (currPx <= 0) return null;
      const candles = market.getCandles(sym, days + 3, '1D');
      if (candles.length === 0) {
        return sref > 0 ? ((currPx - sref) / sref) * 100 : null;
      }
      const hasTodayCandle = candles.length >= clock.tradingDay || clock.session !== 'PRE_OPEN';
      const completedCount = hasTodayCandle ? candles.length - 1 : candles.length;
      const baseIdx = completedCount - days;
      const basePrice =
        baseIdx >= 0 ? candles[baseIdx].close : candles[0].open > 0 ? candles[0].open : sref;
      return basePrice > 0 ? ((currPx - basePrice) / basePrice) * 100 : null;
    };
    const fmtPctCell = (v: number | null): string => {
      if (v === null || !Number.isFinite(v)) return '<span class="c-flat">-</span>';
      const cls = v > 0.005 ? 'c-up' : v < -0.005 ? 'c-down' : 'c-flat';
      const sign = v > 0 ? '+' : '';
      return `<span class="${cls}">${sign}${v.toFixed(2)}%</span>`;
    };
    const renderChipCell = (sym: string): string => {
      if (prevDay === null) {
        return '<span class="c-flat">中立</span>';
      }
      const flows = market.getDailyInstitutionalFlow(sym, prevDay);
      const totalTurnover = flows.reduce((sum, r) => sum + r.buyAmount, 0);
      if (totalTurnover <= 0) {
        return '<span class="c-flat">中立</span>';
      }
      const instWhaleNet = flows
        .filter((r) => r.group === 'FOREIGN' || r.group === 'TRUST' || r.group === 'DEALER' || r.group === 'WHALE')
        .reduce((sum, r) => sum + r.netAmount, 0);
      const conc = instWhaleNet / totalTurnover;
      const tip = `第 ${prevDay} 天集中度 ${(conc * 100).toFixed(1)}%`;
      if (conc > 0.1) return `<span class="c-up" style="font-weight:bold;" title="${tip}">大買</span>`;
      if (conc < -0.1) return `<span class="c-down" style="font-weight:bold;" title="${tip}">大賣</span>`;
      return `<span class="c-flat" title="${tip}">中立</span>`;
    };

    const list = market.getRegisteredSymbols().filter((s) => !s.isFutures);
    const savedScrollTop = overviewWrapEl.scrollTop;
    const rows = list.map((s) => {
      const sob = market.getOrderBook(s.symbol);
      const sref = market.getRefPrice(s.symbol);
      const { activePrice: sActive, isLimitUp: sUp, isLimitDown: sDown } = resolveQuoteLamp(sob);
      const spct = sref > 0 ? ((sActive - sref) / sref) * 100 : 0;
      const vol = market.getDailyInstitutionalFlow(s.symbol).reduce((sum, r) => sum + r.buyQty, 0);
      const pct3d = calcMultiDayPct(s.symbol, sActive, 3, sref);
      const pct10d = calcMultiDayPct(s.symbol, sActive, 10, sref);
      return {
        symbol: s.symbol,
        name: s.name,
        price: sActive,
        pct: spct,
        vol,
        pct3d,
        pct10d,
        isLimitUp: sUp,
        isLimitDown: sDown,
      };
    });

    const dirMul = overviewSortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (overviewSortKey === 'symbol') return a.symbol.localeCompare(b.symbol) * dirMul;
      if (overviewSortKey === 'name') return a.name.localeCompare(b.name, 'zh-Hant') * dirMul;
      const av = a[overviewSortKey];
      const bv = b[overviewSortKey];
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av - bv) * dirMul;
    });

    overviewTbodyEl.innerHTML = rows
      .map((r) => {
        const priceCls = r.pct > 0.005 ? 'c-up' : r.pct < -0.005 ? 'c-down' : 'c-flat';
        const lampCls = r.isLimitUp ? 'overview-limit-up' : r.isLimitDown ? 'overview-limit-down' : '';
        return `<tr class="clickable-overview-row" data-switch-symbol="${r.symbol}">
          <td class="${lampCls}">${r.symbol}</td>
          <td class="${lampCls}">${r.name}</td>
          <td class="${priceCls} ${lampCls}">${r.price.toFixed(2)}</td>
          <td class="${lampCls}">${fmtPctCell(r.pct)}</td>
          <td class="${lampCls}">${r.vol.toLocaleString()} 張</td>
          <td class="${lampCls}">${fmtPctCell(r.pct3d)}</td>
          <td class="${lampCls}">${fmtPctCell(r.pct10d)}</td>
          <td>${renderChipCell(r.symbol)}</td>
        </tr>`;
      })
      .join('');
    overviewWrapEl.scrollTop = savedScrollTop;
  }

  overviewTheadRow.onclick = (e) => {
    const th = (e.target as HTMLElement).closest('th[data-sort-key]') as HTMLElement | null;
    if (!th) return;
    const key = th.dataset.sortKey as OverviewSortKey;
    if (overviewSortKey === key) {
      overviewSortDir = overviewSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      overviewSortKey = key;
      overviewSortDir = key === 'symbol' || key === 'name' ? 'asc' : 'desc';
    }
    overviewTheadRow.querySelectorAll('th[data-sort-key]').forEach((el) => {
      const ind = el.querySelector('.sort-ind');
      if (ind) {
        ind.textContent = (el as HTMLElement).dataset.sortKey === overviewSortKey
          ? overviewSortDir === 'asc' ? '▲' : '▼'
          : '';
      }
    });
    renderOverviewModal();
  };

  document.getElementById('btn-open-overview')!.onclick = () => {
    if (!gameStarted) return;
    renderOverviewModal();
    overviewModal.style.display = 'flex';
  };
  document.getElementById('btn-overview-close')!.onclick = () => {
    overviewModal.style.display = 'none';
  };
  overviewTbodyEl.onmousedown = (e) => {
    if (!gameStarted) return;
    const row = (e.target as HTMLElement).closest('tr[data-switch-symbol]');
    const sym = row?.getAttribute('data-switch-symbol');
    if (sym) {
      overviewModal.style.display = 'none';
      symbolSelect.value = sym;
      symbolSelect.onchange?.(new Event('change'));
    }
  };

  function renderHoldingsModal() {
    if (!gameStarted) return;
    const acc = market.getAccountState();
    const symbolMap = new Map(market.getRegisteredSymbols().map((s) => [s.symbol, s]));
    const savedScrollTop = holdingsWrapEl.scrollTop;

    const fmtSignedDollar = (val: number): string => {
      const rounded = Math.round(val);
      const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : '';
      return `${sign}$${Math.abs(rounded).toLocaleString()}`;
    };
    const fmtDollar = (val: number): string => `$${Math.round(val).toLocaleString()}`;

    const rows = Object.entries(acc.positions)
      .filter(([, pos]) => pos.quantity !== 0)
      .map(([symbol, pos]) => {
        const meta = symbolMap.get(symbol);
        const isFutures = Boolean(meta?.isFutures);
        const mult = isFutures ? FUTURES_MULTIPLIER : 1000;
        const absQty = Math.abs(pos.quantity);
        const lastPrice = market.getOrderBook(symbol).lastPrice || pos.averageEntryPrice;
        const cost = pos.averageEntryPrice * absQty * mult;
        const marketValue = lastPrice * absQty * mult;
        const unrealizedPnl = pos.unrealizedPnl;
        const pnlPct = cost > 0 ? (unrealizedPnl / cost) * 100 : 0;
        return {
          symbol,
          name: meta?.name ?? symbol,
          isFutures,
          qty: pos.quantity,
          absQty,
          avgPrice: pos.averageEntryPrice,
          lastPrice,
          cost,
          marketValue,
          unrealizedPnl,
          pnlPct,
        };
      });

    const totalCost = rows.reduce((sum, r) => sum + r.cost, 0);
    const totalValue = rows.reduce((sum, r) => sum + r.marketValue, 0);
    const totalUnrealized = rows.reduce((sum, r) => sum + r.unrealizedPnl, 0);
    const totalPnlPct = totalCost > 0 ? (totalUnrealized / totalCost) * 100 : 0;
    const longCount = rows.filter((r) => r.qty > 0).length;
    const shortCount = rows.filter((r) => r.qty < 0).length;

    holdingsTotalCostEl.textContent = fmtDollar(totalCost);
    holdingsCountSubEl.textContent = `${rows.length} 檔庫存（多 ${longCount} / 空 ${shortCount}）`;
    holdingsTotalValueEl.textContent = fmtDollar(totalValue);
    holdingsNetExposureSubEl.textContent = `總淨值 ${fmtDollar(acc.equity)}`;

    const pnlCls = totalUnrealized > 0.5 ? 'c-up' : totalUnrealized < -0.5 ? 'c-down' : 'c-flat';
    holdingsTotalPnlEl.className = `perf-card-val ${pnlCls}`;
    holdingsTotalPnlEl.textContent = fmtSignedDollar(totalUnrealized);
    holdingsTotalPnlPctEl.className = `perf-card-sub ${pnlCls}`;
    holdingsTotalPnlPctEl.textContent = `${totalPnlPct > 0 ? '+' : ''}${totalPnlPct.toFixed(2)}%`;

    const realCls = acc.realizedPnl > 0.5 ? 'c-up' : acc.realizedPnl < -0.5 ? 'c-down' : 'c-flat';
    holdingsRealizedPnlEl.className = `perf-card-val ${realCls}`;
    holdingsRealizedPnlEl.textContent = fmtSignedDollar(acc.realizedPnl);
    holdingsAvailCashEl.textContent = `可用: ${fmtDollar(acc.freeCash)}`;

    const dirMul = holdingsSortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (holdingsSortKey === 'symbol') return a.symbol.localeCompare(b.symbol) * dirMul;
      if (holdingsSortKey === 'name') return a.name.localeCompare(b.name, 'zh-Hant') * dirMul;
      return (a[holdingsSortKey] - b[holdingsSortKey]) * dirMul;
    });

    if (rows.length === 0) {
      holdingsTbodyEl.innerHTML =
        '<tr><td colspan="9" style="text-align:center;color:#7c88a6;padding:24px;">目前空手無庫存部位</td></tr>';
    } else {
      holdingsTbodyEl.innerHTML = rows
        .map((r) => {
          const unit = r.isFutures ? '口' : '張';
          const dirTag =
            r.qty > 0
              ? '<span class="c-up" style="font-size:11px;margin-left:4px;">多</span>'
              : '<span class="c-down" style="font-size:11px;margin-left:4px;">空</span>';
          const rowCls = r.unrealizedPnl > 0.5 ? 'c-up' : r.unrealizedPnl < -0.5 ? 'c-down' : 'c-flat';
          const pctSign = r.pnlPct > 0 ? '+' : '';
          return `<tr class="clickable-overview-row" data-switch-symbol="${r.symbol}">
            <td>${r.symbol}</td>
            <td>${r.name}${dirTag}</td>
            <td>${r.absQty.toLocaleString()} ${unit}</td>
            <td>${r.avgPrice.toFixed(2)}</td>
            <td>${r.lastPrice.toFixed(2)}</td>
            <td>${fmtDollar(r.cost)}</td>
            <td>${fmtDollar(r.marketValue)}</td>
            <td class="${rowCls}" style="font-weight:bold;">${fmtSignedDollar(r.unrealizedPnl)}</td>
            <td class="${rowCls}" style="font-weight:bold;">${pctSign}${r.pnlPct.toFixed(2)}%</td>
          </tr>`;
        })
        .join('');
    }
    holdingsWrapEl.scrollTop = savedScrollTop;
  }

  holdingsTheadRow.onclick = (e) => {
    const th = (e.target as HTMLElement).closest('th[data-sort-key]') as HTMLElement | null;
    if (!th) return;
    const key = th.dataset.sortKey as HoldingsSortKey;
    if (holdingsSortKey === key) {
      holdingsSortDir = holdingsSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      holdingsSortKey = key;
      holdingsSortDir = key === 'symbol' || key === 'name' ? 'asc' : 'desc';
    }
    holdingsTheadRow.querySelectorAll('th[data-sort-key]').forEach((el) => {
      const ind = el.querySelector('.sort-ind');
      if (ind) {
        ind.textContent = (el as HTMLElement).dataset.sortKey === holdingsSortKey
          ? holdingsSortDir === 'asc' ? '▲' : '▼'
          : '';
      }
    });
    renderHoldingsModal();
  };

  document.getElementById('btn-open-holdings')!.onclick = () => {
    if (!gameStarted) return;
    renderHoldingsModal();
    holdingsModal.style.display = 'flex';
  };
  document.getElementById('btn-holdings-close')!.onclick = () => {
    holdingsModal.style.display = 'none';
  };
  holdingsModal.onclick = (e) => {
    if (e.target === holdingsModal) {
      holdingsModal.style.display = 'none';
    }
  };
  holdingsTbodyEl.onmousedown = (e) => {
    if (!gameStarted) return;
    const row = (e.target as HTMLElement).closest('tr[data-switch-symbol]');
    const sym = row?.getAttribute('data-switch-symbol');
    if (sym) {
      holdingsModal.style.display = 'none';
      symbolSelect.value = sym;
      symbolSelect.onchange?.(new Event('change'));
    }
  };

  function handleStepEvents(events: SimulationStepEvent[]) {
    if (events.length === 0) return;

    for (const ev of events) {
      if (ev.session === 'PRE_OPEN') {
        prevStopOrderIds.clear();
        if (flowOpenedByAuto) {
          flowModal.style.display = 'none';
          flowOpenedByAuto = false;
        }
      } else if (ev.session === 'CLOSED') {
        if (speed <= DEFAULT_SPEED) {
          openFlowModal(INDEX_SYMBOL, true);
        }
      }
    }

    const lastEvent = events[events.length - 1];
    msgEl.textContent = lastEvent.text;
  }

  async function runStepsWithinBudget() {
    if (isStepping || pendingSteps < 1) return;
    isStepping = true;

    const budgetStart = performance.now();
    const collectedEvents: SimulationStepEvent[] = [];
    const tickInterval = BOT_TICK_EVERY[speed] ?? 1;

    try {
      while (pendingSteps >= 1 && performance.now() - budgetStart < FRAME_BUDGET_MS) {
        pendingSteps -= 1;
        stepCounter += 1;

        const { events } = market.stepSimulation(STEP_SEC);
        if (events.length > 0) {
          collectedEvents.push(...events);
        }

        if (stepCounter % tickInterval === 0) {
          await bot.tick();
        }

        const forced = await market.triggerLiquidationCheck();
        if (forced.length > 0) {
          const playerId = market.getDefaultPlayerId();
          const playerForced = forced.filter((o) => o.accountId === playerId);
          const clock = market.getGameClock();

          if (playerForced.length > 0) {
            const uniqueSyms = Array.from(new Set(playerForced.map((o) => o.symbol)));
            const closedSyms = uniqueSyms.join(', ');
            const hasFutures = uniqueSyms.some((sym) => market.isFuturesSymbol(sym));
            const hasSpotOrEtf = uniqueSyms.some((sym) => !market.isFuturesSymbol(sym));
            const reasonText =
              hasFutures && !hasSpotOrEtf
                ? '保證金跌破維持門檻（期貨剩餘 < 30%）'
                : !hasFutures && hasSpotOrEtf
                  ? '整戶維持率跌破門檻（維持率 < 5%）'
                  : '整戶維持率／期貨保證金跌破門檻';
            collectedEvents.push({
              text: `⚠️ ${reasonText}，已觸發 ${closedSyms} 斷頭強制平倉！`,
              session: clock.session,
              tradingDay: clock.tradingDay,
            });
          }
        }

        market.recordPlayerDrawdownSnapshot();
      }
    } finally {
      isStepping = false;
    }

    handleStepEvents(collectedEvents);
  }

  let lastFrameTime = performance.now();
  let lastRenderTime = 0;
  const RENDER_INTERVAL_MS = 100;

  function renderLoop(now: number) {
    requestAnimationFrame(renderLoop);
    if (!gameStarted) return;

    const realDeltaSec = Math.max(0, (now - lastFrameTime) / 1000);
    lastFrameTime = now;

    // 30x 等同原本遊戲預設節奏（每秒 2 步），1x 為現實 1:1
    const effectiveMultiplier = speed / BASE_REAL_SPEED;
    pendingSteps = Math.min(
      MAX_PENDING_STEPS,
      pendingSteps + (realDeltaSec * effectiveMultiplier) / STEP_SEC
    );

    if (!isStepping && pendingSteps >= 1) {
      void runStepsWithinBudget();
    }

    if (now - lastRenderTime < RENDER_INTERVAL_MS) return;
    lastRenderTime = now;

    if (flowModal.style.display === 'flex' && market.getGameClock().session === 'CLOSED') {
      renderFlowModalContent();
    }
    if (newsModal.style.display === 'flex') {
      renderNewsModal();
    }
    if (perfModal.style.display === 'flex') {
      renderPerfModal(false);
    }
    if (tradesModal.style.display === 'flex') {
      renderTradesModal();
    }
    if (overviewModal.style.display === 'flex') {
      renderOverviewModal();
    }
    if (holdingsModal.style.display === 'flex') {
      renderHoldingsModal();
    }

    const latestNews = market.getNewsFeed(1)[0];
    if (latestNews) {
      const meta = CATEGORY_META[latestNews.category] ?? { label: '快訊', bg: '#25334d' };
      newsTickerBadgeEl.textContent = `Day ${latestNews.day} ${meta.label}`;
      newsTickerBadgeEl.style.background = meta.bg;
      newsTickerBadgeEl.style.color = '#ffffff';
      newsTickerTextEl.textContent = latestNews.headline;
      newsTickerEl.classList.remove('breaking-bull', 'breaking-bear');
    }

    const clock = market.getGameClock();
    const realRemSec = Math.ceil((clock.remainingRealSec * BASE_REAL_SPEED) / speed);
    document.getElementById('clock-bar')!.textContent =
      `${clock.formattedTime} [${clock.sessionLabel}｜剩 ${realRemSec}s]`;

    if (clock.session === 'TRADING' && prevStopOrderIds.size > 0) {
      const activeStopIds = new Set(
        market
          .getOpenOrders()
          .filter((o) => o.type === 'STOP')
          .map((o) => o.id)
      );
      for (const id of prevStopOrderIds) {
        if (!activeStopIds.has(id)) {
          prevStopOrderIds.delete(id);
          msgEl.textContent = '⚡ 觸價單（STOP）已觸發（轉市價撮合，或因保證金／部位變動自動撤單）';
        }
      }
    }

    const isIndex = market.isIndexSymbol(currentSymbol);
    const isSectorIdx = market.isSectorIndexSymbol(currentSymbol);
    const isFutures = market.isFuturesSymbol(currentSymbol);
    // 試撮時綜合指數顯示「模擬指數」，不然畫面會停在 13:25 的舊點位。
    const mktIdxQuote = market.getIndexQuote(INDEX_SYMBOL, true);
    const sentiment = market.getMarketSentiment();
    const ob = market.getOrderBook(currentSymbol);
    const refPrice = market.getRefPrice(currentSymbol);
    const acc = market.getAccountState();
    const pos = acc.positions[currentSymbol];
    const ratioText = acc.marginRatio !== null ? `${acc.marginRatio}%` : '-';

    const idxSign = mktIdxQuote.change > 0 ? '+' : '';
    const idxColor = mktIdxQuote.change > 0 ? '#ff4d4f' : mktIdxQuote.change < 0 ? '#18c964' : '#e6ebf5';
    const fearColor =
      sentiment.fearIndex >= 75
        ? '#18c964'
        : sentiment.fearIndex >= 60
          ? '#ffd54f'
          : sentiment.fearIndex <= 27
            ? '#ff4d4f'
            : '#a5b4fc';

    document.getElementById('account-bar')!.innerHTML =
      `可用:${formatAccountMoney(acc.freeCash)} | 淨值:${formatAccountMoney(acc.equity)} | 維持率:${ratioText} | <span style="color:${idxColor};font-weight:bold;">綜合:${mktIdxQuote.lastPoints.toFixed(2)} (${idxSign}${mktIdxQuote.change.toFixed(2)})</span> | <span style="color:${fearColor};font-weight:bold;" title="市場恐慌情緒指數 (0~100)：高恐慌將壓低本益比支撐並引發殺盤；低恐慌(貪婪)將擴張估值上緣">恐慌:${sentiment.fearIndex.toFixed(1)} [${sentiment.label}]</span>`;

    qtyUnitLabelEl.textContent = isFutures ? '口數：' : '張數：';
    leverageWrapEl.style.display = isFutures ? 'none' : 'flex';
    if (isFutures) {
      const previewPrice = Number(priceInput.value) > 0 ? Number(priceInput.value) : ob.lastPrice;
      const previewQty = Math.max(1, Math.floor(Number(qtyInput.value) || 1));
      const contractVal = Math.round(previewPrice * FUTURES_MULTIPLIER * previewQty);
      const reqMargin = Math.round(contractVal * FUTURES_MARGIN_RATE);
      const forceLiqMargin = Math.round(reqMargin * 0.3);
      futuresMarginPreviewEl.style.display = 'block';
      futuresMarginPreviewEl.innerHTML =
        `合約總值: ${contractVal.toLocaleString()} 元（100元/點）<br/>所需保證金(10%): <b style="color:#ffd54f;">${reqMargin.toLocaleString()} 元</b> ｜ 斷頭門檻(剩30%): <b style="color:#ff4d4f;">${forceLiqMargin.toLocaleString()} 元</b>`;
    } else {
      futuresMarginPreviewEl.style.display = 'none';
    }

    const liqText = pos
      ? pos.liquidationPrice !== undefined
        ? `${pos.liquidationPrice}`
        : '多倉依整體維持率'
      : '-';

    const settleInfo = market.getFuturesSettlementInfo();
    const settleTag = settleInfo.isSettlementDay
      ? '<span style="color:#ff4d4f;font-weight:bold;">今日 13:30 結算</span>'
      : `距結算還有 <b>${settleInfo.daysUntilSettlement}</b> 天（每10日結算）`;

    const etfInfo = market.getEtfInfo(currentSymbol);
    const valuation = market.getStockValuation(currentSymbol);
    const valBadgeHtml = isFutures
      ? (() => {
          const basis = Math.round((ob.lastPrice - mktIdxQuote.lastPoints) * 100) / 100;
          const basisSign = basis > 0 ? '+' : '';
          const basisCol = basis > 0 ? '#ff4d4f' : basis < 0 ? '#18c964' : '#9aa5be';
          return ` ｜ <span style="color:#f59f00;">[每點100元｜保證金10%｜剩餘<30%斷頭]</span> ｜ 基差:<span style="color:${basisCol};font-weight:bold;">${basisSign}${basis.toFixed(2)}點</span> ｜ ${settleTag}`;
        })()
      : etfInfo
        ? (() => {
            const levLabel = etfInfo.leverage === 3 ? '正3倍' : '原型';
            const premPct =
              etfInfo.anchor > 0 ? ((ob.lastPrice - etfInfo.anchor) / etfInfo.anchor) * 100 : 0;
            const premCol = premPct > 0.05 ? '#ff4d4f' : premPct < -0.05 ? '#18c964' : '#9aa5be';
            const premSign = premPct > 0 ? '+' : '';
            return ` ｜ <span style="color:#f59f00;">[ETF·${levLabel}｜追蹤綜合指數]</span> ｜ <span style="color:#94a3b8;">理論淨值:${etfInfo.anchor.toFixed(2)} ｜ 溢價 <span style="color:${premCol};">${premSign}${premPct.toFixed(2)}%</span> ｜ 散戶與自營商可交易</span>`;
          })()
        : valuation
        ? (() => {
            const f = valuation.fundamental;
            const capTier = market.getStockCapTier(currentSymbol);
            const capLabel = capTier === 'LARGE' ? '權值' : capTier === 'MID' ? '中型' : '小型';
            const sectorTag = SECTOR_SHORT_NAME[f.sector] ?? f.sector;
            const multType = f.model === 'PB' ? 'PB' : 'PE';
            const metricLabel = `${multType}:${valuation.currentMultiple.toFixed(1)}x (基準${f.minMultiple}~${f.maxMultiple}x)`;
            const baseMetric = f.model === 'PB' ? `淨值:${f.bvps.toFixed(1)}` : `EPS:${f.eps.toFixed(2)}`;
            const isUnderBand = ob.lastPrice < valuation.fairValueLow;
            const isOverBand = ob.lastPrice > valuation.fairValueHigh;
            const premColor = isUnderBand ? '#18c964' : isOverBand ? '#ff4d4f' : '#9aa5be';
            const premTag = isUnderBand ? '低於區間' : isOverBand ? '高於區間' : '區間內';
            const capText = `股本:${formatLotsCompact(f.totalCapitalLots)} / 流通:${formatLotsCompact(f.floatLots)} (${valuation.marketCapBillion.toLocaleString()}億)`;
            const targetTag =
              valuation.foreignTargetPrice > 0
                ? ` ｜ <span style="color:#fbbf24;">外資目標:${valuation.foreignTargetPrice.toFixed(valuation.foreignTargetPrice >= 100 ? 0 : 1)}</span>`
                : '';
            return ` ｜ <span style="color:#a5b4fc;">[${sectorTag}·${capLabel}] ${baseMetric} (${metricLabel}) ｜ 動態區間:${valuation.fairValueLow.toFixed(0)}~${valuation.fairValueHigh.toFixed(0)} <span style="color:${premColor};">[${premTag}]</span>${targetTag} ｜ <span style="color:#94a3b8;">${capText}</span></span>`;
          })()
        : '';

    const posText = isIndex
      ? isSectorIdx
        ? `板塊指數看盤模式（成分股 ${market.getSectorComponents(currentSymbol).length} 檔加權計算｜成交量單位：億元）`
        : `大盤指數看盤模式（六大板塊 ${market.getRegisteredSymbols().filter((s) => !s.isFutures && !s.isEtf).length} 檔成分股加權計算｜成交量單位：億元）`
      : isFutures
        ? pos
          ? (() => {
              const initM = pos.initialMargin ?? 0;
              const remMargin = initM + pos.unrealizedPnl;
              const remPct = initM > 0 ? Math.round((remMargin / initM) * 1000) / 10 : 100;
              const remColor = remPct < 45 ? '#ff4d4f' : '#ffd54f';
              return `期貨持倉: ${pos.quantity}口 | 均價: ${pos.averageEntryPrice} | 未實現: ${pos.unrealizedPnl.toLocaleString()} | 保證金剩餘: <span style="color:${remColor};font-weight:bold;">${remPct}%</span> | 斷頭點位: ${liqText}`;
            })()
          : '空手（指數期貨 IDXF）'
        : pos
          ? `持倉: ${pos.quantity}張 | 均價: ${pos.averageEntryPrice} | 未實現: ${pos.unrealizedPnl.toLocaleString()} | 預估強平: ${liqText}`
          : '空手';

    document.getElementById('position-bar')!.innerHTML = `${posText}${valBadgeHtml}`;

    if (isFutures) {
      qhBadgeEl.textContent = '期';
      qhBadgeEl.style.background = '#e67700';
    } else if (isSectorIdx) {
      qhBadgeEl.textContent = '類';
      qhBadgeEl.style.background = '#0ca678';
    } else if (isIndex) {
      qhBadgeEl.textContent = '指';
      qhBadgeEl.style.background = '#1971c2';
    } else {
      qhBadgeEl.textContent = '市';
      qhBadgeEl.style.background = '#6741d9';
    }
    qhCodeEl.textContent = currentSymbol;

    const { activePrice, isLimitUp, isLimitDown } = resolveQuoteLamp(ob);
    const diff = activePrice - refPrice;
    const pct = refPrice > 0 ? (diff / refPrice) * 100 : 0;
    const isUp = diff > 0.0001;
    const isDown = diff < -0.0001;

    const colorCls = isUp ? 'c-up' : isDown ? 'c-down' : 'c-flat';
    const bgCls = isLimitUp ? 'bg-limit-up' : isLimitDown ? 'bg-limit-down' : '';

    qhPriceEl.className = `${colorCls} ${bgCls}`.trim();
    qhPriceEl.textContent = activePrice.toFixed(2);

    const bookUnit = isFutures ? '口' : '張';

    if (isIndex) {
      qhSubEl.textContent = isSectorIdx
        ? `昨收 ${refPrice.toFixed(2)} 點 ｜ 板塊成分股市值加權`
        : `昨收 ${refPrice.toFixed(2)} 點 ｜ 全市場六大板塊加權`;
    } else if (ob.isSimulated) {
      const simVol = ob.simulatedVolume ?? 0;
      qhSubEl.innerHTML = `<span class="c-sim">⏳ 試撮中 (量 ${simVol}${bookUnit})</span> ｜ 昨收 ${refPrice.toFixed(2)}`;
    } else {
      qhSubEl.textContent = `昨收 ${refPrice.toFixed(2)} ｜ 漲停 ${ob.limitUp.toFixed(2)} / 跌停 ${ob.limitDown.toFixed(2)}`;
    }

    const arrow = isUp ? '▲' : isDown ? '▼' : '—';
    qhChangeEl.className = colorCls;
    qhChangeEl.textContent = `${arrow}${Math.abs(diff).toFixed(2)}`;

    qhPctEl.className = colorCls;
    qhPctEl.textContent = `(${Math.abs(pct).toFixed(2)}%)`;

    const lastPriceEl = document.getElementById('last-price')!;
    const openTradesBtn = document.getElementById('btn-open-trades')!;
    canvas.classList.toggle('limit-up-border', isLimitUp);
    canvas.classList.toggle('limit-down-border', isLimitDown);

    if (isIndex) {
      orderPanelEl.style.opacity = '0.45';
      orderPanelEl.style.pointerEvents = 'none';
      openTradesBtn.style.display = 'none';
      lastPriceEl.className = colorCls;
      lastPriceEl.textContent = isSectorIdx
        ? `板塊指數 ${activePrice.toFixed(2)} 點`
        : `大盤指數 ${activePrice.toFixed(2)} 點`;

      const compStocks = (
        isSectorIdx
          ? market.getSectorComponents(currentSymbol)
          : market.getRegisteredSymbols().filter((s) => !s.isFutures && !s.isEtf)
      )
        .map((s) => {
          const sob = market.getOrderBook(s.symbol);
          const sref = market.getRefPrice(s.symbol);
          const { activePrice: sActive, isLimitUp: sUp, isLimitDown: sDown } = resolveQuoteLamp(sob);
          const spct = sref > 0 ? ((sActive - sref) / sref) * 100 : 0;
          return { ...s, sob, sref, sActive, sUp, sDown, spct };
        })
        .sort((a, b) => b.spct - a.spct || a.symbol.localeCompare(b.symbol));

      const topRows = compStocks.length > 5 ? compStocks.slice(0, 5) : compStocks.slice(0, Math.ceil(compStocks.length / 2));
      const bottomRows = compStocks.length > 5 ? compStocks.slice(-5) : compStocks.slice(Math.ceil(compStocks.length / 2));
      const renderCompRow = (item: (typeof compStocks)[number]) => {
        const cls = item.spct > 0.01 ? 'bid' : item.spct < -0.01 ? 'ask' : '';
        const limitCls = item.sUp ? 'comp-limit-up' : item.sDown ? 'comp-limit-down' : '';
        const sign = item.spct > 0 ? '+' : '';
        return `<div class="row ${cls} ${limitCls}"><span>${item.symbol} ${item.name}</span><span>${item.sActive.toFixed(2)} (${sign}${item.spct.toFixed(2)}%)</span></div>`;
      };
      document.getElementById('asks')!.innerHTML = topRows.map(renderCompRow).join('');
      document.getElementById('bids')!.innerHTML = bottomRows.map(renderCompRow).join('');
      document.getElementById('trade-tape')!.innerHTML = isSectorIdx
        ? '<div style="color:#8b98b8;font-size:12px;text-align:center;padding:16px;">板塊指數由該產業成分股市值加權即時計算<br/>（不可直接買賣，請切換至個股或指數期貨下單）</div>'
        : '<div style="color:#8b98b8;font-size:12px;text-align:center;padding:16px;">綜合指數由所有成分股市值加權即時計算<br/>（不可直接買賣，請切換至指數期貨 IDXF 操作大盤多空）</div>';

      document.getElementById('open-orders')!.textContent = '指數無委託單';
    } else {
      orderPanelEl.style.opacity = '1';
      orderPanelEl.style.pointerEvents = 'auto';
      openTradesBtn.style.display = 'inline';

      if (ob.isSimulated) {
        const simLimitCls = isLimitUp ? 'bg-limit-up' : isLimitDown ? 'bg-limit-down' : '';
        lastPriceEl.className = `sim-lamp ${simLimitCls}`.trim();
        const simBadge = isLimitUp ? '🔥 漲停 ' : isLimitDown ? '❄️ 跌停 ' : '';
        lastPriceEl.textContent = `${simBadge}⏳ 試撮 ${activePrice.toFixed(2)} (量 ${ob.simulatedVolume ?? 0}${bookUnit})`;
      } else {
        const badge = isLimitUp ? '🔥 漲停 ' : isLimitDown ? '❄️ 跌停 ' : '';
        lastPriceEl.className = colorCls;
        lastPriceEl.textContent = `${badge}成交 ${ob.lastPrice.toFixed(2)} ｜ 價差 ${ob.spread}`;
      }

      let displayAsks = ob.asks;
      let displayBids = ob.bids;
      if (ob.isSimulated && (ob.simulatedVolume ?? 0) > 0) {
        const deepOb = market.getOrderBook(currentSymbol, 20);
        const consumeSimVol = (levels: OrderBookSnapshot['bids'], simVol: number) => {
          let rem = simVol;
          const out: OrderBookSnapshot['bids'] = [];
          for (const l of levels) {
            if (rem <= 0) {
              out.push(l);
              continue;
            }
            if (l.visibleQuantity > rem) {
              out.push({ ...l, visibleQuantity: l.visibleQuantity - rem });
              rem = 0;
            } else {
              rem -= l.visibleQuantity;
            }
          }
          return out.slice(0, 5);
        };
        const simVol = ob.simulatedVolume ?? 0;
        displayAsks = consumeSimVol(deepOb.asks, simVol);
        displayBids = consumeSimVol(deepOb.bids, simVol);
      }

      const maxBookVol = Math.max(
        ...displayAsks.map((l) => l.visibleQuantity),
        ...displayBids.map((l) => l.visibleQuantity),
        1
      );

      const asksHtml = [...displayAsks]
        .reverse()
        .map((l) => {
          const pctBar = Math.min(100, Math.round((l.visibleQuantity / maxBookVol) * 100));
          const priceLabel = l.isMarket
            ? `賣 <span class="mkt-tag">市價</span> (${l.price.toFixed(2)})`
            : `賣 ${l.price.toFixed(2)}`;
          return `<div class="row ask clickable-book" data-price="${l.price}" title="點擊帶入賣價 ${l.price.toFixed(2)}">
            <div class="vol-bar" style="width:${pctBar}%;"></div>
            <span>${priceLabel}</span>
            <span>${l.visibleQuantity}${bookUnit}</span>
          </div>`;
        })
        .join('');
      document.getElementById('asks')!.innerHTML = asksHtml || '<div class="row">無賣單</div>';

      const bidsHtml = displayBids
        .map((l) => {
          const pctBar = Math.min(100, Math.round((l.visibleQuantity / maxBookVol) * 100));
          const priceLabel = l.isMarket
            ? `買 <span class="mkt-tag">市價</span> (${l.price.toFixed(2)})`
            : `買 ${l.price.toFixed(2)}`;
          return `<div class="row bid clickable-book" data-price="${l.price}" title="點擊帶入買價 ${l.price.toFixed(2)}">
            <div class="vol-bar" style="width:${pctBar}%;"></div>
            <span>${priceLabel}</span>
            <span>${l.visibleQuantity}${bookUnit}</span>
          </div>`;
        })
        .join('');
      document.getElementById('bids')!.innerHTML = bidsHtml || '<div class="row">無買單</div>';

      const recentTrades = market.getRecentTrades(currentSymbol, 5);
      const tapeHtml = [...recentTrades]
        .reverse()
        .map((t) => {
          const timeStr = t.timeLabel ?? '--:--:--';
          const bidStr = t.bestBid !== undefined ? t.bestBid.toFixed(2) : '-';
          const askStr = t.bestAsk !== undefined ? t.bestAsk.toFixed(2) : '-';
          const tickCls =
            t.aggressorSide === 'BUY'
              ? 'tick-up'
              : t.aggressorSide === 'SELL'
                ? 'tick-down'
                : 'tick-flat';
          return `<div class="tape-row" data-price="${t.price}" title="點擊帶入成交價 ${t.price.toFixed(2)}">
            <span>${timeStr}</span>
            <span class="bid">${bidStr}</span>
            <span class="ask">${askStr}</span>
            <span class="${tickCls}">${t.price.toFixed(2)}</span>
            <span class="${tickCls}">${t.quantity}</span>
          </div>`;
        })
        .join('');
      document.getElementById('trade-tape')!.innerHTML =
        tapeHtml || '<div style="color:#6e7681;font-size:12px;text-align:center;padding:8px;">尚無成交明細</div>';

      const openOrders = market.getOpenOrders(currentSymbol);
      const openEl = document.getElementById('open-orders')!;
      openEl.innerHTML = openOrders.length
        ? openOrders
            .map((o) => {
              const rem = o.quantity - o.filledQuantity;
              const sideText = o.side === 'BUY' ? '買' : '賣';
              let label = `[${o.type}/${sideText}] ${o.price}`;
              if (o.type === 'MARKET') {
                label = `[市價/${sideText}] (${o.price})`;
              } else if (o.type === 'STOP') {
                const cond = o.side === 'BUY' ? `≥${o.price}` : `≤${o.price}`;
                label = `[觸價/${sideText}] 觸發${cond}`;
              } else if (o.type === 'ICEBERG') {
                label = `[冰山/${sideText}] ${o.price}`;
              }
              const btnBg = o.type === 'STOP' ? '#3b2e1e' : '#232d42';
              const btnColor = o.type === 'STOP' ? '#ffd54f' : '#e6ebf5';
              return `<button data-id="${o.id}" style="margin:2px;background:${btnBg};color:${btnColor};">${label} x ${rem}${bookUnit} (刪)</button>`;
            })
            .join('')
        : '無';
    }

    const volUnit = isIndex ? '億' : isFutures ? '口' : '張';
    const drawTargetChart = (targetRenderer: ChartRenderer, hoverX: number | null) => {
      if (currentViewMode === 'INTRADAY') {
        targetRenderer.renderIntraday(
          market.getIntradayPoints(currentSymbol),
          refPrice,
          ob.limitUp,
          ob.limitDown,
          ob.lastPrice,
          hoverX,
          volUnit
        );
      } else {
        targetRenderer.renderCandles(
          market.getCandles(currentSymbol, 360, currentViewMode),
          ob.lastPrice,
          hoverX,
          volUnit,
          chartVisibleCount,
          chartPanOffset,
          {
            timeframe: currentViewMode,
            ...maVisibility,
            tradeMarks: maVisibility.showTradeMarks
              ? market.getPlayerTradeMarkers(currentSymbol, currentViewMode)
              : undefined,
          }
        );
      }
    };

    drawTargetChart(renderer, chartHoverX);

    if (chartModal.style.display === 'flex') {
      syncChartModalCanvasSize();
      const label = symbolSelect.selectedOptions[0]?.textContent ?? currentSymbol;
      chartModalTitleEl.textContent = `📈 ${label}`;
      const diffPct = refPrice > 0 ? ((ob.lastPrice - refPrice) / refPrice) * 100 : 0;
      const sign = diffPct > 0 ? '+' : '';
      chartModalQuoteEl.style.color = diffPct > 0 ? '#ff4d4f' : diffPct < 0 ? '#18c964' : '#cbd5e1';
      chartModalQuoteEl.textContent = `${ob.lastPrice.toFixed(2)} (${sign}${diffPct.toFixed(2)}%)`;
      drawTargetChart(modalRenderer, chartModalHoverX);
    }
  }

  requestAnimationFrame(renderLoop);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
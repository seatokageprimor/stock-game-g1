import type { IMarketAdapter } from '../types/IMarketAdapter';
import type {
  AccountState,
  Candle,
  CandleTimeframe,
  CapTier,
  DailyFlowRow,
  DailyFlowStat,
  FundamentalState,
  GameClockState,
  IntradayPoint,
  LiquidityConfig,
  MarketMakerParams,
  MarketSentimentState,
  MarketSession,
  NewsCategory,
  NewsFeedItem,
  NewsSentimentState,
  Order,
  OrderBookSnapshot,
  ParticipantGroup,
  PerformanceStats,
  SectorId,
  SectorMeta,
  StockValuationSummary,
  Trade,
} from '../types/market';
import type { EcosystemSnapshotState } from '../ai/MarketMakerBot';
import { DEFAULT_BOT_PROFILES, type BotProfile } from '../ai/bots.config';
import { getMomentumWhaleMaxLots, getRetailMaxLots } from '../ai/strategies';
import {
  DEFAULT_STOCKS,
  FUTURES_MAINT_RATIO_OF_INIT,
  FUTURES_MARGIN_RATE,
  FUTURES_MULTIPLIER,
  FUTURES_NAME,
  FUTURES_SETTLE_DAYS,
  FUTURES_SYMBOL,
  INDEX_BASE_POINTS,
  INDEX_NAME,
  INDEX_SYMBOL,
  SECTORS,
  SECTOR_INDEX_BASE_POINTS,
  type StockConfig,
} from '../config/stocks';
import {
  MACRO_RATE_TEMPLATES,
  SECTOR_NEWS_TEMPLATES,
  STOCK_FLASH_TEMPLATES,
} from '../config/news';
import { AccountManager } from '../state/AccountManager';
import { CandleAggregator } from './CandleAggregator';
import { MatchingEngine } from './MatchingEngine';
import { Rng } from './Rng';
import { TickSystem } from './TickSystem';

export type OrderRejectCode = 'MARGIN' | 'SESSION' | 'PRICE' | 'QTY' | 'INDEX' | 'OTHER';

export class OrderRejectError extends Error {
  readonly code: OrderRejectCode;

  constructor(code: OrderRejectCode, message: string) {
    super(message);
    this.name = 'OrderRejectError';
    this.code = code;
    Object.setPrototypeOf(this, OrderRejectError.prototype);
  }
}

interface SymbolContext {
  symbol: string;
  name: string;
  sector: SectorId;
  weightLots: number;
  beta: number;
  instMaxLots: number;
  engine: MatchingEngine;
  aggregator: CandleAggregator;
  mmParams: MarketMakerParams;
  fundamental: FundamentalState;
  news: NewsSentimentState;
  /** 最近兩次財報（月營收／季報）的驚喜度，季報方向會參考它。 */
  reportSurprises?: number[];
  isFutures?: boolean;
  isEtf?: boolean;
  etfLeverage?: number;
  etfBenchmarkSymbol?: string;
}

interface SectorIndexContext {
  meta: SectorMeta;
  aggregator: CandleAggregator;
  baseCap: number;
  refPoints: number;
  lastPoints: number;
}

export interface NewsEventInput {
  headline: string;
  sentimentScore: number;
  valuationImpactPct: number;
  momentumBias?: number;
  decayPerDay?: number;
}

export interface SimulationStepEvent {
  text: string;
  session: MarketSession;
  tradingDay: number;
}

const PARTICIPANT_META: { group: ParticipantGroup; label: string }[] = [
  { group: 'PLAYER', label: '玩家' },
  { group: 'FOREIGN', label: '外資法人' },
  { group: 'TRUST', label: '投信法人' },
  { group: 'DEALER', label: '自營商' },
  { group: 'WHALE', label: '主力大戶' },
  { group: 'RETAIL', label: '散戶群' },
];

function clampVal(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export class LocalMarketAdapter implements IMarketAdapter {
  private static readonly MAX_INITIAL_FLOAT_RATIO = 0.85;
  private static readonly MAX_FLOW_HISTORY_DAYS = 60;
  static readonly SHORT_LENDER_ACCOUNT_ID = 'prop_dealer_1';
  /** ETF 固定跳動單位：不跟台股價格級距跑，100 元附近也是 0.1（老大 12-09 定）。 */
  static readonly ETF_TICK_SIZE = 0.1;
  static readonly DAILY_SHORT_BORROW_RATE = 0.0001; // 每日借券息 0.01%（年化約 3.65%）

  readonly rng: Rng;

  private symbols = new Map<string, SymbolContext>();
  private sectorIndices = new Map<string, SectorIndexContext>();
  private sectorIdToIndexSym = new Map<SectorId, string>();

  private accountManager: AccountManager;
  private defaultPlayerId = 'player_1';
  private marketMakerId = 'fut_mm_1';
  private poolScale = 1;

  private botProfiles: BotProfile[] = [];
  private accountGroupMap = new Map<string, ParticipantGroup>();

  // 帳戶級別活躍掛單索引（O(1) 追蹤，消除 placeOrder 全盤掃描瓶頸）
  private openOrdersByAccount = new Map<string, Map<string, Order>>();

  private dailyFlows = new Map<string, Record<ParticipantGroup, DailyFlowStat>>();
  private flowHistoryByDay = new Map<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>();
  private newsFeed: NewsFeedItem[] = [];
  private newsSeq = 0;
  private flashRolledDay = 0;
  private flashTriggerMinute = -1;
  private sectorRolledDay = 0;
  private sectorTriggerMinute = -1;

  private fearIndex = 40.0;
  private crisisUntilTradingDay = 0;
  private sentimentPhase = 0.0;
  private sentimentAcc = 0.0;

  // Ornstein-Uhlenbeck 均值回歸景氣與恐慌基準狀態
  private marketRegime = 0.0;
  private stockIdioRegime = new Map<string, number>();
  private fearBaseline = 42.0;
  private ambientFearOffset = 0.0;

  private indexAggregator = new CandleAggregator();
  private indexBaseCap = 1;
  private indexRefPoints = INDEX_BASE_POINTS;
  private indexLastPoints = INDEX_BASE_POINTS;

  // 國安基金護盤判定：綜合指數自 15 個交易日內的峰值回落 ≥20% 就啟動一次。
  private indexPeakPoints = INDEX_BASE_POINTS;
  private indexDeepDrawdownDays = 0;
  private nationalFundArmed = true;
  private indexCloseHistory: Array<{ day: number; points: number }> = [];

  static readonly PRE_OPEN_REAL_SEC = 60;
  static readonly TRADING_REAL_SEC = 600;
  static readonly PRE_CLOSE_REAL_SEC = 60;
  static readonly CLOSED_REAL_SEC = 60;
  static readonly FULL_CYCLE_REAL_SEC = 780;

  private totalRealSec = 0;
  private lastAppliedSession: MarketSession = 'PRE_OPEN';

  constructor(
    initialCash = 1_000_000,
    stocks: StockConfig[] = DEFAULT_STOCKS,
    bots: BotProfile[] = DEFAULT_BOT_PROFILES,
    seed?: number
  ) {
    this.rng = new Rng(seed ?? Rng.randomSeed());
    this.accountManager = new AccountManager();
    this.accountManager.createAccount(this.defaultPlayerId, 'RETAIL', initialCash, 2, 0);
    this.accountGroupMap.set(this.defaultPlayerId, 'PLAYER');

    const scale = Math.max(1, stocks.length / 2);
    this.poolScale = scale;

    this.initDailyFlowBucket(INDEX_SYMBOL);

    for (const sec of SECTORS) {
      this.sectorIdToIndexSym.set(sec.id, sec.indexSymbol);
      this.sectorIndices.set(sec.indexSymbol, {
        meta: sec,
        aggregator: new CandleAggregator(),
        baseCap: 1,
        refPoints: SECTOR_INDEX_BASE_POINTS,
        lastPoints: SECTOR_INDEX_BASE_POINTS,
      });
      this.initDailyFlowBucket(sec.indexSymbol);
    }

    for (const s of stocks) {
      this.registerSymbolFromConfig(s, false);
    }

    // 新局開場價隨機化（老大 12-09 定）：個股從 PE/PB 區間 25%~75% 分位抽開局倍數，
    // 抽完再重算大盤基期除數，讓 MKTIDX 開盤仍是 20,000 點。讀檔路徑不會呼叫這裡。
    this.randomizeOpeningPrices();

    this.recomputeAllIndexBaseCaps();
    this.indexRefPoints = INDEX_BASE_POINTS;
    this.indexLastPoints = INDEX_BASE_POINTS;
    this.indexPeakPoints = INDEX_BASE_POINTS;

    this.registerFuturesContract();

    for (const bot of bots) {
      this.registerBot(bot);
    }
  }

  private randomizeOpeningPrices(): void {
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const f = ctx.fundamental;
      const lo = Number.isFinite(f.minMultiple) ? f.minMultiple : 0;
      const hi = Number.isFinite(f.maxMultiple) ? f.maxMultiple : 0;
      if (!(hi > lo) || hi <= 0) continue;
      const base = f.model === 'PB' ? f.bvps : f.eps;
      if (!(base > 0)) continue;

      const u = 0.25 + this.rng.next() * 0.5;
      const mult = lo + (hi - lo) * u;
      const initPrice = TickSystem.snapPrice(Math.max(1, base * mult), false);

      ctx.engine.resetOpeningQuote(initPrice);
      // 開局價同時當初始公平價值基準：把估值中樞（fairMultiple）搬到抽到的倍數，
      // 這樣隔天不會突然跳回原本的 PE/PB 中樞，開局的隨機性才留得住。
      f.fairMultiple = mult;
      f.intrinsicValue = initPrice;

      const ob = ctx.engine.getOrderBookSnapshot();
      this.accountManager.setMarketPrice(ctx.symbol, initPrice, ob.limitUp, ob.limitDown);
    }
  }

  private trackAccountOrder(order: Order): void {
    if (order.status !== 'OPEN' && order.status !== 'PARTIAL') return;
    if (order.quantity - order.filledQuantity <= 0) return;
    let map = this.openOrdersByAccount.get(order.accountId);
    if (!map) {
      map = new Map();
      this.openOrdersByAccount.set(order.accountId, map);
    }
    map.set(order.id, order);
  }

  private untrackAccountOrder(accountId: string, orderId: string): void {
    this.openOrdersByAccount.get(accountId)?.delete(orderId);
  }

  private getTrackedOpenOrdersForAccount(accountId: string): Iterable<Order> {
    const map = this.openOrdersByAccount.get(accountId);
    if (!map || map.size === 0) return [];
    for (const [id, o] of map.entries()) {
      if ((o.status !== 'OPEN' && o.status !== 'PARTIAL') || o.quantity - o.filledQuantity <= 0) {
        map.delete(id);
      }
    }
    return map.values();
  }

  private nextNormal(): number {
    const u1 = Math.max(1e-7, this.rng.next());
    const u2 = this.rng.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  private stepOu(current: number, mean: number, theta: number, sigma: number): number {
    return current + theta * (mean - current) + sigma * this.nextNormal();
  }

  private getSimTimestamp(): number {
    return Math.round(this.totalRealSec * 1000);
  }

  getStockCapTier(symbol: string): CapTier {
    const ctx = this.symbols.get(symbol);
    if (!ctx || ctx.isFutures) return 'LARGE';
    const lots = ctx.fundamental.totalCapitalLots;
    if (lots >= 1_000_000) return 'LARGE';
    if (lots >= 100_000) return 'MID';
    return 'SMALL';
  }

  getStockBorrowStatus(symbol: string): {
    targetPoolLots: number;
    dealerOwnedLots: number;
    availableBorrowLots: number;
  } {
    const ctx = this.symbols.get(symbol);
    if (!ctx || ctx.isFutures) {
      return {
        targetPoolLots: 0,
        dealerOwnedLots: 0,
        availableBorrowLots: Number.MAX_SAFE_INTEGER,
      };
    }

    const dealerBot = this.botProfiles.find((b) => b.id === LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID);
    const capTier = this.getStockCapTier(symbol);
    const rawRatio = dealerBot ? this.calcBotRawRatioForSymbol(dealerBot, capTier, ctx.sector) : 0.015;
    const targetPoolLots = Math.max(200, Math.round(ctx.fundamental.floatLots * Math.max(0.005, rawRatio)));
    const dealerOwnedLots = Math.max(
      0,
      this.accountManager.getAccountState(LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID).positions[symbol]?.quantity ?? 0
    );
    const availableBorrowLots = this.accountManager.getAvailableBorrowLots(
      symbol,
      LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID
    );

    return {
      targetPoolLots,
      dealerOwnedLots,
      availableBorrowLots,
    };
  }

  getMarketSentiment(): MarketSentimentState {
    const val = Math.round(clampVal(this.fearIndex, 12, 92) * 10) / 10;
    let label: MarketSentimentState['label'] = '中性觀望';
    if (val < 26) label = '極度貪婪';
    else if (val < 42) label = '樂觀偏多';
    else if (val < 62) label = '中性觀望';
    else if (val < 78) label = '恐慌升溫';
    else label = '極度恐慌';

    const normalized = (40 - val) / 60;
    const valuationScale = Math.round((1 + normalized * 0.07) * 1000) / 1000;

    return {
      fearIndex: val,
      label,
      valuationScale,
    };
  }

  private shiftFearIndex(delta: number): void {
    this.fearIndex = clampVal(this.fearIndex + delta, 12, 92);
  }

  /** 金融海嘯（console 指令）：估值打折、全市場轉空、恐慌拉滿；主力由 bot 那邊轉 DUMP。 */
  triggerFinancialCrisis(): void {
    const day = this.getGameClock().tradingDay;
    const headline = '【金融海嘯】全球金融市場爆發系統性危機，恐慌賣壓全面湧現、估值全面下修';
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      ctx.news = {
        ...ctx.news,
        headline,
        sentimentScore: -1,
        valuationMultiplier: Math.max(0.5, Math.round(ctx.news.valuationMultiplier * 85) / 100),
        momentumBias: -0.9,
        decayPerDay: 0.3,
        updatedAtDay: day,
      };
    }
    this.fearIndex = 92;
    this.ambientFearOffset = -14;
    this.crisisUntilTradingDay = day + 2;
    this.pushNewsFeed('FLASH', '系統性風險', headline, -0.95);
  }

  private updateSentimentOnTick(): void {
    const idxQuote = this.getIndexQuote(INDEX_SYMBOL);
    const dayPct = idxQuote.changePct;

    this.ambientFearOffset = clampVal(
      this.stepOu(this.ambientFearOffset, 0, 0.0025, 0.22),
      -14,
      14
    );

    let targetFear = this.fearBaseline + this.ambientFearOffset - dayPct * 2.4;

    let newsSum = 0;
    let count = 0;
    for (const ctx of this.symbols.values()) {
      if (!ctx.isFutures && !ctx.isEtf) {
        newsSum += ctx.news.sentimentScore;
        count++;
      }
    }
    const avgNews = count > 0 ? newsSum / count : 0;
    targetFear -= avgNews * 14;

    if (this.getGameClock().tradingDay <= this.crisisUntilTradingDay) {
      targetFear = Math.max(targetFear, 70);
    }

    targetFear = clampVal(targetFear, 15, 90);
    const speed = targetFear > this.fearIndex ? 0.045 : 0.025;
    this.fearIndex += (targetFear - this.fearIndex) * speed + (this.rng.next() - 0.48) * 0.3;
    this.fearIndex = clampVal(this.fearIndex, 12, 92);
  }

  registerBot(profile: BotProfile): void {
    const cloned = structuredClone(profile);
    const existingIdx = this.botProfiles.findIndex((b) => b.id === cloned.id);
    if (existingIdx !== -1) {
      this.botProfiles[existingIdx] = cloned;
    } else {
      this.botProfiles.push(cloned);
    }

    if (cloned.strategy === 'FUTURES_MARKET_MAKER') {
      this.marketMakerId = cloned.id;
    }

    const cashScale = cloned.skipPoolScale ? 1 : this.poolScale;
    const totalCapital = Math.round(cloned.initialCash * cashScale);
    this.accountGroupMap.set(cloned.id, cloned.group);
    this.accountManager.createAccount(
      cloned.id,
      cloned.traderTier,
      totalCapital,
      cloned.leverage,
      Math.round(cloned.creditLimit * cashScale),
      cloned.group === 'WHALE' ? false : true
    );

    if (cloned.holdingWeight && cloned.holdingWeight > 0) {
      this.grantBotInitialHoldings(cloned);
    }
  }

  private calcBotRawRatioForSymbol(bot: BotProfile, capTier: CapTier, sector: SectorId): number {
    const baseWeight = bot.holdingWeight ?? 0;
    if (baseWeight <= 0) return 0;

    let tierWeight = 1.0;
    if (bot.group === 'FOREIGN') {
      tierWeight = capTier === 'LARGE' ? 1.25 : capTier === 'MID' ? 0.45 : 0.08;
    } else if (bot.group === 'TRUST') {
      tierWeight = capTier === 'LARGE' ? 0.35 : capTier === 'MID' ? 1.4 : 0.1;
    } else if (bot.group === 'WHALE') {
      tierWeight = capTier === 'LARGE' ? 0.15 : capTier === 'MID' ? 1.1 : 1.5;
    } else if (bot.group === 'DEALER') {
      tierWeight = capTier === 'LARGE' ? 1.1 : capTier === 'MID' ? 0.7 : 0.35;
    } else if (bot.group === 'RETAIL') {
      tierWeight = capTier === 'LARGE' ? 0.8 : capTier === 'MID' ? 1.4 : 3.8;
    }

    const sectorMult = bot.sectorBias?.[sector] ?? 1.0;
    const effectiveRatio = baseWeight * tierWeight * sectorMult;
    return effectiveRatio < 0.002 ? 0 : effectiveRatio;
  }

  private grantBotInitialHoldings(bot: BotProfile): void {
    const baseWeight = bot.holdingWeight ?? 0;
    if (baseWeight <= 0) return;

    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const refPrice = ctx.engine.getRefPrice();
      if (refPrice <= 0) continue;

      const capTier = this.getStockCapTier(ctx.symbol);
      const botRatio = this.calcBotRawRatioForSymbol(bot, capTier, ctx.sector);
      if (botRatio <= 0) continue;

      let totalRawRatio = 0;
      for (const b of this.botProfiles) {
        totalRawRatio += this.calcBotRawRatioForSymbol(b, capTier, ctx.sector);
      }
      const normScale =
        totalRawRatio > LocalMarketAdapter.MAX_INITIAL_FLOAT_RATIO
          ? LocalMarketAdapter.MAX_INITIAL_FLOAT_RATIO / totalRawRatio
          : 1.0;

      let targetLots = Math.max(1, Math.round(ctx.fundamental.floatLots * botRatio * normScale));
      if (bot.strategy === 'MOMENTUM_WHALE') {
        const capLots = getMomentumWhaleMaxLots(this, bot, ctx.symbol, ctx.fundamental.floatLots);
        targetLots = Math.min(targetLots, Math.max(1, Math.floor(capLots * 0.9)));
      }
      if (bot.strategy === 'RETAIL_SWARM') {
        const capLots = getRetailMaxLots(capTier, ctx.fundamental.floatLots);
        targetLots = Math.min(targetLots, Math.max(1, Math.floor(capLots * 0.9)));
      }
      this.accountManager.grantInitialPosition(bot.id, ctx.symbol, targetLots, refPrice);
    }
  }

  private grantExistingBotsHoldingsForSymbol(ctx: SymbolContext): void {
    if (ctx.isFutures || ctx.isEtf) return;
    const refPrice = ctx.engine.getRefPrice();
    if (refPrice <= 0) return;

    const capTier = this.getStockCapTier(ctx.symbol);
    const ratios = this.botProfiles.map((b) => ({
      bot: b,
      ratio: this.calcBotRawRatioForSymbol(b, capTier, ctx.sector),
    }));
    const totalRawRatio = ratios.reduce((sum, item) => sum + item.ratio, 0);
    if (totalRawRatio <= 0) return;

    const normScale =
      totalRawRatio > LocalMarketAdapter.MAX_INITIAL_FLOAT_RATIO
        ? LocalMarketAdapter.MAX_INITIAL_FLOAT_RATIO / totalRawRatio
        : 1.0;

    for (const { bot, ratio } of ratios) {
      if (ratio <= 0) continue;
      let targetLots = Math.max(1, Math.round(ctx.fundamental.floatLots * ratio * normScale));
      if (bot.strategy === 'MOMENTUM_WHALE') {
        const capLots = getMomentumWhaleMaxLots(this, bot, ctx.symbol, ctx.fundamental.floatLots);
        targetLots = Math.min(targetLots, Math.max(1, Math.floor(capLots * 0.9)));
      }
      if (bot.strategy === 'RETAIL_SWARM') {
        const capLots = getRetailMaxLots(capTier, ctx.fundamental.floatLots);
        targetLots = Math.min(targetLots, Math.max(1, Math.floor(capLots * 0.9)));
      }
      this.accountManager.grantInitialPosition(bot.id, ctx.symbol, targetLots, refPrice);
    }
  }

  getBotProfiles(): BotProfile[] {
    return this.botProfiles;
  }

  private registerFuturesContract(): void {
    const engine = new MatchingEngine(FUTURES_SYMBOL, INDEX_BASE_POINTS, INDEX_BASE_POINTS, true);
    engine.setCallAuctionMode(this.lastAppliedSession === 'PRE_OPEN' || this.lastAppliedSession === 'PRE_CLOSE');
    const aggregator = new CandleAggregator();
    const ob = engine.getOrderBookSnapshot();

    this.initDailyFlowBucket(FUTURES_SYMBOL);
    this.accountManager.updateSymbolConfig(FUTURES_SYMBOL, {
      makerFeeRate: 0.00001,
      takerFeeRate: 0.000025,
      taxRate: 0.00002,
      maxLeverage: 10,
      contractMultiplier: FUTURES_MULTIPLIER,
      fixedInitialMarginRate: FUTURES_MARGIN_RATE,
      maintenanceMarginRate: FUTURES_MARGIN_RATE * FUTURES_MAINT_RATIO_OF_INIT,
      isFutures: true,
    });
    this.accountManager.setMarketPrice(FUTURES_SYMBOL, INDEX_BASE_POINTS, ob.limitUp, ob.limitDown);
    this.attachEngineHooks(engine, FUTURES_SYMBOL, aggregator);

    const fundamental: FundamentalState = {
      symbol: FUTURES_SYMBOL,
      sector: 'FINANCE',
      model: 'PE',
      eps: 1000,
      bvps: 1000,
      minMultiple: 16,
      fairMultiple: 20,
      maxMultiple: 24,
      regimePhase: 0,
      epsGrowthRate: 0,
      intrinsicValue: INDEX_BASE_POINTS,
      totalCapitalLots: 500_000,
      floatLots: 500_000,
      liquidityScore: 2.5,
    };

    this.symbols.set(FUTURES_SYMBOL, {
      symbol: FUTURES_SYMBOL,
      name: FUTURES_NAME,
      sector: 'FINANCE',
      weightLots: 0,
      beta: 1.0,
      instMaxLots: 60_000,
      engine,
      aggregator,
      mmParams: {
        enabled: true,
        spreadTicks: 1,
        depthLevels: 45,
        baseOrderSize: 14,
        inventorySkewFactor: 0.3,
        maxInventory: 35_000,
      },
      fundamental,
      news: this.createDefaultNewsState(FUTURES_SYMBOL, 1),
      isFutures: true,
    });
  }

  isFuturesSymbol(symbol: string): boolean {
    return symbol === FUTURES_SYMBOL || Boolean(this.symbols.get(symbol)?.isFutures);
  }

  isEtfSymbol(symbol: string): boolean {
    return Boolean(this.symbols.get(symbol)?.isEtf);
  }

  /** 這一檔目前的跳動單位（ETF 固定 0.1；個股依價格級距、期貨 1 點）。 */
  getPriceTickSize(symbol: string): number {
    const ctx = this.symbols.get(symbol);
    if (!ctx) return 0.1;
    return ctx.engine.getPriceTick();
  }

  getEtfInfo(symbol: string): {
    symbol: string;
    leverage: number;
    benchmarkSymbol: string;
    anchor: number;
  } | null {
    const ctx = this.symbols.get(symbol);
    if (!ctx || !ctx.isEtf) return null;
    return {
      symbol,
      leverage: ctx.etfLeverage ?? 1,
      benchmarkSymbol: ctx.etfBenchmarkSymbol ?? INDEX_SYMBOL,
      anchor: this.getEtfAnchorPrice(symbol),
    };
  }

  /**
   * ETF 理論錨點＝ETF 昨收 × (1 + 基準指數當日漲跌幅 × 槓桿)。
   * 錨點仍受 ETF 自己的漲跌停限制（原型 ±10%、正三倍 ±30%），不能無限放大。
   */
  getEtfAnchorPrice(symbol: string): number {
    const ctx = this.symbols.get(symbol);
    if (!ctx) return 0;
    if (!ctx.isEtf) return ctx.engine.getRefPrice();

    const leverage = ctx.etfLeverage ?? 1;
    // 試撮時 indexLastPoints 不會動（沒有成交），ETF 錨點要跟「當下試撮模擬指數」走，
    // 否則收盤競價會停在 13:25 的舊價位。
    const indexQuote = this.getIndexQuote(ctx.etfBenchmarkSymbol ?? INDEX_SYMBOL, true);
    const indexChangePct =
      indexQuote.refPoints > 0
        ? (indexQuote.lastPoints - indexQuote.refPoints) / indexQuote.refPoints
        : 0;
    const raw = ctx.engine.getRefPrice() * (1 + indexChangePct * leverage);
    const ob = ctx.engine.getOrderBookSnapshot(1);
    return TickSystem.snapPrice(
      Math.max(ob.limitDown, Math.min(ob.limitUp, raw)),
      false,
      LocalMarketAdapter.ETF_TICK_SIZE
    );
  }

  getFuturesSettlementInfo(): {
    settleIntervalDays: number;
    currentDay: number;
    daysUntilSettlement: number;
    isSettlementDay: boolean;
    multiplier: number;
    initialMarginRate: number;
    maintenanceMarginRatioOfInitial: number;
  } {
    const currentDay = this.getGameClock().tradingDay;
    const mod = currentDay % FUTURES_SETTLE_DAYS;
    const isSettlementDay = mod === 0;
    const daysUntilSettlement = isSettlementDay ? 0 : FUTURES_SETTLE_DAYS - mod;
    return {
      settleIntervalDays: FUTURES_SETTLE_DAYS,
      currentDay,
      daysUntilSettlement,
      isSettlementDay,
      multiplier: FUTURES_MULTIPLIER,
      initialMarginRate: FUTURES_MARGIN_RATE,
      maintenanceMarginRatioOfInitial: FUTURES_MAINT_RATIO_OF_INIT,
    };
  }

  private calcActiveMultiple(
    f: Pick<FundamentalState, 'minMultiple' | 'fairMultiple' | 'maxMultiple' | 'regimePhase'>
  ): number {
    const wave = Math.sin(f.regimePhase);
    if (wave >= 0) {
      return f.fairMultiple + (f.maxMultiple - f.fairMultiple) * wave * 0.72;
    }
    return f.fairMultiple + (f.fairMultiple - f.minMultiple) * wave * 0.72;
  }

  private calcIntrinsicValue(
    f: Pick<
      FundamentalState,
      'model' | 'bvps' | 'eps' | 'minMultiple' | 'fairMultiple' | 'maxMultiple' | 'regimePhase'
    >
  ): number {
    const activeMult = this.calcActiveMultiple(f);
    const raw = f.model === 'PB' ? f.bvps * activeMult : f.eps * activeMult;
    return TickSystem.snapPrice(Math.max(1, raw));
  }

  private calcLiquidityScore(floatLots: number, refPrice: number): number {
    const lotFactor = Math.sqrt(Math.max(5_000, floatLots) / 220_000);
    const priceFactor = Math.pow(150 / Math.max(10, refPrice), 0.25);
    const raw = lotFactor * priceFactor;
    return Math.round(Math.max(0.2, Math.min(3.5, raw)) * 100) / 100;
  }

  private createDefaultNewsState(symbol: string, day = 1): NewsSentimentState {
    return {
      symbol,
      headline: '目前無重大突發消息（市場依本益比區間與籌碼分級運行）',
      sentimentScore: 0,
      valuationMultiplier: 1.0,
      momentumBias: 0,
      decayPerDay: 0.35,
      updatedAtDay: day,
    };
  }

  private pushNewsFeed(
    category: NewsCategory,
    targetLabel: string,
    headline: string,
    sentimentScore: number,
    customTimeLabel?: string
  ): NewsFeedItem {
    const clock = this.getGameClock();
    const item: NewsFeedItem = {
      id: `news_${++this.newsSeq}_${this.getSimTimestamp()}`,
      day: clock.tradingDay,
      timeLabel: customTimeLabel ?? clock.formattedTime.replace(/^Day \d+\s+/, ''),
      category,
      targetLabel,
      headline,
      sentimentScore: Math.round(sentimentScore * 100) / 100,
    };
    this.newsFeed.unshift(item);
    if (this.newsFeed.length > 40) {
      this.newsFeed.length = 40;
    }
    return item;
  }

  getNewsFeed(limit = 20): NewsFeedItem[] {
    return this.newsFeed.slice(0, limit);
  }

  applyNewsEvent(symbol: string, event: NewsEventInput): StockValuationSummary {
    const ctx = this.requireSymbol(symbol);
    const day = this.getGameClock().tradingDay;
    const clampedScore = clampVal(event.sentimentScore, -1, 1);
    const clampedImpact = clampVal(event.valuationImpactPct, -0.5, 0.8);
    const bias =
      event.momentumBias !== undefined
        ? clampVal(event.momentumBias, -1, 1)
        : clampedScore;

    const currVal = Math.sin(ctx.fundamental.regimePhase);
    const nextVal = clampVal(currVal + clampedScore * 0.35, -1, 1);
    ctx.fundamental.regimePhase = Math.asin(nextVal);
    if (!ctx.isFutures) {
      const updatedIdio = clampVal(nextVal - 0.55 * this.marketRegime, -1, 1);
      this.stockIdioRegime.set(symbol, updatedIdio);
    }
    ctx.fundamental.intrinsicValue = this.calcIntrinsicValue(ctx.fundamental);

    this.shiftFearIndex(-clampedScore * 5.0);

    ctx.news = {
      symbol,
      headline: event.headline,
      sentimentScore: Math.round(clampedScore * 100) / 100,
      valuationMultiplier: Math.round((1 + clampedImpact) * 10000) / 10000,
      momentumBias: Math.round(bias * 0.7 * 100) / 100,
      decayPerDay: clampVal(event.decayPerDay ?? 0.35, 0.05, 1),
      updatedAtDay: day,
    };

    return this.getStockValuation(symbol)!;
  }

  /**
   * 全市場消息（例：國安基金護盤）：一次套用到所有現貨。
   * 恐慌指數只在最後扣一次，避免 18 檔各扣一次把恐慌直接歸零。
   */
  private applyMarketWideNews(event: NewsEventInput): void {
    const day = this.getGameClock().tradingDay;
    const score = clampVal(event.sentimentScore, -1, 1);
    const impact = clampVal(event.valuationImpactPct, -0.5, 0.8);
    const bias = clampVal(event.momentumBias ?? score, -1, 1);
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      ctx.news = {
        symbol: ctx.symbol,
        headline: event.headline,
        sentimentScore: Math.round(score * 100) / 100,
        valuationMultiplier: Math.round((1 + impact) * 10000) / 10000,
        momentumBias: Math.round(bias * 0.7 * 100) / 100,
        decayPerDay: clampVal(event.decayPerDay ?? 0.35, 0.05, 1),
        updatedAtDay: day,
      };
    }
    this.shiftFearIndex(-score * 5.0);
    this.marketRegime = clampVal(this.marketRegime + score * 0.25, -1, 1);
  }

  getStockValuation(symbol: string): StockValuationSummary | null {
    if (this.isIndexSymbol(symbol) || this.isFuturesSymbol(symbol)) return null;
    const ctx = this.symbols.get(symbol);
    if (!ctx) return null;

    const lastPrice = ctx.engine.getOrderBookSnapshot().lastPrice;
    const baseUnit =
      ctx.fundamental.model === 'PB'
        ? Math.max(0.01, ctx.fundamental.bvps)
        : Math.max(0.01, ctx.fundamental.eps);

    const sentimentScale = this.getMarketSentiment().valuationScale;
    const combinedMult = ctx.news.valuationMultiplier * sentimentScale;

    const effectiveFairValue = TickSystem.snapPrice(
      Math.max(1, ctx.fundamental.intrinsicValue * combinedMult)
    );
    const fairValueLow = TickSystem.snapPrice(
      Math.max(1, baseUnit * ctx.fundamental.minMultiple * combinedMult)
    );
    const fairValueHigh = TickSystem.snapPrice(
      Math.max(fairValueLow + 1, baseUnit * ctx.fundamental.maxMultiple * combinedMult)
    );

    const currentMultiple = Math.round((lastPrice / baseUnit) * 100) / 100;
    const premiumPct =
      effectiveFairValue > 0
        ? Math.round(((lastPrice - effectiveFairValue) / effectiveFairValue) * 10000) / 100
        : 0;

    const marketCapBillion =
      Math.round(((ctx.fundamental.totalCapitalLots * lastPrice) / 100_000) * 10) / 10;
    const floatRatioPct =
      ctx.fundamental.totalCapitalLots > 0
        ? Math.round((ctx.fundamental.floatLots / ctx.fundamental.totalCapitalLots) * 1000) / 10
        : 0;

    return {
      fundamental: structuredClone(ctx.fundamental),
      news: structuredClone(ctx.news),
      effectiveFairValue,
      fairValueLow,
      fairValueHigh,
      currentMultiple,
      premiumPct,
      marketCapBillion,
      floatRatioPct,
    };
  }

  getSectors(): SectorMeta[] {
    return SECTORS.map((s) => ({ ...s }));
  }

  getSectorComponents(sectorIndexSymbol: string): { symbol: string; name: string }[] {
    const secCtx = this.sectorIndices.get(sectorIndexSymbol);
    if (!secCtx) return [];
    return Array.from(this.symbols.values())
      .filter((s) => !s.isFutures && !s.isEtf && s.sector === secCtx.meta.id)
      .map((s) => ({ symbol: s.symbol, name: s.name }));
  }

  private resolveParticipantGroup(accountId: string): ParticipantGroup {
    return this.accountGroupMap.get(accountId) ?? 'RETAIL';
  }

  private createEmptyFlowRecord(): Record<ParticipantGroup, DailyFlowStat> {
    const rec = {} as Record<ParticipantGroup, DailyFlowStat>;
    for (const meta of PARTICIPANT_META) {
      rec[meta.group] = {
        group: meta.group,
        label: meta.label,
        buyQty: 0,
        buyAmount: 0,
        sellQty: 0,
        sellAmount: 0,
      };
    }
    return rec;
  }

  private initDailyFlowBucket(symbol: string): Record<ParticipantGroup, DailyFlowStat> {
    let bucket = this.dailyFlows.get(symbol);
    if (!bucket) {
      bucket = this.createEmptyFlowRecord();
      this.dailyFlows.set(symbol, bucket);
    }
    return bucket;
  }

  private archiveCurrentDailyFlowsToHistory(completedDay: number): void {
    if (completedDay <= 0) return;
    const snapshotBySymbol: Record<string, Record<ParticipantGroup, DailyFlowStat>> = {};
    for (const [sym, rec] of this.dailyFlows.entries()) {
      snapshotBySymbol[sym] = structuredClone(rec);
    }
    this.flowHistoryByDay.set(completedDay, snapshotBySymbol);

    while (this.flowHistoryByDay.size > LocalMarketAdapter.MAX_FLOW_HISTORY_DAYS) {
      const oldestDay = this.flowHistoryByDay.keys().next().value;
      if (oldestDay === undefined) break;
      this.flowHistoryByDay.delete(oldestDay);
    }
  }

  getAvailableFlowDays(): number[] {
    return Array.from(this.flowHistoryByDay.keys()).sort((a, b) => b - a);
  }

  private resetAllDailyFlows(): void {
    this.dailyFlows.clear();
    this.initDailyFlowBucket(INDEX_SYMBOL);
    for (const secIdxSym of this.sectorIndices.keys()) {
      this.initDailyFlowBucket(secIdxSym);
    }
    for (const sym of this.symbols.keys()) {
      this.initDailyFlowBucket(sym);
    }
  }

  private recordDailyFlow(trade: Trade): void {
    const buyerGroup = this.resolveParticipantGroup(trade.buyerAccountId);
    const sellerGroup = this.resolveParticipantGroup(trade.sellerAccountId);
    const unitScale = this.isFuturesSymbol(trade.symbol) ? FUTURES_MULTIPLIER : 1000;
    const grossAmount = trade.price * trade.quantity * unitScale;

    const symBucket = this.initDailyFlowBucket(trade.symbol);
    symBucket[buyerGroup].buyQty += trade.quantity;
    symBucket[buyerGroup].buyAmount += grossAmount;
    symBucket[sellerGroup].sellQty += trade.quantity;
    symBucket[sellerGroup].sellAmount += grossAmount;

    if (this.isFuturesSymbol(trade.symbol)) {
      return;
    }

    const symCtx = this.symbols.get(trade.symbol);
    if (symCtx && !symCtx.isEtf) {
      const secIdxSym = this.sectorIdToIndexSym.get(symCtx.sector);
      if (secIdxSym) {
        const secBucket = this.initDailyFlowBucket(secIdxSym);
        secBucket[buyerGroup].buyQty += trade.quantity;
        secBucket[buyerGroup].buyAmount += grossAmount;
        secBucket[sellerGroup].sellQty += trade.quantity;
        secBucket[sellerGroup].sellAmount += grossAmount;
      }
    }

    const idxBucket = this.initDailyFlowBucket(INDEX_SYMBOL);
    idxBucket[buyerGroup].buyQty += trade.quantity;
    idxBucket[buyerGroup].buyAmount += grossAmount;
    idxBucket[sellerGroup].sellQty += trade.quantity;
    idxBucket[sellerGroup].sellAmount += grossAmount;
  }

  private formatFlowRowsFromBucket(
    symbol: string,
    bucket?: Record<ParticipantGroup, DailyFlowStat>
  ): DailyFlowRow[] {
    const resolvedBucket = bucket ?? this.createEmptyFlowRecord();
    const unitScale = this.isFuturesSymbol(symbol) ? FUTURES_MULTIPLIER : 1000;
    return PARTICIPANT_META.map((meta) => {
      const s = resolvedBucket[meta.group] ?? {
        group: meta.group,
        label: meta.label,
        buyQty: 0,
        buyAmount: 0,
        sellQty: 0,
        sellAmount: 0,
      };
      const avgBuyPrice =
        s.buyQty > 0 ? Math.round((s.buyAmount / (s.buyQty * unitScale)) * 100) / 100 : 0;
      const avgSellPrice =
        s.sellQty > 0 ? Math.round((s.sellAmount / (s.sellQty * unitScale)) * 100) / 100 : 0;
      return {
        group: meta.group,
        label: meta.label,
        buyQty: s.buyQty,
        buyAmount: s.buyAmount,
        avgBuyPrice,
        sellQty: s.sellQty,
        sellAmount: s.sellAmount,
        avgSellPrice,
        netQty: s.buyQty - s.sellQty,
        netAmount: s.buyAmount - s.sellAmount,
      };
    });
  }

  getDailyInstitutionalFlow(symbol = INDEX_SYMBOL, day?: number): DailyFlowRow[] {
    if (day !== undefined) {
      const dayMap = this.flowHistoryByDay.get(day);
      return this.formatFlowRowsFromBucket(symbol, dayMap?.[symbol]);
    }
    return this.formatFlowRowsFromBucket(symbol, this.dailyFlows.get(symbol));
  }

  private recomputeAllIndexBaseCaps(): void {
    let totalCap = 0;
    const sectorCaps = new Map<SectorId, number>();

    for (const ctx of this.symbols.values()) {
      // ETF 的市值由成分股衍生，計入會讓大盤重複加權（老大 12-09 定）。
      if (ctx.isFutures || ctx.isEtf) continue;
      const cap = ctx.engine.getRefPrice() * ctx.weightLots;
      totalCap += cap;
      sectorCaps.set(ctx.sector, (sectorCaps.get(ctx.sector) ?? 0) + cap);
    }

    this.indexBaseCap = totalCap > 0 ? totalCap / INDEX_BASE_POINTS : 1;

    for (const secCtx of this.sectorIndices.values()) {
      const sCap = sectorCaps.get(secCtx.meta.id) ?? 0;
      secCtx.baseCap = sCap > 0 ? sCap / SECTOR_INDEX_BASE_POINTS : 1;
      secCtx.refPoints = SECTOR_INDEX_BASE_POINTS;
      secCtx.lastPoints = SECTOR_INDEX_BASE_POINTS;
    }
  }

  /** 目前全市場現貨總市值（排除期貨與 ETF）。 */
  private calcCurrentIndexCap(): number {
    let currentCap = 0;
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      currentCap += ctx.engine.getOrderBookSnapshot().lastPrice * ctx.weightLots;
    }
    return currentCap;
  }

  private calcCurrentIndexPoints(): number {
    const raw = this.calcCurrentIndexCap() / this.indexBaseCap;
    return Math.round(raw * 100) / 100;
  }

  getSimulatedIndexPoints(): number {
    let currentCap = 0;
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const ob = ctx.engine.getOrderBookSnapshot(1);
      const p =
        ob.isSimulated && ob.simulatedPrice !== undefined
          ? ob.simulatedPrice
          : ob.lastPrice;
      currentCap += p * ctx.weightLots;
    }
    const raw = currentCap / this.indexBaseCap;
    return Math.round(raw * 100) / 100;
  }

  private calcCurrentSectorCap(sectorId: SectorId): number {
    let currentCap = 0;
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      if (ctx.sector === sectorId) {
        currentCap += ctx.engine.getOrderBookSnapshot().lastPrice * ctx.weightLots;
      }
    }
    return currentCap;
  }

  private calcCurrentSectorPoints(sectorId: SectorId): number {
    const secIdxSym = this.sectorIdToIndexSym.get(sectorId);
    if (!secIdxSym) return SECTOR_INDEX_BASE_POINTS;
    const secCtx = this.sectorIndices.get(secIdxSym);
    if (!secCtx) return SECTOR_INDEX_BASE_POINTS;

    const raw = this.calcCurrentSectorCap(sectorId) / secCtx.baseCap;
    return Math.round(raw * 100) / 100;
  }

  private onComponentTrade(trade: Trade): void {
    if (this.isFuturesSymbol(trade.symbol)) return;
    // ETF 不進指數，也不該污染板塊指數的成交紀錄。
    if (this.isEtfSymbol(trade.symbol)) return;

    const newIndex = this.calcCurrentIndexPoints();
    this.indexLastPoints = newIndex;
    const { dayIndex, intradayMinute } = this.getCurrentMarketClock();
    const turnoverBillion = (trade.price * trade.quantity) / 100_000;

    this.indexAggregator.onTradeWithMarketClock(
      {
        ...trade,
        symbol: INDEX_SYMBOL,
        price: newIndex,
        quantity: turnoverBillion,
      },
      dayIndex,
      intradayMinute
    );

    const symCtx = this.symbols.get(trade.symbol);
    if (symCtx) {
      const secIdxSym = this.sectorIdToIndexSym.get(symCtx.sector);
      const secCtx = secIdxSym ? this.sectorIndices.get(secIdxSym) : undefined;
      if (secCtx) {
        const newSecPts = this.calcCurrentSectorPoints(symCtx.sector);
        secCtx.lastPoints = newSecPts;
        secCtx.aggregator.onTradeWithMarketClock(
          {
            ...trade,
            symbol: secCtx.meta.indexSymbol,
            price: newSecPts,
            quantity: turnoverBillion,
          },
          dayIndex,
          intradayMinute
        );
      }
    }
  }

  private attachEngineHooks(engine: MatchingEngine, symbol: string, aggregator: CandleAggregator): void {
    engine.setStopTriggerValidator((stopOrder) => {
      const rem = stopOrder.quantity - stopOrder.filledQuantity;
      if (rem <= 0) return false;
      const openOrders = this.getTrackedOpenOrdersForAccount(stopOrder.accountId);
      if (
        !this.accountManager.canPlaceOrder(
          stopOrder.accountId,
          stopOrder.symbol,
          stopOrder.side,
          undefined,
          rem,
          openOrders,
          'MARKET'
        )
      ) {
        return false;
      }
      return this.hasEnoughBorrowLotsForOrder(stopOrder.accountId, stopOrder.symbol, stopOrder.side, rem);
    });

    engine.onTrade((trade, buyOrder, sellOrder) => {
      const clock = this.getGameClock();
      trade.timeLabel = clock.formattedTime.replace(/^Day \d+\s+/, '');
      this.accountManager.onTrade(trade, buyOrder, sellOrder);
      if (buyOrder.status === 'FILLED' || buyOrder.status === 'CANCELED') {
        this.untrackAccountOrder(buyOrder.accountId, buyOrder.id);
      }
      if (sellOrder.status === 'FILLED' || sellOrder.status === 'CANCELED') {
        this.untrackAccountOrder(sellOrder.accountId, sellOrder.id);
      }
      this.recordDailyFlow(trade);
      const { dayIndex, intradayMinute } = this.getCurrentMarketClock();
      aggregator.onTradeWithMarketClock(trade, dayIndex, intradayMinute);
      this.onComponentTrade(trade);
      void symbol;
    });
  }

  isIndexSymbol(symbol: string): boolean {
    return symbol === INDEX_SYMBOL || this.sectorIndices.has(symbol);
  }

  isSectorIndexSymbol(symbol: string): boolean {
    return this.sectorIndices.has(symbol);
  }

  /** 是否在集合競價（開盤／收盤試撮）時段。 */
  isCallAuctionSession(): boolean {
    const session = this.getGameClock().session;
    return session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  }

  /**
   * `includeSimulated`＝試撮時把 `lastPoints` 換成「依各股試撮模擬價算出的指數」。
   * 只用於顯示與 ETF 錨點，不動 `indexLastPoints`／K 線。
   */
  getIndexQuote(symbol = INDEX_SYMBOL, includeSimulated = false): {
    symbol: string;
    name: string;
    refPoints: number;
    lastPoints: number;
    change: number;
    changePct: number;
    limitUp: number;
    limitDown: number;
  } {
    const secCtx = this.sectorIndices.get(symbol);
    if (secCtx) {
      const change = Math.round((secCtx.lastPoints - secCtx.refPoints) * 100) / 100;
      const changePct =
        secCtx.refPoints > 0 ? Math.round((change / secCtx.refPoints) * 10000) / 100 : 0;
      return {
        symbol: secCtx.meta.indexSymbol,
        name: secCtx.meta.name,
        refPoints: secCtx.refPoints,
        lastPoints: secCtx.lastPoints,
        change,
        changePct,
        limitUp: Math.round(secCtx.refPoints * 1.1 * 100) / 100,
        limitDown: Math.round(secCtx.refPoints * 0.9 * 100) / 100,
      };
    }

    const lastPoints =
      includeSimulated && this.isCallAuctionSession()
        ? this.getSimulatedIndexPoints()
        : this.indexLastPoints;
    const change = Math.round((lastPoints - this.indexRefPoints) * 100) / 100;
    const changePct =
      this.indexRefPoints > 0 ? Math.round((change / this.indexRefPoints) * 10000) / 100 : 0;
    return {
      symbol: INDEX_SYMBOL,
      name: INDEX_NAME,
      refPoints: this.indexRefPoints,
      lastPoints,
      change,
      changePct,
      limitUp: Math.round(this.indexRefPoints * 1.1 * 100) / 100,
      limitDown: Math.round(this.indexRefPoints * 0.9 * 100) / 100,
    };
  }

  getSymbolBeta(symbol: string): number {
    return this.symbols.get(symbol)?.beta ?? 1.0;
  }

  getInstMaxLots(symbol: string): number {
    return this.symbols.get(symbol)?.instMaxLots ?? 20_000;
  }

  private resolveSessionAt(realSec: number): {
    dayIndex: number;
    dayElapsed: number;
    session: MarketSession;
    remainingInSession: number;
  } {
    const cycle = LocalMarketAdapter.FULL_CYCLE_REAL_SEC;
    const t0 = LocalMarketAdapter.PRE_OPEN_REAL_SEC;
    const t1 = t0 + LocalMarketAdapter.TRADING_REAL_SEC;
    const t2 = t1 + LocalMarketAdapter.PRE_CLOSE_REAL_SEC;

    const safeSec = Math.max(0, realSec);
    const dayIndex = Math.floor(safeSec / cycle);
    const dayElapsed = safeSec % cycle;

    if (dayElapsed < t0) {
      return { dayIndex, dayElapsed, session: 'PRE_OPEN', remainingInSession: Math.ceil(t0 - dayElapsed) };
    }
    if (dayElapsed < t1) {
      return { dayIndex, dayElapsed, session: 'TRADING', remainingInSession: Math.ceil(t1 - dayElapsed) };
    }
    if (dayElapsed < t2) {
      return { dayIndex, dayElapsed, session: 'PRE_CLOSE', remainingInSession: Math.ceil(t2 - dayElapsed) };
    }
    return { dayIndex, dayElapsed, session: 'CLOSED', remainingInSession: Math.ceil(cycle - dayElapsed) };
  }

  private getCurrentMarketClock(): { dayIndex: number; intradayMinute: number } {
    const info = this.resolveSessionAt(this.totalRealSec);
    const t0 = LocalMarketAdapter.PRE_OPEN_REAL_SEC;
    const tradingSec = LocalMarketAdapter.TRADING_REAL_SEC;

    if (info.session === 'PRE_OPEN') {
      return { dayIndex: info.dayIndex, intradayMinute: 0 };
    }
    if (info.session === 'TRADING') {
      const progress = Math.max(0, Math.min(1, (info.dayElapsed - t0) / tradingSec));
      return {
        dayIndex: info.dayIndex,
        intradayMinute: Math.min(239, Math.floor(progress * CandleAggregator.TRADING_MINUTES_PER_DAY)),
      };
    }
    return { dayIndex: info.dayIndex, intradayMinute: CandleAggregator.TRADING_MINUTES_PER_DAY };
  }

  /**
   * 國安基金護盤（老大 12-09 二次定）：看最近 15 個交易日的峰值，回落 ≥20% 就啟動一次。
   * 舊版看開局以來的歷史高點、還要連 3 天都在 -20% 以下，金融海嘯跌十幾 % 就反彈，
   * 永遠等不到第 3 天，所以乾脆改成「15 天內峰值 -20%」立即觸發。
   * 回落收斂到 10% 以內才會重新武裝，同一波崩跌只救一次。
   */
  private checkNationalFundStabilization(newDay: number): string | null {
    const current = this.calcCurrentIndexPoints();
    const last = this.indexCloseHistory[this.indexCloseHistory.length - 1];
    if (!last || last.day !== newDay) {
      this.indexCloseHistory.push({ day: newDay, points: current });
      while (this.indexCloseHistory.length > 15) this.indexCloseHistory.shift();
    }
    const peak = Math.max(...this.indexCloseHistory.map((c) => c.points));
    this.indexPeakPoints = peak;
    const drawdown = peak > 0 ? (peak - current) / peak : 0;

    if (drawdown >= 0.2) this.indexDeepDrawdownDays += 1;
    else this.indexDeepDrawdownDays = 0;
    if (drawdown < 0.1) this.nationalFundArmed = true;

    if (newDay <= 1 || !this.nationalFundArmed || drawdown < 0.2) return null;
    this.nationalFundArmed = false;

    const pct = (drawdown * 100).toFixed(1);
    const headline = `【國安基金】台股自 15 日內高點回落 ${pct}%，國安基金宣布啟動護盤、授權 5,000 億元進場穩定市場`;
    this.applyMarketWideNews({
      headline,
      sentimentScore: 0.9,
      valuationImpactPct: 0.09,
      momentumBias: 0.8,
      decayPerDay: 0.16,
    });
    this.pushNewsFeed('MACRO', '國安基金', headline, 0.9, '08:30:00');
    return headline;
  }

  private triggerScheduledDayEvents(newDay: number): string[] {
    const alerts: string[] = [];

    const nationalFundAlert = this.checkNationalFundStabilization(newDay);
    if (nationalFundAlert) alerts.push(nationalFundAlert);

    if (newDay > 1 && newDay % 15 === 0) {
      let beatCount = 0;
      let missCount = 0;
      const highlights: string[] = [];

      for (const [symbol, ctx] of this.symbols.entries()) {
        if (ctx.isFutures || ctx.isEtf) continue;
        const beforeVal = this.getStockValuation(symbol)!;
        const prePremiumPct = beforeVal.premiumPct;

        const surprisePct = (this.rng.next() - 0.42) * 0.25;
        const permFactor = 1 + surprisePct * 0.55;

        if (ctx.fundamental.model === 'PB') {
          ctx.fundamental.bvps = Math.max(1, Math.round(ctx.fundamental.bvps * permFactor * 100) / 100);
        } else {
          ctx.fundamental.eps = Math.max(0.1, Math.round(ctx.fundamental.eps * permFactor * 100) / 100);
        }
        ctx.fundamental.intrinsicValue = this.calcIntrinsicValue(ctx.fundamental);
        ctx.reportSurprises = [...(ctx.reportSurprises ?? []), surprisePct].slice(-2);

        let effectiveSurprise = surprisePct;
        let exhaustedNote = '';
        if (prePremiumPct > 6 && surprisePct > 0 && surprisePct < 0.06) {
          effectiveSurprise = -surprisePct * 0.8;
          exhaustedNote = '（前波漲多利多出盡）';
        }

        const sentiment = clampVal(effectiveSurprise * 5.5, -1, 1);
        const impactPct = clampVal(effectiveSurprise * 0.85, -0.18, 0.22);
        const pctDisplay = `${surprisePct >= 0 ? '+' : ''}${(surprisePct * 100).toFixed(1)}%`;
        const tag = surprisePct >= 0.02 ? '優於預期' : surprisePct <= -0.02 ? '低於預期' : '符合預期';
        const headline = `【Day ${newDay} 營收快報】${symbol} ${ctx.name} 單月營收表現${tag}（驚喜度 ${pctDisplay}）${exhaustedNote}`;

        this.applyNewsEvent(symbol, {
          headline,
          sentimentScore: sentiment,
          valuationImpactPct: impactPct,
          decayPerDay: 0.35,
        });
        this.pushNewsFeed('EARNINGS', `${symbol} ${ctx.name}`, headline, sentiment, '08:30:00');

        if (surprisePct >= 0.02) beatCount++;
        else if (surprisePct <= -0.02) missCount++;

        if (Math.abs(surprisePct) >= 0.05) {
          highlights.push(`${symbol}${surprisePct > 0 ? '▲' : '▼'}${Math.abs(surprisePct * 100).toFixed(0)}%`);
        }
      }

      const summaryHeadline = `【財報日總覽】Day ${newDay} 全市場月營收公布（${beatCount} 家超預期 / ${missCount} 家低於預期）${highlights.length ? '｜焦點：' + highlights.join('、') : ''}`;
      this.pushNewsFeed('EARNINGS', '全市場財報', summaryHeadline, (beatCount - missCount) / 6, '08:30:00');
      alerts.push(summaryHeadline);
    }

    if (newDay > 1 && newDay % 35 === 0) {
      let qBeat = 0;
      let qMiss = 0;
      const qHighlights: string[] = [];

      for (const [symbol, ctx] of this.symbols.entries()) {
        if (ctx.isFutures || ctx.isEtf) continue;
        const history = ctx.reportSurprises ?? [];
        const pastAvg = history.length > 0 ? history.reduce((sum, v) => sum + v, 0) / history.length : 0;
        // 前面兩次財報開得越好，這次偏多的機率越高（10%～90%）。
        const upProb = clampVal(0.5 + pastAvg * 6, 0.1, 0.9);
        const up = this.rng.next() < upProb;
        // 季報幅度 5%～20%，越大機率越低（u^3：>15% 約 13%、>18% 約 5%）。
        const magnitude = 0.05 + 0.15 * Math.pow(this.rng.next(), 3);
        const signedPct = up ? magnitude : -magnitude;
        const permFactor = 1 + signedPct;

        if (ctx.fundamental.model === 'PB') {
          ctx.fundamental.bvps = Math.max(1, Math.round(ctx.fundamental.bvps * permFactor * 100) / 100);
        } else {
          ctx.fundamental.eps = Math.max(0.1, Math.round(ctx.fundamental.eps * permFactor * 100) / 100);
        }
        ctx.fundamental.intrinsicValue = this.calcIntrinsicValue(ctx.fundamental);
        ctx.reportSurprises = [...history, signedPct].slice(-2);

        const sentiment = clampVal(signedPct * 4.2, -1, 1);
        const impactPct = clampVal(signedPct * 0.9, -0.25, 0.25);
        const metric = ctx.fundamental.model === 'PB' ? '每股淨值' : '單季 EPS';
        const pctDisplay = `${up ? '+' : '-'}${(magnitude * 100).toFixed(1)}%`;
        const headline = `【Day ${newDay} 季報】${symbol} ${ctx.name} ${metric} ${pctDisplay}（${up ? '優於' : '低於'}市場預期）`;

        this.applyNewsEvent(symbol, {
          headline,
          sentimentScore: sentiment,
          valuationImpactPct: impactPct,
          decayPerDay: 0.32,
        });
        this.pushNewsFeed('EARNINGS', `${symbol} ${ctx.name}`, headline, sentiment, '08:30:00');

        if (up) qBeat++;
        else qMiss++;
        if (magnitude >= 0.12) {
          qHighlights.push(`${symbol}${up ? '▲' : '▼'}${Math.round(magnitude * 100)}%`);
        }
      }

      const qSummary = `【財報日總覽】Day ${newDay} 全市場季報公布（${qBeat} 家優於預期 / ${qMiss} 家低於預期）${qHighlights.length ? '｜焦點：' + qHighlights.join('、') : ''}`;
      this.pushNewsFeed('EARNINGS', '全市場財報', qSummary, (qBeat - qMiss) / 6, '08:30:00');
      alerts.push(qSummary);
    }

    if (newDay > 1 && newDay % 30 === 0) {
      const tpl = MACRO_RATE_TEMPLATES[Math.floor(this.rng.next() * MACRO_RATE_TEMPLATES.length)];
      for (const [symbol, ctx] of this.symbols.entries()) {
        if (ctx.isFutures || ctx.isEtf) continue;
        const impactPct =
          ctx.sector === 'FINANCE'
            ? tpl.financeImpactPct
            : ctx.sector === 'SHIPPING'
              ? tpl.shippingImpactPct
              : tpl.techImpactPct;

        const stockSentiment = clampVal(impactPct * 10, -1, 1);
        this.applyNewsEvent(symbol, {
          headline: tpl.headline,
          sentimentScore: stockSentiment,
          valuationImpactPct: impactPct,
          decayPerDay: 0.25,
        });
      }
      this.pushNewsFeed('MACRO', '總經利率', tpl.headline, tpl.sentiment, '08:30:00');
      alerts.push(tpl.headline);
    }

    return alerts;
  }

  private checkIntradayRandomNews(): NewsFeedItem | null {
    const clock = this.getGameClock();
    if (clock.session !== 'TRADING') return null;

    const { dayIndex, intradayMinute } = this.getCurrentMarketClock();
    const tradingDay = dayIndex + 1;

    if (this.flashRolledDay !== tradingDay) {
      this.flashRolledDay = tradingDay;
      this.flashTriggerMinute =
        this.rng.next() < 0.13 ? 10 + Math.floor(this.rng.next() * 210) : -1;
    }

    if (this.flashTriggerMinute >= 0 && intradayMinute >= this.flashTriggerMinute) {
      this.flashTriggerMinute = -1;
      const tpl = STOCK_FLASH_TEMPLATES[Math.floor(this.rng.next() * STOCK_FLASH_TEMPLATES.length)];
      const ctx = this.symbols.get(tpl.symbol);
      if (ctx) {
        this.applyNewsEvent(tpl.symbol, {
          headline: tpl.headline,
          sentimentScore: tpl.sentiment,
          valuationImpactPct: tpl.impactPct,
          momentumBias: tpl.sentiment,
          decayPerDay: 0.25,
        });
        return this.pushNewsFeed('FLASH', `${tpl.symbol} ${ctx.name}`, tpl.headline, tpl.sentiment);
      }
    }

    if (this.sectorRolledDay !== tradingDay) {
      this.sectorRolledDay = tradingDay;
      this.sectorTriggerMinute =
        this.rng.next() < 0.08 ? 15 + Math.floor(this.rng.next() * 200) : -1;
    }

    if (this.sectorTriggerMinute >= 0 && intradayMinute >= this.sectorTriggerMinute) {
      this.sectorTriggerMinute = -1;
      const tpl = SECTOR_NEWS_TEMPLATES[Math.floor(this.rng.next() * SECTOR_NEWS_TEMPLATES.length)];
      const secMeta = SECTORS.find((s) => s.id === tpl.sector);
      for (const [symbol, ctx] of this.symbols.entries()) {
        if (!ctx.isFutures && ctx.sector === tpl.sector) {
          this.applyNewsEvent(symbol, {
            headline: tpl.headline,
            sentimentScore: tpl.sentiment,
            valuationImpactPct: tpl.impactPct,
            momentumBias: tpl.sentiment * 0.9,
            decayPerDay: 0.3,
          });
        }
      }
      return this.pushNewsFeed('SECTOR', secMeta?.name ?? tpl.sector, tpl.headline, tpl.sentiment);
    }

    return null;
  }

  private handleFuturesSettlementIfDue(tradingDay: number): string | null {
    if (tradingDay % FUTURES_SETTLE_DAYS !== 0) return null;
    const settlePrice = TickSystem.snapPrice(this.indexLastPoints, true);
    const res = this.accountManager.settleFuturesAtPrice(
      FUTURES_SYMBOL,
      settlePrice,
      this.defaultPlayerId
    );

    let canceledPlayerOrderCount = 0;
    const futCtx = this.symbols.get(FUTURES_SYMBOL);
    if (futCtx) {
      const openOrders = futCtx.engine.getOpenOrders();
      for (const o of openOrders) {
        if (o.accountId === this.defaultPlayerId) {
          canceledPlayerOrderCount++;
        }
        futCtx.engine.cancelOrder(o.id);
        this.untrackAccountOrder(o.accountId, o.id);
      }

      futCtx.engine = new MatchingEngine(FUTURES_SYMBOL, settlePrice, settlePrice, true);
      futCtx.engine.setCallAuctionMode(false);
      this.attachEngineHooks(futCtx.engine, FUTURES_SYMBOL, futCtx.aggregator);
    }

    const cancelNote =
      canceledPlayerOrderCount > 0
        ? `（並自動撤銷 ${canceledPlayerOrderCount} 筆未成交期貨委託）`
        : '';

    const headline =
      res.playerQty !== 0
        ? `⚖️ Day ${tradingDay} 指數期貨結算日！以綜合指數 ${settlePrice.toFixed(2)} 點強制平倉結算（${res.playerQty > 0 ? '多單' : '空單'} ${Math.abs(res.playerQty)} 口，損益 ${res.playerPnl >= 0 ? '+' : ''}${res.playerPnl.toLocaleString()} 元）${cancelNote}`
        : `⚖️ Day ${tradingDay} 指數期貨結算日！已依綜合指數 ${settlePrice.toFixed(2)} 點完成合約結算${cancelNote}`;

    this.pushNewsFeed('FLASH', `${FUTURES_SYMBOL} ${FUTURES_NAME}`, headline, 0, '13:30:00');
    return headline;
  }

  stepSimulation(stepSec: number): { events: SimulationStepEvent[] } {
    const safeStep = Math.max(0, stepSec);
    const events: SimulationStepEvent[] = [];

    const prevInfo = this.resolveSessionAt(this.totalRealSec);
    this.totalRealSec += safeStep;
    const currInfo = this.resolveSessionAt(this.totalRealSec);
    const tradingDay = currInfo.dayIndex + 1;

    if (currInfo.session === 'TRADING') {
      this.sentimentAcc += safeStep * 10;
      while (this.sentimentAcc >= 1) {
        this.sentimentAcc -= 1;
        this.updateSentimentOnTick();
      }
    }

    if (currInfo.dayIndex > prevInfo.dayIndex) {
      this.rolloverTradingDay(prevInfo.dayIndex + 1);
      this.syncEnginesToSession('PRE_OPEN', prevInfo.session);
      const alerts = this.triggerScheduledDayEvents(tradingDay);
      const extraMsg = alerts.length > 0 ? ` ｜ ${alerts[alerts.length - 1]}` : '';
      events.push({
        text: `🌅 進入 Day ${tradingDay}！08:30 開盤試撮開始${extraMsg}`,
        tradingDay,
        session: 'PRE_OPEN',
      });
      return { events };
    }

    if (currInfo.session !== this.lastAppliedSession) {
      const prevSession = this.lastAppliedSession;
      this.syncEnginesToSession(currInfo.session, prevSession);

      if (currInfo.session === 'TRADING') {
        events.push({
          text: `🔔 09:00 正式開盤！集合競價撮合完成，進入盤中連續競價`,
          tradingDay,
          session: 'TRADING',
        });
      } else if (currInfo.session === 'PRE_CLOSE') {
        events.push({
          text: `⏳ 13:00 盤中結束！進入 13:00~13:30 收盤前試撮`,
          tradingDay,
          session: 'PRE_CLOSE',
        });
      } else if (currInfo.session === 'CLOSED') {
        const settleMsg = this.handleFuturesSettlementIfDue(tradingDay);
        this.accountManager.recordDailyEquitySnapshot(this.defaultPlayerId, tradingDay);
        events.push({
          text: settleMsg ?? `🏁 13:30 正式收盤！已統計今日盤後買賣超（60s 後開啟次日交易）`,
          tradingDay,
          session: 'CLOSED',
        });
      }
    }

    const breaking = this.checkIntradayRandomNews();
    if (breaking) {
      events.push({
        text: breaking.headline,
        tradingDay,
        session: currInfo.session,
      });
    }

    return { events };
  }

  advanceClock(stepSec = 0.5): { event?: string; tradingDay: number; session: MarketSession } | null {
    const { events } = this.stepSimulation(stepSec);
    if (events.length === 0) return null;
    const last = events[events.length - 1];
    return {
      event: last.text,
      tradingDay: last.tradingDay,
      session: last.session,
    };
  }

  skipCurrentPhase(_nowMs = Date.now()): { event: string; tradingDay: number; session: MarketSession } {
    const cycle = LocalMarketAdapter.FULL_CYCLE_REAL_SEC;
    const t0 = LocalMarketAdapter.PRE_OPEN_REAL_SEC;
    const t2 = t0 + LocalMarketAdapter.TRADING_REAL_SEC + LocalMarketAdapter.PRE_CLOSE_REAL_SEC;

    const info = this.resolveSessionAt(this.totalRealSec);
    const dayBase = info.dayIndex * cycle;

    if (info.session === 'PRE_OPEN') {
      this.totalRealSec = dayBase + t0;
      this.syncEnginesToSession('TRADING', 'PRE_OPEN');
      return { event: `⏭ 已跳過開盤試撮！09:00 正式開盤`, tradingDay: info.dayIndex + 1, session: 'TRADING' };
    }
    if (info.session === 'TRADING') {
      this.totalRealSec = dayBase + t2;
      this.syncEnginesToSession('CLOSED', 'TRADING');
      const settleMsg = this.handleFuturesSettlementIfDue(info.dayIndex + 1);
      this.accountManager.recordDailyEquitySnapshot(this.defaultPlayerId, info.dayIndex + 1);
      return {
        event: settleMsg ?? `⏭ 已跳過盤中與收盤試撮！直接進入 13:30 盤後休息`,
        tradingDay: info.dayIndex + 1,
        session: 'CLOSED',
      };
    }
    if (info.session === 'PRE_CLOSE') {
      this.totalRealSec = dayBase + t2;
      this.syncEnginesToSession('CLOSED', 'PRE_CLOSE');
      const settleMsg = this.handleFuturesSettlementIfDue(info.dayIndex + 1);
      this.accountManager.recordDailyEquitySnapshot(this.defaultPlayerId, info.dayIndex + 1);
      return {
        event: settleMsg ?? `⏭ 已跳過收盤試撮！13:30 正式收盤進入休息`,
        tradingDay: info.dayIndex + 1,
        session: 'CLOSED',
      };
    }

    const completedDay = info.dayIndex + 1;
    const nextDayIndex = info.dayIndex + 1;
    this.totalRealSec = nextDayIndex * cycle;
    this.rolloverTradingDay(completedDay);
    this.syncEnginesToSession('PRE_OPEN', 'CLOSED');
    const alerts = this.triggerScheduledDayEvents(nextDayIndex + 1);
    const extraMsg = alerts.length > 0 ? ` ｜ ${alerts[alerts.length - 1]}` : '';
    return {
      event: `⏭ 盤後休息結束！進入 Day ${nextDayIndex + 1}（08:30 開盤試撮）${extraMsg}`,
      tradingDay: nextDayIndex + 1,
      session: 'PRE_OPEN',
    };
  }

  private syncEnginesToSession(nextSession: MarketSession, prevSession?: MarketSession): void {
    this.lastAppliedSession = nextSession;
    const simNow = this.getSimTimestamp();

    for (const ctx of this.symbols.values()) {
      if (nextSession === 'PRE_OPEN' || nextSession === 'PRE_CLOSE') {
        ctx.engine.setCallAuctionMode(true);
      } else if (nextSession === 'TRADING') {
        if (prevSession === 'PRE_OPEN' || ctx.engine.isCallAuctionMode()) {
          ctx.engine.executeCallAuction(simNow);
        } else {
          ctx.engine.setCallAuctionMode(false);
        }
      } else if (nextSession === 'CLOSED') {
        if (prevSession === 'PRE_CLOSE' || ctx.engine.isCallAuctionMode()) {
          ctx.engine.executeCallAuction(simNow);
        } else {
          ctx.engine.setCallAuctionMode(false);
        }
      }
    }
  }

  getGameClock(): GameClockState {
    const info = this.resolveSessionAt(this.totalRealSec);
    const t0 = LocalMarketAdapter.PRE_OPEN_REAL_SEC;
    const t1 = t0 + LocalMarketAdapter.TRADING_REAL_SEC;
    const t2 = t1 + LocalMarketAdapter.PRE_CLOSE_REAL_SEC;

    let simSecFromMidnight = 8 * 3600 + 30 * 60;
    let sessionLabel = '開盤試撮';

    if (info.session === 'PRE_OPEN') {
      sessionLabel = '開盤試撮';
      const ratio = info.dayElapsed / LocalMarketAdapter.PRE_OPEN_REAL_SEC;
      simSecFromMidnight = 8 * 3600 + 30 * 60 + Math.floor(ratio * 1800);
    } else if (info.session === 'TRADING') {
      sessionLabel = '盤中交易';
      const ratio = (info.dayElapsed - t0) / LocalMarketAdapter.TRADING_REAL_SEC;
      simSecFromMidnight = 9 * 3600 + Math.floor(ratio * 14400);
    } else if (info.session === 'PRE_CLOSE') {
      sessionLabel = '收盤試撮';
      const ratio = (info.dayElapsed - t1) / LocalMarketAdapter.PRE_CLOSE_REAL_SEC;
      simSecFromMidnight = 13 * 3600 + Math.floor(ratio * 1800);
    } else {
      sessionLabel = '盤後休息';
      const ratio = (info.dayElapsed - t2) / LocalMarketAdapter.CLOSED_REAL_SEC;
      simSecFromMidnight = 13 * 3600 + 30 * 60 + Math.floor(ratio * 1800);
    }

    const hh = String(Math.floor(simSecFromMidnight / 3600)).padStart(2, '0');
    const mm = String(Math.floor((simSecFromMidnight % 3600) / 60)).padStart(2, '0');
    const ss = String(simSecFromMidnight % 60).padStart(2, '0');

    return {
      session: info.session,
      sessionLabel,
      tradingDay: info.dayIndex + 1,
      dayElapsedRealSec: info.dayElapsed,
      totalRealSec: this.totalRealSec,
      formattedTime: `Day ${info.dayIndex + 1}  ${hh}:${mm}:${ss}`,
      remainingRealSec: info.remainingInSession,
    };
  }

  private rolloverTradingDay(completedDay?: number): void {
    const newDay = this.getGameClock().tradingDay;
    const prevDay = completedDay ?? Math.max(1, newDay - 1);
    this.archiveCurrentDailyFlowsToHistory(prevDay);
    this.openOrdersByAccount.clear();

    this.accountManager.collectDailyShortBorrowFees(
      LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID,
      LocalMarketAdapter.DAILY_SHORT_BORROW_RATE
    );

    this.marketRegime = clampVal(this.stepOu(this.marketRegime, 0, 0.08, 0.25), -1, 1);

    const fearTargetMean = 42 - this.marketRegime * 5.5;
    this.fearBaseline = clampVal(this.stepOu(this.fearBaseline, fearTargetMean, 0.14, 5.2), 22, 68);
    this.fearIndex += (this.fearBaseline - this.fearIndex) * 0.35;
    this.fearIndex = clampVal(this.fearIndex, 12, 92);

    for (const [symbol, ctx] of this.symbols.entries()) {
      const nextBounds = ctx.engine.startNewTradingDay();
      ctx.aggregator.resetIntraday();
      this.accountManager.setMarketPrice(
        symbol,
        nextBounds.refPrice,
        nextBounds.limitUp,
        nextBounds.limitDown
      );

      if (ctx.isFutures) {
        ctx.fundamental.intrinsicValue = TickSystem.snapPrice(this.indexLastPoints, true);
        continue;
      }

      const prevIdio = this.stockIdioRegime.get(symbol) ?? 0;
      const nextIdio = clampVal(this.stepOu(prevIdio, 0, 0.10, 0.30), -1, 1);
      this.stockIdioRegime.set(symbol, nextIdio);
      const combinedRegime = clampVal(0.55 * this.marketRegime + nextIdio, -1, 1);
      ctx.fundamental.regimePhase = Math.asin(combinedRegime);

      const dailyNoise = (this.rng.next() - 0.48) * 0.004;
      const stepFactor = 1 + ctx.fundamental.epsGrowthRate + dailyNoise;
      if (ctx.fundamental.model === 'PB') {
        ctx.fundamental.bvps = Math.max(1, Math.round(ctx.fundamental.bvps * stepFactor * 100) / 100);
      } else {
        ctx.fundamental.eps = Math.max(0.1, Math.round(ctx.fundamental.eps * stepFactor * 100) / 100);
      }
      ctx.fundamental.intrinsicValue = this.calcIntrinsicValue(ctx.fundamental);

      const keepRatio = 1 - ctx.news.decayPerDay;
      ctx.news.sentimentScore = Math.round(ctx.news.sentimentScore * keepRatio * 100) / 100;
      ctx.news.momentumBias = Math.round(ctx.news.momentumBias * keepRatio * 100) / 100;
      const deltaMult = (ctx.news.valuationMultiplier - 1) * keepRatio;
      ctx.news.valuationMultiplier = Math.round((1 + deltaMult) * 10000) / 10000;

      if (Math.abs(ctx.news.sentimentScore) < 0.05 && Math.abs(deltaMult) < 0.005) {
        ctx.news = this.createDefaultNewsState(symbol, newDay);
      }
    }

    for (const bot of this.botProfiles) {
      if (bot.topUpRatio > 0) {
        const target = Math.round(bot.initialCash * (bot.skipPoolScale ? 1 : this.poolScale) * 0.8);
        const minThreshold = Math.round(target * bot.topUpRatio);
        this.accountManager.topUpAccountIfBelow(bot.id, minThreshold, target);
      }
    }

    this.resetAllDailyFlows();
    this.indexAggregator.resetIntraday();
    this.indexLastPoints = this.calcCurrentIndexPoints();
    this.indexRefPoints = this.indexLastPoints;

    for (const secCtx of this.sectorIndices.values()) {
      secCtx.aggregator.resetIntraday();
      secCtx.lastPoints = this.calcCurrentSectorPoints(secCtx.meta.id);
      secCtx.refPoints = secCtx.lastPoints;
    }
  }

  private registerSymbolFromConfig(s: StockConfig, recomputeIndex = true): void {
    const liquidityScore = this.calcLiquidityScore(s.floatLots, s.refPrice);
    const baseFund = {
      symbol: s.symbol,
      sector: s.sector,
      model: s.valuationModel,
      eps: s.eps,
      bvps: s.bvps,
      minMultiple: s.minMultiple,
      fairMultiple: s.fairMultiple,
      maxMultiple: s.maxMultiple,
      regimePhase: 0,
      epsGrowthRate: s.epsGrowthRate,
    };
    const fundamental: FundamentalState = {
      ...baseFund,
      intrinsicValue: this.calcIntrinsicValue(baseFund),
      totalCapitalLots: s.totalCapitalLots,
      floatLots: s.floatLots,
      liquidityScore,
      isEtf: s.isEtf,
      etfLeverage: s.etfLeverage,
      etfBenchmarkSymbol: s.etfBenchmarkSymbol,
    };
    const news = this.createDefaultNewsState(s.symbol, 1);

    this.registerSymbol(
      s.symbol,
      s.name,
      s.refPrice,
      undefined,
      s.totalCapitalLots,
      s.beta,
      s.baseOrderSize,
      s.maxInventory,
      s.instMaxLots,
      fundamental,
      news,
      s.sector,
      recomputeIndex,
      s.isEtf ?? false,
      s.etfLeverage ?? 1,
      s.etfBenchmarkSymbol
    );
  }

  registerSymbol(
    symbol: string,
    name: string,
    refPrice: number,
    mmOverride?: Partial<MarketMakerParams>,
    totalCapitalLots = 200_000,
    beta = 1.0,
    baseOrderSize = 300,
    maxInventory = 15_000,
    instMaxLots = 80_000,
    fundamental?: FundamentalState,
    news?: NewsSentimentState,
    sector: SectorId = 'SEMI',
    recomputeIndex = true,
    isEtf = false,
    etfLeverage = 1,
    etfBenchmarkSymbol?: string
  ): void {
    // 槓桿 ETF 的單日漲跌幅＝槓桿倍數 × 10%（正三倍＝±30%），原型 ETF 與個股維持 ±10%。
    const limitRatio = isEtf ? 0.1 * Math.max(1, etfLeverage) : 0.1;
    const tickSize = isEtf ? LocalMarketAdapter.ETF_TICK_SIZE : undefined;
    const engine = new MatchingEngine(symbol, refPrice, refPrice, false, limitRatio, tickSize);
    engine.setCallAuctionMode(this.lastAppliedSession === 'PRE_OPEN' || this.lastAppliedSession === 'PRE_CLOSE');
    const aggregator = new CandleAggregator();
    const ob = engine.getOrderBookSnapshot();

    this.initDailyFlowBucket(symbol);
    this.accountManager.setMarketPrice(symbol, refPrice, ob.limitUp, ob.limitDown);
    this.attachEngineHooks(engine, symbol, aggregator);

    const defaultMm: MarketMakerParams = {
      enabled: true,
      spreadTicks: 1,
      depthLevels: 18,
      baseOrderSize,
      inventorySkewFactor: 0.4,
      maxInventory,
      ...mmOverride,
    };

    const defaultFloat = Math.round(totalCapitalLots * 0.75);
    const resolvedFund: FundamentalState = fundamental ?? {
      symbol,
      sector,
      model: 'PE',
      eps: Math.round((refPrice / 15) * 100) / 100,
      bvps: Math.round(refPrice * 0.6 * 100) / 100,
      minMultiple: 12,
      fairMultiple: 15,
      maxMultiple: 19,
      regimePhase: 0,
      epsGrowthRate: 0.001,
      intrinsicValue: refPrice,
      totalCapitalLots,
      floatLots: defaultFloat,
      liquidityScore: this.calcLiquidityScore(defaultFloat, refPrice),
    };

    if (!this.stockIdioRegime.has(symbol)) {
      this.stockIdioRegime.set(symbol, clampVal(Math.sin(resolvedFund.regimePhase), -1, 1));
    }

    const symCtx: SymbolContext = {
      symbol,
      name,
      sector: resolvedFund.sector,
      weightLots: resolvedFund.totalCapitalLots,
      beta,
      instMaxLots,
      engine,
      aggregator,
      mmParams: defaultMm,
      fundamental: resolvedFund,
      news: news ?? this.createDefaultNewsState(symbol, 1),
      isEtf: isEtf || resolvedFund.isEtf === true,
      etfLeverage: etfLeverage,
      etfBenchmarkSymbol,
    };
    this.symbols.set(symbol, symCtx);

    if (recomputeIndex) {
      this.recomputeAllIndexBaseCaps();
      this.indexLastPoints = this.calcCurrentIndexPoints();
      this.indexRefPoints = this.indexLastPoints;
    }

    if (this.botProfiles.length > 0) {
      this.grantExistingBotsHoldingsForSymbol(symCtx);
    }
  }

  getRegisteredSymbols(): {
    symbol: string;
    name: string;
    sector: SectorId;
    isFutures?: boolean;
    isEtf?: boolean;
    etfLeverage?: number;
  }[] {
    return Array.from(this.symbols.values()).map((s) => ({
      symbol: s.symbol,
      name: s.name,
      sector: s.sector,
      isFutures: s.isFutures,
      isEtf: s.isEtf,
      etfLeverage: s.etfLeverage,
    }));
  }

  getSelectableInstruments(): {
    symbol: string;
    name: string;
    isIndex: boolean;
    isSectorIndex?: boolean;
    isFutures?: boolean;
    isEtf?: boolean;
    etfLeverage?: number;
    sector?: SectorId;
  }[] {
    const sectorItems = SECTORS.map((sec) => ({
      symbol: sec.indexSymbol,
      name: sec.name,
      isIndex: true,
      isSectorIndex: true,
      sector: sec.id,
    }));

    const stockItems = Array.from(this.symbols.values())
      .filter((s) => !s.isFutures)
      .map((s) => ({
        symbol: s.symbol,
        name: s.name,
        isIndex: false,
        isEtf: s.isEtf,
        etfLeverage: s.etfLeverage,
        sector: s.sector,
      }));

    return [
      { symbol: FUTURES_SYMBOL, name: FUTURES_NAME, isIndex: false, isFutures: true },
      { symbol: INDEX_SYMBOL, name: INDEX_NAME, isIndex: true, isSectorIndex: false },
      ...sectorItems,
      ...stockItems,
    ];
  }

  getMarketMakerAccountId(): string {
    return this.marketMakerId;
  }

  getDefaultPlayerId(): string {
    return this.defaultPlayerId;
  }

  getMarketMakerParams(symbol: string): MarketMakerParams {
    return this.requireSymbol(symbol).mmParams;
  }

  getRefPrice(symbol: string): number {
    if (symbol === INDEX_SYMBOL) return this.indexRefPoints;
    const secCtx = this.sectorIndices.get(symbol);
    if (secCtx) return secCtx.refPoints;
    return this.requireSymbol(symbol).engine.getRefPrice();
  }

  getIntradayPoints(symbol: string): IntradayPoint[] {
    if (symbol === INDEX_SYMBOL) return this.indexAggregator.getIntradayPoints();
    const secCtx = this.sectorIndices.get(symbol);
    if (secCtx) return secCtx.aggregator.getIntradayPoints();
    return this.requireSymbol(symbol).aggregator.getIntradayPoints();
  }

  getOrderBook(symbol: string, depth = 5): OrderBookSnapshot {
    if (this.isIndexSymbol(symbol)) {
      const auction = this.isCallAuctionSession();
      const q = this.getIndexQuote(symbol, true);
      return {
        symbol: q.symbol,
        timestamp: this.getSimTimestamp(),
        bids: [],
        asks: [],
        lastPrice: q.lastPoints,
        limitUp: q.limitUp,
        limitDown: q.limitDown,
        spread: 0,
        midPrice: q.lastPoints,
        isSimulated: auction,
        simulatedPrice: auction ? q.lastPoints : undefined,
      };
    }
    return this.requireSymbol(symbol).engine.getOrderBookSnapshot(depth);
  }

  getCandles(symbol: string, limit = 100, timeframe: CandleTimeframe = '1m'): Candle[] {
    if (symbol === INDEX_SYMBOL) {
      return this.indexAggregator.getCandles(timeframe).slice(-limit);
    }
    const secCtx = this.sectorIndices.get(symbol);
    if (secCtx) {
      return secCtx.aggregator.getCandles(timeframe).slice(-limit);
    }
    return this.requireSymbol(symbol).aggregator.getCandles(timeframe).slice(-limit);
  }

  getRecentTrades(symbol: string, limit = 30): Trade[] {
    if (this.isIndexSymbol(symbol)) return [];
    return this.requireSymbol(symbol).engine.getRecentTrades(limit);
  }

  getOpenOrders(symbol?: string, accountId = this.defaultPlayerId): Order[] {
    if (symbol && this.isIndexSymbol(symbol)) return [];
    if (symbol) {
      return this.requireSymbol(symbol).engine.getOpenOrders(accountId);
    }
    const all: Order[] = [];
    for (const ctx of this.symbols.values()) {
      all.push(...ctx.engine.getOpenOrders(accountId));
    }
    return all;
  }

  getAccountState(accountId = this.defaultPlayerId): AccountState {
    return this.accountManager.getAccountState(accountId);
  }

  getPlayerPerformanceStats(): PerformanceStats {
    const day = this.getGameClock().tradingDay;
    return this.accountManager.getPerformanceStats(this.defaultPlayerId, day);
  }

  recordPlayerDrawdownSnapshot(): void {
    this.accountManager.recordDrawdownSnapshot(this.defaultPlayerId);
  }

  private hasEnoughBorrowLotsForOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    quantity: number
  ): boolean {
    if (side !== 'SELL') return true;
    if (this.isFuturesSymbol(symbol) || this.isIndexSymbol(symbol)) return true;
    if (accountId === LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID) return true;

    const currentQty = this.accountManager.getAccountState(accountId).positions[symbol]?.quantity ?? 0;
    let pendingSellQty = 0;
    for (const o of this.getTrackedOpenOrdersForAccount(accountId)) {
      if (o.symbol === symbol && o.side === 'SELL' && o.type !== 'STOP') {
        pendingSellQty += Math.max(0, o.quantity - o.filledQuantity);
      }
    }

    const totalSellDemand = pendingSellQty + quantity;
    const newShortLots = Math.max(0, totalSellDemand - Math.max(0, currentQty));
    if (newShortLots <= 0) return true;

    const availableBorrow = this.accountManager.getAvailableBorrowLots(
      symbol,
      LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID
    );
    return availableBorrow >= newShortLots;
  }

  async placeOrder(
    orderInput: Omit<Order, 'id' | 'filledQuantity' | 'status' | 'timestamp'>
  ): Promise<Order> {
    if (this.isIndexSymbol(orderInput.symbol)) {
      throw new OrderRejectError('INDEX', '大盤與板塊指數僅供看盤參考，不可直接買賣');
    }

    const clock = this.getGameClock();
    if (clock.session === 'CLOSED') {
      throw new OrderRejectError('SESSION', '目前為 13:30 盤後休息時段，休市期間暫停委託下單');
    }

    const { accountId, side, type, price, quantity, traderTier, displayQuantity, isPostOnly } = orderInput;

    if ((clock.session === 'PRE_OPEN' || clock.session === 'PRE_CLOSE') && type === 'STOP') {
      throw new OrderRejectError('OTHER', '集合競價試撮期間不支援觸價單（STOP），請於 09:00 盤中連續競價後下單');
    }

    const ctx = this.requireSymbol(orderInput.symbol);
    const unitName = ctx.isFutures ? '口數' : '張數';

    // ETF 交易白名單（老大 12-09 定，22:48 收緊）：只有玩家、散戶群與本土自營商能買賣；
    // 外資、投信、大戶、CTA 一律連賣都不能賣，免得他們把 ETF 當個股在玩。
    if (ctx.isEtf) {
      const group = this.resolveParticipantGroup(accountId);
      const allowed =
        accountId === this.defaultPlayerId ||
        accountId === LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID ||
        group === 'RETAIL';
      if (!allowed) {
        throw new OrderRejectError('OTHER', 'ETF 僅限散戶與自營商交易');
      }
    }

    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 499) {
      throw new OrderRejectError('QTY', `單筆委託${unitName}必須為 1 至 499 的整數`);
    }

    if ((type === 'LIMIT' || type === 'ICEBERG' || type === 'STOP') && (!price || !Number.isFinite(price) || price <= 0)) {
      throw new OrderRejectError('PRICE', '限價／冰山／觸價單必須指定有效價格');
    }

    if (!this.hasEnoughBorrowLotsForOrder(accountId, orderInput.symbol, side, quantity)) {
      const avail = this.accountManager.getAvailableBorrowLots(
        orderInput.symbol,
        LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID
      );
      throw new OrderRejectError(
        'MARGIN',
        `自營商券源不足（剩餘可用借券 ${avail.toLocaleString()} 張），無法新增現貨放空`
      );
    }

    const openOrders = this.getTrackedOpenOrdersForAccount(accountId);
    if (!this.accountManager.canPlaceOrder(accountId, orderInput.symbol, side, price, quantity, openOrders, type)) {
      throw new OrderRejectError(
        'MARGIN',
        ctx.isFutures
          ? '可用保證金不足（每口需合約總價值 10% 原始保證金）'
          : '購買力／保證金不足或加計未成交委託後超過槓桿額度'
      );
    }

    try {
      const placed = ctx.engine.submitOrder({
        accountId,
        side,
        type,
        price,
        quantity,
        timestamp: this.getSimTimestamp(),
        traderTier,
        displayQuantity,
        isPostOnly,
      });
      this.trackAccountOrder(placed);
      return placed;
    } catch (err) {
      const msg = (err as Error).message;
      const code: OrderRejectCode = msg.includes('數量')
        ? 'QTY'
        : msg.includes('價格')
          ? 'PRICE'
          : 'OTHER';
      throw new OrderRejectError(code, msg);
    }
  }

  async closePositionMarket(symbol: string, accountId = this.defaultPlayerId): Promise<number> {
    if (this.isIndexSymbol(symbol)) {
      throw new Error('指數無持倉可平');
    }
    const clock = this.getGameClock();
    if (clock.session === 'CLOSED') {
      throw new Error('目前為休市時段，暫停平倉操作');
    }

    const state = this.accountManager.getAccountState(accountId);
    const pos = state.positions[symbol];
    if (!pos || pos.quantity === 0) {
      throw new Error('目前無持倉部位可平倉');
    }

    const openOrders = this.getOpenOrders(symbol, accountId);
    for (const o of openOrders) {
      await this.cancelOrder(o.id);
    }

    const closeSide = pos.quantity > 0 ? 'SELL' : 'BUY';
    let remaining = Math.abs(pos.quantity);
    let totalClosed = 0;

    while (remaining > 0) {
      const chunk = Math.min(499, remaining);
      remaining -= chunk;
      const order = await this.placeOrder({
        accountId,
        symbol,
        side: closeSide,
        type: 'MARKET',
        quantity: chunk,
        traderTier: 'RETAIL',
      });
      totalClosed += order.filledQuantity;
      if (order.filledQuantity < chunk) {
        break;
      }
    }

    return totalClosed;
  }

  async reversePositionMarket(symbol: string, accountId = this.defaultPlayerId): Promise<{
    closedQty: number;
    openedReverseQty: number;
  }> {
    if (this.isIndexSymbol(symbol)) {
      throw new Error('指數無持倉可反手');
    }
    const clock = this.getGameClock();
    if (clock.session !== 'TRADING') {
      throw new Error('一鍵反手僅支援盤中連續競價時段（09:00~13:00）');
    }

    const state = this.accountManager.getAccountState(accountId);
    const pos = state.positions[symbol];
    if (!pos || pos.quantity === 0) {
      throw new Error('目前空手，無法執行反手操作');
    }

    const openOrders = this.getOpenOrders(symbol, accountId);
    for (const o of openOrders) {
      await this.cancelOrder(o.id);
    }

    const absQty = Math.abs(pos.quantity);
    const reverseSide = pos.quantity > 0 ? 'SELL' : 'BUY';
    const totalTargetQty = absQty * 2;

    if (!this.hasEnoughBorrowLotsForOrder(accountId, symbol, reverseSide, totalTargetQty)) {
      const avail = this.accountManager.getAvailableBorrowLots(
        symbol,
        LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID
      );
      throw new Error(`自營商券源不足（剩餘 ${avail.toLocaleString()} 張），無法反手放空`);
    }

    const otherOpenOrders = this.getTrackedOpenOrdersForAccount(accountId);
    if (
      !this.accountManager.canPlaceOrder(
        accountId,
        symbol,
        reverseSide,
        undefined,
        totalTargetQty,
        otherOpenOrders,
        'MARKET'
      )
    ) {
      throw new Error('可用資金／保證金不足以支應反手反向開倉，請先手動平倉');
    }

    let remaining = totalTargetQty;
    let totalFilled = 0;

    while (remaining > 0) {
      const chunk = Math.min(499, remaining);
      remaining -= chunk;
      const order = await this.placeOrder({
        accountId,
        symbol,
        side: reverseSide,
        type: 'MARKET',
        quantity: chunk,
        traderTier: 'RETAIL',
      });
      totalFilled += order.filledQuantity;
      if (order.filledQuantity < chunk) {
        break;
      }
    }

    const closedQty = Math.min(absQty, totalFilled);
    const openedReverseQty = Math.max(0, totalFilled - absQty);
    return { closedQty, openedReverseQty };
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    if (this.getGameClock().session === 'CLOSED') {
      return false;
    }
    for (const ctx of this.symbols.values()) {
      if (ctx.engine.cancelOrder(orderId)) {
        for (const map of this.openOrdersByAccount.values()) {
          if (map.delete(orderId)) break;
        }
        return true;
      }
    }
    return false;
  }

  async setLeverage(accountId: string, leverage: number): Promise<AccountState> {
    return this.accountManager.setLeverage(accountId, leverage);
  }

  injectLiquidity(symbol: string, params: MarketMakerParams): void {
    const ctx = this.requireSymbol(symbol);
    ctx.mmParams = { ...params };
  }

  updateLiquidityConfig(symbol: string, config: Partial<LiquidityConfig>): void {
    this.requireSymbol(symbol);
    this.accountManager.updateSymbolConfig(symbol, config);
  }

  async triggerLiquidationCheck(symbol?: string): Promise<Order[]> {
    if (symbol && !this.isIndexSymbol(symbol)) {
      this.requireSymbol(symbol);
    }

    if (this.getGameClock().session !== 'TRADING') {
      return [];
    }

    const candidates: { accountId: string; tier: 'RETAIL' | 'INSTITUTIONAL' | 'MARKET_MAKER'; name?: string }[] = [
      { accountId: this.defaultPlayerId, tier: 'RETAIL' },
      ...this.botProfiles
        .filter((b) => b.canLiquidate)
        .map((b) => ({ accountId: b.id, tier: b.traderTier, name: b.name })),
    ];

    const forcedOrders: Order[] = [];
    const simNow = this.getSimTimestamp();

    for (const target of candidates) {
      const liqSymbols = this.accountManager.getLiquidatableSymbols(target.accountId);
      if (liqSymbols.length === 0) continue;

      const targetSymbols =
        symbol && !this.isIndexSymbol(symbol)
          ? liqSymbols.filter((s) => s === symbol)
          : liqSymbols;

      if (targetSymbols.length === 0) continue;

      for (const sym of targetSymbols) {
        const open = this.getOpenOrders(sym, target.accountId);
        for (const o of open) {
          await this.cancelOrder(o.id);
        }
      }

      const state = this.accountManager.getAccountState(target.accountId);

      for (const sym of targetSymbols) {
        const pos = state.positions[sym];
        const ctx = this.symbols.get(sym);
        if (!ctx || !pos || pos.quantity === 0) continue;

        const closeSide = pos.quantity > 0 ? 'SELL' : 'BUY';
        let remaining = Math.abs(pos.quantity);
        const ob = ctx.engine.getOrderBookSnapshot();

        const hasLiquidity =
          (closeSide === 'SELL' && ob.bids.length > 0) ||
          (closeSide === 'BUY' && ob.asks.length > 0);

        if (!hasLiquidity) continue;

        let loops = 0;
        while (remaining > 0 && loops < 40) {
          loops++;
          const chunk = Math.min(499, remaining);
          const order = ctx.engine.submitOrder({
            accountId: target.accountId,
            side: closeSide,
            type: 'MARKET',
            quantity: chunk,
            timestamp: simNow,
            traderTier: target.tier,
          });
          forcedOrders.push(order);
          if (order.filledQuantity <= 0) break;
          remaining -= order.filledQuantity;
        }

        if (target.accountId !== this.defaultPlayerId && target.name) {
          this.shiftFearIndex(11);
          const headline = `【爆倉快訊】${target.name} 於 ${sym} 保證金跌破維持門檻，遭強制市價砍倉平倉！`;
          this.pushNewsFeed('FLASH', target.name, headline, -0.65);
        }
      }
    }

    return forcedOrders;
  }

  exportSnapshotData(ecoState?: EcosystemSnapshotState): {
    totalRealSec: number;
    fearIndex: number;
    sentimentPhase: number;
    sentimentAcc?: number;
    marketRegime?: number;
    fearBaseline?: number;
    ambientFearOffset?: number;
    rngState?: number;
    playerRaw: ReturnType<AccountManager['exportRawAccount']>;
    mmRaw: ReturnType<AccountManager['exportRawAccount']>;
    ecoRaw: Record<string, ReturnType<AccountManager['exportRawAccount']>>;
    ecoState?: EcosystemSnapshotState;
    dailyFlows: Record<string, Record<ParticipantGroup, DailyFlowStat>>;
    flowHistoryByDay?: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>;
    newsFeed?: NewsFeedItem[];
    newsSchedule?: {
      flashRolledDay: number;
      flashTriggerMinute: number;
      sectorRolledDay: number;
      sectorTriggerMinute: number;
    };
    nationalFundState?: {
      peak: number;
      deepDays: number;
      armed: boolean;
      history?: Array<{ day: number; points: number }>;
    };
    indexData: {
      refPoints: number;
      lastPoints: number;
      /** 新局開場價隨機化後，大盤基期除數必須跟著存；舊存檔沒有這個欄位。 */
      baseCap?: number;
      aggregatorData: ReturnType<CandleAggregator['exportAll']>;
    };
    sectorIndexData: Record<
      string,
      {
        refPoints: number;
        lastPoints: number;
        baseCap?: number;
        aggregatorData: ReturnType<CandleAggregator['exportAll']>;
      }
    >;
    symbols: Record<
      string,
      {
        refPrice: number;
        lastPrice: number;
        openOrders: Order[];
        aggregatorData: ReturnType<CandleAggregator['exportAll']>;
        fundamental?: FundamentalState;
        idioRegime?: number;
        news?: NewsSentimentState;
      }
    >;
  } {
    const symbolsData: Record<
      string,
      {
        refPrice: number;
        lastPrice: number;
        openOrders: Order[];
        aggregatorData: ReturnType<CandleAggregator['exportAll']>;
        fundamental?: FundamentalState;
        idioRegime?: number;
        news?: NewsSentimentState;
      }
    > = {};

    for (const [sym, ctx] of this.symbols.entries()) {
      symbolsData[sym] = {
        refPrice: ctx.engine.getRefPrice(),
        lastPrice: ctx.engine.getOrderBookSnapshot().lastPrice,
        openOrders: structuredClone(ctx.engine.getOpenOrders()),
        aggregatorData: ctx.aggregator.exportAll(),
        fundamental: structuredClone(ctx.fundamental),
        idioRegime: this.stockIdioRegime.get(sym),
        news: structuredClone(ctx.news),
      };
    }

    const sectorIndexData: Record<
      string,
      {
        refPoints: number;
        lastPoints: number;
        baseCap: number;
        aggregatorData: ReturnType<CandleAggregator['exportAll']>;
      }
    > = {};
    for (const [idxSym, secCtx] of this.sectorIndices.entries()) {
      sectorIndexData[idxSym] = {
        refPoints: secCtx.refPoints,
        lastPoints: secCtx.lastPoints,
        baseCap: secCtx.baseCap,
        aggregatorData: secCtx.aggregator.exportAll(),
      };
    }

    const ecoRaw: Record<string, ReturnType<AccountManager['exportRawAccount']>> = {};
    for (const bot of this.botProfiles) {
      if (bot.id === this.marketMakerId) continue;
      ecoRaw[bot.id] = this.accountManager.exportRawAccount(bot.id);
    }

    const flowsObj: Record<string, Record<ParticipantGroup, DailyFlowStat>> = {};
    for (const [sym, rec] of this.dailyFlows.entries()) {
      flowsObj[sym] = structuredClone(rec);
    }

    const historyObj: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>> = {};
    for (const [dayNum, dayMap] of this.flowHistoryByDay.entries()) {
      historyObj[dayNum] = structuredClone(dayMap);
    }

    return {
      totalRealSec: this.totalRealSec,
      fearIndex: this.fearIndex,
      sentimentPhase: this.sentimentPhase,
      sentimentAcc: this.sentimentAcc,
      marketRegime: this.marketRegime,
      fearBaseline: this.fearBaseline,
      ambientFearOffset: this.ambientFearOffset,
      rngState: this.rng.getState(),
      playerRaw: this.accountManager.exportRawAccount(this.defaultPlayerId),
      mmRaw: this.accountManager.exportRawAccount(this.marketMakerId),
      ecoRaw,
      ecoState: ecoState ? structuredClone(ecoState) : undefined,
      dailyFlows: flowsObj,
      flowHistoryByDay: historyObj,
      newsFeed: structuredClone(this.newsFeed),
      newsSchedule: {
        flashRolledDay: this.flashRolledDay,
        flashTriggerMinute: this.flashTriggerMinute,
        sectorRolledDay: this.sectorRolledDay,
        sectorTriggerMinute: this.sectorTriggerMinute,
      },
      indexData: {
        refPoints: this.indexRefPoints,
        lastPoints: this.indexLastPoints,
        baseCap: this.indexBaseCap,
        aggregatorData: this.indexAggregator.exportAll(),
      },
      nationalFundState: {
        peak: this.indexPeakPoints,
        deepDays: this.indexDeepDrawdownDays,
        armed: this.nationalFundArmed,
        history: this.indexCloseHistory,
      },
      sectorIndexData,
      symbols: symbolsData,
    };
  }

  importSnapshotData(data: {
    totalRealSec?: number;
    fearIndex?: number;
    sentimentPhase?: number;
    sentimentAcc?: number;
    marketRegime?: number;
    fearBaseline?: number;
    ambientFearOffset?: number;
    rngState?: number;
    playerRaw: ReturnType<AccountManager['exportRawAccount']>;
    mmRaw?: ReturnType<AccountManager['exportRawAccount']>;
    ecoRaw?: Record<string, ReturnType<AccountManager['exportRawAccount']>>;
    ecoState?: EcosystemSnapshotState;
    dailyFlows?: Record<string, Record<ParticipantGroup, DailyFlowStat>>;
    flowHistoryByDay?: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>;
    newsFeed?: NewsFeedItem[];
    newsSchedule?: {
      flashRolledDay: number;
      flashTriggerMinute: number;
      sectorRolledDay: number;
      sectorTriggerMinute: number;
    };
    nationalFundState?: {
      peak: number;
      deepDays: number;
      armed?: boolean;
      history?: Array<{ day: number; points: number }>;
    };
    indexData?: {
      refPoints: number;
      lastPoints: number;
      baseCap?: number;
      aggregatorData: ReturnType<CandleAggregator['exportAll']>;
    };
    sectorIndexData?: Record<
      string,
      {
        refPoints: number;
        lastPoints: number;
        baseCap?: number;
        aggregatorData: ReturnType<CandleAggregator['exportAll']>;
      }
    >;
    symbols: Record<
      string,
      {
        refPrice?: number;
        lastPrice: number;
        openOrders?: Order[];
        aggregatorData?: ReturnType<CandleAggregator['exportAll']>;
        fundamental?: Partial<FundamentalState>;
        idioRegime?: number;
        news?: NewsSentimentState;
      }
    >;
  }): void {
    this.openOrdersByAccount.clear();
    this.totalRealSec = Number.isFinite(data.totalRealSec) ? data.totalRealSec! : 0;
    this.fearIndex = Number.isFinite(data.fearIndex) ? data.fearIndex! : 40.0;
    this.sentimentPhase = Number.isFinite(data.sentimentPhase) ? data.sentimentPhase! : 0.0;
    this.sentimentAcc = Number.isFinite(data.sentimentAcc) ? data.sentimentAcc! : 0.0;

    if (typeof data.marketRegime === 'number' && Number.isFinite(data.marketRegime)) {
      this.marketRegime = clampVal(data.marketRegime, -1, 1);
    } else {
      let sum = 0;
      let cnt = 0;
      for (const savedSym of Object.values(data.symbols)) {
        if (savedSym.fundamental && typeof savedSym.fundamental.regimePhase === 'number') {
          sum += Math.sin(savedSym.fundamental.regimePhase);
          cnt++;
        }
      }
      this.marketRegime = cnt > 0 ? clampVal(sum / cnt, -1, 1) : 0;
    }

    this.fearBaseline =
      typeof data.fearBaseline === 'number' && Number.isFinite(data.fearBaseline)
        ? clampVal(data.fearBaseline, 22, 68)
        : clampVal(this.fearIndex, 22, 68);
    this.ambientFearOffset =
      typeof data.ambientFearOffset === 'number' && Number.isFinite(data.ambientFearOffset)
        ? clampVal(data.ambientFearOffset, -14, 14)
        : 0;

    if (typeof data.rngState === 'number' && Number.isFinite(data.rngState)) {
      this.rng.setState(data.rngState);
    }
    const restoredSession = this.resolveSessionAt(this.totalRealSec).session;
    this.lastAppliedSession = restoredSession;

    this.newsFeed = Array.isArray(data.newsFeed) ? structuredClone(data.newsFeed) : [];
    let maxRestoredNewsSeq = 0;
    for (const item of this.newsFeed) {
      if (typeof item.id === 'string' && item.id.startsWith('news_')) {
        const secondUnderscore = item.id.indexOf('_', 5);
        const parsedSeq =
          secondUnderscore > 5 ? Number(item.id.slice(5, secondUnderscore)) : Number.NaN;
        if (Number.isFinite(parsedSeq) && parsedSeq > maxRestoredNewsSeq) {
          maxRestoredNewsSeq = parsedSeq;
        }
      }
    }
    this.newsSeq = Math.max(this.newsSeq, maxRestoredNewsSeq);

    if (data.newsSchedule) {
      this.flashRolledDay = data.newsSchedule.flashRolledDay ?? 0;
      this.flashTriggerMinute = data.newsSchedule.flashTriggerMinute ?? -1;
      this.sectorRolledDay = data.newsSchedule.sectorRolledDay ?? 0;
      this.sectorTriggerMinute = data.newsSchedule.sectorTriggerMinute ?? -1;
    } else {
      this.flashRolledDay = 0;
      this.flashTriggerMinute = -1;
      this.sectorRolledDay = 0;
      this.sectorTriggerMinute = -1;
    }

    this.resetAllDailyFlows();
    if (data.dailyFlows) {
      for (const [sym, rec] of Object.entries(data.dailyFlows)) {
        if (rec) {
          this.dailyFlows.set(sym, structuredClone(rec));
        }
      }
    }

    this.flowHistoryByDay.clear();
    if (data.flowHistoryByDay) {
      const sortedDays = Object.keys(data.flowHistoryByDay)
        .map((k) => Number(k))
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b);
      for (const d of sortedDays) {
        const dayMap = data.flowHistoryByDay[d];
        if (dayMap && typeof dayMap === 'object') {
          this.flowHistoryByDay.set(d, structuredClone(dayMap));
        }
      }
    }

    this.accountManager.importRawAccount(data.playerRaw);
    if (data.mmRaw && Number.isFinite(data.mmRaw.cash)) {
      this.accountManager.importRawAccount(data.mmRaw);
    }
    if (data.ecoRaw) {
      const validIds = new Set(this.botProfiles.map((b) => b.id));
      for (const [id, rawAcc] of Object.entries(data.ecoRaw)) {
        if (validIds.has(id) && rawAcc && Number.isFinite(rawAcc.cash)) {
          this.accountManager.importRawAccount(rawAcc);
        }
      }
    }

    for (const [sym, savedSym] of Object.entries(data.symbols)) {
      const ctx = this.symbols.get(sym);
      if (!ctx) continue;

      if (savedSym.fundamental) {
        ctx.fundamental = {
          ...ctx.fundamental,
          ...structuredClone(savedSym.fundamental),
          sector: savedSym.fundamental.sector ?? ctx.fundamental.sector,
          minMultiple: savedSym.fundamental.minMultiple ?? ctx.fundamental.minMultiple,
          maxMultiple: savedSym.fundamental.maxMultiple ?? ctx.fundamental.maxMultiple,
          regimePhase: savedSym.fundamental.regimePhase ?? ctx.fundamental.regimePhase,
          totalCapitalLots: savedSym.fundamental.totalCapitalLots ?? ctx.fundamental.totalCapitalLots,
          floatLots: savedSym.fundamental.floatLots ?? ctx.fundamental.floatLots,
          liquidityScore: savedSym.fundamental.liquidityScore ?? ctx.fundamental.liquidityScore,
        };
      }
      if (!ctx.isFutures) {
        if (typeof savedSym.idioRegime === 'number' && Number.isFinite(savedSym.idioRegime)) {
          this.stockIdioRegime.set(sym, clampVal(savedSym.idioRegime, -1, 1));
        } else {
          const inferred = clampVal(Math.sin(ctx.fundamental.regimePhase) - 0.55 * this.marketRegime, -1, 1);
          this.stockIdioRegime.set(sym, inferred);
        }
      }
      if (savedSym.news) {
        ctx.news = structuredClone(savedSym.news);
      }

      const dayRef = savedSym.refPrice ?? savedSym.lastPrice;
      const limitRatio = ctx.isEtf ? 0.1 * Math.max(1, ctx.etfLeverage ?? 1) : 0.1;
      const tickSize = ctx.isEtf ? LocalMarketAdapter.ETF_TICK_SIZE : undefined;
      const engine = new MatchingEngine(
        sym,
        dayRef,
        savedSym.lastPrice,
        Boolean(ctx.isFutures),
        limitRatio,
        tickSize
      );
      engine.setCallAuctionMode(restoredSession === 'PRE_OPEN' || restoredSession === 'PRE_CLOSE');
      const aggregator = new CandleAggregator();
      aggregator.loadAll(savedSym.aggregatorData);

      if (Array.isArray(savedSym.openOrders) && savedSym.openOrders.length > 0) {
        engine.restoreOrders(savedSym.openOrders);
        for (const o of engine.getOpenOrders()) {
          this.trackAccountOrder(o);
        }
      }

      const ob = engine.getOrderBookSnapshot();
      this.accountManager.setMarketPrice(sym, savedSym.lastPrice, ob.limitUp, ob.limitDown);
      this.attachEngineHooks(engine, sym, aggregator);

      ctx.engine = engine;
      ctx.aggregator = aggregator;
    }

    if (data.indexData) {
      this.indexRefPoints = data.indexData.refPoints;
      this.indexLastPoints = data.indexData.lastPoints;
      const savedBaseCap = data.indexData.baseCap;
      if (typeof savedBaseCap === 'number' && Number.isFinite(savedBaseCap) && savedBaseCap > 0) {
        this.indexBaseCap = savedBaseCap;
      } else if (data.indexData.lastPoints > 0) {
        // 舊存檔沒有存基期除數：用讀檔當下的總市值反推，避免指數點位跳掉。
        this.indexBaseCap = this.calcCurrentIndexCap() / data.indexData.lastPoints;
      }
      this.indexAggregator.loadAll(data.indexData.aggregatorData);
    } else {
      this.indexLastPoints = this.calcCurrentIndexPoints();
      this.indexRefPoints = this.indexLastPoints;
    }

    if (data.nationalFundState) {
      const savedHistory = (data.nationalFundState.history ?? []).slice(-15);
      const currentPoints = this.calcCurrentIndexPoints();
      this.indexCloseHistory =
        savedHistory.length > 0
          ? savedHistory
          : [
              {
                day: this.getGameClock().tradingDay,
                points: Math.max(data.nationalFundState.peak ?? 0, currentPoints, INDEX_BASE_POINTS),
              },
            ];
      this.indexPeakPoints = Math.max(...this.indexCloseHistory.map((c) => c.points));
      this.indexDeepDrawdownDays = Math.max(0, data.nationalFundState.deepDays ?? 0);
      this.nationalFundArmed = data.nationalFundState.armed ?? true;
    } else {
      const currentPoints = this.calcCurrentIndexPoints();
      this.indexCloseHistory = [{ day: this.getGameClock().tradingDay, points: currentPoints }];
      this.indexPeakPoints = Math.max(this.indexPeakPoints, currentPoints);
      this.indexDeepDrawdownDays = 0;
      this.nationalFundArmed = true;
    }

    for (const [idxSym, secCtx] of this.sectorIndices.entries()) {
      const savedSec = data.sectorIndexData?.[idxSym];
      if (savedSec) {
        secCtx.refPoints = savedSec.refPoints;
        secCtx.lastPoints = savedSec.lastPoints;
        const savedBaseCap = savedSec.baseCap;
        if (typeof savedBaseCap === 'number' && Number.isFinite(savedBaseCap) && savedBaseCap > 0) {
          secCtx.baseCap = savedBaseCap;
        } else if (savedSec.lastPoints > 0) {
          secCtx.baseCap = this.calcCurrentSectorCap(secCtx.meta.id) / savedSec.lastPoints;
        }
        secCtx.aggregator.loadAll(savedSec.aggregatorData);
      } else {
        secCtx.lastPoints = this.calcCurrentSectorPoints(secCtx.meta.id);
        secCtx.refPoints = secCtx.lastPoints;
      }
    }
  }

  private requireSymbol(symbol: string): SymbolContext {
    const ctx = this.symbols.get(symbol);
    if (!ctx) throw new OrderRejectError('OTHER', `找不到標的代碼：${symbol}`);
    return ctx;
  }
}
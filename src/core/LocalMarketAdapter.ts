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
  PriceVolumeLevel,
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
  type MacroNewsTemplate,
  type MacroRateType,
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
  foreignTargetPrice: number;
  foreignTargetUpdatedDay: number;
  dailyPriceVolumes: Map<number, PriceVolumeLevel>;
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

export interface BrokerBranchMeta {
  id: string;
  name: string;
  region: 'DOMESTIC' | 'FOREIGN';
}

export interface DailyBrokerFlowRow {
  brokerId: string;
  name: string;
  region: 'DOMESTIC' | 'FOREIGN';
  buyQty: number;
  buyAmount: number;
  avgBuyPrice: number;
  sellQty: number;
  sellAmount: number;
  avgSellPrice: number;
  netQty: number;
  netAmount: number;
}

interface DailyBrokerBucket {
  buyQty: number;
  buyAmount: number;
  sellQty: number;
  sellAmount: number;
}

const BROKER_BRANCHES: BrokerBranchMeta[] = [
  { id: 'dom_taipei_main', name: '寶島證券-台北總部', region: 'DOMESTIC' },
  { id: 'dom_xinyi', name: '華夏證券-信義分點', region: 'DOMESTIC' },
  { id: 'dom_hsinchu', name: '福爾摩沙-竹科分點', region: 'DOMESTIC' },
  { id: 'for_starlight', name: '星辰環球 (Starlight)', region: 'FOREIGN' },
  { id: 'for_silverrock', name: '白銀資本 (SilverRock)', region: 'FOREIGN' },
  { id: 'for_bluewhale', name: '藍鯨投資 (BlueWhale)', region: 'FOREIGN' },
  { id: 'for_aurora', name: '極光證券 (Aurora)', region: 'FOREIGN' },
  { id: 'for_goldtree', name: '黃金樹資本 (GoldTree)', region: 'FOREIGN' },
];

const DOMESTIC_BROKER_IDS = BROKER_BRANCHES.filter((b) => b.region === 'DOMESTIC').map((b) => b.id);
const FOREIGN_BROKER_IDS = BROKER_BRANCHES.filter((b) => b.region === 'FOREIGN').map((b) => b.id);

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
  private static readonly MAX_FLOW_HISTORY_DAYS = 30;
  static readonly SHORT_LENDER_ACCOUNT_ID = 'prop_dealer_1';
  static readonly ETF_TICK_SIZE = 0.1;
  static readonly DAILY_SHORT_BORROW_RATE = 0.0001;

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
  private botBrokerMap = new Map<string, string>();
  private domesticBrokerPool: string[] = [];
  private foreignBrokerPool: string[] = [];

  private openOrdersByAccount = new Map<string, Map<string, Order>>();

  private dailyFlows = new Map<string, Record<ParticipantGroup, DailyFlowStat>>();
  private dailyAccountFlows = new Map<
    string,
    Map<string, { buyQty: number; sellQty: number; buyAmount: number; sellAmount: number }>
  >();
  private flowHistoryByDay = new Map<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>();
  private brokerFlowHistoryByDay = new Map<number, Record<string, Record<string, DailyBrokerBucket>>>();
  private playerTradeMarks = new Map<string, Record<number, 'B' | 'S' | 'T'>>();
  private newsFeed: NewsFeedItem[] = [];
  private newsSeq = 0;
  private flashRolledDay = 0;
  private flashTriggerMinute = -1;
  private sectorRolledDay = 0;
  private sectorTriggerMinute = -1;

  private fearIndex = 40.0;
  private crisisUntilTradingDay = 0;
  private recessionUntilTradingDay = 0;
  private recessionValuationScale = 1.0;
  private middleEastWarActive = false;
  private middleEastWarStartDay = 0;
  private middleEastWarFirstHikeDone = false;
  private rateCycleType: 'HIKE' | 'CUT' | null = null;
  private rateCycleUntilDay = 0;
  private lastMiddleEastWarDay = -999;
  private lastHikeCycleDay = -999;
  private lastCutCycleDay = -999;
  private lastMacroThemeDay = -999;
  private superCycleSymbol: string | null = null;
  private superCyclePhase: 'BOOM' | 'BUST' | null = null;
  private superCycleNextStepDay = 0;
  private superCycleBoomEndDay = 0;
  private superCycleBustEndDay = 0;
  private lastSuperCycleDay = -999;
  private sentimentPhase = 0.0;
  private sentimentAcc = 0.0;

  private marketRegime = 0.0;
  private stockIdioRegime = new Map<string, number>();
  private fearBaseline = 42.0;
  private ambientFearOffset = 0.0;

  private indexAggregator = new CandleAggregator();
  private indexBaseCap = 1;
  private indexRefPoints = INDEX_BASE_POINTS;
  private indexLastPoints = INDEX_BASE_POINTS;

  private indexPeakPoints = INDEX_BASE_POINTS;
  private indexDeepDrawdownDays = 0;
  private nationalFundArmed = true;
  private lastNationalFundDay = -999;
  private indexCloseHistory: Array<{ day: number; points: number }> = [];

  static readonly PRE_OPEN_REAL_SEC = 60;
  static readonly TRADING_REAL_SEC = 600;
  static readonly PRE_CLOSE_REAL_SEC = 60;
  static readonly CLOSED_REAL_SEC = 60;
  static readonly FULL_CYCLE_REAL_SEC = 780;

  private totalRealSec = 0;
  private lastAppliedSession: MarketSession = 'PRE_OPEN';
  private suppressIndexCandleUpdates = false;
  private batchAuctionIndexTurnover = 0;
  private batchAuctionLastTrade: Trade | null = null;
  private batchAuctionSectorTurnover = new Map<SectorId, { turnover: number; trade: Trade }>();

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

    this.poolScale = 1;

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
    const sectorGrowthDelta: Partial<Record<SectorId, number>> = {};
    const sectorPhaseShift: Partial<Record<SectorId, number>> = {};

    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const f = ctx.fundamental;
      const lo = Number.isFinite(f.minMultiple) ? f.minMultiple : 0;
      const hi = Number.isFinite(f.maxMultiple) ? f.maxMultiple : 0;
      if (!(hi > lo) || hi <= 0) continue;
      const base = f.model === 'PB' ? f.bvps : f.eps;
      if (!(base > 0)) continue;

      if (sectorGrowthDelta[ctx.sector] === undefined) {
        sectorGrowthDelta[ctx.sector] = -0.0012 + this.rng.next() * 0.0027;
        sectorPhaseShift[ctx.sector] = (this.rng.next() - 0.5) * 1.1;
      }

      const growthJitter = (this.rng.next() - 0.5) * 0.0008;
      f.epsGrowthRate = Math.max(
        0.0002,
        Math.round((f.epsGrowthRate + (sectorGrowthDelta[ctx.sector] ?? 0) + growthJitter) * 100000) / 100000
      );
      const phaseJitter = (this.rng.next() - 0.5) * 0.25;
      const initPhase = clampVal((sectorPhaseShift[ctx.sector] ?? 0) + phaseJitter, -1.0, 1.0);
      f.regimePhase = initPhase;
      this.stockIdioRegime.set(ctx.symbol, clampVal(Math.sin(initPhase), -1, 1));

      const u = 0.40 + this.rng.next() * 0.20;
      const mult = lo + (hi - lo) * u;
      const initPrice = TickSystem.snapPrice(Math.max(1, base * mult), false);

      ctx.engine.resetOpeningQuote(initPrice);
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

  /**
   * 券源總額與可借張數：自營商 80% 庫存 + 投信 ETF 10% 庫存 + 價值外資 10% 庫存。
   */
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

    const dealerQty = Math.max(
      0,
      this.accountManager.getAccountState('prop_dealer_1').positions[symbol]?.quantity ?? 0
    );
    const foreignTechQty = Math.max(
      0,
      this.accountManager.getAccountState('foreign_tech_fear_1').positions[symbol]?.quantity ?? 0
    );
    const foreignValQty =
      Math.max(0, this.accountManager.getAccountState('foreign_value_1').positions[symbol]?.quantity ?? 0) +
      Math.max(0, this.accountManager.getAccountState('foreign_sovereign_1').positions[symbol]?.quantity ?? 0);

    const totalShortCapLots = Math.floor(
      dealerQty * 0.8 + foreignTechQty * 0.1 + foreignValQty * 0.1
    );

    const dealerBot = this.botProfiles.find((b) => b.id === LocalMarketAdapter.SHORT_LENDER_ACCOUNT_ID);
    const capTier = this.getStockCapTier(symbol);
    const rawRatio = dealerBot ? this.calcBotRawRatioForSymbol(dealerBot, capTier, ctx.sector) : 0.015;
    const targetPoolLots = Math.max(200, Math.round(ctx.fundamental.floatLots * Math.max(0.005, rawRatio)));

    const totalShortUsed = this.accountManager.getTotalShortUsedLots(symbol);
    const availableBorrowLots = Math.max(0, totalShortCapLots - totalShortUsed);

    return {
      targetPoolLots,
      dealerOwnedLots: dealerQty,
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

  /** 金融海嘯：估值直接乘以 0.75、引發後續 20 天經濟衰退。 */
  triggerFinancialCrisis(): void {
    const day = this.getGameClock().tradingDay;
    const headline = '【金融海嘯】全球金融市場爆發系統性危機，經濟進入衰退期、企業估值全面下修';
    this.recessionValuationScale = 0.75;
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      ctx.news = {
        ...ctx.news,
        headline,
        sentimentScore: -1,
        momentumBias: -0.95,
        decayPerDay: 0.25,
        updatedAtDay: day,
      };
    }
    this.fearIndex = 92;
    this.ambientFearOffset = -14;
    this.crisisUntilTradingDay = day + 2;
    this.recessionUntilTradingDay = day + 20;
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
    this.assignBrokerToBot(cloned);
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
    } else if (
      cloned.id === 'macro_hedge_fund' ||
      cloned.id === 'tech_momentum_hf' ||
      cloned.id === 'event_arb_hf' ||
      cloned.id === 'pacific_macro_hf' ||
      cloned.id === 'biotech_quant_hf'
    ) {
      this.grantHedgeFundRandomSeedHoldings(cloned);
    }
  }

  /** 為對沖基金於開局扣現金隨機派發 25%~45% 資金的 2~4 檔底倉，錯開建倉與出貨節奏 */
  private grantHedgeFundRandomSeedHoldings(bot: BotProfile): void {
    const candidates = Array.from(this.symbols.values())
      .filter((ctx) => !ctx.isFutures && !ctx.isEtf && ctx.engine.getRefPrice() > 0)
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
    if (candidates.length === 0) return;

    const acc = this.accountManager.getAccountState(bot.id);
    if (acc.cash <= 0) return;

    const seedCashRatio = 0.25 + this.rng.next() * 0.20;
    const totalSeedBudget = Math.floor(acc.cash * seedCashRatio);
    if (totalSeedBudget <= 0) return;

    const pickCount = Math.min(candidates.length, 2 + Math.floor(this.rng.next() * 3));
    const pool = candidates.map((ctx) => ({
      ctx,
      weight: Math.max(0.05, bot.sectorBias?.[ctx.sector] ?? 1.0),
    }));
    const picked: SymbolContext[] = [];

    for (let i = 0; i < pickCount && pool.length > 0; i++) {
      const totalW = pool.reduce((sum, item) => sum + item.weight, 0);
      let roll = this.rng.next() * totalW;
      let chosenIdx = pool.length - 1;
      for (let j = 0; j < pool.length; j++) {
        roll -= pool[j].weight;
        if (roll <= 0) {
          chosenIdx = j;
          break;
        }
      }
      picked.push(pool[chosenIdx].ctx);
      pool.splice(chosenIdx, 1);
    }

    const rawShares = picked.map(() => 0.6 + this.rng.next() * 0.8);
    const shareSum = rawShares.reduce((sum, v) => sum + v, 0);

    for (let i = 0; i < picked.length; i++) {
      const ctx = picked[i];
      const refPrice = ctx.engine.getRefPrice();
      const allocBudget = totalSeedBudget * (rawShares[i] / shareSum);
      const capLots = getMomentumWhaleMaxLots(this, bot, ctx.symbol, ctx.fundamental.floatLots);
      const maxSeedLots = Math.max(1, Math.floor(capLots * 0.60));
      const affordLots = Math.floor(this.accountManager.getAccountState(bot.id).cash / (refPrice * 1000));
      const lots = Math.min(maxSeedLots, affordLots, Math.floor(allocBudget / (refPrice * 1000)));
      if (lots >= 1) {
        this.accountManager.grantInitialPosition(bot.id, ctx.symbol, lots, refPrice, true);
      }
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
      foreignTargetPrice: 0,
      foreignTargetUpdatedDay: 1,
      dailyPriceVolumes: new Map(),
      isFutures: true,
    });
  }

  isFuturesSymbol(symbol: string): boolean {
    return symbol === FUTURES_SYMBOL || Boolean(this.symbols.get(symbol)?.isFutures);
  }

  isEtfSymbol(symbol: string): boolean {
    return Boolean(this.symbols.get(symbol)?.isEtf);
  }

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

  getEtfAnchorPrice(symbol: string): number {
    const ctx = this.symbols.get(symbol);
    if (!ctx) return 0;
    if (!ctx.isEtf) return ctx.engine.getRefPrice();

    const leverage = ctx.etfLeverage ?? 1;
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

    const prevMult = ctx.news.valuationMultiplier > 0 ? ctx.news.valuationMultiplier : 1;
    const nextMult = clampVal(prevMult * (1 + clampedImpact), 0.4, 1.6);

    ctx.news = {
      symbol,
      headline: event.headline,
      sentimentScore: Math.round(clampedScore * 100) / 100,
      valuationMultiplier: Math.round(nextMult * 10000) / 10000,
      momentumBias: Math.round(bias * 0.7 * 100) / 100,
      decayPerDay: clampVal(event.decayPerDay ?? 0.35, 0.05, 1),
      updatedAtDay: day,
    };

    return this.getStockValuation(symbol)!;
  }

  private applyMarketWideNews(event: NewsEventInput): void {
    const day = this.getGameClock().tradingDay;
    const score = clampVal(event.sentimentScore, -1, 1);
    const impact = clampVal(event.valuationImpactPct, -0.5, 0.8);
    const bias = clampVal(event.momentumBias ?? score, -1, 1);
    for (const ctx of this.symbols.values()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const prevMult = ctx.news.valuationMultiplier > 0 ? ctx.news.valuationMultiplier : 1;
      const nextMult = clampVal(prevMult * (1 + impact), 0.4, 1.6);
      ctx.news = {
        symbol: ctx.symbol,
        headline: event.headline,
        sentimentScore: Math.round(score * 100) / 100,
        valuationMultiplier: Math.round(nextMult * 10000) / 10000,
        momentumBias: Math.round(bias * 0.7 * 100) / 100,
        decayPerDay: clampVal(event.decayPerDay ?? 0.35, 0.05, 1),
        updatedAtDay: day,
      };
    }
    this.shiftFearIndex(-score * 5.0);
    this.marketRegime = clampVal(this.marketRegime + score * 0.25, -1, 1);
  }

  private computeForeignTargetPrice(ctx: SymbolContext): number {
    if (ctx.isFutures || ctx.isEtf) return 0;
    const sentimentScale = this.getMarketSentiment().valuationScale;
    const combinedMult = ctx.news.valuationMultiplier * sentimentScale * this.recessionValuationScale;
    const effectiveFairValue = Math.max(1, ctx.fundamental.intrinsicValue * combinedMult);
    const newsShift = Math.max(-0.22, Math.min(0.25, ctx.news.sentimentScore * 0.18));
    return TickSystem.snapPrice(Math.max(1, effectiveFairValue * (1.12 + newsShift)));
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
    const combinedMult = ctx.news.valuationMultiplier * sentimentScale * this.recessionValuationScale;

    const effectiveFairValue = TickSystem.snapPrice(
      Math.max(1, ctx.fundamental.intrinsicValue * combinedMult)
    );
    const fairValueLow = TickSystem.snapPrice(
      Math.max(1, baseUnit * ctx.fundamental.minMultiple * combinedMult)
    );
    const fairValueHigh = TickSystem.snapPrice(
      Math.max(fairValueLow + 1, baseUnit * ctx.fundamental.maxMultiple * combinedMult)
    );

    const foreignTargetPrice =
      ctx.isEtf || ctx.isFutures
        ? 0
        : ctx.foreignTargetPrice > 0
          ? ctx.foreignTargetPrice
          : this.computeForeignTargetPrice(ctx);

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
      fundamental: { ...ctx.fundamental },
      news: { ...ctx.news },
      effectiveFairValue,
      fairValueLow,
      fairValueHigh,
      foreignTargetPrice,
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

  /** 開局依可重現 RNG 將非散戶、非期貨造市商之機構 AI 均勻分發至 3 國內 / 5 國外券商分點 */
  private assignBrokerToBot(bot: BotProfile): void {
    if (bot.id === this.marketMakerId || bot.group === 'RETAIL') return;

    const isForeign = bot.group === 'FOREIGN';
    const pool = isForeign ? this.foreignBrokerPool : this.domesticBrokerPool;
    if (pool.length === 0) {
      const source = isForeign ? FOREIGN_BROKER_IDS : DOMESTIC_BROKER_IDS;
      pool.push(...source);
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(this.rng.next() * (i + 1));
        const tmp = pool[i];
        pool[i] = pool[j];
        pool[j] = tmp;
      }
    }
    const assigned = pool.pop();
    if (assigned) {
      this.botBrokerMap.set(bot.id, assigned);
    }
  }

  private archiveCurrentDailyFlowsToHistory(completedDay: number): void {
    if (completedDay <= 0) return;
    const snapshotBySymbol: Record<string, Record<ParticipantGroup, DailyFlowStat>> = {};
    for (const [sym, rec] of this.dailyFlows.entries()) {
      snapshotBySymbol[sym] = structuredClone(rec);
    }
    this.flowHistoryByDay.set(completedDay, snapshotBySymbol);

    const brokerSnapshotBySymbol: Record<string, Record<string, DailyBrokerBucket>> = {};
    for (const [sym, accMap] of this.dailyAccountFlows.entries()) {
      const ctx = this.symbols.get(sym);
      if (!ctx || ctx.isFutures) continue;
      const byBroker: Record<string, DailyBrokerBucket> = {};
      for (const [accId, stat] of accMap.entries()) {
        const brokerId = this.botBrokerMap.get(accId);
        if (!brokerId) continue;
        const b = (byBroker[brokerId] ??= { buyQty: 0, buyAmount: 0, sellQty: 0, sellAmount: 0 });
        b.buyQty += stat.buyQty;
        b.buyAmount += stat.buyAmount;
        b.sellQty += stat.sellQty;
        b.sellAmount += stat.sellAmount;
      }
      if (Object.keys(byBroker).length > 0) {
        brokerSnapshotBySymbol[sym] = byBroker;
      }
    }
    this.brokerFlowHistoryByDay.set(completedDay, brokerSnapshotBySymbol);

    while (this.flowHistoryByDay.size > LocalMarketAdapter.MAX_FLOW_HISTORY_DAYS) {
      const oldestDay = this.flowHistoryByDay.keys().next().value;
      if (oldestDay === undefined) break;
      this.flowHistoryByDay.delete(oldestDay);
      this.brokerFlowHistoryByDay.delete(oldestDay);
    }
  }

  getAvailableFlowDays(): number[] {
    return Array.from(this.flowHistoryByDay.keys()).sort((a, b) => b - a);
  }

  private resetAllDailyFlows(): void {
    this.dailyFlows.clear();
    this.dailyAccountFlows.clear();
    this.initDailyFlowBucket(INDEX_SYMBOL);
    for (const secIdxSym of this.sectorIndices.keys()) {
      this.initDailyFlowBucket(secIdxSym);
    }
    for (const sym of this.symbols.keys()) {
      this.initDailyFlowBucket(sym);
    }
  }

  private recordPlayerTradeMark(symbol: string, side: 'BUY' | 'SELL'): void {
    const clock = this.getCurrentMarketClock();
    const safeDay = Math.max(0, clock.dayIndex);
    const clampedMin = Math.max(0, Math.min(CandleAggregator.TRADING_MINUTES_PER_DAY, Math.floor(clock.intradayMinute)));
    const totalMarketMin = safeDay * CandleAggregator.TRADING_MINUTES_PER_DAY + clampedMin;
    let rec = this.playerTradeMarks.get(symbol);
    if (!rec) {
      rec = {};
      this.playerTradeMarks.set(symbol, rec);
    }
    const nextMark: 'B' | 'S' = side === 'BUY' ? 'B' : 'S';
    const prev = rec[totalMarketMin];
    if (!prev) {
      rec[totalMarketMin] = nextMark;
    } else if (prev !== nextMark) {
      rec[totalMarketMin] = 'T';
    }
  }

  /** 依指定 K 線週期彙總玩家買賣點標記（B=買進、S=賣出、T=同根既有買又有賣） */
  getPlayerTradeMarkers(symbol: string, timeframe: CandleTimeframe): Record<number, 'B' | 'S' | 'T'> {
    const out: Record<number, 'B' | 'S' | 'T'> = {};
    const rec = this.playerTradeMarks.get(symbol);
    if (!rec) return out;

    const minsPerDay = CandleAggregator.TRADING_MINUTES_PER_DAY;
    for (const [rawMin, mark] of Object.entries(rec)) {
      const totalMin = Number(rawMin);
      if (!Number.isFinite(totalMin)) continue;
      let bucket = totalMin;
      if (timeframe === '5m') {
        bucket = Math.floor(totalMin / 5);
      } else if (timeframe === '1D') {
        bucket = Math.floor(totalMin / minsPerDay);
      } else if (timeframe === '1W') {
        bucket = Math.floor(Math.floor(totalMin / minsPerDay) / CandleAggregator.DAYS_PER_WEEK);
      } else if (timeframe === '1M') {
        bucket = Math.floor(Math.floor(totalMin / minsPerDay) / CandleAggregator.DAYS_PER_MONTH);
      }
      const prev = out[bucket];
      if (!prev) {
        out[bucket] = mark;
      } else if (prev !== mark) {
        out[bucket] = 'T';
      }
    }
    return out;
  }

  private recordDailyFlow(trade: Trade): void {
    if (trade.buyerAccountId === this.defaultPlayerId) {
      this.recordPlayerTradeMark(trade.symbol, 'BUY');
    }
    if (trade.sellerAccountId === this.defaultPlayerId) {
      this.recordPlayerTradeMark(trade.symbol, 'SELL');
    }
    const buyerGroup = this.resolveParticipantGroup(trade.buyerAccountId);
    const sellerGroup = this.resolveParticipantGroup(trade.sellerAccountId);
    const unitScale = this.isFuturesSymbol(trade.symbol) ? FUTURES_MULTIPLIER : 1000;
    const grossAmount = trade.price * trade.quantity * unitScale;

    const symBucket = this.initDailyFlowBucket(trade.symbol);
    symBucket[buyerGroup].buyQty += trade.quantity;
    symBucket[buyerGroup].buyAmount += grossAmount;
    symBucket[sellerGroup].sellQty += trade.quantity;
    symBucket[sellerGroup].sellAmount += grossAmount;

    let accMap = this.dailyAccountFlows.get(trade.symbol);
    if (!accMap) {
      accMap = new Map();
      this.dailyAccountFlows.set(trade.symbol, accMap);
    }
    const buyerStat = accMap.get(trade.buyerAccountId) ?? { buyQty: 0, sellQty: 0, buyAmount: 0, sellAmount: 0 };
    buyerStat.buyQty += trade.quantity;
    buyerStat.buyAmount += grossAmount;
    accMap.set(trade.buyerAccountId, buyerStat);

    const sellerStat = accMap.get(trade.sellerAccountId) ?? { buyQty: 0, sellQty: 0, buyAmount: 0, sellAmount: 0 };
    sellerStat.sellQty += trade.quantity;
    sellerStat.sellAmount += grossAmount;
    accMap.set(trade.sellerAccountId, sellerStat);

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

  /** 取得指定個股／ETF 的 8 間券商分點買賣超排行（不含散戶、玩家與期貨造市商） */
  getDailyBrokerFlows(symbol: string, day?: number): DailyBrokerFlowRow[] {
    const ctx = this.symbols.get(symbol);
    if (!ctx || ctx.isFutures) return [];

    let bucketMap: Record<string, DailyBrokerBucket> | undefined;
    if (day !== undefined) {
      bucketMap = this.brokerFlowHistoryByDay.get(day)?.[symbol];
    } else {
      const accMap = this.dailyAccountFlows.get(symbol);
      if (accMap) {
        bucketMap = {};
        for (const [accId, stat] of accMap.entries()) {
          const brokerId = this.botBrokerMap.get(accId);
          if (!brokerId) continue;
          const b = (bucketMap[brokerId] ??= { buyQty: 0, buyAmount: 0, sellQty: 0, sellAmount: 0 });
          b.buyQty += stat.buyQty;
          b.buyAmount += stat.buyAmount;
          b.sellQty += stat.sellQty;
          b.sellAmount += stat.sellAmount;
        }
      }
    }

    return BROKER_BRANCHES.map((meta) => {
      const s = bucketMap?.[meta.id] ?? { buyQty: 0, buyAmount: 0, sellQty: 0, sellAmount: 0 };
      const avgBuyPrice = s.buyQty > 0 ? Math.round((s.buyAmount / (s.buyQty * 1000)) * 100) / 100 : 0;
      const avgSellPrice = s.sellQty > 0 ? Math.round((s.sellAmount / (s.sellQty * 1000)) * 100) / 100 : 0;
      return {
        brokerId: meta.id,
        name: meta.name,
        region: meta.region,
        buyQty: s.buyQty,
        buyAmount: s.buyAmount,
        avgBuyPrice,
        sellQty: s.sellQty,
        sellAmount: s.sellAmount,
        avgSellPrice,
        netQty: s.buyQty - s.sellQty,
        netAmount: s.buyAmount - s.sellAmount,
      };
    }).sort((a, b) => {
      if (b.netQty !== a.netQty) return b.netQty - a.netQty;
      return b.buyQty + b.sellQty - (a.buyQty + a.sellQty);
    });
  }

  getDailyAccountFlows(symbol?: string): Array<{
    symbol: string;
    accountId: string;
    buyQty: number;
    sellQty: number;
    netQty: number;
    buyAmount: number;
    sellAmount: number;
    netAmount: number;
  }> {
    const out: Array<{
      symbol: string;
      accountId: string;
      buyQty: number;
      sellQty: number;
      netQty: number;
      buyAmount: number;
      sellAmount: number;
      netAmount: number;
    }> = [];
    const targetSymbols = symbol ? [symbol] : Array.from(this.dailyAccountFlows.keys());
    for (const sym of targetSymbols) {
      const accMap = this.dailyAccountFlows.get(sym);
      if (!accMap) continue;
      for (const [accountId, s] of accMap.entries()) {
        out.push({
          symbol: sym,
          accountId,
          buyQty: s.buyQty,
          sellQty: s.sellQty,
          netQty: s.buyQty - s.sellQty,
          buyAmount: s.buyAmount,
          sellAmount: s.sellAmount,
          netAmount: s.buyAmount - s.sellAmount,
        });
      }
    }
    return out;
  }

  getAccountDailyNetAmount(accountId: string): number {
    let net = 0;
    for (const accMap of this.dailyAccountFlows.values()) {
      const s = accMap.get(accountId);
      if (s) net += s.buyAmount - s.sellAmount;
    }
    return net;
  }

  private recomputeAllIndexBaseCaps(): void {
    let totalCap = 0;
    const sectorCaps = new Map<SectorId, number>();

    for (const ctx of this.symbols.values()) {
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
    if (this.isEtfSymbol(trade.symbol)) return;

    const turnoverBillion = (trade.price * trade.quantity) / 100_000;
    const symCtx = this.symbols.get(trade.symbol);

    if (this.suppressIndexCandleUpdates) {
      this.batchAuctionIndexTurnover += turnoverBillion;
      this.batchAuctionLastTrade = trade;
      if (symCtx) {
        const prev = this.batchAuctionSectorTurnover.get(symCtx.sector);
        this.batchAuctionSectorTurnover.set(symCtx.sector, {
          turnover: (prev?.turnover ?? 0) + turnoverBillion,
          trade,
        });
      }
      return;
    }

    const newIndex = this.calcCurrentIndexPoints();
    this.indexLastPoints = newIndex;
    const { dayIndex, intradayMinute } = this.getCurrentMarketClock();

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
      this.recordDailyPriceVolume(symbol, trade);
      const { dayIndex, intradayMinute } = this.getCurrentMarketClock();
      aggregator.onTradeWithMarketClock(trade, dayIndex, intradayMinute);
      this.onComponentTrade(trade);
    });
  }

  private recordDailyPriceVolume(symbol: string, trade: Trade): void {
    const ctx = this.symbols.get(symbol);
    if (!ctx) return;
    let row = ctx.dailyPriceVolumes.get(trade.price);
    if (!row) {
      row = { price: trade.price, totalQty: 0, buyQty: 0, sellQty: 0, neutralQty: 0 };
      ctx.dailyPriceVolumes.set(trade.price, row);
    }
    row.totalQty += trade.quantity;
    if (trade.aggressorSide === 'BUY') row.buyQty += trade.quantity;
    else if (trade.aggressorSide === 'SELL') row.sellQty += trade.quantity;
    else row.neutralQty += trade.quantity;
  }

  getDailyPriceVolumeDistribution(symbol: string): PriceVolumeLevel[] {
    if (this.isIndexSymbol(symbol)) return [];
    const ctx = this.symbols.get(symbol);
    if (!ctx) return [];
    return Array.from(ctx.dailyPriceVolumes.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => b.price - a.price);
  }

  isIndexSymbol(symbol: string): boolean {
    return symbol === INDEX_SYMBOL || this.sectorIndices.has(symbol);
  }

  isSectorIndexSymbol(symbol: string): boolean {
    return this.sectorIndices.has(symbol);
  }

  isCallAuctionSession(): boolean {
    const session = this.getGameClock().session;
    return session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  }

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

    if (newDay <= 1 || !this.nationalFundArmed || drawdown < 0.2 || newDay - this.lastNationalFundDay < 50) return null;
    this.nationalFundArmed = false;
    this.lastNationalFundDay = newDay;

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

  private pickMacroRateTemplate(newDay: number): MacroNewsTemplate {
    let weights: Record<MacroRateType, number>;
    if (this.middleEastWarActive && !this.middleEastWarFirstHikeDone) {
      this.middleEastWarFirstHikeDone = true;
      weights = { HIKE_1: 70, HIKE_2: 25, HIKE_3: 5, HOLD: 0, CUT_1: 0, CUT_2: 0, CUT_3: 0 };
    } else if (this.middleEastWarActive) {
      weights = { HIKE_1: 40, HIKE_2: 15, HIKE_3: 5, HOLD: 40, CUT_1: 0, CUT_2: 0, CUT_3: 0 };
    } else if (this.rateCycleType === 'HIKE' && newDay <= this.rateCycleUntilDay) {
      weights = { HIKE_1: 40, HIKE_2: 10, HIKE_3: 5, HOLD: 30, CUT_1: 15, CUT_2: 0, CUT_3: 0 };
    } else if (this.rateCycleType === 'CUT' && newDay <= this.rateCycleUntilDay) {
      weights = { HIKE_1: 15, HIKE_2: 0, HIKE_3: 0, HOLD: 30, CUT_1: 40, CUT_2: 10, CUT_3: 5 };
    } else {
      weights = { HIKE_1: 30, HIKE_2: 5, HIKE_3: 0, HOLD: 30, CUT_1: 30, CUT_2: 5, CUT_3: 0 };
    }

    let totalWeight = 0;
    for (const tpl of MACRO_RATE_TEMPLATES) {
      totalWeight += weights[tpl.type] ?? 0;
    }
    let roll = this.rng.next() * Math.max(1, totalWeight);
    for (const tpl of MACRO_RATE_TEMPLATES) {
      roll -= weights[tpl.type] ?? 0;
      if (roll <= 0) return tpl;
    }
    return MACRO_RATE_TEMPLATES[3] ?? MACRO_RATE_TEMPLATES[0];
  }

  private applyMacroRateDecision(newDay: number, prefix = '', overrideType?: MacroRateType): string {
    const tpl = overrideType
      ? (MACRO_RATE_TEMPLATES.find((t) => t.type === overrideType) ?? this.pickMacroRateTemplate(newDay))
      : this.pickMacroRateTemplate(newDay);
    const headline = prefix ? `${prefix}${tpl.headline.replace(/^【央行決議】/, '')}` : tpl.headline;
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
        headline,
        sentimentScore: stockSentiment,
        valuationImpactPct: impactPct,
        decayPerDay: 0.25,
      });
    }
    this.pushNewsFeed('MACRO', '總經利率', headline, tpl.sentiment, '08:30:00');
    return headline;
  }

  private startMiddleEastWar(day: number): string {
    this.middleEastWarActive = true;
    this.middleEastWarStartDay = day;
    this.middleEastWarFirstHikeDone = false;
    this.lastMiddleEastWarDay = day;
    this.lastMacroThemeDay = day;
    const warHeadline =
      '【地緣危機】中東戰事爆發！全球避險情緒急升、油價飆漲，航運股因繞道運價大漲逆勢受惠';
    for (const [symbol, ctx] of this.symbols.entries()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const isShipping = ctx.sector === 'SHIPPING';
      this.applyNewsEvent(symbol, {
        headline: warHeadline,
        sentimentScore: isShipping ? 0.65 : -0.73,
        valuationImpactPct: isShipping ? 0.08 : -0.07,
        momentumBias: isShipping ? 0.65 : -0.73,
        decayPerDay: 0.18,
      });
    }
    this.pushNewsFeed('MACRO', '地緣政治', warHeadline, -0.73, '08:30:00');
    return warHeadline;
  }

  private endMiddleEastWar(): string {
    this.middleEastWarActive = false;
    const peaceHeadline =
      '【中東停火】中東各方達成停火協議！全球風險偏好強勢回溫，航運運價利多出盡回吐';
    for (const [symbol, ctx] of this.symbols.entries()) {
      if (ctx.isFutures || ctx.isEtf) continue;
      const isShipping = ctx.sector === 'SHIPPING';
      this.applyNewsEvent(symbol, {
        headline: peaceHeadline,
        sentimentScore: isShipping ? -0.65 : 0.95,
        valuationImpactPct: isShipping ? -0.08 : 0.07,
        momentumBias: isShipping ? -0.65 : 0.85,
        decayPerDay: 0.22,
      });
    }
    this.pushNewsFeed('MACRO', '地緣政治', peaceHeadline, 0.95, '08:30:00');
    return peaceHeadline;
  }

  private startRateCycle(type: 'HIKE' | 'CUT', day: number): string {
    this.rateCycleType = type;
    this.rateCycleUntilDay = day + 60;
    if (type === 'HIKE') this.lastHikeCycleDay = day;
    else this.lastCutCycleDay = day;
    this.lastMacroThemeDay = day;
    const cycleHeadline =
      type === 'HIKE'
        ? '【利率週期】通膨壓力升溫，市場正式進入「升息循環」（預計維持 60 天）'
        : '【利率週期】經濟趨緩轉向寬鬆，市場正式進入「降息循環」（預計維持 60 天）';
    this.pushNewsFeed('MACRO', '總經利率', cycleHeadline, type === 'HIKE' ? -0.25 : 0.35, '08:30:00');
    return cycleHeadline;
  }

  triggerMiddleEastWar(): string {
    return this.startMiddleEastWar(this.getGameClock().tradingDay);
  }

  triggerMiddleEastPeace(): string {
    return this.endMiddleEastWar();
  }

  triggerRateCycle(type: 'HIKE' | 'CUT'): string {
    return this.startRateCycle(type, this.getGameClock().tradingDay);
  }

  triggerMacroRateDecision(rateType?: MacroRateType): string {
    return this.applyMacroRateDecision(this.getGameClock().tradingDay, '', rateType);
  }

  private startSuperCycle(day: number, targetSymbol?: string): string | null {
    const candidates = ['1010', '1013', '1015', '1018'].filter((sym) => this.symbols.has(sym));
    if (candidates.length === 0) return null;
    const cleanTarget = targetSymbol !== undefined ? String(targetSymbol).trim() : undefined;
    const sym = cleanTarget && this.symbols.has(cleanTarget)
      ? cleanTarget
      : candidates[Math.floor(this.rng.next() * candidates.length)];
    const ctx = this.symbols.get(sym)!;
    this.superCycleSymbol = sym;
    this.superCyclePhase = 'BOOM';
    this.superCycleNextStepDay = day;
    this.superCycleBoomEndDay = day + 16;
    this.superCycleBustEndDay = day + 32;
    this.lastSuperCycleDay = day;
    const headline = `【產業動向】${sym} ${ctx.name} 上游傳減產調節，庫存去化接近尾聲、急單浮現`;
    this.applySuperCycleStep(ctx, 'BOOM', day, headline);
    this.superCycleNextStepDay = day + 4;
    return headline;
  }

  private applySuperCycleStep(
    ctx: SymbolContext,
    phase: 'BOOM' | 'BUST',
    stepDay = this.getGameClock().tradingDay,
    customHeadline?: string
  ): void {
    const isBoom = phase === 'BOOM';
    const isInitialBottom = isBoom && Boolean(customHeadline);
    const isPeakWarning = isBoom && !isInitialBottom && stepDay >= this.superCycleBoomEndDay - 4;
    const isEarlySoftening = !isBoom && stepDay <= this.superCycleBoomEndDay + 2;

    let factor = 1.0;
    let sentimentScore = 0;
    let valuationImpactPct = 0;
    let momentumBias = 0;
    let headline = customHeadline ?? '';

    if (isInitialBottom) {
      const pct = 0.08 + this.rng.next() * 0.04;
      factor = 1 + pct;
      sentimentScore = 0.42;
      valuationImpactPct = 0.04;
      momentumBias = 0.42;
    } else if (isPeakWarning) {
      factor = 1.0;
      sentimentScore = 0.12;
      valuationImpactPct = 0;
      momentumBias = 0.05;
      headline = `【市場焦點】${ctx.symbol} ${ctx.name} 單月接單續創新高，公司啟動新一波擴產計畫`;
    } else if (isBoom) {
      const pct = 0.15 + this.rng.next() * 0.10;
      const ratio = (pct - 0.15) / 0.10;
      factor = 1 + pct;
      sentimentScore = Math.round((0.65 + ratio * 0.23) * 100) / 100;
      valuationImpactPct = Math.round((0.06 + ratio * 0.04) * 1000) / 1000;
      momentumBias = Math.round((0.62 + ratio * 0.23) * 100) / 100;
      const pctLabel = Math.round(pct * 100);
      headline =
        this.rng.next() < 0.5
          ? `【供應鏈快訊】${ctx.symbol} ${ctx.name} 合約報價調漲 +${pctLabel}%！產線滿載追單不斷`
          : `【產業急報】${ctx.symbol} ${ctx.name} 終端缺貨延燒，現貨與合約報價再揚 +${pctLabel}%`;
    } else if (isEarlySoftening) {
      const dropPct = 0.12 + this.rng.next() * 0.04;
      factor = 1 - dropPct;
      sentimentScore = -0.48;
      valuationImpactPct = -0.05;
      momentumBias = -0.45;
      headline = `【產業觀察】${ctx.symbol} ${ctx.name} 現貨報價出現鬆動，部分下游客戶調整拉貨節奏`;
    } else {
      const dropPct = 0.15 + this.rng.next() * 0.08;
      const ratio = (dropPct - 0.15) / 0.08;
      factor = 1 - dropPct;
      sentimentScore = -Math.round((0.68 + ratio * 0.18) * 100) / 100;
      valuationImpactPct = -Math.round((0.07 + ratio * 0.03) * 1000) / 1000;
      momentumBias = -Math.round((0.65 + ratio * 0.18) * 100) / 100;
      headline =
        this.rng.next() < 0.5
          ? `【研究報告】${ctx.symbol} ${ctx.name} 新增產能陸續開出，法人重新下修後續展望`
          : `【產業追蹤】${ctx.symbol} ${ctx.name} 旺季拉貨不如預期，通路庫存水位再度攀升`;
    }

    if (factor !== 1.0) {
      if (ctx.fundamental.model === 'PB') {
        ctx.fundamental.bvps = Math.max(1, Math.round(ctx.fundamental.bvps * factor * 100) / 100);
      } else {
        ctx.fundamental.eps = Math.max(0.1, Math.round(ctx.fundamental.eps * factor * 100) / 100);
      }
      ctx.fundamental.intrinsicValue = this.calcIntrinsicValue(ctx.fundamental);
    }

    this.applyNewsEvent(ctx.symbol, {
      headline,
      sentimentScore,
      valuationImpactPct,
      momentumBias,
      decayPerDay: 0.22,
    });
    ctx.foreignTargetPrice = this.computeForeignTargetPrice(ctx);
    ctx.foreignTargetUpdatedDay = this.getGameClock().tradingDay;
    this.pushNewsFeed('SECTOR', `${ctx.symbol} ${ctx.name}`, headline, sentimentScore, '08:30:00');
  }

  triggerSuperCycle(symbol?: string): string {
    return this.startSuperCycle(this.getGameClock().tradingDay, symbol) ?? '無法啟動超級循環';
  }

  private triggerScheduledDayEvents(newDay: number): string[] {
    const alerts: string[] = [];

    const nationalFundAlert = this.checkNationalFundStabilization(newDay);
    if (nationalFundAlert) alerts.push(nationalFundAlert);

    if (newDay > 1 && newDay % 15 === 0) {
      let beatCount = 0;
      let missCount = 0;
      const highlights: string[] = [];

      const inRecession = newDay <= this.recessionUntilTradingDay;
      for (const [symbol, ctx] of this.symbols.entries()) {
        if (ctx.isFutures || ctx.isEtf) continue;
        const beforeVal = this.getStockValuation(symbol)!;
        const prePremiumPct = beforeVal.premiumPct;

        let surprisePct = (this.rng.next() - 0.42) * 0.25;
        if (inRecession) {
          surprisePct = surprisePct < 0 ? surprisePct * 1.5 : surprisePct * 0.75;
        }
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
        const impactPct = clampVal(effectiveSurprise * 0.85, inRecession ? -0.27 : -0.18, 0.22);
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
      const inRecession = newDay <= this.recessionUntilTradingDay;

      for (const [symbol, ctx] of this.symbols.entries()) {
        if (ctx.isFutures || ctx.isEtf) continue;
        const history = ctx.reportSurprises ?? [];
        const pastAvg = history.length > 0 ? history.reduce((sum, v) => sum + v, 0) / history.length : 0;

        let upProb = clampVal(0.5 + pastAvg * 6, 0.1, 0.9);
        if (inRecession) {
          // 經濟衰退期間，季報開爛機率翻倍（偏空機率乘以 2）
          const missProb = clampVal((1 - upProb) * 2, 0.1, 0.95);
          upProb = 1 - missProb;
        }
        const up = this.rng.next() < upProb;
        const rawMagnitude = 0.05 + 0.15 * Math.pow(this.rng.next(), 3);
        const magnitude = inRecession ? (up ? rawMagnitude * 0.75 : rawMagnitude * 1.5) : rawMagnitude;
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
        const impactPct = clampVal(signedPct * 0.9, inRecession ? -0.35 : -0.25, 0.25);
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

    if (newDay > 1) {
      // 1) 中東戰事突發與停火狀態機（每日 0.7% 發動，100 天冷卻且與升降息循環每 100 天三選一）
      const canTriggerMacroTheme = newDay - this.lastMacroThemeDay >= 100;
      if (this.middleEastWarActive) {
        const warDays = newDay - this.middleEastWarStartDay;
        const endProb = warDays >= 6 ? Math.min(0.12, (warDays - 5) * 0.0028) : 0;
        if (endProb > 0 && this.rng.next() < endProb) {
          alerts.push(this.endMiddleEastWar());
        }
      } else if (
        canTriggerMacroTheme &&
        newDay - this.lastMiddleEastWarDay >= 100 &&
        this.rng.next() < 0.007
      ) {
        alerts.push(this.startMiddleEastWar(newDay));
      }

      // 2) 升息循環 / 降息循環（各 1% 機率啟動，維持 60 天，100 天冷卻且與戰事每 100 天三選一）
      if (this.rateCycleType && newDay > this.rateCycleUntilDay) {
        this.rateCycleType = null;
      }
      if (!this.rateCycleType && newDay - this.lastMacroThemeDay >= 100) {
        const canHike = newDay - this.lastHikeCycleDay >= 100;
        const canCut = newDay - this.lastCutCycleDay >= 100;
        const cycleRoll = this.rng.next();
        if (canHike && cycleRoll < 0.007) {
          alerts.push(this.startRateCycle('HIKE', newDay));
        } else if (canCut && cycleRoll >= 0.007 && cycleRoll < 0.014) {
          alerts.push(this.startRateCycle('CUT', newDay));
        }
      }

      // 3) 戰爭爆發第 3 天若尚未開過戰時會議，加開緊急戰時央行決議（必升息 70/25/5）
      if (
        this.middleEastWarActive &&
        !this.middleEastWarFirstHikeDone &&
        newDay - this.middleEastWarStartDay >= 3 &&
        newDay % 30 !== 0
      ) {
        alerts.push(this.applyMacroRateDecision(newDay, '【緊急戰時央行會議】'));
      }

      // 4) 缺貨漲價超級循環（1010 / 1013 / 1015 / 1018，每日 0.8% 啟動、80 天冷卻；先 16 天連漲再 16 天反轉腰斬）
      if (this.superCycleSymbol && this.superCyclePhase) {
        const scCtx = this.symbols.get(this.superCycleSymbol);
        if (!scCtx || newDay > this.superCycleBustEndDay) {
          this.superCycleSymbol = null;
          this.superCyclePhase = null;
        } else {
          if (this.superCyclePhase === 'BOOM' && newDay >= this.superCycleBoomEndDay) {
            this.superCyclePhase = 'BUST';
            this.superCycleNextStepDay = newDay;
          }
          if (newDay >= this.superCycleNextStepDay) {
            this.applySuperCycleStep(scCtx, this.superCyclePhase, newDay);
            this.superCycleNextStepDay = newDay + 4;
          }
        }
      } else if (newDay - this.lastSuperCycleDay >= 80 && this.rng.next() < 0.008) {
        const scHeadline = this.startSuperCycle(newDay);
        if (scHeadline) alerts.push(scHeadline);
      }

      // 5) 外資券商調升／調降評等（每日 4% 機率：調整 EPS/BVPS 並即時重算外資目標價）
      const spotList: SymbolContext[] = [];
      for (const ctx of this.symbols.values()) {
        if (!ctx.isFutures && !ctx.isEtf) spotList.push(ctx);
      }
      if (spotList.length > 0 && this.rng.next() < 0.04) {
        const target = spotList[Math.floor(this.rng.next() * spotList.length)];
        const isUpgrade = this.rng.next() < 0.55;
        const mag = 0.04 + this.rng.next() * 0.04;
        const factor = isUpgrade ? 1 + mag : 1 - mag;
        if (target.fundamental.model === 'PB') {
          target.fundamental.bvps = Math.max(1, Math.round(target.fundamental.bvps * factor * 100) / 100);
        } else {
          target.fundamental.eps = Math.max(0.1, Math.round(target.fundamental.eps * factor * 100) / 100);
        }
        target.fundamental.intrinsicValue = this.calcIntrinsicValue(target.fundamental);
        const headline = isUpgrade
          ? `【外資調評】美系外資調升 ${target.symbol} ${target.name} 評等至「優於大盤」，同步上調目標價`
          : `【外資調評】歐系外資下修 ${target.symbol} ${target.name} 獲利預估，調降評等與目標價`;
        this.applyNewsEvent(target.symbol, {
          headline,
          sentimentScore: isUpgrade ? 0.55 : -0.55,
          valuationImpactPct: isUpgrade ? 0.05 : -0.05,
          momentumBias: isUpgrade ? 0.55 : -0.55,
          decayPerDay: 0.25,
        });
        target.foreignTargetPrice = this.computeForeignTargetPrice(target);
        target.foreignTargetUpdatedDay = newDay;
        this.pushNewsFeed('FLASH', `${target.symbol} ${target.name}`, headline, isUpgrade ? 0.55 : -0.55, '08:30:00');
      }

      // 6) 庫藏股護盤／現金增資稀釋（每日 3% 機率：低估股易庫藏股、高估股易現增）
      if (spotList.length > 0 && this.rng.next() < 0.03) {
        const undervalued = spotList.filter((c) => {
          const v = this.getStockValuation(c.symbol);
          return v && v.premiumPct < -5;
        });
        const overvalued = spotList.filter((c) => {
          const v = this.getStockValuation(c.symbol);
          return v && v.premiumPct > 10;
        });
        if (undervalued.length > 0 && (overvalued.length === 0 || this.rng.next() < 0.55)) {
          const target = undervalued[Math.floor(this.rng.next() * undervalued.length)];
          const headline = `【庫藏股護盤】${target.symbol} ${target.name} 董事會決議買回庫藏股維護股東權益`;
          this.applyNewsEvent(target.symbol, {
            headline,
            sentimentScore: 0.50,
            valuationImpactPct: 0.04,
            momentumBias: 0.50,
            decayPerDay: 0.25,
          });
          this.pushNewsFeed('FLASH', `${target.symbol} ${target.name}`, headline, 0.50, '08:30:00');
        } else if (overvalued.length > 0) {
          const target = overvalued[Math.floor(this.rng.next() * overvalued.length)];
          const headline = `【現金增資】${target.symbol} ${target.name} 宣布辦理大型現金增資擴充產能，短線股本稀釋承壓`;
          this.applyNewsEvent(target.symbol, {
            headline,
            sentimentScore: -0.40,
            valuationImpactPct: -0.04,
            momentumBias: -0.40,
            decayPerDay: 0.28,
          });
          this.pushNewsFeed('FLASH', `${target.symbol} ${target.name}`, headline, -0.40, '08:30:00');
        }
      }
    }

    if (newDay > 1 && newDay % 30 === 0) {
      alerts.push(this.applyMacroRateDecision(newDay));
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
        this.rng.next() < 0.30 ? 10 + Math.floor(this.rng.next() * 210) : -1;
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
        this.rng.next() < 0.20 ? 15 + Math.floor(this.rng.next() * 200) : -1;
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
    const isBatchAuction =
      (nextSession === 'TRADING' && prevSession === 'PRE_OPEN') ||
      (nextSession === 'CLOSED' && prevSession === 'PRE_CLOSE');

    if (isBatchAuction) {
      this.suppressIndexCandleUpdates = true;
      this.batchAuctionIndexTurnover = 0;
      this.batchAuctionLastTrade = null;
      this.batchAuctionSectorTurnover.clear();
    }

    try {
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
    } finally {
      if (isBatchAuction) {
        this.suppressIndexCandleUpdates = false;
        const { dayIndex, intradayMinute } = this.getCurrentMarketClock();

        if (this.batchAuctionLastTrade) {
          const newIndex = this.calcCurrentIndexPoints();
          this.indexLastPoints = newIndex;
          this.indexAggregator.onTradeWithMarketClock(
            {
              ...this.batchAuctionLastTrade,
              symbol: INDEX_SYMBOL,
              price: newIndex,
              quantity: this.batchAuctionIndexTurnover,
            },
            dayIndex,
            intradayMinute
          );
        }

        for (const [sector, info] of this.batchAuctionSectorTurnover.entries()) {
          const secIdxSym = this.sectorIdToIndexSym.get(sector);
          const secCtx = secIdxSym ? this.sectorIndices.get(secIdxSym) : undefined;
          if (secCtx) {
            const newSecPts = this.calcCurrentSectorPoints(sector);
            secCtx.lastPoints = newSecPts;
            secCtx.aggregator.onTradeWithMarketClock(
              {
                ...info.trade,
                symbol: secCtx.meta.indexSymbol,
                price: newSecPts,
                quantity: info.turnover,
              },
              dayIndex,
              intradayMinute
            );
          }
        }
        this.batchAuctionLastTrade = null;
        this.batchAuctionSectorTurnover.clear();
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

    if (this.recessionUntilTradingDay > 0 && newDay > this.recessionUntilTradingDay) {
      this.recessionValuationScale = 1.0;
    } else if (this.recessionValuationScale < 1 && newDay > this.recessionUntilTradingDay - 10) {
      const gap = 1 - this.recessionValuationScale;
      this.recessionValuationScale = Math.round((1 - gap * 0.6) * 10000) / 10000;
    }

    for (const [symbol, ctx] of this.symbols.entries()) {
      const nextBounds = ctx.engine.startNewTradingDay();
      ctx.aggregator.resetIntraday();
      ctx.dailyPriceVolumes.clear();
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

      if (!ctx.isEtf && newDay - ctx.foreignTargetUpdatedDay >= 5) {
        ctx.foreignTargetPrice = this.computeForeignTargetPrice(ctx);
        ctx.foreignTargetUpdatedDay = newDay;
      }
    }

    for (const bot of this.botProfiles) {
      if (bot.topUpRatio > 0) {
        const target = Math.round(bot.initialCash * (bot.skipPoolScale ? 1 : this.poolScale) * 0.8);
        const minThreshold = Math.round(target * bot.topUpRatio);
        this.accountManager.topUpAccountIfBelow(bot.id, minThreshold, target);
      }
      const accState = this.accountManager.getAccountState(bot.id);
      const baseEquity =
        accState.initialEquity && accState.initialEquity > 0
          ? accState.initialEquity
          : bot.initialCash * (bot.skipPoolScale ? 1 : this.poolScale);
      this.accountManager.emergencyTopUpByEquity(
        bot.id,
        Math.round(baseEquity * 0.25),
        Math.round(baseEquity * 0.60)
      );
    }

    // 自營商 ETF 買賣超傳導：市場買超 ETF（自營商賣超）→ 主動型 ETF 獲得申購現金；反之贖回扣款
    let dealerEtfNetAmount = 0;
    for (const [sym, ctx] of this.symbols.entries()) {
      if (!ctx.isEtf) continue;
      const bucket = this.dailyFlows.get(sym);
      if (bucket?.DEALER) {
        dealerEtfNetAmount += bucket.DEALER.buyAmount - bucket.DEALER.sellAmount;
      }
    }
    if (dealerEtfNetAmount !== 0) {
      const perFundFlow = Math.round(-dealerEtfNetAmount * 0.40);
      for (const etfBotId of ['active_etf_tech', 'active_etf_alpha']) {
        const st = this.accountManager.getAccountState(etfBotId);
        if (st.equity <= 0) continue;
        const maxSwing = Math.round(st.equity * 0.15);
        const clampedFlow = Math.max(-maxSwing, Math.min(maxSwing, perFundFlow));
        this.accountManager.adjustCashFlow(etfBotId, clampedFlow, -Math.round(st.equity * 0.05));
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

    const initNews = news ?? this.createDefaultNewsState(symbol, 1);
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
      news: initNews,
      foreignTargetPrice: 0,
      foreignTargetUpdatedDay: 1,
      dailyPriceVolumes: new Map(),
      isEtf: isEtf || resolvedFund.isEtf === true,
      etfLeverage: etfLeverage,
      etfBenchmarkSymbol,
    };
    if (!symCtx.isEtf) {
      symCtx.foreignTargetPrice = this.computeForeignTargetPrice(symCtx);
    }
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

  forEachRestingBookOrder(symbol: string, cb: (order: Order) => void): void {
    if (this.isIndexSymbol(symbol)) return;
    this.requireSymbol(symbol).engine.forEachBookOrder(cb);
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

    const availableBorrow = this.getStockBorrowStatus(symbol).availableBorrowLots;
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

    if ((clock.session === 'PRE_OPEN' || clock.session === 'PRE_CLOSE') && (type === 'STOP' || type === 'MARKET')) {
      throw new OrderRejectError(
        'OTHER',
        type === 'MARKET'
          ? '集合競價試撮期間不支援市價單（MARKET），請改用限價單參與試撮'
          : '集合競價試撮期間不支援觸價單（STOP），請於 09:00 盤中連續競價後下單'
      );
    }

    const ctx = this.requireSymbol(orderInput.symbol);
    const unitName = ctx.isFutures ? '口數' : '張數';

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
      const avail = this.getStockBorrowStatus(orderInput.symbol).availableBorrowLots;
      throw new OrderRejectError(
        'MARGIN',
        `市場券源上限不足（剩餘可用借券 ${avail.toLocaleString()} 張），無法新增現貨放空`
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
      const avail = this.getStockBorrowStatus(symbol).availableBorrowLots;
      throw new Error(`市場券源不足（剩餘 ${avail.toLocaleString()} 張），無法反手放空`);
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

  cancelOrderBySymbol(symbol: string, orderId: string, accountId?: string): boolean {
    if (this.getGameClock().session === 'CLOSED' || this.isIndexSymbol(symbol)) {
      return false;
    }
    const ctx = this.symbols.get(symbol);
    if (!ctx || !ctx.engine.cancelOrder(orderId)) return false;
    if (accountId) {
      this.openOrdersByAccount.get(accountId)?.delete(orderId);
    } else {
      for (const map of this.openOrdersByAccount.values()) {
        if (map.delete(orderId)) break;
      }
    }
    return true;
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
    recessionUntilTradingDay?: number;
    recessionValuationScale?: number;
    macroCycleState?: {
      middleEastWarActive: boolean;
      middleEastWarStartDay: number;
      middleEastWarFirstHikeDone: boolean;
      rateCycleType: 'HIKE' | 'CUT' | null;
      rateCycleUntilDay: number;
      lastMiddleEastWarDay?: number;
      lastHikeCycleDay?: number;
      lastCutCycleDay?: number;
      lastMacroThemeDay?: number;
      superCycleSymbol?: string | null;
      superCyclePhase?: 'BOOM' | 'BUST' | null;
      superCycleNextStepDay?: number;
      superCycleBoomEndDay?: number;
      superCycleBustEndDay?: number;
      lastSuperCycleDay?: number;
    };
    rngState?: number;
    playerRaw: ReturnType<AccountManager['exportRawAccount']>;
    mmRaw: ReturnType<AccountManager['exportRawAccount']>;
    ecoRaw: Record<string, ReturnType<AccountManager['exportRawAccount']>>;
    ecoState?: EcosystemSnapshotState;
    dailyFlows: Record<string, Record<ParticipantGroup, DailyFlowStat>>;
    dailyAccountFlows?: Record<string, Record<string, DailyBrokerBucket>>;
    flowHistoryByDay?: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>;
    botBrokers?: Record<string, string>;
    brokerFlowHistoryByDay?: Record<number, Record<string, Record<string, DailyBrokerBucket>>>;
    playerTradeMarks?: Record<string, Record<number, 'B' | 'S' | 'T'>>;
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
      lastDay?: number;
      history?: Array<{ day: number; points: number }>;
    };
    indexData: {
      refPoints: number;
      lastPoints: number;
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
        foreignTargetPrice?: number;
        foreignTargetUpdatedDay?: number;
        dailyPriceVolumes?: PriceVolumeLevel[];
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
        foreignTargetPrice?: number;
        foreignTargetUpdatedDay?: number;
        dailyPriceVolumes?: PriceVolumeLevel[];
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
        foreignTargetPrice: ctx.foreignTargetPrice,
        foreignTargetUpdatedDay: ctx.foreignTargetUpdatedDay,
        dailyPriceVolumes: Array.from(ctx.dailyPriceVolumes.values()).map((r) => ({ ...r })),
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

    const dailyAccountFlowsObj: Record<string, Record<string, DailyBrokerBucket>> = {};
    for (const [sym, accMap] of this.dailyAccountFlows.entries()) {
      const rec: Record<string, DailyBrokerBucket> = {};
      for (const [accId, stat] of accMap.entries()) {
        rec[accId] = { ...stat };
      }
      dailyAccountFlowsObj[sym] = rec;
    }

    const historyObj: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>> = {};
    for (const [dayNum, dayMap] of this.flowHistoryByDay.entries()) {
      historyObj[dayNum] = structuredClone(dayMap);
    }

    const brokerHistoryObj: Record<number, Record<string, Record<string, DailyBrokerBucket>>> = {};
    for (const [dayNum, dayMap] of this.brokerFlowHistoryByDay.entries()) {
      brokerHistoryObj[dayNum] = structuredClone(dayMap);
    }

    const botBrokersObj: Record<string, string> = {};
    for (const [botId, brokerId] of this.botBrokerMap.entries()) {
      botBrokersObj[botId] = brokerId;
    }

    const playerTradeMarksObj: Record<string, Record<number, 'B' | 'S' | 'T'>> = {};
    for (const [sym, rec] of this.playerTradeMarks.entries()) {
      playerTradeMarksObj[sym] = { ...rec };
    }

    return {
      totalRealSec: this.totalRealSec,
      fearIndex: this.fearIndex,
      sentimentPhase: this.sentimentPhase,
      sentimentAcc: this.sentimentAcc,
      marketRegime: this.marketRegime,
      fearBaseline: this.fearBaseline,
      ambientFearOffset: this.ambientFearOffset,
      recessionUntilTradingDay: this.recessionUntilTradingDay,
      recessionValuationScale: this.recessionValuationScale,
      macroCycleState: {
        middleEastWarActive: this.middleEastWarActive,
        middleEastWarStartDay: this.middleEastWarStartDay,
        middleEastWarFirstHikeDone: this.middleEastWarFirstHikeDone,
        rateCycleType: this.rateCycleType,
        rateCycleUntilDay: this.rateCycleUntilDay,
        lastMiddleEastWarDay: this.lastMiddleEastWarDay,
        lastHikeCycleDay: this.lastHikeCycleDay,
        lastCutCycleDay: this.lastCutCycleDay,
        lastMacroThemeDay: this.lastMacroThemeDay,
        superCycleSymbol: this.superCycleSymbol,
        superCyclePhase: this.superCyclePhase,
        superCycleNextStepDay: this.superCycleNextStepDay,
        superCycleBoomEndDay: this.superCycleBoomEndDay,
        superCycleBustEndDay: this.superCycleBustEndDay,
        lastSuperCycleDay: this.lastSuperCycleDay,
      },
      rngState: this.rng.getState(),
      playerRaw: this.accountManager.exportRawAccount(this.defaultPlayerId),
      mmRaw: this.accountManager.exportRawAccount(this.marketMakerId),
      ecoRaw,
      ecoState: ecoState ? structuredClone(ecoState) : undefined,
      dailyFlows: flowsObj,
      dailyAccountFlows: dailyAccountFlowsObj,
      flowHistoryByDay: historyObj,
      botBrokers: botBrokersObj,
      brokerFlowHistoryByDay: brokerHistoryObj,
      playerTradeMarks: playerTradeMarksObj,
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
        lastDay: this.lastNationalFundDay,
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
    recessionUntilTradingDay?: number;
    recessionValuationScale?: number;
    macroCycleState?: {
      middleEastWarActive: boolean;
      middleEastWarStartDay: number;
      middleEastWarFirstHikeDone: boolean;
      rateCycleType: 'HIKE' | 'CUT' | null;
      rateCycleUntilDay: number;
      lastMiddleEastWarDay?: number;
      lastHikeCycleDay?: number;
      lastCutCycleDay?: number;
      lastMacroThemeDay?: number;
      superCycleSymbol?: string | null;
      superCyclePhase?: 'BOOM' | 'BUST' | null;
      superCycleNextStepDay?: number;
      superCycleBoomEndDay?: number;
      superCycleBustEndDay?: number;
      lastSuperCycleDay?: number;
    };
    rngState?: number;
    playerRaw: ReturnType<AccountManager['exportRawAccount']>;
    mmRaw?: ReturnType<AccountManager['exportRawAccount']>;
    ecoRaw?: Record<string, ReturnType<AccountManager['exportRawAccount']>>;
    ecoState?: EcosystemSnapshotState;
    dailyFlows?: Record<string, Record<ParticipantGroup, DailyFlowStat>>;
    dailyAccountFlows?: Record<string, Record<string, DailyBrokerBucket>>;
    flowHistoryByDay?: Record<number, Record<string, Record<ParticipantGroup, DailyFlowStat>>>;
    botBrokers?: Record<string, string>;
    brokerFlowHistoryByDay?: Record<number, Record<string, Record<string, DailyBrokerBucket>>>;
    playerTradeMarks?: Record<string, Record<number, 'B' | 'S' | 'T'>>;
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
      lastDay?: number;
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
        foreignTargetPrice?: number;
        foreignTargetUpdatedDay?: number;
        dailyPriceVolumes?: PriceVolumeLevel[];
      }
    >;
  }): void {
    this.openOrdersByAccount.clear();
    this.totalRealSec = Number.isFinite(data.totalRealSec) ? data.totalRealSec! : 0;
    this.fearIndex = Number.isFinite(data.fearIndex) ? data.fearIndex! : 40.0;
    this.sentimentPhase = Number.isFinite(data.sentimentPhase) ? data.sentimentPhase! : 0.0;
    this.sentimentAcc = Number.isFinite(data.sentimentAcc) ? data.sentimentAcc! : 0.0;
    this.recessionUntilTradingDay = Number.isFinite(data.recessionUntilTradingDay)
      ? data.recessionUntilTradingDay!
      : 0;
    this.recessionValuationScale = Number.isFinite(data.recessionValuationScale)
      ? clampVal(data.recessionValuationScale!, 0.4, 1.0)
      : 1.0;
    if (data.macroCycleState) {
      this.middleEastWarActive = Boolean(data.macroCycleState.middleEastWarActive);
      this.middleEastWarStartDay = Number.isFinite(data.macroCycleState.middleEastWarStartDay)
        ? data.macroCycleState.middleEastWarStartDay
        : 0;
      this.middleEastWarFirstHikeDone = Boolean(data.macroCycleState.middleEastWarFirstHikeDone);
      this.rateCycleType =
        data.macroCycleState.rateCycleType === 'HIKE' || data.macroCycleState.rateCycleType === 'CUT'
          ? data.macroCycleState.rateCycleType
          : null;
      this.rateCycleUntilDay = Number.isFinite(data.macroCycleState.rateCycleUntilDay)
        ? data.macroCycleState.rateCycleUntilDay
        : 0;
      this.lastMiddleEastWarDay = Number.isFinite(data.macroCycleState.lastMiddleEastWarDay)
        ? data.macroCycleState.lastMiddleEastWarDay!
        : -999;
      this.lastHikeCycleDay = Number.isFinite(data.macroCycleState.lastHikeCycleDay)
        ? data.macroCycleState.lastHikeCycleDay!
        : -999;
      this.lastCutCycleDay = Number.isFinite(data.macroCycleState.lastCutCycleDay)
        ? data.macroCycleState.lastCutCycleDay!
        : -999;
      this.lastMacroThemeDay = Number.isFinite(data.macroCycleState.lastMacroThemeDay)
        ? data.macroCycleState.lastMacroThemeDay!
        : -999;
      this.superCycleSymbol = data.macroCycleState.superCycleSymbol ?? null;
      this.superCyclePhase =
        data.macroCycleState.superCyclePhase === 'BOOM' || data.macroCycleState.superCyclePhase === 'BUST'
          ? data.macroCycleState.superCyclePhase
          : null;
      this.superCycleNextStepDay = Number.isFinite(data.macroCycleState.superCycleNextStepDay)
        ? data.macroCycleState.superCycleNextStepDay!
        : 0;
      this.superCycleBoomEndDay = Number.isFinite(data.macroCycleState.superCycleBoomEndDay)
        ? data.macroCycleState.superCycleBoomEndDay!
        : 0;
      this.superCycleBustEndDay = Number.isFinite(data.macroCycleState.superCycleBustEndDay)
        ? data.macroCycleState.superCycleBustEndDay!
        : 0;
      this.lastSuperCycleDay = Number.isFinite(data.macroCycleState.lastSuperCycleDay)
        ? data.macroCycleState.lastSuperCycleDay!
        : -999;
    } else {
      this.middleEastWarActive = false;
      this.middleEastWarStartDay = 0;
      this.middleEastWarFirstHikeDone = false;
      this.rateCycleType = null;
      this.rateCycleUntilDay = 0;
      this.lastMiddleEastWarDay = -999;
      this.lastHikeCycleDay = -999;
      this.lastCutCycleDay = -999;
      this.lastMacroThemeDay = -999;
      this.superCycleSymbol = null;
      this.superCyclePhase = null;
      this.superCycleNextStepDay = 0;
      this.superCycleBoomEndDay = 0;
      this.superCycleBustEndDay = 0;
      this.lastSuperCycleDay = -999;
    }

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

    if (data.dailyAccountFlows) {
      for (const [sym, accRec] of Object.entries(data.dailyAccountFlows)) {
        if (!accRec || typeof accRec !== 'object') continue;
        const accMap = new Map<string, DailyBrokerBucket>();
        for (const [accId, stat] of Object.entries(accRec)) {
          if (stat) accMap.set(accId, { ...stat });
        }
        this.dailyAccountFlows.set(sym, accMap);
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

    this.brokerFlowHistoryByDay.clear();
    if (data.brokerFlowHistoryByDay) {
      const sortedDays = Object.keys(data.brokerFlowHistoryByDay)
        .map((k) => Number(k))
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b);
      for (const d of sortedDays) {
        const dayMap = data.brokerFlowHistoryByDay[d];
        if (dayMap && typeof dayMap === 'object') {
          this.brokerFlowHistoryByDay.set(d, structuredClone(dayMap));
        }
      }
    }

    if (data.botBrokers) {
      for (const [botId, brokerId] of Object.entries(data.botBrokers)) {
        if (typeof brokerId === 'string' && BROKER_BRANCHES.some((b) => b.id === brokerId)) {
          this.botBrokerMap.set(botId, brokerId);
        }
      }
    }

    this.playerTradeMarks.clear();
    if (data.playerTradeMarks) {
      for (const [sym, rec] of Object.entries(data.playerTradeMarks)) {
        if (rec && typeof rec === 'object') {
          this.playerTradeMarks.set(sym, { ...rec });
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
      if (!ctx.isFutures && !ctx.isEtf) {
        ctx.foreignTargetPrice =
          typeof savedSym.foreignTargetPrice === 'number' && savedSym.foreignTargetPrice > 0
            ? savedSym.foreignTargetPrice
            : this.computeForeignTargetPrice(ctx);
        ctx.foreignTargetUpdatedDay =
          typeof savedSym.foreignTargetUpdatedDay === 'number' && savedSym.foreignTargetUpdatedDay >= 1
            ? savedSym.foreignTargetUpdatedDay
            : this.getGameClock().tradingDay;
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
      ctx.dailyPriceVolumes.clear();
      if (Array.isArray(savedSym.dailyPriceVolumes)) {
        for (const r of savedSym.dailyPriceVolumes) {
          ctx.dailyPriceVolumes.set(r.price, { ...r });
        }
      }
    }

    if (data.indexData) {
      this.indexRefPoints = data.indexData.refPoints;
      this.indexLastPoints = data.indexData.lastPoints;
      const savedBaseCap = data.indexData.baseCap;
      if (typeof savedBaseCap === 'number' && Number.isFinite(savedBaseCap) && savedBaseCap > 0) {
        this.indexBaseCap = savedBaseCap;
      } else if (data.indexData.lastPoints > 0) {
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
      this.lastNationalFundDay = Number.isFinite(data.nationalFundState.lastDay)
        ? data.nationalFundState.lastDay!
        : -999;
    } else {
      const currentPoints = this.calcCurrentIndexPoints();
      this.indexCloseHistory = [{ day: this.getGameClock().tradingDay, points: currentPoints }];
      this.indexPeakPoints = Math.max(this.indexPeakPoints, currentPoints);
      this.indexDeepDrawdownDays = 0;
      this.nationalFundArmed = true;
      this.lastNationalFundDay = -999;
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
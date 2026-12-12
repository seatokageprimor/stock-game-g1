import { FUTURES_MULTIPLIER, INDEX_SYMBOL } from '../config/stocks';
import type { LocalMarketAdapter } from '../core/LocalMarketAdapter';
import type { Rng } from '../core/Rng';
import { TickSystem } from '../core/TickSystem';
import type { CapTier, OrderSide, TraderTier } from '../types/market';
import type { BotProfile } from './bots.config';

export type WhalePhase = 'ACCUMULATE' | 'PUMP' | 'DUMP' | 'COVER' | 'COOLDOWN';

export type DiagReason =
  | 'REJECT_MARGIN'
  | 'REJECT_PRICE'
  | 'REJECT_OTHER'
  | 'SKIP_NO_BUYING_POWER'
  | 'SKIP_POSITION_CAP'
  | 'SKIP_COOLDOWN'
  | 'SKIP_CAP_TIER'
  | 'SKIP_LEVEL_GATE'
  | 'PLACED_PASSIVE'
  | 'PLACED_TAKE'
  | 'SKIP_SYMBOL_COOLDOWN'
  | 'NEWS_DAY_SWEEP'
  | 'SKIP_HEDGE_ONLY'
  | 'SKIP_OPENING_BLACKOUT';

export interface WhaleState {
  accountId: string;
  phase: WhalePhase;
  ticksLeft: number;
  targetQty: number;
  bias: number;
  trackedDay?: number;
  standDownToday?: boolean;
  standDownPrice?: number;
  overnightDumpTarget?: number;
  overnightInitialQty?: number;
  hardStopHalfQty?: number;
  cooldownUntilDay?: number;
  lastQty?: number;
  panicTicks?: number;
  /** 本波段目標張數（正數＝作多目標，負數＝放空目標，0＝清倉/回補歸零） */
  targetLots?: number;
  /** 進入 DUMP 時的初始張數，用來計算前後期出貨／建空進度 */
  dumpStartQty?: number;
  /** 派發／放空階段：EARLY = 前期 TWAP 慢出慢空，LATE = 後期倒垃圾貫殺（不可逆） */
  dumpStage?: 'EARLY' | 'LATE';
  /** 吸籌主動小碎單冷卻 tick 數 */
  accCooldownTicks?: number;
  /** 出貨前期主動小碎單冷卻 tick 數 */
  dumpCooldownTicks?: number;
  /** 上次定期檢查波段方向的交易日 */
  phaseCheckDay?: number;
  /** 護盤價位檔位（'3' | '7' | '10' | '13'）上次觸發交易日，每檔冷卻 3 天 */
  defenseTierDays?: Record<string, number>;
}

export interface DipBuyState {
  day: number;
  attempts: number;
  cooldown: number;
}

export interface StrategyContext {
  market: LocalMarketAdapter;
  rng: Rng;
  trackPassive: (symbol: string, orderId: string, side?: OrderSide, price?: number) => void;
  placeSplitBookOrders: (
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number,
    totalQty: number,
    isDeep: boolean,
    icebergSliceBase: number,
    traderTier: TraderTier,
    isPostOnly?: boolean,
    bypassLevelGate?: boolean
  ) => Promise<void>;
  safeTakeOrder: (
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number,
    quantity: number,
    traderTier: TraderTier
  ) => Promise<void>;
  getWhaleState: (symbol: string, bot: BotProfile) => WhaleState;
  getDrawdownFromHigh: (symbol: string, currentPrice: number) => number;
  getSupportResistanceLevels: (symbol: string) => SupportResistanceLevels;
  getDipBuyState: (accountId: string, symbol: string, day: number) => DipBuyState;
  canOpenWhaleSymbol: (botId: string, symbol: string, newsBias: number) => boolean;
  recordDiag: (symbol: string, botId: string, reason: DiagReason) => void;
}

/**
 * 單一帳戶對單一股票的絕對持股硬上限：最多只能買到該股流通張數的 15%
 */
export const MAX_SINGLE_ACCOUNT_FLOAT_RATIO = 0.15;

export function getAbsoluteFloatCap(floatLots: number): number {
  return Math.max(1, Math.floor(floatLots * MAX_SINGLE_ACCOUNT_FLOAT_RATIO));
}

export interface SupportResistanceLevels {
  ma5: number | null;
  ma20: number | null;
  ma60: number | null;
}

export function computeSupportResistanceLevels(market: LocalMarketAdapter, symbol: string): SupportResistanceLevels {
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) {
    return { ma5: null, ma20: null, ma60: null };
  }
  const candles = market.getCandles(symbol, 60, '1D');
  const calcMa = (period: number): number | null => {
    if (candles.length < period) return null;
    let sum = 0;
    const start = candles.length - period;
    for (let i = start; i < candles.length; i++) {
      sum += candles[i].close;
    }
    return TickSystem.snapPrice(sum / period, false);
  };
  return {
    ma5: calcMa(5),
    ma20: calcMa(20),
    ma60: calcMa(60),
  };
}

function getRoundNumberWallMult(price: number): number {
  if (price <= 0) return 1;
  const rounded = Math.round(price);
  if (Math.abs(price - rounded) > 1e-6) return 1;

  if (rounded >= 1000) {
    if (rounded % 500 === 0) return 3.0;
    if (rounded % 100 === 0) return 2.0;
    return 1;
  }
  if (rounded >= 500) {
    if (rounded % 500 === 0) return 3.0;
    if (rounded % 100 === 0) return 2.5;
    if (rounded % 50 === 0) return 2.0;
    return 1;
  }
  if (rounded >= 100) {
    if (rounded % 100 === 0) return 2.5;
    if (rounded % 50 === 0) return 2.25;
    if (rounded % 10 === 0) return 2.0;
    return 1;
  }
  if (rounded >= 20) {
    if (rounded % 50 === 0) return 2.5;
    if (rounded % 10 === 0) return 2.0;
    return 1;
  }
  if (rounded % 10 === 0) return 2.5;
  if (rounded % 5 === 0) return 2.0;
  return 1;
}

function getSupportResistanceWallMult(price: number, sr: SupportResistanceLevels): number {
  let mult = getRoundNumberWallMult(price);
  if (sr.ma60 !== null && Math.abs(price - sr.ma60) < 1e-6) mult = Math.max(mult, 3.0);
  if (sr.ma20 !== null && Math.abs(price - sr.ma20) < 1e-6) mult = Math.max(mult, 2.5);
  if (sr.ma5 !== null && Math.abs(price - sr.ma5) < 1e-6) mult = Math.max(mult, 2.0);
  return mult;
}

/**
 * 依本益比（PE）或股價淨值比（PB）在歷史區間中的相對高度，計算買進機率乘數：
 * - 倍數越低（貼近 minMultiple）-> 買進機率越高（最高 1.6x）
 * - 倍數適中（貼近 fairMultiple）-> 基準 1.0x
 * - 倍數越高（貼近或超過 maxMultiple）-> 買進機率越低（最低 0.15x）
 */
export function calcValuationBuyProbFactor(market: LocalMarketAdapter, symbol: string): number {
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return 1.0;
  const val = market.getStockValuation(symbol);
  if (!val) return 1.0;

  const { minMultiple, fairMultiple, maxMultiple } = val.fundamental;
  const currMult = val.currentMultiple;
  if (!(maxMultiple > minMultiple) || !(currMult > 0)) return 1.0;

  let rel = 0.5;
  if (currMult <= fairMultiple) {
    const lowSpan = Math.max(0.01, fairMultiple - minMultiple);
    rel = 0.5 * Math.max(0, (currMult - minMultiple) / lowSpan);
  } else {
    const highSpan = Math.max(0.01, maxMultiple - fairMultiple);
    rel = 0.5 + 0.5 * ((currMult - fairMultiple) / highSpan);
  }

  if (rel <= 0.5) {
    return 1.35 - (rel / 0.5) * 0.35;
  }
  const excess = Math.min(1.5, (rel - 0.5) / 0.5);
  return Math.max(0.55, 1.0 - excess * 0.30);
}

const TARGET_DAILY_TURNOVER_5X: Record<string, number> = {
  '1001': 0.0125,
  '1002': 0.0100,
  '1003': 0.0400,
  '1004': 0.0750,
  '1005': 0.0600,
  '1006': 0.0225,
  '1007': 0.0250,
  '1008': 0.0120,
  '1009': 0.0300,
  '1010': 0.0500,
  '1011': 0.0600,
  '1012': 0.0350,
  '1013': 0.0200,
  '1014': 0.0060,
  '1015': 0.0350,
  '1016': 0.0450,
  '1017': 0.0500,
  '1018': 0.0350,
  'MK01': 0.1400,
  'MK03': 0.2000,
};

export function calcTickVolumeBudget(
  symbol: string,
  floatLots: number,
  isFutures: boolean,
  newsBias: number,
  changePct: number,
  fearIndex = 40
): number {
  const fearBoost = fearIndex > 65 ? 1 + (fearIndex - 65) * 0.02 : 1.0;

  if (isFutures) {
    const volBoost = 1 + Math.abs(changePct) * 16;
    return Math.max(10, Math.round(18 * volBoost * fearBoost * 0.85));
  }

  const turnoverRate = TARGET_DAILY_TURNOVER_5X[symbol] ?? 0.03;
  const targetDailyLots = floatLots * turnoverRate;
  const basePerTick = targetDailyLots / 1200;

  const eventBoost = 1 + Math.abs(newsBias) * 0.9 + Math.min(0.8, Math.abs(changePct) * 10);
  return Math.max(1, basePerTick * eventBoost * fearBoost * 0.85);
}

export function getSectorMultiplier(market: LocalMarketAdapter, symbol: string, bot: BotProfile): number {
  if (!bot.sectorBias || market.isFuturesSymbol(symbol)) return 1.0;
  const val = market.getStockValuation(symbol);
  if (!val) return 1.0;
  return bot.sectorBias[val.fundamental.sector] ?? 1.0;
}

function getCapTierParticipation(
  capTier: CapTier,
  group: BotProfile['group'],
  botId: string,
  isFutures: boolean
): number {
  if (isFutures) return 1.0;

  if (group === 'FOREIGN') {
    if (botId === 'life_insurer_fund') {
      return capTier === 'LARGE' ? 1.5 : capTier === 'MID' ? 1.15 : 0.65;
    }
    if (botId === 'cta_trend_macro' || botId === 'cta_trend_fast') {
      return capTier === 'LARGE' ? 1.3 : capTier === 'MID' ? 0.65 : 0;
    }
    if (botId === 'foreign_tech_fear_1') {
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 1.0 : 0.35;
    }
    if (botId === 'macro_hedge_fund') {
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 0.85 : 0.1;
    }
    if (botId === 'tech_momentum_hf') {
      return capTier === 'LARGE' ? 1.25 : capTier === 'MID' ? 1.15 : 0.15;
    }
    if (botId === 'event_arb_hf') {
      return capTier === 'LARGE' ? 1.15 : capTier === 'MID' ? 1.1 : 0.25;
    }
    if (botId === 'foreign_sovereign_1') {
      return capTier === 'LARGE' ? 1.08 : capTier === 'MID' ? 0.65 : 0.04;
    }
    if (botId === 'foreign_value_1') {
      return capTier === 'LARGE' ? 1.16 : capTier === 'MID' ? 0.45 : 0.04;
    }
    return capTier === 'LARGE' ? 1.45 : capTier === 'MID' ? 0.45 : 0.04;
  }

  if (group === 'TRUST') {
    if (botId === 'active_etf_tech' || botId === 'active_etf_alpha') {
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 1.45 : 0.55;
    }
    return capTier === 'LARGE' ? 0.4 : capTier === 'MID' ? 1.45 : 0.22;
  }

  if (group === 'WHALE') {
    if (botId === 'overnight_whale_1') {
      return capTier === 'SMALL' ? 1.75 : capTier === 'MID' ? 1.15 : 0;
    }
    return capTier === 'LARGE' ? 0.35 : capTier === 'MID' ? 0.9 : 0.9;
  }

  if (group === 'RETAIL') {
    if (botId === 'retail_dip_1' || botId === 'retail_momentum_1') {
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 0.7 : 0.65;
    }
    return capTier === 'LARGE' ? 1.15 : capTier === 'MID' ? 0.7 : 0.75;
  }

  return 1.0;
}

/** 依市值與當日漲跌幅分三檔調整主動散戶（RETAIL_SWARM）量能：中間檔次 1.0x 最大，第三檔 0.7x 次之，第一檔 0.45x 最小（平盤低於第一檔為 0.25x）。 */
function getRetailChangeTierMult(capTier: CapTier, changePct: number): number {
  const absChg = Math.abs(changePct);
  const [t1, t2, t3] =
    capTier === 'LARGE'
      ? [0.005, 0.02, 0.05]
      : capTier === 'MID'
        ? [0.01, 0.03, 0.06]
        : [0.015, 0.04, 0.07];
  if (absChg < t1) return 0.25;
  if (absChg < t2) return 0.45;
  if (absChg < t3) return 1.0;
  return 0.7;
}

async function sendRetailFragments(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  side: OrderSide,
  price: number,
  totalQty: number
): Promise<void> {
  let left = Math.max(0, Math.round(totalQty));
  if (left <= 0) return;
  const minChunk = left > 12 ? Math.ceil(left / 6) : 1;
  let guard = 0;
  while (left > 0 && guard++ < 6) {
    const chunk = guard === 6 ? left : Math.min(left, Math.max(minChunk, ctx.rng.next() < 0.65 ? 1 : 2));
    await ctx.safeTakeOrder(bot.id, symbol, side, price, chunk, bot.traderTier);
    left -= chunk;
  }
}

/** 散戶單股上限（張）：小型 4.5%／中型 3%／大型 2% 流通張數，且不超過絕對硬上限 15%。 */
export function getRetailMaxLots(capTier: CapTier, floatLots: number, isFutures = false): number {
  if (isFutures) return 250;
  const ratio = capTier === 'SMALL' ? 0.045 : capTier === 'MID' ? 0.03 : 0.02;
  const raw = Math.max(50, Math.min(8_000, Math.round(floatLots * ratio)));
  return Math.min(getAbsoluteFloatCap(floatLots), raw);
}

async function protectFuturesMargin(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string
): Promise<boolean> {
  const { market } = ctx;
  if (!market.isFuturesSymbol(symbol)) return false;

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  if (!pos || pos.quantity === 0 || pos.initialMargin === undefined) return false;

  const remainingMargin = pos.initialMargin + pos.unrealizedPnl;
  if (remainingMargin >= pos.initialMargin * 0.55) return false;

  const ob = market.getOrderBook(symbol);
  const closeSide = pos.quantity > 0 ? 'SELL' : 'BUY';
  const bestOpp = closeSide === 'BUY' ? ob.asks[0] : ob.bids[0];
  if (!bestOpp) return true;

  const cutLots = Math.min(
    499,
    Math.abs(pos.quantity),
    bestOpp.visibleQuantity,
    Math.max(15, Math.ceil(Math.abs(pos.quantity) * 0.35))
  );
  await ctx.safeTakeOrder(bot.id, symbol, closeSide, bestOpp.price, cutLots, bot.traderTier);
  return true;
}

export async function executeActiveEtfFundStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  newsBias: number,
  liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const weightScale = Math.max(0.25, bot.aggression * sectorMult * capWeight);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const acc = market.getAccountState(bot.id);
  const equity = Math.max(1, acc.equity);
  const cashRatio = acc.freeCash / equity;

  const clock = market.getGameClock();
  const tradingDay = clock.tradingDay;
  const dayProgress = Math.max(0, Math.min(1, clock.dayElapsedRealSec / 780));

  let targetMaxCashRatio = 0.10;
  if (tradingDay <= 5) {
    const buildProgress = Math.min(1, ((tradingDay - 1) + dayProgress) / 5);
    targetMaxCashRatio = 0.50 - (0.50 - 0.10) * buildProgress;
  }
  const canBuyMore = cashRatio > targetMaxCashRatio;

  const pos = acc.positions[symbol];
  const inv = pos?.quantity ?? 0;
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLongLots = Math.min(
    absFloatCap,
    Math.max(300, Math.round(market.getInstMaxLots(symbol) * weightScale * 1.65))
  );
  const buyRoom = Math.max(0, maxLongLots - inv);

  const val = market.getStockValuation(symbol);
  const bandHigh = val?.fairValueHigh ?? refPrice * 1.25;
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;

  const sentiment = market.getMarketSentiment();
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);
  const sliceQty = Math.max(12, Math.round(28 * Math.max(0.5, liqScale) * capWeight));

  const needDeployCash = canBuyMore;
  if (needDeployCash && buyRoom > 0 && ob.lastPrice < ob.limitUp * 0.992) {
    const cashExcessRatio = Math.max(0.01, cashRatio - targetMaxCashRatio);
    const urgency = Math.min(2.2, 1 + cashExcessRatio * 4.5);
    const deployQty = Math.min(
      499,
      buyRoom,
      Math.max(3, Math.round(tickBudget * (1.2 + rng.next() * 1.0) * weightScale * urgency))
    );

    if (changePct < 0.075 && ob.lastPrice <= bandHigh * 1.06) {
      const baseTakeProb = tradingDay <= 5 ? 0.24 : 0.20;
      const takeProb = Math.min(0.85, baseTakeProb * valBuyFactor);
      if (rng.next() < takeProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        const takeQty = Math.min(ob.asks[0].visibleQuantity, deployQty, buyRoom);
        if (takeQty > 0) {
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, takeQty, bot.traderTier);
        }
      }

      if (rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
        let bidP = TickSystem.stepDown(ob.lastPrice, false);
        for (let lvl = 1; lvl <= 4; lvl++) {
          if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
            const wallQ = Math.min(buyRoom, Math.max(2, Math.round(deployQty * (1.25 - lvl * 0.15) * 0.3)));
            if (wallQ > 0) {
              await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, wallQ, true, sliceQty, bot.traderTier);
            }
          }
          bidP = TickSystem.stepDown(bidP, false);
        }
      }
    }
    return;
  }

  const isOvervalued = ob.lastPrice > bandHigh * 1.03 || changePct > 0.068 || newsBias < -0.25;
  const isAttractive = (newsBias > 0.15 || (val && ob.lastPrice < val.effectiveFairValue * 0.98)) && changePct < 0.06;

  const needRaiseCash = tradingDay > 5 && cashRatio < 0.04;
  if ((isOvervalued || needRaiseCash) && inv > 0) {
    const trimQty = Math.min(499, inv, Math.max(3, Math.round(tickBudget * (needRaiseCash ? 1.4 : 1.1) * weightScale)));
    if (rng.next() < (needRaiseCash ? 0.30 : 0.16) && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctx.safeTakeOrder(
        bot.id,
        symbol,
        'SELL',
        ob.bids[0].price,
        Math.min(ob.bids[0].visibleQuantity, trimQty),
        bot.traderTier
      );
    }
    let askP = TickSystem.stepUp(ob.lastPrice, false);
    for (let lvl = 1; lvl <= 3; lvl++) {
      if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, trimQty, true, sliceQty, bot.traderTier);
      }
      askP = TickSystem.stepUp(askP, false);
    }
  } else if (isAttractive && canBuyMore && buyRoom > 0) {
    const addQty = Math.min(499, buyRoom, Math.max(3, Math.round(tickBudget * 1.2 * weightScale)));
    const addTakeProb = Math.min(0.85, 0.18 * valBuyFactor);
    if (rng.next() < addTakeProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      await ctx.safeTakeOrder(
        bot.id,
        symbol,
        'BUY',
        ob.asks[0].price,
        Math.min(ob.asks[0].visibleQuantity, addQty),
        bot.traderTier
      );
    }
    const bidP = TickSystem.stepDown(ob.lastPrice, false);
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false) && rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, addQty, true, sliceQty, bot.traderTier);
    }
  } else {
    const baseQ = Math.max(3, Math.round(tickBudget * 0.8 * weightScale));
    const bidP = TickSystem.stepDown(ob.lastPrice, false);
    const askP = TickSystem.stepUp(ob.lastPrice, false);
    if (canBuyMore && buyRoom > 0 && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false) && rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, Math.min(baseQ, buyRoom), true, sliceQty, bot.traderTier);
    }
    if (inv > 0 && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, Math.min(baseQ, inv), true, sliceQty, bot.traderTier);
    }
  }
}

async function ctaTake(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  side: 'BUY' | 'SELL',
  maxQty: number
): Promise<void> {
  let remaining = Math.max(0, Math.floor(maxQty));
  for (let i = 0; i < 4 && remaining > 0; i++) {
    const ob = ctx.market.getOrderBook(symbol);
    const opp = side === 'BUY' ? ob.asks[0] : ob.bids[0];
    if (!opp || opp.visibleQuantity <= 0) break;
    const chunk = Math.min(499, remaining, opp.visibleQuantity);
    if (chunk <= 0) break;
    await ctx.safeTakeOrder(bot.id, symbol, side, opp.price, chunk, bot.traderTier);
    remaining -= chunk;
  }
}

function getTwapCap(
  ctx: StrategyContext,
  symbol: string,
  side: 'BUY' | 'SELL',
  allowPause = true
): number {
  const { market } = ctx;
  if (market.isFuturesSymbol(symbol)) return 1_996;
  const floatLots = market.getStockValuation(symbol)?.fundamental.floatLots ?? 200_000;
  const budget = calcTickVolumeBudget(symbol, floatLots, false, 0, 0, 40);
  let cap = Math.max(1, Math.min(499, Math.round(budget * 4)));
  const ob = market.getOrderBook(symbol);
  const pts = market.getIntradayPoints(symbol);
  const vwap = pts.length > 0 ? pts[pts.length - 1].vwap : ob.lastPrice;
  const dev = vwap > 0 ? (ob.lastPrice - vwap) / vwap : 0;
  if (side === 'SELL') {
    if (dev <= -0.025) cap = Math.max(1, Math.round(cap / 2));
    if (allowPause && dev <= -0.05) return 0;
  } else {
    if (dev >= 0.025) cap = Math.max(1, Math.round(cap / 2));
    if (allowPause && dev >= 0.05) return 0;
  }
  return cap;
}

/**
 * CTA 趨勢追蹤策略（放量追價、縮量回補、硬上限 15% 與 PE 估值機率調節）
 */
export async function executeCtaTrendFundStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  vwap: number,
  newsBias: number,
  floatLots: number,
  auctionMode = false
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isEtfSymbol(symbol)) return;
  const isFutures = market.isFuturesSymbol(symbol);

  if (isFutures && (await protectFuturesMargin(ctx, bot, symbol))) {
    return;
  }

  const clock = market.getGameClock();
  if (clock.dayElapsedRealSec < 60) {
    return;
  }

  const capTier = market.getStockCapTier(symbol);
  if (!isFutures && capTier === 'SMALL') {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const ob = market.getOrderBook(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  if (!isFutures && scale < 0.25) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  const pnlPct = qty !== 0 ? ((ob.lastPrice - avg) / avg) * Math.sign(qty) : 0;

  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const vwapSpread = vwap > 0 ? (ob.lastPrice - vwap) / vwap : 0;
  const sentiment = market.getMarketSentiment();

  const volDampener = 1 / (1 + Math.abs(changePct) * 24 + Math.max(0, sentiment.fearIndex - 45) * 0.05);
  const absFloatCap = isFutures ? Number.MAX_SAFE_INTEGER : getAbsoluteFloatCap(floatLots);

  const maxCtaPos = isFutures
    ? Math.max(300, Math.round(2_700 * bot.aggression * volDampener))
    : Math.min(absFloatCap, Math.max(100, Math.min(45_000, Math.round(floatLots * 0.142 * scale * volDampener))));

  const tickBudget = calcTickVolumeBudget(symbol, floatLots, isFutures, newsBias, changePct, sentiment.fearIndex);

  const recentTrades = market.getRecentTrades(symbol, 15);
  let recentAvgVol = 0;
  let buyVolSum = 0;
  let sellVolSum = 0;
  for (const t of recentTrades) {
    recentAvgVol += t.quantity;
    if (t.aggressorSide === 'BUY') buyVolSum += t.quantity;
    else if (t.aggressorSide === 'SELL') sellVolSum += t.quantity;
  }
  recentAvgVol = recentTrades.length > 0 ? recentAvgVol / recentTrades.length : tickBudget;
  const volumeRatio = recentAvgVol / Math.max(1, tickBudget * 0.45);
  const isVolumeSurge = volumeRatio >= 1.45;
  const isVolumeShrink = volumeRatio <= 0.65 && recentTrades.length >= 6;

  const netFlowDirection =
    buyVolSum + sellVolSum > 0 ? (buyVolSum - sellVolSum) / (buyVolSum + sellVolSum) : 0;

  const trendScore =
    changePct * 14 +
    vwapSpread * 18 +
    newsBias * 0.65 +
    (40 - sentiment.fearIndex) / 110 +
    (isVolumeSurge ? netFlowDirection * 0.45 : 0);

  const entryThreshold = bot.id === 'cta_trend_fast' ? 0.44 : 0.54;
  const surgeBoost = isVolumeSurge ? 1.25 : 1.0;
  const highStretchDamp = Math.abs(changePct) > 0.03 || Math.abs(vwapSpread) > 0.025 ? 0.7 : 1.0;
  const shotQty = Math.min(
    2_988,
    Math.max(
      1,
      Math.round(
        tickBudget *
          (isFutures ? 1.05 : 1.1) *
          scale *
          volDampener *
          surgeBoost *
          highStretchDamp *
          (0.55 + rng.next() * 0.6) *
          1.35
      )
    )
  );

  // 1) 縮量回補平倉機制
  if (!auctionMode && qty !== 0 && isVolumeShrink && rng.next() < 0.45) {
    const closeSide = qty > 0 ? 'SELL' : 'BUY';
    const coverQty = Math.min(Math.abs(qty), Math.max(2, Math.round(shotQty * 0.85)));
    await ctaTake(ctx, bot, symbol, closeSide, coverQty);
    return;
  }

  const stopLossHit = qty !== 0 && pnlPct < -0.045;
  const longReversed = qty > 0 && trendScore < -0.20;
  const shortReversed = qty < 0 && trendScore > 0.20;
  const shortCoverOnCrash = qty < 0 && (changePct < -0.042 || sentiment.fearIndex > 68);
  const trimOverLimit = Math.abs(qty) > maxCtaPos;

  if (stopLossHit || longReversed || shortReversed || shortCoverOnCrash || trimOverLimit) {
    const closeSide = qty > 0 ? 'SELL' : 'BUY';
    if (auctionMode) {
      let left = Math.min(Math.abs(qty), 998);
      while (left > 0) {
        const chunk = Math.min(499, left);
        try {
          await ctx.market.placeOrder({
            accountId: bot.id,
            symbol,
            side: closeSide,
            type: 'MARKET',
            quantity: chunk,
            traderTier: bot.traderTier,
          });
        } catch {
          break;
        }
        left -= chunk;
      }
    } else {
      const cap = getTwapCap(ctx, symbol, closeSide, false);
      if (cap <= 0) return;
      const qtyCap = Math.min(Math.abs(qty), cap);
      await ctaTake(ctx, bot, symbol, closeSide, qtyCap);
    }
    return;
  }

  // 2) 放量順勢追單（多方）：權值股漲幅 >= 4%、其他 >= 6.5% 後停止主動追價，且單日淨買超不超過總信用額度 20%
  const dailyNetCap = Math.max(0, (acc.equity + (acc.creditLimit ?? 0)) * bot.leverage * 0.2);
  const dailyNetAmount = market.getAccountDailyNetAmount(bot.id);
  const chaseCap = !isFutures && newsBias >= 0.35 ? 1.0 : 0.065;
  const bullTriggered =
    trendScore > entryThreshold || (isVolumeSurge && netFlowDirection > 0.35 && changePct > 0.008);
  const buyRoom = Math.max(0, maxCtaPos - qty);
  if (
    !auctionMode &&
    bullTriggered &&
    buyRoom > 0 &&
    changePct < chaseCap &&
    dailyNetAmount < dailyNetCap &&
    acc.buyingPower > 30_000_000
  ) {
    const baseTakeProb = bot.id === 'cta_trend_fast' ? 0.54 : 0.44;
    const rawTakeProb = (isVolumeSurge ? Math.min(0.78, baseTakeProb + 0.18) : baseTakeProb) * highStretchDamp;
    const takeProb = Math.min(0.80, rawTakeProb * valBuyFactor);
    const execShot = Math.min(shotQty, buyRoom);

    if (rng.next() < takeProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      await ctaTake(ctx, bot, symbol, 'BUY', execShot);
    } else if (rng.next() < Math.min(1, 0.75 * valBuyFactor * highStretchDamp)) {
      const bidP = TickSystem.stepDown(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, isFutures)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, execShot, false, execShot, bot.traderTier);
      }
    }
    return;
  }

  // 3) 放量順勢放空（空方）
  const bearTriggered =
    trendScore < -entryThreshold || (isVolumeSurge && netFlowDirection < -0.35 && changePct < -0.008);
  if (
    !auctionMode &&
    bearTriggered &&
    qty > -maxCtaPos &&
    changePct > -chaseCap &&
    dailyNetAmount > -dailyNetCap &&
    sentiment.fearIndex <= 66 &&
    acc.buyingPower > 30_000_000
  ) {
    const baseTakeProb = bot.id === 'cta_trend_fast' ? 0.38 : 0.30;
    const takeProb = (isVolumeSurge ? Math.min(0.66, baseTakeProb + 0.18) : baseTakeProb) * highStretchDamp;
    const shortQty = Math.min(shotQty, maxCtaPos + qty);
    if (rng.next() < takeProb && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctaTake(ctx, bot, symbol, 'SELL', shortQty);
    } else {
      const askP = TickSystem.stepUp(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, isFutures)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, shortQty, false, shortQty, bot.traderTier);
      }
    }
  }
}

export async function executeOvernightDayTraderStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  newsBias: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;

  if (capTier !== 'SMALL' && qty === 0) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }
  if (scale < 0.25 && qty === 0) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const w = ctx.getWhaleState(symbol, bot);
  const clock = market.getGameClock();
  if (w.trackedDay !== clock.tradingDay) {
    w.trackedDay = clock.tradingDay;
    w.standDownToday = false;
    w.standDownPrice = 0;
    w.overnightDumpTarget = qty > 0 ? qty : 0;
    w.overnightInitialQty = qty > 0 ? qty : 0;
  }

  if (qty === 0) {
    if ((w.lastQty ?? 0) !== 0) {
      w.cooldownUntilDay = clock.tradingDay + 2;
    }
    w.lastQty = 0;
    if ((w.cooldownUntilDay ?? 0) > clock.tradingDay) {
      ctx.recordDiag(symbol, bot.id, 'SKIP_SYMBOL_COOLDOWN');
      return;
    }
  } else {
    w.lastQty = qty;
  }

  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const sentiment = market.getMarketSentiment();
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);
  const shotQty = Math.min(
    499,
    Math.max(3, Math.round(tickBudget * (2.2 + rng.next() * 1.8) * scale))
  );

  const TRADING_SEC = 600;
  const tradingElapsed = Math.max(0, clock.dayElapsedRealSec - 60);
  const dumpProgress = Math.min(1, tradingElapsed / TRADING_SEC);
  const initialQty = w.overnightInitialQty ?? 0;
  if (clock.session === 'TRADING' && qty > 0 && initialQty > 0) {
    const soldSoFar = Math.max(0, initialQty - qty);
    const allowedSold = Math.floor(initialQty * dumpProgress);
    const room = allowedSold - soldSoFar;

    if (room > 0) {
      const dumpShot = Math.min(499, room, Math.max(4, Math.round(shotQty * 0.9)));

      if (rng.next() < 0.35 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
        const execQty = Math.min(ob.bids[0].visibleQuantity, dumpShot);
        await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, execQty, bot.traderTier);
        w.overnightDumpTarget = Math.max(0, (w.overnightDumpTarget ?? 0) - execQty);
      }

      const askP = TickSystem.stepUp(ob.lastPrice, false);
      if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, Math.min(dumpShot, room), false, dumpShot, bot.traderTier);
      }
    }
    return;
  }
  const overnightUndumped = initialQty > 0 && qty > 0;

  const isAfternoonLockWindow = clock.dayElapsedRealSec >= 285;
  const isStrongStock = changePct >= 0.035 || (newsBias >= 0.35 && changePct >= 0.015);
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLockPos = Math.min(absFloatCap, Math.max(250, Math.min(35_000, Math.round(floatLots * 0.09 * scale))));
  const lockRoom = Math.max(0, maxLockPos - qty);

  if (
    capTier === 'SMALL' &&
    isAfternoonLockWindow &&
    !overnightUndumped &&
    isStrongStock &&
    lockRoom > 0 &&
    changePct < 0.092 &&
    acc.buyingPower > 80_000_000
  ) {
    const baseLockProb = changePct >= 0.055 ? 0.34 : 0.24;
    const lockProb = Math.min(0.85, baseLockProb * valBuyFactor);
    if (rng.next() < lockProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      const execQty = Math.min(ob.asks[0].visibleQuantity, shotQty, lockRoom);
      if (execQty > 0) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, execQty, bot.traderTier);
      }
    }
    const bidP = TickSystem.stepDown(ob.lastPrice, false);
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false) && rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
      const bidLockQty = Math.min(lockRoom, Math.round(shotQty * 1.3));
      if (bidLockQty > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, bidLockQty, false, shotQty, bot.traderTier);
      }
    }
  }
}

export async function executePassiveLongFundStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  newsBias: number,
  liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const weightScale = Math.max(0.5, bot.aggression * sectorMult * capWeight);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const bookMult =
    capTier === 'LARGE'
      ? bot.id === 'life_insurer_fund'
        ? 1.6
        : 1.0
      : 1.0;

  const acc = market.getAccountState(bot.id);
  const inv = acc.positions[symbol]?.quantity ?? 0;
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLongLots = Math.min(
    absFloatCap,
    Math.max(500, Math.round(market.getInstMaxLots(symbol) * weightScale * 3.0))
  );
  const maxShortLots = Math.max(50, Math.round(maxLongLots * 0.1));

  if (inv >= maxLongLots || inv <= -maxShortLots) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  const sentiment = market.getMarketSentiment();
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);

  const dipSupport = changePct < -0.01 ? Math.min(0.65, Math.abs(changePct) * 12) : 0;
  const rallyTrim = changePct > 0.015 ? Math.min(0.55, changePct * 8) : 0;
  const flowShift = Math.max(-0.35, Math.min(0.35, newsBias * 0.2 + (40 - sentiment.fearIndex) / 220));

  const bidMult = Math.max(0.65, Math.min(2.1, 1.15 + flowShift + dipSupport - rallyTrim * 0.5)) * valBuyFactor;
  const askMult = Math.max(0.55, Math.min(1.85, 1.05 - flowShift - dipSupport * 0.8 + rallyTrim));

  const minBaseByTier = capTier === 'LARGE' ? 2 : capTier === 'MID' ? 2 : 1;
  const rawBaseQty = Math.max(
    minBaseByTier,
    Math.min(55, Math.round(tickBudget * (capTier === 'LARGE' ? 2.6 : 1.8) * weightScale * 1.2 * (capTier === 'LARGE' ? 0.072 : 0.09)))
  );
  const baseQty = Math.max(1, Math.round(rawBaseQty * bookMult));
  const sliceQty = Math.max(12, Math.round(35 * Math.max(0.5, liqScale) * capWeight * (0.85 + rng.next() * 0.35)));

  const levels = capTier === 'LARGE' ? 8 : 6;
  const srLevels = ctx.getSupportResistanceLevels(symbol);
  let bidP = TickSystem.stepDown(ob.lastPrice, false);
  let askP = TickSystem.stepUp(ob.lastPrice, false);
  const buyRoom = Math.max(0, maxLongLots - inv);

  for (let i = 0; i < levels; i++) {
    const stepFactor = i === 0 ? 1.0 : i <= 3 ? 1.25 : 1.55;
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false) && buyRoom > 0) {
      const srMult = getSupportResistanceWallMult(bidP, srLevels);
      const q = Math.min(buyRoom, Math.max(2, Math.round(baseQty * bidMult * stepFactor * srMult)));
      if (q > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, true, sliceQty, bot.traderTier);
      }
    }
    bidP = TickSystem.stepDown(bidP, false);

    if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false) && inv > -maxShortLots) {
      const srMult = getSupportResistanceWallMult(askP, srLevels);
      const q = Math.max(2, Math.round(baseQty * askMult * stepFactor * srMult));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, q, true, sliceQty, bot.traderTier);
    }
    askP = TickSystem.stepUp(askP, false);
  }
}

export async function executeFuturesMarketMakerStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  fairValue: number,
  flowImbalance: number
): Promise<void> {
  const { market, rng } = ctx;
  if (!market.isFuturesSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  const params = market.getMarketMakerParams(symbol);
  const mmAcc = market.getAccountState(bot.id);
  const mmInventory = mmAcc.positions[symbol]?.quantity ?? 0;

  if (mmInventory >= params.maxInventory || mmInventory <= -params.maxInventory) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  const clampedAnchor = Math.max(fairValue * 0.905, Math.min(fairValue * 1.095, fairValue));
  const inAuction = market.isCallAuctionSession();
  const baseTick = TickSystem.getTickSize(fairValue, true);
  const inventoryRatio = Math.max(-1, Math.min(1, mmInventory / Math.max(1, params.maxInventory)));
  const skewOffset = Math.round(inventoryRatio * params.inventorySkewFactor * 5) * baseTick;

  let bidCursor = TickSystem.snapPrice(
    Math.max(ob.limitDown, Math.min(ob.limitUp, clampedAnchor - skewOffset)),
    true
  );
  let askCursor = TickSystem.snapPrice(
    Math.max(ob.limitDown, Math.min(ob.limitUp, clampedAnchor - skewOffset)),
    true
  );

  const panicLevel = Math.abs(flowImbalance);
  const sizeScale = (panicLevel > 0.7 ? 0.75 : 1.0) * bot.aggression;

  for (let s = 1; s < params.spreadTicks; s++) {
    bidCursor = TickSystem.stepDown(bidCursor, true);
    askCursor = TickSystem.stepUp(askCursor, true);
  }

  if (inAuction) {
    const crossPx = TickSystem.snapPrice(clampedAnchor, true);
    bidCursor = TickSystem.stepDown(crossPx, true);
    askCursor = TickSystem.stepUp(crossPx, true);
    for (const side of ['BUY', 'SELL'] as const) {
      if (side === 'BUY' && mmInventory >= params.maxInventory) continue;
      if (side === 'SELL' && mmInventory <= -params.maxInventory) continue;
      try {
        const order = await market.placeOrder({
          accountId: bot.id,
          symbol,
          side,
          type: 'LIMIT',
          price: crossPx,
          quantity: 2,
          traderTier: bot.traderTier,
          isPostOnly: false,
        });
        if (order.status === 'OPEN' || order.status === 'PARTIAL') {
          ctx.trackPassive(symbol, order.id);
        }
      } catch {
        ctx.recordDiag(symbol, bot.id, 'REJECT_OTHER');
      }
    }
  }

  const totalLevels = Math.max(10, params.depthLevels);

  for (let level = 1; level <= totalLevels; level++) {
    const depthMultiplier =
      level <= 5
        ? 0.7 + rng.next() * 0.5
        : Math.min(12, 1.8 + (level - 5) * 0.25);

    if (TickSystem.isValidPrice(bidCursor, ob.limitUp, ob.limitDown, true) && mmInventory < params.maxInventory) {
      const invScale = Math.max(0.6, 1 - Math.max(0, inventoryRatio) * 0.4);
      const base = Math.max(4, Math.round(params.baseOrderSize * sizeScale * invScale * depthMultiplier));
      const isDeep = level >= 6;
      const targetQty = isDeep
        ? Math.round(base * 1.35) + Math.floor(rng.next() * Math.max(4, Math.round(base * 0.35)))
        : base + Math.floor(rng.next() * Math.max(3, Math.round(base * 0.25)));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidCursor, targetQty, isDeep, Math.round(params.baseOrderSize * 0.35), bot.traderTier);
    }
    bidCursor = TickSystem.stepDown(bidCursor, true);

    if (TickSystem.isValidPrice(askCursor, ob.limitUp, ob.limitDown, true) && mmInventory > -params.maxInventory) {
      const invScale = Math.max(0.6, 1 - Math.max(0, -inventoryRatio) * 0.4);
      const base = Math.max(4, Math.round(params.baseOrderSize * sizeScale * invScale * depthMultiplier));
      const isDeep = level >= 6;
      const targetQty = isDeep
        ? Math.round(base * 1.35) + Math.floor(rng.next() * Math.max(4, Math.round(base * 0.35)))
        : base + Math.floor(rng.next() * Math.max(3, Math.round(base * 0.25)));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askCursor, targetQty, isDeep, Math.round(params.baseOrderSize * 0.35), bot.traderTier);
    }
    askCursor = TickSystem.stepUp(askCursor, true);
  }
}

async function executePropDealerEtfMarketMaking(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  liqScale: number
): Promise<void> {
  const { market, rng } = ctx;
  const params = market.getMarketMakerParams(symbol);
  const anchor = market.getEtfAnchorPrice(symbol);
  if (anchor <= 0) return;

  const ob = market.getOrderBook(symbol);
  const tickSize = ob.tickSize ?? 0.1;
  const session = market.getGameClock().session;
  const inAuction = session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  const inv = market.getAccountState(bot.id).positions[symbol]?.quantity ?? 0;
  const invRatio = Math.max(-1, Math.min(1, inv / Math.max(1, params.maxInventory)));

  const skewTicks = inAuction ? 0 : Math.round(invRatio * params.inventorySkewFactor * 6);
  const center = TickSystem.snapPrice(anchor - skewTicks * tickSize, false, tickSize);

  if (inAuction) {
    const crossQty = 50;
    for (const side of ['BUY', 'SELL'] as const) {
      const overCap = side === 'BUY' ? inv >= params.maxInventory : inv <= -params.maxInventory;
      const qty = overCap ? Math.max(5, Math.round(crossQty * 0.25)) : crossQty;
      try {
        const order = await market.placeOrder({
          accountId: bot.id,
          symbol,
          side,
          type: 'LIMIT',
          price: center,
          quantity: qty,
          traderTier: bot.traderTier,
          isPostOnly: false,
        });
        if (order.status === 'OPEN' || order.status === 'PARTIAL') {
          ctx.trackPassive(symbol, order.id);
        }
      } catch {
        ctx.recordDiag(symbol, bot.id, 'REJECT_OTHER');
      }
    }
  }

  const diffTicks = Math.round((anchor - ob.lastPrice) / tickSize);
  const withinInventoryCap =
    (anchor > ob.lastPrice ? inv < params.maxInventory : inv > -params.maxInventory);
  if (session === 'TRADING' && withinInventoryCap && Math.abs(diffTicks) >= 2) {
    const side: 'BUY' | 'SELL' = anchor > ob.lastPrice ? 'BUY' : 'SELL';
    const alignQty = Math.max(1, Math.min(499, Math.round(params.baseOrderSize * 2 * liqScale)));
    try {
      const order = await market.placeOrder({
        accountId: bot.id,
        symbol,
        side,
        type: 'LIMIT',
        price: anchor,
        quantity: alignQty,
        traderTier: bot.traderTier,
      });
      if (order.status === 'OPEN' || order.status === 'PARTIAL') {
        ctx.trackPassive(symbol, order.id);
      }
    } catch {
      ctx.recordDiag(symbol, bot.id, 'REJECT_OTHER');
    }
  }

  let bidP = center;
  let askP = center;
  for (let lvl = 1; lvl <= 8; lvl++) {
    bidP = TickSystem.stepDown(bidP, false, tickSize);
    askP = TickSystem.stepUp(askP, false, tickSize);
    const depthMult = 1 + (lvl - 1) * 0.18;

    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false, tickSize)) {
      const capScale = inv >= params.maxInventory ? 0.25 : 1.0;
      const buyScale = Math.max(0.3, 1 - Math.max(0, invRatio) * 0.7) * capScale;
      const q = Math.max(
        1,
        Math.round(params.baseOrderSize * depthMult * buyScale * (0.8 + rng.next() * 0.4))
      );
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier, !inAuction, true);
    }

    if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false, tickSize)) {
      const capScale = inv <= -params.maxInventory ? 0.25 : 1.0;
      const sellScale = Math.max(0.3, 1 + invRatio * 0.7) * capScale;
      const q = Math.max(
        1,
        Math.round(params.baseOrderSize * depthMult * sellScale * (0.8 + rng.next() * 0.4))
      );
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, q, false, q, bot.traderTier, !inAuction, true);
    }
  }
}

const propDealerShadowDayByMarket = new WeakMap<
  LocalMarketAdapter,
  Map<string, { day: number; preNoon: boolean; postNoon: boolean }>
>();

export async function executePropDealerStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  _refPrice: number,
  _newsBias: number,
  liqScale: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol)) return;

  if (market.isEtfSymbol(symbol)) {
    await executePropDealerEtfMarketMaking(ctx, bot, symbol, liqScale);
    return;
  }

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const sentiment = market.getMarketSentiment();
  const isHighFear = sentiment.fearIndex >= 68;
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const borrowStatus = market.getStockBorrowStatus(symbol);
  const inv = borrowStatus.dealerOwnedLots;
  const targetPoolLots = borrowStatus.targetPoolLots;
  const availableBorrow = borrowStatus.availableBorrowLots;
  const floatLots = market.getStockValuation(symbol)?.fundamental.floatLots ?? 200_000;
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const buyRoom = Math.max(0, absFloatCap - inv);

  const dealerFlow = market.getDailyInstitutionalFlow(symbol).find((r) => r.group === 'DEALER');
  const dailyNetQty = dealerFlow?.netQty ?? 0;
  const maxDailyNetSwing = capTier === 'LARGE' ? 1_500 : capTier === 'MID' ? 500 : 120;

  const capScale = capTier === 'LARGE' ? 1.25 : capTier === 'MID' ? 0.55 : 0.25;
  const baseBookQty = Math.max(1, Math.round(24 * liqScale * capScale * (isHighFear ? 0.65 : 1.0) * (capTier === 'LARGE' ? 0.09 : 0.11)));

  const canBuyMoreToday = dailyNetQty < maxDailyNetSwing && buyRoom > 0;
  const canSellMoreToday = dailyNetQty > -maxDailyNetSwing;

  const needRestock = inv < targetPoolLots || availableBorrow < Math.round(targetPoolLots * 0.3);
  const criticalRestock = inv < Math.round(targetPoolLots * 0.65) || availableBorrow < Math.round(targetPoolLots * 0.15);

  if (criticalRestock && canBuyMoreToday && rng.next() < Math.min(0.85, 0.25 * valBuyFactor) && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
    const restockTakeQty = Math.min(
      buyRoom,
      ob.asks[0].visibleQuantity,
      maxDailyNetSwing - dailyNetQty,
      Math.max(2, Math.round(baseBookQty * 0.6))
    );
    if (restockTakeQty > 0) {
      await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, restockTakeQty, bot.traderTier);
    }
  }

  if (!canBuyMoreToday || !canSellMoreToday) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  // 中後盤（11:00~12:00 前、12:00~13:00 後各最多一次）跟開盤價比之溫和乖離調節：偏離越多量越大，自然留出上下影線
  const clock = market.getGameClock();
  if (clock.session === 'TRADING' && clock.dayElapsedRealSec >= 360 && clock.dayElapsedRealSec < 660) {
    let shadowMap = propDealerShadowDayByMarket.get(market);
    if (!shadowMap) {
      shadowMap = new Map();
      propDealerShadowDayByMarket.set(market, shadowMap);
    }
    let state = shadowMap.get(symbol);
    if (!state || state.day !== clock.tradingDay) {
      state = { day: clock.tradingDay, preNoon: false, postNoon: false };
      shadowMap.set(symbol, state);
    }
    const isBeforeNoon = clock.dayElapsedRealSec < 510;
    const canTriggerSlot = isBeforeNoon ? !state.preNoon : !state.postNoon;
    if (canTriggerSlot && rng.next() < 0.06) {
      const intraday = market.getIntradayPoints(symbol);
      const openPrice = intraday.length > 0 && intraday[0].price > 0 ? intraday[0].price : _refPrice;
      const openChangePct = openPrice > 0 ? (ob.lastPrice - openPrice) / openPrice : 0;
      const devThr = capTier === 'LARGE' ? 0.018 : capTier === 'MID' ? 0.025 : 0.03;
      const absOpenChg = Math.abs(openChangePct);
      if (absOpenChg >= devThr) {
        const excess = absOpenChg - devThr;
        const shadowScale = 1.0 + Math.min(1.5, excess / 0.03);
        const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, _newsBias, openChangePct, sentiment.fearIndex);
        const targetTake = Math.max(2, Math.round(tickBudget * 1.8 * shadowScale));

        let triggered = false;
        if (openChangePct > 0 && _newsBias < 0.35 && canSellMoreToday && inv > Math.round(targetPoolLots * 0.5)) {
          const bestBid = ob.bids[0];
          if (bestBid && bestBid.price > ob.limitDown) {
            const qty = Math.min(bestBid.visibleQuantity, targetTake, maxDailyNetSwing + dailyNetQty, inv - Math.round(targetPoolLots * 0.5));
            if (qty > 0) {
              await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, qty, bot.traderTier);
              triggered = true;
            }
          }
        } else if (openChangePct < 0 && _newsBias > -0.35 && canBuyMoreToday && buyRoom > 0) {
          const bestAsk = ob.asks[0];
          if (bestAsk && bestAsk.price < ob.limitUp) {
            const qty = Math.min(bestAsk.visibleQuantity, targetTake, maxDailyNetSwing - dailyNetQty, buyRoom);
            if (qty > 0) {
              await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, qty, bot.traderTier);
              triggered = true;
            }
          }
        }
        if (triggered) {
          if (isBeforeNoon) state.preNoon = true;
          else state.postNoon = true;
        }
      }
    }
  }

  const minProtectedInventory = Math.round(targetPoolLots * 0.5);
  const lowInventoryOrCapped = !canSellMoreToday || inv <= minProtectedInventory;

  const srLevels = ctx.getSupportResistanceLevels(symbol);
  let bidP = TickSystem.stepDown(ob.lastPrice, false);
  let askP = TickSystem.stepUp(ob.lastPrice, false);

  for (let lvl = 1; lvl <= 3; lvl++) {
    const levelProfile =
      capTier === 'LARGE'
        ? lvl === 1
          ? 0.9
          : lvl === 2
            ? 1.3
            : 1.7
        : lvl === 1
          ? 0.6
          : lvl === 2
            ? 1.0
            : 1.45;

    if (buyRoom > 0 && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
      const restockBoost = needRestock ? 1.65 : 1.0;
      const buyCapFactor = canBuyMoreToday ? 1.0 : 0.25;
      const srMult = getSupportResistanceWallMult(bidP, srLevels);
      const q = Math.min(buyRoom, Math.max(2, Math.round(baseBookQty * levelProfile * restockBoost * buyCapFactor * valBuyFactor * srMult)));
      if (q > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier);
      }
    }
    bidP = TickSystem.stepDown(bidP, false);

    if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
      const sellThrottle = lowInventoryOrCapped ? 0.2 : needRestock ? 0.45 : 1.0;
      const srMult = getSupportResistanceWallMult(askP, srLevels);
      const q = Math.max(2, Math.round(baseBookQty * levelProfile * sellThrottle * srMult));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, q, false, q, bot.traderTier);
    }
    askP = TickSystem.stepUp(askP, false);
  }
}

export async function executeValueInstitutionStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  fairValue: number,
  indexDrift: number,
  isDefensive: boolean,
  rawIndexPct: number,
  liqScale: number,
  isFutures: boolean
): Promise<void> {
  if (isFutures) return;

  const { market, rng } = ctx;
  if (market.isEtfSymbol(symbol)) return;
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  if (capWeight < 0.1 && rng.next() > 0.25) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const ob = market.getOrderBook(symbol);
  const refPrice = market.getRefPrice(symbol);
  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const inv = pos?.quantity ?? 0;
  const avgEntry = pos?.averageEntryPrice ?? ob.lastPrice;

  const sentiment = market.getMarketSentiment();
  const val = market.getStockValuation(symbol);
  const floatLots = val?.fundamental.floatLots ?? 200_000;
  const newsBias = val?.news.momentumBias ?? 0;
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);

  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const weightScale = bot.aggression * sectorMult * capWeight;

  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLongLots = Math.min(
    absFloatCap,
    Math.max(200, Math.round(market.getInstMaxLots(symbol) * weightScale * 2.2))
  );
  const shortAllowanceRatio = changePct > 0.08 && newsBias < 0.5 ? 0.08 : 0.03;
  const maxShortLots = Math.max(5, Math.round(maxLongLots * shortAllowanceRatio));
  const buyRoom = Math.max(0, maxLongLots - inv);

  if (inv >= maxLongLots || inv <= -maxShortLots) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  const bandLow = val?.fairValueLow ?? fairValue * 0.85;
  const bandHigh = val?.fairValueHigh ?? fairValue * 1.2;

  const aboveUpperBand = ob.lastPrice > bandHigh;
  const belowLowerBand = ob.lastPrice < bandLow;
  const insidePeBand = !aboveUpperBand && !belowLowerBand;

  const largeWallBoost = capTier === 'LARGE' ? 1.85 : 1.25;
  const bookMult =
    capTier === 'LARGE' && (bot.id === 'foreign_value_1' || bot.id === 'foreign_sovereign_1')
      ? 1.8
      : 1.0;
  const zoneWallScale = (insidePeBand ? 1.15 : 1.55) * largeWallBoost;
  const baseWall = Math.max(1, Math.round(maxLongLots * 0.0028 * zoneWallScale * 1.2 * bookMult * (capTier === 'LARGE' ? 0.020 : 0.025)));
  const sliceVisible = Math.max(10, Math.round(48 * liqScale * capWeight * largeWallBoost * (0.8 + rng.next() * 0.45)));

  const biasValuationShift = (sectorMult - 1) * 0.055;
  const hedgeBoost = isDefensive && rawIndexPct < -0.025 ? Math.min(0.02, Math.abs(rawIndexPct) * 0.25) : 0;
  const internalForeignTarget =
    bot.group === 'FOREIGN' && val && val.foreignTargetPrice > 0 ? val.foreignTargetPrice * 0.9 : 0;
  const anchorFairValue =
    internalForeignTarget > 0 ? fairValue * 0.65 + internalForeignTarget * 0.35 : fairValue;
  const dynamicTarget = TickSystem.snapPrice(
    Math.max(ob.limitDown, Math.min(ob.limitUp, anchorFairValue * (1 + indexDrift * 0.45 + hedgeBoost + biasValuationShift))),
    false
  );
  const mispricing = (ob.lastPrice - dynamicTarget) / dynamicTarget;

  const drawdownFromHigh = ctx.getDrawdownFromHigh(symbol, ob.lastPrice);
  const canCatchKnife = newsBias > -0.45;

  let dipTier = 0;
  if (canCatchKnife) {
    if (drawdownFromHigh >= 0.25) dipTier = 4;
    else if (drawdownFromHigh >= 0.20) dipTier = 3;
    else if (drawdownFromHigh >= 0.15) dipTier = 2;
    else if (drawdownFromHigh >= 0.10) dipTier = 1;
  }

  const singleDayCrashDip =
    canCatchKnife &&
    (changePct <= -0.040 || (rawIndexPct <= -0.032 && changePct <= -0.025));
  if (singleDayCrashDip && dipTier === 0) {
    dipTier = 1;
  }

  const deepDipBuy = dipTier > 0;

  const coreHoldLots = Math.round(maxLongLots * 0.55);
  const hasSurplusDipInventory = inv > coreHoldLots;
  const reboundProfitPct = inv > 0 && avgEntry > 0 ? (ob.lastPrice - avgEntry) / avgEntry : 0;
  const reboundTrim =
    hasSurplusDipInventory &&
    ob.lastPrice >= dynamicTarget * 1.02 &&
    reboundProfitPct >= 0.07 &&
    newsBias < 0.35;

  const panicWithdrawal = sentiment.fearIndex > 78 && !isDefensive && !deepDipBuy && !belowLowerBand;
  const overboughtThreshold = capTier === 'LARGE' ? 0.075 : 0.06;
  const intradayOverbought = changePct > overboughtThreshold && newsBias < 0.35;

  const deepDiscount = mispricing < -0.035;
  const strongNewsCatalyst = newsBias > 0.35 && mispricing < 0.015 && changePct < 0.045;

  const shouldInstSell = aboveUpperBand || mispricing > 0.12 || panicWithdrawal || intradayOverbought || reboundTrim;
  const shouldInstBuy =
    (belowLowerBand || deepDiscount || deepDipBuy || strongNewsCatalyst) && !panicWithdrawal;

  const tierTakeProbs = [0.05, 0.18, 0.28, 0.40, 0.52];
  const tierBlockMults = [0.8, 1.65, 2.40, 3.30, 4.40];
  const tierWallMults = [2.4, 3.1, 3.8, 4.5, 5.2];

  const sellTakeProb = panicWithdrawal ? 0.12 : reboundTrim ? 0.09 : 0.045;
  const baseBuyTakeProb = deepDipBuy ? tierTakeProbs[dipTier] : 0.05;
  const buyTakeProb = Math.min(0.85, baseBuyTakeProb * valBuyFactor);

  const blockScale = deepDipBuy
    ? tierBlockMults[dipTier] * (0.85 + rng.next() * 0.45)
    : 0.6 + rng.next() * 0.8;

  const rawInstBlock = tickBudget * blockScale * weightScale;
  const instBlockQty = rawInstBlock >= 1 ? Math.min(499, Math.round(rawInstBlock)) : rng.next() < rawInstBlock ? 1 : 0;

  const dipSt = ctx.getDipBuyState(bot.id, symbol, market.getGameClock().tradingDay);
  const inDipCooldown = dipSt.cooldown > 0;
  if (dipSt.cooldown > 0) dipSt.cooldown -= 1;
  const maxDipAttempts = dipTier >= 3 ? 10 : dipTier >= 2 ? 8 : 5;
  const dipGiveUp = dipSt.attempts >= maxDipAttempts;

  if (instBlockQty > 0 && shouldInstSell && inv > -maxShortLots && rng.next() < sellTakeProb) {
    const bestBid = ob.bids[0];
    if (bestBid && bestBid.price > ob.limitDown) {
      const maxTrimAvail = reboundTrim
        ? Math.max(0, inv - coreHoldLots)
        : inv > 0
          ? inv + maxShortLots
          : maxShortLots + inv;
      const dumpQty = Math.min(bestBid.visibleQuantity, instBlockQty, maxTrimAvail);
      if (dumpQty > 0) {
        await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, dumpQty, bot.traderTier);
      }
    }
  } else if (instBlockQty > 0 && shouldInstBuy && !dipGiveUp && !inDipCooldown && buyRoom > 0 && rng.next() < buyTakeProb) {
    const bestAsk = ob.asks[0];
    if (bestAsk && bestAsk.price < ob.limitUp) {
      const buyQty = Math.min(bestAsk.visibleQuantity, instBlockQty, buyRoom);
      if (buyQty > 0) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, buyQty, bot.traderTier);
        dipSt.attempts += 1;
        dipSt.cooldown = dipTier >= 2 ? 2 : 4;
      }
    }
  }

  const sellMultiplier = shouldInstSell
    ? reboundTrim
      ? 1.85
      : 2.3
    : deepDipBuy
      ? Math.max(0.25, 0.55 - dipTier * 0.08)
      : insidePeBand
        ? 1.2
        : 0.75;

  const buyMultiplier =
    (panicWithdrawal
      ? 0.55
      : deepDipBuy
        ? dipGiveUp
          ? 0.65
          : tierWallMults[dipTier]
        : shouldInstBuy
          ? dipGiveUp
            ? 0.65
            : 2.4
          : insidePeBand
            ? 1.3
            : 0.85) * valBuyFactor;

  const wallLevels = capTier === 'LARGE' ? 7 : 6;
  const srLevels = ctx.getSupportResistanceLevels(symbol);
  const sellStart = TickSystem.stepUp(ob.lastPrice, false);
  const buyStart = TickSystem.stepDown(ob.lastPrice, false);

  if (sellMultiplier > 0 && inv > -maxShortLots) {
    let p = sellStart;
    for (let i = 0; i < wallLevels; i++) {
      if (TickSystem.isValidPrice(p, ob.limitUp, ob.limitDown, false)) {
        const tierBoost =
          capTier === 'LARGE'
            ? i === 0
              ? 1.0
              : i === 1
                ? 1.25
                : 1.75
            : i === 0
              ? 0.55
              : i === 1
                ? 0.85
                : 1.45;
        const srMult = getSupportResistanceWallMult(p, srLevels);
        const wallQty = Math.max(3, Math.round(baseWall * sellMultiplier * tierBoost * srMult));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', p, wallQty, true, sliceVisible, bot.traderTier);
      }
      p = TickSystem.stepUp(p, false);
    }
  }

  if (buyMultiplier > 0 && buyRoom > 0) {
    let p = buyStart;
    for (let i = 0; i < wallLevels; i++) {
      if (TickSystem.isValidPrice(p, ob.limitUp, ob.limitDown, false)) {
        const tierBoost =
          capTier === 'LARGE'
            ? i === 0
              ? 1.0
              : i === 1
                ? 1.25
                : 1.75
            : i === 0
              ? 0.55
              : i === 1
                ? 0.85
                : 1.45;
        const srMult = getSupportResistanceWallMult(p, srLevels);
        const wallQty = Math.min(buyRoom, Math.max(3, Math.round(baseWall * buyMultiplier * tierBoost * srMult)));
        if (wallQty > 0) {
          await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', p, wallQty, true, sliceVisible, bot.traderTier);
        }
      }
      p = TickSystem.stepDown(p, false);
    }
  }
}

/**
 * 主力／對沖基金單股部位上限（張）：強制夾在流通張數 15% 絕對硬上限以內。
 */
export function getMomentumWhaleMaxLots(
  market: LocalMarketAdapter,
  bot: BotProfile,
  symbol: string,
  floatLots: number
): number {
  const isFutures = market.isFuturesSymbol(symbol);
  if (isFutures) {
    const capTier = market.getStockCapTier(symbol);
    const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, true);
    const sectorMult = getSectorMultiplier(market, symbol, bot);
    const scale = bot.aggression * sectorMult * capWeight;
    return Math.max(250, Math.round(1_200 * scale));
  }

  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;
  const floatRatio = bot.group === 'WHALE' ? 0.06 : 0.07;
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const rawLots = Math.max(200, Math.round(floatLots * floatRatio * scale));
  if (bot.group === 'FOREIGN') {
    const acc = market.getAccountState(bot.id);
    const price = Math.max(1, market.getOrderBook(symbol).lastPrice || market.getRefPrice(symbol));
    const totalCapital = Math.max(0, acc.equity) * Math.max(1, acc.leverage);
    const capitalMaxLots = Math.max(1, Math.floor((totalCapital * 0.50) / (price * 1000)));
    return Math.min(absFloatCap, capitalMaxLots, rawLots);
  }
  const maxCap = Math.min(absFloatCap, 45_000);
  return Math.min(absFloatCap, Math.min(maxCap, rawLots));
}

/**
 * 主力大戶與對沖基金雙向波段策略：
 * - 多頭：動態目標吸籌（偏離權3%/其他5%收買盤＋TWAP慢吃）-> 無TWAP點火拉抬 -> 派發減倉（前期TWAP慢出 -> 後期倒垃圾）
 * - 空頭：高估值/利空動態目標放空（前期偏離權3%/其他5%收空單＋TWAP慢空 -> 後期倒垃圾貫殺）-> 獲利/低估值/停損買進回補（COVER）
 */
export async function executeMomentumWhaleStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  newsBias: number,
  _liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isEtfSymbol(symbol)) return;
  const isFutures = market.isFuturesSymbol(symbol);
  if (isFutures && bot.group === 'FOREIGN') return;
  const isForeignHf = bot.group === 'FOREIGN';

  const clock = market.getGameClock();

  if (isFutures && (await protectFuturesMargin(ctx, bot, symbol))) {
    return;
  }

  const ob = market.getOrderBook(symbol);
  const sentiment = market.getMarketSentiment();

  if (isFutures && isForeignHf) {
    const acc = market.getAccountState(bot.id);
    if (ob.lastPrice <= 0) return;
    let spotNetNotional = 0;
    for (const [posSym, pos] of Object.entries(acc.positions)) {
      if (market.isFuturesSymbol(posSym) || market.isEtfSymbol(posSym)) continue;
      const pOb = market.getOrderBook(posSym);
      if (pOb.lastPrice > 0) {
        spotNetNotional += pos.quantity * pOb.lastPrice * 1000;
      }
    }
    const idxQuote = market.getIndexQuote(INDEX_SYMBOL);
    const baseHedgeRatio =
      0.20 +
      Math.max(0, (sentiment.fearIndex - 45) / 100) +
      (idxQuote.changePct < -0.01 ? Math.min(0.20, Math.abs(idxQuote.changePct) * 6) : 0);
    const hedgeRatio = spotNetNotional > 0 ? Math.min(0.50, Math.max(0.15, baseHedgeRatio)) : 0;
    const contractValue = Math.max(1, ob.lastPrice * FUTURES_MULTIPLIER);
    const maxHedgeContracts = getMomentumWhaleMaxLots(market, bot, symbol, floatLots);
    const targetContracts =
      spotNetNotional > 0
        ? -Math.min(maxHedgeContracts, Math.round((spotNetNotional * hedgeRatio) / contractValue))
        : 0;
    const curFuturesQty = acc.positions[symbol]?.quantity ?? 0;
    const diff = targetContracts - curFuturesQty;
    if (Math.abs(diff) >= 2 && acc.buyingPower > 30_000_000) {
      const stepQty = Math.max(1, Math.min(18, Math.round(Math.abs(diff) * 0.25)));
      if (diff < 0) {
        if (rng.next() < 0.40 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
          const takeQ = Math.min(stepQty, ob.bids[0].visibleQuantity);
          if (takeQ > 0) await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, takeQ, bot.traderTier);
        } else {
          const askP = TickSystem.stepUp(ob.lastPrice, true);
          if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, true)) {
            await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, stepQty, false, stepQty, bot.traderTier);
          }
        }
      } else {
        if (rng.next() < 0.40 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
          const takeQ = Math.min(stepQty, ob.asks[0].visibleQuantity);
          if (takeQ > 0) await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, takeQ, bot.traderTier);
        } else {
          const bidP = TickSystem.stepDown(ob.lastPrice, true);
          if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, true)) {
            await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, stepQty, false, stepQty, bot.traderTier);
          }
        }
      }
    }
    return;
  }
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const existingQty = market.getAccountState(bot.id).positions[symbol]?.quantity ?? 0;
  if (sectorMult * capWeight < 0.14 && existingQty === 0) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const fearDirectionBias = (40 - sentiment.fearIndex) / 70;

  const w = ctx.getWhaleState(symbol, bot);
  const currentDay = clock.tradingDay;
  if (w.trackedDay !== currentDay) {
    w.trackedDay = currentDay;
    w.standDownToday = false;
    w.standDownPrice = 0;
  }
  if (w.phaseCheckDay === undefined) {
    w.phaseCheckDay = currentDay;
  }

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  const profitPct = qty !== 0 ? ((ob.lastPrice - avg) / avg) * Math.sign(qty) : 0;
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const intraday = market.getIntradayPoints(symbol);
  const openPrice = intraday.length > 0 && intraday[0].price > 0 ? intraday[0].price : refPrice;
  const openChangePct = openPrice > 0 ? (ob.lastPrice - openPrice) / openPrice : changePct;

  if (!isFutures && qty === 0 && !ctx.canOpenWhaleSymbol(bot.id, symbol, newsBias)) {
    w.phase = 'COOLDOWN';
    w.ticksLeft = 20;
    ctx.recordDiag(symbol, bot.id, 'SKIP_COOLDOWN');
    return;
  }

  if (bot.group === 'WHALE') {
    if (qty === 0) {
      if ((w.lastQty ?? 0) !== 0) {
        w.cooldownUntilDay = currentDay + 2;
      }
      w.lastQty = 0;
      if ((w.cooldownUntilDay ?? 0) > currentDay) {
        ctx.recordDiag(symbol, bot.id, 'SKIP_SYMBOL_COOLDOWN');
        return;
      }
    } else {
      w.lastQty = qty;
    }
  }

  const val = !isFutures ? market.getStockValuation(symbol) : null;
  const bandLow = val?.fairValueLow ?? refPrice * 0.8;
  const bandHigh = val?.fairValueHigh ?? refPrice * 1.25;
  const internalForeignTarget =
    !isFutures && bot.group === 'FOREIGN' && val && val.foreignTargetPrice > 0 ? val.foreignTargetPrice * 0.9 : 0;
  const regimeWave = val ? Math.sin(val.fundamental.regimePhase) : 0;

  const tickBudget = calcTickVolumeBudget(symbol, floatLots, isFutures, newsBias, changePct, sentiment.fearIndex);
  const scale = bot.aggression * sectorMult * capWeight;
  const whaleSizeNerf = !isFutures && bot.group === 'WHALE' ? 0.88 : 1.0;
  const whaleTakeNerf = !isFutures && bot.group === 'WHALE' ? 0.9 : 1.0;
  const maxWhalePos = getMomentumWhaleMaxLots(market, bot, symbol, floatLots);
  const whaleCashRoom =
    !isFutures && bot.group === 'WHALE'
      ? Math.max(0, Math.floor((acc.freeCash * 0.8) / Math.max(1, ob.lastPrice * 1000)))
      : Number.MAX_SAFE_INTEGER;

  const isLowBuyingPower = acc.buyingPower < 80_000_000;
  const isAtPositionCap = Math.abs(qty) >= maxWhalePos;
  if (isLowBuyingPower) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_NO_BUYING_POWER');
  } else if (isAtPositionCap) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  const takeProfitTarget = isFutures
    ? 0.035
    : bot.id === 'event_arb_hf'
      ? 0.042
      : isForeignHf
        ? 0.12
        : capTier === 'LARGE'
          ? 0.048
          : Math.max(0.065, 0.11 / Math.sqrt(Math.max(0.5, bot.aggression)));

  const availBorrow = isFutures ? 999_999 : market.getStockBorrowStatus(symbol).availableBorrowLots;

  const enterLongDumpPhase = (forceClearAll = false) => {
    w.phase = 'DUMP';
    w.dumpStartQty = Math.max(0, qty);
    w.dumpStage = forceClearAll ? 'LATE' : 'EARLY';
    if (forceClearAll || qty <= 0) {
      w.targetLots = 0;
    } else {
      const retainRatio = rng.next() < 0.4 ? 0 : 0.1 + rng.next() * 0.2;
      w.targetLots = Math.floor(qty * retainRatio);
    }
  };

  const enterShortAttackPhase = (isAggressive = false) => {
    w.phase = 'DUMP';
    w.dumpStartQty = qty;
    w.dumpStage = isAggressive ? 'LATE' : 'EARLY';
    const maxShortAllowed = Math.min(maxWhalePos, Math.max(0, -qty) + availBorrow);
    if (maxShortAllowed <= 0) {
      w.phase = 'COOLDOWN';
      w.ticksLeft = 30;
      w.targetLots = 0;
      return;
    }
    const shortRatio = isAggressive ? 0.45 + rng.next() * 0.35 : 0.25 + rng.next() * 0.35;
    const desiredShort = Math.max(10, Math.round(maxWhalePos * shortRatio));
    w.targetLots = -Math.min(maxShortAllowed, desiredShort);
  };

  const enterShortCoverPhase = () => {
    w.phase = 'COVER';
    w.targetLots = 0;
    w.dumpStage = undefined;
    w.dumpStartQty = undefined;
  };

  const deepDrawdownThr = capTier === 'LARGE' ? 0.13 : capTier === 'MID' ? 0.28 : 0.23;
  const drawdownFromHigh = ctx.getDrawdownFromHigh(symbol, ob.lastPrice);
  const isDeepDipNoBadNews =
    !isFutures && newsBias > -0.25 && (drawdownFromHigh >= deepDrawdownThr || ob.lastPrice <= bandLow);

  const enterNextCyclePhase = () => {
    w.dumpStage = undefined;
    w.dumpStartQty = undefined;

    if (isDeepDipNoBadNews) {
      if (qty <= 0 && rng.next() < 0.45) {
        w.phase = 'COOLDOWN';
        w.ticksLeft = 20 + Math.floor(rng.next() * 20);
        w.targetLots = 0;
        return;
      }
      w.phase = 'ACCUMULATE';
      const minRatio = 0.40;
      const maxRatio = 0.60;
      const chosenRatio = minRatio + rng.next() * (maxRatio - minRatio);
      const desired = Math.max(Math.max(0, qty) + 10, Math.round(maxWhalePos * chosenRatio));
      w.targetLots = Math.min(maxWhalePos, desired);
      return;
    }

    const isOvervalued = !isFutures && (valBuyFactor < 0.55 || ob.lastPrice > bandHigh * 0.98);
    const isBearCatalyst = newsBias < -0.2 || (w.bias < -0.3 && valBuyFactor < 0.9);
    let shortProb = isBearCatalyst ? 0.72 : isOvervalued ? 0.52 : 0.12;
    if (internalForeignTarget > 0) {
      if (ob.lastPrice > internalForeignTarget * 1.02) shortProb = Math.min(0.85, shortProb + 0.22);
      else if (ob.lastPrice < internalForeignTarget * 0.92) shortProb *= 0.55;
    }

    if (availBorrow > 20 && rng.next() < shortProb) {
      enterShortAttackPhase(newsBias < -0.35);
      return;
    }

    w.phase = 'ACCUMULATE';
    const minRatio = 0.40;
    const maxRatio = 0.60;
    const chosenRatio = minRatio + rng.next() * (maxRatio - minRatio);
    const desired = Math.max(Math.max(0, qty) + 10, Math.round(maxWhalePos * chosenRatio));
    w.targetLots = Math.min(maxWhalePos, desired);
  };

  if (w.targetLots === undefined) {
    if (qty < 0 && w.phase !== 'DUMP' && w.phase !== 'COVER') {
      enterShortCoverPhase();
    } else if (w.phase === 'DUMP') {
      if (qty > 0) enterLongDumpPhase(false);
      else enterShortAttackPhase(false);
    } else if (w.phase === 'ACCUMULATE') {
      enterNextCyclePhase();
    } else {
      w.targetLots = maxWhalePos;
    }
  }

  // =========================================================================
  // 鎖定式模式切換與動態目標檢核
  // =========================================================================
  if (w.panicTicks && w.panicTicks > 0) {
    w.panicTicks--;
    if (qty > 0) {
      enterLongDumpPhase(true);
    } else if (availBorrow > 10) {
      enterShortAttackPhase(true);
    }
  } else if (qty >= maxWhalePos && w.phase !== 'DUMP') {
    enterLongDumpPhase(false);
  } else if (qty <= -maxWhalePos && w.phase === 'DUMP') {
    enterShortCoverPhase();
  } else if (w.phase === 'COVER') {
    if (qty >= 0) {
      w.phase = 'COOLDOWN';
      w.ticksLeft = 35 + Math.floor(rng.next() * 25);
      w.targetLots = 0;
    }
  } else if (w.phase === 'DUMP') {
    const target = w.targetLots ?? 0;

    if (target < 0) {
      const startQty = w.dumpStartQty ?? 0;
      const totalToShort = Math.max(1, startQty - target);
      const shortedSoFar = Math.max(0, startQty - qty);

      if (w.dumpStage !== 'LATE' && shortedSoFar >= totalToShort * 0.75) {
        w.dumpStage = 'LATE';
      }

      const shortHitProfit = qty < 0 && profitPct >= takeProfitTarget;
      const hitCheapValuation = !isFutures && qty < 0 && (valBuyFactor > 1.25 || ob.lastPrice < bandLow * 1.02);
      const hitBullReversal = newsBias > 0.25 && qty < 0;
      const periodicShortReview =
        currentDay - (w.phaseCheckDay ?? currentDay) >= 3 &&
        (() => {
          w.phaseCheckDay = currentDay;
          return !isFutures && (valBuyFactor > 1.15 || newsBias > 0.15 || sentiment.fearIndex < 32);
        })();

      if (
        qty <= target ||
        availBorrow <= 0 ||
        shortHitProfit ||
        hitCheapValuation ||
        hitBullReversal ||
        isDeepDipNoBadNews ||
        periodicShortReview
      ) {
        if (qty < 0) {
          enterShortCoverPhase();
        } else {
          w.phase = 'COOLDOWN';
          w.ticksLeft = 35;
        }
      }
    } else {
      const startQty = Math.max(1, w.dumpStartQty ?? qty);
      const totalToSell = Math.max(1, startQty - target);
      const soldSoFar = Math.max(0, startQty - qty);

      if (w.dumpStage !== 'LATE' && (soldSoFar >= totalToSell * 0.75 || (!isFutures && newsBias <= -0.55 && changePct > -0.088))) {
        w.dumpStage = 'LATE';
      }

      if (qty <= target) {
        w.phase = 'COOLDOWN';
        w.ticksLeft = 35 + Math.floor(rng.next() * 25);
        w.dumpStage = undefined;
        w.dumpStartQty = undefined;
      }
    }
  } else if (w.phase === 'PUMP') {
    const hitTakeProfit = qty > 0 && profitPct >= takeProfitTarget;
    const valCapMult = newsBias >= 0.35 ? 1.12 : 1.02;
    const hitValuationCap = !isFutures && qty > 0 && ob.lastPrice > bandHigh * valCapMult;
    const hitForeignTarget =
      internalForeignTarget > 0 &&
      qty > 0 &&
      ob.lastPrice >= internalForeignTarget * (newsBias >= 0.35 ? 1.08 : 1.01) &&
      profitPct >= 0.03;
    const hitLimitCap = qty >= maxWhalePos || isLowBuyingPower;
    const hitBadNews = newsBias < -0.25;
    const isSevereBearNews = newsBias <= -0.55;

    if (hitTakeProfit || hitValuationCap || hitForeignTarget || hitLimitCap || hitBadNews) {
      enterLongDumpPhase(isSevereBearNews);
    }
  } else if (w.phase === 'ACCUMULATE') {
    if (qty < 0) {
      enterShortCoverPhase();
    } else {
      const hitTakeProfit = qty > 0 && profitPct >= takeProfitTarget;
      const hitBadNews = newsBias < -0.25 || (sentiment.fearIndex > 72 && qty > 0);
      const isSevereBearNews = newsBias <= -0.55;
      const accTarget = w.targetLots ?? Math.round(maxWhalePos * 0.6);

      if (hitTakeProfit || hitBadNews) {
        enterLongDumpPhase(isSevereBearNews);
      } else if (qty >= accTarget || newsBias >= 0.35 || (qty > 0 && newsBias > 0.3)) {
        w.phase = 'PUMP';
      } else if (currentDay - (w.phaseCheckDay ?? currentDay) >= 3) {
        w.phaseCheckDay = currentDay;
        const isOvervalued = !isFutures && (valBuyFactor < 0.55 || ob.lastPrice > bandHigh * 0.98);
        if (isOvervalued || newsBias < -0.20 || sentiment.fearIndex > 68) {
          if (qty > 0) {
            enterLongDumpPhase(false);
          } else {
            enterNextCyclePhase();
          }
        } else if (qty >= accTarget * 0.5 && rng.next() < 0.35) {
          w.phase = 'PUMP';
        }
      }
    }
  } else if (w.phase === 'COOLDOWN') {
    if (!isFutures && newsBias >= 0.35 && changePct < 0.085 && qty >= 0 && ctx.canOpenWhaleSymbol(bot.id, symbol, newsBias)) {
      w.phase = 'PUMP';
      w.targetLots = maxWhalePos;
      w.ticksLeft = 0;
    } else if (!isFutures && newsBias <= -0.55 && changePct > -0.085) {
      if (qty > 0) {
        enterLongDumpPhase(true);
        w.ticksLeft = 0;
      } else if (availBorrow > 20 && ctx.canOpenWhaleSymbol(bot.id, symbol, newsBias)) {
        enterShortAttackPhase(true);
        w.ticksLeft = 0;
      } else {
        w.ticksLeft--;
        if (w.ticksLeft <= 0) {
          enterNextCyclePhase();
        }
      }
    } else {
      w.ticksLeft--;
      if (w.ticksLeft <= 0) {
        enterNextCyclePhase();
      }
    }
  }

  if (w.phase === 'COOLDOWN') {
    // 沒主動操作或冷卻中但帳上仍有獲利部位時，偶爾掛單被動部分獲利了結，製造自然波動
    if (qty > 0 && profitPct >= 0.03 && rng.next() < 0.35) {
      const takeProfitAsk = TickSystem.stepUp(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(takeProfitAsk, ob.limitUp, ob.limitDown, isFutures)) {
        const tpQty = Math.min(qty, Math.max(2, Math.round(maxWhalePos * 0.008)));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', takeProfitAsk, tpQty, false, tpQty, bot.traderTier);
      }
    } else if (qty < 0 && profitPct >= 0.03 && rng.next() < 0.35) {
      const takeProfitBid = TickSystem.stepDown(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(takeProfitBid, ob.limitUp, ob.limitDown, isFutures)) {
        const tpQty = Math.min(Math.abs(qty), Math.max(2, Math.round(maxWhalePos * 0.008)));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', takeProfitBid, tpQty, false, tpQty, bot.traderTier);
      }
    }
    ctx.recordDiag(symbol, bot.id, 'SKIP_COOLDOWN');
    return;
  }

  const firepowerMult = isFutures
    ? 1.0
    : isForeignHf
      ? capTier === 'LARGE'
        ? 1.35
        : 1.2
      : capTier === 'LARGE'
        ? 0.65
        : 1.0;

  const burstJitter = 0.45 + rng.next() * 0.8;
  const whaleCannonQty = Math.min(
    499,
    Math.max(2, Math.round(tickBudget * (isFutures ? 1.2 + rng.next() * 1.2 : 2.2 + rng.next() * 2.0) * scale * whaleSizeNerf * firepowerMult * burstJitter * 0.68))
  );
  const whaleWallQty = Math.min(
    499,
    Math.max(3, Math.round(tickBudget * (isFutures ? 1.1 + rng.next() * 1.0 : 1.6 + rng.next() * 1.4) * scale * whaleSizeNerf * firepowerMult * 0.68))
  );

  const hasNewsCatalyst = Math.abs(newsBias) > 0.25;
  // 吸籌與做空前期開盤偏離容忍上限：權值股 3%、其他 5%
  const maxOpenDrift = capTier === 'LARGE' ? 0.03 : 0.05;
  const bidAnchor = TickSystem.stepDown(ob.lastPrice, isFutures);
  const askAnchor = TickSystem.stepUp(ob.lastPrice, isFutures);

  // 【護盤與被動獲利了結】
  // 1) 多單浮虧觸及 3%、7%、10%、13% 且無重大利空時，往上連掃 2~3 個 Tick 再掛買單護盤（每檔一天最多一次、冷卻 3 天）
  if (
    qty > 0 &&
    profitPct <= -0.03 &&
    w.phase !== 'DUMP' &&
    newsBias > -0.35 &&
    !isFutures
  ) {
    const defenseTiers: Array<[string, number]> = [
      ['13', -0.13],
      ['10', -0.10],
      ['7', -0.07],
      ['3', -0.03],
    ];
    const tierDays = (w.defenseTierDays ??= {});
    const triggered = defenseTiers.find(
      ([key, thr]) => profitPct <= thr && (tierDays[key] === undefined || currentDay - tierDays[key] >= 3)
    );
    if (triggered) {
      const [tierKey] = triggered;
      let defenseRoom = Math.min(whaleCashRoom, Math.max(0, maxWhalePos - qty));
      if (defenseRoom > 0) {
        tierDays[tierKey] = currentDay;
        const sweepLevels = 2 + (rng.next() < 0.5 ? 1 : 0);
        for (let lvl = 0; lvl < sweepLevels && defenseRoom > 0; lvl++) {
          const curOb = market.getOrderBook(symbol);
          const bestAsk = curOb.asks[0];
          if (!bestAsk || bestAsk.price >= curOb.limitUp) break;
          const sweepQ = Math.min(bestAsk.visibleQuantity, defenseRoom, Math.max(2, Math.round(whaleCannonQty * 0.6)));
          if (sweepQ <= 0) break;
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, sweepQ, bot.traderTier);
          defenseRoom -= sweepQ;
        }
        const postOb = market.getOrderBook(symbol);
        const defBid1 = TickSystem.stepDown(postOb.lastPrice, false);
        const defBid2 = TickSystem.stepDown(defBid1, false);
        const wallPerLevel = Math.min(defenseRoom, Math.max(2, Math.round(whaleWallQty * 0.85)));
        if (wallPerLevel > 0) {
          if (TickSystem.isValidPrice(defBid1, postOb.limitUp, postOb.limitDown, false)) {
            await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', defBid1, wallPerLevel, false, whaleWallQty, bot.traderTier);
          }
          if (TickSystem.isValidPrice(defBid2, postOb.limitUp, postOb.limitDown, false)) {
            await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', defBid2, wallPerLevel, false, whaleWallQty, bot.traderTier);
          }
        }
      }
    }
  }

  // 2) 非出貨期持有獲利部位（>= +3%）時，於賣盤掛被動減碼單部分獲利了結（做空則於買盤被動回補）
  if (qty > 0 && profitPct >= 0.03 && w.phase !== 'DUMP' && rng.next() < 0.35) {
    if (TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      const partialTp = Math.min(qty, Math.max(2, Math.round(whaleWallQty * 0.45)));
      if (partialTp > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, partialTp, false, partialTp, bot.traderTier);
      }
    }
  } else if (qty < 0 && profitPct >= 0.03 && w.phase !== 'COVER' && rng.next() < 0.35) {
    if (TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      const partialCover = Math.min(Math.abs(qty), Math.max(2, Math.round(whaleWallQty * 0.45)));
      if (partialCover > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, partialCover, false, partialCover, bot.traderTier);
      }
    }
  }

  // =========================================================================
  // 階段 1：吸籌建倉期（漲幅超過開盤 3% / 5% 收買盤，區間內用 TWAP 慢慢買）
  // =========================================================================
  if (w.phase === 'ACCUMULATE') {
    const accTarget = Math.min(maxWhalePos, Math.max(0, w.targetLots ?? Math.round(maxWhalePos * 0.6)));
    const roomToTarget = Math.min(whaleCashRoom, Math.max(0, accTarget - qty));
    if (roomToTarget <= 0) return;

    if (changePct > maxOpenDrift || openChangePct > maxOpenDrift) {
      const deepBid = TickSystem.stepDown(bidAnchor, isFutures);
      if (TickSystem.isValidPrice(deepBid, ob.limitUp, ob.limitDown, isFutures) && rng.next() < 0.45 * valBuyFactor) {
        const passiveQ = Math.min(roomToTarget, Math.max(1, Math.round(whaleWallQty * 0.35)));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', deepBid, passiveQ, false, passiveQ, bot.traderTier);
      }
      return;
    }

    const twapBuyCap = getTwapCap(ctx, symbol, 'BUY');
    if (twapBuyCap <= 0) return;

    const foreignTargetBias =
      internalForeignTarget > 0
        ? ob.lastPrice < internalForeignTarget * 0.92
          ? 0.12
          : ob.lastPrice > internalForeignTarget * 1.02
            ? -0.15
            : 0
        : 0;
    const isSmallPosDipBuy = isDeepDipNoBadNews && qty < maxWhalePos * 0.30;
    const noBadNewsForDipAcc = !isFutures && newsBias > -0.25 && valBuyFactor >= 0.45;
    const dipThr1 = capTier === 'LARGE' ? -0.015 : capTier === 'MID' ? -0.025 : -0.03;
    const dipThr2 = capTier === 'LARGE' ? -0.03 : capTier === 'MID' ? -0.045 : -0.055;
    const intradayDipAccBoost =
      noBadNewsForDipAcc && changePct <= dipThr2
        ? 1.6
        : noBadNewsForDipAcc && changePct <= dipThr1
          ? 1.3
          : 1.0;
    const effectiveBias =
      w.bias + newsBias + regimeWave * 0.8 + fearDirectionBias * 0.5 + foreignTargetBias + (isSmallPosDipBuy ? 0.20 : 0);
    if (effectiveBias < -0.65 && ob.lastPrice > bandLow) return;

    const baseAccTakeProb = Math.min(
      0.75,
      (isForeignHf ? (hasNewsCatalyst ? 0.62 : 0.48) : 0.35) * whaleTakeNerf * valBuyFactor
    );
    const accTakeProb = Math.min(
      0.85,
      (isSmallPosDipBuy ? Math.min(0.82, baseAccTakeProb * 1.45) : baseAccTakeProb) * intradayDipAccBoost
    );
    const inAccCooldown = (w.accCooldownTicks ?? 0) > 0;
    if (inAccCooldown) {
      w.accCooldownTicks = (w.accCooldownTicks ?? 0) - 1;
    }

    if (!inAccCooldown && rng.next() < accTakeProb) {
      const bestAsk = ob.asks[0];
      if (bestAsk && bestAsk.price < ob.limitUp) {
        const fragTotal = Math.min(
          bestAsk.visibleQuantity,
          roomToTarget,
          twapBuyCap,
          Math.max(2, Math.round(whaleCannonQty * 0.446 * intradayDipAccBoost))
        );
        if (fragTotal > 0) {
          const fragMax = Math.max(2, Math.round(fragTotal * 0.45));
          let left = fragTotal;
          while (left > 0) {
            const sub = Math.min(left, fragMax);
            await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, sub, bot.traderTier);
            left -= sub;
          }
          w.accCooldownTicks = 2;
          const extraPassiveQty = Math.min(
            Math.max(0, roomToTarget - fragTotal),
            Math.max(1, Math.round(fragTotal * 0.5))
          );
          if (extraPassiveQty > 0 && TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures)) {
            await ctx.placeSplitBookOrders(
              bot.id,
              symbol,
              'BUY',
              bidAnchor,
              extraPassiveQty,
              false,
              extraPassiveQty,
              bot.traderTier
            );
          }
        }
      }
    } else if (TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      const dipWallBoost = Math.max(isSmallPosDipBuy ? 1.35 : 1.0, intradayDipAccBoost);
      const wallQty = Math.min(roomToTarget, twapBuyCap, Math.max(1, Math.round(whaleWallQty * 0.81 * dipWallBoost)));
      if (wallQty > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, wallQty, false, wallQty, bot.traderTier);
      }
    }
    return;
  }

  // =========================================================================
  // 階段 2：拉抬點火期（取消 TWAP 限制，全力掃單拉抬）
  // =========================================================================
  if (w.phase === 'PUMP') {
    const buyRoom = Math.min(whaleCashRoom, Math.max(0, maxWhalePos - qty));
    if (buyRoom <= 0) return;

    const baseTakeProb =
      (isForeignHf
        ? hasNewsCatalyst
          ? 0.34
          : changePct > 0.055
            ? 0.16
            : 0.24
        : capTier === 'LARGE'
          ? 0.14
          : changePct > 0.045
            ? 0.20
            : 0.28) * whaleTakeNerf;
    const isStrongBullNews = !isFutures && newsBias >= 0.35;
    const activeTakeProb = isStrongBullNews
      ? Math.min(0.90, Math.max(baseTakeProb * valBuyFactor, 0.72 * valBuyFactor))
      : Math.min(0.90, baseTakeProb * valBuyFactor);

    if (rng.next() < activeTakeProb) {
      if (isStrongBullNews) {
        // 大利多壓縮時間：依資金量與可用額度連掃賣盤（不寫死 3 檔），觸及漲停價時將剩餘額度一次掛漲停鎖單
        let burstLeft = Math.min(buyRoom, Math.round(whaleCannonQty * 2.2));
        for (let lvl = 0; lvl < 15 && burstLeft > 0; lvl++) {
          const curOb = market.getOrderBook(symbol);
          const bestAsk = curOb.asks[0];
          if (!bestAsk || bestAsk.price >= curOb.limitUp) break;
          const execQty = Math.min(bestAsk.visibleQuantity, burstLeft, whaleCannonQty);
          if (execQty <= 0) break;
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, execQty, bot.traderTier);
          burstLeft -= execQty;
        }
        if (burstLeft > 0) {
          const curOb = market.getOrderBook(symbol);
          const bestAsk = curOb.asks[0];
          if (!bestAsk || bestAsk.price >= curOb.limitUp) {
            while (burstLeft > 0) {
              const lockChunk = Math.min(499, burstLeft);
              await ctx.safeTakeOrder(bot.id, symbol, 'BUY', curOb.limitUp, lockChunk, bot.traderTier);
              burstLeft -= lockChunk;
            }
          }
        }
      } else {
        const bestAsk = ob.asks[0];
        if (bestAsk) {
          const execQty = Math.min(bestAsk.visibleQuantity, whaleCannonQty, buyRoom);
          if (execQty > 0) {
            await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, execQty, bot.traderTier);
          }
        } else if (!isFutures && ob.lastPrice >= ob.limitUp) {
          const limitUpQty = Math.min(whaleCannonQty, buyRoom);
          if (limitUpQty > 0) {
            await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.lastPrice, limitUpQty, bot.traderTier);
          }
        }
      }
    } else if (
      TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures) &&
      rng.next() < Math.min(1, 0.90 * valBuyFactor)
    ) {
      const wallQty = Math.min(Math.round(whaleWallQty * 1.4), buyRoom);
      if (wallQty > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, wallQty, false, whaleWallQty, bot.traderTier);
      }
    }
    return;
  }

  // =========================================================================
  // 階段 3：派發出貨／主動放空期（前期 TWAP 慢出慢空 -> 後期倒垃圾）
  // =========================================================================
  if (w.phase === 'DUMP') {
    const target = w.targetLots ?? 0;
    const maxSellableWithBorrow = Math.max(0, qty) + availBorrow;
    const sellRoom = Math.min(maxSellableWithBorrow, Math.max(0, qty - target));
    if (sellRoom <= 0) return;

    const isStrongBearNews = !isFutures && newsBias <= -0.55 && changePct > -0.088;
    const isLateDump = w.dumpStage === 'LATE' || isStrongBearNews;

    if (!isLateDump) {
      // 【前期】多單出貨與放空若跌幅超過開盤或昨收 3% / 5% 收手退回高檔掛單，避免殺過頭
      if (changePct < -maxOpenDrift || openChangePct < -maxOpenDrift) {
        const deepAsk = TickSystem.stepUp(askAnchor, isFutures);
        if (TickSystem.isValidPrice(deepAsk, ob.limitUp, ob.limitDown, isFutures) && rng.next() < 0.45) {
          const passiveShortQ = Math.min(sellRoom, Math.max(1, Math.round(whaleWallQty * 0.35)));
          await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', deepAsk, passiveShortQ, false, passiveShortQ, bot.traderTier);
        }
        return;
      }

      const twapSellCap = getTwapCap(ctx, symbol, 'SELL', false);
      if (twapSellCap <= 0) return;

      const rallyThr1 = capTier === 'LARGE' ? 0.02 : capTier === 'MID' ? 0.03 : 0.04;
      const rallyThr2 = capTier === 'LARGE' ? 0.04 : capTier === 'MID' ? 0.055 : 0.07;
      const rallyDumpBoost = !isFutures && changePct >= rallyThr2 ? 1.6 : !isFutures && changePct >= rallyThr1 ? 1.3 : 1.0;
      const dumpEarlyProb = Math.min(
        0.85,
        (isForeignHf ? (hasNewsCatalyst ? 0.62 : 0.48) : 0.35) * whaleTakeNerf * rallyDumpBoost
      );
      const inDumpCooldown = (w.dumpCooldownTicks ?? 0) > 0;
      if (inDumpCooldown) {
        w.dumpCooldownTicks = (w.dumpCooldownTicks ?? 0) - 1;
      }

      if (!inDumpCooldown && rng.next() < dumpEarlyProb && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
        const fragTotal = Math.min(
          ob.bids[0].visibleQuantity,
          sellRoom,
          twapSellCap,
          Math.max(2, Math.round(whaleCannonQty * 0.446 * rallyDumpBoost))
        );
        if (fragTotal > 0) {
          const fragMax = Math.max(2, Math.round(fragTotal * 0.45));
          let left = fragTotal;
          while (left > 0) {
            const sub = Math.min(left, fragMax);
            await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, sub, bot.traderTier);
            left -= sub;
          }
          w.dumpCooldownTicks = 2;
        }
      } else {
        const slowQty = Math.min(sellRoom, twapSellCap, Math.max(1, Math.round(whaleWallQty * 0.81 * rallyDumpBoost)));
        if (slowQty > 0 && TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, isFutures)) {
          await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, slowQty, false, slowQty, bot.traderTier);
        }
      }
    } else {
      // 【後期】倒垃圾（非重大利空且盤中已跌超 3% / 5% 時暫停砸盤改高掛觀望；重大利空 <= -0.55 才壓縮連殺並鎖跌停）
      if (!isStrongBearNews && (changePct < -maxOpenDrift || openChangePct < -maxOpenDrift)) {
        const deepAsk = TickSystem.stepUp(askAnchor, isFutures);
        if (TickSystem.isValidPrice(deepAsk, ob.limitUp, ob.limitDown, isFutures) && rng.next() < 0.45) {
          const waitAskQ = Math.min(sellRoom, Math.max(1, Math.round(whaleWallQty * 0.45)));
          await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', deepAsk, waitAskQ, false, waitAskQ, bot.traderTier);
        }
        return;
      }

      const inLateCooldown = (w.dumpCooldownTicks ?? 0) > 0;
      if (inLateCooldown) {
        w.dumpCooldownTicks = (w.dumpCooldownTicks ?? 0) - 1;
      }
      const baseDumpProb = Math.min(0.85, (isForeignHf ? 0.58 : 0.48) * whaleTakeNerf);
      const activeDumpProb = isStrongBearNews ? Math.min(0.90, Math.max(baseDumpProb, 0.72)) : baseDumpProb;

      if ((isStrongBearNews || !inLateCooldown) && rng.next() < activeDumpProb) {
        if (isStrongBearNews) {
          let burstLeft = Math.min(sellRoom, Math.round(whaleCannonQty * 1.6));
          for (let lvl = 0; lvl < 15 && burstLeft > 0; lvl++) {
            const curOb = market.getOrderBook(symbol);
            const bestBid = curOb.bids[0];
            if (!bestBid || bestBid.price <= curOb.limitDown) break;
            const execQty = Math.min(bestBid.visibleQuantity, burstLeft, whaleCannonQty);
            if (execQty <= 0) break;
            await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, execQty, bot.traderTier);
            burstLeft -= execQty;
          }
          if (burstLeft > 0) {
            const curOb = market.getOrderBook(symbol);
            const bestBid = curOb.bids[0];
            if (!bestBid || bestBid.price <= curOb.limitDown) {
              while (burstLeft > 0) {
                const lockChunk = Math.min(499, burstLeft);
                await ctx.safeTakeOrder(bot.id, symbol, 'SELL', curOb.limitDown, lockChunk, bot.traderTier);
                burstLeft -= lockChunk;
              }
            }
          }
        } else {
          const bestBid = ob.bids[0];
          if (!bestBid && !isFutures && ob.lastPrice <= ob.limitDown) {
            const limitDownQty = Math.min(sellRoom, whaleCannonQty);
            if (limitDownQty > 0) {
              await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.lastPrice, limitDownQty, bot.traderTier);
              w.dumpCooldownTicks = 1;
            }
          } else if (bestBid) {
            const dumpQty = Math.min(bestBid.visibleQuantity, sellRoom, Math.round(whaleCannonQty * 1.45));
            if (dumpQty > 0) {
              await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, dumpQty, bot.traderTier);
              w.dumpCooldownTicks = 1;
            }
          }
        }
      } else if (TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, isFutures)) {
        const wallDumpQty = Math.min(sellRoom, Math.round(whaleWallQty * 1.5));
        if (wallDumpQty > 0) {
          await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, wallDumpQty, false, whaleWallQty, bot.traderTier);
        }
      }
    }
    return;
  }

  // =========================================================================
  // 階段 4：空單回補期（COVER：買回空單至 0 張，獲利了結或低估值回補）
  // =========================================================================
  if (w.phase === 'COVER' && qty < 0) {
    const coverRoom = Math.abs(qty);
    const coverProb = Math.min(0.85, 0.35 * whaleTakeNerf * Math.max(0.8, valBuyFactor));

    if (rng.next() < coverProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      const takeCover = Math.min(ob.asks[0].visibleQuantity, coverRoom, Math.max(2, Math.round(whaleCannonQty * 0.85)));
      if (takeCover > 0) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, takeCover, bot.traderTier);
      }
    } else if (TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      const bidCover = Math.min(coverRoom, Math.max(2, Math.round(whaleWallQty * 0.9)));
      if (bidCover > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, bidCover, false, whaleWallQty, bot.traderTier);
      }
    }
  }
}

function buildIndexWeightBasket(
  market: LocalMarketAdapter,
  topN = 5
): { symbol: string; weight: number }[] {
  const candidates: { symbol: string; cap: number }[] = [];
  for (const inst of market.getSelectableInstruments()) {
    if (inst.isIndex || inst.isFutures) continue;
    if (market.isEtfSymbol(inst.symbol)) continue;
    const val = market.getStockValuation(inst.symbol);
    const ob = market.getOrderBook(inst.symbol);
    const px = ob.isSimulated && ob.simulatedPrice !== undefined ? ob.simulatedPrice : ob.lastPrice;
    const cap = (val?.fundamental.totalCapitalLots ?? 0) * px;
    if (cap > 0) candidates.push({ symbol: inst.symbol, cap });
  }
  candidates.sort((a, b) => b.cap - a.cap);
  const picked = candidates.slice(0, topN);
  const total = picked.reduce((sum, c) => sum + c.cap, 0);
  return total > 0 ? picked.map((c) => ({ symbol: c.symbol, weight: c.cap / total })) : [];
}

export async function executeIndexPairArbStrategy(
  ctx: StrategyContext,
  bot: BotProfile
): Promise<void> {
  const cfg = bot.pairArbConfig;
  if (!cfg) return;

  if (await protectFuturesMargin(ctx, bot, cfg.futuresSymbol)) {
    return;
  }

  const { market } = ctx;
  const futOb = market.getOrderBook(cfg.futuresSymbol);
  const futRef = market.getRefPrice(cfg.futuresSymbol);
  const indexQuote = market.getIndexQuote();

  if (futRef <= 0 || indexQuote.refPoints <= 0 || indexQuote.lastPoints <= 0) return;

  const spreadDiff = (futOb.lastPrice - indexQuote.lastPoints) / indexQuote.lastPoints;
  const openThreshold = cfg.triggerSpreadPct * 0.65;
  const unwindThreshold = openThreshold * 0.25;

  const acc = market.getAccountState(bot.id);
  const futPos = acc.positions[cfg.futuresSymbol]?.quantity ?? 0;

  const basket = buildIndexWeightBasket(market);

  if (Math.abs(spreadDiff) <= unwindThreshold && futPos !== 0) {
    const unwindFutLots = Math.min(Math.abs(futPos), Math.max(4, Math.round(10 * bot.aggression)));
    if (futPos > 0 && futOb.bids[0]) {
      await ctx.safeTakeOrder(
        bot.id,
        cfg.futuresSymbol,
        'SELL',
        futOb.bids[0].price,
        Math.min(futOb.bids[0].visibleQuantity, unwindFutLots),
        bot.traderTier
      );
    } else if (futPos < 0 && futOb.asks[0]) {
      await ctx.safeTakeOrder(
        bot.id,
        cfg.futuresSymbol,
        'BUY',
        futOb.asks[0].price,
        Math.min(futOb.asks[0].visibleQuantity, unwindFutLots),
        bot.traderTier
      );
    }

    for (const item of basket) {
      const sPos = acc.positions[item.symbol]?.quantity ?? 0;
      if (sPos === 0) continue;
      const sOb = market.getOrderBook(item.symbol);
      const targetUnwind = Math.max(1, Math.round(unwindFutLots * 2.2 * item.weight));
      if (sPos > 0 && sOb.bids[0]) {
        await ctx.safeTakeOrder(
          bot.id,
          item.symbol,
          'SELL',
          sOb.bids[0].price,
          Math.min(sOb.bids[0].visibleQuantity, sPos, targetUnwind),
          bot.traderTier
        );
      } else if (sPos < 0 && sOb.asks[0]) {
        await ctx.safeTakeOrder(
          bot.id,
          item.symbol,
          'BUY',
          sOb.asks[0].price,
          Math.min(sOb.asks[0].visibleQuantity, Math.abs(sPos), targetUnwind),
          bot.traderTier
        );
      }
    }
    return;
  }

  if (Math.abs(spreadDiff) < openThreshold) return;

  const maxFutLots = Math.round(1_500 * bot.aggression);
  const urgencyMult = Math.min(3.5, Math.max(1, Math.abs(spreadDiff) / openThreshold));
  const futLots = Math.max(4, Math.round(8 * urgencyMult * bot.aggression));
  const totalSpotLots = Math.max(10, Math.round(18 * urgencyMult * bot.aggression));

  if (Math.abs(futPos) >= maxFutLots) {
    ctx.recordDiag(cfg.futuresSymbol, bot.id, 'SKIP_POSITION_CAP');
    return;
  }

  if (spreadDiff > openThreshold && futPos > -maxFutLots) {
    const bestFutBid = futOb.bids[0];
    if (bestFutBid) {
      await ctx.safeTakeOrder(
        bot.id,
        cfg.futuresSymbol,
        'SELL',
        bestFutBid.price,
        Math.min(bestFutBid.visibleQuantity, futLots),
        bot.traderTier
      );
    }
    for (const item of basket) {
      const val = market.getStockValuation(item.symbol);
      const floatLots = val?.fundamental.floatLots ?? 200_000;
      const maxSpotLotsPerStock = Math.min(getAbsoluteFloatCap(floatLots), Math.round(4_500 * bot.aggression));
      const sPos = acc.positions[item.symbol]?.quantity ?? 0;
      const room = Math.max(0, maxSpotLotsPerStock - sPos);
      if (room <= 0) continue;
      const sOb = market.getOrderBook(item.symbol);
      const qty = Math.min(room, Math.max(1, Math.round(totalSpotLots * item.weight)));
      if (sOb.asks[0] && sOb.asks[0].price < sOb.limitUp && qty > 0) {
        await ctx.safeTakeOrder(
          bot.id,
          item.symbol,
          'BUY',
          sOb.asks[0].price,
          Math.min(sOb.asks[0].visibleQuantity, qty),
          bot.traderTier
        );
      }
    }
  } else if (spreadDiff < -openThreshold && futPos < maxFutLots) {
    const bestFutAsk = futOb.asks[0];
    if (bestFutAsk) {
      await ctx.safeTakeOrder(
        bot.id,
        cfg.futuresSymbol,
        'BUY',
        bestFutAsk.price,
        Math.min(bestFutAsk.visibleQuantity, futLots),
        bot.traderTier
      );
    }
    for (const item of basket) {
      const val = market.getStockValuation(item.symbol);
      const floatLots = val?.fundamental.floatLots ?? 200_000;
      const maxSpotLotsPerStock = Math.min(getAbsoluteFloatCap(floatLots), Math.round(4_500 * bot.aggression));
      const sPos = acc.positions[item.symbol]?.quantity ?? 0;
      if (sPos <= -maxSpotLotsPerStock) continue;
      const sOb = market.getOrderBook(item.symbol);
      const qty = Math.max(1, Math.round(totalSpotLots * item.weight));
      if (sOb.bids[0] && sOb.bids[0].price > sOb.limitDown) {
        await ctx.safeTakeOrder(
          bot.id,
          item.symbol,
          'SELL',
          sOb.bids[0].price,
          Math.min(sOb.bids[0].visibleQuantity, qty),
          bot.traderTier
        );
      }
    }
  }
}

export async function executeRetailSwarmStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  vwap: number,
  recentTrades: ReturnType<LocalMarketAdapter['getRecentTrades']>,
  indexDrift: number,
  newsBias: number,
  _liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  const isFutures = market.isFuturesSymbol(symbol);

  if (isFutures && (await protectFuturesMargin(ctx, bot, symbol))) {
    return;
  }

  const ob = market.getOrderBook(symbol);
  const tick = ob.tickSize ?? TickSystem.getTickSize(ob.lastPrice, isFutures);
  const capTier = market.getStockCapTier(symbol);
  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const inv = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  let pnlPct = inv !== 0 ? ((ob.lastPrice - avg) / avg) * Math.sign(inv) : 0;

  const maxRetailPos = getRetailMaxLots(capTier, floatLots, isFutures);
  const buyRoom = Math.max(0, maxRetailPos - inv);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const sentiment = market.getMarketSentiment();
  const isPanic = sentiment.fearIndex >= 68;
  const isFomo = sentiment.fearIndex <= 24;
  let changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  if (market.getEtfInfo(symbol)?.leverage === 3) {
    pnlPct *= 1 / 1.5;
    changePct *= 1 / 1.5;
  }
  const style = bot.retailStyle ?? 'MIXED';
  const isDip = style === 'DIP';
  const isMomentum = style === 'MOMENTUM';

  const tickBudget = calcTickVolumeBudget(
    symbol,
    floatLots,
    isFutures,
    newsBias,
    changePct,
    sentiment.fearIndex
  );
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const changeTierMult = getRetailChangeTierMult(capTier, changePct);
  const expectedPerTick = Math.max(
    0.01,
    tickBudget * 0.85 * (isPanic || isFomo ? 1.2 : 1) * capWeight * changeTierMult
  );
  const fireProb = Math.min(0.95, expectedPerTick);
  const clipQty = Math.max(1, Math.round(expectedPerTick / fireProb));
  const drawClip = (mult = 1): number =>
    Math.max(1, Math.round(clipQty * mult * (0.6 + rng.next() * 0.8)));

  const retailMicroTake = drawClip();
  const retailQueueQty = drawClip(1.2);

  const isAtCap = Math.abs(inv) >= maxRetailPos;
  const isLowBuyingPower = acc.buyingPower < 50_000_000;
  if (isAtCap || isLowBuyingPower) {
    ctx.recordDiag(symbol, bot.id, isAtCap ? 'SKIP_POSITION_CAP' : 'SKIP_NO_BUYING_POWER');
    if (inv !== 0) {
      const closeSide = inv > 0 ? 'SELL' : 'BUY';
      const bestOpp = closeSide === 'BUY' ? ob.asks[0] : ob.bids[0];
      if (bestOpp) {
        const qty = Math.min(Math.abs(inv), bestOpp.visibleQuantity, retailMicroTake);
        await sendRetailFragments(ctx, bot, symbol, closeSide, bestOpp.price, qty);
      }
    }
    return;
  }

  if (rng.next() > fireProb) {
    return;
  }

  if (isMomentum && !isFutures && (ob.lastPrice >= ob.limitUp || ob.lastPrice <= ob.limitDown)) {
    const atUp = ob.lastPrice >= ob.limitUp;
    const qty = retailMicroTake;
    if (atUp && buyRoom > 0) {
      const afford = Math.floor(acc.buyingPower / (ob.limitUp * 1000));
      const n = Math.min(qty, buyRoom, Math.max(0, afford));
      if (n > 0) await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.limitUp, n, bot.traderTier);
    } else if (!atUp && inv > 0) {
      const n = Math.min(qty, inv);
      if (n > 0) await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.limitDown, n, bot.traderTier);
    }
  }

  const baseAskStart = TickSystem.stepUp(ob.lastPrice, isFutures, tick);
  const baseBidStart = TickSystem.stepDown(ob.lastPrice, isFutures, tick);

  if (inv > 0) {
    const takeSmallProfit = isMomentum
      ? false
      : pnlPct >= (isDip ? 0.01 : 0.008) || changePct >= (isDip ? 0.015 : 0.012);
    const breakevenExit = !isDip && !isMomentum && pnlPct >= -0.003 && pnlPct <= 0.004 && ob.lastPrice < vwap;
    const stopLossExit = isDip
      ? newsBias <= -0.55 || pnlPct <= -0.10
      : pnlPct <= -0.022 || (changePct <= -0.015 && ob.lastPrice < vwap);

    if ((takeSmallProfit || breakevenExit || stopLossExit) && rng.next() < (isDip ? 0.75 : 0.65)) {
      const sellQty = Math.min(inv, retailQueueQty);
      const directSmashProb = stopLossExit ? 0.55 : 0.40;
      if (rng.next() < directSmashProb && ob.bids[0] && ob.bids[0].price >= ob.limitDown) {
        await sendRetailFragments(
          ctx,
          bot,
          symbol,
          'SELL',
          ob.bids[0].price,
          Math.min(ob.bids[0].visibleQuantity, Math.min(inv, retailMicroTake))
        );
      } else if (TickSystem.isValidPrice(baseAskStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', baseAskStart, sellQty, false, sellQty, bot.traderTier);
      }
      return;
    }
  } else if (inv < 0 && (changePct < -0.015 || pnlPct > 0.015) && rng.next() < 0.5) {
    const coverQty = Math.min(Math.abs(inv), retailQueueQty);
    if (rng.next() < 0.4 && ob.asks[0]) {
      await sendRetailFragments(ctx, bot, symbol, 'BUY', ob.asks[0].price, Math.min(ob.asks[0].visibleQuantity, retailMicroTake));
    } else if (TickSystem.isValidPrice(baseBidStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', baseBidStart, coverQty, false, coverQty, bot.traderTier);
    }
    return;
  }

  const availBorrow = isFutures ? 999_999 : market.getStockBorrowStatus(symbol).availableBorrowLots;
  const maxSellableLots = isFutures ? maxRetailPos : Math.max(0, inv) + availBorrow;
  const canSell = maxSellableLots > 0 && inv > -maxRetailPos;

  const last5 = recentTrades.slice(-5);
  let momentum = 0;
  for (const t of last5) {
    if (t.aggressorSide === 'BUY') momentum += 1;
    else if (t.aggressorSide === 'SELL') momentum -= 1;
  }

  const bullMood = isDip
    ? (changePct <= -0.012 || (ob.lastPrice < vwap && changePct <= 0) || indexDrift < -0.02) &&
      buyRoom > 0
    : isMomentum
      ? (changePct > 0.01 || indexDrift > 0.02 || newsBias > 0.2) && buyRoom > 0
      : (isFomo && changePct < 0.045) ||
        (ob.lastPrice > vwap && momentum >= 1 && changePct < 0.045) ||
        (changePct > 0.015 && changePct < 0.045) ||
        indexDrift > 0.02 ||
        newsBias > 0.2;
  const bearMood = isDip
    ? false
    : isMomentum
      ? changePct < -0.025 || (changePct < -0.015 && momentum <= -1) || (isPanic && changePct < -0.01)
      : (isPanic && changePct > -0.045) ||
        (ob.lastPrice < vwap && momentum <= -1 && changePct > -0.045) ||
        (changePct < -0.012 && changePct > -0.045) ||
        indexDrift < -0.02 ||
        newsBias < -0.2;

  if (ob.lastPrice >= ob.limitUp && ob.asks.length === 0 && buyRoom > 0 && rng.next() < Math.min(1, valBuyFactor)) {
    let p = TickSystem.stepDown(ob.limitUp, isFutures, tick);
    for (let i = 0; i < 5; i++) {
      if (TickSystem.isValidPrice(p, ob.limitUp, ob.limitDown, isFutures, tick)) {
        const q = Math.min(5, buyRoom, retailQueueQty + (i === 0 ? 1 : 0));
        if (q > 0) {
          await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', p, q, false, q, bot.traderTier);
        }
      }
      p = TickSystem.stepDown(p, isFutures, tick);
    }
    return;
  }

  if (bearMood && canSell) {
    const takeProb = isMomentum ? 0.82 : isPanic ? 0.75 : 0.55;
    if (rng.next() < takeProb) {
      const bestBid = ob.bids[0];
      if (bestBid && bestBid.price >= ob.limitDown) {
        const qty = Math.min(bestBid.visibleQuantity, retailMicroTake, maxSellableLots);
        if (qty > 0) {
          await sendRetailFragments(ctx, bot, symbol, 'SELL', bestBid.price, qty);
        }
      }
    }
    let askP = baseAskStart;
    for (let lvl = 1; lvl <= 4; lvl++) {
      if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, isFutures, tick)) {
        const q = Math.min(lvl <= 2 ? retailQueueQty : 1, maxSellableLots);
        if (q > 0) {
          await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, q, false, q, bot.traderTier);
        }
      }
      askP = TickSystem.stepUp(askP, isFutures, tick);
    }
    return;
  }

  if (bullMood && buyRoom > 0) {
    const fomoBoost = isMomentum && changePct > 0.05;
    const deepDipBoost = isDip && changePct <= -0.03;
    const baseBuyTakeProb = fomoBoost ? 0.92 : deepDipBoost ? 0.82 : 0.55;
    const buyTakeProb = isMomentum ? baseBuyTakeProb : Math.min(0.95, baseBuyTakeProb * valBuyFactor);
    const sizeMult = fomoBoost ? 2 : 1;

    if (rng.next() < buyTakeProb) {
      const bestAsk = ob.asks[0];
      if (bestAsk && bestAsk.price <= ob.limitUp) {
        const qty = Math.min(bestAsk.visibleQuantity, buyRoom, retailMicroTake * sizeMult);
        if (qty > 0) {
          await sendRetailFragments(ctx, bot, symbol, 'BUY', bestAsk.price, qty);
        }
      }
    }
    if (isMomentum || rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
      let bidP = baseBidStart;
      for (let lvl = 1; lvl <= 4; lvl++) {
        if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, isFutures, tick)) {
          const q = Math.min(buyRoom, (lvl <= 2 ? retailQueueQty : 1) * sizeMult);
          if (q > 0) {
            await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier);
          }
        }
        bidP = TickSystem.stepDown(bidP, isFutures, tick);
      }
    }
    return;
  }

  if (buyRoom > 0 && TickSystem.isValidPrice(baseBidStart, ob.limitUp, ob.limitDown, isFutures, tick) && rng.next() < Math.min(1, 0.85 * valBuyFactor)) {
    await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', baseBidStart, Math.min(buyRoom, retailQueueQty), false, retailQueueQty, bot.traderTier);
  }
  if (canSell && TickSystem.isValidPrice(baseAskStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
    const askQ = Math.min(retailQueueQty, maxSellableLots);
    if (askQ > 0) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', baseAskStart, askQ, false, askQ, bot.traderTier);
    }
  }

  const activeFireProb = capTier === 'SMALL' ? 0.92 : 0.85;
  if (rng.next() < activeFireProb) {
    let wantSell: boolean;
    if (isDip) {
      wantSell = canSell && inv > 0 && (pnlPct > 0.015 || changePct > 0.02) && rng.next() < 0.45;
    } else if (isMomentum) {
      wantSell = canSell && (changePct < -0.02 || (inv > 0 && pnlPct < -0.02));
    } else {
      const sellBias = inv > 0 ? 0.54 : 0.46;
      wantSell = canSell && rng.next() < sellBias - newsBias * 0.15;
    }
    if (wantSell) {
      const bestBid = ob.bids[0];
      if (bestBid) {
        const qty = Math.min(bestBid.visibleQuantity, retailMicroTake, maxSellableLots);
        if (qty > 0) {
          await sendRetailFragments(ctx, bot, symbol, 'SELL', bestBid.price, qty);
        }
      }
    } else if (buyRoom > 0 && rng.next() < Math.min(1, valBuyFactor)) {
      const bestAsk = ob.asks[0];
      if (bestAsk) {
        const qty = Math.min(bestAsk.visibleQuantity, buyRoom, retailMicroTake);
        if (qty > 0) {
          await sendRetailFragments(ctx, bot, symbol, 'BUY', bestAsk.price, qty);
        }
      }
    }
  }
}

export async function executeRetailMobStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol)) return;
  const session = market.getGameClock().session;
  if (session === 'CLOSED') return;
  const inAuction = session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  if (inAuction && market.isEtfSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  const tick = ob.tickSize ?? TickSystem.getTickSize(ob.lastPrice, false);
  if (ob.lastPrice <= 0) return;
  const acc = market.getAccountState(bot.id);
  const inv = acc.positions[symbol]?.quantity ?? 0;
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLong = Math.min(absFloatCap, Math.max(400, Math.round(floatLots * 0.13)));
  const maxShort = Math.max(50, Math.round(maxLong * 0.1));
  const buyRoom = Math.max(0, maxLong - inv);
  const valBuyFactor = calcValuationBuyProbFactor(market, symbol);

  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sentiment = market.getMarketSentiment();
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, 0, 0, sentiment.fearIndex);
  const expectedPerTick = Math.max(0.01, tickBudget * 0.6 * capWeight);
  const takeQty = Math.max(1, Math.round(expectedPerTick));
  const takeProb = Math.min(0.9, expectedPerTick / takeQty);
  const drawTakeQty = (): number => Math.max(1, Math.round(takeQty * (0.6 + rng.next() * 0.8)));

  const levels = capTier === 'LARGE' ? 8 : 6;
  const minBase = capTier === 'LARGE' ? 20 : capTier === 'MID' ? 18 : 8;
  const mobWallMult = capTier === 'LARGE' ? 10.14 : 7.8;
  const mobWallCap = capTier === 'LARGE' ? 1105 : 850;
  const baseQty = Math.max(
    minBase,
    Math.min(mobWallCap, Math.round(tickBudget * mobWallMult * (inAuction ? 0.35 : 1)))
  );
  const sliceQty = Math.max(
    capTier === 'LARGE' ? 140 : 60,
    Math.round((capTier === 'LARGE' ? 200 : 110) * Math.max(0.5, liqScale) * (0.85 + rng.next() * 0.35))
  );

  const refPrice = market.getRefPrice(symbol);
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const newsBias = market.getStockValuation(symbol)?.news.momentumBias ?? 0;
  const drawdownFromHigh = ctx.getDrawdownFromHigh(symbol, ob.lastPrice);
  const intradayDropThr = capTier === 'LARGE' ? -0.03 : capTier === 'MID' ? -0.04 : -0.055;
  const catchKnifeTier =
    changePct < intradayDropThr && newsBias >= -0.65
      ? drawdownFromHigh > 0.17
        ? 3
        : drawdownFromHigh > 0.12
          ? 2
          : drawdownFromHigh > 0.07
            ? 1
            : 0
      : 0;
  const catchKnifeMult = catchKnifeTier === 3 ? 5 : catchKnifeTier === 2 ? 4 : catchKnifeTier === 1 ? 3 : 1;
  const catchKnifeWallMult = catchKnifeTier === 3 ? 3.0 : catchKnifeTier === 2 ? 2.4 : catchKnifeTier === 1 ? 1.8 : 1;
  const catchKnifeProbMult = catchKnifeTier === 3 ? 1.7 : catchKnifeTier === 2 ? 1.5 : catchKnifeTier === 1 ? 1.3 : 1;
  const catchKnifeBuyProb = catchKnifeTier === 3 ? 0.8 : catchKnifeTier === 2 ? 0.7 : catchKnifeTier === 1 ? 0.6 : 0.5;
  const activeTakeProb = Math.min(0.95, takeProb * catchKnifeProbMult);
  const dipSupport = changePct < -0.01 ? Math.min(0.65, Math.abs(changePct) * 12) : 0;
  const rallyTrim = changePct > 0.015 ? Math.min(0.55, changePct * 8) : 0;
  const valBidScale = Math.max(0.25, Math.min(1.0, 0.85 * valBuyFactor));
  const bidMult = Math.max(0.45, Math.min(1.85, (1.0 + dipSupport - rallyTrim * 0.5) * valBidScale)) * catchKnifeWallMult;
  const askMult = Math.max(0.55, Math.min(1.85, 1.0 - dipSupport * 0.8 + rallyTrim));

  const srLevels = ctx.getSupportResistanceLevels(symbol);
  let bidP = TickSystem.stepDown(ob.lastPrice, false, tick);
  let askP = TickSystem.stepUp(ob.lastPrice, false, tick);

  for (let i = 0; i < levels; i++) {
    const stepFactor = i === 0 ? 1.0 : i <= 3 ? 1.25 : 1.55;
    const baseLevelQty = Math.max(2, Math.round(baseQty * stepFactor));
    if (buyRoom > 0 && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false, tick)) {
      const srMult = getSupportResistanceWallMult(bidP, srLevels);
      const bq = Math.min(buyRoom, Math.max(2, Math.round(baseLevelQty * bidMult * srMult)));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, bq, true, sliceQty, bot.traderTier, !inAuction, true);
    }
    if (inv > -maxShort && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false, tick)) {
      const srMult = getSupportResistanceWallMult(askP, srLevels);
      const sq = Math.max(2, Math.round(baseLevelQty * askMult * srMult));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, sq, true, sliceQty, bot.traderTier, !inAuction, true);
    }
    bidP = TickSystem.stepDown(bidP, false, tick);
    askP = TickSystem.stepUp(askP, false, tick);
  }

  if (inAuction) return;

  const extremePanicSell = sentiment.fearIndex > 80 && inv > 0;
  for (let k = 0; k < 2; k++) {
    if (rng.next() >= activeTakeProb) continue;
    const wantBuy = extremePanicSell
      ? rng.next() < 0.30
      : inv <= 0
        ? true
        : rng.next() < catchKnifeBuyProb;
    const best = wantBuy ? ob.asks[0] : ob.bids[0];
    if (!best || best.price <= 0) continue;
    if (wantBuy) {
      if (buyRoom <= 0 || rng.next() > Math.min(1, valBuyFactor)) continue;
      const afford = Math.floor(acc.buyingPower / (best.price * 1000));
      const qty = Math.min(drawTakeQty() * catchKnifeMult, buyRoom, Math.max(0, afford));
      if (qty > 0) await sendRetailFragments(ctx, bot, symbol, 'BUY', best.price, qty);
    } else {
      if (inv <= 0) continue;
      const panicSellQty = extremePanicSell ? Math.round(drawTakeQty() * 1.5) : drawTakeQty();
      const qty = Math.min(panicSellQty, inv);
      if (qty > 0) await sendRetailFragments(ctx, bot, symbol, 'SELL', best.price, qty);
    }
  }
}

/**
 * 外資量化技術與恐慌策略：僅依據技術面（漲跌幅、VWAP 乖離、量能與短線動能）與恐慌指數交易，不看消息面與基本面估值。
 */
export async function executeForeignTechFearStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  vwap: number,
  recentTrades: ReturnType<LocalMarketAdapter['getRecentTrades']>,
  liqScale: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return;
  const session = market.getGameClock().session;
  if (session === 'CLOSED') return;
  const inAuction = session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  if (inAuction && market.isEtfSymbol(symbol)) return;

  const ob = market.getOrderBook(symbol);
  if (ob.lastPrice <= 0) return;

  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const weightScale = Math.max(0.3, bot.aggression * sectorMult * capWeight);

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const inv = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  const pnlPct = inv !== 0 ? ((ob.lastPrice - avg) / avg) * Math.sign(inv) : 0;

  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxLongLots = Math.min(
    absFloatCap,
    Math.max(250, Math.round(market.getInstMaxLots(symbol) * weightScale * 0.9))
  );
  const maxShortLots = Math.max(50, Math.round(maxLongLots * 0.25));
  const buyRoom = Math.max(0, maxLongLots - inv);

  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const vwapSpread = vwap > 0 ? (ob.lastPrice - vwap) / vwap : 0;
  const sentiment = market.getMarketSentiment();
  const fear = sentiment.fearIndex;
  const newsBias = market.getStockValuation(symbol)?.news.momentumBias ?? 0;
  const sr = ctx.getSupportResistanceLevels(symbol);
  let maScoreAdj = 0;
  if (sr.ma20 !== null && sr.ma60 !== null) {
    if (ob.lastPrice > sr.ma20 && sr.ma20 > sr.ma60) maScoreAdj = 0.35;
    else if (ob.lastPrice < sr.ma20 && sr.ma20 < sr.ma60) maScoreAdj = -0.35;
  } else if (sr.ma20 !== null) {
    maScoreAdj = ob.lastPrice >= sr.ma20 ? 0.2 : -0.2;
  }

  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, 0, changePct, fear);
  let recentAvgVol = 0;
  let buyVolSum = 0;
  let sellVolSum = 0;
  for (const t of recentTrades) {
    recentAvgVol += t.quantity;
    if (t.aggressorSide === 'BUY') buyVolSum += t.quantity;
    else if (t.aggressorSide === 'SELL') sellVolSum += t.quantity;
  }
  recentAvgVol = recentTrades.length > 0 ? recentAvgVol / recentTrades.length : tickBudget;
  const volumeRatio = recentAvgVol / Math.max(1, tickBudget * 0.45);
  const netFlowDirection =
    buyVolSum + sellVolSum > 0 ? (buyVolSum - sellVolSum) / (buyVolSum + sellVolSum) : 0;

  const oldestPx = recentTrades.length >= 2 ? recentTrades[0].price : ob.lastPrice;
  const latestPx = recentTrades.length >= 2 ? recentTrades[recentTrades.length - 1].price : ob.lastPrice;
  const shortMom = oldestPx > 0 ? (latestPx - oldestPx) / oldestPx : 0;

  const techScore =
    changePct * 10 +
    vwapSpread * 16 +
    shortMom * 18 +
    netFlowDirection * (volumeRatio >= 1.3 ? 0.55 : 0.3) +
    maScoreAdj;

  const baseLot = Math.max(
    capTier === 'LARGE' ? 4 : capTier === 'MID' ? 2 : 1,
    Math.min(120, Math.round(tickBudget * (capTier === 'LARGE' ? 0.6 : 0.45) * weightScale))
  );
  const sliceQty = Math.max(12, Math.round(35 * Math.max(0.5, liqScale) * (0.85 + rng.next() * 0.35)));
  const execQty = Math.max(1, Math.round(baseLot * (0.7 + rng.next() * 0.5)));

  const dailyNetCap = Math.max(0, (acc.equity + (acc.creditLimit ?? 0)) * bot.leverage * 0.2);
  const dailyNetAmount = market.getAccountDailyNetAmount(bot.id);
  const chaseCap = newsBias >= 0.35 ? 1.0 : 0.065;
  const avoidKnifeOnSevereBear = newsBias <= -0.50;
  const canNetBuy = !avoidKnifeOnSevereBear && dailyNetAmount < dailyNetCap && changePct < chaseCap;
  const canNetSell = dailyNetAmount > -dailyNetCap && changePct > -chaseCap;

  // 0) 全恐慌區間共通保險絲：重大個股利空（<= -0.55）或單筆多單虧損逾 6% 時優先減碼風控
  if (!inAuction && inv > 0 && (newsBias <= -0.55 || pnlPct <= -0.06) && rng.next() < 0.38) {
    const bestBid = ob.bids[0];
    if (bestBid && bestBid.price > ob.limitDown) {
      await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, Math.min(inv, execQty), bot.traderTier);
    }
    return;
  }

  // 1) 高恐慌區間（fear > 65）：技術破位優先避險減碼，極端恐慌（>= 80）止跌時搶技術反彈
  if (!inAuction && fear > 65) {
    if (inv > 0 && (techScore < -0.25 || pnlPct < -0.04) && rng.next() < 0.35) {
      const bestBid = ob.bids[0];
      if (bestBid && bestBid.price > ob.limitDown) {
        await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, Math.min(inv, execQty), bot.traderTier);
      }
      return;
    }
    if (inv < 0 && (fear > 78 || techScore > 0.15) && rng.next() < 0.40) {
      const bestAsk = ob.asks[0];
      if (bestAsk && bestAsk.price < ob.limitUp) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, Math.min(Math.abs(inv), execQty), bot.traderTier);
      }
      return;
    }
    if (fear >= 80 && vwapSpread < -0.018 && (netFlowDirection > 0.05 || shortMom > 0.002) && buyRoom > 0 && canNetBuy) {
      if (rng.next() < 0.25 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(buyRoom, execQty), bot.traderTier);
        return;
      }
    }
    if (fear <= 76 && techScore < -0.55 && inv > -maxShortLots && canNetSell) {
      if (rng.next() < 0.22 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
        await ctx.safeTakeOrder(
          bot.id,
          symbol,
          'SELL',
          ob.bids[0].price,
          Math.min(maxShortLots + inv, execQty),
          bot.traderTier
        );
        return;
      }
    }
  } else if (!inAuction && fear < 45) {
    // 2) 低恐慌區間（fear < 45）：順技術面動能追價偏多操作
    if (techScore > 0.38 && buyRoom > 0 && canNetBuy && acc.buyingPower > 100_000_000) {
      if (rng.next() < 0.30 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(buyRoom, execQty), bot.traderTier);
        return;
      }
      const bidP = TickSystem.stepDown(ob.lastPrice, false);
      if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, Math.min(buyRoom, execQty), false, sliceQty, bot.traderTier);
      }
      return;
    }
    if (techScore < -0.45 && inv > 0 && rng.next() < 0.28 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, Math.min(inv, execQty), bot.traderTier);
      return;
    }
  } else if (!inAuction) {
    // 3) 中性恐慌區間（45 <= fear <= 65）：VWAP 乖離波段＋放量突破順勢
    if (vwapSpread < -0.012 && (netFlowDirection > -0.1 || shortMom >= 0) && buyRoom > 0 && canNetBuy) {
      if (rng.next() < 0.25 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(buyRoom, execQty), bot.traderTier);
        return;
      }
    } else if (vwapSpread > 0.015 && (netFlowDirection < 0.1 || shortMom <= 0) && inv > 0) {
      if (rng.next() < 0.25 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
        await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, Math.min(inv, execQty), bot.traderTier);
        return;
      }
    } else if (volumeRatio >= 1.35 && Math.abs(techScore) > 0.55) {
      if (techScore > 0 && buyRoom > 0 && canNetBuy && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        if (rng.next() < 0.25) {
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(buyRoom, execQty), bot.traderTier);
        }
        return;
      }
      if (techScore < 0 && inv > 0 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
        if (rng.next() < 0.25) {
          await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, Math.min(inv, execQty), bot.traderTier);
        }
        return;
      }
    }
  }

  // 未觸發主動交易時（或試撮期間），依技術傾向在近價位掛 2 檔輕量限價單
  if (inAuction || rng.next() < 0.20) {
    let bidP = TickSystem.stepDown(ob.lastPrice, false);
    let askP = TickSystem.stepUp(ob.lastPrice, false);
    const techBias = Math.max(0.5, Math.min(1.6, 1.0 + techScore * 0.25));
    for (let i = 0; i < 2; i++) {
      if (buyRoom > 0 && canNetBuy && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
        const bq = Math.min(buyRoom, Math.max(2, Math.round(baseLot * 0.45 * techBias)));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, bq, true, sliceQty, bot.traderTier, !inAuction);
      }
      if (inv > -maxShortLots && canNetSell && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
        const sq = Math.max(2, Math.round((baseLot * 0.45) / techBias));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, sq, true, sliceQty, bot.traderTier, !inAuction);
      }
      bidP = TickSystem.stepDown(bidP, false);
      askP = TickSystem.stepUp(askP, false);
    }
  }
}

/**
 * 星瞳雙子量化α基金策略：
 * - 低吸均值回歸：無毀滅性利空時，於低估／月季線支撐／市場恐慌錯殺時分批低吸
 * - 逢高鎖利與風控：達停利或明顯溢價時分批了結；遇重大利空或深虧非錯殺時停損控管
 */
export async function executeGeminiAlphaQuantStrategy(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  refPrice: number,
  newsBias: number,
  floatLots: number
): Promise<void> {
  const { market, rng } = ctx;
  if (market.isFuturesSymbol(symbol) || market.isEtfSymbol(symbol)) return;
  if (market.getGameClock().session !== 'TRADING') return;

  const ob = market.getOrderBook(symbol);
  if (ob.lastPrice <= 0) return;

  const val = market.getStockValuation(symbol);
  if (!val) return;

  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, false);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;
  if (scale < 0.15) return;

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  const pnlPct = qty > 0 && avg > 0 ? (ob.lastPrice - avg) / avg : 0;

  const sentiment = market.getMarketSentiment();
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);
  const absFloatCap = getAbsoluteFloatCap(floatLots);
  const maxPos = Math.min(absFloatCap, Math.max(200, Math.min(18_000, Math.round(floatLots * 0.04 * scale))));
  const shotQty = Math.min(499, Math.max(2, Math.round(tickBudget * (1.2 + rng.next() * 0.9) * scale)));

  const effectiveFair = val.effectiveFairValue;
  const bandLow = val.fairValueLow;
  const sr = ctx.getSupportResistanceLevels(symbol);
  const bidAnchor = TickSystem.stepDown(ob.lastPrice, false);
  const askAnchor = TickSystem.stepUp(ob.lastPrice, false);

  // 1) 風控出場：重大利空或單筆虧損逾 12% 且估值不再便宜
  if (qty > 0 && (newsBias <= -0.50 || (pnlPct <= -0.12 && ob.lastPrice > bandLow * 0.95))) {
    const exitQty = Math.min(qty, shotQty);
    if (rng.next() < 0.55 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, Math.min(exitQty, ob.bids[0].visibleQuantity), bot.traderTier);
    } else if (TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, exitQty, false, exitQty, bot.traderTier);
    }
    return;
  }

  // 2) 逢高獲利了結：達停利目標或明顯溢價
  const tpTarget = newsBias >= 0.35 ? 0.11 : 0.06;
  if (qty > 0 && (pnlPct >= tpTarget || (ob.lastPrice >= effectiveFair * 1.08 && pnlPct >= 0.02))) {
    const tpQty = Math.min(qty, shotQty);
    if (rng.next() < 0.45 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.bids[0].price, Math.min(tpQty, ob.bids[0].visibleQuantity), bot.traderTier);
    } else if (TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, tpQty, false, tpQty, bot.traderTier);
    }
    return;
  }

  // 3) 均值回歸與恐慌錯殺低吸
  const buyRoom = Math.max(0, maxPos - qty);
  if (buyRoom <= 0 || newsBias <= -0.45 || acc.buyingPower <= 30_000_000) return;

  const belowFair = ob.lastPrice <= effectiveFair * 0.94;
  const atMaSupport =
    (sr.ma20 !== null && ob.lastPrice <= sr.ma20 * 0.96) ||
    (sr.ma60 !== null && ob.lastPrice <= sr.ma60 * 0.98);
  const panicDiscount = sentiment.fearIndex >= 62 && ob.lastPrice <= effectiveFair * 1.01;

  if (belowFair || atMaSupport || panicDiscount) {
    const valBuyFactor = calcValuationBuyProbFactor(market, symbol);
    const buyProb = Math.min(0.75, (belowFair && atMaSupport ? 0.52 : 0.34) * valBuyFactor);
    const buyQty = Math.min(buyRoom, shotQty);
    if (rng.next() < buyProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(buyQty, ob.asks[0].visibleQuantity), bot.traderTier);
    } else if (rng.next() < 0.55 && TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, buyQty, false, buyQty, bot.traderTier);
    }
  }
}
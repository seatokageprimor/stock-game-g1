import type { LocalMarketAdapter } from '../core/LocalMarketAdapter';
import type { Rng } from '../core/Rng';
import { TickSystem } from '../core/TickSystem';
import type { CapTier, OrderSide, TraderTier } from '../types/market';
import type { BotProfile } from './bots.config';

export type WhalePhase = 'ACCUMULATE' | 'PUMP' | 'DUMP' | 'COOLDOWN';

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
  | 'HARD_STOP_ALL'
  | 'HARD_STOP_HALF'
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
  /** 當天開盤前持有的隔日衝部位，用來算「慢慢倒」的進度。 */
  overnightInitialQty?: number;
  /** 硬停損減半後留下的部位張數（絕對值）；部位歸零或重新加碼才會再觸發。 */
  hardStopHalfQty?: number;
  /** 單一個股冷卻：出清後到這個交易日（含之前）都不再進場。 */
  cooldownUntilDay?: number;
  /** 上一個 tick 的部位張數，用來判斷「這一檔剛出清」。 */
  lastQty?: number;
  /** 金融海嘯強制 DUMP 剩餘 tick 數。 */
  panicTicks?: number;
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
  recordDiag: (symbol: string, botId: string, reason: DiagReason) => void;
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
  // 大盤 ETF 成交量目標（張數周轉率），讓散戶真的會去追這兩檔
  'TW50': 0.1400,
  'TW3L': 0.2000,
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
      return capTier === 'LARGE' ? 1.15 : 0;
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
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 0.65 : 0.04;
    }
    return capTier === 'LARGE' ? 1.45 : capTier === 'MID' ? 0.45 : 0.04;
  }

  if (group === 'TRUST') {
    if (botId === 'passive_etf_giant') {
      return capTier === 'LARGE' ? 1.6 : capTier === 'MID' ? 1.25 : 0.75;
    }
    if (botId === 'active_etf_tech' || botId === 'active_etf_alpha') {
      return capTier === 'LARGE' ? 1.35 : capTier === 'MID' ? 1.45 : 0.55;
    }
    return capTier === 'LARGE' ? 0.4 : capTier === 'MID' ? 1.45 : 0.06;
  }

  if (group === 'WHALE') {
    if (botId === 'overnight_whale_1' || botId === 'overnight_whale_2') {
      return capTier === 'LARGE' ? 0.45 : capTier === 'MID' ? 1.45 : 1.75;
    }
    return capTier === 'LARGE' ? 0.15 : capTier === 'MID' ? 0.9 : 0.9;
  }

  return 1.0;
}

/** 散戶單股上限（張）：小型 3%／中型 2%／大型 1.2% 流通張數，夾在 50~6,000 張。 */
export function getRetailMaxLots(capTier: CapTier, floatLots: number, isFutures = false): number {
  if (isFutures) return 250;
  const ratio = capTier === 'SMALL' ? 0.03 : capTier === 'MID' ? 0.02 : 0.012;
  return Math.max(50, Math.min(6_000, Math.round(floatLots * ratio)));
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

  const acc = market.getAccountState(bot.id);
  const equity = Math.max(1, acc.equity);
  const cashRatio = acc.freeCash / equity;

  const clock = market.getGameClock();
  const tradingDay = clock.tradingDay;
  const dayProgress = Math.max(0, Math.min(1, clock.dayElapsedRealSec / 780));

  // 12-09 老大定：主動型 ETF 開局持股：現金 = 1:1，
  // 再用 5 個交易日把現金從 50% 降到 10%（買到 90% 持股）。
  let targetMaxCashRatio = 0.10;
  if (tradingDay <= 5) {
    const buildProgress = Math.min(1, ((tradingDay - 1) + dayProgress) / 5);
    targetMaxCashRatio = 0.50 - (0.50 - 0.10) * buildProgress;
  }
  const canBuyMore = cashRatio > targetMaxCashRatio;

  const pos = acc.positions[symbol];
  const inv = pos?.quantity ?? 0;
  const maxLongLots = Math.max(300, Math.round(market.getInstMaxLots(symbol) * weightScale * 1.65));
  const val = market.getStockValuation(symbol);
  const bandHigh = val?.fairValueHigh ?? refPrice * 1.25;
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;

  const sentiment = market.getMarketSentiment();
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, newsBias, changePct, sentiment.fearIndex);
  const sliceQty = Math.max(12, Math.round(28 * Math.max(0.5, liqScale) * capWeight));

  const needDeployCash = canBuyMore;
  if (needDeployCash && inv < maxLongLots && ob.lastPrice < ob.limitUp * 0.992) {
    const cashExcessRatio = Math.max(0.01, cashRatio - targetMaxCashRatio);
    const urgency = Math.min(2.2, 1 + cashExcessRatio * 4.5);
    const deployQty = Math.min(
      499,
      Math.max(3, Math.round(tickBudget * (1.2 + rng.next() * 1.0) * weightScale * urgency))
    );

    if (changePct < 0.075 && ob.lastPrice <= bandHigh * 1.06) {
      const takeProb = tradingDay <= 5 ? 0.24 : 0.20;
      if (rng.next() < takeProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
        const takeQty = Math.min(ob.asks[0].visibleQuantity, deployQty, Math.max(1, maxLongLots - inv));
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, takeQty, bot.traderTier);
      }

      let bidP = TickSystem.stepDown(ob.lastPrice, false);
      for (let lvl = 1; lvl <= 4; lvl++) {
        if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
          const wallQ = Math.max(4, Math.round(deployQty * (1.25 - lvl * 0.15)));
          await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, wallQ, true, sliceQty, bot.traderTier);
        }
        bidP = TickSystem.stepDown(bidP, false);
      }
    }
    return;
  }

  const isOvervalued = ob.lastPrice > bandHigh * 1.03 || changePct > 0.068 || newsBias < -0.25;
  const isAttractive = (newsBias > 0.15 || (val && ob.lastPrice < val.effectiveFairValue * 0.98)) && changePct < 0.06;

  if (isOvervalued && inv > 0) {
    const trimQty = Math.min(499, inv, Math.max(3, Math.round(tickBudget * 1.1 * weightScale)));
    if (rng.next() < 0.16 && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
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
  } else if (isAttractive && canBuyMore && inv < maxLongLots) {
    const addQty = Math.min(499, Math.max(3, Math.round(tickBudget * 1.2 * weightScale)));
    if (rng.next() < 0.18 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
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
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, addQty, true, sliceQty, bot.traderTier);
    }
  } else {
    const baseQ = Math.max(3, Math.round(tickBudget * 0.8 * weightScale));
    const bidP = TickSystem.stepDown(ob.lastPrice, false);
    const askP = TickSystem.stepUp(ob.lastPrice, false);
    if (canBuyMore && inv < maxLongLots && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, baseQ, true, sliceQty, bot.traderTier);
    }
    if (inv > 0 && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, baseQ, true, sliceQty, bot.traderTier);
    }
  }
}

/** CTA 用：台股單筆上限 499 張不能動，所以一次動作拆成最多 4 筆（合計 1,996 張）。 */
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
  if (market.isFuturesSymbol(symbol)) return 1_996; // 期貨先不動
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
 * 硬停損出場：吃到對手盤、每 tick 依 TWAP 上限丟一筆（最多 499 張）；
 * cap 為 0 就暫停，砍不完下一個 tick 會再進來。
 */
async function hardFlatten(
  ctx: StrategyContext,
  bot: BotProfile,
  symbol: string,
  qty: number
): Promise<void> {
  const closeSide = qty > 0 ? 'SELL' : 'BUY';
  const cap = getTwapCap(ctx, symbol, closeSide, false);
  if (cap <= 0) return;
  const left = Math.abs(qty);
  const ob = ctx.market.getOrderBook(symbol);
  const opp = closeSide === 'SELL' ? ob.bids[0] : ob.asks[0];
  if (!opp || opp.visibleQuantity <= 0) return;
  const chunk = Math.min(499, left, cap, opp.visibleQuantity);
  if (chunk <= 0) return;
  await ctx.safeTakeOrder(bot.id, symbol, closeSide, opp.price, chunk, bot.traderTier);
}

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
  if (clock.dayElapsedRealSec < 150) {
    return;
  }

  const capTier = market.getStockCapTier(symbol);
  if (!isFutures && capTier !== 'LARGE') {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const ob = market.getOrderBook(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;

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

  const volDampener = 1 / (1 + Math.abs(changePct) * 26 + Math.max(0, sentiment.fearIndex - 45) * 0.055);

  const maxCtaPos = isFutures
    ? Math.max(120, Math.round(1_000 * bot.aggression * volDampener))
    : Math.max(80, Math.min(20_000, Math.round(floatLots * 0.055 * scale * volDampener)));

  const trendScore =
    changePct * 14 +
    vwapSpread * 18 +
    newsBias * 0.65 +
    (40 - sentiment.fearIndex) / 110;

  const entryThreshold = bot.id === 'cta_trend_fast' ? 0.55 : 0.68;
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, isFutures, newsBias, changePct, sentiment.fearIndex);
  const shotQty = Math.min(
    1_996,
    Math.max(1, Math.round(tickBudget * (isFutures ? 1.0 : 1.15) * scale * volDampener * (0.5 + rng.next() * 0.6) * 0.68))
  );

  const stopLossHit = qty !== 0 && pnlPct < -0.045;
  const longReversed = qty > 0 && trendScore < -0.20;
  const shortReversed = qty < 0 && trendScore > 0.20;
  const shortCoverOnCrash = qty < 0 && (changePct < -0.042 || sentiment.fearIndex > 68);
  const trimOverLimit = Math.abs(qty) > maxCtaPos;

  if (stopLossHit || longReversed || shortReversed || shortCoverOnCrash || trimOverLimit) {
    // 觸價就砍，不再擲 30% 骰子；最多 4 筆 × 499 張，盤中急殺才追得上。
    const closeSide = qty > 0 ? 'SELL' : 'BUY';
    if (auctionMode) {
      // 集合競價沒有對手盤可吃，改用市價單（MOC）參與清算；一次最多砍 998 張，避免把收盤價砸爛。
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

  if (!auctionMode && trendScore > entryThreshold && qty < maxCtaPos && changePct < 0.09 && acc.buyingPower > 80_000_000) {
    const takeProb = bot.id === 'cta_trend_fast' ? 0.50 : 0.40;
    if (rng.next() < takeProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      await ctaTake(ctx, bot, symbol, 'BUY', Math.min(shotQty, maxCtaPos - qty));
    } else {
      const bidP = TickSystem.stepDown(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, isFutures)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, shotQty, false, shotQty, bot.traderTier);
      }
    }
    return;
  }

  if (
    !auctionMode &&
    trendScore < -entryThreshold &&
    qty > -maxCtaPos &&
    changePct > -0.070 &&
    sentiment.fearIndex <= 66 &&
    acc.buyingPower > 80_000_000
  ) {
    const takeProb = bot.id === 'cta_trend_fast' ? 0.30 : 0.22;
    if (rng.next() < takeProb && ob.bids[0] && ob.bids[0].price > ob.limitDown) {
      await ctaTake(ctx, bot, symbol, 'SELL', Math.min(shotQty, maxCtaPos + qty));
    } else {
      const askP = TickSystem.stepUp(ob.lastPrice, isFutures);
      if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, isFutures)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, shotQty, false, shotQty, bot.traderTier);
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

  if (scale < 0.25) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;

  const w = ctx.getWhaleState(symbol, bot);
  const clock = market.getGameClock();
  if (w.trackedDay !== clock.tradingDay) {
    w.trackedDay = clock.tradingDay;
    w.standDownToday = false;
    w.standDownPrice = 0;
    w.overnightDumpTarget = qty > 0 ? qty : 0;
    w.overnightInitialQty = qty > 0 ? qty : 0;
  }

  // 單股冷卻（老大 12-08 定）：出清後 2 個交易日內不再進同一檔。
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

  // 出貨（老大 12-09 定）：不再一開盤就倒光，照盤中時間軸慢慢倒。
  // 賣出進度用「當天初始部位 - 目前部位」算，被動單成交也算在內，
  // 進度落後就縮手，等時間追上再倒，避免一開盤灌殺到跌停。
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
    // 還沒倒完就不進下午鎖單，才不會一邊倒一邊又買回來。
    return;
  }
  const overnightUndumped = initialQty > 0 && qty > 0;

  const isAfternoonLockWindow = clock.dayElapsedRealSec >= 285;
  const isStrongStock = changePct >= 0.035 || (newsBias >= 0.35 && changePct >= 0.015);
  const maxLockPos = Math.max(250, Math.min(35_000, Math.round(floatLots * 0.09 * scale)));

  if (
    isAfternoonLockWindow &&
    !overnightUndumped &&
    isStrongStock &&
    qty < maxLockPos &&
    changePct < 0.092 &&
    acc.buyingPower > 80_000_000
  ) {
    const lockProb = changePct >= 0.055 ? 0.34 : 0.24;
    if (rng.next() < lockProb && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
      const execQty = Math.min(ob.asks[0].visibleQuantity, shotQty, maxLockPos - qty);
      await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, execQty, bot.traderTier);
    }
    const bidP = TickSystem.stepDown(ob.lastPrice, false);
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, Math.round(shotQty * 1.3), false, shotQty, bot.traderTier);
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
  // 12-09 老大定：權值五檔以壽險＋外資價值為主，被動 ETF 其次。
  const bookMult =
    capTier === 'LARGE'
      ? bot.id === 'life_insurer_fund'
        ? 1.6
        : bot.id === 'passive_etf_giant'
          ? 0.6
          : 1.0
      : 1.0;

  const acc = market.getAccountState(bot.id);
  const inv = acc.positions[symbol]?.quantity ?? 0;
  const maxLongLots = Math.max(500, Math.round(market.getInstMaxLots(symbol) * weightScale * 3.0));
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

  const bidMult = Math.max(0.65, Math.min(2.1, 1.15 + flowShift + dipSupport - rallyTrim * 0.5));
  const askMult = Math.max(0.55, Math.min(1.85, 1.05 - flowShift - dipSupport * 0.8 + rallyTrim));

  const minBaseByTier = capTier === 'LARGE' ? 15 : capTier === 'MID' ? 8 : 3;
  const rawBaseQty = Math.max(
    minBaseByTier,
    Math.min(560, Math.round(tickBudget * (capTier === 'LARGE' ? 2.6 : 1.8) * weightScale * 1.2))
  );
  const baseQty = Math.max(2, Math.round(rawBaseQty * bookMult));
  const sliceQty = Math.max(12, Math.round(35 * Math.max(0.5, liqScale) * capWeight * (0.85 + rng.next() * 0.35)));

  const levels = capTier === 'LARGE' ? 8 : 6;
  let bidP = TickSystem.stepDown(ob.lastPrice, false);
  let askP = TickSystem.stepUp(ob.lastPrice, false);

  for (let i = 0; i < levels; i++) {
    const stepFactor = i === 0 ? 1.0 : i <= 3 ? 1.25 : 1.55;
    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false) && inv < maxLongLots) {
      const q = Math.max(2, Math.round(baseQty * bidMult * stepFactor));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, true, sliceQty, bot.traderTier);
    }
    bidP = TickSystem.stepDown(bidP, false);

    if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false) && inv > -maxShortLots) {
      const q = Math.max(2, Math.round(baseQty * askMult * stepFactor));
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

  // 試撮時在錨點放一買一賣同價小單（postOnly 關掉），集合競價才算得出期貨模擬價；
  // 五檔從錨點上下各一檔開始鋪，避免和自己的交叉單相撞被 postOnly 取消。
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

/**
 * 大盤 ETF 專職造市（老大 12-09 定）：
 * 以「昨收 × (1 + 指數漲跌幅 × 槓桿)」為錨點，上下各鋪五檔；
 * 庫存偏多就把報價中心下移、買單縮量、賣單放大，偏空則相反。
 * ETF 繞過 levelHealth，價格才能跟著大盤即時跳動。
 */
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
  const tickSize = ob.tickSize ?? 0.1; // ETF 固定 0.1 tick（LocalMarketAdapter.ETF_TICK_SIZE）
  const session = market.getGameClock().session;
  const inAuction = session === 'PRE_OPEN' || session === 'PRE_CLOSE';
  const inv = market.getAccountState(bot.id).positions[symbol]?.quantity ?? 0;
  const invRatio = Math.max(-1, Math.min(1, inv / Math.max(1, params.maxInventory)));

  // 庫存偏移：多單過高就把中心往下挪（inventorySkewFactor 0.4 → 最多約 2.4 檔）；
  // 試撮時不偏移，中心直接咬錨點，避免收盤價被庫存拉歪。
  const skewTicks = inAuction ? 0 : Math.round(invRatio * params.inventorySkewFactor * 6);
  const center = TickSystem.snapPrice(anchor - skewTicks * tickSize, false, tickSize);

  // 試撮（開盤／收盤競價）：在錨點放一買一賣同價的小單，集合競價才算得出
  // ETF 的試撮價＝錨點；其餘五檔照鋪。postOnly 一定要關，否則會互相交叉被直接取消。
  if (inAuction && inv < params.maxInventory && inv > -params.maxInventory) {
    const crossQty = 2;
    for (const side of ['BUY', 'SELL'] as const) {
      try {
        const order = await market.placeOrder({
          accountId: bot.id,
          symbol,
          side,
          type: 'LIMIT',
          price: center,
          quantity: crossQty,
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

  // 主動對齊：盤中錨點離開現價 2 檔以上時，先用一張限價單吃到錨點附近，
  // 避免「沒人交易 → ETF 卡在昨天價位」；這張單若沒吃完就留著當報價，下個 tick 會清掉。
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
  // 0.1 一檔後五檔只蓋 0.5 元，ETF 鋪到 8 檔才撐得住流動性。
  for (let lvl = 1; lvl <= 8; lvl++) {
    bidP = TickSystem.stepDown(bidP, false, tickSize);
    askP = TickSystem.stepUp(askP, false, tickSize);
    const depthMult = 1 + (lvl - 1) * 0.18;

    if (inv < params.maxInventory && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false, tickSize)) {
      const buyScale = Math.max(0.3, 1 - Math.max(0, invRatio) * 0.7);
      const q = Math.max(
        1,
        Math.round(params.baseOrderSize * depthMult * buyScale * (0.8 + rng.next() * 0.4))
      );
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier, true, true);
    }

    if (inv > -params.maxInventory && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false, tickSize)) {
      const sellScale = Math.max(0.3, 1 + invRatio * 0.7);
      const q = Math.max(
        1,
        Math.round(params.baseOrderSize * depthMult * sellScale * (0.8 + rng.next() * 0.4))
      );
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, q, false, q, bot.traderTier, true, true);
    }
  }
}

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

  // ETF 走專職造市分支：錨定指數、庫存偏移、五檔雙邊鋪單。
  if (market.isEtfSymbol(symbol)) {
    await executePropDealerEtfMarketMaking(ctx, bot, symbol, liqScale);
    return;
  }

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const sentiment = market.getMarketSentiment();
  const isHighFear = sentiment.fearIndex >= 68;

  const borrowStatus = market.getStockBorrowStatus(symbol);
  const inv = borrowStatus.dealerOwnedLots;
  const targetPoolLots = borrowStatus.targetPoolLots;
  const availableBorrow = borrowStatus.availableBorrowLots;

  const dealerFlow = market.getDailyInstitutionalFlow(symbol).find((r) => r.group === 'DEALER');
  const dailyNetQty = dealerFlow?.netQty ?? 0;
  const maxDailyNetSwing = capTier === 'LARGE' ? 1_500 : capTier === 'MID' ? 500 : 120;

  const capScale = capTier === 'LARGE' ? 1.25 : capTier === 'MID' ? 0.55 : 0.25;
  const baseBookQty = Math.max(3, Math.round(24 * liqScale * capScale * (isHighFear ? 0.65 : 1.0)));

  const canBuyMoreToday = dailyNetQty < maxDailyNetSwing;
  const canSellMoreToday = dailyNetQty > -maxDailyNetSwing;

  const needRestock = inv < targetPoolLots || availableBorrow < Math.round(targetPoolLots * 0.3);
  const criticalRestock = inv < Math.round(targetPoolLots * 0.65) || availableBorrow < Math.round(targetPoolLots * 0.15);

  if (criticalRestock && canBuyMoreToday && rng.next() < 0.25 && ob.asks[0] && ob.asks[0].price < ob.limitUp) {
    const restockTakeQty = Math.min(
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

  const minProtectedInventory = Math.round(targetPoolLots * 0.5);
  const lowInventoryOrCapped = !canSellMoreToday || inv <= minProtectedInventory;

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

    if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false)) {
      const restockBoost = needRestock ? 1.65 : 1.0;
      const buyCapFactor = canBuyMoreToday ? 1.0 : 0.25;
      const q = Math.max(2, Math.round(baseBookQty * levelProfile * restockBoost * buyCapFactor));
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier);
    }
    bidP = TickSystem.stepDown(bidP, false);

    if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false)) {
      const sellThrottle = lowInventoryOrCapped ? 0.2 : needRestock ? 0.45 : 1.0;
      const q = Math.max(2, Math.round(baseBookQty * levelProfile * sellThrottle));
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

  const maxLongLots = Math.max(200, Math.round(market.getInstMaxLots(symbol) * weightScale * 2.2));
  const shortAllowanceRatio = changePct > 0.08 && newsBias < 0.5 ? 0.08 : 0.03;
  const maxShortLots = Math.max(5, Math.round(maxLongLots * shortAllowanceRatio));

  if (inv >= maxLongLots || inv <= -maxShortLots) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_POSITION_CAP');
  }

  const bandLow = val?.fairValueLow ?? fairValue * 0.85;
  const bandHigh = val?.fairValueHigh ?? fairValue * 1.2;

  const aboveUpperBand = ob.lastPrice > bandHigh;
  const belowLowerBand = ob.lastPrice < bandLow;
  const insidePeBand = !aboveUpperBand && !belowLowerBand;

  const largeWallBoost = capTier === 'LARGE' ? 1.85 : 1.25;
  // 12-09 老大定：權值五檔由外資價值當主要提供者。
  const bookMult =
    capTier === 'LARGE' && (bot.id === 'foreign_value_1' || bot.id === 'foreign_sovereign_1')
      ? 1.8
      : 1.0;
  const zoneWallScale = (insidePeBand ? 1.15 : 1.55) * largeWallBoost;
  const baseWall = Math.max(6, Math.round(maxLongLots * 0.0028 * zoneWallScale * 1.2 * bookMult));
  const sliceVisible = Math.max(10, Math.round(48 * liqScale * capWeight * largeWallBoost * (0.8 + rng.next() * 0.45)));

  const biasValuationShift = (sectorMult - 1) * 0.055;
  const hedgeBoost = isDefensive && rawIndexPct < -0.025 ? Math.min(0.02, Math.abs(rawIndexPct) * 0.25) : 0;
  const dynamicTarget = TickSystem.snapPrice(
    Math.max(ob.limitDown, Math.min(ob.limitUp, fairValue * (1 + indexDrift * 0.45 + hedgeBoost + biasValuationShift))),
    false
  );
  const mispricing = (ob.lastPrice - dynamicTarget) / dynamicTarget;

  // 從波段高點殺下來 10% / 15% / 20% / 25% 四階梯主動吃單抄底
  const drawdownFromHigh = ctx.getDrawdownFromHigh(symbol, ob.lastPrice);
  const canCatchKnife = newsBias > -0.45;

  let dipTier = 0; // 0=無, 1=-10%, 2=-15%, 3=-20%, 4=-25%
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

  // 漲回合理價值以上且低接部位獲利達標（>= 7%）時，溫和調節超過長線基準底倉（55%）的部分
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

  const tierTakeProbs = [0.05, 0.14, 0.20, 0.28, 0.36];
  const tierBlockMults = [0.8, 1.35, 1.85, 2.45, 3.25];
  const tierWallMults = [2.4, 2.6, 3.0, 3.4, 3.8];

  const sellTakeProb = panicWithdrawal ? 0.12 : reboundTrim ? 0.09 : 0.045;
  const buyTakeProb = deepDipBuy ? tierTakeProbs[dipTier] : 0.05;

  const blockScale = deepDipBuy
    ? tierBlockMults[dipTier] * (0.85 + rng.next() * 0.45)
    : 0.6 + rng.next() * 0.8;

  const rawInstBlock = tickBudget * blockScale * weightScale;
  const instBlockQty = rawInstBlock >= 1 ? Math.min(499, Math.round(rawInstBlock)) : rng.next() < rawInstBlock ? 1 : 0;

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
  } else if (instBlockQty > 0 && shouldInstBuy && inv < maxLongLots && rng.next() < buyTakeProb) {
    const bestAsk = ob.asks[0];
    if (bestAsk && bestAsk.price < ob.limitUp) {
      const buyQty = Math.min(bestAsk.visibleQuantity, instBlockQty, Math.max(1, maxLongLots - inv));
      await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, buyQty, bot.traderTier);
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

  const buyMultiplier = panicWithdrawal
    ? 0.55
    : deepDipBuy
      ? tierWallMults[dipTier]
      : shouldInstBuy
        ? 2.4
        : insidePeBand
          ? 1.3
          : 0.85;

  const wallLevels = capTier === 'LARGE' ? 7 : 6;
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
        const wallQty = Math.max(3, Math.round(baseWall * sellMultiplier * tierBoost));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', p, wallQty, true, sliceVisible, bot.traderTier);
      }
      p = TickSystem.stepUp(p, false);
    }
  }

  if (buyMultiplier > 0 && inv < maxLongLots) {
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
        const wallQty = Math.max(3, Math.round(baseWall * buyMultiplier * tierBoost));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', p, wallQty, true, sliceVisible, bot.traderTier);
      }
      p = TickSystem.stepDown(p, false);
    }
  }
}

/**
 * 主力／對沖基金的單股部位上限（張）。派發底倉與策略本身共用同一條公式，
 * 才不會出現「開局底倉超過上限、一開盤就被迫倒貨」的狀況（老大 12-09 定）。
 */
export function getMomentumWhaleMaxLots(
  market: LocalMarketAdapter,
  bot: BotProfile,
  symbol: string,
  floatLots: number
): number {
  const isFutures = market.isFuturesSymbol(symbol);
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const sectorMult = getSectorMultiplier(market, symbol, bot);
  const scale = bot.aggression * sectorMult * capWeight;
  const floatRatio = bot.group === 'WHALE' ? 0.07 : 0.12;
  const maxCap = bot.group === 'FOREIGN' ? 120_000 : 45_000;
  return isFutures
    ? Math.max(250, Math.round(1_200 * scale))
    : Math.max(200, Math.min(maxCap, Math.round(floatLots * floatRatio * scale)));
}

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
  const isForeignHf = bot.group === 'FOREIGN';

  if (isFutures && isForeignHf) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_HEDGE_ONLY');
    return;
  }

  const clock = market.getGameClock();
  if (!isFutures && (bot.group === 'WHALE' || isForeignHf) && clock.dayElapsedRealSec < 120) {
    // 開盤前 30 分鐘（dayElapsed 0=08:30，60=09:00，120=09:30）大戶與對沖基金不動作，
    // 避免一開盤就倒貨砍到跌停；09:30 後才恢復盤中交易。
    ctx.recordDiag(symbol, bot.id, 'SKIP_OPENING_BLACKOUT');
    return;
  }

  if (isFutures && (await protectFuturesMargin(ctx, bot, symbol))) {
    return;
  }

  const ob = market.getOrderBook(symbol);
  const capTier = market.getStockCapTier(symbol);
  const capWeight = getCapTierParticipation(capTier, bot.group, bot.id, isFutures);
  const sectorMult = getSectorMultiplier(market, symbol, bot);

  if (sectorMult * capWeight < 0.14) {
    ctx.recordDiag(symbol, bot.id, 'SKIP_CAP_TIER');
    return;
  }

  const sentiment = market.getMarketSentiment();
  const fearDirectionBias = (40 - sentiment.fearIndex) / 70;

  const w = ctx.getWhaleState(symbol, bot);
  const currentDay = clock.tradingDay;
  if (w.trackedDay !== currentDay) {
    w.trackedDay = currentDay;
    w.standDownToday = false;
    w.standDownPrice = 0;
  }

  const acc = market.getAccountState(bot.id);
  const pos = acc.positions[symbol];
  const qty = pos?.quantity ?? 0;
  const avg = pos?.averageEntryPrice ?? ob.lastPrice;
  const profitPct = qty !== 0 ? ((ob.lastPrice - avg) / avg) * Math.sign(qty) : 0;
  const changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;

  // 單股冷卻（老大 12-08 定）：主力大戶出清某一檔後，2 個交易日內不再進同一檔，
  // 避免「隔天倒完、外資續拉又認錯買回」把股價甩上去。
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

  // 硬停損（老大 12-08 定）：-15% 全清、-8% 減半。
  // 不看 phase、不看冷卻，觸價就砍；減半只做一次，部位歸零或重新加碼才會再觸發。
  if (qty === 0) {
    w.hardStopHalfQty = 0;
  } else if (profitPct <= -0.15) {
    ctx.recordDiag(symbol, bot.id, 'HARD_STOP_ALL');
    await hardFlatten(ctx, bot, symbol, qty);
    w.hardStopHalfQty = 0;
    w.phase = 'COOLDOWN';
    w.ticksLeft = 50;
    return;
  } else if (profitPct <= -0.08) {
    const absQty = Math.abs(qty);
    const alreadyHalf = w.hardStopHalfQty ?? 0;
    if (absQty >= 2 && absQty > alreadyHalf) {
      const cutQty = Math.floor(absQty / 2);
      ctx.recordDiag(symbol, bot.id, 'HARD_STOP_HALF');
      await hardFlatten(ctx, bot, symbol, qty > 0 ? cutQty : -cutQty);
      w.hardStopHalfQty = absQty - cutQty;
    }
    return;
  }

  let breakoutChasing = false;
  if (!isFutures) {
    const standDownPct = 0.058;
    const breakoutThreshold = (w.standDownPrice ?? 0) * 1.012;

    if (w.standDownToday && (w.standDownPrice ?? 0) > 0 && ob.lastPrice >= breakoutThreshold) {
      w.standDownToday = false;
      w.standDownPrice = 0;
      w.phase = 'PUMP';
      w.ticksLeft = Math.max(w.ticksLeft, 25);
      breakoutChasing = true;
    } else if (!w.standDownToday && changePct > standDownPct) {
      w.standDownToday = true;
      w.standDownPrice = ob.lastPrice;
    }
  }

  const val = !isFutures ? market.getStockValuation(symbol) : null;
  const bandLow = val?.fairValueLow ?? refPrice * 0.8;
  const bandHigh = val?.fairValueHigh ?? refPrice * 1.25;
  const regimeWave = val ? Math.sin(val.fundamental.regimePhase) : 0;

  const tickBudget = calcTickVolumeBudget(symbol, floatLots, isFutures, newsBias, changePct, sentiment.fearIndex);
  const scale = bot.aggression * sectorMult * capWeight;
  // 老大 12-09 定：主力大戶 A/B 稍微削弱（單量 -12%、主動出手頻率 -10%），一點點就好。
  const whaleSizeNerf = !isFutures && bot.group === 'WHALE' ? 0.88 : 1.0;
  const whaleTakeNerf = !isFutures && bot.group === 'WHALE' ? 0.9 : 1.0;
  const maxWhalePos = getMomentumWhaleMaxLots(market, bot, symbol, floatLots);
  // 12-09 老大定：主力大戶現金大砍，買進不得超過 freeCash 的 8 成；
  // 用完就只能先賣股換現金，不再靠持股撐大的買進額度硬拉。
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

  const needsDeleverage = isAtPositionCap || isLowBuyingPower;
  const takeProfitTarget = isFutures
    ? 0.035
    : bot.id === 'event_arb_hf'
      ? 0.042
      : isForeignHf
        ? 0.12
        : capTier === 'LARGE'
          ? 0.048
          : Math.max(0.065, 0.11 / Math.sqrt(Math.max(0.5, bot.aggression)));

  // 重大利多／利空當天，主力大戶額外加快掃單；新聞 updatedAtDay 是今天才成立，只能掃當天。
  const newsState = !isFutures ? market.getStockValuation(symbol)?.news : undefined;
  if (
    !isFutures &&
    bot.group === 'WHALE' &&
    newsState &&
    newsState.updatedAtDay === currentDay &&
    Math.abs(newsState.sentimentScore) >= 0.7 &&
    Math.abs(changePct) > 0.07 &&
    acc.buyingPower > 80_000_000
  ) {
    const side: 'BUY' | 'SELL' = newsState.sentimentScore > 0 ? 'BUY' : 'SELL';
    const room = side === 'BUY' ? maxWhalePos - qty : maxWhalePos + qty;
    if (room > 0) {
      const rawExtraQty = Math.min(room, Math.max(1, Math.round(tickBudget * 1.5 * scale * whaleSizeNerf)));
      const extraQty = side === 'BUY' ? Math.min(rawExtraQty, whaleCashRoom) : rawExtraQty;
      if (extraQty > 0) {
        ctx.recordDiag(symbol, bot.id, 'NEWS_DAY_SWEEP');
        for (let i = 0; i < 2; i++) {
          await ctx.safeTakeOrder(bot.id, symbol, side, ob.lastPrice, extraQty, bot.traderTier);
        }
      }
    }
  }

  w.ticksLeft--;

  if (w.panicTicks && w.panicTicks > 0) {
    w.panicTicks--;
    w.phase = 'DUMP';
    w.ticksLeft = Math.max(w.ticksLeft, 5);
  } else if (needsDeleverage && qty !== 0) {
    w.phase = qty > 0 ? 'DUMP' : 'PUMP';
    w.ticksLeft = 30;
  } else if (sentiment.fearIndex > 72 && qty > 0 && newsBias <= 0.2) {
    w.phase = 'DUMP';
    w.ticksLeft = 35;
  } else if (qty > 0 && (profitPct > takeProfitTarget || (!isFutures && ob.lastPrice > bandHigh * 1.02)) && newsBias <= 0.35) {
    w.phase = 'DUMP';
    w.ticksLeft = 35 + Math.floor(rng.next() * 40);
  } else if (qty < 0 && (profitPct > takeProfitTarget || (!isFutures && ob.lastPrice < bandLow * 0.98)) && newsBias >= -0.35) {
    w.phase = 'PUMP';
    w.ticksLeft = 35 + Math.floor(rng.next() * 40);
  } else if (newsBias > 0.2 && qty < maxWhalePos * 0.85 && changePct < 0.085) {
    w.phase = 'PUMP';
    w.ticksLeft = 40;
  } else if (newsBias < -0.2 && qty > -maxWhalePos * 0.85 && changePct > -0.085) {
    w.phase = 'DUMP';
    w.ticksLeft = 40;
  } else if (w.ticksLeft <= 0) {
    const bullBias = regimeWave + newsBias * 0.8 + fearDirectionBias * 0.5;
    const nextMap: Record<WhalePhase, WhalePhase[]> =
      bullBias > 0.15
        ? {
            ACCUMULATE: ['PUMP', 'PUMP', 'ACCUMULATE'],
            PUMP: ['PUMP', 'ACCUMULATE', 'DUMP', 'COOLDOWN'],
            DUMP: ['COOLDOWN', 'ACCUMULATE', 'PUMP'],
            COOLDOWN: ['ACCUMULATE', 'PUMP'],
          }
        : bullBias < -0.15
          ? {
              ACCUMULATE: ['DUMP', 'DUMP', 'ACCUMULATE'],
              DUMP: ['DUMP', 'ACCUMULATE', 'PUMP', 'COOLDOWN'],
              PUMP: ['COOLDOWN', 'ACCUMULATE', 'DUMP'],
              COOLDOWN: ['ACCUMULATE', 'DUMP'],
            }
          : {
              ACCUMULATE: ['PUMP', 'DUMP', 'COOLDOWN'],
              PUMP: ['COOLDOWN', 'DUMP', 'ACCUMULATE'],
              DUMP: ['COOLDOWN', 'PUMP', 'ACCUMULATE'],
              COOLDOWN: ['ACCUMULATE', 'PUMP', 'DUMP'],
            };
    const candidates = nextMap[w.phase];
    w.phase = candidates[Math.floor(rng.next() * candidates.length)];
    w.ticksLeft = 28 + Math.floor(rng.next() * 45);
  }

  if (w.phase === 'COOLDOWN') {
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

  const chaseBoost = breakoutChasing ? 1.45 : 1.0;
  const burstJitter = 0.45 + rng.next() * 0.8;
  const whaleCannonQty = Math.min(
    499,
    Math.max(2, Math.round(tickBudget * (isFutures ? 1.2 + rng.next() * 1.2 : 2.2 + rng.next() * 2.0) * scale * whaleSizeNerf * firepowerMult * chaseBoost * burstJitter * 0.68))
  );
  const whaleWallQty = Math.min(
    499,
    Math.max(3, Math.round(tickBudget * (isFutures ? 1.1 + rng.next() * 1.0 : 1.6 + rng.next() * 1.4) * scale * whaleSizeNerf * firepowerMult * chaseBoost * 0.68))
  );

  const hasNewsCatalyst = Math.abs(newsBias) > 0.25;
  const bidAnchor = TickSystem.stepDown(ob.lastPrice, isFutures);
  const askAnchor = TickSystem.stepUp(ob.lastPrice, isFutures);
  // 追價不設上限（老大 12-09 定）：主力／對沖想追就追，5.8% 停手不再擋買。
  const blockBuyOrder = false;

  if (w.phase === 'ACCUMULATE') {
    const effectiveBias = w.bias + newsBias + regimeWave * 0.8 + fearDirectionBias * 0.5;
    const isBuy = effectiveBias >= 0 ? ob.lastPrice < bandHigh : ob.lastPrice > bandLow;
    if (isBuy && blockBuyOrder) {
      return;
    }
    const accTakeProb = (isForeignHf ? (hasNewsCatalyst ? 0.18 : 0.10) : 0.08) * whaleTakeNerf;
    if (rng.next() >= accTakeProb) {
      const p = isBuy ? bidAnchor : askAnchor;
      const wallQty = isBuy ? Math.min(whaleWallQty, whaleCashRoom) : whaleWallQty;
      if (wallQty > 0 && TickSystem.isValidPrice(p, ob.limitUp, ob.limitDown, isFutures) && Math.abs(qty) < maxWhalePos) {
        await ctx.placeSplitBookOrders(bot.id, symbol, isBuy ? 'BUY' : 'SELL', p, wallQty, false, whaleWallQty, bot.traderTier);
      }
    } else {
      const bestOpp = isBuy ? ob.asks[0] : ob.bids[0];
      if (bestOpp) {
        const rawTakeQty = Math.min(bestOpp.visibleQuantity, Math.max(1, Math.round(whaleCannonQty * 0.65)));
        const takeQty = isBuy ? Math.min(rawTakeQty, whaleCashRoom) : rawTakeQty;
        if (takeQty > 0) {
          await ctx.safeTakeOrder(
            bot.id,
            symbol,
            isBuy ? 'BUY' : 'SELL',
            bestOpp.price,
            takeQty,
            bot.traderTier
          );
        }
      }
    }
  } else if (w.phase === 'PUMP' && qty < maxWhalePos) {
    const activeTakeProb =
      (breakoutChasing
        ? 0.35
        : isForeignHf
          ? hasNewsCatalyst
            ? 0.28
            : changePct > 0.055
              ? 0.11
              : 0.16
          : capTier === 'LARGE'
            ? 0.08
            : changePct > 0.045
              ? 0.14
              : 0.20) * whaleTakeNerf;
    if (rng.next() < activeTakeProb) {
      const bestAsk = ob.asks[0];
      if (bestAsk) {
        const execQty = Math.min(bestAsk.visibleQuantity, whaleCannonQty, whaleCashRoom);
        if (execQty > 0) {
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, execQty, bot.traderTier);
        }
      } else if (!isFutures && ob.lastPrice >= ob.limitUp) {
        // 漲停鎖死沒賣單：想買就直接送市價，排在漲停價（不是被動掛單）。
        const limitUpQty = Math.min(whaleCannonQty, whaleCashRoom);
        if (limitUpQty > 0) {
          await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.lastPrice, limitUpQty, bot.traderTier);
        }
      }
    } else if (TickSystem.isValidPrice(bidAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      const wallQty = Math.min(Math.round(whaleWallQty * 1.25), whaleCashRoom);
      if (wallQty > 0) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidAnchor, wallQty, false, whaleWallQty, bot.traderTier);
      }
    }
  } else if (w.phase === 'DUMP' && qty > -maxWhalePos) {
    const activeTakeProb =
      (isForeignHf
        ? hasNewsCatalyst
          ? 0.28
          : changePct < -0.055
            ? 0.11
            : 0.16
        : capTier === 'LARGE'
          ? 0.08
          : changePct < -0.045
            ? 0.14
            : 0.20) * whaleTakeNerf;
    if (rng.next() < activeTakeProb) {
      const twapCap = getTwapCap(ctx, symbol, 'SELL');
      if (twapCap > 0) {
        const bestBid = ob.bids[0];
        if (!bestBid && !isFutures && ob.lastPrice <= ob.limitDown) {
          const limitDownQty = Math.min(whaleCannonQty, twapCap);
          if (limitDownQty > 0) {
            await ctx.safeTakeOrder(bot.id, symbol, 'SELL', ob.lastPrice, limitDownQty, bot.traderTier);
          }
        }
        if (bestBid) {
          const dumpScale = qty > 0 ? 1.25 : 1.0;
          const execQty = Math.min(bestBid.visibleQuantity, Math.round(whaleCannonQty * dumpScale), twapCap);
          if (execQty > 0) {
            await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, execQty, bot.traderTier);
          }
        }
      }
    } else if (TickSystem.isValidPrice(askAnchor, ob.limitUp, ob.limitDown, isFutures)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askAnchor, Math.round(whaleWallQty * 1.25), false, whaleWallQty, bot.traderTier);
    }
  }
}

/**
 * 指數套利籃子：照指數的市值加權邏輯，取目前權重最大的前幾檔現貨。
 * 權重＝股本張數 × 現價，再正規化；新增／移除股票時自動跟著變。
 */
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

  // 指數是市值加權；套利籃子照市值權重取前五大權值股（新增股票自動反映）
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
  const maxSpotLotsPerStock = Math.round(4_500 * bot.aggression);

  if (Math.abs(futPos) >= maxFutLots) {
    ctx.recordDiag(cfg.futuresSymbol, bot.id, 'SKIP_POSITION_CAP');
    return;
  }

  const urgencyMult = Math.min(3.5, Math.max(1, Math.abs(spreadDiff) / openThreshold));
  const futLots = Math.max(4, Math.round(8 * urgencyMult * bot.aggression));
  const totalSpotLots = Math.max(10, Math.round(18 * urgencyMult * bot.aggression));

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
      const sPos = acc.positions[item.symbol]?.quantity ?? 0;
      if (sPos >= maxSpotLotsPerStock) continue;
      const sOb = market.getOrderBook(item.symbol);
      const qty = Math.max(1, Math.round(totalSpotLots * item.weight));
      if (sOb.asks[0] && sOb.asks[0].price < sOb.limitUp) {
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

  // 12-09 老大修：散戶張數與出手頻率都要跟個股流動性掛鉤。
  // 以前每檔都固定 1~5 張、每 tick 都出手，小股票一天被兩個散戶帳號吃掉 1,500 張直接拉到漲停。
  // 現在用該股每 tick 的量能預算（流通張數 × 目標周轉率 ÷ 1200）當上限，散戶一個帳號只吃 30%。
  const maxRetailPos = getRetailMaxLots(capTier, floatLots, isFutures);

  const sentiment = market.getMarketSentiment();
  const isPanic = sentiment.fearIndex >= 68;
  const isFomo = sentiment.fearIndex <= 24;
  let changePct = refPrice > 0 ? (ob.lastPrice - refPrice) / refPrice : 0;
  // 3 倍 ETF 的日波動是大盤 3 倍：散戶停利／追價門檻放寬 1.5 倍（等效縮小感知幅度），
  // 不然 1% 的盤中雜訊就會被洗掉。
  if (market.getEtfInfo(symbol)?.leverage === 3) {
    pnlPct *= 1 / 1.5;
    changePct *= 1 / 1.5;
  }
  // 老大 12-09 定：散戶拆兩批。抄底派跌時買、漲時賣；追高殺低派大漲跟單、殺深了賣低點。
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
  const expectedPerTick = Math.max(0.01, tickBudget * 0.3 * (isPanic || isFomo ? 1.5 : 1));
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
        await ctx.safeTakeOrder(bot.id, symbol, closeSide, bestOpp.price, qty, bot.traderTier);
      }
    }
    return;
  }

  // 量能不足的 tick 直接休息：大股票幾乎每 tick 都過，小股票只有三、四成才出手。
  if (rng.next() > fireProb) {
    return;
  }

  // 追高殺低派漲跌停追加（老大 12-09 定）：貼漲停再多追一倍、貼跌停再多殺一倍。
  if (isMomentum && !isFutures && (ob.lastPrice >= ob.limitUp || ob.lastPrice <= ob.limitDown)) {
    const atUp = ob.lastPrice >= ob.limitUp;
    const qty = retailMicroTake;
    if (atUp) {
      const afford = Math.floor(acc.buyingPower / (ob.limitUp * 1000));
      const n = Math.min(qty, maxRetailPos - inv, Math.max(0, afford));
      if (n > 0) await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.limitUp, n, bot.traderTier);
    } else if (inv > 0) {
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
    // 抄底派不砍低點，只在漲上去時賣；追高殺低派殺深了才砍。
    const breakevenExit = !isDip && !isMomentum && pnlPct >= -0.003 && pnlPct <= 0.004 && ob.lastPrice < vwap;
    const stopLossExit = isDip
      ? false
      : pnlPct <= -0.022 || (changePct <= -0.015 && ob.lastPrice < vwap);

    if ((takeSmallProfit || breakevenExit || stopLossExit) && rng.next() < (isDip ? 0.75 : 0.65)) {
      const sellQty = Math.min(inv, retailQueueQty);
      const directSmashProb = stopLossExit ? 0.55 : 0.40;
      if (rng.next() < directSmashProb && ob.bids[0] && ob.bids[0].price >= ob.limitDown) {
        await ctx.safeTakeOrder(
          bot.id,
          symbol,
          'SELL',
          ob.bids[0].price,
          Math.min(ob.bids[0].visibleQuantity, Math.min(inv, retailMicroTake)),
          bot.traderTier
        );
      } else if (TickSystem.isValidPrice(baseAskStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
        await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', baseAskStart, sellQty, false, sellQty, bot.traderTier);
      }
      return;
    }
  } else if (inv < 0 && (changePct < -0.015 || pnlPct > 0.015) && rng.next() < 0.5) {
    const coverQty = Math.min(Math.abs(inv), retailQueueQty);
    if (rng.next() < 0.4 && ob.asks[0]) {
      await ctx.safeTakeOrder(bot.id, symbol, 'BUY', ob.asks[0].price, Math.min(ob.asks[0].visibleQuantity, retailMicroTake), bot.traderTier);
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
      inv < maxRetailPos
    : isMomentum
      ? (changePct > 0.01 || indexDrift > 0.02 || newsBias > 0.2) && inv < maxRetailPos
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

  if (ob.lastPrice >= ob.limitUp && ob.asks.length === 0 && inv < maxRetailPos) {
    let p = TickSystem.stepDown(ob.limitUp, isFutures, tick);
    for (let i = 0; i < 5; i++) {
      if (TickSystem.isValidPrice(p, ob.limitUp, ob.limitDown, isFutures, tick)) {
        const q = Math.min(5, retailQueueQty + (i === 0 ? 1 : 0));
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', p, q, false, q, bot.traderTier);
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
          await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, qty, bot.traderTier);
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

  if (bullMood && inv < maxRetailPos) {
    // 追高殺低派：漲超過 5% 出手頻率、張數都加倍跟單；抄底派：殺超過 3% 更用力接。
    const fomoBoost = isMomentum && changePct > 0.05;
    const deepDipBoost = isDip && changePct <= -0.03;
    const buyTakeProb = fomoBoost ? 0.92 : deepDipBoost ? 0.82 : 0.55;
    const sizeMult = fomoBoost ? 2 : 1;
    if (rng.next() < buyTakeProb) {
      const bestAsk = ob.asks[0];
      if (bestAsk && bestAsk.price <= ob.limitUp) {
        const qty = Math.min(bestAsk.visibleQuantity, retailMicroTake * sizeMult);
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, qty, bot.traderTier);
      }
    }
    let bidP = baseBidStart;
    for (let lvl = 1; lvl <= 4; lvl++) {
      if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, isFutures, tick)) {
        const q = (lvl <= 2 ? retailQueueQty : 1) * sizeMult;
        await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, q, false, q, bot.traderTier);
      }
      bidP = TickSystem.stepDown(bidP, isFutures, tick);
    }
    return;
  }

  if (TickSystem.isValidPrice(baseBidStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
    await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', baseBidStart, retailQueueQty, false, retailQueueQty, bot.traderTier);
  }
  if (canSell && TickSystem.isValidPrice(baseAskStart, ob.limitUp, ob.limitDown, isFutures, tick)) {
    const askQ = Math.min(retailQueueQty, maxSellableLots);
    if (askQ > 0) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', baseAskStart, askQ, false, askQ, bot.traderTier);
    }
  }

  const activeFireProb = capTier === 'SMALL' ? 0.92 : 0.85;
  if (rng.next() < activeFireProb) {
    // 分派後個性要做出來：抄底派平常偏買、漲上去才賣；追高殺低派殺深了跟著賣。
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
          await ctx.safeTakeOrder(bot.id, symbol, 'SELL', bestBid.price, qty, bot.traderTier);
        }
      }
    } else {
      const bestAsk = ob.asks[0];
      if (bestAsk) {
        const qty = Math.min(bestAsk.visibleQuantity, retailMicroTake);
        await ctx.safeTakeOrder(bot.id, symbol, 'BUY', bestAsk.price, qty, bot.traderTier);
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
  if (market.getGameClock().session !== 'TRADING') return;

  const ob = market.getOrderBook(symbol);
  const tick = ob.tickSize ?? TickSystem.getTickSize(ob.lastPrice, false);
  if (ob.lastPrice <= 0) return;
  const acc = market.getAccountState(bot.id);
  const inv = acc.positions[symbol]?.quantity ?? 0;
  const maxLong = Math.max(300, Math.round(floatLots * 0.012));
  const maxShort = Math.max(50, Math.round(maxLong * 0.1));

  // 12-09 老大修：散戶大軍同樣依流動性縮放。以前每檔都吃 1~6 張、五檔每層 1~3 張，
  // 小股票一天被這隻吃 2,300 張直接鎖漲停；現在一檔股票只能吃它每 tick 量能的 40%。
  const sentiment = market.getMarketSentiment();
  const tickBudget = calcTickVolumeBudget(symbol, floatLots, false, 0, 0, sentiment.fearIndex);
  const expectedPerTick = Math.max(0.01, tickBudget * 0.4);
  const takeQty = Math.max(1, Math.round(expectedPerTick));
  const takeProb = Math.min(0.9, expectedPerTick / takeQty);
  const drawTakeQty = (): number => Math.max(1, Math.round(takeQty * (0.6 + rng.next() * 0.8)));

  // 1) 被動外資式五檔：每 tick 必掛、依市值分層、冰山單、繞過 tickLevelAllocated 上限
  const capTier = market.getStockCapTier(symbol);
  const levels = capTier === 'LARGE' ? 8 : 6;
  const minBase = capTier === 'LARGE' ? 15 : capTier === 'MID' ? 8 : 3;
  const baseQty = Math.max(minBase, Math.min(560, Math.round(tickBudget * 4.6)));
  const sliceQty = Math.max(12, Math.round(35 * Math.max(0.5, liqScale) * (0.85 + rng.next() * 0.35)));

  let bidP = TickSystem.stepDown(ob.lastPrice, false, tick);
  let askP = TickSystem.stepUp(ob.lastPrice, false, tick);
  for (let i = 0; i < levels; i++) {
    const stepFactor = i === 0 ? 1.0 : i <= 3 ? 1.25 : 1.55;
    const qty = Math.max(2, Math.round(baseQty * stepFactor));
    if (inv < maxLong && TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, false, tick)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'BUY', bidP, qty, true, sliceQty, bot.traderTier, true, true);
    }
    if (inv > -maxShort && TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, false, tick)) {
      await ctx.placeSplitBookOrders(bot.id, symbol, 'SELL', askP, qty, true, sliceQty, bot.traderTier, true, true);
    }
    bidP = TickSystem.stepDown(bidP, false, tick);
    askP = TickSystem.stepUp(askP, false, tick);
  }

  // 2) 無腦主動：不管價格，照量能機率隨機挑一邊吃
  if (rng.next() < takeProb) {
    const wantBuy = inv <= 0 ? true : rng.next() < 0.5;
    const best = wantBuy ? ob.asks[0] : ob.bids[0];
    if (!best || best.price <= 0) return;
    if (wantBuy) {
      if (inv >= maxLong) return;
      const afford = Math.floor(acc.buyingPower / (best.price * 1000));
      const qty = Math.min(drawTakeQty(), maxLong - inv, Math.max(0, afford));
      if (qty > 0) await ctx.safeTakeOrder(bot.id, symbol, 'BUY', best.price, qty, bot.traderTier);
    } else {
      if (inv <= 0) return;
      const qty = Math.min(drawTakeQty(), inv);
      if (qty > 0) await ctx.safeTakeOrder(bot.id, symbol, 'SELL', best.price, qty, bot.traderTier);
    }
  }
}

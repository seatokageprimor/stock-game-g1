import { OrderRejectError, type LocalMarketAdapter } from '../core/LocalMarketAdapter';
import { TickSystem } from '../core/TickSystem';
import { FUTURES_MULTIPLIER, FUTURES_SYMBOL } from '../config/stocks';
import type { OrderBookSnapshot, OrderSide, TraderTier } from '../types/market';
import type { BotProfile } from './bots.config';
import {
  executeActiveEtfFundStrategy,
  executeCtaTrendFundStrategy,
  executeForeignTechFearStrategy,
  executeFuturesMarketMakerStrategy,
  executeGeminiAlphaQuantStrategy,
  executeIndexPairArbStrategy,
  executeMomentumWhaleStrategy,
  executeOvernightDayTraderStrategy,
  executePassiveLongFundStrategy,
  executePropDealerStrategy,
  executeRetailMobStrategy,
  executeRetailSwarmStrategy,
  executeValueInstitutionStrategy,
  getMomentumWhaleMaxLots,
  computeSupportResistanceLevels,
  type DiagReason,
  type DipBuyState,
  type StrategyContext,
  type SupportResistanceLevels,
  type WhalePhase,
  type WhaleState,
} from './strategies';

export type { DiagReason, WhalePhase, WhaleState } from './strategies';

const DEALER_ACCOUNT_ID = 'prop_dealer_1';

export interface LevelHealthState {
  anchorPrice: number;
  askRemaining: number;
  bidRemaining: number;
}

export interface PassiveContribution {
  buyQty: number;
  sellQty: number;
}

export interface EcosystemSnapshotState {
  whales: Record<string, WhaleState[]>;
  instFairValues?: Record<string, number>;
  rollingHighs?: Record<string, number>;
  levelHealth?: Record<string, LevelHealthState>;
  passiveOrderIds?: Record<string, string[]>;
  passiveBookBySymbol?: Record<string, Record<string, PassiveContribution>>;
  dayOpenGapShift?: Record<string, { day: number; pct: number }>;
}

export class MarketMakerBot {
  private market: LocalMarketAdapter;
  private passiveOrderIds = new Map<string, string[]>();
  private restingPassiveQtyBySymbol = new Map<string, Map<string, number>>();
  private lastSessionBySymbol = new Map<string, string>();
  private tickLevelAllocated = new Map<string, number>();
  private passiveBookBySymbol = new Map<string, Map<string, PassiveContribution>>();
  private whalesBySymbol = new Map<string, WhaleState[]>();
  private instFairValues = new Map<string, number>();
  private rollingHighs = new Map<string, number>();
  private levelHealth = new Map<string, LevelHealthState>();
  private dipBuyState = new Map<string, DipBuyState>();
  private limitLockCountByDay = new Map<string, { day: number; count: number }>();
  private tickHigh20Cache = new Map<string, number>();
  private tickMaCache = new Map<string, SupportResistanceLevels>();
  private dayOpenGapShift = new Map<string, { day: number; pct: number }>();
  private strategyCtx: StrategyContext;

  diagnosticsEnabled = false;
  private diagCounts = new Map<string, number>();
  private crisisRolledDay = 0;

  constructor(market: LocalMarketAdapter) {
    this.market = market;
    this.strategyCtx = {
      market: this.market,
      rng: this.market.rng,
      trackPassive: (sym, id) => this.trackPassive(sym, id),
      placeSplitBookOrders: (accId, sym, side, price, qty, isDeep, slice, tier, postOnly, bypassLevelGate) =>
        this.placeSplitBookOrders(accId, sym, side, price, qty, isDeep, slice, tier, postOnly, bypassLevelGate),
      safeTakeOrder: (accId, sym, side, price, qty, tier) =>
        this.safeTakeOrder(accId, sym, side, price, qty, tier),
      getWhaleState: (sym, bot) => this.getOrCreateWhaleState(sym, bot),
      getDrawdownFromHigh: (sym, currentPrice) => this.getDrawdownFromHigh(sym, currentPrice),
      getSupportResistanceLevels: (sym) => this.getSupportResistanceLevels(sym),
      getDipBuyState: (accId, sym, day) => this.getOrResetDipBuyState(accId, sym, day),
      canOpenWhaleSymbol: (botId, sym, newsBias) => this.canOpenWhaleSymbol(botId, sym, newsBias),
      recordDiag: (sym, botId, reason) => this.recordDiag(sym, botId, reason),
    };
  }

  private getSupportResistanceLevels(symbol: string): SupportResistanceLevels {
    let cached = this.tickMaCache.get(symbol);
    if (!cached) {
      cached = computeSupportResistanceLevels(this.market, symbol);
      this.tickMaCache.set(symbol, cached);
    }
    return cached;
  }

  private getDrawdownFromHigh(symbol: string, currentPrice: number): number {
    if (this.market.isFuturesSymbol(symbol) || currentPrice <= 0) return 0;
    let recentHigh = this.tickHigh20Cache.get(symbol);
    if (recentHigh === undefined) {
      const candles = this.market.getCandles(symbol, 20, '1D');
      recentHigh = currentPrice;
      for (let i = 0; i < candles.length; i++) {
        if (candles[i].high > recentHigh) {
          recentHigh = candles[i].high;
        }
      }
      this.tickHigh20Cache.set(symbol, recentHigh);
    } else if (currentPrice > recentHigh) {
      recentHigh = currentPrice;
      this.tickHigh20Cache.set(symbol, recentHigh);
    }
    return recentHigh > 0 ? Math.max(0, (recentHigh - currentPrice) / recentHigh) : 0;
  }

  private recordDiag(symbol: string, botId: string, reason: DiagReason): void {
    if (!this.diagnosticsEnabled) return;
    const day = this.market.getGameClock().tradingDay;
    const key = `${day}|${symbol}|${botId}|${reason}`;
    this.diagCounts.set(key, (this.diagCounts.get(key) ?? 0) + 1);
  }

  private recordRejectError(symbol: string, botId: string, err: unknown): void {
    if (!this.diagnosticsEnabled) return;
    if (err instanceof OrderRejectError) {
      if (err.code === 'MARGIN') {
        this.recordDiag(symbol, botId, 'REJECT_MARGIN');
        return;
      }
      if (err.code === 'PRICE') {
        this.recordDiag(symbol, botId, 'REJECT_PRICE');
        return;
      }
    }
    this.recordDiag(symbol, botId, 'REJECT_OTHER');
  }

  getDiagnostics(): Record<string, number> {
    return Object.fromEntries(this.diagCounts.entries());
  }

  resetDiagnostics(): void {
    this.diagCounts.clear();
  }

  getWhaleStatesSnapshot(): Array<{
    symbol: string;
    accountId: string;
    phase: WhalePhase;
    ticksLeft: number;
    targetLots?: number;
    dumpStage?: 'EARLY' | 'LATE';
    cooldownUntilDay?: number;
    qty: number;
  }> {
    const rows: Array<{
      symbol: string;
      accountId: string;
      phase: WhalePhase;
      ticksLeft: number;
      targetLots?: number;
      dumpStage?: 'EARLY' | 'LATE';
      cooldownUntilDay?: number;
      qty: number;
    }> = [];
    for (const [symbol, list] of this.whalesBySymbol.entries()) {
      for (const w of list) {
        const qty = this.market.getAccountState(w.accountId).positions[symbol]?.quantity ?? 0;
        rows.push({
          symbol,
          accountId: w.accountId,
          phase: w.phase,
          ticksLeft: w.ticksLeft,
          targetLots: w.targetLots,
          dumpStage: w.dumpStage,
          cooldownUntilDay: w.cooldownUntilDay,
          qty,
        });
      }
    }
    return rows;
  }

  private canOpenWhaleSymbol(botId: string, symbol: string, newsBias: number): boolean {
    if (this.market.isFuturesSymbol(symbol) || this.market.isEtfSymbol(symbol)) return true;

    const acc = this.market.getAccountState(botId);
    const currentQty = acc.positions[symbol]?.quantity ?? 0;
    if (currentQty !== 0) return true;

    // 1) 專注檔數上限：每隻主力／對沖基金最多同時操作 5 檔（有持倉或正在吸籌／拉抬／放空）
    let activeCount = 0;
    for (const [sym, pos] of Object.entries(acc.positions)) {
      if (this.market.isFuturesSymbol(sym) || this.market.isEtfSymbol(sym)) continue;
      if (pos.quantity !== 0) {
        activeCount += 1;
      }
    }
    if (activeCount < 5) {
      for (const [sym, list] of this.whalesBySymbol.entries()) {
        if ((acc.positions[sym]?.quantity ?? 0) !== 0) continue;
        const st = list.find((w) => w.accountId === botId);
        if (st && (st.phase === 'ACCUMULATE' || st.phase === 'PUMP' || (st.phase === 'DUMP' && (st.targetLots ?? 0) < 0))) {
          activeCount += 1;
        }
      }
    }
    if (activeCount >= 5) return false;

    // 2) 防擁擠：權值不限；中型同群組限 3 家；小型同群組限 2 家（強烈新聞催化例外）
    const capTier = this.market.getStockCapTier(symbol);
    if (capTier !== 'LARGE' && Math.abs(newsBias) <= 0.45) {
      const targetGroup = this.market.getBotProfiles().find((b) => b.id === botId)?.group;
      const whaleBots = this.market
        .getBotProfiles()
        .filter((b) => b.strategy === 'MOMENTUM_WHALE' && (!targetGroup || b.group === targetGroup));
      let othersActive = 0;
      const list = this.whalesBySymbol.get(symbol) ?? [];
      for (const b of whaleBots) {
        if (b.id === botId) continue;
        const oQty = this.market.getAccountState(b.id).positions[symbol]?.quantity ?? 0;
        const oState = list.find((w) => w.accountId === b.id);
        if (
          oQty !== 0 ||
          (oState && (oState.phase === 'ACCUMULATE' || oState.phase === 'PUMP'))
        ) {
          othersActive += 1;
        }
      }
      const maxSameGroup = capTier === 'MID' ? 3 : 2;
      if (othersActive >= maxSameGroup) return false;
    }

    return true;
  }

  private getOrResetDipBuyState(accountId: string, symbol: string, day: number): DipBuyState {
    const key = `${accountId}|${symbol}`;
    let st = this.dipBuyState.get(key);
    if (!st || st.day !== day) {
      st = { day, attempts: 0, cooldown: 0 };
      this.dipBuyState.set(key, st);
    }
    return st;
  }

  private getBaseLevelHealth(symbol: string): number {
    const capTier = this.market.getStockCapTier(symbol);
    const rand = this.market.rng.next();
    if (capTier === 'LARGE') return 900 + Math.floor(rand * 250);
    if (capTier === 'MID') return 180 + Math.floor(rand * 70);
    return 55 + Math.floor(rand * 30);
  }

  private syncLevelHealth(symbol: string, lastPrice: number): LevelHealthState {
    let state = this.levelHealth.get(symbol);
    if (!state || state.anchorPrice !== lastPrice) {
      const base = this.getBaseLevelHealth(symbol);
      state = {
        anchorPrice: lastPrice,
        askRemaining: base,
        bidRemaining: base,
      };
      this.levelHealth.set(symbol, state);
    }
    return state;
  }

  private recordPassiveContribution(
    symbol: string,
    accountId: string,
    side: 'BUY' | 'SELL',
    qty: number
  ): void {
    if (qty <= 0) return;
    let symMap = this.passiveBookBySymbol.get(symbol);
    if (!symMap) {
      symMap = new Map();
      this.passiveBookBySymbol.set(symbol, symMap);
    }
    const prev = symMap.get(accountId) ?? { buyQty: 0, sellQty: 0 };
    if (side === 'BUY') {
      prev.buyQty += qty;
    } else {
      prev.sellQty += qty;
    }
    symMap.set(accountId, prev);
  }

  private getOrCreateWhaleState(symbol: string, bot: BotProfile): WhaleState {
    let list = this.whalesBySymbol.get(symbol);
    if (!list) {
      list = [];
      this.whalesBySymbol.set(symbol, list);
    }
    let state = list.find((w) => w.accountId === bot.id);
    if (!state) {
      const rng = this.market.rng;
      const initQty = this.market.getAccountState(bot.id).positions[symbol]?.quantity ?? 0;
      const isFutures = this.market.isFuturesSymbol(symbol);
      const floatLots = isFutures
        ? 500_000
        : (this.market.getStockValuation(symbol)?.fundamental.floatLots ?? 200_000);
      const maxWhalePos = getMomentumWhaleMaxLots(this.market, bot, symbol, floatLots);

      let initPhase: WhalePhase = 'ACCUMULATE';
      let initBias = 0.2;
      let initTargetLots: number | undefined;
      let initDumpStage: 'EARLY' | 'LATE' | undefined;
      let initDumpStartQty: number | undefined;

      if (bot.strategy === 'OVERNIGHT_DAY_TRADER') {
        initPhase = 'ACCUMULATE';
        initBias = 0.75;
      } else if (bot.id.includes('2')) {
        initPhase = 'ACCUMULATE';
        initBias = -0.85;
      } else if (bot.strategy === 'MOMENTUM_WHALE' && bot.group === 'FOREIGN') {
        if (initQty >= maxWhalePos * 0.7) {
          initPhase = 'DUMP';
          initBias = -0.7;
          initTargetLots = 0;
          initDumpStage = 'EARLY';
          initDumpStartQty = initQty;
        } else {
          initPhase = 'ACCUMULATE';
          initBias = bot.id === 'event_arb_hf' ? (rng.next() - 0.45) * 1.1 : 0.7;
        }
      } else {
        initPhase = rng.next() < 0.65 ? 'ACCUMULATE' : 'PUMP';
        initBias = 0.65;
      }

      state = {
        accountId: bot.id,
        phase: initPhase,
        ticksLeft: 24 + Math.floor(rng.next() * 36),
        targetQty: Math.round(900 * bot.aggression),
        bias: initBias,
        trackedDay: this.market.getGameClock().tradingDay,
        standDownToday: false,
        standDownPrice: 0,
        overnightDumpTarget: bot.strategy === 'OVERNIGHT_DAY_TRADER' && initQty > 0 ? initQty : 0,
        targetLots: initTargetLots,
        dumpStage: initDumpStage,
        dumpStartQty: initDumpStartQty,
      };
      list.push(state);
    }
    return state;
  }

  exportPhases(): EcosystemSnapshotState {
    const whales: Record<string, WhaleState[]> = {};
    for (const [sym, list] of this.whalesBySymbol.entries()) {
      whales[sym] = structuredClone(list);
    }
    const instFairValues: Record<string, number> = {};
    for (const [sym, val] of this.instFairValues.entries()) {
      instFairValues[sym] = val;
    }
    const rollingHighs: Record<string, number> = {};
    for (const [sym, val] of this.rollingHighs.entries()) {
      rollingHighs[sym] = val;
    }
    const levelHealth: Record<string, LevelHealthState> = {};
    for (const [sym, st] of this.levelHealth.entries()) {
      levelHealth[sym] = structuredClone(st);
    }
    const passiveOrderIds: Record<string, string[]> = {};
    for (const [sym, ids] of this.passiveOrderIds.entries()) {
      passiveOrderIds[sym] = [...ids];
    }
    const passiveBookBySymbol: Record<string, Record<string, PassiveContribution>> = {};
    for (const [sym, symMap] of this.passiveBookBySymbol.entries()) {
      const rec: Record<string, PassiveContribution> = {};
      for (const [accId, contrib] of symMap.entries()) {
        rec[accId] = { ...contrib };
      }
      passiveBookBySymbol[sym] = rec;
    }
    const dayOpenGapShift: Record<string, { day: number; pct: number }> = {};
    for (const [sym, entry] of this.dayOpenGapShift.entries()) {
      dayOpenGapShift[sym] = { ...entry };
    }
    return { whales, instFairValues, rollingHighs, levelHealth, passiveOrderIds, passiveBookBySymbol, dayOpenGapShift };
  }

  importPhases(saved?: EcosystemSnapshotState): void {
    if (saved?.whales) {
      this.whalesBySymbol.clear();
      for (const [sym, list] of Object.entries(saved.whales)) {
        if (Array.isArray(list)) {
          this.whalesBySymbol.set(sym, structuredClone(list));
        }
      }
    }
    if (saved?.instFairValues) {
      this.instFairValues.clear();
      for (const [sym, val] of Object.entries(saved.instFairValues)) {
        if (Number.isFinite(val) && val > 0) {
          this.instFairValues.set(sym, val);
        }
      }
    }
    if (saved?.rollingHighs) {
      this.rollingHighs.clear();
      for (const [sym, val] of Object.entries(saved.rollingHighs)) {
        if (Number.isFinite(val) && val > 0) {
          this.rollingHighs.set(sym, val);
        }
      }
    }
    if (saved?.levelHealth) {
      this.levelHealth.clear();
      for (const [sym, st] of Object.entries(saved.levelHealth)) {
        if (st && Number.isFinite(st.anchorPrice)) {
          this.levelHealth.set(sym, structuredClone(st));
        }
      }
    }
    if (saved?.passiveOrderIds) {
      this.passiveOrderIds.clear();
      for (const [sym, ids] of Object.entries(saved.passiveOrderIds)) {
        if (Array.isArray(ids)) {
          this.passiveOrderIds.set(sym, [...ids]);
        }
      }
    }
    if (saved?.passiveBookBySymbol) {
      this.passiveBookBySymbol.clear();
      for (const [sym, rec] of Object.entries(saved.passiveBookBySymbol)) {
        const symMap = new Map<string, PassiveContribution>();
        for (const [accId, contrib] of Object.entries(rec)) {
          symMap.set(accId, { ...contrib });
        }
        this.passiveBookBySymbol.set(sym, symMap);
      }
    }
    if (saved?.dayOpenGapShift) {
      this.dayOpenGapShift.clear();
      for (const [sym, entry] of Object.entries(saved.dayOpenGapShift)) {
        if (entry && Number.isFinite(entry.day) && Number.isFinite(entry.pct)) {
          this.dayOpenGapShift.set(sym, { day: entry.day, pct: entry.pct });
        }
      }
    }
  }

  private getInstFairValue(symbol: string, refPrice: number, ob: ReturnType<LocalMarketAdapter['getOrderBook']>): number {
    const rng = this.market.rng;
    if (this.market.isFuturesSymbol(symbol)) {
      const session = this.market.getGameClock().session;
      const spotIndex =
        session === 'PRE_OPEN' || session === 'PRE_CLOSE'
          ? this.market.getSimulatedIndexPoints()
          : this.market.getIndexQuote().lastPoints;
      const settleInfo = this.market.getFuturesSettlementInfo();
      const basisNoise = settleInfo.isSettlementDay ? 0 : (rng.next() - 0.48) * 15;
      return TickSystem.snapPrice(
        Math.max(ob.limitDown, Math.min(ob.limitUp, spotIndex + basisNoise)),
        true
      );
    }

    const valuation = this.market.getStockValuation(symbol);
    const fundamentalTarget = valuation?.effectiveFairValue ?? refPrice;
    const bandLow = valuation?.fairValueLow ?? refPrice * 0.8;
    const bandHigh = valuation?.fairValueHigh ?? refPrice * 1.25;

    let fv = this.instFairValues.get(symbol);
    if (!fv || !Number.isFinite(fv) || fv < bandLow * 0.7 || fv > bandHigh * 1.3) {
      const initNoise = (rng.next() - 0.5) * 0.02;
      fv = TickSystem.snapPrice(
        Math.max(bandLow, Math.min(bandHigh, fundamentalTarget * (1 + initNoise))),
        false
      );
      this.instFairValues.set(symbol, fv);
      return fv;
    }

    if (rng.next() < 0.16) {
      const pull = (fundamentalTarget - fv) * 0.08;
      const trendDrift = fundamentalTarget * (rng.next() - 0.5) * 0.005;
      const nextFv = TickSystem.snapPrice(
        Math.max(bandLow, Math.min(bandHigh, fv + pull + trendDrift)),
        false
      );
      this.instFairValues.set(symbol, nextFv);
      return nextFv;
    }
    return fv;
  }

  panicWhales(): void {
    const bots = this.market.getBotProfiles().filter((b) => b.strategy === 'MOMENTUM_WHALE');
    for (const { symbol } of this.market.getRegisteredSymbols()) {
      for (const b of bots) {
        const w = this.getOrCreateWhaleState(symbol, b);
        w.phase = 'DUMP';
        w.ticksLeft = 90;
        w.panicTicks = 90;
        w.bias = -1;
        w.standDownToday = false;
        w.standDownPrice = 0;
      }
    }
  }

  async tick(): Promise<void> {
    const session = this.market.getGameClock().session;
    if (session === 'CLOSED') return;

    const tradingDay = this.market.getGameClock().tradingDay;
    if (this.crisisRolledDay !== tradingDay) {
      this.crisisRolledDay = tradingDay;
      if (tradingDay > 1 && this.market.rng.next() < 0.005) {
        this.market.triggerFinancialCrisis();
        this.panicWhales();
      }
    }

    this.tickLevelAllocated.clear();
    const bots = this.market.getBotProfiles();
    const symbols = this.market.getRegisteredSymbols();

    const orderedSymbols = [
      ...symbols.filter((s) => !s.isFutures),
      ...symbols.filter((s) => s.isFutures),
    ];

    for (const { symbol } of orderedSymbols) {
      if (session === 'PRE_OPEN' || session === 'PRE_CLOSE') {
        await this.tickCallAuctionSymbol(symbol, session, bots);
      } else {
        await this.tickSymbol(symbol, bots);
      }
    }

    if (session === 'TRADING') {
      await this.rebalanceDealerEtfHedge();
      await this.rebalanceHedgeFundFuturesHedge(bots);
      for (const bot of bots) {
        if (bot.strategy === 'INDEX_PAIR_ARB') {
          await executeIndexPairArbStrategy(this.strategyCtx, bot);
        }
      }
    }
  }

  private async rebalanceDealerEtfHedge(): Promise<void> {
    const etfSymbols = this.market.getRegisteredSymbols().filter((s) => s.isEtf);
    if (etfSymbols.length === 0) return;

    const state = this.market.getAccountState(DEALER_ACCOUNT_ID);
    let exposure = 0;
    for (const inst of etfSymbols) {
      const qty = state.positions[inst.symbol]?.quantity ?? 0;
      if (qty === 0) continue;
      const ob = this.market.getOrderBook(inst.symbol);
      if (ob.lastPrice <= 0) continue;
      const leverage = inst.etfLeverage ?? 1;
      exposure += qty * 1000 * ob.lastPrice * leverage;
    }

    const futOb = this.market.getOrderBook(FUTURES_SYMBOL);
    if (futOb.lastPrice <= 0) return;

    const rawTarget = -Math.round(exposure / (futOb.lastPrice * FUTURES_MULTIPLIER));
    const target = Math.max(-5_000, Math.min(5_000, rawTarget));
    const futPos = state.positions[FUTURES_SYMBOL];
    const current = futPos?.quantity ?? 0;
    const delta = target - current;
    const deadband = Math.max(3, Math.round(Math.abs(target) * 0.05));
    if (Math.abs(delta) < deadband) return;

    if (futPos?.initialMargin && futPos.initialMargin > 0) {
      const remaining = futPos.initialMargin + futPos.unrealizedPnl;
      if (remaining < futPos.initialMargin * 0.6) return;
    }

    const bot = this.market.getBotProfiles().find((b) => b.id === DEALER_ACCOUNT_ID);
    let remaining = Math.min(499, Math.abs(delta));
    const side: 'BUY' | 'SELL' = delta > 0 ? 'BUY' : 'SELL';
    while (remaining > 0) {
      const chunk = Math.min(499, remaining);
      try {
        await this.market.placeOrder({
          accountId: DEALER_ACCOUNT_ID,
          symbol: FUTURES_SYMBOL,
          side,
          type: 'MARKET',
          quantity: chunk,
          traderTier: bot?.traderTier ?? 'INSTITUTIONAL',
        });
        remaining -= chunk;
      } catch (err) {
        this.recordRejectError(FUTURES_SYMBOL, DEALER_ACCOUNT_ID, err);
        break;
      }
    }
  }

  /** 外資對沖基金動態台指期避險：平時對沖 60% 現貨 Beta 曝險，恐慌／海嘯期間拉高至 75%～85% */
  private async rebalanceHedgeFundFuturesHedge(bots: BotProfile[]): Promise<void> {
    const futOb = this.market.getOrderBook(FUTURES_SYMBOL);
    if (futOb.lastPrice <= 0) return;

    const fearIndex = this.market.getMarketSentiment().fearIndex;
    const hedgeRatio = fearIndex >= 78 ? 0.85 : fearIndex >= 68 ? 0.75 : 0.6;
    const hfBots = bots.filter((b) => b.group === 'FOREIGN' && b.strategy === 'MOMENTUM_WHALE');

    for (const bot of hfBots) {
      const state = this.market.getAccountState(bot.id);
      let netBetaExposure = 0;
      for (const [sym, pos] of Object.entries(state.positions)) {
        if (pos.quantity === 0 || this.market.isFuturesSymbol(sym) || this.market.isEtfSymbol(sym)) continue;
        const ob = this.market.getOrderBook(sym);
        if (ob.lastPrice <= 0) continue;
        const beta = Math.max(0.6, Math.min(1.6, this.market.getSymbolBeta(sym)));
        netBetaExposure += pos.quantity * 1000 * ob.lastPrice * beta;
      }

      const rawTarget = -Math.round((netBetaExposure * hedgeRatio) / (futOb.lastPrice * FUTURES_MULTIPLIER));
      const target = Math.max(-25_000, Math.min(25_000, rawTarget));
      const futPos = state.positions[FUTURES_SYMBOL];
      const current = futPos?.quantity ?? 0;
      const delta = target - current;
      const deadband = Math.max(5, Math.round(Math.abs(target) * 0.04));
      if (Math.abs(delta) < deadband) continue;

      if (futPos?.initialMargin && futPos.initialMargin > 0) {
        const remainingMargin = futPos.initialMargin + futPos.unrealizedPnl;
        if (remainingMargin < futPos.initialMargin * 0.6) continue;
      }

      const side: 'BUY' | 'SELL' = delta > 0 ? 'BUY' : 'SELL';
      const orderQty = Math.min(499, Math.abs(delta));
      if (orderQty <= 0) continue;
      try {
        await this.market.placeOrder({
          accountId: bot.id,
          symbol: FUTURES_SYMBOL,
          side,
          type: 'MARKET',
          quantity: orderQty,
          traderTier: bot.traderTier,
        });
      } catch (err) {
        this.recordRejectError(FUTURES_SYMBOL, bot.id, err);
      }
    }
  }

  private async tickCallAuctionSymbol(
    symbol: string,
    session: 'PRE_OPEN' | 'PRE_CLOSE',
    bots: BotProfile[]
  ): Promise<void> {
    const params = this.market.getMarketMakerParams(symbol);
    if (!params.enabled) return;

    await this.clearPassiveOrders(symbol);
    this.passiveBookBySymbol.delete(symbol);
    this.restingPassiveQtyBySymbol.delete(symbol);
    this.tickHigh20Cache.delete(symbol);
    this.tickMaCache.delete(symbol);
    this.lastSessionBySymbol.set(symbol, session);

    const rng = this.market.rng;
    const isFutures = this.market.isFuturesSymbol(symbol);
    const ob = this.market.getOrderBook(symbol);
    const refPrice = this.market.getRefPrice(symbol);
    const fairValue = this.getInstFairValue(symbol, refPrice, ob);
    const valuation = this.market.getStockValuation(symbol);
    const newsBias = valuation?.news.momentumBias ?? 0;
    const regimeBias = valuation ? Math.sin(valuation.fundamental.regimePhase) * 0.35 : 0;
    const liqScale = isFutures ? 1.5 : (valuation?.fundamental.liquidityScore ?? 1.8);
    const floatLots = isFutures ? 500_000 : (valuation?.fundamental.floatLots ?? 200_000);
    const anchor = isFutures
      ? fairValue
      : session === 'PRE_OPEN'
        ? refPrice
        : ob.lastPrice;

    if (isFutures) {
      const futMmBot = bots.find((b) => b.strategy === 'FUTURES_MARKET_MAKER');
      if (futMmBot) {
        await executeFuturesMarketMakerStrategy(this.strategyCtx, futMmBot, symbol, fairValue, 0);
      }
    } else {
      const dealerBot = bots.find((b) => b.strategy === 'PROP_DEALER');
      if (dealerBot) {
        await executePropDealerStrategy(this.strategyCtx, dealerBot, symbol, refPrice, newsBias, liqScale);
      }
      for (const pBot of bots) {
        if (pBot.strategy === 'PASSIVE_LONG_FUND') {
          await executePassiveLongFundStrategy(this.strategyCtx, pBot, symbol, refPrice, newsBias, liqScale, floatLots);
        } else if (pBot.strategy === 'ACTIVE_ETF_FUND') {
          await executeActiveEtfFundStrategy(this.strategyCtx, pBot, symbol, refPrice, newsBias, liqScale, floatLots);
        } else if (pBot.strategy === 'OVERNIGHT_DAY_TRADER') {
          await executeOvernightDayTraderStrategy(this.strategyCtx, pBot, symbol, refPrice, newsBias, floatLots);
        } else if (pBot.strategy === 'RETAIL_MOB') {
          await executeRetailMobStrategy(this.strategyCtx, pBot, symbol, liqScale, floatLots);
        } else if (pBot.strategy === 'FOREIGN_TECH_FEAR') {
          await executeForeignTechFearStrategy(
            this.strategyCtx,
            pBot,
            symbol,
            refPrice,
            refPrice,
            this.market.getRecentTrades(symbol, 15),
            liqScale,
            floatLots
          );
        }
      }
    }

    for (const ctaBot of bots) {
      if (ctaBot.strategy !== 'CTA_TREND_FUND') continue;
      const pts = this.market.getIntradayPoints(symbol);
      const auctionVwap = pts.length > 0 ? pts[pts.length - 1].vwap : refPrice;
      await executeCtaTrendFundStrategy(
        this.strategyCtx,
        ctaBot,
        symbol,
        refPrice,
        auctionVwap,
        newsBias,
        floatLots,
        true
      );
    }

    const capTier = this.market.getStockCapTier(symbol);
    const valueBots = bots.filter((b) => b.strategy === 'VALUE_INSTITUTION' && !isFutures);
    const instMax = this.market.getInstMaxLots(symbol);
    const shift = fairValue * (newsBias * 0.015 + regimeBias * 0.01);

    let openGapPct = 0;
    if (session === 'PRE_OPEN') {
      const tradingDay = this.market.getGameClock().tradingDay;
      let gapEntry = this.dayOpenGapShift.get(symbol);
      if (!gapEntry || gapEntry.day !== tradingDay) {
        const maxGap = capTier === 'LARGE' ? 0.009 : capTier === 'MID' ? 0.014 : 0.018;
        gapEntry = { day: tradingDay, pct: (rng.next() * 2 - 1) * maxGap };
        this.dayOpenGapShift.set(symbol, gapEntry);
      }
      openGapPct = gapEntry.pct;
    }

    // 開盤試撮基準價採 90% 昨收＋10% 基本面（再加每日依市值分級微調之開盤亂數偏移）；收盤試撮直接錨定 13:00 最後成交價
    const anchorWeight = isFutures ? 0.85 : session === 'PRE_OPEN' ? 0.90 : 1.0;
    const rawAnchor = (anchor * anchorWeight + (fairValue + shift) * (1 - anchorWeight)) * (1 + openGapPct);
    const auctionAnchor = TickSystem.snapPrice(
      Math.max(
        ob.limitDown,
        Math.min(ob.limitUp, rawAnchor)
      ),
      isFutures
    );
    const tierBaseQty = isFutures
      ? 7
      : Math.max(5, Math.min(900, Math.round(instMax * 0.0032 * Math.sqrt(liqScale))));

    for (const vBot of valueBots) {
      const tierWeight =
        capTier === 'SMALL'
          ? 0.25
          : capTier === 'LARGE'
            ? vBot.group === 'FOREIGN'
              ? 1.25
              : 0.35
            : vBot.group === 'TRUST'
              ? 1.35
              : 0.45;

      const instInv = this.market.getAccountState(vBot.id).positions[symbol]?.quantity ?? 0;
      if (instInv >= instMax) this.recordDiag(symbol, vBot.id, 'SKIP_POSITION_CAP');
      if (instInv <= -instMax) this.recordDiag(symbol, vBot.id, 'SKIP_POSITION_CAP');

      let bidP = auctionAnchor;
      let askP = auctionAnchor;
      const wallWeight = session === 'PRE_OPEN' ? 0.54 : 0.45;
      for (let lvl = 1; lvl <= 5; lvl++) {
        const levelQty = Math.max(2, Math.round(tierBaseQty * lvl * vBot.aggression * tierWeight * wallWeight));
        if (TickSystem.isValidPrice(bidP, ob.limitUp, ob.limitDown, isFutures) && instInv < instMax) {
          await this.placeSplitBookOrders(vBot.id, symbol, 'BUY', bidP, levelQty, false, Math.max(5, Math.round(tierBaseQty * 0.25)), vBot.traderTier, false);
        }
        if (TickSystem.isValidPrice(askP, ob.limitUp, ob.limitDown, isFutures) && instInv > -instMax) {
          await this.placeSplitBookOrders(vBot.id, symbol, 'SELL', askP, levelQty, false, Math.max(5, Math.round(tierBaseQty * 0.25)), vBot.traderTier, false);
        }
        bidP = TickSystem.stepDown(bidP, isFutures);
        askP = TickSystem.stepUp(askP, isFutures);
      }
    }

    const whaleBots = bots.filter((b) => b.strategy === 'MOMENTUM_WHALE');
    const retailBot = bots.find((b) => b.strategy === 'RETAIL_SWARM');

    // 放行對沖基金與主力大戶於開盤與收盤集合競價均能掛單定價，但方向須符合其目前階段（吸籌/拉抬不掛賣）
    if ((session === 'PRE_OPEN' || session === 'PRE_CLOSE') && whaleBots.length > 0 && retailBot) {
      const bullThreshold = 0.5 - (newsBias + regimeBias) * 0.22;
      const isBullishBias = rng.next() > bullThreshold;
      const eligibleWhales = whaleBots.filter((b) => {
        const bQty = this.market.getAccountState(b.id).positions[symbol]?.quantity ?? 0;
        if (bQty === 0 && !this.canOpenWhaleSymbol(b.id, symbol, newsBias)) return false;
        const st = this.getOrCreateWhaleState(symbol, b);
        if (isBullishBias) {
          return st.phase === 'ACCUMULATE' || st.phase === 'PUMP' || st.phase === 'COVER';
        }
        return st.phase === 'DUMP';
      });
      const chosenWhale =
        eligibleWhales.length > 0
          ? eligibleWhales[Math.floor(rng.next() * eligibleWhales.length)]
          : null;
      const counterBot = isFutures
        ? (whaleBots.find((b) => chosenWhale && b.id !== chosenWhale.id) ?? retailBot)
        : retailBot;
      const baseTick = TickSystem.getTickSize(auctionAnchor, isFutures);
      const offsetTicks = Math.floor(rng.next() * 3) - 1 + Math.round((newsBias + regimeBias) * 1.5);
      const crossPrice = TickSystem.snapPrice(
        Math.max(ob.limitDown, Math.min(ob.limitUp, auctionAnchor + offsetTicks * baseTick)),
        isFutures
      );

      if (chosenWhale && TickSystem.isValidPrice(crossPrice, ob.limitUp, ob.limitDown, isFutures)) {
        const crossQty = isFutures
          ? 4 + Math.floor(rng.next() * 8)
          : Math.max(6, Math.round(tierBaseQty * 0.45));
        try {
          const o1 = await this.market.placeOrder({
            accountId: chosenWhale.id,
            symbol,
            side: isBullishBias ? 'BUY' : 'SELL',
            type: 'LIMIT',
            price: crossPrice,
            quantity: Math.min(499, crossQty),
            traderTier: chosenWhale.traderTier,
          });
          this.recordDiag(symbol, chosenWhale.id, 'PLACED_PASSIVE');
          if (o1.status === 'OPEN' || o1.status === 'PARTIAL') this.trackPassive(symbol, o1.id);
        } catch (err) {
          this.recordRejectError(symbol, chosenWhale.id, err);
        }

        try {
          const o2 = await this.market.placeOrder({
            accountId: counterBot.id,
            symbol,
            side: isBullishBias ? 'SELL' : 'BUY',
            type: 'LIMIT',
            price: crossPrice,
            quantity: Math.min(499, Math.max(2, Math.round(crossQty * 0.85))),
            traderTier: counterBot.traderTier,
          });
          this.recordDiag(symbol, counterBot.id, 'PLACED_PASSIVE');
          if (o2.status === 'OPEN' || o2.status === 'PARTIAL') this.trackPassive(symbol, o2.id);
        } catch (err) {
          this.recordRejectError(symbol, counterBot.id, err);
        }
      }

      // 讓其餘主力／對沖基金（依各自階段想買或想賣的部位分散部分到開收盤試撮）與散戶兩派積極參與定價
      if (!isFutures) {
        const isEtf = this.market.isEtfSymbol(symbol);
        if (!isEtf) {
          for (const wBot of whaleBots) {
            if (chosenWhale && wBot.id === chosenWhale.id) continue;
            const wAcc = this.market.getAccountState(wBot.id);
            const wQty = wAcc.positions[symbol]?.quantity ?? 0;
            if (wQty === 0 && !this.canOpenWhaleSymbol(wBot.id, symbol, newsBias)) continue;
            const st = this.getOrCreateWhaleState(symbol, wBot);
            if (st.phase === 'COOLDOWN') continue;
            const wSide: 'BUY' | 'SELL' = st.phase === 'DUMP' ? 'SELL' : 'BUY';
            const isAggressivePhase = st.phase === 'PUMP' || (st.phase === 'DUMP' && st.dumpStage === 'LATE');
            const isForeignAccumOrEarly =
              wBot.group === 'FOREIGN' &&
              (st.phase === 'ACCUMULATE' || (st.phase === 'DUMP' && st.dumpStage !== 'LATE'));
            const whaleMult = isForeignAccumOrEarly ? 1.15 : isAggressivePhase ? 0.45 : 0.40;
            const whaleCap = isForeignAccumOrEarly ? 1_200 : 499;
            const whaleAuctionQty = Math.min(
              whaleCap,
              Math.max(4, Math.round(tierBaseQty * whaleMult))
            );

            let maxAvail = whaleAuctionQty;
            if (wSide === 'SELL') {
              const borrowAvail = this.market.getStockBorrowStatus(symbol).availableBorrowLots;
              maxAvail = Math.max(0, wQty) + borrowAvail;
            } else if (st.phase === 'COVER') {
              maxAvail = Math.max(0, -wQty);
            } else {
              const maxWhalePos = getMomentumWhaleMaxLots(this.market, wBot, symbol, floatLots);
              maxAvail = Math.max(0, maxWhalePos - wQty);
            }
            const qtyToPlace = Math.min(whaleAuctionQty, maxAvail);
            if (qtyToPlace <= 0) continue;

            // 分散 2 檔掛單：1 檔貼近撮合價搶成交，1 檔較積極（買高/賣低 1~2 tick）帶動開收盤定價
            for (let lvl = 0; lvl < 2; lvl++) {
              const step = lvl === 0 ? 0 : (wSide === 'BUY' ? 1 : -1) * (1 + Math.floor(rng.next() * 2));
              const wPrice = TickSystem.snapPrice(
                Math.max(ob.limitDown, Math.min(ob.limitUp, auctionAnchor + step * baseTick)),
                false
              );
              const sliceQ = Math.max(2, Math.round(qtyToPlace * (lvl === 0 ? 0.55 : 0.45)));
              if (TickSystem.isValidPrice(wPrice, ob.limitUp, ob.limitDown, false)) {
                await this.placeSplitBookOrders(wBot.id, symbol, wSide, wPrice, sliceQ, false, sliceQ, wBot.traderTier, false);
              }
            }
          }
        }

        const retailAuctionQty = Math.max(3, Math.round(tierBaseQty * 0.30));
        for (const rBot of bots.filter((b) => b.strategy === 'RETAIL_SWARM')) {
          const rSide: 'BUY' | 'SELL' =
            rBot.retailStyle === 'DIP'
              ? newsBias < -0.15 ? 'SELL' : 'BUY'
              : rng.next() < 0.5 + newsBias * 0.2 ? 'BUY' : 'SELL';
          for (let lvl = 0; lvl < 2; lvl++) {
            const rOffset = Math.floor(rng.next() * 5) - 2;
            const rPrice = TickSystem.snapPrice(
              Math.max(ob.limitDown, Math.min(ob.limitUp, auctionAnchor + rOffset * baseTick)),
              false
            );
            const rSliceQ = Math.max(2, Math.round(retailAuctionQty * (lvl === 0 ? 0.6 : 0.4)));
            if (TickSystem.isValidPrice(rPrice, ob.limitUp, ob.limitDown, false)) {
              await this.placeSplitBookOrders(rBot.id, symbol, rSide, rPrice, rSliceQ, false, rSliceQ, rBot.traderTier, false);
            }
          }
        }
      }
    }
  }

  private async tickSymbol(symbol: string, bots: BotProfile[]): Promise<void> {
    const params = this.market.getMarketMakerParams(symbol);
    if (!params.enabled) return;

    const isFutures = this.market.isFuturesSymbol(symbol);
    const isEtf = this.market.isEtfSymbol(symbol);
    const prevSession = this.lastSessionBySymbol.get(symbol);
    this.lastSessionBySymbol.set(symbol, 'TRADING');
    this.passiveBookBySymbol.delete(symbol);
    this.tickHigh20Cache.delete(symbol);
    this.tickMaCache.delete(symbol);

    if (isFutures || isEtf || prevSession !== 'TRADING') {
      await this.clearPassiveOrders(symbol);
      this.restingPassiveQtyBySymbol.delete(symbol);
    } else {
      await this.prunePassiveOrdersRolling(symbol);
    }

    const ob = this.market.getOrderBook(symbol);
    if (!isFutures) {
      this.syncLevelHealth(symbol, ob.lastPrice);
    }

    const refPrice = this.market.getRefPrice(symbol);
    const valuation = this.market.getStockValuation(symbol);
    const fairValue = this.getInstFairValue(symbol, refPrice, ob);
    const newsBias = valuation?.news.momentumBias ?? 0;
    const liqScale = isFutures ? 2.2 : (valuation?.fundamental.liquidityScore ?? 1.0);
    const floatLots = isFutures ? 500_000 : (valuation?.fundamental.floatLots ?? 200_000);

    const recentTrades = this.market.getRecentTrades(symbol, 20);
    const intraday = this.market.getIntradayPoints(symbol);
    const vwap = intraday.length > 0 ? intraday[intraday.length - 1].vwap : refPrice;

    const indexQuote = this.market.getIndexQuote();
    const beta = this.market.getSymbolBeta(symbol);
    const rawIndexPct = indexQuote.changePct / 100;
    const isDefensive = !isFutures && beta < 0.9;
    const indexDrift = isFutures
      ? 0
      : isDefensive && rawIndexPct < -0.02
        ? rawIndexPct * 0.12
        : rawIndexPct * beta * 0.35;

    const flowImbalance = this.calcOrderFlowImbalance(recentTrades);

    if (isFutures) {
      for (const bot of bots) {
        if (bot.strategy === 'FUTURES_MARKET_MAKER') {
          await executeFuturesMarketMakerStrategy(this.strategyCtx, bot, symbol, fairValue, flowImbalance);
        }
      }
    } else {
      for (const bot of bots) {
        if (bot.strategy === 'PROP_DEALER') {
          await executePropDealerStrategy(this.strategyCtx, bot, symbol, refPrice, newsBias, liqScale);
        } else if (bot.strategy === 'PASSIVE_LONG_FUND') {
          await executePassiveLongFundStrategy(this.strategyCtx, bot, symbol, refPrice, newsBias, liqScale, floatLots);
        } else if (bot.strategy === 'FOREIGN_TECH_FEAR') {
          await executeForeignTechFearStrategy(
            this.strategyCtx,
            bot,
            symbol,
            refPrice,
            vwap,
            recentTrades,
            liqScale,
            floatLots
          );
        } else if (bot.strategy === 'ACTIVE_ETF_FUND') {
          await executeActiveEtfFundStrategy(this.strategyCtx, bot, symbol, refPrice, newsBias, liqScale, floatLots);
        } else if (bot.strategy === 'RETAIL_MOB') {
          await executeRetailMobStrategy(this.strategyCtx, bot, symbol, liqScale, floatLots);
        }
      }
    }

    if (!isFutures) {
      for (const bot of bots) {
        if (bot.strategy === 'VALUE_INSTITUTION') {
          await executeValueInstitutionStrategy(
            this.strategyCtx,
            bot,
            symbol,
            fairValue,
            indexDrift,
            isDefensive,
            rawIndexPct,
            liqScale,
            false
          );
        }
      }
    }

    for (const bot of bots) {
      if (bot.strategy === 'RETAIL_SWARM') {
        await executeRetailSwarmStrategy(
          this.strategyCtx,
          bot,
          symbol,
          refPrice,
          vwap,
          recentTrades,
          indexDrift,
          newsBias,
          liqScale,
          floatLots
        );
      }
    }

    for (const bot of bots) {
      if (bot.strategy === 'CTA_TREND_FUND') {
        await executeCtaTrendFundStrategy(
          this.strategyCtx,
          bot,
          symbol,
          refPrice,
          vwap,
          newsBias,
          floatLots
        );
      } else if (bot.strategy === 'OVERNIGHT_DAY_TRADER') {
        await executeOvernightDayTraderStrategy(
          this.strategyCtx,
          bot,
          symbol,
          refPrice,
          newsBias,
          floatLots
        );
      } else if (bot.strategy === 'MOMENTUM_WHALE') {
        await executeMomentumWhaleStrategy(
          this.strategyCtx,
          bot,
          symbol,
          refPrice,
          newsBias,
          liqScale,
          floatLots
        );
      } else if (bot.strategy === 'GEMINI_ALPHA_QUANT') {
        await executeGeminiAlphaQuantStrategy(
          this.strategyCtx,
          bot,
          symbol,
          refPrice,
          newsBias,
          floatLots
        );
      }
    }
  }

  private calcOrderFlowImbalance(trades: ReturnType<LocalMarketAdapter['getRecentTrades']>): number {
    if (trades.length === 0) return 0;
    let buyVol = 0;
    let sellVol = 0;
    for (const t of trades) {
      if (t.aggressorSide === 'BUY') buyVol += t.quantity;
      else if (t.aggressorSide === 'SELL') sellVol += t.quantity;
    }
    const total = buyVol + sellVol;
    if (total < 15) return 0;
    return (buyVol - sellVol) / total;
  }

  private async clearPassiveOrders(symbol: string): Promise<void> {
    const ids = this.passiveOrderIds.get(symbol) ?? [];
    for (const id of ids) {
      this.market.cancelOrderBySymbol(symbol, id);
    }
    this.passiveOrderIds.set(symbol, []);
  }

  /**
   * 保留式滾動重鋪：盤中保留現價 ±10 檔內且方向正確的現存被動單，
   * 僅撤除已偏離過遠或已無效的舊單，避免每 Tick 全撤造成價格一碰就滑。
   */
  private async prunePassiveOrdersRolling(symbol: string): Promise<void> {
    const prevIds = this.passiveOrderIds.get(symbol) ?? [];
    const restingMap = new Map<string, number>();
    this.restingPassiveQtyBySymbol.set(symbol, restingMap);

    if (prevIds.length === 0) return;

    const prevIdSet = new Set(prevIds);
    const ob = this.market.getOrderBook(symbol);
    const tickSize = TickSystem.getTickSize(ob.lastPrice, false);
    const maxKeepDist = tickSize * 6.5;
    const keptIds: string[] = [];
    const toCancel: Array<{ id: string; accountId: string }> = [];

    this.market.forEachRestingBookOrder(symbol, (o) => {
      if (!prevIdSet.has(o.id)) return;
      const rem = o.quantity - o.filledQuantity;
      if (rem <= 0) return;

      const price = o.price;
      const validSide =
        price !== undefined &&
        ((o.side === 'BUY' && price <= ob.lastPrice) || (o.side === 'SELL' && price >= ob.lastPrice));
      const withinBand = price !== undefined && Math.abs(price - ob.lastPrice) <= maxKeepDist;

      if (!validSide || !withinBand) {
        toCancel.push({ id: o.id, accountId: o.accountId });
      } else {
        keptIds.push(o.id);
        const key = `${o.accountId}|${o.side}|${price}`;
        restingMap.set(key, (restingMap.get(key) ?? 0) + rem);
        this.recordPassiveContribution(symbol, o.accountId, o.side, rem);
      }
    });

    for (let i = 0; i < toCancel.length; i++) {
      this.market.cancelOrderBySymbol(symbol, toCancel[i].id, toCancel[i].accountId);
    }

    this.passiveOrderIds.set(symbol, keptIds);
  }

  private trackPassive(symbol: string, orderId: string, _side?: OrderSide, _price?: number): void {
    const ids = this.passiveOrderIds.get(symbol) ?? [];
    ids.push(orderId);
    this.passiveOrderIds.set(symbol, ids);
  }

  private async placeSplitBookOrders(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number,
    totalQty: number,
    isDeep: boolean,
    icebergSliceBase: number,
    traderTier: TraderTier,
    isPostOnly = true,
    bypassLevelGate = false
  ): Promise<void> {
    let cappedQty = Math.max(1, Math.round(totalQty));

    if (!this.market.isFuturesSymbol(symbol)) {
      const limitOb = this.market.getOrderBook(symbol);
      if (limitOb.lastPrice >= limitOb.limitUp && side === 'SELL') return;
      if (limitOb.lastPrice <= limitOb.limitDown && side === 'BUY') return;
    }

    const isEtf = this.market.isEtfSymbol(symbol);

    if (!isEtf && !this.market.isFuturesSymbol(symbol) && isPostOnly) {
      const ob = this.market.getOrderBook(symbol);

      if (side === 'BUY' && price >= ob.lastPrice) {
        this.recordDiag(symbol, accountId, 'SKIP_LEVEL_GATE');
        return;
      }
      if (side === 'SELL' && price <= ob.lastPrice) {
        this.recordDiag(symbol, accountId, 'SKIP_LEVEL_GATE');
        return;
      }

      // 保留式滾動補單：若該 Bot 在此價位已有 >= 50% 目標量的現存掛單則不重複堆疊，否則僅補齊差額
      const restingMap = this.restingPassiveQtyBySymbol.get(symbol);
      if (restingMap) {
        const botKey = `${accountId}|${side}|${price}`;
        const existingBotQty = restingMap.get(botKey) ?? 0;
        if (existingBotQty >= cappedQty * 0.5) {
          return;
        }
        cappedQty = Math.max(0, cappedQty - existingBotQty);
        if (cappedQty <= 0) return;
        restingMap.set(botKey, existingBotQty + cappedQty);
      }

      if (!bypassLevelGate) {
        // 已直接將各策略被動掛單基值砍至約 30%，依個股股本與週轉率自然縮放
      }

      this.recordPassiveContribution(symbol, accountId, side, cappedQty);
    }

    if (cappedQty <= 0) return;

    let remaining = cappedQty;
    let maxSplits = 2;

    while (remaining > 0 && maxSplits-- > 0) {
      const chunkQty = Math.min(499, remaining);
      remaining -= chunkQty;

      try {
        const order = await this.market.placeOrder({
          accountId,
          symbol,
          side,
          type: isDeep ? 'ICEBERG' : 'LIMIT',
          price,
          quantity: chunkQty,
          displayQuantity: isDeep ? Math.min(chunkQty, Math.max(15, icebergSliceBase)) : undefined,
          traderTier,
          isPostOnly,
        });
        this.recordDiag(symbol, accountId, 'PLACED_PASSIVE');
        if (order.status === 'OPEN' || order.status === 'PARTIAL') {
          this.trackPassive(symbol, order.id);
        }
      } catch (err) {
        this.recordRejectError(symbol, accountId, err);
        break;
      }
    }
  }

  private isLimitMove(symbol: string): boolean {
    const ob = this.market.getOrderBook(symbol);
    if (ob.lastPrice >= ob.limitUp || ob.lastPrice <= ob.limitDown) return true;
    const ref = this.market.getRefPrice(symbol);
    if (ref <= 0) return false;
    return Math.abs((ob.lastPrice - ref) / ref) >= 0.093;
  }

  private async maybeLockLimit(
    accountId: string,
    symbol: string,
    beforeOb: OrderBookSnapshot
  ): Promise<void> {
    if (this.market.isFuturesSymbol(symbol)) return;
    if (this.market.getGameClock().session !== 'TRADING') return;
    const bot = this.market.getBotProfiles().find((b) => b.id === accountId);
    if (!bot || bot.strategy !== 'MOMENTUM_WHALE') return;

    const ob = this.market.getOrderBook(symbol);
    const hitUp = beforeOb.lastPrice < beforeOb.limitUp && ob.lastPrice >= ob.limitUp;
    const hitDown = beforeOb.lastPrice > beforeOb.limitDown && ob.lastPrice <= ob.limitDown;
    if (!hitUp && !hitDown) return;

    const tradingDay = this.market.getGameClock().tradingDay;
    const lockKey = `${accountId}|${symbol}`;
    let lockRec = this.limitLockCountByDay.get(lockKey);
    if (!lockRec || lockRec.day !== tradingDay) {
      lockRec = { day: tradingDay, count: 0 };
      this.limitLockCountByDay.set(lockKey, lockRec);
    }
    if (lockRec.count >= 2) return;
    lockRec.count += 1;

    if (hitUp) {
      await this.placeLimitLockOrder(accountId, symbol, 'BUY', bot.traderTier);
    } else {
      await this.placeLimitLockOrder(accountId, symbol, 'SELL', bot.traderTier);
    }
  }

  private async placeLimitLockOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    traderTier: TraderTier
  ): Promise<void> {
    const valuation = this.market.getStockValuation(symbol);
    const floatLots = valuation?.fundamental.floatLots ?? 200_000;
    let remaining = Math.max(499, Math.round(floatLots * 0.0015));

    while (remaining > 0) {
      const chunk = Math.min(499, remaining);
      try {
        await this.market.placeOrder({
          accountId,
          symbol,
          side,
          type: 'MARKET',
          quantity: chunk,
          traderTier,
        });
        remaining -= chunk;
      } catch (err) {
        this.recordRejectError(symbol, accountId, err);
        break;
      }
    }
  }

  private async placeMarketOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    quantity: number,
    traderTier: TraderTier
  ): Promise<void> {
    const qty = Math.max(1, Math.round(quantity));
    try {
      const order = await this.market.placeOrder({
        accountId,
        symbol,
        side,
        type: 'MARKET',
        quantity: qty,
        traderTier,
      });
      if (order.status === 'OPEN' || order.status === 'PARTIAL') {
        const ob = this.market.getOrderBook(symbol);
        const keepQueue =
          (side === 'BUY' && ob.lastPrice >= ob.limitUp) || (side === 'SELL' && ob.lastPrice <= ob.limitDown);
        if (keepQueue) {
          this.trackPassive(symbol, order.id);
        } else {
          try {
            await this.market.cancelOrder(order.id);
          } catch {
            /* ignore */
          }
        }
      }
    } catch (err) {
      this.recordRejectError(symbol, accountId, err);
    }
  }

  private async safeTakeOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number,
    quantity: number,
    traderTier: TraderTier
  ): Promise<void> {
    if (quantity <= 0) return;
    const beforeOb = this.market.getOrderBook(symbol);
    await this.executeTakeOrder(accountId, symbol, side, price, quantity, traderTier);
    await this.maybeLockLimit(accountId, symbol, beforeOb);
  }

  private async executeEtfTakeOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    quantity: number,
    traderTier: TraderTier
  ): Promise<void> {
    let remaining = Math.max(1, Math.round(quantity));
    let levels = 0;
    while (remaining > 0 && levels < 6) {
      const ob = this.market.getOrderBook(symbol);
      const opp = side === 'BUY' ? ob.asks : ob.bids;
      const level = opp[0];
      if (!level || !(level.price > 0) || level.visibleQuantity <= 0) break;

      const takeQty = Math.min(remaining, 499, Math.max(1, level.visibleQuantity));
      let filled = 0;
      try {
        const order = await this.market.placeOrder({
          accountId,
          symbol,
          side,
          type: 'LIMIT',
          price: level.price,
          quantity: takeQty,
          traderTier,
        });
        filled = order.filledQuantity;
        if (order.status === 'OPEN' || order.status === 'PARTIAL') {
          await this.market.cancelOrder(order.id);
        }
      } catch (err) {
        this.recordRejectError(symbol, accountId, err);
        break;
      }
      if (filled <= 0) break;
      remaining -= filled;
      levels++;
    }

    if (remaining > 0 && this.market.getGameClock().session === 'TRADING') {
      try {
        const order = await this.market.placeOrder({
          accountId,
          symbol,
          side,
          type: 'MARKET',
          quantity: Math.min(499, remaining),
          traderTier,
        });
        if (order.status === 'OPEN' || order.status === 'PARTIAL') {
          await this.market.cancelOrder(order.id);
        }
      } catch (err) {
        this.recordRejectError(symbol, accountId, err);
      }
    }
  }

  private async executeTakeOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number,
    quantity: number,
    traderTier: TraderTier
  ): Promise<void> {
    if (quantity <= 0) return;

    if (this.market.isEtfSymbol(symbol)) {
      await this.executeEtfTakeOrder(accountId, symbol, side, quantity, traderTier);
      return;
    }

    if (this.market.getGameClock().session === 'TRADING' && this.isLimitMove(symbol)) {
      await this.placeMarketOrder(accountId, symbol, side, quantity, traderTier);
      return;
    }

    try {
      const order = await this.market.placeOrder({
        accountId,
        symbol,
        side,
        type: 'LIMIT',
        price,
        quantity,
        traderTier,
      });
      this.recordDiag(symbol, accountId, 'PLACED_TAKE');
      if (order.status === 'OPEN' || order.status === 'PARTIAL') {
        await this.market.cancelOrder(order.id);
      }
    } catch (err) {
      this.recordRejectError(symbol, accountId, err);
    }
  }
}
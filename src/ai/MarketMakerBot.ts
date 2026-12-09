import { OrderRejectError, type LocalMarketAdapter } from '../core/LocalMarketAdapter';
import { TickSystem } from '../core/TickSystem';
import { FUTURES_MULTIPLIER, FUTURES_SYMBOL } from '../config/stocks';
import type { OrderBookSnapshot, OrderSide, TraderTier } from '../types/market';
import type { BotProfile } from './bots.config';
import {
  executeActiveEtfFundStrategy,
  executeCtaTrendFundStrategy,
  executeFuturesMarketMakerStrategy,
  executeIndexPairArbStrategy,
  executeMomentumWhaleStrategy,
  executeOvernightDayTraderStrategy,
  executePassiveLongFundStrategy,
  executePropDealerStrategy,
  executeRetailMobStrategy,
  executeRetailSwarmStrategy,
  executeValueInstitutionStrategy,
  type DiagReason,
  type StrategyContext,
  type WhalePhase,
  type WhaleState,
} from './strategies';

export type { DiagReason, WhalePhase, WhaleState } from './strategies';

/** 本土自營商：ETF 造市與台指期避險都由這個帳戶負責。 */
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
}

export class MarketMakerBot {
  private market: LocalMarketAdapter;
  private passiveOrderIds = new Map<string, string[]>();
  private tickLevelAllocated = new Map<string, number>();
  private passiveBookBySymbol = new Map<string, Map<string, PassiveContribution>>();
  private whalesBySymbol = new Map<string, WhaleState[]>();
  private instFairValues = new Map<string, number>();
  private rollingHighs = new Map<string, number>();
  private levelHealth = new Map<string, LevelHealthState>();
  private strategyCtx: StrategyContext;

  diagnosticsEnabled = false;
  private diagCounts = new Map<string, number>();
  /** 金融海嘯每天只擲一次骰子（0.5%）。 */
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
      recordDiag: (sym, botId, reason) => this.recordDiag(sym, botId, reason),
    };
  }

  private getDrawdownFromHigh(symbol: string, currentPrice: number): number {
    if (this.market.isFuturesSymbol(symbol) || currentPrice <= 0) return 0;
    const prevHigh = this.rollingHighs.get(symbol) ?? currentPrice;
    if (currentPrice >= prevHigh) {
      this.rollingHighs.set(symbol, currentPrice);
      return 0;
    }
    const decayedHigh = Math.max(currentPrice, prevHigh * 0.99997);
    this.rollingHighs.set(symbol, decayedHigh);
    return (decayedHigh - currentPrice) / decayedHigh;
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
      let initPhase: WhalePhase = 'ACCUMULATE';
      let initBias = 0.2;
      if (bot.strategy === 'OVERNIGHT_DAY_TRADER') {
        initPhase = 'ACCUMULATE';
        initBias = 0.75;
      } else if (bot.id.includes('2')) {
        initPhase = 'ACCUMULATE';
        initBias = -0.85;
      } else if (bot.id === 'macro_hedge_fund') {
        initPhase = rng.next() < 0.55 ? 'PUMP' : 'ACCUMULATE';
        initBias = 0.7;
      } else if (bot.id === 'tech_momentum_hf') {
        initPhase = 'PUMP';
        initBias = 0.85;
      } else if (bot.id === 'event_arb_hf') {
        initPhase = rng.next() < 0.75 ? 'ACCUMULATE' : 'PUMP';
        initBias = (rng.next() - 0.45) * 1.1;
      } else {
        initPhase = rng.next() < 0.65 ? 'ACCUMULATE' : 'PUMP';
        initBias = 0.65;
      }

      const initQty = this.market.getAccountState(bot.id).positions[symbol]?.quantity ?? 0;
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
    return { whales, instFairValues, rollingHighs, levelHealth, passiveOrderIds, passiveBookBySymbol };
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

  /** 金融海嘯：所有主力／對沖基金立刻轉 DUMP（不看 phase、不看冷卻）。 */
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

    // 老大 12-09 定：金融海嘯從只有 console 指令，改成每天 0.5% 隨機觸發。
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
      await this.rebalanceForeignHfHedges();
      await this.rebalanceDealerEtfHedge();
      for (const bot of bots) {
        if (bot.strategy === 'INDEX_PAIR_ARB') {
          await executeIndexPairArbStrategy(this.strategyCtx, bot);
        }
      }
    }
  }

  /**
   * 對沖基金避險（老大 12-09 定）：外資 MOMENTUM_WHALE 的現貨淨曝險，
   * 用反向台指期避掉 60%。只避大方向、不看單筆，被動掛單成交也算在內。
   * 目標口數 = -現貨淨曝險 × 60% ÷（IDXF 點數 × 100），上限 8,000 口；
   * 差 3%（或 5 口）以上才補單，避免每 tick 追價；保證金吃緊時先不補。
   */
  private async rebalanceForeignHfHedges(): Promise<void> {
    const hfs = this.market
      .getBotProfiles()
      .filter((b) => b.strategy === 'MOMENTUM_WHALE' && b.group === 'FOREIGN');
    if (hfs.length === 0) return;

    const futOb = this.market.getOrderBook(FUTURES_SYMBOL);
    if (futOb.lastPrice <= 0) return;
    const symbols = this.market.getRegisteredSymbols().filter((s) => !s.isFutures);

    for (const bot of hfs) {
      const state = this.market.getAccountState(bot.id);

      // 保證金已經很緊就先別補，避免跟斷頭保護互相打架。
      const futPos = state.positions[FUTURES_SYMBOL];
      if (futPos && futPos.initialMargin && futPos.initialMargin > 0) {
        const remaining = futPos.initialMargin + futPos.unrealizedPnl;
        if (remaining < futPos.initialMargin * 0.6) continue;
      }

      let exposure = 0;
      for (const inst of symbols) {
        const qty = state.positions[inst.symbol]?.quantity ?? 0;
        if (qty === 0) continue;
        const ob = this.market.getOrderBook(inst.symbol);
        if (ob.lastPrice <= 0) continue;
        const beta = Math.max(0.6, Math.min(1.6, this.market.getSymbolBeta(inst.symbol)));
        exposure += qty * 1000 * ob.lastPrice * beta;
      }

      const rawTarget = -Math.round((exposure * 0.6) / (futOb.lastPrice * FUTURES_MULTIPLIER));
      const target = Math.max(-8_000, Math.min(8_000, rawTarget));
      const current = state.positions[FUTURES_SYMBOL]?.quantity ?? 0;
      const delta = target - current;
      const deadband = Math.max(5, Math.round(Math.abs(target) * 0.03));
      if (Math.abs(delta) < deadband) continue;

      let remaining = Math.min(499, Math.abs(delta));
      const side: 'BUY' | 'SELL' = delta > 0 ? 'BUY' : 'SELL';
      while (remaining > 0) {
        const chunk = Math.min(499, remaining);
        try {
          await this.market.placeOrder({
            accountId: bot.id,
            symbol: FUTURES_SYMBOL,
            side,
            type: 'MARKET',
            quantity: chunk,
            traderTier: bot.traderTier,
          });
          remaining -= chunk;
        } catch (err) {
          this.recordRejectError(FUTURES_SYMBOL, bot.id, err);
          break;
        }
      }
    }
  }

  /**
   * 自營商 ETF 庫存避險（老大 12-09 定）：
   * 等效大盤曝險 = 張數 × 現價 × 槓桿 × 1000，用反向台指期壓回 0。
   * 目標口數上限 ±5,000，差 3 口或 5% 才補單；保證金吃緊時先不補。
   */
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

    // 保證金已經很緊就先別補，避免跟斷頭保護互相打架。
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

  private async tickCallAuctionSymbol(
    symbol: string,
    session: 'PRE_OPEN' | 'PRE_CLOSE',
    bots: BotProfile[]
  ): Promise<void> {
    const params = this.market.getMarketMakerParams(symbol);
    if (!params.enabled) return;

    await this.clearPassiveOrders(symbol);
    this.passiveBookBySymbol.delete(symbol);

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
        }
      }
    }

    // 集合競價（開盤／收盤試撮）也讓 CTA 能停損、減碼：auctionMode 只准出不准進。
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
    // 收盤試撮更貼最後成交價（老大 12-08 定）：0.85 / 0.15，減少收盤被合理價拉走的滑動。
    const anchorWeight = !isFutures && session === 'PRE_CLOSE' ? 0.85 : 0.7;
    const auctionAnchor = TickSystem.snapPrice(
      Math.max(
        ob.limitDown,
        Math.min(ob.limitUp, anchor * anchorWeight + (fairValue + shift) * (1 - anchorWeight))
      ),
      isFutures
    );
    const tierBaseQty = isFutures
      ? 12
      : Math.max(8, Math.min(720, Math.round(instMax * 0.0048 * Math.sqrt(liqScale))));

    for (const vBot of valueBots) {
      if (capTier === 'SMALL') {
        this.recordDiag(symbol, vBot.id, 'SKIP_CAP_TIER');
        continue;
      }
      const tierWeight =
        capTier === 'LARGE'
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
      for (let lvl = 1; lvl <= 5; lvl++) {
        const levelQty = Math.max(2, Math.round(tierBaseQty * lvl * vBot.aggression * tierWeight));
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
    // 老大 12-09 定：開盤競價不讓大戶／對沖基金掛單倒貨（會累積成開盤大賣壓），
    // 只讓它們在收盤競價參與；盤中要賣是 09:30 之後的事。
    if (session === 'PRE_CLOSE' && whaleBots.length > 0 && retailBot) {
      const chosenWhale = whaleBots[Math.floor(rng.next() * whaleBots.length)];
      const counterBot = isFutures
        ? (whaleBots.find((b) => b.id !== chosenWhale.id) ?? retailBot)
        : retailBot;
      const bullThreshold = 0.5 - (newsBias + regimeBias) * 0.22;
      const isBullishBias = rng.next() > bullThreshold;
      const baseTick = TickSystem.getTickSize(auctionAnchor, isFutures);
      const offsetTicks = Math.floor(rng.next() * 5) - 2 + Math.round((newsBias + regimeBias) * 2);
      const crossPrice = TickSystem.snapPrice(
        Math.max(ob.limitDown, Math.min(ob.limitUp, auctionAnchor + offsetTicks * baseTick)),
        isFutures
      );

      if (TickSystem.isValidPrice(crossPrice, ob.limitUp, ob.limitDown, isFutures)) {
        const crossQty = isFutures
          ? 4 + Math.floor(rng.next() * 8)
          : Math.max(6, Math.round(tierBaseQty * 0.4));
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
    }
  }

  private async tickSymbol(symbol: string, bots: BotProfile[]): Promise<void> {
    const params = this.market.getMarketMakerParams(symbol);
    if (!params.enabled) return;

    await this.clearPassiveOrders(symbol);
    this.passiveBookBySymbol.delete(symbol);

    const isFutures = this.market.isFuturesSymbol(symbol);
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
      await this.market.cancelOrder(id);
    }
    this.passiveOrderIds.set(symbol, []);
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

    // 只有主動單（safeTakeOrder）在 9.3% 以上轉市價；被動掛單維持限價排隊。
    // 漲停鎖住後不再掛被動賣單、跌停鎖住後不再掛被動買單（掛了也是白白被吃）；
    // 另一邊照原本的五檔掛單邏輯排隊，不夾到漲跌停價。
    if (!this.market.isFuturesSymbol(symbol)) {
      const limitOb = this.market.getOrderBook(symbol);
      if (limitOb.lastPrice >= limitOb.limitUp && side === 'SELL') return;
      if (limitOb.lastPrice <= limitOb.limitDown && side === 'BUY') return;
    }

    // ETF 繞過價位血條與「不得貼現價」的閘門，報價才會跟著指數跳；
    // 交叉風險交給 postOnly 由撮合引擎擋掉。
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

      if (!bypassLevelGate) {
        const capTier = this.market.getStockCapTier(symbol);
        const tickSize = TickSystem.getTickSize(ob.lastPrice, false);
        const isLevel1 = Math.abs(price - ob.lastPrice) <= tickSize * 1.1;
        const health = this.syncLevelHealth(symbol, ob.lastPrice);
        const maxLevelTotal = isLevel1
          ? Math.max(1, side === 'SELL' ? health.askRemaining : health.bidRemaining)
          : capTier === 'LARGE'
            ? 900
            : capTier === 'MID'
              ? 220
              : 75;

        const key = `${symbol}:${side}:${price}`;
        const alreadyAllocated = this.tickLevelAllocated.get(key) ?? 0;
        if (alreadyAllocated >= maxLevelTotal) {
          this.recordDiag(symbol, accountId, 'SKIP_LEVEL_GATE');
          return;
        }

        cappedQty = Math.min(cappedQty, maxLevelTotal - alreadyAllocated);
        this.tickLevelAllocated.set(key, alreadyAllocated + cappedQty);
      }
      this.recordPassiveContribution(symbol, accountId, side, cappedQty);
    }

    if (cappedQty <= 0) return;

    let remaining = cappedQty;
    let maxSplits = 4;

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

  private pickWeightedLiquidityProvider(
    symbol: string,
    takerSide: 'BUY' | 'SELL',
    excludeAccountId: string
  ): BotProfile | undefined {
    const rng = this.market.rng;
    const bots = this.market.getBotProfiles();
    // ETF 流動性一律由自營商提供（老大 12-09 定）。
    if (this.market.isEtfSymbol(symbol)) {
      return bots.find((b) => b.id === DEALER_ACCOUNT_ID);
    }
    const passiveSide: 'BUY' | 'SELL' = takerSide === 'BUY' ? 'SELL' : 'BUY';
    const symMap = this.passiveBookBySymbol.get(symbol);

    const candidates: { bot: BotProfile; weight: number }[] = [];
    let totalWeight = 0;

    if (symMap) {
      for (const [accId, contrib] of symMap.entries()) {
        if (accId === excludeAccountId) continue;
        const w = passiveSide === 'SELL' ? contrib.sellQty : contrib.buyQty;
        if (w <= 0) continue;
        const bot = bots.find((b) => b.id === accId);
        if (bot) {
          candidates.push({ bot, weight: w });
          totalWeight += w;
        }
      }
    }

    if (totalWeight > 0 && candidates.length > 0) {
      let roll = rng.next() * totalWeight;
      for (const item of candidates) {
        roll -= item.weight;
        if (roll <= 0) {
          return item.bot;
        }
      }
      return candidates[candidates.length - 1].bot;
    }

    const capTier = this.market.getStockCapTier(symbol);
    if (capTier === 'LARGE') {
      const foreignFallback = bots.filter(
        (b) => (b.id === 'foreign_value_1' || b.id === 'foreign_sovereign_1' || b.strategy === 'PASSIVE_LONG_FUND') && b.id !== excludeAccountId
      );
      if (foreignFallback.length > 0) {
        return foreignFallback[Math.floor(rng.next() * foreignFallback.length)];
      }
    }
    if (capTier === 'MID') {
      const midFallback = bots.filter(
        (b) => (b.id === 'trust_growth_1' || b.strategy === 'PASSIVE_LONG_FUND' || b.strategy === 'PROP_DEALER') && b.id !== excludeAccountId
      );
      if (midFallback.length > 0) {
        return midFallback[Math.floor(rng.next() * midFallback.length)];
      }
    }
    return bots.find((b) => b.id !== excludeAccountId && b.strategy === 'PROP_DEALER') ?? bots[0];
  }

  /** 漲跌幅 ≥9.3% 或已貼漲跌停。 */
  private isLimitMove(symbol: string): boolean {
    const ob = this.market.getOrderBook(symbol);
    if (ob.lastPrice >= ob.limitUp || ob.lastPrice <= ob.limitDown) return true;
    const ref = this.market.getRefPrice(symbol);
    if (ref <= 0) return false;
    return Math.abs((ob.lastPrice - ref) / ref) >= 0.093;
  }

  /**
   * 主力／對沖基金剛把價格掃上漲停或跌停那一刻，追加一筆市價大單鎖住。
   * 只看這一筆 take 進來前還沒在漲跌停、出去後已貼上去，避免同一根漲停每 tick 重複加單。
   */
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
    if (beforeOb.lastPrice < beforeOb.limitUp && ob.lastPrice >= ob.limitUp) {
      await this.placeLimitLockOrder(accountId, symbol, 'BUY', bot.traderTier);
    } else if (beforeOb.lastPrice > beforeOb.limitDown && ob.lastPrice <= ob.limitDown) {
      await this.placeLimitLockOrder(accountId, symbol, 'SELL', bot.traderTier);
    }
  }

  /**
   * 鎖漲跌停的大單：市價單吃光另一邊後，剩下的留在漲停／跌停價排隊。
   * 張數抓流通張數的 0.15%，單筆上限 499 張所以拆筆，最少 499、最多 1,996。
   * 刻意不掛進 passiveOrderIds，跨 tick 才不會被 clearPassiveOrders 清掉，牆鎖得住。
   */
  private async placeLimitLockOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    traderTier: TraderTier
  ): Promise<void> {
    const valuation = this.market.getStockValuation(symbol);
    const floatLots = valuation?.fundamental.floatLots ?? 200_000;
    let remaining = Math.min(1996, Math.max(499, Math.round(floatLots * 0.0015)));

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



  /**
   * 把原本那筆買賣直接改用市價單送，數量照策略算出來的張數，不另外切固定張數。
   * 買在漲停、賣在跌停時吃不完就留在漲停／跌停價排隊；其餘吃不完撤掉，
   * 避免市價單殘骸掛在另一邊的漲跌停價。
   */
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
            /* 已成交完就沒得撤 */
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

  /**
   * ETF 主動單：照真實委託簿逐層吃，吃到錨點附近就停；簿上沒量才補市價單。
   * 不吃 levelHealth，所以成交價會跟著自營商的造市報價即時跳動。
   */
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

    if (remaining > 0) {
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

    // ETF 直接吃委託簿上的真實掛單，不跑 levelHealth 的鎖價累積。
    if (this.market.isEtfSymbol(symbol)) {
      await this.executeEtfTakeOrder(accountId, symbol, side, quantity, traderTier);
      return;
    }

    if (this.isLimitMove(symbol)) {
      await this.placeMarketOrder(accountId, symbol, side, quantity, traderTier);
      return;
    }

    if (!this.market.isFuturesSymbol(symbol)) {
      const ob = this.market.getOrderBook(symbol);
      const health = this.syncLevelHealth(symbol, ob.lastPrice);
      const provider = this.pickWeightedLiquidityProvider(symbol, side, accountId);

      // 1. 若有玩家掛在最優價的真實限價單（非 bot 被動單），優先撮合玩家單
      let remaining = quantity;
      const bestOpp = side === 'BUY' ? ob.asks[0] : ob.bids[0];
      const hasPlayerOrderAtBest =
        bestOpp &&
        this.market
          .getOpenOrders(symbol)
          .some((o) => o.side !== side && o.price === bestOpp.price);

      if (bestOpp && hasPlayerOrderAtBest) {
        const directQty = Math.min(remaining, bestOpp.visibleQuantity);
        if (directQty > 0) {
          try {
            const directOrder = await this.market.placeOrder({
              accountId,
              symbol,
              side,
              type: 'LIMIT',
              price: bestOpp.price,
              quantity: directQty,
              traderTier,
            });
            this.recordDiag(symbol, accountId, 'PLACED_TAKE');
            remaining -= directOrder.filledQuantity;
            if (directOrder.status === 'OPEN' || directOrder.status === 'PARTIAL') {
              await this.market.cancelOrder(directOrder.id);
            }
          } catch (err) {
            this.recordRejectError(symbol, accountId, err);
            return;
          }
        }
      }

      if (remaining <= 0) return;

      // 2. 當前價位血條（levelHealth）尚未耗盡前，鎖定在 updatedOb.lastPrice 成交，絕不提前跳價
      const updatedOb = this.market.getOrderBook(symbol);
      if (side === 'BUY') {
        if (health.askRemaining > remaining) {
          health.askRemaining -= remaining;
          if (provider && provider.id !== accountId) {
            try {
              const counter = await this.market.placeOrder({
                accountId: provider.id,
                symbol,
                side: 'SELL',
                type: 'LIMIT',
                price: updatedOb.lastPrice,
                quantity: remaining,
                traderTier: provider.traderTier,
              });
              this.recordDiag(symbol, provider.id, 'PLACED_PASSIVE');
              try {
                const taker = await this.market.placeOrder({
                  accountId,
                  symbol,
                  side: 'BUY',
                  type: 'LIMIT',
                  price: updatedOb.lastPrice,
                  quantity: remaining,
                  traderTier,
                });
                this.recordDiag(symbol, accountId, 'PLACED_TAKE');
                if (taker.status === 'OPEN' || taker.status === 'PARTIAL') await this.market.cancelOrder(taker.id);
              } catch (takerErr) {
                this.recordRejectError(symbol, accountId, takerErr);
              }
              if (counter.status === 'OPEN' || counter.status === 'PARTIAL') await this.market.cancelOrder(counter.id);
            } catch (counterErr) {
              this.recordRejectError(symbol, provider.id, counterErr);
            }
          }
          return;
        }

        const nextAsk = Math.min(updatedOb.limitUp, TickSystem.stepUp(updatedOb.lastPrice, false));
        const base = this.getBaseLevelHealth(symbol);
        this.levelHealth.set(symbol, {
          anchorPrice: nextAsk,
          askRemaining: base,
          bidRemaining: base,
        });
        try {
          const order = await this.market.placeOrder({
            accountId,
            symbol,
            side: 'BUY',
            type: 'LIMIT',
            price: nextAsk,
            quantity: remaining,
            traderTier,
          });
          this.recordDiag(symbol, accountId, 'PLACED_TAKE');
          if (order.status === 'OPEN' || order.status === 'PARTIAL') {
            await this.market.cancelOrder(order.id);
          }
        } catch (err) {
          this.recordRejectError(symbol, accountId, err);
        }
        return;
      } else {
        if (health.bidRemaining > remaining) {
          health.bidRemaining -= remaining;
          if (provider && provider.id !== accountId) {
            try {
              const counter = await this.market.placeOrder({
                accountId: provider.id,
                symbol,
                side: 'BUY',
                type: 'LIMIT',
                price: updatedOb.lastPrice,
                quantity: remaining,
                traderTier: provider.traderTier,
              });
              this.recordDiag(symbol, provider.id, 'PLACED_PASSIVE');
              try {
                const taker = await this.market.placeOrder({
                  accountId,
                  symbol,
                  side: 'SELL',
                  type: 'LIMIT',
                  price: updatedOb.lastPrice,
                  quantity: remaining,
                  traderTier,
                });
                this.recordDiag(symbol, accountId, 'PLACED_TAKE');
                if (taker.status === 'OPEN' || taker.status === 'PARTIAL') await this.market.cancelOrder(taker.id);
              } catch (takerErr) {
                this.recordRejectError(symbol, accountId, takerErr);
              }
              if (counter.status === 'OPEN' || counter.status === 'PARTIAL') await this.market.cancelOrder(counter.id);
            } catch (counterErr) {
              this.recordRejectError(symbol, provider.id, counterErr);
            }
          }
          return;
        }

        const nextBid = Math.max(updatedOb.limitDown, TickSystem.stepDown(updatedOb.lastPrice, false));
        const base = this.getBaseLevelHealth(symbol);
        this.levelHealth.set(symbol, {
          anchorPrice: nextBid,
          askRemaining: base,
          bidRemaining: base,
        });
        try {
          const order = await this.market.placeOrder({
            accountId,
            symbol,
            side: 'SELL',
            type: 'LIMIT',
            price: nextBid,
            quantity: remaining,
            traderTier,
          });
          this.recordDiag(symbol, accountId, 'PLACED_TAKE');
          if (order.status === 'OPEN' || order.status === 'PARTIAL') {
            await this.market.cancelOrder(order.id);
          }
        } catch (err) {
          this.recordRejectError(symbol, accountId, err);
        }
        return;
      }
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
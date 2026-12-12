import type {
  AccountState,
  ClosedTradeRecord,
  DailyEquityPoint,
  LiquidityConfig,
  Order,
  PerformanceStats,
  Position,
  Trade,
  TraderTier,
} from '../types/market';

interface InternalAccount {
  accountId: string;
  tier: TraderTier;
  initialCash: number;
  cash: number;
  realizedPnl: number;
  leverage: number;
  creditLimit: number;
  positions: Record<string, { quantity: number; averageEntryPrice: number }>;
  totalFeesPaid: number;
  totalTaxPaid: number;
  peakEquity: number;
  maxDrawdownAmount: number;
  maxDrawdownPct: number;
  closedTrades: ClosedTradeRecord[];
  equityHistory: DailyEquityPoint[];
  /** 不准現金變負數（主力大戶用）：買單只能花手上現金。 */
  allowNegativeCash?: boolean;
}

interface PriceBounds {
  last: number;
  limitUp: number;
  limitDown: number;
}

export class AccountManager {
  private accounts = new Map<string, InternalAccount>();
  private marketPrices = new Map<string, PriceBounds>();
  private configs = new Map<string, LiquidityConfig>();
  /** O(1) 快取全市場各標的現貨放空總張數 */
  private shortUsedBySymbol = new Map<string, number>();
  private closedSeq = 0;

  private readonly defaultConfig: LiquidityConfig = {
    makerFeeRate: -0.0001,
    takerFeeRate: 0.001425,
    taxRate: 0.003,
    maxLeverage: 10,
    maintenanceMarginRate: 0.05,
    contractMultiplier: 1000,
    isFutures: false,
  };

  private getMultiplier(cfg: LiquidityConfig): number {
    return cfg.contractMultiplier ?? 1000;
  }

  private getEffectiveMarginRate(acc: InternalAccount, cfg: LiquidityConfig): number {
    return cfg.fixedInitialMarginRate ?? 1 / acc.leverage;
  }

  /**
   * 依單一帳戶在某標的上的前後持倉變化，O(1) 同步更新全市場空單總量快取
   */
  private syncShortCacheDelta(symbol: string, prevQty: number, nextQty: number): void {
    const cfg = this.getSymbolConfig(symbol);
    if (cfg.isFutures) return;
    const prevShort = prevQty < 0 ? Math.abs(prevQty) : 0;
    const nextShort = nextQty < 0 ? Math.abs(nextQty) : 0;
    const delta = nextShort - prevShort;
    if (delta === 0) return;

    const updated = Math.max(0, (this.shortUsedBySymbol.get(symbol) ?? 0) + delta);
    if (updated === 0) {
      this.shortUsedBySymbol.delete(symbol);
    } else {
      this.shortUsedBySymbol.set(symbol, updated);
    }
  }

  /**
   * 讀檔或重建帳戶時，重新校準全市場空單快取
   */
  private rebuildShortCache(): void {
    this.shortUsedBySymbol.clear();
    for (const acc of this.accounts.values()) {
      for (const [symbol, pos] of Object.entries(acc.positions)) {
        if (pos.quantity < 0) {
          const cfg = this.getSymbolConfig(symbol);
          if (cfg.isFutures) continue;
          const prev = this.shortUsedBySymbol.get(symbol) ?? 0;
          this.shortUsedBySymbol.set(symbol, prev + Math.abs(pos.quantity));
        }
      }
    }
  }

  createAccount(
    accountId: string,
    tier: TraderTier,
    initialCash: number,
    leverage = 2,
    creditLimit = 0,
    allowNegativeCash = true
  ): AccountState {
    const oldAcc = this.accounts.get(accountId);
    if (oldAcc) {
      for (const [sym, pos] of Object.entries(oldAcc.positions)) {
        this.syncShortCacheDelta(sym, pos.quantity, 0);
      }
    }

    this.accounts.set(accountId, {
      accountId,
      tier,
      initialCash,
      cash: initialCash,
      realizedPnl: 0,
      leverage: Math.max(1, leverage),
      creditLimit,
      positions: {},
      totalFeesPaid: 0,
      totalTaxPaid: 0,
      peakEquity: initialCash,
      maxDrawdownAmount: 0,
      maxDrawdownPct: 0,
      closedTrades: [],
      equityHistory: [{ day: 0, equity: Math.round(initialCash), realizedPnl: 0, dailyPnl: 0 }],
      allowNegativeCash,
    });
    return this.getAccountState(accountId);
  }

  seedInitialPosition(accountId: string, symbol: string, quantity: number, entryPrice: number): boolean {
    const acc = this.accounts.get(accountId);
    if (!acc || !Number.isInteger(quantity) || quantity <= 0 || entryPrice <= 0) return false;

    const cfg = this.getSymbolConfig(symbol);
    if (cfg.isFutures) return false;

    const mult = this.getMultiplier(cfg);
    const totalCost = Math.round(entryPrice * quantity * mult);
    if (totalCost <= 0 || acc.cash < totalCost) return false;

    acc.cash -= totalCost;
    const existing = acc.positions[symbol];
    const prevQty = existing?.quantity ?? 0;
    if (existing && existing.quantity > 0) {
      const combinedQty = existing.quantity + quantity;
      existing.averageEntryPrice =
        (existing.averageEntryPrice * existing.quantity + entryPrice * quantity) / combinedQty;
      existing.quantity = combinedQty;
    } else {
      acc.positions[symbol] = {
        quantity,
        averageEntryPrice: entryPrice,
      };
    }
    this.syncShortCacheDelta(symbol, prevQty, acc.positions[symbol].quantity);
    return true;
  }

  grantInitialPosition(
    accountId: string,
    symbol: string,
    quantity: number,
    entryPrice: number,
    deductCash = false
  ): boolean {
    const acc = this.accounts.get(accountId);
    if (!acc || !Number.isInteger(quantity) || quantity <= 0 || entryPrice <= 0) return false;

    const cfg = this.getSymbolConfig(symbol);
    if (cfg.isFutures) return false;

    const mult = this.getMultiplier(cfg);
    const grantedValue = Math.round(entryPrice * quantity * mult);
    if (grantedValue <= 0) return false;
    if (deductCash && acc.cash < grantedValue) return false;

    const existing = acc.positions[symbol];
    const prevQty = existing?.quantity ?? 0;
    if (existing && existing.quantity > 0) {
      const combinedQty = existing.quantity + quantity;
      existing.averageEntryPrice =
        (existing.averageEntryPrice * existing.quantity + entryPrice * quantity) / combinedQty;
      existing.quantity = combinedQty;
    } else {
      acc.positions[symbol] = {
        quantity,
        averageEntryPrice: entryPrice,
      };
    }
    this.syncShortCacheDelta(symbol, prevQty, acc.positions[symbol].quantity);

    if (deductCash) {
      acc.cash -= grantedValue;
    } else {
      acc.initialCash += grantedValue;
      acc.peakEquity += grantedValue;
      if (acc.equityHistory.length > 0 && acc.equityHistory[0].day === 0) {
        acc.equityHistory[0].equity = Math.round(acc.initialCash);
      }
    }
    return true;
  }

  /**
   * O(1) 統計全市場目前所有帳戶在指定標的上的現貨放空總張數
   */
  getTotalShortUsedLots(symbol: string): number {
    const cfg = this.getSymbolConfig(symbol);
    if (cfg.isFutures) return 0;
    return this.shortUsedBySymbol.get(symbol) ?? 0;
  }

  /**
   * 查詢自營商（lenderAccountId）對指定現貨標的的剩餘可用借券張數（O(1) 快取版）
   */
  getAvailableBorrowLots(symbol: string, lenderAccountId = 'prop_dealer_1'): number {
    const cfg = this.getSymbolConfig(symbol);
    if (cfg.isFutures) return Number.MAX_SAFE_INTEGER;

    const lenderAcc = this.accounts.get(lenderAccountId);
    if (!lenderAcc) return Number.MAX_SAFE_INTEGER;

    const lenderPosQty = lenderAcc.positions[symbol]?.quantity ?? 0;
    const lenderLongLots = Math.max(0, lenderPosQty);
    const lenderShortLots = lenderPosQty < 0 ? Math.abs(lenderPosQty) : 0;
    const otherShortLots = Math.max(0, this.getTotalShortUsedLots(symbol) - lenderShortLots);

    return Math.max(0, lenderLongLots - otherShortLots);
  }

  /**
   * 換日結算全市場融券借券費：依各帳戶現貨空單收盤市值按日息率扣款，全額撥入自營商（lenderAccountId）現金帳戶
   */
  collectDailyShortBorrowFees(
    lenderAccountId = 'prop_dealer_1',
    dailyBorrowRate = 0.0001
  ): { totalFeeCollected: number; totalBorrowedValue: number } {
    const lenderAcc = this.accounts.get(lenderAccountId);
    if (!lenderAcc || dailyBorrowRate <= 0) {
      return { totalFeeCollected: 0, totalBorrowedValue: 0 };
    }

    let totalFeeCollected = 0;
    let totalBorrowedValue = 0;

    for (const acc of this.accounts.values()) {
      if (acc.accountId === lenderAccountId) continue;
      let accountBorrowFee = 0;

      for (const [symbol, pos] of Object.entries(acc.positions)) {
        if (pos.quantity >= 0) continue;
        const cfg = this.getSymbolConfig(symbol);
        if (cfg.isFutures) continue;

        const mult = this.getMultiplier(cfg);
        const lastPrice = this.marketPrices.get(symbol)?.last ?? pos.averageEntryPrice;
        const shortNotional = lastPrice * Math.abs(pos.quantity) * mult;
        if (shortNotional <= 0) continue;

        totalBorrowedValue += shortNotional;
        accountBorrowFee += Math.max(1, Math.round(shortNotional * dailyBorrowRate));
      }

      if (accountBorrowFee > 0) {
        acc.cash -= accountBorrowFee;
        acc.realizedPnl -= accountBorrowFee;
        acc.totalFeesPaid += accountBorrowFee;
        totalFeeCollected += accountBorrowFee;
      }
    }

    if (totalFeeCollected > 0) {
      lenderAcc.cash += totalFeeCollected;
      lenderAcc.realizedPnl += totalFeeCollected;
    }

    return { totalFeeCollected, totalBorrowedValue };
  }

  recordDailyEquitySnapshot(accountId: string, tradingDay: number): void {
    const acc = this.accounts.get(accountId);
    if (!acc) return;
    const state = this.getAccountState(accountId);
    const prevPoint = acc.equityHistory[acc.equityHistory.length - 1];
    const prevEq = prevPoint ? prevPoint.equity : acc.initialCash;
    const dailyPnl = Math.round(state.equity - prevEq);

    if (prevPoint && prevPoint.day === tradingDay) {
      prevPoint.equity = state.equity;
      prevPoint.realizedPnl = state.realizedPnl;
      const basePrev =
        acc.equityHistory.length >= 2
          ? acc.equityHistory[acc.equityHistory.length - 2].equity
          : acc.initialCash;
      prevPoint.dailyPnl = Math.round(state.equity - basePrev);
      return;
    }

    acc.equityHistory.push({
      day: tradingDay,
      equity: state.equity,
      realizedPnl: state.realizedPnl,
      dailyPnl,
    });
    if (acc.equityHistory.length > 300) {
      acc.equityHistory.shift();
    }
  }

  topUpAccountIfBelow(accountId: string, minFreeCashThreshold: number, targetCash: number): boolean {
    const acc = this.accounts.get(accountId);
    if (!acc) return false;
    const state = this.getAccountState(accountId);
    if (state.freeCash < minFreeCashThreshold) {
      const deficit = Math.max(0, targetCash - state.freeCash);
      if (deficit > 0) {
        acc.cash += deficit;
        return true;
      }
    }
    return false;
  }

  emergencyTopUpByEquity(accountId: string, minEquityThreshold: number, targetEquity: number): boolean {
    const acc = this.accounts.get(accountId);
    if (!acc) return false;
    const state = this.getAccountState(accountId);
    if (state.equity < minEquityThreshold) {
      const deficit = Math.max(0, targetEquity - state.equity);
      if (deficit > 0) {
        acc.cash += deficit;
        return true;
      }
    }
    return false;
  }

  adjustCashFlow(accountId: string, deltaCash: number, minCashFloor = -Infinity): number {
    const acc = this.accounts.get(accountId);
    if (!acc || !Number.isFinite(deltaCash) || deltaCash === 0) return 0;
    const nextCash = Math.max(minCashFloor, acc.cash + deltaCash);
    const applied = nextCash - acc.cash;
    acc.cash = nextCash;
    return applied;
  }

  setMarketPrice(symbol: string, price: number, limitUp?: number, limitDown?: number): void {
    if (Number.isFinite(price) && price > 0) {
      const prev = this.marketPrices.get(symbol);
      this.marketPrices.set(symbol, {
        last: price,
        limitUp: limitUp ?? prev?.limitUp ?? price * 1.1,
        limitDown: limitDown ?? prev?.limitDown ?? price * 0.9,
      });
    }
  }

  getSymbolConfig(symbol: string): LiquidityConfig {
    return this.configs.get(symbol) ?? this.defaultConfig;
  }

  updateSymbolConfig(symbol: string, partial: Partial<LiquidityConfig>): void {
    const current = this.getSymbolConfig(symbol);
    this.configs.set(symbol, { ...current, ...partial });
    if (partial.isFutures !== undefined) {
      this.rebuildShortCache();
    }
  }

  setLeverage(accountId: string, leverage: number, symbol?: string): AccountState {
    const acc = this.requireAccount(accountId);
    const maxLev = symbol ? this.getSymbolConfig(symbol).maxLeverage : this.defaultConfig.maxLeverage;
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > maxLev) {
      throw new Error(`槓桿倍數必須介於 1 至 ${maxLev} 倍之間`);
    }

    if (leverage < acc.leverage) {
      const currentState = this.getAccountState(accountId);
      let totalRequiredMargin = 0;
      for (const [sym, pos] of Object.entries(acc.positions)) {
        if (pos.quantity === 0) continue;
        const cfg = this.getSymbolConfig(sym);
        const mult = this.getMultiplier(cfg);
        const lastPrice = this.marketPrices.get(sym)?.last ?? pos.averageEntryPrice;
        const notional = lastPrice * Math.abs(pos.quantity) * mult;
        const rate = cfg.fixedInitialMarginRate ?? 1 / leverage;
        totalRequiredMargin += notional * rate;
      }
      if (totalRequiredMargin > currentState.equity + acc.creditLimit) {
        throw new Error(`現有持倉過重，調降至 ${leverage}x 將導致保證金不足`);
      }
    }

    acc.leverage = leverage;
    return this.getAccountState(accountId);
  }

  onTrade(trade: Trade, buyOrder: Order, sellOrder: Order): void {
    this.setMarketPrice(trade.symbol, trade.price);
    const cfg = this.getSymbolConfig(trade.symbol);

    const isBuyMaker = trade.makerOrderId === buyOrder.id;
    const isSellMaker = trade.makerOrderId === sellOrder.id;

    if (this.accounts.has(buyOrder.accountId)) {
      this.settleBuy(
        buyOrder.accountId,
        trade.symbol,
        trade.price,
        trade.quantity,
        isBuyMaker ? cfg.makerFeeRate : cfg.takerFeeRate,
        trade.timestamp
      );
      this.recordDrawdownSnapshot(buyOrder.accountId);
    }

    if (this.accounts.has(sellOrder.accountId)) {
      this.settleSell(
        sellOrder.accountId,
        trade.symbol,
        trade.price,
        trade.quantity,
        isSellMaker ? cfg.makerFeeRate : cfg.takerFeeRate,
        cfg.taxRate,
        trade.timestamp
      );
      this.recordDrawdownSnapshot(sellOrder.accountId);
    }
  }

  recordDrawdownSnapshot(accountId: string): void {
    const acc = this.accounts.get(accountId);
    if (!acc) return;
    const state = this.getAccountState(accountId);
    const eq = state.equity;
    if (eq > acc.peakEquity) {
      acc.peakEquity = eq;
    }
    const ddAmount = Math.max(0, acc.peakEquity - eq);
    if (ddAmount > acc.maxDrawdownAmount) {
      acc.maxDrawdownAmount = ddAmount;
    }
    const ddPct = acc.peakEquity > 0 ? (ddAmount / acc.peakEquity) * 100 : 0;
    if (ddPct > acc.maxDrawdownPct) {
      acc.maxDrawdownPct = ddPct;
    }
  }

  getPerformanceStats(accountId: string, currentDay = 1): PerformanceStats {
    const acc = this.requireAccount(accountId);
    this.recordDrawdownSnapshot(accountId);
    const state = this.getAccountState(accountId);

    let winTrades = 0;
    let lossTrades = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    let totalClosedNet = 0;

    for (const r of acc.closedTrades) {
      totalClosedNet += r.netPnl;
      if (r.netPnl > 0) {
        winTrades++;
        grossProfit += r.netPnl;
      } else if (r.netPnl < 0) {
        lossTrades++;
        grossLoss += Math.abs(r.netPnl);
      }
    }

    const totalClosedTrades = acc.closedTrades.length;
    const winRatePct =
      totalClosedTrades > 0 ? Math.round((winTrades / totalClosedTrades) * 1000) / 10 : 0;
    const profitFactor =
      grossLoss > 0 ? Math.round((grossProfit / grossLoss) * 100) / 100 : null;
    const avgWin = winTrades > 0 ? Math.round(grossProfit / winTrades) : 0;
    const avgLoss = lossTrades > 0 ? Math.round(grossLoss / lossTrades) : 0;
    const expectancyPerTrade =
      totalClosedTrades > 0 ? Math.round(totalClosedNet / totalClosedTrades) : 0;

    const baseCap = acc.initialCash > 0 ? acc.initialCash : 1_000_000;
    const netReturnPct = Math.round(((state.equity - baseCap) / baseCap) * 10000) / 100;

    const history = [...acc.equityHistory];
    const lastHist = history[history.length - 1];
    const prevEq = lastHist ? lastHist.equity : Math.round(baseCap);
    if (!lastHist || lastHist.day < currentDay) {
      history.push({
        day: currentDay,
        equity: state.equity,
        realizedPnl: state.realizedPnl,
        dailyPnl: Math.round(state.equity - prevEq),
      });
    } else if (lastHist.day === currentDay) {
      const basePrev =
        history.length >= 2 ? history[history.length - 2].equity : Math.round(baseCap);
      history[history.length - 1] = {
        day: currentDay,
        equity: state.equity,
        realizedPnl: state.realizedPnl,
        dailyPnl: Math.round(state.equity - basePrev),
      };
    }

    return {
      initialCapital: Math.round(baseCap),
      currentEquity: state.equity,
      netReturnPct,
      totalClosedTrades,
      winTrades,
      lossTrades,
      winRatePct,
      grossProfit: Math.round(grossProfit),
      grossLoss: Math.round(grossLoss),
      profitFactor,
      avgWin,
      avgLoss,
      expectancyPerTrade,
      maxDrawdownAmount: Math.round(acc.maxDrawdownAmount),
      maxDrawdownPct: Math.round(acc.maxDrawdownPct * 100) / 100,
      totalFeesPaid: Math.round(acc.totalFeesPaid),
      totalTaxPaid: Math.round(acc.totalTaxPaid),
      recentClosedTrades: [...acc.closedTrades].reverse().slice(0, 150),
      equityHistory: history,
    };
  }

  settleFuturesAtPrice(
    symbol: string,
    settlementPrice: number,
    targetAccountId = 'player_1'
  ): {
    settledAccountIds: string[];
    settlementsByAccount: Record<string, { quantity: number; netPnl: number }>;
    playerQty: number;
    playerPnl: number;
  } {
    const cfg = this.getSymbolConfig(symbol);
    const mult = this.getMultiplier(cfg);
    const settledAccountIds: string[] = [];
    const settlementsByAccount: Record<string, { quantity: number; netPnl: number }> = {};
    let playerQty = 0;
    let playerPnl = 0;
    const now = Date.now();

    for (const acc of this.accounts.values()) {
      const pos = acc.positions[symbol];
      if (!pos || pos.quantity === 0) continue;

      const qty = pos.quantity;
      const absQty = Math.abs(qty);
      const pnl =
        qty > 0
          ? (settlementPrice - pos.averageEntryPrice) * absQty * mult
          : (pos.averageEntryPrice - settlementPrice) * absQty * mult;
      const tax = Math.round(settlementPrice * absQty * mult * cfg.taxRate);
      const netPnl = Math.round(pnl - tax);

      acc.cash += netPnl;
      acc.realizedPnl += netPnl;
      acc.totalTaxPaid += tax;

      this.pushClosedRecord(acc, {
        symbol,
        direction: qty > 0 ? 'LONG' : 'SHORT',
        quantity: absQty,
        entryPrice: pos.averageEntryPrice,
        exitPrice: settlementPrice,
        grossPnl: Math.round(pnl),
        feeAndTax: tax,
        netPnl,
        timestamp: now,
      });

      delete acc.positions[symbol];
      this.syncShortCacheDelta(symbol, qty, 0);
      settledAccountIds.push(acc.accountId);
      settlementsByAccount[acc.accountId] = { quantity: qty, netPnl };
      this.recordDrawdownSnapshot(acc.accountId);

      if (acc.accountId === targetAccountId) {
        playerQty = qty;
        playerPnl = netPnl;
      }
    }

    this.setMarketPrice(symbol, settlementPrice);
    return { settledAccountIds, settlementsByAccount, playerQty, playerPnl };
  }

  canPlaceOrder(
    accountId: string,
    symbol: string,
    side: 'BUY' | 'SELL',
    price: number | undefined,
    quantity: number,
    openOrders: Iterable<Order>,
    orderType: Order['type'] = 'LIMIT'
  ): boolean {
    const acc = this.requireAccount(accountId);
    const state = this.getAccountState(accountId);
    const cfg = this.getSymbolConfig(symbol);
    const mult = this.getMultiplier(cfg);
    const marginRate = this.getEffectiveMarginRate(acc, cfg);
    const bounds = this.marketPrices.get(symbol) ?? { last: 100, limitUp: 110, limitDown: 90 };

    const checkPrice =
      price && price > 0
        ? price
        : side === 'BUY'
          ? bounds.limitUp
          : bounds.last;

    const orderValue = checkPrice * quantity * mult;
    if (orderValue <= 0) return false;
    if (state.equity + acc.creditLimit <= 0) return false;

    const currentQty = acc.positions[symbol]?.quantity ?? 0;

    if (orderType === 'STOP') {
      if (side === 'BUY' && currentQty < 0 && quantity <= Math.abs(currentQty)) return true;
      if (side === 'SELL' && currentQty > 0 && quantity <= currentQty) return true;
    }

    let pendingBuyQty = 0;
    let pendingSellQty = 0;
    let pendingFeeBuffer = 0;
    const bySymbolPending = new Map<
      string,
      { buyQty: number; sellQty: number; buyNotional: number; sellNotional: number }
    >();

    for (const o of openOrders) {
      if (o.type === 'STOP') continue;
      if (o.status !== 'OPEN' && o.status !== 'PARTIAL') continue;
      const rem = o.quantity - o.filledQuantity;
      if (rem <= 0) continue;
      const oBounds = this.marketPrices.get(o.symbol) ?? bounds;
      const oCfg = this.getSymbolConfig(o.symbol);
      const oMult = this.getMultiplier(oCfg);
      const oPrice = o.price && o.price > 0 ? o.price : oBounds.limitUp;
      const oNotional = rem * oPrice * oMult;

      const oFeeRate =
        oCfg.isFutures || o.side === 'SELL'
          ? oCfg.takerFeeRate + oCfg.taxRate
          : oCfg.takerFeeRate;
      pendingFeeBuffer += Math.max(0, oNotional * oFeeRate);

      const entry = bySymbolPending.get(o.symbol) ?? {
        buyQty: 0,
        sellQty: 0,
        buyNotional: 0,
        sellNotional: 0,
      };
      if (o.side === 'BUY') {
        entry.buyQty += rem;
        entry.buyNotional += oNotional;
        if (o.symbol === symbol) pendingBuyQty += rem;
      } else {
        entry.sellQty += rem;
        entry.sellNotional += oNotional;
        if (o.symbol === symbol) pendingSellQty += rem;
      }
      bySymbolPending.set(o.symbol, entry);
    }

    let pendingMargin = 0;
    for (const [sym, p] of bySymbolPending.entries()) {
      const sCfg = this.getSymbolConfig(sym);
      const sRate = this.getEffectiveMarginRate(acc, sCfg);
      const posQty = acc.positions[sym]?.quantity ?? 0;
      const shortCoverCapacity = Math.max(0, -posQty);
      const netPendingBuyRatio = p.buyQty > 0 ? Math.max(0, p.buyQty - shortCoverCapacity) / p.buyQty : 0;
      const longCoverCapacity = Math.max(0, posQty);
      const netPendingSellRatio = p.sellQty > 0 ? Math.max(0, p.sellQty - longCoverCapacity) / p.sellQty : 0;

      const buyAddMargin = p.buyNotional * netPendingBuyRatio * sRate;
      const sellAddMargin = p.sellNotional * netPendingSellRatio * sRate;
      pendingMargin += Math.max(buyAddMargin, sellAddMargin);
    }

    const feeRateBuffer =
      cfg.isFutures || side === 'SELL' ? cfg.takerFeeRate + cfg.taxRate : cfg.takerFeeRate;
    const estCostBuffer = Math.max(0, orderValue * feeRateBuffer);

    const isPureCloseBuy = side === 'BUY' && currentQty + pendingBuyQty + quantity <= 0;
    const isPureCloseSell = side === 'SELL' && currentQty - pendingSellQty - quantity >= 0;

    if (side === 'BUY' && !isPureCloseBuy && acc.allowNegativeCash === false) {
      let pendingBuyNotionalTotal = 0;
      for (const p of bySymbolPending.values()) pendingBuyNotionalTotal += p.buyNotional;
      if (acc.cash < orderValue + estCostBuffer + pendingBuyNotionalTotal) return false;
    }

    if (isPureCloseBuy || isPureCloseSell) {
      if (orderType === 'MARKET') {
        const worstCloseLoss = isPureCloseBuy
          ? Math.max(0, (bounds.limitUp - bounds.last) * quantity * mult)
          : Math.max(0, (bounds.last - bounds.limitDown) * quantity * mult);
        const worstCloseCost =
          (isPureCloseBuy ? bounds.limitUp : bounds.limitDown) *
          quantity *
          mult *
          feeRateBuffer;

        if (state.equity + acc.creditLimit - worstCloseLoss - worstCloseCost <= 0) {
          return false;
        }
      }
      return true;
    }

    let netNewQty = quantity;
    let worstSlippageLoss = 0;

    if (side === 'BUY' && currentQty < 0) {
      const remainingShortToClose = Math.max(0, Math.abs(currentQty) - pendingBuyQty);
      const closeQty = Math.min(quantity, remainingShortToClose);
      netNewQty = Math.max(0, quantity - closeQty);
      if (orderType === 'MARKET') {
        worstSlippageLoss = Math.max(0, (bounds.limitUp - bounds.last) * closeQty * mult);
      }
    } else if (side === 'SELL' && currentQty > 0) {
      const remainingLongToClose = Math.max(0, currentQty - pendingSellQty);
      const closeQty = Math.min(quantity, remainingLongToClose);
      netNewQty = Math.max(0, quantity - closeQty);
      if (orderType === 'MARKET') {
        worstSlippageLoss = Math.max(0, (bounds.last - bounds.limitDown) * closeQty * mult);
      }
    }

    const netOrderValue = checkPrice * netNewQty * mult;
    const requiredMargin = netOrderValue * marginRate;
    const effectiveEquity =
      state.equity + acc.creditLimit - worstSlippageLoss - pendingFeeBuffer - estCostBuffer;
    const freeMargin = effectiveEquity - state.usedMargin - pendingMargin;

    return freeMargin >= requiredMargin && effectiveEquity >= requiredMargin;
  }

  getAccountState(accountId: string): AccountState {
    const acc = this.requireAccount(accountId);
    let totalSpotSignedMarketValue = 0;
    let totalFuturesUnrealized = 0;
    let totalUsedMargin = 0;
    let totalMaintenanceMargin = 0;
    let longNotional = 0;
    let shortNotional = 0;
    let shortCollateralLocked = 0;
    let futuresInitialMarginLocked = 0;

    const entries: {
      symbol: string;
      qty: number;
      avgPrice: number;
      lastPrice: number;
      unrealized: number;
      maintRate: number;
      mult: number;
      isFutures: boolean;
      initMargin: number;
      maintMargin: number;
    }[] = [];

    for (const [symbol, pos] of Object.entries(acc.positions)) {
      if (pos.quantity === 0) continue;
      const lastPrice = this.marketPrices.get(symbol)?.last ?? pos.averageEntryPrice;
      const cfg = this.getSymbolConfig(symbol);
      const mult = this.getMultiplier(cfg);
      const isFutures = Boolean(cfg.isFutures);
      const absQty = Math.abs(pos.quantity);
      const notional = lastPrice * absQty * mult;
      const entryNotional = pos.averageEntryPrice * absQty * mult;

      const unrealized =
        pos.quantity > 0
          ? (lastPrice - pos.averageEntryPrice) * absQty * mult
          : (pos.averageEntryPrice - lastPrice) * absQty * mult;

      const initRate = this.getEffectiveMarginRate(acc, cfg);
      const initMargin = (isFutures ? entryNotional : notional) * initRate;
      const maintMargin = (isFutures ? entryNotional : notional) * cfg.maintenanceMarginRate;

      totalUsedMargin += initMargin;
      totalMaintenanceMargin += maintMargin;

      if (isFutures) {
        totalFuturesUnrealized += unrealized;
        futuresInitialMarginLocked += initMargin;
      } else {
        totalSpotSignedMarketValue += pos.quantity * lastPrice * mult;
        if (pos.quantity > 0) {
          longNotional += notional;
        } else {
          shortNotional += notional;
          shortCollateralLocked += pos.averageEntryPrice * absQty * mult;
        }
      }

      entries.push({
        symbol,
        qty: pos.quantity,
        avgPrice: pos.averageEntryPrice,
        lastPrice,
        unrealized,
        maintRate: cfg.maintenanceMarginRate,
        mult,
        isFutures,
        initMargin,
        maintMargin,
      });
    }

    const equity = acc.cash + totalSpotSignedMarketValue + totalFuturesUnrealized;
    const freeCash = Math.max(0, acc.cash - shortCollateralLocked - futuresInitialMarginLocked);
    const positionsView: Record<string, Position> = {};
    const isSinglePosition = entries.length === 1;

    for (const item of entries) {
      const absQty = Math.abs(item.qty);
      const units = absQty * item.mult;
      const safetyBuffer = item.isFutures
        ? Math.max(0, item.initMargin + item.unrealized - item.maintMargin)
        : Math.max(0, equity - totalMaintenanceMargin);

      const liquidationPrice =
        item.isFutures || isSinglePosition
          ? item.isFutures
            ? item.qty > 0
              ? Math.max(0, Math.round((item.lastPrice - safetyBuffer / units) * 100) / 100)
              : Math.round((item.lastPrice + safetyBuffer / units) * 100) / 100
            : item.qty > 0
              ? Math.max(0, Math.round((item.lastPrice - safetyBuffer / (units * (1 - item.maintRate))) * 100) / 100)
              : Math.round((item.lastPrice + safetyBuffer / (units * (1 + item.maintRate))) * 100) / 100
          : undefined;

      positionsView[item.symbol] = {
        symbol: item.symbol,
        quantity: item.qty,
        averageEntryPrice: Math.round(item.avgPrice * 100) / 100,
        unrealizedPnl: Math.round(item.unrealized),
        liquidationPrice,
        isFutures: item.isFutures,
        initialMargin: Math.round(item.initMargin),
        maintenanceMargin: Math.round(item.maintMargin),
      };
    }

    const longBorrowed = Math.max(0, longNotional - freeCash);
    const borrowedAmount = longBorrowed + shortNotional;

    const totalNotional =
      longNotional +
      shortNotional +
      entries
        .filter((e) => e.isFutures)
        .reduce((sum, e) => sum + e.lastPrice * Math.abs(e.qty) * e.mult, 0);

    const marginRatio =
      totalNotional > 0 ? Math.round((equity / totalNotional) * 1000) / 10 : null;

    const buyingPower = Math.max(0, (equity + acc.creditLimit - totalUsedMargin) * acc.leverage);

    return {
      accountId: acc.accountId,
      tier: acc.tier,
      cash: Math.round(acc.cash),
      freeCash: Math.round(freeCash),
      equity: Math.round(equity),
      initialEquity: Math.round(acc.initialCash),
      realizedPnl: Math.round(acc.realizedPnl),
      positions: positionsView,
      leverage: acc.leverage,
      buyingPower: Math.round(buyingPower),
      usedMargin: Math.round(totalUsedMargin),
      maintenanceMargin: Math.round(totalMaintenanceMargin),
      marginRatio,
      borrowedAmount: Math.round(borrowedAmount),
      creditLimit: acc.creditLimit > 0 ? acc.creditLimit : undefined,
    };
  }

  getLiquidatableSymbols(accountId: string): string[] {
    const acc = this.requireAccount(accountId);
    if (acc.tier === 'MARKET_MAKER') return [];
    const state = this.getAccountState(accountId);
    const syms = new Set<string>();

    if (state.maintenanceMargin > 0 && state.equity < state.maintenanceMargin) {
      for (const sym of Object.keys(state.positions)) {
        syms.add(sym);
      }
      return Array.from(syms);
    }

    for (const [sym, pos] of Object.entries(state.positions)) {
      if (pos.isFutures && pos.initialMargin !== undefined && pos.maintenanceMargin !== undefined) {
        if (pos.initialMargin + pos.unrealizedPnl < pos.maintenanceMargin) {
          syms.add(sym);
        }
      }
    }

    return Array.from(syms);
  }

  isLiquidatable(accountId: string): boolean {
    return this.getLiquidatableSymbols(accountId).length > 0;
  }

  exportRawAccount(accountId: string): InternalAccount {
    return structuredClone(this.requireAccount(accountId));
  }

  importRawAccount(raw: InternalAccount): void {
    const cloned = structuredClone(raw);
    const existingAccount = this.accounts.get(cloned.accountId);
    if (cloned.allowNegativeCash === undefined && existingAccount) {
      cloned.allowNegativeCash = existingAccount.allowNegativeCash;
    }
    cloned.initialCash = Number.isFinite(cloned.initialCash) ? cloned.initialCash : cloned.cash;
    cloned.totalFeesPaid = Number.isFinite(cloned.totalFeesPaid) ? cloned.totalFeesPaid : 0;
    cloned.totalTaxPaid = Number.isFinite(cloned.totalTaxPaid) ? cloned.totalTaxPaid : 0;
    cloned.peakEquity = Number.isFinite(cloned.peakEquity) ? cloned.peakEquity : cloned.cash;
    cloned.maxDrawdownAmount = Number.isFinite(cloned.maxDrawdownAmount) ? cloned.maxDrawdownAmount : 0;
    cloned.maxDrawdownPct = Number.isFinite(cloned.maxDrawdownPct) ? cloned.maxDrawdownPct : 0;
    cloned.closedTrades = Array.isArray(cloned.closedTrades) ? cloned.closedTrades : [];
    cloned.equityHistory =
      Array.isArray(cloned.equityHistory) && cloned.equityHistory.length > 0
        ? cloned.equityHistory
        : [{ day: 0, equity: Math.round(cloned.initialCash), realizedPnl: 0, dailyPnl: 0 }];
    this.accounts.set(cloned.accountId, cloned);
    this.rebuildShortCache();
  }

  private pushClosedRecord(acc: InternalAccount, rec: Omit<ClosedTradeRecord, 'id' | 'cumulativeRealizedPnl'>): void {
    acc.closedTrades.push({
      id: `cls_${++this.closedSeq}_${rec.timestamp}`,
      ...rec,
      cumulativeRealizedPnl: Math.round(acc.realizedPnl),
    });
    if (acc.closedTrades.length > 200) {
      acc.closedTrades.shift();
    }
  }

  private requireAccount(accountId: string): InternalAccount {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error(`找不到帳戶：${accountId}`);
    return acc;
  }

  private settleBuy(
    accountId: string,
    symbol: string,
    price: number,
    qty: number,
    feeRate: number,
    timestamp = Date.now()
  ): void {
    const acc = this.requireAccount(accountId);
    const cfg = this.getSymbolConfig(symbol);
    const mult = this.getMultiplier(cfg);
    const grossAmount = price * qty * mult;
    const fee = Math.round(grossAmount * feeRate);

    acc.totalFeesPaid += fee;

    if (cfg.isFutures) {
      acc.cash -= fee;
      acc.realizedPnl -= fee;
    } else {
      acc.cash -= grossAmount + fee;
      acc.realizedPnl -= fee;
    }

    const current = acc.positions[symbol] ?? { quantity: 0, averageEntryPrice: 0 };
    const prevQty = current.quantity;

    if (current.quantity >= 0) {
      const totalCost = current.averageEntryPrice * current.quantity + price * qty;
      current.quantity += qty;
      current.averageEntryPrice = totalCost / current.quantity;
    } else {
      const shortQty = Math.abs(current.quantity);
      const closedQty = Math.min(qty, shortQty);
      const grossPnl = (current.averageEntryPrice - price) * closedQty * mult;
      const closeFee = Math.round(fee * (closedQty / qty));
      const netPnl = Math.round(grossPnl - closeFee);

      if (cfg.isFutures) acc.cash += grossPnl;
      acc.realizedPnl += grossPnl;

      this.pushClosedRecord(acc, {
        symbol,
        direction: 'SHORT',
        quantity: closedQty,
        entryPrice: Math.round(current.averageEntryPrice * 100) / 100,
        exitPrice: price,
        grossPnl: Math.round(grossPnl),
        feeAndTax: closeFee,
        netPnl,
        timestamp,
      });

      if (qty <= shortQty) {
        current.quantity += qty;
        if (current.quantity === 0) current.averageEntryPrice = 0;
      } else {
        current.quantity = qty - shortQty;
        current.averageEntryPrice = price;
      }
    }

    const nextQty = current.quantity;
    if (nextQty === 0) {
      delete acc.positions[symbol];
    } else {
      acc.positions[symbol] = current;
    }
    this.syncShortCacheDelta(symbol, prevQty, nextQty);
  }

  private settleSell(
    accountId: string,
    symbol: string,
    price: number,
    qty: number,
    feeRate: number,
    taxRate: number,
    timestamp = Date.now()
  ): void {
    const acc = this.requireAccount(accountId);
    const cfg = this.getSymbolConfig(symbol);
    const mult = this.getMultiplier(cfg);
    const grossAmount = price * qty * mult;
    const fee = Math.round(grossAmount * feeRate);
    const tax = Math.round(grossAmount * taxRate);

    acc.totalFeesPaid += fee;
    acc.totalTaxPaid += tax;

    if (cfg.isFutures) {
      acc.cash -= fee + tax;
      acc.realizedPnl -= fee + tax;
    } else {
      acc.cash += grossAmount - fee - tax;
      acc.realizedPnl -= fee + tax;
    }

    const current = acc.positions[symbol] ?? { quantity: 0, averageEntryPrice: 0 };
    const prevQty = current.quantity;

    if (current.quantity <= 0) {
      const shortQty = Math.abs(current.quantity);
      const totalProceeds = current.averageEntryPrice * shortQty + price * qty;
      current.quantity -= qty;
      current.averageEntryPrice = totalProceeds / Math.abs(current.quantity);
    } else {
      const closedQty = Math.min(qty, current.quantity);
      const grossPnl = (price - current.averageEntryPrice) * closedQty * mult;
      const closeCost = Math.round((fee + tax) * (closedQty / qty));
      const netPnl = Math.round(grossPnl - closeCost);

      if (cfg.isFutures) acc.cash += grossPnl;
      acc.realizedPnl += grossPnl;

      this.pushClosedRecord(acc, {
        symbol,
        direction: 'LONG',
        quantity: closedQty,
        entryPrice: Math.round(current.averageEntryPrice * 100) / 100,
        exitPrice: price,
        grossPnl: Math.round(grossPnl),
        feeAndTax: closeCost,
        netPnl,
        timestamp,
      });

      if (qty <= current.quantity) {
        current.quantity -= qty;
        if (current.quantity === 0) current.averageEntryPrice = 0;
      } else {
        current.quantity = -(qty - current.quantity);
        current.averageEntryPrice = price;
      }
    }

    const nextQty = current.quantity;
    if (nextQty === 0) {
      delete acc.positions[symbol];
    } else {
      acc.positions[symbol] = current;
    }
    this.syncShortCacheDelta(symbol, prevQty, nextQty);
  }
}
import { describe, expect, it } from 'vitest';
import { AccountManager } from './AccountManager';
import { LocalMarketAdapter } from '../core/LocalMarketAdapter';
import { TickSystem } from '../core/TickSystem';
import { MarketMakerBot } from '../ai/MarketMakerBot';
import { SaveManager } from '../storage/SaveManager';
import {
  DEFAULT_STOCKS,
  FUTURES_SYMBOL,
  INDEX_BASE_POINTS,
  INDEX_SYMBOL,
  SECTOR_INDEX_BASE_POINTS,
} from '../config/stocks';
import { DEFAULT_BOT_PROFILES } from '../ai/bots.config';
import type { Order, Trade } from '../types/market';

function makeTrade(symbol: string, price: number, quantity: number, buyId: string, sellId: string, makerId: string): Trade {
  return {
    id: `t_${Math.random()}`,
    symbol,
    price,
    quantity,
    buyerOrderId: buyId,
    sellerOrderId: sellId,
    buyerAccountId: buyId.startsWith('p') ? 'p1' : 'mm',
    sellerAccountId: sellId.startsWith('p') ? 'p1' : 'mm',
    makerOrderId: makerId,
    timestamp: Date.now(),
  };
}

function makeOrder(id: string, accountId: string, symbol: string, side: 'BUY' | 'SELL', price: number, quantity: number): Order {
  return {
    id,
    accountId,
    symbol,
    side,
    type: 'LIMIT',
    price,
    quantity,
    filledQuantity: quantity,
    status: 'FILLED',
    timestamp: Date.now(),
  };
}

describe('AccountManager & LocalMarketAdapter', () => {
  it('融券放空正確鎖定圈存款並計入借券金額', () => {
    const am = new AccountManager();
    am.createAccount('p1', 'RETAIL', 1_000_000, 2);
    am.createAccount('mm', 'MARKET_MAKER', 1_000_000_000, 10, 5_000_000_000);
    am.setMarketPrice('1001', 100, 110, 90);

    const buy = makeOrder('mm_b1', 'mm', '1001', 'BUY', 100, 5);
    const sell = makeOrder('p_s1', 'p1', '1001', 'SELL', 100, 5);
    am.onTrade(makeTrade('1001', 100, 5, 'mm_b1', 'p_s1', 'mm_b1'), buy, sell);

    const state = am.getAccountState('p1');
    expect(state.positions['1001'].quantity).toBe(-5);
    expect(state.borrowedAmount).toBe(500_000);
    expect(state.freeCash).toBeLessThan(1_000_000);
    expect(state.freeCash).toBeGreaterThan(990_000);
  });

  it('重倉狀態下調降槓桿倍數應被拒絕', () => {
    const am = new AccountManager();
    am.createAccount('p1', 'RETAIL', 1_000_000, 10);
    am.createAccount('mm', 'MARKET_MAKER', 1_000_000_000, 10, 5_000_000_000);
    am.setMarketPrice('1001', 100, 110, 90);

    const buy = makeOrder('p_b1', 'p1', '1001', 'BUY', 100, 60);
    const sell = makeOrder('mm_s1', 'mm', '1001', 'SELL', 100, 60);
    am.onTrade(makeTrade('1001', 100, 60, 'p_b1', 'mm_s1', 'mm_s1'), buy, sell);

    expect(() => am.setLeverage('p1', 2)).toThrow();
    expect(am.getAccountState('p1').leverage).toBe(10);
  });

  it('市價買單應以漲停價並計入手續費緩衝試算購買力，避免薄盤掃貨超額', () => {
    const am = new AccountManager();
    am.createAccount('p1', 'RETAIL', 1_000_000, 2);
    am.setMarketPrice('1001', 100, 110, 90);

    expect(am.canPlaceOrder('p1', '1001', 'BUY', undefined, 19, [], 'MARKET')).toBe(false);
    expect(am.canPlaceOrder('p1', '1001', 'BUY', undefined, 18, [], 'MARKET')).toBe(true);
  });

  it('大額市價反手單（多轉空）應扣除平倉最壞滑價虧損後再計算可用保證金', () => {
    const am = new AccountManager();
    am.createAccount('p1', 'RETAIL', 1_000_000, 10);
    am.createAccount('mm', 'MARKET_MAKER', 1_000_000_000, 10, 5_000_000_000);
    am.setMarketPrice('1001', 100, 110, 90);

    const buy = makeOrder('p_b1', 'p1', '1001', 'BUY', 100, 90);
    const sell = makeOrder('mm_s1', 'mm', '1001', 'SELL', 100, 90);
    am.onTrade(makeTrade('1001', 100, 90, 'p_b1', 'mm_s1', 'mm_s1'), buy, sell);

    expect(am.canPlaceOrder('p1', '1001', 'SELL', undefined, 120, [], 'MARKET')).toBe(false);
    expect(am.canPlaceOrder('p1', '1001', 'SELL', undefined, 90, [], 'MARKET')).toBe(true);
  });

  it('單一持倉精確計算強平價；多標的持倉隱藏單一強平價避免誤導', () => {
    const am = new AccountManager();
    am.createAccount('p1', 'RETAIL', 1_000_000, 10);
    am.createAccount('mm', 'MARKET_MAKER', 1_000_000_000, 10, 5_000_000_000);
    am.setMarketPrice('1001', 100, 110, 90);
    am.setMarketPrice('1003', 50, 55, 45);

    const b1 = makeOrder('p_b1', 'p1', '1001', 'BUY', 100, 50);
    const s1 = makeOrder('mm_s1', 'mm', '1001', 'SELL', 100, 50);
    am.onTrade(makeTrade('1001', 100, 50, 'p_b1', 'mm_s1', 'mm_s1'), b1, s1);

    expect(am.getAccountState('p1').positions['1001'].liquidationPrice).toBeDefined();

    const b2 = makeOrder('p_b2', 'p1', '1003', 'BUY', 50, 20);
    const s2 = makeOrder('mm_s2', 'mm', '1003', 'SELL', 50, 20);
    am.onTrade(makeTrade('1003', 50, 20, 'p_b2', 'mm_s2', 'mm_s2'), b2, s2);

    const multiState = am.getAccountState('p1');
    expect(multiState.positions['1001'].liquidationPrice).toBeUndefined();
    expect(multiState.positions['1003'].liquidationPrice).toBeUndefined();
    expect(multiState.marginRatio).not.toBeNull();
  });

  it('試撮集合競價、六大板塊指數連動、六大角色籌碼零和（含自營商）、STOP 二次風控與快照還原', async () => {
    const market = new LocalMarketAdapter(1_000_000);
    const playerId = market.getDefaultPlayerId();
    const dealerId = 'prop_dealer_1';

    expect(market.getGameClock().session).toBe('PRE_OPEN');
    expect(market.getIndexQuote(INDEX_SYMBOL).lastPoints).toBe(INDEX_BASE_POINTS);
    expect(market.getIndexQuote('IDX_SHIP').lastPoints).toBe(SECTOR_INDEX_BASE_POINTS);
    expect(market.getIndexQuote('IDX_MED').lastPoints).toBe(SECTOR_INDEX_BASE_POINTS);

    await expect(
      market.placeOrder({
        accountId: playerId,
        symbol: 'IDX_SHIP',
        side: 'BUY',
        type: 'LIMIT',
        price: 10000,
        quantity: 1,
      })
    ).rejects.toThrow();

    // 新局開場價隨機化後，1003 的參考價每局不同，價位一律由參考價推算。
    const p1003 = market.getRefPrice('1003');
    const up1003 = TickSystem.stepUp(p1003);
    const down1003 = TickSystem.stepDown(p1003);

    await expect(
      market.placeOrder({
        accountId: playerId,
        symbol: '1003',
        side: 'BUY',
        type: 'STOP',
        price: p1003,
        quantity: 1,
      })
    ).rejects.toThrow();

    await market.placeOrder({
      accountId: dealerId,
      symbol: '1003',
      side: 'SELL',
      type: 'LIMIT',
      price: p1003,
      quantity: 8,
    });
    await market.placeOrder({
      accountId: playerId,
      symbol: '1003',
      side: 'BUY',
      type: 'LIMIT',
      price: p1003,
      quantity: 8,
    });

    const openRes = market.skipCurrentPhase();
    expect(openRes.session).toBe('TRADING');

    const idxPts = market.getIntradayPoints(INDEX_SYMBOL);
    expect(idxPts.length).toBeGreaterThan(0);
    expect(idxPts[0].volume).toBeCloseTo((p1003 * 8) / 100_000, 5);

    const shipPts = market.getIntradayPoints('IDX_SHIP');
    expect(shipPts.length).toBeGreaterThan(0);
    expect(shipPts[0].volume).toBeCloseTo((p1003 * 8) / 100_000, 5);

    const flows = market.getDailyInstitutionalFlow('IDX_SHIP');
    expect(flows).toHaveLength(6);
    expect(flows.some((r) => r.group === 'DEALER' && r.label === '自營商')).toBe(true);
    expect(flows.reduce((sum, r) => sum + r.netQty, 0)).toBe(0);
    expect(flows.find((r) => r.group === 'PLAYER')?.netQty).toBe(8);

    await market.placeOrder({
      accountId: playerId,
      symbol: '1003',
      side: 'BUY',
      type: 'STOP',
      price: up1003,
      quantity: 20,
    });
    // 掛一張吃掉大部分購買力的大買單，讓觸價單觸發後被二次風控擋掉（張數依價位換算）。
    const bigBidQty = Math.max(10, Math.floor(1_500_000 / (down1003 * 1000)));
    await market.placeOrder({
      accountId: playerId,
      symbol: '1003',
      side: 'BUY',
      type: 'LIMIT',
      price: down1003,
      quantity: bigBidQty,
    });
    await market.placeOrder({
      accountId: dealerId,
      symbol: '1003',
      side: 'SELL',
      type: 'LIMIT',
      price: up1003,
      quantity: 1,
    });
    await market.placeOrder({
      accountId: 'foreign_value_1',
      symbol: '1003',
      side: 'BUY',
      type: 'LIMIT',
      price: up1003,
      quantity: 1,
    });

    expect(market.getAccountState(playerId).positions['1003'].quantity).toBe(8);
    expect(market.getOpenOrders('1003', playerId).some((o) => o.type === 'STOP')).toBe(false);

    market.applyNewsEvent('1005', {
      headline: '罕見疾病新藥獲海外藥監局核准擴大適應症上市',
      sentimentScore: 0.9,
      valuationImpactPct: 0.15,
    });

    const snap = market.exportSnapshotData({
      whales: {
        '1001': [{ accountId: 'whale_1', phase: 'PUMP', ticksLeft: 7, targetQty: 400, bias: 1 }],
      },
    });
    const restored = new LocalMarketAdapter(1_000_000);
    restored.importSnapshotData(snap);
    expect(restored.getStockValuation('1005')?.news.headline).toBe('罕見疾病新藥獲海外藥監局核准擴大適應症上市');
    expect(restored.getStockValuation('1001')?.fundamental.totalCapitalLots).toBe(2_590_000);
  });

  it('股本規模分級（權值／中型／小型）、PE/PB 區間定價、情緒恐慌指數連動與跨日衰減', () => {
    const market = new LocalMarketAdapter(1_000_000);

    expect(market.getStockCapTier('1001')).toBe('LARGE');
    expect(market.getStockCapTier('1002')).toBe('LARGE');
    expect(market.getStockCapTier('1003')).toBe('LARGE');
    expect(market.getStockCapTier('1004')).toBe('MID');
    expect(market.getStockCapTier('1006')).toBe('MID');
    expect(market.getStockCapTier('1005')).toBe('SMALL');

    const val1001 = market.getStockValuation('1001')!;
    expect(val1001.fundamental.sector).toBe('SEMI');
    expect(val1001.fundamental.model).toBe('PE');
    // 新局開場價隨機化（12-09）：公平價值基準就是抽到的開局價，但仍在原 PE 區間內。
    expect(val1001.effectiveFairValue).toBe(market.getRefPrice('1001'));
    expect(val1001.effectiveFairValue).toBeGreaterThanOrEqual(198);
    expect(val1001.effectiveFairValue).toBeLessThanOrEqual(306);
    expect(val1001.fairValueLow).toBe(198);
    expect(val1001.fairValueHigh).toBe(306);
    expect(val1001.fundamental.totalCapitalLots).toBe(2_590_000);
    expect(val1001.fundamental.floatLots).toBe(2_100_000);

    const val1002 = market.getStockValuation('1002')!;
    expect(val1002.fundamental.sector).toBe('FINANCE');
    expect(val1002.fundamental.model).toBe('PB');
    expect(val1002.effectiveFairValue).toBe(market.getRefPrice('1002'));

    const val1005 = market.getStockValuation('1005')!;
    expect(val1005.fundamental.sector).toBe('PHARMA');
    expect(val1005.effectiveFairValue).toBe(market.getRefPrice('1005'));

    expect(market.getStockValuation('1003')!.fundamental.liquidityScore).toBeGreaterThan(2.0);
    expect(val1005.fundamental.liquidityScore).toBeLessThan(0.3);

    const initialFear = market.getMarketSentiment().fearIndex;
    expect(initialFear).toBe(40);

    const updated = market.applyNewsEvent('1001', {
      headline: '先進製程產能滿載，調升全年財測',
      sentimentScore: 0.8,
      valuationImpactPct: 0.1,
      decayPerDay: 0.5,
    });
    expect(updated.effectiveFairValue).toBeGreaterThan(250);
    expect(updated.news.sentimentScore).toBe(0.8);
    expect(market.getMarketSentiment().fearIndex).toBeLessThan(initialFear);

    market.skipCurrentPhase();
    market.skipCurrentPhase();
    market.skipCurrentPhase();

    const day2Val = market.getStockValuation('1001')!;
    expect(day2Val.news.sentimentScore).toBeCloseTo(0.4, 2);
    expect(day2Val.news.valuationMultiplier).toBeCloseTo(1.05, 3);
  });

  it('指數期貨 IDXF（一點 100 元、固定 10% 保證金、剩餘低於 30% 斷頭、每 10 天結算並撤銷未成交委託）', async () => {
    const market = new LocalMarketAdapter(250_000);
    const playerId = market.getDefaultPlayerId();
    const futMmId = market.getMarketMakerAccountId();

    market.skipCurrentPhase();

    await expect(
      market.placeOrder({
        accountId: playerId,
        symbol: FUTURES_SYMBOL,
        side: 'BUY',
        type: 'LIMIT',
        price: 20_000,
        quantity: 2,
      })
    ).rejects.toThrow();

    await market.placeOrder({
      accountId: futMmId,
      symbol: FUTURES_SYMBOL,
      side: 'SELL',
      type: 'LIMIT',
      price: 20_000,
      quantity: 1,
    });
    await market.placeOrder({
      accountId: playerId,
      symbol: FUTURES_SYMBOL,
      side: 'BUY',
      type: 'LIMIT',
      price: 20_000,
      quantity: 1,
    });

    const accAfterOpen = market.getAccountState(playerId);
    expect(accAfterOpen.positions[FUTURES_SYMBOL].quantity).toBe(1);
    expect(accAfterOpen.positions[FUTURES_SYMBOL].initialMargin).toBe(200_000);
    expect(accAfterOpen.positions[FUTURES_SYMBOL].maintenanceMargin).toBe(60_000);

    while (market.getGameClock().tradingDay < 10) {
      market.skipCurrentPhase();
    }
    expect(market.getGameClock().tradingDay).toBe(10);
    expect(market.getFuturesSettlementInfo().isSettlementDay).toBe(true);

    market.skipCurrentPhase();

    const pendingOrder = await market.placeOrder({
      accountId: playerId,
      symbol: FUTURES_SYMBOL,
      side: 'SELL',
      type: 'LIMIT',
      price: 20_500,
      quantity: 1,
    });
    expect(market.getOpenOrders(FUTURES_SYMBOL, playerId)).toHaveLength(1);

    const settleRes = market.skipCurrentPhase();
    expect(settleRes.event).toContain('指數期貨結算日');
    expect(settleRes.event).toContain('並自動撤銷 1 筆未成交期貨委託');
    expect(pendingOrder.status).toBe('CANCELED');
    expect(market.getOpenOrders(FUTURES_SYMBOL, playerId)).toHaveLength(0);
    expect(market.getAccountState(playerId).positions[FUTURES_SYMBOL]).toBeUndefined();
  });

  it('settleFuturesAtPrice 支援自訂目標帳戶 ID，不再寫死 player_1', () => {
    const am = new AccountManager();
    am.createAccount('custom_p2', 'RETAIL', 1_000_000, 10);
    am.createAccount('mm', 'MARKET_MAKER', 1_000_000_000, 10, 5_000_000_000);
    am.updateSymbolConfig(FUTURES_SYMBOL, {
      makerFeeRate: 0,
      takerFeeRate: 0,
      taxRate: 0,
      maxLeverage: 10,
      contractMultiplier: 100,
      fixedInitialMarginRate: 0.1,
      maintenanceMarginRate: 0.03,
      isFutures: true,
    });
    am.setMarketPrice(FUTURES_SYMBOL, 20_000, 22_000, 18_000);

    const b = makeOrder('p2_b1', 'custom_p2', FUTURES_SYMBOL, 'BUY', 20_000, 2);
    const s = makeOrder('mm_s1', 'mm', FUTURES_SYMBOL, 'SELL', 20_000, 2);
    am.onTrade(
      {
        id: 't_fut',
        symbol: FUTURES_SYMBOL,
        price: 20_000,
        quantity: 2,
        buyerOrderId: 'p2_b1',
        sellerOrderId: 'mm_s1',
        buyerAccountId: 'custom_p2',
        sellerAccountId: 'mm',
        makerOrderId: 'mm_s1',
        timestamp: Date.now(),
      },
      b,
      s
    );

    const settleRes = am.settleFuturesAtPrice(FUTURES_SYMBOL, 20_100, 'custom_p2');
    expect(settleRes.playerQty).toBe(2);
    expect(settleRes.playerPnl).toBe(20_000);
    expect(settleRes.settlementsByAccount['custom_p2']).toEqual({ quantity: 2, netPnl: 20_000 });
  });

  it('SaveManager.migrate 可平滑遷移舊版存檔並保留 OU 狀態與統計欄位', () => {
    const legacySave = {
      version: 6,
      snapshot: {
        totalRealSec: 120,
        marketRegime: 0.42,
        fearBaseline: 36.5,
        ambientFearOffset: -3.2,
        sentimentAcc: 0.5,
        playerRaw: {
          accountId: 'player_1',
          tier: 'RETAIL',
          cash: 1_500_000,
          realizedPnl: 500_000,
          leverage: 2,
          creditLimit: 0,
          positions: {},
        },
        symbols: {},
      },
    };

    const migrated = SaveManager.migrate(legacySave);
    expect(migrated).not.toBeNull();
    expect(migrated!.version).toBe(SaveManager.CURRENT_VERSION);
    expect(migrated!.snapshot.marketRegime).toBeCloseTo(0.42, 4);
    expect(migrated!.snapshot.fearBaseline).toBeCloseTo(36.5, 4);
    expect(migrated!.snapshot.ambientFearOffset).toBeCloseTo(-3.2, 4);
    expect(migrated!.snapshot.sentimentAcc).toBeCloseTo(0.5, 4);
    expect(migrated!.snapshot.playerRaw.cash).toBe(1_500_000);
    expect(migrated!.snapshot.playerRaw.initialCash).toBe(1_500_000);
    expect(migrated!.snapshot.playerRaw.closedTrades).toEqual([]);
    expect(migrated!.snapshot.playerRaw.equityHistory.length).toBeGreaterThan(0);
    expect(migrated!.snapshot.fearIndex).toBe(40);
  });

  it('一鍵反手、一鍵全平、個人戰績儀表板統計（含歷史淨值曲線）與動態註冊自訂 AI 基金', async () => {
    const market = new LocalMarketAdapter(5_000_000);
    const playerId = market.getDefaultPlayerId();
    const futMmId = market.getMarketMakerAccountId();

    market.registerBot({
      id: 'custom_etf_fund',
      name: '高股息ETF自營部',
      group: 'TRUST',
      traderTier: 'INSTITUTIONAL',
      strategy: 'VALUE_INSTITUTION',
      initialCash: 5_000_000_000,
      leverage: 1,
      creditLimit: 0,
      aggression: 0.8,
      sectorBias: { FINANCE: 1.8 },
      canLiquidate: false,
      topUpRatio: 0.5,
    });
    expect(market.getBotProfiles().some((b) => b.id === 'custom_etf_fund')).toBe(true);

    market.skipCurrentPhase();

    await market.placeOrder({
      accountId: futMmId,
      symbol: FUTURES_SYMBOL,
      side: 'SELL',
      type: 'LIMIT',
      price: 20_000,
      quantity: 2,
    });
    await market.placeOrder({
      accountId: playerId,
      symbol: FUTURES_SYMBOL,
      side: 'BUY',
      type: 'LIMIT',
      price: 20_000,
      quantity: 2,
    });

    await market.placeOrder({
      accountId: futMmId,
      symbol: FUTURES_SYMBOL,
      side: 'BUY',
      type: 'LIMIT',
      price: 20_100,
      quantity: 4,
    });

    const revRes = await market.reversePositionMarket(FUTURES_SYMBOL);
    expect(revRes.closedQty).toBe(2);
    expect(revRes.openedReverseQty).toBe(2);
    expect(market.getAccountState(playerId).positions[FUTURES_SYMBOL].quantity).toBe(-2);

    await market.placeOrder({
      accountId: futMmId,
      symbol: FUTURES_SYMBOL,
      side: 'SELL',
      type: 'LIMIT',
      price: 20_050,
      quantity: 2,
    });
    const closedAll = await market.closePositionMarket(FUTURES_SYMBOL);
    expect(closedAll).toBe(2);
    expect(market.getAccountState(playerId).positions[FUTURES_SYMBOL]).toBeUndefined();

    const perf = market.getPlayerPerformanceStats();
    expect(perf.totalClosedTrades).toBe(2);
    expect(perf.winTrades).toBe(2);
    expect(perf.winRatePct).toBe(100);
    expect(perf.grossProfit).toBe(29_719);
    expect(perf.totalFeesPaid).toBeGreaterThan(0);
    expect(perf.equityHistory.length).toBeGreaterThan(0);
  });

  it('每 15 天財報日與每 30 天央行利率決議自動觸發並寫入新聞紀錄流', () => {
    const market = new LocalMarketAdapter(1_000_000);

    while (market.getGameClock().tradingDay < 15) {
      market.skipCurrentPhase();
    }
    expect(market.getGameClock().tradingDay).toBe(15);
    const feedDay15 = market.getNewsFeed(20);
    expect(feedDay15.some((n) => n.category === 'EARNINGS')).toBe(true);

    while (market.getGameClock().tradingDay < 30) {
      market.skipCurrentPhase();
    }
    expect(market.getGameClock().tradingDay).toBe(30);
    const feedDay30 = market.getNewsFeed(30);
    expect(feedDay30.some((n) => n.category === 'MACRO')).toBe(true);
  });

  it('stepSimulation(0.5) 連續步進至 Day 31：階段依序推進、期貨結算、財報與央行事件完整觸發', () => {
    const market = new LocalMarketAdapter(1_000_000);
    const validTransitions: Record<string, string> = {
      PRE_OPEN: 'TRADING',
      TRADING: 'PRE_CLOSE',
      PRE_CLOSE: 'CLOSED',
      CLOSED: 'PRE_OPEN',
    };

    let prevSession = market.getGameClock().session;
    expect(prevSession).toBe('PRE_OPEN');

    let guard = 0;
    const transitionTexts: string[] = [];
    while (market.getGameClock().tradingDay < 31 && guard++ < 60_000) {
      const step = market.stepSimulation(0.5);
      for (const ev of step.events) transitionTexts.push(ev.text);
      const currSession = market.getGameClock().session;
      if (currSession !== prevSession) {
        expect(currSession).toBe(validTransitions[prevSession]);
        prevSession = currSession;
      }
    }

    expect(market.getGameClock().tradingDay).toBe(31);

    const feed = market.getNewsFeed(40);
    // 新聞流只留最近 40 筆，Day 10 可能已被洗掉；改用階段轉換事件驗證結算有發生。
    expect(transitionTexts.some((t) => t.includes('Day 10 指數期貨結算日'))).toBe(true);
    expect(feed.some((n) => n.headline.includes('Day 20 指數期貨結算日'))).toBe(true);
    expect(feed.some((n) => n.headline.includes('Day 30 指數期貨結算日'))).toBe(true);
    expect(feed.some((n) => n.category === 'EARNINGS' && n.day === 15)).toBe(true);
    expect(feed.some((n) => n.category === 'MACRO' && n.day === 30)).toBe(true);

    const perf = market.getPlayerPerformanceStats();
    const recordedDays = new Set(perf.equityHistory.map((p) => p.day));
    for (let d = 1; d <= 30; d++) {
      expect(recordedDays.has(d)).toBe(true);
    }
  });

  it('Rng 可注入種子重現性、差異性與快照讀檔還原一致', async () => {
    const runSteps = async (seed: number, steps: number) => {
      const m = new LocalMarketAdapter(1_000_000, undefined, undefined, seed);
      const b = new MarketMakerBot(m);
      m.skipCurrentPhase(); // 直接進 TRADING 開始真實 AI 撮合
      await b.tick();
      for (let i = 0; i < steps; i++) {
        m.stepSimulation(0.5);
        await b.tick();
        await m.triggerLiquidationCheck();
      }
      return { market: m, bot: b };
    };

    const r1 = await runSteps(42, 120);
    const r2 = await runSteps(42, 120);
    for (const s of r1.market.getRegisteredSymbols()) {
      expect(r1.market.getOrderBook(s.symbol).lastPrice).toBe(
        r2.market.getOrderBook(s.symbol).lastPrice
      );
    }
    expect(r1.market.getAccountState().equity).toBe(r2.market.getAccountState().equity);
    for (const bp of r1.market.getBotProfiles()) {
      expect(r1.market.getAccountState(bp.id).equity).toBe(
        r2.market.getAccountState(bp.id).equity
      );
    }

    const rDiff = await runSteps(999, 120);
    const anyDiff = r1.market
      .getRegisteredSymbols()
      .some(
        (s) =>
          r1.market.getOrderBook(s.symbol).lastPrice !==
          rDiff.market.getOrderBook(s.symbol).lastPrice
      );
    expect(anyDiff).toBe(true);

    const baseRun = await runSteps(77, 60);
    baseRun.market.skipCurrentPhase(); // 推進至 CLOSED 盤後清盤狀態
    const snap = baseRun.market.exportSnapshotData(baseRun.bot.exportPhases());

    const restoredMarket = new LocalMarketAdapter(1_000_000);
    const restoredBot = new MarketMakerBot(restoredMarket);
    restoredMarket.importSnapshotData(snap);
    restoredBot.importPhases(snap.ecoState);

    baseRun.market.skipCurrentPhase(); // 進入 Day 2 PRE_OPEN
    baseRun.market.skipCurrentPhase(); // 進入 Day 2 TRADING
    restoredMarket.skipCurrentPhase();
    restoredMarket.skipCurrentPhase();

    for (let i = 0; i < 60; i++) {
      baseRun.market.stepSimulation(0.5);
      await baseRun.bot.tick();
      await baseRun.market.triggerLiquidationCheck();

      restoredMarket.stepSimulation(0.5);
      await restoredBot.tick();
      await restoredMarket.triggerLiquidationCheck();
    }

    for (const s of baseRun.market.getRegisteredSymbols()) {
      expect(restoredMarket.getOrderBook(s.symbol).lastPrice).toBe(
        baseRun.market.getOrderBook(s.symbol).lastPrice
      );
    }
  });

  it('舊存檔（無 marketRegime、fearBaseline、idioRegime 欄位）可正常讀取並跨日運行', () => {
    const baseMarket = new LocalMarketAdapter(1_000_000, undefined, undefined, 123);
    baseMarket.skipCurrentPhase();
    baseMarket.skipCurrentPhase();
    baseMarket.skipCurrentPhase();

    const snap = baseMarket.exportSnapshotData();
    delete snap.marketRegime;
    delete snap.fearBaseline;
    delete snap.ambientFearOffset;
    for (const sym of Object.keys(snap.symbols)) {
      delete snap.symbols[sym].idioRegime;
    }

    const restored = new LocalMarketAdapter(1_000_000);
    restored.importSnapshotData(snap);

    expect(restored.getGameClock().tradingDay).toBe(2);
    const nextRes = restored.skipCurrentPhase();
    expect(nextRes.session).toBe('TRADING');
    expect(restored.getStockValuation('1001')?.effectiveFairValue).toBeGreaterThan(0);
    expect(restored.getMarketSentiment().fearIndex).toBeGreaterThanOrEqual(12);
    expect(restored.getMarketSentiment().fearIndex).toBeLessThanOrEqual(92);
  });

  it('資料驅動 holdingWeight 無償派發底倉、動態註冊新股後指數基準點數維持穩定，且自營商券源借券池與換日借券息正常運作', async () => {
    const m = new LocalMarketAdapter(100_000_000, undefined, undefined, 123);
    const foreignProfile = DEFAULT_BOT_PROFILES.find((b) => b.id === 'foreign_value_1')!;
    const expectedScale = Math.max(1, DEFAULT_STOCKS.length / 2);

    const foreignA = m.getAccountState('foreign_value_1');
    expect(foreignA.cash).toBe(Math.round(foreignProfile.initialCash * expectedScale));
    expect(foreignA.positions['1001'].quantity).toBeGreaterThan(300_000);
    expect(foreignA.equity).toBeGreaterThan(foreignA.cash);

    m.registerSymbol('1007', '測試新科技', 200, undefined, 300_000);
    expect(m.getIndexQuote(INDEX_SYMBOL).lastPoints).toBe(INDEX_BASE_POINTS);

    // 驗證自營商券源借券限制與換日借券息抽成
    m.skipCurrentPhase(); // 進入 TRADING
    const borrow1005 = m.getStockBorrowStatus('1005');
    expect(borrow1005.availableBorrowLots).toBeGreaterThan(0);

    // 嘗試放空超過自營商券源池張數應被擋單
    await expect(
      m.placeOrder({
        accountId: m.getDefaultPlayerId(),
        symbol: '1005',
        side: 'SELL',
        type: 'LIMIT',
        price: 435,
        quantity: 499,
      })
    ).rejects.toThrow(/自營商券源不足/);

    // 合法範圍內放空 10 張並與買盤成交
    await m.placeOrder({
      accountId: 'foreign_value_1',
      symbol: '1005',
      side: 'BUY',
      type: 'LIMIT',
      price: 435,
      quantity: 10,
    });
    await m.placeOrder({
      accountId: m.getDefaultPlayerId(),
      symbol: '1005',
      side: 'SELL',
      type: 'LIMIT',
      price: 435,
      quantity: 10,
    });

    const dealerCashBefore = m.getAccountState('prop_dealer_1').cash;
    m.skipCurrentPhase(); // 進入 CLOSED
    m.skipCurrentPhase(); // 換日進入 Day 2，結算借券息

    const dealerCashAfter = m.getAccountState('prop_dealer_1').cash;
    expect(dealerCashAfter).toBeGreaterThan(dealerCashBefore);
  });
});
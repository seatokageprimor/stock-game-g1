import { describe, expect, it } from 'vitest';
import { LocalMarketAdapter, OrderRejectError } from './LocalMarketAdapter';
import { MarketMakerBot } from '../ai/MarketMakerBot';
import { DEFAULT_STOCKS, INDEX_BASE_POINTS, INDEX_SYMBOL } from '../config/stocks';
import { TickSystem } from './TickSystem';
import { SaveManager } from '../storage/SaveManager';

const stocksOnly = DEFAULT_STOCKS.filter((s) => !s.isEtf);

describe('大盤 ETF 與開局價隨機化', () => {
  it('新局開盤 MKTIDX 仍為 20,000 點，個股開局價落在 PE/PB 區間 25~75% 分位', () => {
    const market = new LocalMarketAdapter(1_000_000, undefined, undefined, 20261209);

    expect(market.getIndexQuote(INDEX_SYMBOL).lastPoints).toBe(INDEX_BASE_POINTS);
    expect(market.getSimulatedIndexPoints()).toBe(INDEX_BASE_POINTS);
    expect(market.getIndexQuote('IDX_SHIP').lastPoints).toBe(10_000);

    for (const cfg of stocksOnly) {
      const val = market.getStockValuation(cfg.symbol)!;
      const base = val.fundamental.model === 'PB' ? val.fundamental.bvps : val.fundamental.eps;
      const mult = market.getRefPrice(cfg.symbol) / base;
      const lo = cfg.minMultiple + (cfg.maxMultiple - cfg.minMultiple) * 0.25;
      const hi = cfg.minMultiple + (cfg.maxMultiple - cfg.minMultiple) * 0.75;
      expect(mult).toBeGreaterThanOrEqual(lo - 0.001);
      expect(mult).toBeLessThanOrEqual(hi + 0.001);
      // 開局價同時是初始公平價值基準
      expect(val.effectiveFairValue).toBe(market.getRefPrice(cfg.symbol));
    }

    // 兩檔 ETF 不抽開局價，固定從 100／50 上市
    expect(market.getRefPrice('MK01')).toBe(100);
    expect(market.getRefPrice('MK03')).toBe(50);
    expect(market.getEtfInfo('MK01')).toMatchObject({ leverage: 1, benchmarkSymbol: INDEX_SYMBOL });
    expect(market.getEtfInfo('MK03')?.leverage).toBe(3);
  });

  it('正三倍 ETF 漲跌停是 ±30%，原型 ETF 維持 ±10%', () => {
    const market = new LocalMarketAdapter(1_000_000, undefined, undefined, 20261209);
    const lev3 = market.getOrderBook('MK03');
    expect(lev3.limitUp).toBe(65);
    expect(lev3.limitDown).toBe(35);
    const lev1 = market.getOrderBook('MK01');
    expect(lev1.limitUp).toBe(110);
    expect(lev1.limitDown).toBe(90);
    expect(TickSystem.calcLimitUp(50, false, 0.3)).toBe(65);
    expect(TickSystem.calcLimitDown(50, false, 0.3)).toBe(35);
    // 期貨固定 10%，不吃槓桿
    expect(TickSystem.calcLimitUp(20_000, true, 0.3)).toBe(22_000);
  });

  it('ETF 跳動固定 0.1，不跟台股市價級距跑', async () => {
    const market = new LocalMarketAdapter(1_000_000, undefined, undefined, 20261209);
    // MK01 開盤 100 元：台股級距在 100~500 是 0.5，ETF 要強制 0.1
    expect(TickSystem.getTickSize(100)).toBe(0.5);
    expect(market.getPriceTickSize('MK01')).toBe(0.1);
    expect(market.getOrderBook('MK01').tickSize).toBe(0.1);
    expect(market.getPriceTickSize('MK03')).toBe(0.1);

    market.skipCurrentPhase();
    const player = market.getDefaultPlayerId();
    const placed = await market.placeOrder({
      accountId: player,
      symbol: 'MK01',
      side: 'BUY',
      type: 'LIMIT',
      price: 100.1,
      quantity: 1,
    });
    expect(placed.status).not.toBe('REJECTED');

    let error: unknown = null;
    try {
      await market.placeOrder({
        accountId: player,
        symbol: 'MK01',
        side: 'BUY',
        type: 'LIMIT',
        price: 100.05,
        quantity: 1,
      });
    } catch (err) {
      error = err;
    }
    expect((error as { code?: string })?.code).toBe('PRICE');
  });

  it('試撮時 ETF 以模擬指數定價：集合競價有模擬價、指數期貨也有', async () => {
    const market = new LocalMarketAdapter(5_000_000, undefined, undefined, 11);
    const bot = new MarketMakerBot(market);
    for (let i = 0; i < 6; i++) {
      market.stepSimulation(4);
      await bot.tick();
    }
    expect(market.getGameClock().session).toBe('PRE_OPEN');

    const simIdx = market.getSimulatedIndexPoints();
    expect(market.getOrderBook(INDEX_SYMBOL).simulatedPrice).toBe(simIdx);
    expect(market.getIndexQuote(INDEX_SYMBOL, true).lastPoints).toBe(simIdx);

    for (const symbol of ['MK01', 'MK03']) {
      const ob = market.getOrderBook(symbol);
      // 有交叉定價單，模擬價就是模擬指數算出的錨點
      expect(ob.simulatedPrice).toBe(market.getEtfAnchorPrice(symbol));
      expect(ob.isSimulated).toBe(true);
    }
    const futuresBook = market.getOrderBook('IDXF');
    expect(futuresBook.isSimulated).toBe(true);
    expect(futuresBook.simulatedPrice).toBeGreaterThan(0);
  });

  it('ETF 錨點＝昨收×(1＋指數漲跌幅×槓桿)，且 ETF 成交不影響指數', async () => {
    const market = new LocalMarketAdapter(5_000_000, undefined, undefined, 77);
    const bot = new MarketMakerBot(market);
    market.skipCurrentPhase();
    for (let i = 0; i < 20; i++) {
      market.stepSimulation(0.5);
      await bot.tick();
    }

    const idx = market.getIndexQuote(INDEX_SYMBOL);
    const indexChangePct = (idx.lastPoints - idx.refPoints) / idx.refPoints;
    for (const symbol of ['MK01', 'MK03']) {
      const info = market.getEtfInfo(symbol)!;
      const ob = market.getOrderBook(symbol);
      const raw = market.getRefPrice(symbol) * (1 + indexChangePct * info.leverage);
      const expected = TickSystem.snapPrice(
        Math.max(ob.limitDown, Math.min(ob.limitUp, raw)),
        false,
        market.getPriceTickSize(symbol)
      );
      expect(info.anchor).toBe(expected);

      // ETF 成交只算自己的籌碼，不能再回饋到大盤指數
      const before = market.getIndexQuote(INDEX_SYMBOL).lastPoints;
      const ask = ob.asks[0];
      if (ask) {
        await market.placeOrder({
          accountId: market.getDefaultPlayerId(),
          symbol,
          side: 'BUY',
          type: 'LIMIT',
          price: ask.price,
          quantity: 1,
        });
      }
      expect(market.getIndexQuote(INDEX_SYMBOL).lastPoints).toBe(before);
    }
  });

  it('ETF 交易白名單：外資、投信、主力、CTA 買賣都被擋，玩家、散戶、自營商可買', async () => {
    const market = new LocalMarketAdapter(5_000_000, undefined, undefined, 123);
    const price = market.getRefPrice('MK01');

    for (const accountId of [
      'foreign_value_1',
      'trust_growth_1',
      'whale_1',
      'cta_trend_macro',
    ]) {
      for (const side of ['BUY', 'SELL'] as const) {
        let error: unknown = null;
        try {
          await market.placeOrder({
            accountId,
            symbol: 'MK01',
            side,
            type: 'LIMIT',
            price,
            quantity: 1,
          });
        } catch (err) {
          error = err;
        }
        expect(error).toBeInstanceOf(OrderRejectError);
        expect((error as OrderRejectError).code).toBe('OTHER');
        expect((error as OrderRejectError).message).toContain('ETF 僅限散戶與自營商交易');
      }
    }

    for (const accountId of [market.getDefaultPlayerId(), 'retail_dip_1', 'prop_dealer_1']) {
      await expect(
        market.placeOrder({
          accountId,
          symbol: 'MK01',
          side: 'BUY',
          type: 'LIMIT',
          price,
          quantity: 1,
        })
      ).resolves.toBeTruthy();
    }
  });

  it('存檔保留每檔 refPrice 與大盤基期除數，讀檔不重抽開局價', () => {
    const market = new LocalMarketAdapter(1_000_000, undefined, undefined, 555);
    const snap = market.exportSnapshotData();
    const refPrices = new Map(
      market.getRegisteredSymbols().map((s) => [s.symbol, market.getRefPrice(s.symbol)])
    );

    expect(snap.indexData.baseCap).toBeGreaterThan(0);

    const restored = new LocalMarketAdapter(1_000_000, undefined, undefined, 999);
    restored.importSnapshotData(snap);
    for (const [symbol, refPrice] of refPrices) {
      expect(restored.getRefPrice(symbol)).toBe(refPrice);
    }
    expect(restored.getIndexQuote(INDEX_SYMBOL).lastPoints).toBe(INDEX_BASE_POINTS);

    // 舊存檔（v8 以前沒有 baseCap）用讀檔總市值反推基期，指數點位不能跳掉
    const legacySnap = JSON.parse(JSON.stringify(snap)) as typeof snap;
    delete legacySnap.indexData.baseCap;
    for (const key of Object.keys(legacySnap.sectorIndexData)) {
      delete legacySnap.sectorIndexData[key].baseCap;
    }
    const restoredLegacy = new LocalMarketAdapter(1_000_000, undefined, undefined, 999);
    restoredLegacy.importSnapshotData(legacySnap);
    expect(restoredLegacy.getSimulatedIndexPoints()).toBe(INDEX_BASE_POINTS);
  });

  it('舊存檔的 ETF 舊代號 0050／00631L／TW50／TW3L 讀檔會換成 MK01／MK03', () => {
    const market = new LocalMarketAdapter(1_000_000, undefined, undefined, 321);
    const snap = market.exportSnapshotData();
    const legacy = JSON.parse(
      JSON.stringify(snap).split('"MK01"').join('"0050"').split('"MK03"').join('"TW3L"')
    ) as typeof snap;
    const migrated = SaveManager.migrate({ version: 8, snapshot: legacy });
    expect(migrated).not.toBeNull();
    expect(migrated!.snapshot.symbols['MK01']).toBeTruthy();
    expect(migrated!.snapshot.symbols['MK03']).toBeTruthy();
    expect(migrated!.snapshot.symbols['0050']).toBeUndefined();
    expect(migrated!.snapshot.symbols['TW3L']).toBeUndefined();
  });
});

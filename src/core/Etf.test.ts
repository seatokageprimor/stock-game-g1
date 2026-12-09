import { describe, expect, it } from 'vitest';
import { LocalMarketAdapter, OrderRejectError } from './LocalMarketAdapter';
import { MarketMakerBot } from '../ai/MarketMakerBot';
import { DEFAULT_STOCKS, INDEX_BASE_POINTS, INDEX_SYMBOL } from '../config/stocks';
import { TickSystem } from './TickSystem';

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
    expect(market.getRefPrice('0050')).toBe(100);
    expect(market.getRefPrice('00631L')).toBe(50);
    expect(market.getEtfInfo('0050')).toMatchObject({ leverage: 1, benchmarkSymbol: INDEX_SYMBOL });
    expect(market.getEtfInfo('00631L')?.leverage).toBe(3);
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
    for (const symbol of ['0050', '00631L']) {
      const info = market.getEtfInfo(symbol)!;
      const ob = market.getOrderBook(symbol);
      const raw = market.getRefPrice(symbol) * (1 + indexChangePct * info.leverage);
      const expected = TickSystem.snapPrice(
        Math.max(ob.limitDown, Math.min(ob.limitUp, raw)),
        false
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
    const price = market.getRefPrice('0050');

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
            symbol: '0050',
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
          symbol: '0050',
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
});

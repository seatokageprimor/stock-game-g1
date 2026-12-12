import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { LocalMarketAdapter } from '../src/core/LocalMarketAdapter';
import { MarketMakerBot } from '../src/ai/MarketMakerBot';
import type { Trade } from '../src/types/market';

interface CliArgs {
  seeds: number[];
  days: number;
  diag: boolean;
  worker: boolean;
}

interface DailySymbolStat {
  day: number;
  open: number;
  high: number;
  low: number;
  close: number;
  amplitudePct: number;
  volumeLots: number;
  turnoverPct: number;
  hitLimitUp: boolean;
  hitLimitDown: boolean;
  avgSpread: number;
  emptyBidRatio: number;
  emptyAskRatio: number;
  tradedStepRatio: number;
  tradeCount: number;
  aboveBand10Pct: boolean;
}

interface SeedCalibrationResult {
  seed: number;
  days: number;
  elapsedMs: number;
  indexReturnPct: number;
  indexMaxDrawdownPct: number;
  dailyReturnMeanPct: number;
  dailyReturnStdPct: number;
  rolling20dReturnStdPct: number;
  maxAutocorrLag5To60: number;
  maxAutocorrLag: number;
  pairwiseCorrAvg: number;
  pairwiseCorrMin: number;
  pairwiseCorrMax: number;
  aboveBand10PctDaysRatio: number;
  fearIndexAvg: number;
  fearIndexMin: number;
  fearIndexMax: number;
}

function parseArgs(argv: string[]): CliArgs {
  let seeds: number[] = [1];
  let days = 200;
  let diag = false;
  let worker = false;
  for (const arg of argv) {
    if (arg.startsWith('--seeds=')) {
      const parsed = arg
        .slice('--seeds='.length)
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n))
        .map((n) => Math.floor(n));
      if (parsed.length > 0) seeds = parsed;
    } else if (arg.startsWith('--seed=')) {
      const v = Number(arg.slice('--seed='.length));
      if (Number.isFinite(v)) seeds = [Math.floor(v)];
    } else if (arg.startsWith('--days=')) {
      const v = Number(arg.slice('--days='.length));
      if (Number.isFinite(v) && v > 0) days = Math.floor(v);
    } else if (arg === '--diag') {
      diag = true;
    } else if (arg === '--worker') {
      worker = true;
    }
  }
  return { seeds, days, diag, worker };
}

function calcMean(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function calcStd(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = calcMean(arr);
  const variance = arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

function calcPearsonCorr(x: number[], y: number[]): number {
  const n = Math.min(x.length, y.length);
  if (n < 2) return 0;
  const mx = calcMean(x.slice(0, n));
  const my = calcMean(y.slice(0, n));
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 0 ? num / denom : 0;
}

function calcAutocorrelation(series: number[], lag: number): number {
  if (series.length <= lag + 2) return 0;
  const m = calcMean(series);
  let denom = 0;
  for (let i = 0; i < series.length; i++) {
    denom += (series[i] - m) ** 2;
  }
  if (denom === 0) return 0;
  let num = 0;
  for (let i = lag; i < series.length; i++) {
    num += (series[i] - m) * (series[i - lag] - m);
  }
  return num / denom;
}

function parseTradeSeq(id: string): number {
  const first = id.indexOf('_');
  if (first === -1) return 0;
  const second = id.indexOf('_', first + 1);
  if (second === -1) return 0;
  const third = id.indexOf('_', second + 1);
  if (third === -1) return 0;
  return Number(id.slice(second + 1, third)) || 0;
}

async function runSingleSeed(seed: number, days: number, diag: boolean): Promise<SeedCalibrationResult> {
  const tStart = performance.now();

  const market = new LocalMarketAdapter(1_000_000, undefined, undefined, seed);
  const bot = new MarketMakerBot(market);
  bot.diagnosticsEnabled = diag;
  await bot.tick();

  const instruments = market
    .getRegisteredSymbols()
    .map((s) => ({
      symbol: s.symbol,
      name: s.name,
      isFutures: Boolean(s.isFutures),
      floatLots: market.getStockValuation(s.symbol)?.fundamental.floatLots ?? 500_000,
    }));

  const startIndexPoints = market.getIndexQuote().refPoints;
  const dailyIndexCloses: number[] = [];
  const majorEvents: Array<{ day: number; label: string; headline: string; color: string }> = [];
  const recordedEventKeys = new Set<string>();
  const dailyRecords = new Map<string, DailySymbolStat[]>();
  for (const inst of instruments) {
    dailyRecords.set(inst.symbol, []);
  }

  let fearSum = 0;
  let fearSamples = 0;
  let fearMin = Infinity;
  let fearMax = -Infinity;

  let currentDay = market.getGameClock().tradingDay;

  const dayState = new Map<
    string,
    {
      open: number;
      high: number;
      low: number;
      close: number;
      hasOpen: boolean;
      hitLimitUp: boolean;
      hitLimitDown: boolean;
      spreadSum: number;
      spreadCount: number;
      tradingSteps: number;
      emptyBidSteps: number;
      emptyAskSteps: number;
      tradedSteps: number;
      prevLastTrade: Trade | undefined;
      prevTradeSeq: number;
      tradeCount: number;
    }
  >();

  const resetDayState = () => {
    for (const inst of instruments) {
      const ob = market.getOrderBook(inst.symbol);
      const lastTr = market.getRecentTrades(inst.symbol, 1)[0];
      dayState.set(inst.symbol, {
        open: ob.lastPrice,
        high: ob.lastPrice,
        low: ob.lastPrice,
        close: ob.lastPrice,
        hasOpen: false,
        hitLimitUp: false,
        hitLimitDown: false,
        spreadSum: 0,
        spreadCount: 0,
        tradingSteps: 0,
        emptyBidSteps: 0,
        emptyAskSteps: 0,
        tradedSteps: 0,
        prevLastTrade: lastTr,
        prevTradeSeq: lastTr ? parseTradeSeq(lastTr.id) : 0,
        tradeCount: 0,
      });
    }
  };
  resetDayState();

  const STEP_SEC = 0.5;
  let completedDays = 0;
  let guard = 0;
  const maxSteps = days * 2000;

  while (completedDays < days && guard++ < maxSteps) {
    const prevSession = market.getGameClock().session;
    market.stepSimulation(STEP_SEC);
    const clock = market.getGameClock();

    if (clock.tradingDay !== currentDay) {
      currentDay = clock.tradingDay;
      resetDayState();
    }

    await bot.tick();
    await market.triggerLiquidationCheck();
    market.recordPlayerDrawdownSnapshot();

    if (clock.session === 'TRADING') {
      const fear = market.getMarketSentiment().fearIndex;
      fearSum += fear;
      fearSamples += 1;
      if (fear < fearMin) fearMin = fear;
      if (fear > fearMax) fearMax = fear;

      for (const inst of instruments) {
        const ob = market.getOrderBook(inst.symbol);
        const st = dayState.get(inst.symbol)!;
        st.tradingSteps += 1;
        if (ob.bids.length === 0) st.emptyBidSteps += 1;
        if (ob.asks.length === 0) st.emptyAskSteps += 1;

        const lastTr = market.getRecentTrades(inst.symbol, 1)[0];
        if (lastTr && lastTr !== st.prevLastTrade) {
          const latestSeq = parseTradeSeq(lastTr.id);
          if (latestSeq > st.prevTradeSeq) {
            st.tradedSteps += 1;
            st.tradeCount += latestSeq - st.prevTradeSeq;
            st.prevTradeSeq = latestSeq;
          }
          st.prevLastTrade = lastTr;
        }

        if (!st.hasOpen) {
          st.open = ob.lastPrice;
          st.high = ob.lastPrice;
          st.low = ob.lastPrice;
          st.hasOpen = true;
        }
        if (ob.lastPrice > st.high) st.high = ob.lastPrice;
        if (ob.lastPrice < st.low) st.low = ob.lastPrice;
        st.close = ob.lastPrice;
        if (ob.lastPrice >= ob.limitUp) st.hitLimitUp = true;
        if (ob.lastPrice <= ob.limitDown) st.hitLimitDown = true;

        if (ob.bids.length > 0 && ob.asks.length > 0) {
          st.spreadSum += ob.spread;
          st.spreadCount += 1;
        }
      }
    }

    if (prevSession !== 'CLOSED' && clock.session === 'CLOSED') {
      dailyIndexCloses.push(market.getIndexQuote().lastPoints);

      for (const inst of instruments) {
        const st = dayState.get(inst.symbol)!;
        const refPrice = market.getRefPrice(inst.symbol);
        const intraday = market.getIntradayPoints(inst.symbol);
        let volumeLots = 0;
        for (let i = 0; i < intraday.length; i++) {
          volumeLots += intraday[i].volume;
        }
        const amplitudePct = refPrice > 0 ? ((st.high - st.low) / refPrice) * 100 : 0;
        const turnoverPct = inst.floatLots > 0 ? (volumeLots / inst.floatLots) * 100 : 0;
        const avgSpread = st.spreadCount > 0 ? st.spreadSum / st.spreadCount : 0;
        const steps = Math.max(1, st.tradingSteps);

        const val = !inst.isFutures ? market.getStockValuation(inst.symbol) : null;
        const aboveBand10Pct = val ? st.close > val.fairValueHigh * 1.1 : false;

        dailyRecords.get(inst.symbol)!.push({
          day: clock.tradingDay,
          open: st.open,
          high: st.high,
          low: st.low,
          close: st.close,
          amplitudePct: Math.round(amplitudePct * 100) / 100,
          volumeLots: Math.round(volumeLots),
          turnoverPct: Math.round(turnoverPct * 1000) / 1000,
          hitLimitUp: st.hitLimitUp,
          hitLimitDown: st.hitLimitDown,
          avgSpread: Math.round(avgSpread * 1000) / 1000,
          emptyBidRatio: Math.round((st.emptyBidSteps / steps) * 1000) / 1000,
          emptyAskRatio: Math.round((st.emptyAskSteps / steps) * 1000) / 1000,
          tradedStepRatio: Math.round((st.tradedSteps / steps) * 1000) / 1000,
          tradeCount: st.tradeCount,
          aboveBand10Pct,
        });
      }

      const feed = market.getNewsFeed(40);
      for (let i = feed.length - 1; i >= 0; i--) {
        const item = feed[i];
        if (item.day !== clock.tradingDay) continue;
        const h = item.headline;
        let label = '';
        let color = '#a855f7';
        if (h.includes('金融海嘯')) {
          label = '⚡海嘯';
          color = '#ef4444';
        } else if (h.includes('中東戰事')) {
          label = '⚔戰事';
          color = '#f97316';
        } else if (h.includes('中東停火')) {
          label = '🕊停火';
          color = '#22c55e';
        } else if (h.includes('升息循環')) {
          label = '📈升循環';
          color = '#f59e0b';
        } else if (h.includes('降息循環')) {
          label = '📉降循環';
          color = '#38bdf8';
        } else if (h.includes('超級循環')) {
          label = '🚀超循環';
          color = '#fb7185';
        } else if (h.includes('循環反轉')) {
          label = '💥反轉';
          color = '#94a3b8';
        } else if (h.includes('國安基金')) {
          label = '🛡國安';
          color = '#eab308';
        } else if (h.includes('升息')) {
          const m = h.match(/升息\s*(\d+)\s*碼/);
          label = m ? `🏦升${m[1]}碼` : '🏦升息';
          color = '#f43f5e';
        } else if (h.includes('降息')) {
          const m = h.match(/降息\s*(\d+)\s*碼/);
          label = m ? `🏦降${m[1]}碼` : '🏦降息';
          color = '#2dd4bf';
        } else if (h.includes('按兵不動')) {
          label = '🏦不變';
          color = '#94a3b8';
        }
        if (!label) continue;
        const key = `${item.day}|${label}`;
        if (recordedEventKeys.has(key)) continue;
        recordedEventKeys.add(key);
        majorEvents.push({ day: item.day, label, headline: h, color });
      }

      completedDays += 1;
    }
  }

  const totalElapsedMs = performance.now() - tStart;
  const endIndexPoints = market.getIndexQuote().lastPoints;
  const indexReturnPct = ((endIndexPoints - startIndexPoints) / startIndexPoints) * 100;

  // 計算指數日報酬、最大回撤、20日滾動報酬標準差、自相關
  const indexDailyReturns: number[] = [];
  let peakIdx = startIndexPoints;
  let maxDdPct = 0;
  for (let i = 0; i < dailyIndexCloses.length; i++) {
    const prev = i === 0 ? startIndexPoints : dailyIndexCloses[i - 1];
    const curr = dailyIndexCloses[i];
    if (prev > 0) {
      indexDailyReturns.push(((curr - prev) / prev) * 100);
    }
    if (curr > peakIdx) peakIdx = curr;
    const dd = peakIdx > 0 ? ((peakIdx - curr) / peakIdx) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
  }

  const rolling20dReturns: number[] = [];
  for (let i = 19; i < dailyIndexCloses.length; i++) {
    const base = i === 19 ? startIndexPoints : dailyIndexCloses[i - 20];
    if (base > 0) {
      rolling20dReturns.push(((dailyIndexCloses[i] - base) / base) * 100);
    }
  }

  let maxAc = -Infinity;
  let maxAcLag = 5;
  const maxLag = Math.min(60, Math.floor(indexDailyReturns.length / 2));
  for (let lag = 5; lag <= maxLag; lag++) {
    const ac = calcAutocorrelation(indexDailyReturns, lag);
    if (ac > maxAc) {
      maxAc = ac;
      maxAcLag = lag;
    }
  }
  if (!Number.isFinite(maxAc)) maxAc = 0;

  // 六檔現貨日報酬兩兩相關係數
  const spotInstruments = instruments.filter((i) => !i.isFutures);
  const spotDailyReturns = new Map<string, number[]>();
  for (const inst of spotInstruments) {
    const rows = dailyRecords.get(inst.symbol) ?? [];
    const rets: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1].close;
      rets.push(prev > 0 ? ((rows[i].close - prev) / prev) * 100 : 0);
    }
    spotDailyReturns.set(inst.symbol, rets);
  }

  const pairCorrs: number[] = [];
  for (let i = 0; i < spotInstruments.length; i++) {
    for (let j = i + 1; j < spotInstruments.length; j++) {
      const rA = spotDailyReturns.get(spotInstruments[i].symbol) ?? [];
      const rB = spotDailyReturns.get(spotInstruments[j].symbol) ?? [];
      pairCorrs.push(calcPearsonCorr(rA, rB));
    }
  }

  // 個股高於估值上緣 10% 天數占比
  let totalSpotDays = 0;
  let totalAbove10Days = 0;
  for (const inst of spotInstruments) {
    const rows = dailyRecords.get(inst.symbol) ?? [];
    totalSpotDays += rows.length;
    totalAbove10Days += rows.filter((r) => r.aboveBand10Pct).length;
  }
  const aboveBand10PctDaysRatio =
    totalSpotDays > 0 ? Math.round((totalAbove10Days / totalSpotDays) * 10000) / 100 : 0;

  const symbolSummaries = instruments.map((inst) => {
    const rows = dailyRecords.get(inst.symbol) ?? [];
    const n = Math.max(1, rows.length);
    const avgAmp = rows.reduce((s, r) => s + r.amplitudePct, 0) / n;
    const limitUpDays = rows.filter((r) => r.hitLimitUp).length;
    const limitDownDays = rows.filter((r) => r.hitLimitDown).length;
    const avgTurnover = rows.reduce((s, r) => s + r.turnoverPct, 0) / n;
    const avgSpread = rows.reduce((s, r) => s + r.avgSpread, 0) / n;

    let maxUpPct = 0;
    let maxDownPct = 0;
    for (const r of rows) {
      const chg = r.open > 0 ? ((r.close - r.open) / r.open) * 100 : 0;
      if (chg > maxUpPct) maxUpPct = chg;
      if (chg < maxDownPct) maxDownPct = chg;
    }

    return {
      symbol: inst.symbol,
      name: inst.name,
      avgAmplitudePct: Math.round(avgAmp * 100) / 100,
      limitUpDays,
      limitDownDays,
      avgTurnoverPct: Math.round(avgTurnover * 1000) / 1000,
      avgSpread: Math.round(avgSpread * 1000) / 1000,
      maxSingleDayUpPct: Math.round(maxUpPct * 100) / 100,
      maxSingleDayDownPct: Math.round(maxDownPct * 100) / 100,
      finalPrice: rows[rows.length - 1]?.close ?? 0,
    };
  });

  const botSummaries = market.getBotProfiles().map((b) => {
    const acc = market.getAccountState(b.id);
    const unrealizedPnl = Object.values(acc.positions).reduce((s, p) => s + p.unrealizedPnl, 0);
    const totalPnl = acc.realizedPnl + unrealizedPnl;
    const baseEquity = acc.initialEquity > 0 ? acc.initialEquity : b.initialCash;
    const realReturnPct = baseEquity > 0 ? (totalPnl / baseEquity) * 100 : 0;
    const equityReturnPct = baseEquity > 0 ? ((acc.equity - baseEquity) / baseEquity) * 100 : 0;
    return {
      id: b.id,
      name: b.name,
      initialEquity: baseEquity,
      finalEquity: acc.equity,
      realizedPnl: Math.round(acc.realizedPnl),
      unrealizedPnl: Math.round(unrealizedPnl),
      totalPnl: Math.round(totalPnl),
      returnPct: Math.round(realReturnPct * 100) / 100,
      equityReturnPct: Math.round(equityReturnPct * 100) / 100,
    };
  });

  const calibResult: SeedCalibrationResult = {
    seed,
    days: completedDays,
    elapsedMs: Math.round(totalElapsedMs),
    indexReturnPct: Math.round(indexReturnPct * 100) / 100,
    indexMaxDrawdownPct: Math.round(maxDdPct * 100) / 100,
    dailyReturnMeanPct: Math.round(calcMean(indexDailyReturns) * 1000) / 1000,
    dailyReturnStdPct: Math.round(calcStd(indexDailyReturns) * 1000) / 1000,
    rolling20dReturnStdPct: Math.round(calcStd(rolling20dReturns) * 100) / 100,
    maxAutocorrLag5To60: Math.round(maxAc * 1000) / 1000,
    maxAutocorrLag: maxAcLag,
    pairwiseCorrAvg: Math.round(calcMean(pairCorrs) * 1000) / 1000,
    pairwiseCorrMin: Math.round((pairCorrs.length ? Math.min(...pairCorrs) : 0) * 1000) / 1000,
    pairwiseCorrMax: Math.round((pairCorrs.length ? Math.max(...pairCorrs) : 0) * 1000) / 1000,
    aboveBand10PctDaysRatio,
    fearIndexAvg: fearSamples > 0 ? Math.round((fearSum / fearSamples) * 10) / 10 : 40,
    fearIndexMin: Number.isFinite(fearMin) ? fearMin : 40,
    fearIndexMax: Number.isFinite(fearMax) ? fearMax : 40,
  };

  const outDir = path.resolve(process.cwd(), 'sim-output');
  fs.mkdirSync(outDir, { recursive: true });

  const outputPayload = {
    meta: {
      seed,
      days: completedDays,
      elapsedMs: calibResult.elapsedMs,
      msPerDay: Math.round((totalElapsedMs / Math.max(1, completedDays)) * 100) / 100,
    },
    marketSummary: {
      startIndexPoints,
      endIndexPoints,
      indexReturnPct: calibResult.indexReturnPct,
      fearIndexAvg: calibResult.fearIndexAvg,
      fearIndexMin: calibResult.fearIndexMin,
      fearIndexMax: calibResult.fearIndexMax,
    },
    calibration: calibResult,
    symbolSummaries,
    botSummaries,
    majorEvents,
    dailyRecords: Object.fromEntries(dailyRecords.entries()),
  };

  const outFile = path.join(outDir, `seed-${seed}.json`);
  fs.writeFileSync(outFile, JSON.stringify(outputPayload, null, 2), 'utf-8');

  console.log(`\n=== 股市模擬器跑盤報告 (Seed=${seed}, Days=${completedDays}) ===`);
  console.log(
    `耗時: ${calibResult.elapsedMs} ms | 綜合指數報酬: ${calibResult.indexReturnPct}% (${startIndexPoints} -> ${endIndexPoints}) | MDD: -${calibResult.indexMaxDrawdownPct}%`
  );
  console.log(
    `日報酬均/標準差: ${calibResult.dailyReturnMeanPct}% / ${calibResult.dailyReturnStdPct}% | 20日報酬標準差: ${calibResult.rolling20dReturnStdPct}% | 自相關最大(lag ${calibResult.maxAutocorrLag}): ${calibResult.maxAutocorrLag5To60}`
  );
  console.log(
    `六檔兩兩相關係數: 平均 ${calibResult.pairwiseCorrAvg} (範圍 ${calibResult.pairwiseCorrMin} ~ ${calibResult.pairwiseCorrMax}) | 高於區間上緣10%天數: ${calibResult.aboveBand10PctDaysRatio}% | 恐慌均/低/高: ${calibResult.fearIndexAvg}/${calibResult.fearIndexMin}/${calibResult.fearIndexMax}\n`
  );
  console.table(symbolSummaries);
  console.log('\n--- AI 帳戶期末損益排行 ---');
  console.table(botSummaries);
  console.log(`詳細 JSON 已寫入: ${outFile}\n`);

  return calibResult;
}

function runSeedWorker(seed: number, days: number, diag: boolean): Promise<SeedCalibrationResult> {
  return new Promise((resolve, reject) => {
    const args = [...process.execArgv, process.argv[1], `--seed=${seed}`, `--days=${days}`, '--worker'];
    if (diag) args.push('--diag');
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Seed ${seed} worker exited with code ${code}`));
        return;
      }
      const outFile = path.resolve(process.cwd(), 'sim-output', `seed-${seed}.json`);
      const payload = JSON.parse(fs.readFileSync(outFile, 'utf-8')) as { calibration: SeedCalibrationResult };
      resolve(payload.calibration);
    });
  });
}

async function main() {
  const { seeds, days, diag, worker } = parseArgs(process.argv.slice(2));
  let results: SeedCalibrationResult[] = [];
  if (!worker && seeds.length > 1) {
    const maxConcurrency = Math.min(seeds.length, Math.max(1, os.cpus().length - 1));
    console.log(`啟動平行模擬：共 ${seeds.length} 組 Seed × ${days} 天（並行數 ${maxConcurrency}）...`);
    results = new Array<SeedCalibrationResult>(seeds.length);
    let nextIdx = 0;
    const workers = Array.from({ length: maxConcurrency }, async () => {
      while (nextIdx < seeds.length) {
        const idx = nextIdx++;
        results[idx] = await runSeedWorker(seeds[idx], days, diag);
      }
    });
    await Promise.all(workers);
  } else {
    for (const seed of seeds) {
      results.push(await runSingleSeed(seed, days, diag));
    }
  }

  if (results.length > 1) {
    console.log(`\n==================== 跨 Seed 校準指標彙總 (${results.length} seeds × ${days} days) ====================`);
    console.table(
      results.map((r) => ({
        seed: r.seed,
        '總報酬%': r.indexReturnPct,
        'MDD%': r.indexMaxDrawdownPct,
        '日報酬Std%': r.dailyReturnStdPct,
        '20日Std%': r.rolling20dReturnStdPct,
        '自相關Max': r.maxAutocorrLag5To60,
        'MaxLag': r.maxAutocorrLag,
        '相關Avg': r.pairwiseCorrAvg,
        '相關Min~Max': `${r.pairwiseCorrMin}~${r.pairwiseCorrMax}`,
        '高估>10%天數%': r.aboveBand10PctDaysRatio,
        '恐慌均': r.fearIndexAvg,
      }))
    );

    const outDir = path.resolve(process.cwd(), 'sim-output');
    const summaryFile = path.join(outDir, `calibration-summary-${days}d.json`);
    fs.writeFileSync(summaryFile, JSON.stringify({ days, results }, null, 2), 'utf-8');
    console.log(`跨 Seed 彙總 JSON 已寫入: ${summaryFile}\n`);
  }
}

void main();
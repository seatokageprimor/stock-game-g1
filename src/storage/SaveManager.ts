import type { LocalMarketAdapter } from '../core/LocalMarketAdapter';
import type { EcosystemSnapshotState } from '../ai/MarketMakerBot';

type SnapshotPayload = ReturnType<LocalMarketAdapter['exportSnapshotData']>;

export interface SaveDataV8 {
  version: number;
  snapshot: SnapshotPayload;
}

export class SaveManager {
  private static readonly STORAGE_KEY = 'stock_game_g1_save_v8';
  private static readonly LEGACY_KEYS = [
    'stock_game_g1_save_v7',
    'stock_game_g1_save_v6',
    'stock_game_g1_save_v5',
  ];
  static readonly CURRENT_VERSION = 8;
  /** 舊存檔的 ETF 代號與已改組機構 ID → 現在代號（讀檔時整份換掉，舊倉位不會掉）。 */
  private static readonly LEGACY_SYMBOL_ALIASES: Record<string, string> = {
    '0050': 'MK01',
    'TW50': 'MK01',
    '00631L': 'MK03',
    'TW3L': 'MK03',
    'passive_etf_giant': 'foreign_tech_fear_1',
  };
  private static memoryFallback: string | null = null;

  private static trimHistoryMap<T>(src: Record<number, T> | undefined, keepDays: number): Record<number, T> {
    if (!src) return {};
    const days = Object.keys(src)
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => b - a)
      .slice(0, keepDays);
    const out: Record<number, T> = {};
    for (const d of days) out[d] = src[d];
    return out;
  }

  static save(market: LocalMarketAdapter, ecoState?: EcosystemSnapshotState): void {
    const snapshot = market.exportSnapshotData(ecoState);
    if (!snapshot.playerRaw || !Number.isFinite(snapshot.playerRaw.cash)) {
      return;
    }

    const payload: SaveDataV8 = {
      version: this.CURRENT_VERSION,
      snapshot,
    };
    const serialized = JSON.stringify(payload);
    this.memoryFallback = serialized;

    try {
      localStorage.setItem(this.STORAGE_KEY, serialized);
    } catch {
      // 若觸發瀏覽器 5MB 容量上限（QuotaExceededError），先清舊版存檔並分級裁剪非核心歷史重試，避免靜默失敗造成進度回溯
      try {
        for (const legacyKey of this.LEGACY_KEYS) {
          localStorage.removeItem(legacyKey);
        }
        localStorage.setItem(this.STORAGE_KEY, serialized);
        return;
      } catch {
        // 繼續降級裁剪
      }
      try {
        const compactSnap: SnapshotPayload = {
          ...snapshot,
          flowHistoryByDay: this.trimHistoryMap(snapshot.flowHistoryByDay, 7),
          brokerFlowHistoryByDay: this.trimHistoryMap(snapshot.brokerFlowHistoryByDay, 7),
          newsFeed: Array.isArray(snapshot.newsFeed) ? snapshot.newsFeed.slice(0, 20) : [],
        };
        const compactStr = JSON.stringify({ version: this.CURRENT_VERSION, snapshot: compactSnap });
        localStorage.setItem(this.STORAGE_KEY, compactStr);
        this.memoryFallback = compactStr;
      } catch {
        try {
          const minimalSnap: SnapshotPayload = {
            ...snapshot,
            flowHistoryByDay: {},
            brokerFlowHistoryByDay: {},
            newsFeed: Array.isArray(snapshot.newsFeed) ? snapshot.newsFeed.slice(0, 10) : [],
          };
          const minimalStr = JSON.stringify({ version: this.CURRENT_VERSION, snapshot: minimalSnap });
          localStorage.setItem(this.STORAGE_KEY, minimalStr);
          this.memoryFallback = minimalStr;
        } catch {
          // file:// 本地雙擊開啟若被瀏覽器完全禁用 localStorage，降級為記憶體暫存
        }
      }
    }
  }

  static migrate(rawParsed: unknown): SaveDataV8 | null {
    if (!rawParsed || typeof rawParsed !== 'object') return null;
    const record = rawParsed as Record<string, unknown>;
    const version = typeof record.version === 'number' ? record.version : 0;
    const snap = record.snapshot as Partial<SnapshotPayload> | undefined;

    if (!snap || typeof snap !== 'object') return null;
    if (!snap.playerRaw || !Number.isFinite(snap.playerRaw.cash)) return null;
    if (!snap.symbols || typeof snap.symbols !== 'object') return null;

    if (version < 5 || version > this.CURRENT_VERSION) {
      return null;
    }

    const migratedSnapshot: SnapshotPayload = {
      totalRealSec: Number.isFinite(snap.totalRealSec) ? snap.totalRealSec! : 0,
      fearIndex: Number.isFinite(snap.fearIndex) ? snap.fearIndex! : 40.0,
      sentimentPhase: Number.isFinite(snap.sentimentPhase) ? snap.sentimentPhase! : 0.0,
      sentimentAcc:
        typeof snap.sentimentAcc === 'number' && Number.isFinite(snap.sentimentAcc)
          ? snap.sentimentAcc
          : undefined,
      marketRegime:
        typeof snap.marketRegime === 'number' && Number.isFinite(snap.marketRegime)
          ? snap.marketRegime
          : undefined,
      fearBaseline:
        typeof snap.fearBaseline === 'number' && Number.isFinite(snap.fearBaseline)
          ? snap.fearBaseline
          : undefined,
      ambientFearOffset:
        typeof snap.ambientFearOffset === 'number' && Number.isFinite(snap.ambientFearOffset)
          ? snap.ambientFearOffset
          : undefined,
      rngState: typeof snap.rngState === 'number' && Number.isFinite(snap.rngState) ? snap.rngState : undefined,
      playerRaw: {
        ...snap.playerRaw,
        initialCash: Number.isFinite(snap.playerRaw.initialCash)
          ? snap.playerRaw.initialCash
          : snap.playerRaw.cash,
        totalFeesPaid: Number.isFinite(snap.playerRaw.totalFeesPaid)
          ? snap.playerRaw.totalFeesPaid
          : 0,
        totalTaxPaid: Number.isFinite(snap.playerRaw.totalTaxPaid)
          ? snap.playerRaw.totalTaxPaid
          : 0,
        peakEquity: Number.isFinite(snap.playerRaw.peakEquity)
          ? snap.playerRaw.peakEquity
          : snap.playerRaw.cash,
        maxDrawdownAmount: Number.isFinite(snap.playerRaw.maxDrawdownAmount)
          ? snap.playerRaw.maxDrawdownAmount
          : 0,
        maxDrawdownPct: Number.isFinite(snap.playerRaw.maxDrawdownPct)
          ? snap.playerRaw.maxDrawdownPct
          : 0,
        closedTrades: Array.isArray(snap.playerRaw.closedTrades) ? snap.playerRaw.closedTrades : [],
        equityHistory: Array.isArray(snap.playerRaw.equityHistory)
          ? snap.playerRaw.equityHistory
          : [{ day: 0, equity: Math.round(snap.playerRaw.cash), realizedPnl: 0, dailyPnl: 0 }],
      },
      mmRaw: snap.mmRaw ?? ({} as SnapshotPayload['mmRaw']),
      ecoRaw: snap.ecoRaw ?? {},
      ecoState: snap.ecoState,
      dailyFlows: snap.dailyFlows ?? {},
      dailyAccountFlows: snap.dailyAccountFlows ?? {},
      flowHistoryByDay: snap.flowHistoryByDay ?? {},
      botBrokers: snap.botBrokers ?? {},
      brokerFlowHistoryByDay: snap.brokerFlowHistoryByDay ?? {},
      playerTradeMarks: snap.playerTradeMarks ?? {},
      newsFeed: Array.isArray(snap.newsFeed) ? snap.newsFeed : [],
      newsSchedule: snap.newsSchedule ?? {
        flashRolledDay: 0,
        flashTriggerMinute: -1,
        sectorRolledDay: 0,
        sectorTriggerMinute: -1,
      },
      indexData: snap.indexData ?? {
        refPoints: 20_000,
        lastPoints: 20_000,
        aggregatorData: {
          candles: { '1m': [], '5m': [], '1D': [], '1W': [], '1M': [] },
          intraday: [],
          dayTotalTurnover: 0,
          dayTotalVolume: 0,
        },
      },
      sectorIndexData: snap.sectorIndexData ?? {},
      symbols: snap.symbols,
    };

    return {
      version: this.CURRENT_VERSION,
      snapshot: this.remapLegacySymbols(migratedSnapshot),
    };
  }

  /** 舊存檔裡仍寫著 0050／00631L，整份 JSON 換成新代號（只換完整字串，不動內文）。 */
  private static remapLegacySymbols<T>(snapshot: T): T {
    const json = JSON.stringify(snapshot);
    let remapped = json;
    for (const [legacy, current] of Object.entries(this.LEGACY_SYMBOL_ALIASES)) {
      remapped = remapped.split(`"${legacy}"`).join(`"${current}"`);
    }
    return remapped === json ? snapshot : (JSON.parse(remapped) as T);
  }

  static load(): SaveDataV8 | null {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(this.STORAGE_KEY);
      if (!raw) {
        for (const legacyKey of this.LEGACY_KEYS) {
          const legacyRaw = localStorage.getItem(legacyKey);
          if (legacyRaw) {
            raw = legacyRaw;
            break;
          }
        }
      }
    } catch {
      raw = this.memoryFallback;
    }
    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as unknown;
      const migrated = this.migrate(parsed);
      if (!migrated) {
        this.clear();
        return null;
      }

      if ((parsed as { version?: number }).version !== this.CURRENT_VERSION) {
        const upgradedSerialized = JSON.stringify(migrated);
        this.memoryFallback = upgradedSerialized;
        try {
          localStorage.setItem(this.STORAGE_KEY, upgradedSerialized);
          for (const legacyKey of this.LEGACY_KEYS) {
            localStorage.removeItem(legacyKey);
          }
        } catch {
          // 忽略 file:// 限制
        }
      }

      return migrated;
    } catch {
      this.clear();
      return null;
    }
  }

  static clear(): void {
    this.memoryFallback = null;
    try {
      localStorage.removeItem(this.STORAGE_KEY);
      for (const legacyKey of this.LEGACY_KEYS) {
        localStorage.removeItem(legacyKey);
      }
    } catch {
      // 忽略 file:// 限制
    }
  }
}
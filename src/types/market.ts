export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT' | 'STOP' | 'ICEBERG';
export type TraderTier = 'RETAIL' | 'INSTITUTIONAL' | 'MARKET_MAKER';
export type ChartViewMode = 'INTRADAY' | '1m' | '5m' | '1D' | '1W' | '1M';
export type CandleTimeframe = '1m' | '5m' | '1D' | '1W' | '1M';
export type MarketSession = 'PRE_OPEN' | 'TRADING' | 'PRE_CLOSE' | 'CLOSED';

export type ParticipantGroup =
  | 'PLAYER'
  | 'FOREIGN'
  | 'TRUST'
  | 'DEALER'
  | 'WHALE'
  | 'RETAIL';

export type ValuationModelType = 'PE' | 'PB';
export type SectorId = 'SEMI' | 'AI_HW' | 'IC_DESIGN' | 'FINANCE' | 'SHIPPING' | 'PHARMA';
export type NewsCategory = 'EARNINGS' | 'MACRO' | 'SECTOR' | 'FLASH';
export type CapTier = 'LARGE' | 'MID' | 'SMALL';

export interface SectorMeta {
  id: SectorId;
  indexSymbol: string;
  name: string;
}

export interface MarketSentimentState {
  fearIndex: number;
  label: '極度貪婪' | '樂觀偏多' | '中性觀望' | '恐慌升溫' | '極度恐慌';
  valuationScale: number;
}

export interface FundamentalState {
  symbol: string;
  sector: SectorId;
  model: ValuationModelType;
  eps: number;
  bvps: number;
  minMultiple: number;
  fairMultiple: number;
  maxMultiple: number;
  regimePhase: number;
  epsGrowthRate: number;
  intrinsicValue: number;
  totalCapitalLots: number;
  floatLots: number;
  liquidityScore: number;
  /** 大盤 ETF：true 時不計入市值加權指數、不受血條鎖價、僅散戶與自營商可買進。 */
  isEtf?: boolean;
  /** ETF 槓桿倍數（原型 1、正三倍 3）。 */
  etfLeverage?: number;
  /** ETF 追蹤的基準指數代號（固定 MKTIDX）。 */
  etfBenchmarkSymbol?: string;
}

export interface NewsSentimentState {
  symbol: string;
  headline: string;
  sentimentScore: number;
  valuationMultiplier: number;
  momentumBias: number;
  decayPerDay: number;
  updatedAtDay: number;
}

export interface NewsFeedItem {
  id: string;
  day: number;
  timeLabel: string;
  category: NewsCategory;
  targetLabel: string;
  headline: string;
  sentimentScore: number;
}

export interface StockValuationSummary {
  fundamental: FundamentalState;
  news: NewsSentimentState;
  effectiveFairValue: number;
  fairValueLow: number;
  fairValueHigh: number;
  foreignTargetPrice: number;
  currentMultiple: number;
  premiumPct: number;
  marketCapBillion: number;
  floatRatioPct: number;
}

export interface PriceVolumeLevel {
  price: number;
  totalQty: number;
  buyQty: number;
  sellQty: number;
  neutralQty: number;
}

export interface DailyFlowStat {
  group: ParticipantGroup;
  label: string;
  buyQty: number;
  buyAmount: number;
  sellQty: number;
  sellAmount: number;
}

export interface DailyFlowRow {
  group: ParticipantGroup;
  label: string;
  buyQty: number;
  buyAmount: number;
  avgBuyPrice: number;
  sellQty: number;
  sellAmount: number;
  avgSellPrice: number;
  netQty: number;
  netAmount: number;
}

export interface DailyFlowHistoryEntry {
  day: number;
  bySymbol: Record<string, Record<ParticipantGroup, DailyFlowStat>>;
}
export interface ClosedTradeRecord {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  feeAndTax: number;
  netPnl: number;
  cumulativeRealizedPnl?: number;
  timestamp: number;
}

export interface DailyEquityPoint {
  day: number;
  equity: number;
  realizedPnl: number;
  dailyPnl: number;
}

export interface PerformanceStats {
  initialCapital: number;
  currentEquity: number;
  netReturnPct: number;
  totalClosedTrades: number;
  winTrades: number;
  lossTrades: number;
  winRatePct: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  expectancyPerTrade: number;
  maxDrawdownAmount: number;
  maxDrawdownPct: number;
  totalFeesPaid: number;
  totalTaxPaid: number;
  recentClosedTrades: ClosedTradeRecord[];
  equityHistory: DailyEquityPoint[];
}

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface IntradayPoint {
  minuteIndex: number;
  price: number;
  vwap: number;
  volume: number;
}

export interface CallAuctionQuote {
  price: number;
  volume: number;
}

export interface GameClockState {
  session: MarketSession;
  sessionLabel: string;
  tradingDay: number;
  dayElapsedRealSec: number;
  totalRealSec: number;
  formattedTime: string;
  remainingRealSec: number;
}

export interface Order {
  id: string;
  accountId: string;
  symbol: string;
  side: OrderSide;
  type: OrderType;
  price?: number;
  quantity: number;
  filledQuantity: number;
  status: 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELED';
  timestamp: number;
  traderTier?: TraderTier;
  displayQuantity?: number;
  peakRemaining?: number;
  isPostOnly?: boolean;
}

export interface Trade {
  id: string;
  symbol: string;
  price: number;
  quantity: number;
  timeLabel?: string;
  bestBid?: number;
  bestAsk?: number;
  aggressorSide?: OrderSide;
  buyerOrderId: string;
  sellerOrderId: string;
  buyerAccountId: string;
  sellerAccountId: string;
  makerOrderId: string;
  timestamp: number;
}

export interface OrderBookLevel {
  price: number;
  quantity: number;
  visibleQuantity: number;
  orderCount: number;
  isMarket?: boolean;
}

export interface OrderBookSnapshot {
  symbol: string;
  timestamp: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  lastPrice: number;
  limitUp: number;
  limitDown: number;
  spread: number;
  midPrice: number;
  isSimulated?: boolean;
  simulatedPrice?: number;
  simulatedVolume?: number;
  /** 這一檔的跳動單位（ETF 固定 0.1；個股依價格級距、期貨 1 點）。 */
  tickSize?: number;
}

export interface Position {
  symbol: string;
  quantity: number;
  averageEntryPrice: number;
  unrealizedPnl: number;
  liquidationPrice?: number;
  isFutures?: boolean;
  initialMargin?: number;
  maintenanceMargin?: number;
}

export interface AccountState {
  accountId: string;
  tier: TraderTier;
  cash: number;
  freeCash: number;
  equity: number;
  initialEquity?: number;
  realizedPnl: number;
  positions: Record<string, Position>;
  leverage: number;
  buyingPower: number;
  usedMargin: number;
  maintenanceMargin: number;
  marginRatio: number | null;
  borrowedAmount: number;
  creditLimit?: number;
}

export interface LiquidityConfig {
  makerFeeRate: number;
  takerFeeRate: number;
  taxRate: number;
  maxLeverage: number;
  maintenanceMarginRate: number;
  contractMultiplier?: number;
  fixedInitialMarginRate?: number;
  isFutures?: boolean;
}

export interface MarketMakerParams {
  enabled: boolean;
  spreadTicks: number;
  depthLevels: number;
  baseOrderSize: number;
  inventorySkewFactor: number;
  maxInventory: number;
}
export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'LIMIT' | 'MARKET';

export interface Order {
  id: string;
  side: OrderSide;
  type: OrderType;
  price: number;        // 市價單可填 0
  quantity: number;     // 單位：張（1 張 = 1000 股）
  remainingQty: number; // 尚未成交張數
  timestamp: number;    // 毫秒時間戳
  isBot?: boolean;      // 區分玩家與主力單
}

export interface Trade {
  id: string;
  price: number;
  quantity: number;
  buyerOrderId: string;
  sellerOrderId: string;
  timestamp: number;
}

export interface OrderBookLevel {
  price: number;
  quantity: number;
}

export interface OrderBookSnapshot {
  bids: OrderBookLevel[]; // 買一至買五（價格由高到低）
  asks: OrderBookLevel[]; // 賣一至賣五（價格由低到高）
  lastPrice: number;
  limitUp: number;        // 漲停價
  limitDown: number;      // 跌停價
}

export interface Candle {
  timestamp: number; // 該根 K 線的起始時間戳
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;    // 總成交張數
}

export interface AccountState {
  cash: number;           // 可用現金
  position: number;       // 持倉張數（正數＝作多，負數＝作空，0＝空手）
  avgCost: number;        // 平均持有成本（元/股）
  unrealizedPnL: number;  // 未實現損益
  realizedPnL: number;    // 已實現損益
}
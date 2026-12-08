import type {
  AccountState,
  Candle,
  LiquidityConfig,
  MarketMakerParams,
  Order,
  OrderBookSnapshot,
  Trade,
} from './market';

export interface IMarketAdapter {
  // 基礎行情與訂單操作
  getOrderBook(symbol: string, depth?: number): OrderBookSnapshot;
  getCandles(symbol: string, limit?: number): Candle[];
  getRecentTrades(symbol: string, limit?: number): Trade[];
  getOpenOrders(symbol?: string, accountId?: string): Order[];
  getAccountState(accountId?: string): AccountState;
  placeOrder(
    order: Omit<Order, 'id' | 'filledQuantity' | 'status' | 'timestamp'>
  ): Promise<Order>;
  cancelOrder(orderId: string): Promise<boolean>;

  // 資金與流動性控制介面
  setLeverage(accountId: string, leverage: number): Promise<AccountState>;
  injectLiquidity(symbol: string, params: MarketMakerParams): void;
  updateLiquidityConfig(symbol: string, config: Partial<LiquidityConfig>): void;
  triggerLiquidationCheck(symbol?: string): Promise<Order[]>;
}
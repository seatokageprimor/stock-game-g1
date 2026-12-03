import {
  AccountState,
  Candle,
  Order,
  OrderBookSnapshot,
  OrderSide,
  OrderType,
  Trade,
} from '../types/market';

export interface IMarketAdapter {
  placeOrder(side: OrderSide, type: OrderType, price: number, quantity: number): Order;
  cancelOrder(orderId: string): boolean;
  getOrderBook(): OrderBookSnapshot;
  getOpenOrders(): Order[];
  getRecentTrades(limit?: number): Trade[];
  getCandles(): Candle[];
  getAccountState(): AccountState;
}
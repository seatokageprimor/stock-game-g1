import type { OrderBookSnapshot } from '../types/market';

export interface QuoteLampState {
  activePrice: number;
  isLimitUp: boolean;
  isLimitDown: boolean;
}

/**
 * 決定報價顯示用的價格，以及要不要亮漲跌停燈。
 *
 * 試撮有模擬成交價時以模擬價為準；沒有模擬價（例如漲停鎖死、對手方掛單為零）時沿用最後成交價。
 * 最後成交價若已在漲跌停，一樣要亮燈——收盤試撮常遇到鎖漲停／鎖跌停、沒有新成交的狀況，
 * 那時的「最後成交價」就是當日的漲停或跌停價。
 * 昨收不會等於今天的漲跌停（漲跌停以昨收推算），所以不必擔心拿昨收冒充。
 */
export function resolveQuoteLamp(ob: OrderBookSnapshot, isIndex: boolean): QuoteLampState {
  const hasSimQuote = ob.isSimulated === true && ob.simulatedPrice !== undefined;
  const activePrice = hasSimQuote ? ob.simulatedPrice! : ob.lastPrice;
  return {
    activePrice,
    isLimitUp: !isIndex && activePrice >= ob.limitUp,
    isLimitDown: !isIndex && activePrice <= ob.limitDown,
  };
}

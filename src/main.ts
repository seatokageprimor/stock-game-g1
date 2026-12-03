import { LocalMarketAdapter } from './core/LocalMarketAdapter';
import { ChartRenderer } from './ui/ChartRenderer';

const market = new LocalMarketAdapter(100, 1_000_000, 2000);
const canvas = document.getElementById('chart') as HTMLCanvasElement;
const renderer = new ChartRenderer(canvas);

// 先放幾筆初始流動性掛單，方便手動測試成交
market.placeBotOrder('SELL', 'LIMIT', 100.5, 5);
market.placeBotOrder('SELL', 'LIMIT', 101.0, 8);
market.placeBotOrder('BUY', 'LIMIT', 99.5, 5);
market.placeBotOrder('BUY', 'LIMIT', 99.0, 8);

const priceInput = document.getElementById('order-price') as HTMLInputElement;
const qtyInput = document.getElementById('order-qty') as HTMLInputElement;
const msgEl = document.getElementById('msg')!;

function sendOrder(side: 'BUY' | 'SELL', type: 'LIMIT' | 'MARKET') {
  try {
    const price = Number(priceInput.value);
    const qty = Number(qtyInput.value);
    market.placeOrder(side, type, price, qty);
    msgEl.textContent = '';
  } catch (err) {
    msgEl.textContent = (err as Error).message;
  }
}

document.getElementById('btn-buy')!.onclick = () => sendOrder('BUY', 'LIMIT');
document.getElementById('btn-sell')!.onclick = () => sendOrder('SELL', 'LIMIT');
document.getElementById('btn-mkt-buy')!.onclick = () => sendOrder('BUY', 'MARKET');
document.getElementById('btn-mkt-sell')!.onclick = () => sendOrder('SELL', 'MARKET');

function renderLoop() {
  const ob = market.getOrderBook();
  const acc = market.getAccountState();

  document.getElementById('account-bar')!.textContent =
    `現金: ${acc.cash.toLocaleString()} | 持倉: ${acc.position} 張 | 均價: ${acc.avgCost} | 未實現: ${acc.unrealizedPnL} | 已實現: ${acc.realizedPnL}`;

  document.getElementById('last-price')!.textContent =
    `${ob.lastPrice.toFixed(2)} (漲停 ${ob.limitUp} / 跌停 ${ob.limitDown})`;

  // 賣五由高到低顯示，貼近中間最新價的是賣一
  const asksHtml = [...ob.asks]
    .reverse()
    .map((l) => `<div class="row ask"><span>賣 ${l.price.toFixed(2)}</span><span>${l.quantity} 張</span></div>`)
    .join('');
  document.getElementById('asks')!.innerHTML = asksHtml || '<div class="row">無賣單</div>';

  const bidsHtml = ob.bids
    .map((l) => `<div class="row bid"><span>買 ${l.price.toFixed(2)}</span><span>${l.quantity} 張</span></div>`)
    .join('');
  document.getElementById('bids')!.innerHTML = bidsHtml || '<div class="row">無買單</div>';

  // 未成交委託清單
  const openOrders = market.getOpenOrders();
  const openEl = document.getElementById('open-orders')!;
  openEl.innerHTML = openOrders.length
    ? openOrders
        .map(
          (o) =>
            `<button data-id="${o.id}" style="margin:2px;">[${o.side}] ${o.price} x ${o.remainingQty}張 (刪)</button>`
        )
        .join('')
    : '無';

  openEl.querySelectorAll('button').forEach((btn) => {
    (btn as HTMLButtonElement).onclick = () => {
      market.cancelOrder(btn.getAttribute('data-id')!);
    };
  });

  renderer.render(market.getCandles(), ob.lastPrice);
  requestAnimationFrame(renderLoop);
}

requestAnimationFrame(renderLoop);
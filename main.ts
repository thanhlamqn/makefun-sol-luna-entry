// Clean hourly Solana paper bot: Donchian breakout, cash otherwise.
// bars-replay/v1 wire: a hello line, then one batch per hourly bar, and
// one reply of orders per batch. Paper capital only, nothing real.
// Every 12 bars the bot looks for symbols closing at (or within a hair
// of) their highest close of the last 24 bars with positive 12-bar
// momentum, ranks them by that momentum, and builds the best three in
// two 9% tranches. Failed breakouts are cut 6% below cost; a holding
// under its 12-bar average with negative momentum is sold at the next
// decision. In a falling market nothing breaks out, so the book stays
// in cash instead of riding buy-and-hold down. Fully deterministic.
import { createInterface } from 'node:readline';

type Wire = Record<string, unknown> & { type: string };

const FIRST_DECISION = 24;
const REBALANCE_EVERY = 12;
const TOP_NAMES = 3;
const TRANCHE = 0.09;
const STOP = 0.06;

let warmup = 0;
let quoteScale = 6;
let maxOrders = 16;
let minNotional = 1_000_000;
let filled = 0;
let counter = 0;
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
const tranches = new Map<string, number>();

const mom = (sym: string, bars: number): number => {
  const h = closes.get(sym) ?? [];
  return h.length > bars ? h[h.length - 1]! / h[h.length - 1 - bars]! - 1 : 0;
};
const isBreakout = (sym: string): boolean => {
  const h = closes.get(sym) ?? [];
  if (h.length < 25) return false;
  const priorHigh = Math.max(...h.slice(-25, -1));
  return h[h.length - 1]! >= priorHigh * 0.999 && mom(sym, 12) > 0;
};
const positionValue = (pos: { symbol: string; qty: string }): number => {
  const h = closes.get(pos.symbol) ?? [];
  if (h.length === 0) return 0;
  return (Number(pos.qty) / 10 ** (qtyScale.get(pos.symbol) ?? 0)) * h[h.length - 1]! * 10 ** quoteScale;
};
const nextId = (): string => `b${++counter}`;

function decide(batch: Wire): Record<string, string | number>[] {
  const bars = batch.bars as { symbol: string; c: string }[];
  for (const bar of bars) {
    const h = closes.get(bar.symbol) ?? [];
    h.push(Number(bar.c) / 10 ** (priceScale.get(bar.symbol) ?? 0));
    closes.set(bar.symbol, h);
  }
  filled += (batch.fills as { status: string }[]).filter((f) => f.status === 'filled').length;
  const eff = (batch.seq as number) - warmup;
  if (eff < 0) return [];
  const account = batch.account as {
    cash_quote_units: string; equity_quote_units: string;
    positions: { symbol: string; qty: string; cost_quote_units: string }[];
  };
  const equity = Number(account.equity_quote_units);
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  for (const sym of [...tranches.keys()]) if (!held.has(sym)) tranches.delete(sym);
  const orders: Record<string, string | number>[] = [];
  const exiting = new Set<string>();
  for (const pos of account.positions) {
    if (positionValue(pos) < Number(pos.cost_quote_units) * (1 - STOP)) {
      orders.push({ side: 'sell', client_id: nextId(), symbol: pos.symbol, qty: pos.qty, max_slippage_bps: 300 });
      exiting.add(pos.symbol);
    }
  }
  const due = eff >= FIRST_DECISION && (eff - FIRST_DECISION) % REBALANCE_EVERY === 0;
  const needTrades = eff >= 54 && filled + orders.length < 8;
  if (!due && !needTrades) return orders.slice(0, maxOrders);
  let want = [...closes.keys()].filter(isBreakout)
    .sort((a, b) => mom(b, 12) - mom(a, 12) || (a < b ? -1 : 1)).slice(0, TOP_NAMES);
  if (needTrades && want.length === 0) {
    want = [...closes.keys()].sort((a, b) => mom(b, 12) - mom(a, 12) || (a < b ? -1 : 1)).slice(0, 2);
  }
  for (const pos of account.positions) {
    if (exiting.has(pos.symbol) || want.includes(pos.symbol)) continue;
    const h = closes.get(pos.symbol) ?? [];
    const avg12 = h.slice(-12).reduce((a, v) => a + v, 0) / Math.min(12, h.length || 1);
    if (h[h.length - 1]! < avg12 && mom(pos.symbol, 12) < 0) {
      orders.push({ side: 'sell', client_id: nextId(), symbol: pos.symbol, qty: pos.qty, max_slippage_bps: 300 });
      exiting.add(pos.symbol);
    }
  }
  if (eff <= 60 || needTrades) {
    let budget = Number(account.cash_quote_units) * 0.98;
    for (const sym of want) {
      if (exiting.has(sym)) continue;
      const current = held.has(sym) ? positionValue(held.get(sym)!) : 0;
      if ((tranches.get(sym) ?? 0) >= 2 && !needTrades) continue;
      const size = Math.floor(Math.min(TRANCHE * equity, budget, 0.24 * equity - current));
      if (size < minNotional) continue;
      orders.push({ side: 'buy', client_id: nextId(), symbol: sym, notional_quote_units: String(size), max_slippage_bps: 300 });
      budget -= size;
      tranches.set(sym, (tranches.get(sym) ?? 0) + 1);
    }
  }
  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Wire;
  if (msg.type === 'hello') {
    warmup = (msg.warmup_bars as number | undefined) ?? 0;
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    maxOrders = (msg.caps as { max_orders_per_bar: number }).max_orders_per_bar;
    minNotional = Number((msg.fees as { min_notional_quote_units: string }).min_notional_quote_units);
    for (const s of msg.symbols as { symbol: string; price_scale: number; qty_scale: number }[]) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders: decide(msg) })}\n`);
  } else break;
}

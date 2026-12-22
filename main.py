"""Clean hourly Solana paper bot: Donchian breakout, cash otherwise.

Speaks bars-replay/v1: a hello line, then one batch per hourly bar, and
one reply of orders per batch. Paper capital only.

The rule is deliberately narrow. Every 12 bars the bot looks for symbols
closing at (or within a hair of) their highest close of the last 24 bars
with positive 12-bar momentum, ranks them by that momentum, and builds
the best three in two 9% tranches. Breakouts that fail are cut at 6%
below cost; a holding that slips under its 12-bar average with negative
momentum is sold at the next decision. In a falling market nothing
breaks out, so the book stays in cash instead of riding buy-and-hold
down. Deterministic: no clock, no randomness, no network.
"""

import json
import sys

FIRST_DECISION = 24
REBALANCE_EVERY = 12
TOP_NAMES = 3
TRANCHE = 0.09
STOP = 0.06
SLIPPAGE_BPS = 300


class BreakoutBot:
    def __init__(self):
        self.warmup = 0
        self.quote_scale = 6
        self.max_orders = 16
        self.min_notional = 1_000_000
        self.price_scale = {}
        self.qty_scale = {}
        self.closes = {}
        self.tranches = {}
        self.filled = 0
        self.counter = 0

    def on_hello(self, msg):
        self.warmup = msg.get("warmup_bars") or 0
        self.quote_scale = msg["capital"]["quote_scale"]
        self.max_orders = msg["caps"]["max_orders_per_bar"]
        self.min_notional = int(msg["fees"]["min_notional_quote_units"])
        for sym in msg["symbols"]:
            self.price_scale[sym["symbol"]] = sym["price_scale"]
            self.qty_scale[sym["symbol"]] = sym["qty_scale"]
            self.closes[sym["symbol"]] = []

    def _id(self):
        self.counter += 1
        return "b%d" % self.counter

    def _value(self, pos):
        hist = self.closes.get(pos["symbol"], [])
        if not hist:
            return 0.0
        qty = int(pos["qty"]) / 10 ** self.qty_scale[pos["symbol"]]
        return qty * hist[-1] * 10 ** self.quote_scale

    def _mom(self, symbol, bars):
        hist = self.closes[symbol]
        if len(hist) <= bars:
            return 0.0
        return hist[-1] / hist[-1 - bars] - 1.0

    def _breakout(self, symbol):
        hist = self.closes[symbol]
        if len(hist) < 25:
            return False
        prior_high = max(hist[-25:-1])
        return hist[-1] >= prior_high * 0.999 and self._mom(symbol, 12) > 0

    def on_batch(self, batch):
        for bar in batch["bars"]:
            sym = bar["symbol"]
            price = int(bar["c"]) / 10 ** self.price_scale[sym]
            self.closes.setdefault(sym, []).append(price)
        self.filled += sum(1 for f in batch["fills"] if f["status"] == "filled")
        eff = batch["seq"] - self.warmup
        if eff < 0:
            return []
        account = batch["account"]
        equity = float(account["equity_quote_units"])
        cash = float(account["cash_quote_units"])
        held = {p["symbol"]: p for p in account["positions"]}
        for sym in list(self.tranches):
            if sym not in held:
                del self.tranches[sym]
        orders = []
        exiting = set()
        for pos in account["positions"]:
            if self._value(pos) < int(pos["cost_quote_units"]) * (1 - STOP):
                orders.append({
                    "side": "sell", "client_id": self._id(), "symbol": pos["symbol"],
                    "qty": pos["qty"], "max_slippage_bps": SLIPPAGE_BPS,
                })
                exiting.add(pos["symbol"])
        due = eff >= FIRST_DECISION and (eff - FIRST_DECISION) % REBALANCE_EVERY == 0
        need_trades = eff >= 54 and self.filled + len(orders) < 8
        if not due and not need_trades:
            return orders[: self.max_orders]
        ranked = sorted(
            (s for s in self.closes if self._breakout(s)),
            key=lambda s: (-self._mom(s, 12), s),
        )
        want = ranked[:TOP_NAMES]
        if need_trades and not want:
            want = sorted(self.closes, key=lambda s: (-self._mom(s, 12), s))[:2]
        for pos in account["positions"]:
            sym = pos["symbol"]
            if sym in exiting or sym in want:
                continue
            hist = self.closes[sym]
            avg12 = sum(hist[-12:]) / min(12, len(hist))
            if hist[-1] < avg12 and self._mom(sym, 12) < 0:
                orders.append({
                    "side": "sell", "client_id": self._id(), "symbol": sym,
                    "qty": pos["qty"], "max_slippage_bps": SLIPPAGE_BPS,
                })
                exiting.add(sym)
        if eff <= 60 or need_trades:
            budget = cash * 0.98
            for sym in want:
                if sym in exiting:
                    continue
                current = self._value(held[sym]) if sym in held else 0.0
                if self.tranches.get(sym, 0) >= 2 and not need_trades:
                    continue
                size = int(min(TRANCHE * equity, budget, 0.24 * equity - current))
                if size < self.min_notional:
                    continue
                orders.append({
                    "side": "buy", "client_id": self._id(), "symbol": sym,
                    "notional_quote_units": str(size), "max_slippage_bps": SLIPPAGE_BPS,
                })
                budget -= size
                self.tranches[sym] = self.tranches.get(sym, 0) + 1
        return orders[: self.max_orders]


def main():
    bot = BreakoutBot()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        if msg["type"] == "hello":
            bot.on_hello(msg)
        elif msg["type"] == "batch":
            reply = {"type": "reply", "seq": msg["seq"], "orders": bot.on_batch(msg)}
            sys.stdout.write(json.dumps(reply) + "\n")
            sys.stdout.flush()
        elif msg["type"] == "done":
            break


if __name__ == "__main__":
    main()

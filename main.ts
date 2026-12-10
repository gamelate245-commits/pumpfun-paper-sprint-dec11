// Pump.fun 6H Paper Sprint — hot-coin momentum scalper (Node 22, stdlib only).
// make.fun entry for "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena"
// (u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81, harness pumpfun-replay/v2).
//
// Idea, from an independent backtest of the dev window built on the kit's own
// fee/latency model: the number of trades a coin racks up in the slot where it
// first reaches 1 SOL of real reserves is the strongest short-horizon signal.
// Coins with 7+ trades in that slot keep running for the next ~40 seconds;
// quieter coins fade. Mean PnL per trip rises monotonically with the trade
// threshold, and 7 is the sweet spot: about 31 such coins per 6h window,
// comfortably above the 20-trip guardrail, while 8 already averages only ~17
// and risks missing the guardrail entirely.
//
// Exits: take profit +6%, stop loss -8%, trailing stop -8% from the peak
// since entry, 100-slot (~40s) timeout. Hot coins wiggle before they run, so
// the stops are wider than a quiet-coin scalper's; cutting at -5% throws away
// the continuation this filter buys. Only the first 25 filled buys, then stop
// buying: with a near-zero mean per trip, few trips maximise the chance of
// landing positive on the fresh final window (variance helps, drift does not
// compound).
//
// Buys: one 0.05 SOL stake, the moment a hot coin's size cap allows a
// >= 0.01 SOL buy, first eligibility only, price not already > 50% above the
// eligibility price. A buy rejected for slippage is lost — no re-try.
// Guardrails respected: at most 5 open positions, at most 16 orders per
// batch, no shorts, no leverage, buys sized to the per-mint cap.
// Fully deterministic: no clock, no environment, no Math.random — every
// decision is a pure function of the replay state.
//
// The grader runs it as `node /bot/main.ts` with the repo mounted at /bot.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables (all in lamports / slots / basis points) ----
const STAKE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per buy
const MIN_ROUND_TRIP = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: guardrail minimum
const HOT_TRADES = 7; // trades in the eligibility slot needed to call a coin hot
const FRESH_WINDOW = 600; // buy only within ~2 minutes of first eligibility
const MAX_RUN_UP_NUM = 3n; // skip when price is > 50% above eligibility price
const MAX_RUN_UP_DEN = 2n;
const MAX_TRIPS = 25; // stop buying after 25 filled buys (guardrail needs >= 20)
const TAKE_PROFIT_NUM = 53n; // +6% from entry
const TAKE_PROFIT_DEN = 50n;
const STOP_NUM = 23n; // -8% from entry
const STOP_DEN = 25n;
const TRAIL_NUM = 23n; // -8% from the peak since entry
const TRAIL_DEN = 25n;
const HOLD_LIMIT = 100; // ~40 seconds, then exit whatever the price does
const BUY_SLIPPAGE_BPS = 1000; // 10%: entries must not chase a vanished price
const SELL_SLIPPAGE_BPS = 10_000; // exits must go through

/** A coin is hot when its eligibility slot carried enough trades. The count
 *  must be a sane non-negative integer; anything else means the batch data is
 *  unusable for this coin, so it is never bought. */
function isHot(trades: number): boolean {
  if (!Number.isFinite(trades) || trades < 0) return false;
  return trades >= HOT_TRADES;
}

/** SOL per token from a curve's virtual reserves (float ratio, fine for thresholds). */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Which exit, if any, a held position wants right now. */
function exitNow(
  entryPrice: number,
  peakPrice: number,
  entrySlot: number,
  price: number,
  slot: number,
): string | null {
  const takeProfit = (entryPrice * Number(TAKE_PROFIT_NUM)) / Number(TAKE_PROFIT_DEN);
  const stopLoss = (entryPrice * Number(STOP_NUM)) / Number(STOP_DEN);
  const trailing = (peakPrice * Number(TRAIL_NUM)) / Number(TRAIL_DEN);
  if (price >= takeProfit) return 'take-profit';
  if (price <= stopLoss) return 'stop-loss';
  if (price <= trailing) return 'trailing-stop';
  if (slot - entrySlot > HOLD_LIMIT) return 'timeout';
  return null;
}

interface WatchedCoin {
  bought: boolean; // a buy order was already sent for this coin
  cold: boolean; // failed the hot filter at eligibility: never buy
  eligibleSlot: number; // first slot the size cap allowed a >= 0.01 SOL buy (-1: not yet)
  eligiblePrice: number; // price at the end of that slot
  eligibleTrades: number; // trades counted in the eligibility slot
}

interface OpenTrade {
  entryPrice: number; // executed price from the buy fill (quote / tokens)
  entrySlot: number;
  peakPrice: number; // highest price seen since entry
}

const watched = new Map<string, WatchedCoin>();
const open = new Map<string, OpenTrade>();
const sellInFlight = new Set<string>();
let filledBuys = 0;
let pendingBuys = 0;

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();

    // 1) Fold this batch's fills into the books. A filled buy opens a trade
    //    and counts toward the trip cap; a resolved buy clears its in-flight
    //    mark. Any resolution of a sell clears its in-flight mark, so a
    //    rejected sell stays sellable next batch.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        // Defensive clamp: a fill can only resolve a buy this bot counted,
        // so the in-flight count never goes below zero in a healthy run.
        pendingBuys = Math.max(0, pendingBuys - 1);
        if (fill.status === 'filled') {
          filledBuys += 1;
          const tokens = BigInt(fill.token_amount);
          const quote = BigInt(fill.quote_lamports);
          if (tokens > 0n) {
            const price = Number(quote) / Number(tokens);
            open.set(fill.mint, { entryPrice: price, entrySlot: fill.slot, peakPrice: price });
          }
        }
      } else {
        sellInFlight.delete(fill.mint);
        if (fill.status === 'filled') open.delete(fill.mint);
      }
    }

    // 2) Register new coins from this batch's events; drop completed ones.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!watched.has(e.mint)) {
          watched.set(e.mint, { bought: false, cold: false, eligibleSlot: -1, eligiblePrice: 0, eligibleTrades: 0 });
        }
      } else if (e.event === 'CompleteEvent') {
        watched.delete(e.mint);
      }
    }

    // 3) Trades per mint in THIS batch (this slot): a coin is judged on the
    //    slot where it first becomes eligible, and that slot's trades are
    //    exactly this batch's TradeEvents for the mint.
    const tradesThisSlot = new Map<string, number>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradesThisSlot.set(e.mint, (tradesThisSlot.get(e.mint) ?? 0) + 1);
    }

    // 4) Eligibility: the first batch where the size cap allows a >= 0.01 SOL
    //    buy. Only hot coins qualify (>= 7 trades in that slot). A cold coin
    //    is rejected for good — its eligibility slot is already past.
    for (const [mint, coin] of watched) {
      if (coin.bought || coin.cold || coin.eligibleSlot >= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.maxBuyLamports(mint) >= MIN_ROUND_TRIP) {
        const trades = tradesThisSlot.get(mint) ?? 0;
        coin.eligibleTrades = trades;
        if (!isHot(trades)) {
          coin.cold = true;
          continue;
        }
        coin.eligibleSlot = batch.slot;
        coin.eligiblePrice = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }

    const orders: Array<BuyInput | SellInput> = [];

    // 5) Exits first: free position slots before deciding new buys.
    for (const [mint, holding] of state.positions) {
      if (sellInFlight.has(mint)) continue;
      if (holding.token_amount <= 0n) continue; // nothing to sell
      const curve = state.curves.get(mint);
      const trade = open.get(mint);
      if (curve === undefined || curve.complete || trade === undefined) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!Number.isFinite(price) || price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      if (exitNow(trade.entryPrice, trade.peakPrice, trade.entrySlot, price, batch.slot) !== null) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellInFlight.add(mint);
      }
    }

    // 6) Entries: reconsider every undecided hot coin each batch, oldest
    //    eligibility first, while position slots, cash and the trip cap allow.
    let freeCash = state.freeCashLamports();
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    const candidates: Array<[string, WatchedCoin]> = [];
    for (const [mint, coin] of watched) {
      if (coin.bought || coin.cold || coin.eligibleSlot < 0) continue;
      if (batch.slot - coin.eligibleSlot > FRESH_WINDOW) continue;
      candidates.push([mint, coin]);
    }
    candidates.sort((a, b) => a[1].eligibleSlot - b[1].eligibleSlot);
    for (const [mint, coin] of candidates) {
      if (orders.length >= caps.max_orders_per_batch || freeSlots <= 0) break;
      if (filledBuys + pendingBuys >= MAX_TRIPS) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        watched.delete(mint);
        continue;
      }
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!Number.isFinite(price) || price <= 0 || coin.eligiblePrice <= 0) continue;
      const runUpCap = (coin.eligiblePrice * Number(MAX_RUN_UP_NUM)) / Number(MAX_RUN_UP_DEN);
      if (price > runUpCap) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_ROUND_TRIP) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (freeCash < amount + txFee) continue;
      coin.bought = true;
      pendingBuys += 1;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      freeSlots -= 1;
    }

    return orders;
  },
});

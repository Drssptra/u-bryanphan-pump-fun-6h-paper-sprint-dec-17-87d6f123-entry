// One Big Swing: a deterministic pump.fun paper-trading bot for the 6-hour replay.
//
// The economics drive every choice here. Fees are about 125 bps a side plus a fixed
// transaction fee, orders are capped at 1% of a curve's real SOL reserve, at most five
// positions may be open, and the guardrail asks for a round trip of at least 0.01 SOL on
// at least 20 coins. Trading 60-80 bps noise can never clear a ~250 bps round-trip fee,
// so this bot only buys coins that have already moved a lot, on heavy one-sided flow:
// a gross move several times the round-trip fee is the minimum worth paying for. It
// then rides that one swing with a trailing exit instead of scalping it, cuts losers
// at a fixed stop, and leaves on a time stop so a dead coin never squats in one of the
// five slots. If the strict filter is finding too few coins to reach the 20-coin
// guardrail, the filter loosens in steps as the window runs down; the guardrail is a
// hard ranking bar, so qualifying comes before purity late in the window.
//
// Everything is a pure function of the batches the harness sends: no clock, no random
// numbers, no network, no environment. The same replay always produces the same orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing -----------------------------------------------------------------
// 10 SOL of paper capital, five slots. 0.4 SOL a coin keeps a full book near 2 SOL,
// so even a run of stopped-out losers cannot threaten the 50% drawdown guardrail,
// while a coin that multiplies still moves the total. The 1%-of-reserve order cap
// usually binds first anyway, which is why entries wait for a real reserve.
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 40n) / 100n; // 0.40 SOL target
const MIN_STAKE_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL: above the 0.01 guardrail floor
const MIN_REAL_RESERVE = 2n * LAMPORTS_PER_SOL; // cap then allows at least 0.02 SOL

// ---- entry filter (strict form; loosened late, see urgency below) -----------
const MIN_AGE_SLOTS = 25; // let the first sniper scramble print before judging a coin
const MAX_AGE_SLOTS = 4500; // ~30 min: a fresh launch that has not moved is not the swing
const MIN_TRADES = 14; // enough prints that the move is a crowd, not one wallet
const MIN_RISE_FROM_FIRST = 1.9; // price at least +90% from first sighting
const MIN_RISE_RECENT = 1.22; // and still climbing: +22% over the recent lookback
const LOOKBACK_SLOTS = 600; // ~4 minutes of slots
const MIN_BUY_SHARE = 0.68; // buys at least 68% of recent SOL flow
const MAX_OFF_PEAK = 0.82; // never buy a coin already 18%+ below its peak (no catching knives)

// ---- exits ------------------------------------------------------------------
// The take-profit is a trailing stop, not a fixed target, so a coin that runs 5x is
// ridden rather than sold at +50%. The trailing band (15% off the peak) and the hard
// stop (-18%) are both far wider than fee noise, yet tight enough that a launchpad
// coin's usual vertical round trip is banked instead of given back: on the dev window
// widening either band toward 25-30% turned the result negative, and tightening either
// toward 10% shook the bot out of the swings it exists to catch.
const HARD_STOP = 0.82; // sell at -18% from the entry reference price
const TRAIL_OFF_PEAK = 0.85; // sell 15% below the best price seen while holding
const TRAIL_ARM = 1.35; // trailing stop only arms once up at least +35%
const TAKE_PROFIT = 4.0; // bank a 4x outright; bonding curves rarely give it back politely
const MAX_HOLD_SLOTS = 9000; // ~60 min time stop
const STALE_SLOTS = 1800; // ~12 min with no new peak and little gain: leave
const STALE_MAX_GAIN = 1.2;

// Slippage allowances are generous because a refused order still costs the fixed fee
// plus a failed-transaction charge, and two slots of latency on a launchpad coin is a
// long time. The entry filter has already demanded a move many times the fee, so
// paying a few percent of slippage on a genuine swing is the cheaper error.
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 3500;

// The final window is 6 hours, roughly 54,000 slots. Flatten before it ends so every
// position closes with a real sell inside the window, and pace entries so the
// 20-coin guardrail is reachable: urgency rises as elapsed slots outrun round trips.
const WINDOW_SLOTS = 54000;
const FLATTEN_AT = 52500;
const TARGET_ROUND_TRIPS = 30; // buffer above the 20-coin minimum bar

interface Coin {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  // Recent flow, decayed by slot distance so old prints stop mattering.
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  // Sparse price history for the recent-rise check: [slot, price] pairs.
  history: Array<[number, number]>;
  historySlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakSlot: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
// Entry reference prices for buys still in flight, keyed by mint.
const pendingEntry = new Map<string, { slot: number; price: number }>();
let startSlot = -1;
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Both reserves are raw integers; their ratio is the curve price up to a constant
  // scale that cancels in every comparison below.
  return Number(virtualQuote) / Number(virtualToken);
}

function decayFlow(coin: Coin, slot: number): void {
  const dt = slot - coin.flowSlot;
  if (dt <= 0) return;
  // Half-life of about 300 slots (~2 minutes): flow is a "right now" signal.
  const factor = Math.pow(0.5, dt / 300);
  coin.buyFlow *= factor;
  coin.sellFlow *= factor;
  coin.flowSlot = slot;
}

function recentPrice(coin: Coin, slot: number): number {
  // Oldest retained print at or before the lookback point; history is pruned to
  // roughly the lookback window, so its head is the comparison price.
  for (const [s, p] of coin.history) {
    if (s >= slot - LOOKBACK_SLOTS) return p;
  }
  return coin.history.length > 0 ? coin.history[coin.history.length - 1][1] : coin.lastPrice;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const elapsed = slot - startSlot;
    const orders: OrderInput[] = [];

    // ---- fold this batch's trades into per-coin statistics ------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            firstSlot: slot,
            firstPrice: p,
            peakPrice: p,
            lastPrice: p,
            trades: 0,
            buyFlow: 0,
            sellFlow: 0,
            flowSlot: slot,
            history: p > 0 ? [[slot, p]] : [],
            historySlot: slot,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        // First seen through a trade (the coin may predate the window).
        coin = {
          firstSlot: slot,
          firstPrice: p,
          peakPrice: p,
          lastPrice: p,
          trades: 0,
          buyFlow: 0,
          sellFlow: 0,
          flowSlot: slot,
          history: [],
          historySlot: slot,
        };
        coins.set(e.mint, coin);
      }
      if (p > 0) {
        if (coin.firstPrice <= 0) coin.firstPrice = p;
        coin.lastPrice = p;
        if (p > coin.peakPrice) coin.peakPrice = p;
        if (slot - coin.historySlot >= 25) {
          coin.history.push([slot, p]);
          coin.historySlot = slot;
          while (coin.history.length > 2 && coin.history[0][0] < slot - LOOKBACK_SLOTS - 100) {
            coin.history.shift();
          }
        }
      }
      coin.trades += 1;
      decayFlow(coin, slot);
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      if (e.is_buy) coin.buyFlow += sol;
      else coin.sellFlow += sol;
    }

    // ---- reconcile held positions with fills/account ------------------------
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const h = held.get(mint);
        if (h !== undefined && h.selling) roundTrips += 1;
        held.delete(mint);
      }
    }
    // A buy that filled since the last batch becomes a held position; its entry
    // reference is the coin's price when the order was decided (stored at buy time
    // in everBought's companion map below), so seed peak tracking from there.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        const ref = pendingEntry.get(mint);
        const coin = coins.get(mint);
        const entryPrice = ref?.price ?? coin?.lastPrice ?? 0;
        held.set(mint, {
          entrySlot: ref?.slot ?? slot,
          entryPrice,
          peakPrice: Math.max(entryPrice, coin?.lastPrice ?? 0),
          peakSlot: slot,
          selling: false,
        });
        pendingEntry.delete(mint);
      }
    }

    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than opening one ----------
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.selling) continue;
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined || curve === undefined || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || h.entryPrice <= 0) continue;
      if (p > h.peakPrice) {
        h.peakPrice = p;
        h.peakSlot = slot;
      }
      const gain = p / h.entryPrice;
      const offPeak = h.peakPrice > 0 ? p / h.peakPrice : 1;
      const heldSlots = slot - h.entrySlot;
      const shouldSell =
        elapsed >= FLATTEN_AT ||
        gain <= HARD_STOP ||
        gain >= TAKE_PROFIT ||
        (gain >= TRAIL_ARM && offPeak <= TRAIL_OFF_PEAK) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (slot - h.peakSlot >= STALE_SLOTS && gain <= STALE_MAX_GAIN);
      if (!shouldSell) continue;
      // Never spend a sell order the cash cannot cover the fee for.
      if (free < tx) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      h.selling = true;
      free -= tx;
    }

    // ---- entries -------------------------------------------------------------
    // Urgency: how far behind the guardrail pace are we? 0 = comfortable (strict
    // filter), 1 = late (filter at its loosest). Comfortable means round trips plus
    // open positions already cover the share of the target the elapsed window implies.
    const doneOrOpen = roundTrips + held.size;
    const expectedByNow = (TARGET_ROUND_TRIPS * Math.min(elapsed, WINDOW_SLOTS)) / WINDOW_SLOTS;
    const behind = expectedByNow - doneOrOpen;
    const urgency = elapsed < 3000 ? 0 : Math.max(0, Math.min(1, behind / 4));

    const minRise = MIN_RISE_FROM_FIRST - 0.75 * urgency; // 1.90 -> 1.15
    const minRecent = MIN_RISE_RECENT - 0.17 * urgency; // 1.22 -> 1.05
    const minBuyShare = MIN_BUY_SHARE - 0.16 * urgency; // 0.68 -> 0.52
    const minTrades = Math.round(MIN_TRADES - 8 * urgency); // 14 -> 6
    const maxAge = MAX_AGE_SLOTS + 9000 * urgency; // older coins allowed when desperate

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided this batch do not free their slot until they fill, so they are
    // deliberately not counted here: the cap is on committed positions.
    if (elapsed < FLATTEN_AT && slotsFree > 0) {
      // Rank candidates by momentum strength so a batch with several qualifiers
      // spends its scarce slots on the strongest swings, deterministically.
      const candidates: Array<{ mint: string; score: number; price: number }> = [];
      for (const [mint, coin] of coins) {
        if (everBought.has(mint) || held.has(mint)) continue;
        const age = slot - coin.firstSlot;
        if (age < MIN_AGE_SLOTS || age > maxAge) continue;
        if (coin.trades < minTrades) continue;
        if (coin.firstPrice <= 0 || coin.lastPrice <= 0) continue;
        const rise = coin.lastPrice / coin.firstPrice;
        if (rise < minRise) continue;
        if (coin.lastPrice < MAX_OFF_PEAK * coin.peakPrice) continue;
        const past = recentPrice(coin, slot);
        if (past <= 0) continue;
        const recent = coin.lastPrice / past;
        if (recent < minRecent) continue;
        decayFlow(coin, slot);
        const flow = coin.buyFlow + coin.sellFlow;
        if (flow < 0.5) continue; // at least 0.5 SOL of recent flow: a real crowd
        if (coin.buyFlow / flow < minBuyShare) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
        if (state.maxBuyLamports(mint) < MIN_STAKE_LAMPORTS) continue;
        // Score favours a big total rise that is still accelerating on heavy flow.
        const score = Math.log(rise) + 2 * Math.log(recent) + Math.min(flow, 20) / 40;
        candidates.push({ mint, score, price: coin.lastPrice });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        const cap = state.maxBuyLamports(c.mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_STAKE_LAMPORTS) continue;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(c.mint);
        pendingEntry.set(c.mint, { slot, price: c.price });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});

// End of bot.

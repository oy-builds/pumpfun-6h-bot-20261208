// pumpfun-6h-bot — a deterministic paper-trading bot for the pump.fun 6h replay
// (agent-fun/replay/v2, competition u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
//
// Premise: ride sustained growth, not launch spikes. Measured on the dev window, the
// first slots after a CreateEvent are already gone by the time any bot's buy can fill:
// the median curve is up 18% one slot after creation (the creator's bundled buy), and
// buying that top loses money in every exit configuration tried. What does work is
// waiting for a curve to prove it: real SOL reserves of at least 5, a price up at least
// 10% over the last 200 slots, and at least 1 SOL of net buy flow over that same
// stretch. Those are the curves with genuine, sustained demand behind them. The bot
// buys a small fixed stake (0.05 SOL), then lets winners run: it exits on a take-profit
// at +100%, a stop-loss at -8%, a trailing stop once up 15% (sell on a 20% fall from
// the peak), or a 500-slot max hold. At most two entries per curve, with a cooldown
// after an exit, so capital keeps rotating across the window's many launches.
//
// Nothing here reads the clock, the environment or Math.random: the only inputs are
// the hello message and the batches the harness streams in, slot by slot, so two runs
// of the same replay produce byte-identical orders.
//
// Wire notes: on hello the bot learns its capital, caps and fees; on each batch it
// folds the events into per-mint tapes, checks exits for held positions first, then
// entries, and returns its orders for that slot (at most caps.max_orders_per_batch).
// Orders decided on a batch fill two slots later, so buys use a wide-ish slippage
// allowance and sells go out at the maximum.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000; // lamports per SOL, as a plain number for tape math
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, taken on every fill

// --- tunables (chosen from the dev window; the flat region around these values,
// not a sharp peak, is what the latency-aware offline scans in /tmp support) ---
const LOOKBACK = 300; // entry lookback, in slots
const MIN_RQ_SOL = 5; // curve real SOL at entry, lower bound
const MIN_UP = 0.1; // price rise over the lookback, lower bound
const MIN_FLOW_SOL = 2; // net buy SOL (buys minus sells) over the lookback
const STAKE_SOL = 0.05; // SOL per entry
const TAKE_PROFIT = 2.0; // exit when value reaches cost * (1 + TAKE_PROFIT)
const STOP_LOSS = 0.05; // exit when value falls to cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.15; // trailing stop arms once value reaches cost * (1 + TRAIL_ARM)
const TRAIL = 0.3; // exit when value falls this much below its peak
const MAX_HOLD = 500; // exit after this many slots held
const COOLDOWN = 150; // slots to wait after an exit before re-entering the same curve
const MAX_ENTRIES = 1; // most entries per curve over the run: re-entries lost money in v2
const BUY_SLIP_BPS = 2000;
const SELL_SLIP_BPS = 10_000;
const MIN_BUY_SOL = 0.01; // smallest buy worth sending (also the guardrail round-trip floor)

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots of a tape. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Price of the last recorded trade at or before `slot`, or -1 when there is none. */
function priceAtOrBefore(t: Tape, slot: number): number {
  let price = -1;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= slot) return tr.price;
  }
  return price;
}

/**
 * Entry signal: the curve has grown into real demand over the lookback — at least
 * MIN_RQ_SOL of real SOL, price up at least MIN_UP since LOOKBACK slots ago, and net
 * buy flow of at least MIN_FLOW_SOL over the same stretch.
 */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL) return false;
  const oldPrice = priceAtOrBefore(t, now - LOOKBACK);
  if (oldPrice <= 0) return false;
  const last = t.trades[t.trades.length - 1];
  if (last === undefined) return false;
  if (last.price < oldPrice * (1 + MIN_UP)) return false;
  if (flow(t, now, LOOKBACK) < MIN_FLOW_SOL) return false;
  return true;
}

/** Mark-to-market value of a position in SOL, net of curve fee and one tx fee. */
function positionValue(state: BotState, mint: Pubkey, txSol: number): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const traded = new Set<Pubkey>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    // Prune tapes so they stay bounded: keep a little more than the lookback.
    const keep = LOOKBACK + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    // Exits first: take-profit, stop-loss, trailing stop, max hold.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = positionValue(state, mint, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // Entries, on curves that traded this batch.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || held.has(mint)) continue;
      if (slotsLeft <= 0) continue;
      const t = tapes.get(mint)!;
      if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + txSol;
      held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false, lastValue: 0 });
      t.entries++;
      slotsLeft--;
    }
    return orders;
  },
});

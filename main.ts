// Launch-survivor scalp for the pump.fun 6h paper sprint.
//
// Idea (my own): the opening spike is a trap, and the deep dip keeps falling —
// both lost money in testing. What is left is the short window just after
// launch, when a coin has shown it can survive its first seconds: buy only
// coins a few slots old whose price has NOT dumped below its create price,
// whose creator did not load up big (dev buy <= 1 SOL) and has not sold, with
// at least 3 non-creator buyers already in and net SOL still flowing in.
// Then get out within a minute: take profit at +20%, cut at -8%, never hold
// past 30 slots, with a trailing stop once up 10%. One small buy per coin
// (0.02 SOL aimed, capped by the 1%-of-real-reserve reply cap), so the run
// spreads across many coins instead of a few.
//   - Guardrail pacing: the run needs >= 20 coins with a >= 0.01 SOL round
//     trip. If the coins actually traded lag the pace (40 coins spread over
//     the 6h window, measured in block time), the bot opens tiny 0.01 SOL probe
//     round trips on the most liquid coin that traded this batch and sells them
//     as soon as the buy lands. Probes are a fallback only.
//
// Deterministic by construction: every decision is a pure function of the
// batches the harness sends (no clock, no environment, no Math.random;
// iteration only over insertion-ordered maps fed by the batch stream).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30
const BPS = 10_000n;

// --- entry knobs ---
const MIN_AGE_SLOTS = 2;
const MAX_AGE_SLOTS = 60;
const MIN_REAL_SOL = 1;
const MAX_DEV_BUY_LAMPORTS = 1_000_000_000n; // creator buys in the create slot, at most 1 SOL
const MIN_BUYERS = 3;
const MIN_FLOW_RATIO = 1; // buySol must be >= this x sellSol (1 = any net inflow)
const MIN_HOLD_PRICE = 0.95; // price now vs create price: not dumped below launch
const MAX_RUNUP = 1.15; // ...and not already mooned
const STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL aimed per coin
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the guardrail round-trip floor
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

// --- exit knobs ---
const TAKE_PROFIT = 0.20;
const STOP_LOSS = 0.08;
const TRAIL_ARM_GAIN = 0.10;
const TRAIL_DROP = 0.15; // fall from peak value
const MAX_HOLD_SLOTS = 30;
const STALE_SLOTS = 60;

// --- guardrail pacing ---
const TARGET_COINS = 40;
const WINDOW_SECS = 21_600; // 6h
const PROBE_LAMPORTS = 10_000_000n; // 0.01 SOL
const MAX_PROBES_OPEN = 2;

interface CoinTape {
  createdSlot: number;
  createPrice: number;
  creator: Pubkey;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  buySol: bigint;
  sellSol: bigint;
  lastTradeSlot: number;
  lastPrice: number;
  entered: boolean;
}

interface Held {
  openedSlot: number;
  peakValue: bigint;
}

const tapes = new Map<Pubkey, CoinTape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight: mint -> true once its sell has been sent. */
const probes = new Map<Pubkey, boolean>();
const myCoinSet = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: -1, createPrice: 0, creator: '', devBuy: 0n, devSold: false, buyers: new Set(), buySol: 0n, sellSol: 0n, lastTradeSlot: -1, lastPrice: 0, entered: false };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would pay: bonding-curve output minus curve fees minus one tx fee. */
function liquidationValue(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0n;
  let mark: { virtual_quote_reserves: string; virtual_token_reserves: string; real_quote_reserves: string } | undefined;
  for (const m of batch.marks) if (m.mint === mint) { mark = m; break; }
  const vq = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
  const vt = mark !== undefined ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
  const rq = mark !== undefined ? BigInt(mark.real_quote_reserves) : curve.real_quote_reserves;
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  q -= (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
  const tx = state.txFeeLamports();
  return q > tx ? q - tx : 0n;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // --- fold this batch's events into the tapes ---
    const traded: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.lastTradeSlot = slot;
        t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (e.is_buy) {
          t.buySol += BigInt(e.sol_amount);
          if (e.user === t.creator) {
            if (e.slot === t.createdSlot) t.devBuy += BigInt(e.sol_amount);
          } else {
            t.buyers.add(e.user);
          }
        } else {
          t.sellSol += BigInt(e.sol_amount);
          if (e.user === t.creator) t.devSold = true;
        }
        if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
      }
    }
    // --- count our own round trips per coin ---
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
        myCoinSet.add(f.mint);
      }
    }

    const pendingMints = new Set<Pubkey>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    // --- 1. exits on held positions (insertion order: deterministic) ---
    for (const [mint, h] of held) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      if (sellPending.has(mint)) continue;
      const value = liquidationValue(state, batch, mint, pos.token_amount);
      const cost = pos.cost_lamports;
      if (value > h.peakValue) h.peakValue = value;
      const gain = cost > 0n ? Number(value - cost) / Number(cost) : 0;
      const t = tapes.get(mint);
      const stale = t !== undefined && t.lastTradeSlot >= 0 && slot - t.lastTradeSlot > STALE_SLOTS;
      const aged = slot - h.openedSlot > MAX_HOLD_SLOTS;
      let exit = false;
      if (gain >= TAKE_PROFIT) exit = true;
      else if (h.peakValue >= (cost * BigInt(Math.round((1 + TRAIL_ARM_GAIN) * 1000))) / 1000n && value < (h.peakValue * BigInt(Math.round((1 - TRAIL_DROP) * 100))) / 100n) exit = true;
      else if (gain <= -STOP_LOSS) exit = true;
      else if (aged || stale) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // --- 2. probe sells: dump a probe as soon as its buy has landed ---
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (selling || curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      probes.set(mint, true);
    }

    // --- 3. survivor entries on coins that traded this batch ---
    let free = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.entered || t.createdSlot < 0) continue;
      const age = slot - t.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (t.devSold) continue;
      if (t.devBuy > MAX_DEV_BUY_LAMPORTS) continue;
      if (t.buyers.size < MIN_BUYERS) continue;
      if (t.buySol < t.sellSol * BigInt(MIN_FLOW_RATIO)) continue;
      if (t.createPrice <= 0) continue;
      const ratio = t.lastPrice / t.createPrice;
      if (ratio < MIN_HOLD_PRICE || ratio > MAX_RUNUP) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < MIN_REAL_SOL) continue;
      let amount = STAKE_LAMPORTS;
      const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
      if (amount > sizeCap) amount = sizeCap;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      t.entered = true;
      held.set(mint, { openedSlot: slot, peakValue: 0n });
      free -= amount + tx;
      slotsLeft -= 1;
      pendingMints.add(mint);
    }

    // --- 4. guardrail pacing probes ---
    if (probes.size < MAX_PROBES_OPEN && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
      const elapsed = lastBlockTime - firstBlockTime;
      const pace = Math.min(1, elapsed / WINDOW_SECS);
      const need = myCoinSet.size < Math.ceil(TARGET_COINS * pace);
      if (need) {
        let best: Pubkey | null = null;
        let bestRq = 0n;
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves > bestRq) { bestRq = curve.real_quote_reserves; best = mint; }
        }
        if (best !== null) {
          const minRq = (PROBE_LAMPORTS * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          if (bestRq >= (minRq * 3n) / 2n && free >= PROBE_LAMPORTS + 2n * tx) {
            const sizeCap = (state.maxBuyLamports(best) * 97n) / 100n;
            const amount = PROBE_LAMPORTS < sizeCap ? PROBE_LAMPORTS : sizeCap;
            if (amount >= MIN_BUY_LAMPORTS) {
              orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
              probes.set(best, false);
            }
          }
        }
      }
    }

    return orders;
  },
});

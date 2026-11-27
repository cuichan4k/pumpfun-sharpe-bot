// Clean, deterministic Pump.fun paper-trading bot optimized for hourly Sharpe ratio.
// Pure function of incoming batches: zero clock, zero randomness, zero network/disk I/O.

import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const CURVE_FEE_BPS = 125n;
const MIN_BUY_LAMPORTS = 15_000_000n; // >= 0.015 SOL (safely clears 0.01 SOL guardrail)
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL uniform size for low variance
const MIN_REAL_SOL = 22n * LAMPORTS_PER_SOL;
const MAX_REAL_SOL = 76n * LAMPORTS_PER_SOL;
const MIN_AGE_SLOTS = 40;
const FLOW_WINDOW_SLOTS = 50;
const MIN_RECENT_BUYS = 7;
const MIN_RECENT_BUYERS = 6;
const MIN_RECENT_BUY_VOL = 2_000_000_000n;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 2_500;
const TP_BPS = 13_500n; // +35% net
const TRAIL_ARM_BPS = 11_200n; // +12% net
const TRAIL_KEEP_BPS = 9_400n; // -6% from peak
const SL_BPS = 9_000n; // -10% stop
const MAX_HOLD_SLOTS = 240;
const COOLDOWN_SLOTS = 1_000_000; // max 1 round trip per coin to cut fees

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  createSlot: number | null;
  creator: Pubkey | null;
  devSold: boolean;
  lastIsBuy: boolean;
  recent: Tick[];
  cooldownUntil: number;
}

interface Held {
  openedSlot: number;
  bestVal: bigint;
}

function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

function getOrInitCoin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createSlot: null, creator: null, devSold: false, lastIsBuy: false, recent: [], cooldownUntil: 0 };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    for (const e of batch.events) {
      const c = getOrInitCoin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createSlot = e.slot;
        c.creator = e.user;
      } else if (e.event === 'TradeEvent') {
        const sol = BigInt(e.sol_amount);
        if (c.creator !== null && e.user === c.creator && !e.is_buy) c.devSold = true;
        c.lastIsBuy = e.is_buy;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      }
    }

    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        selling.delete(mint);
        const c = coins.get(mint);
        if (c !== undefined) c.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      }
    }
    for (const mint of [...selling]) {
      if (!state.positions.has(mint)) selling.delete(mint);
    }

    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // 1. Evaluate exits first
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: batch.slot, bestVal: pos.cost_lamports };
        held.set(mint, h);
      }
      if (selling.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      const val = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (val > h.bestVal) h.bestVal = val;

      const c = coins.get(mint);
      const devSold = c?.devSold ?? false;
      const age = batch.slot - h.openedSlot;
      const hitTp = val * BPS >= pos.cost_lamports * TP_BPS;
      const hitTrail = h.bestVal * BPS >= pos.cost_lamports * TRAIL_ARM_BPS && val * BPS <= h.bestVal * TRAIL_KEEP_BPS;
      const hitSl = val * BPS <= pos.cost_lamports * SL_BPS;
      if (hitTp || hitTrail || hitSl || devSold || age >= MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(mint);
      }
    }

    // 2. Evaluate entries
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || touched.has(e.mint)) continue;
      touched.add(e.mint);
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (state.positions.has(e.mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === e.mint)) continue;

      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) continue;

      const c = coins.get(e.mint);
      if (c === undefined || c.devSold || !c.lastIsBuy || batch.slot < c.cooldownUntil) continue;
      if (c.createSlot !== null && batch.slot - c.createSlot < MIN_AGE_SLOTS) continue;

      const cutoff = batch.slot - FLOW_WINDOW_SLOTS;
      while (c.recent.length > 0 && c.recent[0].slot < cutoff) c.recent.shift();

      let buys = 0;
      let buyVol = 0n;
      let sellVol = 0n;
      const buyers = new Set<Pubkey>();
      for (const t of c.recent) {
        if (t.isBuy) {
          buys += 1;
          buyVol += t.sol;
          buyers.add(t.user);
        } else {
          sellVol += t.sol;
        }
      }
      if (buys < MIN_RECENT_BUYS || buyers.size < MIN_RECENT_BUYERS) continue;
      if (buyVol < MIN_RECENT_BUY_VOL || buyVol * 10n < sellVol * 30n) continue;

      const cap = state.maxBuyLamports(e.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;

      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});

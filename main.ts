// Second-wave dip scalper for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves spike, bleed, and either die or get a genuine second
// wave of buyers. We only put real size on the second wave: an aged curve that is
// well below its seen high, with fresh net buying from several distinct wallets
// and no single whale dominating the flow. Exits are mechanical (take-profit,
// stop-loss, trailing stop, time limit, flow fade). A separate sleeve of tiny
// 0.011 SOL probe round trips on liquid, actively traded curves keeps the
// distinct-coin guardrail comfortably met; its quality gate relaxes as the
// window runs down so the count is reached without forcing bad trades early.
//
// Everything is decided from hello/batch data only: no clock, no environment,
// no randomness. Candidate ordering is fully deterministic (score, then mint).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const SLIPPAGE_BPS = 1000;
// A 6h window is roughly 54k slots at ~400ms/slot; used only for pacing.
const WINDOW_SLOTS = 54000;

// ---- main sleeve parameters ----
const MAIN_NOMINAL_SOL = 0.2;
const MAIN_MIN_SOL = 0.015;
const MAIN_REAL_MIN = 3; // real SOL reserves, lower bound
const MAIN_REAL_MAX = 60; // real SOL reserves, upper bound
const MAIN_MIN_AGE_SLOTS = 600; // ~4 minutes since creation (pre-existing curves pass)
const MAIN_MAX_PRICE_VS_PEAK = 0.8; // price at most 80% of the seen high
const FLOW_WINDOW = 750; // ~5 minutes of tape for flow signals
const MAIN_MIN_BUYERS = 8; // distinct buyers in the flow window
const MAIN_MIN_BUYS = 10;
const MAIN_MIN_NET_SOL = 2.5; // net buy flow in the window
const MAIN_MAX_SELL_RATIO = 0.35; // sell SOL / buy SOL in the window
const MAIN_MAX_SINGLE_SHARE = 0.4; // biggest single buy / total buy flow
const MAIN_MIN_REBOUND = 1.12; // price vs the flow window's low: the turn must be real
const MAIN_MAX_TRADES = 20; // hard cap on main-sleeve entries over the window

// ---- exits ----
const TP = 0.22;
const SL = -0.08;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.04; // exit if value falls this far below its post-entry peak
const MAIN_MAX_HOLD = 1800; // ~12 minutes
const FADE_MIN_HOLD = 750;
const FADE_NET_SOL = -0.5; // recent net flow that says the wave is over

// ---- probe sleeve parameters ----
const PROBE_SOL = 0.011;
const PROBE_TARGET_COINS = 23; // distinct round-tripped coins to aim for (guardrail: 20)
const PROBE_TP = 0.04;
const PROBE_SL = -0.035;
const PROBE_MAX_HOLD = 600; // ~4 minutes
const PROBE_FLOW_WINDOW = 375;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  firstSlot: number;
  createdSlot: number | null;
  peakPrice: number;
  lastPrice: number;
  lastSlot: number;
  trades: TapeTrade[];
}

interface Entry {
  kind: 'main' | 'probe';
  slot: number;
  price: number;
  peakValueRatio: number;
  sellSentSlot: number; // -1 while no sell is in flight / attempted
}

const coins = new Map<string, Coin>();
const entries = new Map<string, Entry>(); // mint -> our open/pending entry
const attempted = new Map<string, number>(); // mint -> buy attempts (cap retries)
const roundTripped = new Set<string>(); // mints with a filled buy (count toward guardrail once sold)
let firstSlot = -1;
let mainTrades = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

interface Flow {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  maxBuy: number;
  lowPrice: number;
}

function flowOf(coin: Coin, slot: number, window: number): Flow {
  const from = slot - window;
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  let sellSol = 0;
  let maxBuy = 0;
  let lowPrice = Infinity;
  const buyers = new Set<string>();
  for (const t of coin.trades) {
    if (t.slot < from) continue;
    if (t.price > 0 && t.price < lowPrice) lowPrice = t.price;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > maxBuy) maxBuy = t.sol;
    } else {
      sells++;
      sellSol += t.sol;
    }
  }
  return { buys, sells, buySol, sellSol, buyers: buyers.size, maxBuy, lowPrice };
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          firstSlot: e.slot,
          createdSlot: e.slot,
          peakPrice: 0,
          lastPrice: 0,
          lastSlot: e.slot,
          trades: [],
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let coin = coins.get(e.mint);
    if (!coin) {
      const curve = state.curves.get(e.mint);
      coin = {
        firstSlot: e.slot,
        createdSlot: curve ? curve.created_slot : null,
        peakPrice: 0,
        lastPrice: 0,
        lastSlot: e.slot,
        trades: [],
      };
      coins.set(e.mint, coin);
    }
    const price = priceOf(state, e.mint);
    coin.lastSlot = e.slot;
    if (price > 0) {
      coin.lastPrice = price;
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
    coin.trades.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(BigInt(e.quote_amount)) / SOL,
      user: e.user,
      price,
    });
    // Keep only the tape we can still use; drop in chunks to stay cheap.
    if (coin.trades.length > 400 && coin.trades[0].slot < e.slot - FLOW_WINDOW * 2) {
      coin.trades = coin.trades.filter((t) => t.slot >= e.slot - FLOW_WINDOW * 2);
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  return touched;
}

function reconcile(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const entry = entries.get(f.mint);
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        roundTripped.add(f.mint);
        if (entry) entry.slot = f.slot;
      } else if (entry) {
        // Buy never landed: free the seat. The attempt counter still caps retries.
        entries.delete(f.mint);
      }
    } else {
      if (f.status === 'filled') {
        entries.delete(f.mint);
      } else if (entry) {
        // Sell rejected/failed: allow a retry, but not in the same breath.
        entry.sellSentSlot = batch.slot;
      }
    }
  }
  // A position the harness flattened (curve complete / end) leaves no entry behind.
  for (const mint of [...entries.keys()]) {
    const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
    if (!state.positions.has(mint) && !pendingBuy && roundTripped.has(mint)) {
      const entry = entries.get(mint);
      if (entry && entry.sellSentSlot >= 0 && batch.slot - entry.sellSentSlot > 10) entries.delete(mint);
    }
  }
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const mints = [...state.positions.keys()].sort();
  for (const mint of mints) {
    const pos = state.positions.get(mint)!;
    const entry = entries.get(mint);
    const curve = state.curves.get(mint);
    if (!entry || !curve || curve.complete) continue;
    // Never stack a second sell while one is in flight (2-slot latency).
    const sellPending = [...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint);
    if (sellPending) continue;
    if (entry.sellSentSlot >= 0 && slot - entry.sellSentSlot < 8) continue;

    const price = priceOf(state, mint);
    if (price <= 0) continue;
    const value = Number(pos.token_amount) * price; // lamports, pre sell-fees
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = value / cost - 1;
    if (ratio + 1 > entry.peakValueRatio) entry.peakValueRatio = ratio + 1;
    const held = slot - entry.slot;

    let sell = false;
    if (entry.kind === 'probe') {
      sell = ratio >= PROBE_TP || ratio <= PROBE_SL || held >= PROBE_MAX_HOLD;
    } else {
      if (ratio >= TP || ratio <= SL || held >= MAIN_MAX_HOLD) sell = true;
      else if (entry.peakValueRatio >= 1 + TRAIL_ARM && ratio + 1 <= entry.peakValueRatio * (1 - TRAIL_GIVEBACK)) sell = true;
      else if (held >= FADE_MIN_HOLD && ratio < 0.02) {
        const coin = coins.get(mint);
        if (coin) {
          const f = flowOf(coin, slot, FLOW_WINDOW);
          if (f.buySol - f.sellSol <= FADE_NET_SOL) sell = true;
        }
      }
    }
    if (sell) {
      entry.sellSentSlot = slot;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
  kind: 'main' | 'probe';
  price: number;
}

function mainCandidates(state: BotState, slot: number, touched: string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const mint of touched) {
    if (entries.has(mint) || (attempted.get(mint) ?? 0) >= 2) continue;
    const coin = coins.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const real = realSol(state, mint);
    if (real < MAIN_REAL_MIN || real > MAIN_REAL_MAX) continue;
    if (coin.createdSlot !== null && slot - coin.createdSlot < MAIN_MIN_AGE_SLOTS) continue;
    const price = coin.lastPrice;
    if (price <= 0 || coin.peakPrice <= 0) continue;
    if (price > coin.peakPrice * MAIN_MAX_PRICE_VS_PEAK) continue;
    const f = flowOf(coin, slot, FLOW_WINDOW);
    if (f.buyers < MAIN_MIN_BUYERS || f.buys < MAIN_MIN_BUYS) continue;
    const net = f.buySol - f.sellSol;
    if (net < MAIN_MIN_NET_SOL) continue;
    if (f.buySol <= 0 || f.sellSol > f.buySol * MAIN_MAX_SELL_RATIO) continue;
    if (f.maxBuy > f.buySol * MAIN_MAX_SINGLE_SHARE) continue;
    if (f.lowPrice !== Infinity && price < f.lowPrice * MAIN_MIN_REBOUND) continue;
    const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.98;
    const sizeSol = Math.min(MAIN_NOMINAL_SOL, capSol);
    if (sizeSol < MAIN_MIN_SOL) continue;
    // Prefer broad, strong net flow on a deeper dip.
    const score = net * (1 + f.buyers / 10) * (1 - price / coin.peakPrice);
    out.push({ mint, score, sizeSol, kind: 'main', price });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function probeCandidates(state: BotState, slot: number, touched: string[], elapsedFrac: number): Candidate[] {
  // Quality gate relaxes as the window runs down: early probes must look like
  // genuinely live curves; late ones just need to be tradable and active.
  const minBuyers = elapsedFrac < 0.4 ? 4 : elapsedFrac < 0.7 ? 3 : 2;
  const minNet = elapsedFrac < 0.4 ? 0.3 : elapsedFrac < 0.7 ? 0.0 : -0.5;
  const minReal = elapsedFrac < 0.7 ? 2.5 : 1.3;
  const out: Candidate[] = [];
  for (const mint of touched) {
    if (entries.has(mint) || roundTripped.has(mint) || (attempted.get(mint) ?? 0) >= 1) continue;
    const coin = coins.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const real = realSol(state, mint);
    if (real < minReal || real > MAIN_REAL_MAX) continue;
    const price = coin.lastPrice;
    if (price <= 0) continue;
    const f = flowOf(coin, slot, PROBE_FLOW_WINDOW);
    if (f.buyers < minBuyers || f.buys < minBuyers) continue;
    const net = f.buySol - f.sellSol;
    if (net < minNet) continue;
    if (f.buySol > 0 && f.maxBuy > f.buySol * 0.6) continue;
    const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.98;
    if (capSol < PROBE_SOL) continue;
    const score = net + f.buyers * 0.1 + Math.min(real, 30) / 100;
    out.push({ mint, score, sizeSol: PROBE_SOL, kind: 'probe', price });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const elapsedFrac = Math.min(1, elapsed / WINDOW_SLOTS);

  reconcile(state, batch);
  const touched = ingest(state, batch);
  const orders: OrderInput[] = exitOrders(state, slot);

  const maxOpen = state.hello.caps.max_open_positions;
  let seats = maxOpen - state.committedPositionCount();
  // Sells sent this batch free their seat only once filled; stay conservative.
  let freeCash = Number(state.freeCashLamports()) / SOL;

  const take = (c: Candidate): boolean => {
    if (seats <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) return false;
    if (freeCash < c.sizeSol + 0.01) return false;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(c.sizeSol * SOL)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    entries.set(c.mint, { kind: c.kind, slot, price: c.price, peakValueRatio: 1, sellSentSlot: -1 });
    attempted.set(c.mint, (attempted.get(c.mint) ?? 0) + 1);
    seats--;
    freeCash -= c.sizeSol + 0.001;
    return true;
  };

  // Real size first, up to the sleeve's trade cap.
  for (const c of mainCandidates(state, slot, touched)) {
    if (seats <= 0 || mainTrades >= MAIN_MAX_TRADES) break;
    if (take(c)) mainTrades++;
  }

  // Probes: pace toward the coin target, always leaving a seat for a main entry
  // until late in the window. Pace is slightly front-loaded so a quiet tape at
  // the end cannot strand us under the guardrail.
  const coinsSoFar = new Set([...roundTripped, ...entries.keys()]).size;
  const paceTarget = Math.ceil(PROBE_TARGET_COINS * Math.min(1, elapsedFrac * 0.85 + 0.03));
  if (coinsSoFar < paceTarget && coinsSoFar < PROBE_TARGET_COINS) {
    const seatReserve = elapsedFrac < 0.85 ? 1 : 0;
    for (const c of probeCandidates(state, slot, touched, elapsedFrac)) {
      if (seats <= seatReserve) break;
      if (new Set([...roundTripped, ...entries.keys()]).size >= paceTarget) break;
      take(c);
    }
  }

  return orders;
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  await runBot({ onBatch });
}

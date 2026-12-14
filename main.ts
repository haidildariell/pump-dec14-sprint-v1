// Pump.fun 6H Paper Sprint bot: selective young-curve momentum.
//
// Idea, in one paragraph: most fresh bonding curves die, and every round trip pays about
// 2.5% in curve fees plus a fixed transaction fee, so trading often is a slow bleed. This
// bot waits for a young curve that already shows broad, accelerating demand (real reserves
// built up, price up strongly over roughly the last 350 slots, many distinct buyers, net
// SOL still flowing in, price near its window high, creator not selling), opens small
// (the harness caps one batch of buys at 1% of real reserves anyway), and only pyramids
// into confirmed strength. Exits are mechanical: a hard stop, a trailing stop that arms
// after a solid gain, a large take-profit, creator-sell and flow-fade exits, and a stale
// timeout. A drawdown governor shrinks or halts new entries after equity damage, and a
// tiny pace probe keeps the 20-coin round-trip bar reachable without overtrading.
//
// Deterministic: no clock, no randomness, no environment reads; every decision derives
// from the batch stream, and ties break on the mint string.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, as a share of the trade
const WINDOW = 350; // slots of tape used for the entry read
const RECENT = 80; // slots of tape used for "still flowing in"

const P = {
  minReserveSol: 13,
  maxReserveSol: 34,
  minAgeSlots: 60,
  maxAgeSlots: 1200,
  minGrowth: 0.22,
  maxGrowth: 0.65,
  minBuyers: 15,
  minBuys: 18,
  minNetSol: 3.0,
  minBuyShare: 0.55,
  nearHigh: 0.88,
  maxBuyerShare: 0.4,
  initialSol: 0.3,
  addSol: 0.1,
  addEverySlots: 60,
  addStep: 1.08,
  addMinRatio: 1.2,
  targetSol: 0.35,
  maxMain: 5,
  maxExposureSol: 2.0,
  stopRatio: 0.91,
  trailArm: 1.12,
  trailGiveBack: 0.92,
  takeProfit: 1.28,
  staleSlots: 300,
  maxHoldSlots: 400,
  cooldownSlots: 1500,
  maxEntriesPerMint: 1,
  buySlipBps: 1200,
  probeSol: 0.015,
  targetCoins: 24,
  paceHorizonSec: 19800, // reach the coin bar by about 5.5 hours in
};

interface Tick {
  slot: number;
  price: number;
}

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creator: boolean;
}

interface Tape {
  created: number | null;
  creator: string | null;
  ticks: Tick[];
  trades: TradeRec[];
  lastSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  openedSlot: number;
  investedSol: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peakValueSol: number;
  exiting: boolean;
  probe: boolean;
}

interface Sent {
  mint: Pubkey;
  side: 'buy' | 'sell';
  sol: number;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const sent = new Map<string, Sent>();
const roundTripCoins = new Set<Pubkey>();
const boughtCoins = new Set<Pubkey>();
let firstTs: number | null = null;
let nowTs: number | null = null;
let equityPeak = 10;
let probeMint: Pubkey | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, creator: null, ticks: [], trades: [], lastSlot: -1, entries: 0, cooldownUntil: -1 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** SOL a full sell would return at current reserves: constant-product out, curve fee off. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || vq <= 0 || tokens <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * (1 - CURVE_FEE)) / SOL;
}

function costSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  return pos ? Number(pos.cost_lamports) / SOL : 0;
}

interface Flow {
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  netSol: number;
  topBuyerShare: number;
  creatorSellSol: number;
}

function flowOf(t: Tape, now: number, span: number): Flow {
  const byBuyer = new Map<string, number>();
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let creatorSellSol = 0;
  for (const tr of t.trades) {
    if (tr.slot < now - span) continue;
    if (tr.buy) {
      buys++;
      buySol += tr.sol;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      if (tr.creator) creatorSellSol += tr.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    buys,
    buyers: byBuyer.size,
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    creatorSellSol,
  };
}

/** Price growth across the window and how close the price sits to the window high. */
function growthOf(t: Tape, now: number): { growth: number; nearHigh: number } | null {
  let startPrice = 0;
  let high = 0;
  let last = 0;
  for (const tick of t.ticks) {
    if (tick.slot < now - WINDOW) {
      startPrice = tick.price; // last tick before the window: the anchor
      continue;
    }
    if (startPrice === 0) startPrice = tick.price;
    if (tick.price > high) high = tick.price;
    last = tick.price;
  }
  if (startPrice <= 0 || high <= 0 || last <= 0) return null;
  return { growth: last / startPrice - 1, nearHigh: last / high };
}

function prune(t: Tape, now: number): void {
  const keepFrom = now - WINDOW - 120;
  if (t.ticks.length > 64) {
    let i = 0;
    while (i < t.ticks.length && t.ticks[i].slot < keepFrom) i++;
    if (i > 1) t.ticks.splice(0, i - 1); // keep one anchor tick before the window
  }
  if (t.trades.length > 64) {
    let i = 0;
    while (i < t.trades.length && t.trades[i].slot < keepFrom) i++;
    if (i > 0) t.trades.splice(0, i);
  }
}

function ingest(state: BotState, batch: Batch): Pubkey[] {
  const touched: Pubkey[] = [];
  const seen = new Set<Pubkey>();
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      if (firstTs === null) firstTs = ts;
      if (nowTs === null || ts > nowTs) nowTs = ts;
    }
    const t = tapeOf(e.mint);
    if (e.event === 'CreateEvent') {
      t.created = e.slot;
      t.creator = e.creator;
      t.lastSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      t.lastSlot = e.slot;
      if (t.creator === null) t.creator = e.creator;
      const price = priceOf(state, e.mint);
      if (price > 0) t.ticks.push({ slot: e.slot, price });
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / SOL,
        user: e.user,
        creator: e.user === e.creator,
      });
      prune(t, e.slot);
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
    }
  }
  for (const f of batch.fills) {
    const s = sent.get(f.client_id);
    if (s) sent.delete(f.client_id);
    if (f.status !== 'filled') {
      if (s && s.side === 'buy') {
        const h = held.get(f.mint);
        if (h && !state.positions.has(f.mint)) held.delete(f.mint);
        if (probeMint === f.mint) probeMint = null;
      }
      continue;
    }
    if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtCoins.add(f.mint);
    if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
    if (f.side === 'sell' && probeMint === f.mint) probeMint = null;
  }
  return touched;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += closeValueSol(state, mint);
  return eq;
}

function exposureSol(state: BotState): number {
  let x = 0;
  for (const mint of state.positions.keys()) x += costSol(state, mint);
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') x += Number(p.order.quote_lamports) / SOL;
  }
  return x;
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function sendBuy(state: BotState, orders: OrderInput[], mint: Pubkey, sol: number, probe: boolean): void {
  const lamports = BigInt(Math.floor(sol * SOL));
  if (lamports <= 0n) return;
  const id = state.clientId();
  sent.set(id, { mint, side: 'buy', sol, probe });
  orders.push({ side: 'buy', client_id: id, mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
}

function sendSellAll(state: BotState, orders: OrderInput[], mint: Pubkey): boolean {
  const pos = state.positions.get(mint);
  if (!pos || pos.token_amount === 0n) return false;
  const id = state.clientId();
  sent.set(id, { mint, side: 'sell', sol: 0, probe: false });
  orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
  return true;
}

/** Entry read for one curve; returns a ranking score, or null when the curve does not qualify. */
function entryScore(state: BotState, mint: Pubkey, now: number): number | null {
  const t = tapes.get(mint);
  const c = state.curves.get(mint);
  if (!t || !c || c.complete) return null;
  if (t.created === null) return null;
  const age = now - t.created;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return null;
  if (now < t.cooldownUntil || t.entries >= P.maxEntriesPerMint) return null;
  if (now - t.lastSlot > 30) return null;
  const rq = reserveSol(state, mint);
  if (rq < P.minReserveSol || rq > P.maxReserveSol) return null;
  const g = growthOf(t, now);
  if (!g || g.growth < P.minGrowth || g.growth > P.maxGrowth) return null;
  if (g.nearHigh < P.nearHigh) return null;
  const flow = flowOf(t, now, WINDOW);
  if (flow.buyers < P.minBuyers || flow.buys < P.minBuys) return null;
  if (flow.netSol < P.minNetSol) return null;
  const gross = flow.buySol + flow.sellSol;
  if (gross <= 0 || flow.buySol / gross < P.minBuyShare) return null;
  if (flow.topBuyerShare > P.maxBuyerShare) return null;
  if (flow.creatorSellSol > 0.05) return null;
  const recent = flowOf(t, now, RECENT);
  if (recent.netSol <= 0) return null;
  // Rank: capped growth, flow intensity against reserves, breadth of buyers.
  return Math.min(g.growth, 1.5) + flow.netSol / Math.max(rq, 1) + flow.buyers / 40;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const touched = ingest(state, batch);
  const orders: OrderInput[] = [];

  const equity = equitySol(state);
  if (equity > equityPeak) equityPeak = equity;
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

  // --- exits first: they free position slots and cash for everything else
  for (const [mint, h] of [...held.entries()]) {
    const pos = state.positions.get(mint);
    if (!pos) {
      if (!pendingSide(state, mint, 'buy')) held.delete(mint);
      continue;
    }
    if (h.exiting || pendingSide(state, mint, 'sell')) continue;
    const value = closeValueSol(state, mint);
    const cost = costSol(state, mint);
    if (value > h.peakValueSol) h.peakValueSol = value;
    if (h.probe) {
      if (sendSellAll(state, orders, mint)) h.exiting = true;
      continue;
    }
    const t = tapes.get(mint);
    const recent = t ? flowOf(t, now, 60) : null;
    const creatorDump = recent !== null && recent.creatorSellSol >= 0.3;
    const flowFade = recent !== null && recent.netSol < -Math.max(0.8, reserveSol(state, mint) * 0.08);
    const heldSlots = now - h.openedSlot;
    const ratio = cost > 0 ? value / cost : 1;
    const trailHit =
      cost > 0 && h.peakValueSol >= cost * P.trailArm && value <= h.peakValueSol * P.trailGiveBack;
    const exit =
      ratio <= P.stopRatio ||
      ratio >= P.takeProfit ||
      trailHit ||
      creatorDump ||
      flowFade ||
      reserveSol(state, mint) < 1.2 ||
      (heldSlots > P.staleSlots && ratio < 1.02) ||
      (heldSlots > P.maxHoldSlots && ratio < 1.2);
    if (exit && sendSellAll(state, orders, mint)) {
      h.exiting = true;
      if (t) t.cooldownUntil = now + P.cooldownSlots;
    }
  }

  const freeCash = Number(state.freeCashLamports()) / SOL;
  const exposure = exposureSol(state);
  const mainHeld = [...held.values()].filter((h) => !h.probe).length;

  // --- pyramid into confirmed strength, never into weakness
  if (drawdown < 0.28) {
    for (const [mint, h] of held.entries()) {
      if (h.probe || h.exiting) continue;
      if (!state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      if (now - h.lastAddSlot < P.addEverySlots) continue;
      const target = Math.min(P.targetSol, Math.max(0.8, reserveSol(state, mint) * 0.09));
      if (h.investedSol >= target) continue;
      const costNow = costSol(state, mint);
      if (costNow <= 0 || closeValueSol(state, mint) < costNow * P.addMinRatio) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || price < h.lastAddPrice * P.addStep) continue;
      const t = tapes.get(mint);
      if (!t || flowOf(t, now, RECENT).netSol <= 0) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const size = Math.min(P.addSol, cap * 0.95, target - h.investedSol, freeCash * 0.25);
      if (size < 0.01 || exposure + size > P.maxExposureSol) continue;
      sendBuy(state, orders, mint, size, false);
      h.investedSol += size;
      h.lastAddSlot = now;
      h.lastAddPrice = price;
    }
  }

  // --- fresh entries from curves that traded this batch, best score first
  if (mainHeld < P.maxMain && drawdown < 0.22 && equity > 7.5 && orders.length < 14) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      const score = entryScore(state, mint, now);
      if (score !== null) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slots = P.maxMain - mainHeld;
    const sizeScale = drawdown > 0.12 ? 0.5 : 1;
    for (const cand of candidates) {
      if (slots <= 0 || orders.length >= 14) break;
      const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const size = Math.min(P.initialSol * sizeScale, cap * 0.95, freeCash * 0.1);
      if (size < 0.01 || exposure + size > P.maxExposureSol) continue;
      const t = tapeOf(cand.mint);
      t.entries++;
      held.set(cand.mint, {
        openedSlot: now,
        investedSol: size,
        lastAddSlot: now,
        lastAddPrice: priceOf(state, cand.mint),
        peakValueSol: 0,
        exiting: false,
        probe: false,
      });
      sendBuy(state, orders, cand.mint, size, false);
      slots--;
    }
  }

  // --- pace probe: only when the round-trip coin bar is projected to be missed
  const elapsed = firstTs !== null && nowTs !== null ? nowTs - firstTs : 0;
  const projectedNeed = (P.targetCoins * Math.min(elapsed, P.paceHorizonSec)) / P.paceHorizonSec;
  const behindPace = elapsed > 600 && roundTripCoins.size + boughtCoins.size < projectedNeed;
  if (
    behindPace &&
    probeMint === null &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < 15 &&
    elapsed < 21000
  ) {
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      const rq = reserveSol(state, mint);
      if (rq < 8 || rq > 90) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < P.probeSol) continue;
      if (rq > bestRq || (rq === bestRq && best !== null && mint < best)) {
        best = mint;
        bestRq = rq;
      }
    }
    if (best !== null) {
      probeMint = best;
      held.set(best, {
        openedSlot: now,
        investedSol: P.probeSol,
        lastAddSlot: now,
        lastAddPrice: priceOf(state, best),
        peakValueSol: 0,
        exiting: false,
        probe: true,
      });
      sendBuy(state, orders, best, P.probeSol, true);
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });

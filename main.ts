// PUMP CONVEX — convex momentum paper bot for the pump.fun 6h replay (net PnL rank).
//
// Rank is net PnL in lamports on 10 SOL paper, not Sharpe: the payoff is a lottery, so this bot
// buys breadth of crowd-confirmed momentum, pyramids size into coins that prove themselves,
// takes layered partial profits, and lets a trailing exit preserve the tail of a runner.
// Per-mint loss is capped by a small first clip plus a hard stop; total exposure is capped so
// drawdown stays far inside the 50% guardrail. A pacing probe lane guarantees the
// >=20 round-tripped coins (>=0.01 SOL) guardrail even if momentum entries are scarce.
//
// Exactness: position value uses integer-lamport constant-product math on the virtual reserves
// (gross = vq*t/(vt+t), fee = ceil(gross*feeBps/10000) with the mint's own last fee bps, minus
// the tx fee). Determinism: no clock, no randomness, no environment; every iteration that can
// affect orders is over sorted keys or insertion-ordered batch order, so two executions emit
// byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (v6 final: v3 selective set + smaller TP fractions to preserve tail; broader/scaled variants were worse on dev) ----
const P = {
  // entry signal (rolling window over recorded trades)
  windowSlots: 30,
  minAgeSlots: 900, // skip bundled-launch dump zone
  maxAgeSlots: 30000,
  minRealSol: 8,
  maxRealSol: 45, // leave room to run before completion (~85 SOL real)
  minNetSol: 3.0, // net buy inflow in window
  minBuys: 5,
  minBuyers: 8, // crowd-confirmed, not one wallet
  maxBuyerShare: 0.45,
  maxSellShare: 0.3, // sell SOL / buy SOL in window
  minPriceUp: 0.15,
  maxPriceUp: 0.7,
  nearHigh: 0.96, // price vs window high
  // sizing / pyramiding
  initialSol: 0.03,
  addSol: 0.2,
  maxMintCostSol: 2.5,
  maxExposureSol: 5.0,
  addCooldownSlots: 60,
  strengthStep: 1.08, // add when price makes +3% over last add price
  dipLow: 0.85, // dip-add zone: 85%..95% of peak price, still above entry
  dipHigh: 0.95,
  buySlipBps: 800,
  // exits
  stopRatio: 0.85, // value < 78% of cost -> out
  trailArm: 1.3, // trailing stop arms at +25%
  trailKeep: 0.7, // exit if value falls to 68% of peak value
  tp1Ratio: 3.0, tp1Frac: 0.25,
  tp2Ratio: 6.0, tp2Frac: 0.25,
  maxHoldSlots: 900,
  holdIfUp: 1.15,
  fadeNetSol: -0.8, // window net outflow that forces exit off the peak
  rideRealSol: 75, // near completion: only the stop applies
  cooldownSlots: 1500,
  maxEntriesPerMint: 1,
  // guardrail probes
  probeSol: 0.02,
  probeTargetCoins: 26,
  probePaceSlots: 36000, // reach target by ~4h of slots
};

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface MintInfo {
  createdSlot: number | null;
  trades: Trade[];
  feeBps: bigint;
  lastPrice: number;
  entries: number;
  cooldownUntil: number;
}
interface Hold {
  peakValue: number; // lamports, as number (exact enough for ratios; fills are exact)
  peakPrice: number;
  entrySlot: number;
  lastAddSlot: number;
  lastAddPrice: number;
  tpStage: number;
  probe: boolean;
  exiting: boolean;
}

const mints = new Map<string, MintInfo>();
const holds = new Map<string, Hold>();
const probeMints = new Set<string>();
const boughtAtLeastMin = new Set<string>(); // buys >= 0.01 SOL filled
const roundTripped = new Set<string>();
let firstSlot = -1;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { createdSlot: null, trades: [], feeBps: 125n, lastPrice: 0, entries: 0, cooldownUntil: 0 };
    mints.set(mint, m);
  }
  return m;
}

/** Exact net lamports a sell of `tokens` returns at current reserves (integer math). */
function sellValueLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n || c.virtual_token_reserves <= 0n) return 0n;
  const gross = (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  const feeBps = info(mint).feeBps;
  const fee = (gross * feeBps + 9999n) / 10000n; // ceil, as the curve charges
  const net = gross - fee - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

interface Signal { score: number; net: number }
function signal(state: BotState, mint: string, slot: number): Signal | null {
  const m = info(mint);
  const c = state.curves.get(mint);
  if (!c || c.complete || m.createdSlot === null) return null;
  const age = slot - m.createdSlot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return null;
  const rq = Number(c.real_quote_reserves) / SOL;
  if (rq < P.minRealSol || rq > P.maxRealSol) return null;
  const from = slot - P.windowSlots;
  let buySol = 0, sellSol = 0, buys = 0, netNew = 0, netOld = 0, high = 0, startPrice = 0;
  const buyers = new Map<string, number>();
  for (const t of m.trades) {
    if (t.slot < from) { startPrice = t.price; continue; }
    if (startPrice === 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    if (t.slot >= slot - P.windowSlots / 2) netNew += signed; else netOld += signed;
    if (t.buy) { buySol += t.sol; buys++; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
    else sellSol += t.sol;
  }
  const net = buySol - sellSol;
  if (net < P.minNetSol || buys < P.minBuys || buyers.size < P.minBuyers) return null;
  if (buySol <= 0 || sellSol / buySol > P.maxSellShare) return null;
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  if (topBuyer / buySol > P.maxBuyerShare) return null;
  if (netOld > 0 && netNew < netOld) return null; // accelerating inflow
  const price = m.lastPrice;
  if (price <= 0 || startPrice <= 0 || high <= 0) return null;
  const up = price / startPrice - 1;
  if (up < P.minPriceUp || up > P.maxPriceUp) return null;
  if (price < high * P.nearHigh) return null;
  // Score: inflow intensity + crowd breadth + trend, tempered by how far it already ran.
  const score = net * (1 + buyers.size / 10) * (1 + Math.min(up, 0.8)) / (1 + rq / 40);
  return { score, net };
}

function windowNet(mint: string, slot: number): number {
  let net = 0;
  for (const t of info(mint).trades) if (t.slot >= slot - P.windowSlots) net += t.buy ? t.sol : -t.sol;
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- ingest events into per-mint tapes ---
    const tradedNow: string[] = [];
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        const fb = BigInt(e.creator_fee_bps || '0');
        if (fb > 0n) m.feeBps = 95n + fb;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves), vq = Number(e.virtual_quote_reserves);
        const price = vt > 0 ? vq / vt : 0;
        m.lastPrice = price;
        const fb = BigInt(e.fee_basis_points || '0') + BigInt(e.creator_fee_basis_points || '0');
        if (fb > 0n) m.feeBps = fb;
        m.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.quote_amount || e.sol_amount) / SOL, user: e.user, price });
        if (m.trades.length > 400) m.trades.splice(0, m.trades.length - 400);
        tradedNow.push(e.mint);
      }
    }
    // --- ingest fills: round-trip bookkeeping + hold lifecycle ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtAtLeastMin.add(f.mint);
      if (f.side === 'sell' && boughtAtLeastMin.has(f.mint)) roundTripped.add(f.mint);
    }
    // prune holds that are gone; register holds that appeared (our buys landing)
    for (const mint of [...holds.keys()]) if (!state.positions.has(mint)) holds.delete(mint);
    for (const mint of state.positions.keys()) {
      if (!holds.has(mint)) {
        holds.set(mint, {
          peakValue: 0, peakPrice: info(mint).lastPrice, entrySlot: slot,
          lastAddSlot: slot, lastAddPrice: info(mint).lastPrice, tpStage: 0,
          probe: probeMints.has(mint), exiting: false,
        });
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first (free slots/cash), sorted for determinism ---
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint)!;
      const h = holds.get(mint)!;
      const c = state.curves.get(mint);
      if (!c || c.complete || pendingMints.has(mint)) continue;
      const value = Number(sellValueLamports(state, mint, pos.token_amount));
      const cost = Number(pos.cost_lamports);
      if (value > h.peakValue) h.peakValue = value;
      const price = info(mint).lastPrice;
      if (price > h.peakPrice) h.peakPrice = price;
      const rq = Number(c.real_quote_reserves) / SOL;
      const riding = rq >= P.rideRealSol;

      let sellFrac = 0;
      if (h.probe) sellFrac = 1;
      else if (value < cost * P.stopRatio) sellFrac = 1;
      else if (!riding && h.peakValue >= cost * P.trailArm && value < h.peakValue * P.trailKeep) sellFrac = 1;
      else if (!riding && windowNet(mint, slot) < P.fadeNetSol && value < h.peakValue * 0.85) sellFrac = 1;
      else if (!riding && slot - h.entrySlot > P.maxHoldSlots && value < cost * P.holdIfUp) sellFrac = 1;
      else if (h.tpStage === 0 && value >= cost * P.tp1Ratio) { sellFrac = P.tp1Frac; h.tpStage = 1; }
      else if (h.tpStage === 1 && value >= cost * P.tp2Ratio) { sellFrac = P.tp2Frac; h.tpStage = 2; }

      if (sellFrac > 0) {
        let tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens <= 0n) tokens = pos.token_amount;
        if (free < tx) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
        free -= tx;
        pendingMints.add(mint);
        if (sellFrac >= 1) {
          h.exiting = true;
          info(mint).cooldownUntil = slot + P.cooldownSlots;
        }
      }
    }

    // --- exposure accounting ---
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
    for (const p of state.pending.values()) if (p.order.side === 'buy') exposure += Number(p.order.quote_lamports) / SOL;
    // equity brake: below 8.5 SOL marked equity, no new risk (probes only) — drawdown guardrail
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) equity += Number(sellValueLamports(state, mint, pos.token_amount)) / SOL;
    const riskOn = equity >= 8.5;

    // --- pyramid adds on proven winners (strength breakout or shallow dip) ---
    for (const mint of [...state.positions.keys()].sort()) {
      if (!riskOn || orders.length >= maxOrders) break;
      const pos = state.positions.get(mint)!;
      const h = holds.get(mint)!;
      if (h.probe || h.exiting || pendingMints.has(mint)) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= P.maxMintCostSol || exposure >= P.maxExposureSol) continue;
      if (slot - h.lastAddSlot < P.addCooldownSlots) continue;
      const value = Number(sellValueLamports(state, mint, pos.token_amount));
      const cost = Number(pos.cost_lamports);
      if (value < cost * 1.3) continue; // only add to proven winners (+30%)
      const price = info(mint).lastPrice;
      const strength = h.lastAddPrice > 0 && price >= h.lastAddPrice * P.strengthStep;
      const dip = h.peakPrice > 0 && price >= h.peakPrice * P.dipLow && price <= h.peakPrice * P.dipHigh
        && windowNet(mint, slot) >= 0;
      if (!strength && !dip) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.round(Math.min(P.addSol, P.maxMintCostSol - costSol, P.maxExposureSol - exposure) * SOL));
      if (amount > cap) amount = cap;
      if (amount < 20_000_000n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      exposure += Number(amount) / SOL;
      h.lastAddSlot = slot;
      h.lastAddPrice = price;
      pendingMints.add(mint);
    }

    // --- new entries: best crowd-confirmed momentum among coins traded this batch ---
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // count exits sent this batch as freeing a slot only next batch (conservative)
    if (riskOn && slotsFree > 0 && exposure < P.maxExposureSol) {
      const seen = new Set<string>();
      const cands: { mint: string; score: number }[] = [];
      for (const mint of tradedNow) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const m = info(mint);
        if (m.entries >= P.maxEntriesPerMint || slot < m.cooldownUntil) continue;
        const s = signal(state, mint, slot);
        if (s) cands.push({ mint, score: s.score });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(cand.mint);
        let amount = BigInt(Math.round(P.initialSol * SOL));
        if (amount > cap) amount = cap;
        if (amount < 20_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        free -= amount + tx;
        exposure += Number(amount) / SOL;
        slotsFree -= 1;
        info(cand.mint).entries += 1;
        pendingMints.add(cand.mint);
      }
    }

    // --- guardrail probes: pace to >=26 round-tripped coins ---
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(P.probeTargetCoins, Math.floor((elapsed / P.probePaceSlots) * P.probeTargetCoins) + 2);
    const covered = roundTripped.size + state.positions.size;
    if (covered < paceTarget && slotsFree > 0 && orders.length < maxOrders) {
      const seen = new Set<string>();
      for (const mint of tradedNow) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const rq = Number(c.real_quote_reserves) / SOL;
        if (rq < 5 || rq > 80) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.round(P.probeSol * SOL));
        if (amount > cap) amount = cap;
        if (amount < 12_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10000 });
        free -= amount + tx;
        probeMints.add(mint);
        holds.set(mint, {
          peakValue: 0, peakPrice: info(mint).lastPrice, entrySlot: slot,
          lastAddSlot: slot, lastAddPrice: info(mint).lastPrice, tpStage: 0,
          probe: true, exiting: false,
        });
        break; // one probe at a time
      }
    }

    return orders;
  },
});

// Estuary Gate — quality-gated churn for the pump.fun paper sprint.
// Winners raise their own ceiling: a mint earns a bigger cap only after it
// banks a harvest. Stalled slots rotate out fast, harvest clips bank 40%,
// deeper-dip adds reload proven trends, seasoned buyers gate every entry.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const P = {
  reserveLo: 4,          // SOL real reserve floor for entry
  reserveHi: 55,         // SOL real reserve ceiling for entry
  growthLo: 0.15,        // min reserve growth over lookback
  growthHi: 0.70,        // max reserve growth over lookback (blow-off guard)
  lookback: 320,         // slots for growth measurement
  minBuyers: 5,          // distinct recent buyers (seasoned-buyer gate)
  buyShare: 0.60,        // min buy share of recent volume
  sellerCap: 0.30,       // max sell share of recent volume
  probeSol: 0.30,        // first clip size
  baseCapSol: 0.65,      // per-mint cost cap before any harvest
  earnedCapSol: 3.0,     // per-mint cap ceiling after harvests
  harvestAt: 0.35,       // first harvest trigger (value/cost - 1)
  harvestFrac: 0.40,     // fraction banked at first harvest
  harvest2At: 0.95,      // second clip trigger
  harvest2Frac: 0.40,    // fraction of remainder banked at second clip
  trail: 0.18,           // trailing exit from peak value
  hardStop: 0.14,        // hard stop below cost
  shockDrop: 0.14,       // reserve shock exit from peak reserve
  stallSlots: 260,       // stall rotation horizon
  stallMove: 0.03,       // max value move that still counts as stalled
  timeExit: 650,         // max hold in slots
  dipAddLo: 0.04,        // deeper-dip add band, low edge vs peak reserve
  dipAddHi: 0.10,        // deeper-dip add band, high edge
  addSol: 0.25,          // add clip size
  maxWaves: 2,           // re-entry waves per mint
  cooldown: 80,          // slots between waves
  mintBudget: 35,        // distinct mints we will ever probe
  probeGap: 10,          // min slots between new probes
  orderGap: 8,           // min slots between orders on one mint
  completeDoor: 80,      // SOL reserve where we take the completer door
};

interface MintTrack {
  creator: string;
  samples: { slot: number; reserve: number }[];
  buyers: Map<string, number>;
  buyVol: number;
  sellVol: number;
  volSlot: number;
  peakReserve: number;
  lastTradeSlot: number;
  waves: number;
  lastExitSlot: number;
  banked: number;
  shocks: number;
}

interface HeldTrack {
  entrySlot: number;
  entryReserve: number;
  peakValue: number;
  peakReserve: number;
  harvested: number;
  lastOrderSlot: number;
  stallBaseValue: number;
  stallBaseSlot: number;
}

const tracks = new Map<string, MintTrack>();
const held = new Map<string, HeldTrack>();
const creatorStrikes = new Map<string, number>();
const probedMints = new Set<string>();
let lastProbeSlot = -1000;
let peakEquity = 10;
let ordersSent = 0;

function sol(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

function trackFor(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      creator: '', samples: [], buyers: new Map(), buyVol: 0, sellVol: 0,
      volSlot: 0, peakReserve: 0, lastTradeSlot: -1, waves: 0,
      lastExitSlot: -100000, banked: 0, shocks: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

function positionValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return (Number(pos.token_amount) * price) / 1e9;
}

function equity(state: BotState): number {
  let total = sol(state.cash);
  for (const mint of state.positions.keys()) total += positionValue(state, mint);
  return total;
}

function growthOver(t: MintTrack, slot: number, reserve: number): number | null {
  let base: number | null = null;
  for (const s of t.samples) {
    if (s.slot <= slot - P.lookback) base = s.reserve;
    else break;
  }
  if (base === null || base <= 0) return null;
  return reserve / base - 1;
}

function recentBuyers(t: MintTrack, slot: number): number {
  let n = 0;
  for (const seen of t.buyers.values()) if (slot - seen <= 400) n++;
  return n;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint);
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint);
      if (!t.creator) t.creator = e.creator;
      const reserve = Number(BigInt(e.real_quote_reserves)) / 1e9;
      t.samples.push({ slot: e.slot, reserve });
      while (t.samples.length > 2 && t.samples[0].slot < e.slot - 900) t.samples.shift();
      if (reserve > t.peakReserve) t.peakReserve = reserve;
      t.lastTradeSlot = e.slot;
      const amount = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.slot - t.volSlot > 300) { t.buyVol = 0; t.sellVol = 0; t.volSlot = e.slot; }
      if (e.is_buy) { t.buyVol += amount; t.buyers.set(e.user, e.slot); }
      else t.sellVol += amount;
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const t = trackFor(f.mint);
    if (f.side === 'sell') {
      t.banked += sol(BigInt(f.quote_lamports));
      if (!state.positions.has(f.mint)) {
        t.lastExitSlot = batch.slot;
        held.delete(f.mint);
      }
    }
  }
  return touched;
}

function sizeScale(state: BotState): number {
  const eq = equity(state);
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  if (dd > 0.14) return 0.35;
  if (dd > 0.08) return 0.6;
  return 1;
}

function exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let h = held.get(mint);
    const reserve = sol(curve.real_quote_reserves);
    const value = positionValue(state, mint);
    const cost = sol(pos.cost_lamports);
    if (!h) {
      h = {
        entrySlot: batch.slot, entryReserve: reserve, peakValue: value,
        peakReserve: reserve, harvested: 0, lastOrderSlot: -100,
        stallBaseValue: value, stallBaseSlot: batch.slot,
      };
      held.set(mint, h);
    }
    if (value > h.peakValue) h.peakValue = value;
    if (reserve > h.peakReserve) h.peakReserve = reserve;
    if (batch.slot - h.lastOrderSlot < P.orderGap) continue;
    const gain = cost > 0 ? value / cost - 1 : 0;
    const sell = (frac: number) => {
      const tokens = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (tokens <= 0n) return;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 900 });
      h!.lastOrderSlot = batch.slot;
      ordersSent++;
    };
    if (reserve >= P.completeDoor) { sell(1); continue; }
    if (h.peakReserve > 0 && reserve < h.peakReserve * (1 - P.shockDrop) && gain < 0.2) {
      const t = trackFor(mint);
      t.shocks++;
      if (t.creator) creatorStrikes.set(t.creator, (creatorStrikes.get(t.creator) ?? 0) + 1);
      sell(1); continue;
    }
    if (gain <= -P.hardStop) { sell(1); continue; }
    if (h.harvested === 0 && gain >= P.harvestAt) {
      sell(P.harvestFrac); h.harvested = 1; continue;
    }
    if (h.harvested === 1 && gain >= P.harvest2At) {
      sell(P.harvest2Frac); h.harvested = 2; continue;
    }
    if (h.harvested >= 1 && h.peakValue > 0 && value < h.peakValue * (1 - P.trail)) {
      sell(1); continue;
    }
    if (batch.slot - h.stallBaseSlot >= P.stallSlots) {
      const move = h.stallBaseValue > 0 ? Math.abs(value / h.stallBaseValue - 1) : 0;
      if (move < P.stallMove && gain < 0.25) { sell(1); continue; }
      h.stallBaseValue = value;
      h.stallBaseSlot = batch.slot;
    }
    if (batch.slot - h.entrySlot >= P.timeExit) { sell(1); continue; }
  }
}

function adds(state: BotState, batch: Batch, orders: OrderInput[], scale: number): void {
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const curve = state.curves.get(mint);
    if (!h || !curve || curve.complete) continue;
    if (batch.slot - h.lastOrderSlot < P.orderGap) continue;
    const t = trackFor(mint);
    const reserve = sol(curve.real_quote_reserves);
    const cost = sol(pos.cost_lamports);
    const cap = Math.min(P.earnedCapSol, P.baseCapSol + t.banked * 1.5);
    if (cost >= cap) continue;
    const dip = h.peakReserve > 0 ? 1 - reserve / h.peakReserve : 0;
    const trendIntact = reserve >= h.entryReserve * 0.98;
    const buyers = recentBuyers(t, batch.slot);
    const totalVol = t.buyVol + t.sellVol;
    const buyShare = totalVol > 0 ? t.buyVol / totalVol : 0;
    const dipAdd = dip >= P.dipAddLo && dip <= P.dipAddHi && trendIntact && buyers >= P.minBuyers && buyShare >= P.buyShare;
    const momentumAdd = reserve >= h.peakReserve * 0.995 && h.harvested >= 1 && buyers >= P.minBuyers;
    if (!dipAdd && !momentumAdd) continue;
    const maxBuy = sol(state.maxBuyLamports(mint));
    const want = Math.min(P.addSol * scale, cap - cost, maxBuy * 0.95);
    if (want < 0.02) continue;
    if (sol(state.freeCashLamports()) < want + 0.05) continue;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.round(want * 1e9)),
      max_slippage_bps: 700,
    });
    h.lastOrderSlot = batch.slot;
    ordersSent++;
  }
}

function entries(state: BotState, batch: Batch, touched: Set<string>, orders: OrderInput[], scale: number): void {
  if (batch.slot - lastProbeSlot < P.probeGap) return;
  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  const candidates: { mint: string; score: number }[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const t = trackFor(mint);
    if (t.creator && (creatorStrikes.get(t.creator) ?? 0) >= 2) continue;
    if (t.waves >= P.maxWaves) continue;
    if (batch.slot - t.lastExitSlot < P.cooldown) continue;
    if (!probedMints.has(mint) && probedMints.size >= P.mintBudget) continue;
    const reserve = sol(curve.real_quote_reserves);
    if (reserve < P.reserveLo || reserve > P.reserveHi) continue;
    const growth = growthOver(t, batch.slot, reserve);
    if (growth === null || growth < P.growthLo || growth > P.growthHi) continue;
    const buyers = recentBuyers(t, batch.slot);
    if (buyers < P.minBuyers) continue;
    const totalVol = t.buyVol + t.sellVol;
    if (totalVol <= 0) continue;
    const buyShare = t.buyVol / totalVol;
    if (buyShare < P.buyShare) continue;
    if (t.sellVol / totalVol > P.sellerCap) continue;
    const score = growth * buyers * buyShare;
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    if (committed >= maxOpen) break;
    if (orders.length >= 8) break;
    const maxBuy = sol(state.maxBuyLamports(c.mint));
    const want = Math.min(P.probeSol * scale, maxBuy * 0.95);
    if (want < 0.02) continue;
    if (sol(state.freeCashLamports()) < want + 0.05) break;
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: BigInt(Math.round(want * 1e9)),
      max_slippage_bps: 700,
    });
    const t = trackFor(c.mint);
    t.waves++;
    probedMints.add(c.mint);
    committed++;
    lastProbeSlot = batch.slot;
    ordersSent++;
    break;
  }
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(state, batch);
    const orders: OrderInput[] = [];
    const scale = sizeScale(state);
    exits(state, batch, orders);
    if (orders.length < 8) adds(state, batch, orders, scale);
    if (orders.length < 8) entries(state, batch, touched, orders, scale);
    return orders.slice(0, 10);
  },
});

export { P, LAMPORTS_PER_SOL };

// Clean Pump.fun 6H paper trading: buy established-coin dips, bank the
// bounce, keep a trailing stub for the rare second leg.
//
// Why dips and not momentum: on the dev window, chasing a 3-minute trend
// on a bonding curve is systematically exit liquidity (forward returns
// after trend entries are deeply negative at every horizon), while a
// 25-60% drawdown on a coin that still holds >=12 SOL of real reserve,
// with buy flow already back above 55% and the last minute recovering,
// bounces often enough to clear the ~2.5% round-trip curve fees. That
// asymmetry is structural: the curve makes late momentum buyers pay the
// people who arrived first, and makes dip buyers on still-liquid coins
// the counterparty of forced sellers. Parameters below are round,
// structural choices around that shape, not fitted to single coins.
//
// Deterministic: no clock, no randomness, no network, no environment.
// All time comes from event timestamps inside the replay.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- risk / sizing constants ----
const MIN_BUY_SOL = 0.02; // guardrail counts round trips from 0.01 SOL; buffer above it
const MAX_EXPOSURE_FRAC = 0.62; // of marked equity; the prize bar is beating cash
const CASH_FLOOR_SOL = 0.4;
const HARD_STOP = -0.13; // dip entries that keep falling are not dips
const BANK_GAIN = 0.22; // sell most of the position into the bounce
const BANK_FRAC_NUM = 3n, BANK_FRAC_DEN = 5n;
const FULL_TAKE = 0.9;
const STALE_SEC = 35 * 60;
const QUIET_SEC = 240;
const COOLDOWN_SEC = 20 * 60;
const MAX_ENTRIES_PER_MINT = 2;
const GUARDRAIL_TARGET = 28; // counted round trips aimed for (bar is 20)

interface TradeMark { ts: number; buy: boolean; sol: number; user: string }
interface PriceMark { ts: number; price: number; reserveSol: number }

interface Coin {
  mint: string;
  firstTs: number;
  lastTs: number;
  creator: string | null;
  trades: TradeMark[];
  prices: PriceMark[];
  peakPrice: number;
  entries: number;
  cooldownUntil: number;
  boughtSolTotal: number;
  counted: boolean;
  probe: boolean;
}

interface Held {
  peakGain: number;
  peakReserveSol: number;
  enteredTs: number;
  banked: boolean;
  targetSol: number;
  probe: boolean;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export class PumpRotation {
  private coins = new Map<string, Coin>();
  private creatorLaunches = new Map<string, number>();
  private held = new Map<string, Held>();
  private startTs: number | null = null;
  private nowTs = 0;
  private peakEquitySol = 0;
  private ddLatch = 0;

  // ---------- observation ----------
  private coin(mint: string, ts: number): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, firstTs: ts, lastTs: ts, creator: null, trades: [], prices: [],
        peakPrice: 0, entries: 0, cooldownUntil: 0, boughtSolTotal: 0,
        counted: false, probe: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private observe(batch: Batch): string[] {
    const touched: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (this.startTs === null) this.startTs = ts;
      if (ts > this.nowTs) this.nowTs = ts;
      const c = this.coin(e.mint, ts);
      if (ts > c.lastTs) c.lastTs = ts;
      if (!seen.has(e.mint)) { seen.add(e.mint); touched.push(e.mint); }
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        this.creatorLaunches.set(e.creator, (this.creatorLaunches.get(e.creator) ?? 0) + 1);
      } else if (e.event === 'TradeEvent') {
        c.trades.push({
          ts, buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount || e.sol_amount)) / SOL,
          user: e.user,
        });
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          const price = Number(BigInt(e.virtual_quote_reserves)) / vt;
          const reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
          const last = c.prices[c.prices.length - 1];
          if (!last || ts > last.ts) c.prices.push({ ts, price, reserveSol });
          else { last.price = price; last.reserveSol = reserveSol; }
          if (price > c.peakPrice) c.peakPrice = price;
        }
        if (c.trades.length > 900) {
          const cutoff = ts - 35 * 60;
          let drop = 0;
          while (drop < c.trades.length && c.trades[drop].ts < cutoff) drop++;
          if (drop > 0) c.trades.splice(0, drop);
          let pdrop = 0;
          while (pdrop < c.prices.length - 2 && c.prices[pdrop].ts < cutoff) pdrop++;
          if (pdrop > 0) c.prices.splice(0, pdrop);
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      const c = this.coins.get(f.mint);
      if (c) c.boughtSolTotal += Number(BigInt(f.quote_lamports)) / SOL;
    }
    return touched;
  }

  // ---------- features ----------
  private priceAgo(c: Coin, sec: number): number | null {
    const target = this.nowTs - sec;
    let lo = 0, hi = c.prices.length - 1, ans: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (c.prices[mid].ts <= target) { ans = c.prices[mid].price; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  private flow(c: Coin, sec: number) {
    const from = this.nowTs - sec;
    let buys = 0, sells = 0, buySol = 0, sellSol = 0, biggestBuy = 0;
    const buyers = new Set<string>();
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const t = c.trades[i];
      if (t.ts < from) break;
      if (t.buy) { buys++; buySol += t.sol; buyers.add(t.user); if (t.sol > biggestBuy) biggestBuy = t.sol; }
      else { sells++; sellSol += t.sol; }
    }
    return { buys, sells, buySol, sellSol, buyers: buyers.size, biggestBuy };
  }

  private curvePrice(state: BotState, mint: string): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return null;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  private reserveSol(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / SOL : 0;
  }

  // ---------- dip scoring ----------
  // mode 0 = full dip, 1 = relaxed probe dip, 2 = urgent guardrail probe
  private score(state: BotState, c: Coin, mode: number): number | null {
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) return null;
    const reserve = this.reserveSol(state, c.mint);
    const minReserve = mode === 0 ? 12 : mode === 1 ? 5 : 3;
    if (reserve < minReserve || reserve > 88) return null;
    if (this.nowTs - c.firstTs < 120) return null;
    if (this.nowTs < c.cooldownUntil) return null;
    if (c.entries >= MAX_ENTRIES_PER_MINT) return null;
    if (c.creator && (this.creatorLaunches.get(c.creator) ?? 0) > 6) return null;

    const price = this.curvePrice(state, c.mint);
    if (price === null || c.peakPrice <= 0) return null;
    const draw = price / c.peakPrice - 1;
    const drawLo = mode === 0 ? -0.62 : -0.70;
    const drawHi = mode === 0 ? -0.24 : mode === 1 ? -0.14 : -0.08;
    if (draw < drawLo || draw > drawHi) return null; // a dip, not a corpse, not a chase

    const w = this.flow(c, 180);
    const total = w.buySol + w.sellSol;
    if (total <= 0 || w.buys + w.sells < (mode === 0 ? 10 : 6)) return null;
    const buyShare = w.buySol / total;
    if (buyShare < (mode === 0 ? 0.55 : 0.52)) return null; // flow already back
    if (w.buyers < (mode === 0 ? 5 : 3)) return null;
    if (w.buySol > 0 && w.biggestBuy / w.buySol > 0.6) return null;

    const p60 = this.priceAgo(c, 60);
    if (p60 === null || p60 <= 0) return null;
    const rec60 = price / p60 - 1;
    if (rec60 < (mode === 0 ? 0.02 : 0.0)) return null; // bounce started, not catching the knife
    if (rec60 > 0.45) return null; // already bounced without us

    let s = 0;
    s += 0.30 * clamp((-draw - 0.2) / 0.35, 0, 1); // deeper established dip, more room
    s += 0.25 * clamp((buyShare - 0.5) / 0.3, 0, 1);
    s += 0.20 * clamp(Math.log10(1 + reserve) / 1.8, 0, 1);
    s += 0.15 * clamp(w.buyers / 20, 0, 1);
    s += 0.10 * clamp(rec60 / 0.1, 0, 1);
    return s;
  }

  // ---------- equity / drawdown brake ----------
  private equitySol(state: BotState): number {
    let eq = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const price = this.curvePrice(state, mint);
      if (price !== null) eq += (Number(pos.token_amount) * price) / SOL * 0.96;
    }
    return eq;
  }

  private sizeScale(state: BotState): number {
    const eq = this.equitySol(state);
    if (eq > this.peakEquitySol) { this.peakEquitySol = eq; this.ddLatch = 0; }
    if (this.peakEquitySol <= 0) return 1;
    const dd = 1 - eq / this.peakEquitySol;
    if (dd > 0.25) this.ddLatch = Math.max(this.ddLatch, 3);
    else if (dd > 0.16) this.ddLatch = Math.max(this.ddLatch, 2);
    else if (dd > 0.09) this.ddLatch = Math.max(this.ddLatch, 1);
    return [1, 0.55, 0.3, 0][this.ddLatch];
  }

  private countedRoundTrips(): number {
    let n = 0;
    for (const c of this.coins.values()) if (c.counted) n++;
    return n;
  }

  // ---------- main decision ----------
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = this.observe(batch);
    const orders: OrderInput[] = [];
    const scale = this.sizeScale(state);
    const eq = this.equitySol(state);

    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) {
        const c = this.coins.get(mint);
        if (c) {
          if (c.boughtSolTotal >= 0.01) c.counted = true;
          c.cooldownUntil = this.nowTs + COOLDOWN_SEC;
          c.probe = false;
        }
        this.held.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuySol = new Map<string, number>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuySol.set(p.order.mint, (pendingBuySol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / SOL);
    }

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      const c = this.coins.get(mint);
      const price = this.curvePrice(state, mint);
      if (!c || price === null || pendingSell.has(mint)) continue;
      let held = this.held.get(mint);
      if (!held) {
        held = { peakGain: 0, peakReserveSol: 0, enteredTs: this.nowTs, banked: false, targetSol: 0, probe: c.probe };
        this.held.set(mint, held);
      }
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
      const gain = avgCost > 0 ? price / avgCost - 1 : 0;
      if (gain > held.peakGain) held.peakGain = gain;
      const reserve = this.reserveSol(state, mint);
      if (reserve > held.peakReserveSol) held.peakReserveSol = reserve;
      const heldSec = this.nowTs - held.enteredTs;
      const w60 = this.flow(c, 60);
      const flow60 = w60.buySol + w60.sellSol;
      const sellShare60 = flow60 > 0 ? w60.sellSol / flow60 : 0;

      let exit = false;
      if (gain <= HARD_STOP) exit = true;
      else if (gain >= FULL_TAKE) exit = true;
      else if (held.banked && held.peakGain >= 0.35 && gain <= (1 + held.peakGain) * 0.72 - 1) exit = true;
      else if (!held.banked && held.peakGain >= 0.18 && gain <= 0.02) exit = true; // bounce failed
      else if (held.peakReserveSol > 0 && reserve < held.peakReserveSol * 0.6 && gain < 0.15) exit = true;
      else if (sellShare60 > 0.72 && flow60 > 0.6 && gain < 0.1) exit = true;
      else if (held.probe && (gain >= 0.06 || gain <= -0.08 || heldSec > 8 * 60)) exit = true;
      else if (heldSec > STALE_SEC && gain < 0.08) exit = true;
      else if (this.nowTs - c.lastTs > QUIET_SEC && gain < 0.15 && heldSec > 300) exit = true;

      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
      } else if (!held.banked && !held.probe && gain >= BANK_GAIN && pos.token_amount > 1000n) {
        held.banked = true;
        orders.push({
          side: 'sell', mint,
          token_amount: (pos.token_amount * BANK_FRAC_NUM) / BANK_FRAC_DEN,
          max_slippage_bps: 2000,
        });
      }
    }

    // ---- guardrail pacing ----
    const elapsedH = this.startTs === null ? 0 : (this.nowTs - this.startTs) / 3600;
    const counted = this.countedRoundTrips();
    let inFlight = 0;
    for (const c of this.coins.values()) {
      if (!c.counted && (state.positions.has(c.mint) || pendingBuySol.has(c.mint))) inFlight++;
    }
    const paceTarget = GUARDRAIL_TARGET * Math.min(1, elapsedH / 5);
    const probeMode = counted + inFlight < paceTarget && elapsedH > 1.5;
    const urgentProbe = counted + inFlight < 20 && elapsedH > 4;

    // ---- entries ----
    let exposureSol = 0;
    for (const [mint, pos] of state.positions) {
      const price = this.curvePrice(state, mint);
      if (price !== null) exposureSol += (Number(pos.token_amount) * price) / SOL;
    }
    for (const v of pendingBuySol.values()) exposureSol += v;
    let freeCash = Number(state.freeCashLamports()) / SOL - CASH_FLOOR_SOL - orders.length * 0.0002;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();

    const candidates: { c: Coin; score: number; probe: boolean }[] = [];
    for (const mint of touched) {
      const c = this.coins.get(mint);
      if (!c || state.positions.has(mint) || pendingBuySol.has(mint)) continue;
      const full = this.score(state, c, 0);
      if (full !== null) { candidates.push({ c, score: full, probe: false }); continue; }
      if (probeMode) {
        const relaxed = this.score(state, c, urgentProbe ? 2 : 1);
        if (relaxed !== null) candidates.push({ c, score: relaxed * 0.7, probe: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || slotsLeft <= 0) break;
      if (!cand.probe && cand.score < 0.38) break;
      if (scale === 0 && !urgentProbe) break;
      const capSol = Number(state.maxBuyLamports(cand.c.mint)) / SOL * 0.85;
      if (capSol < MIN_BUY_SOL) continue;
      const reserve = this.reserveSol(state, cand.c.mint);
      let target = cand.probe ? 0.07 : (0.55 + 1.05 * cand.score) * clamp(reserve / 28, 0.5, 1.1);
      target *= Math.max(scale, urgentProbe ? 0.3 : 0);
      target = clamp(target, MIN_BUY_SOL, 1.6);
      const spend = Math.min(capSol, target, freeCash, eq * MAX_EXPOSURE_FRAC - exposureSol);
      if (spend < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy', mint: cand.c.mint,
        quote_lamports: BigInt(Math.floor(spend * SOL)),
        max_slippage_bps: 1000,
      });
      cand.c.entries += 1;
      cand.c.probe = cand.probe;
      this.held.set(cand.c.mint, {
        peakGain: 0, peakReserveSol: reserve, enteredTs: this.nowTs,
        banked: false, targetSol: target, probe: cand.probe,
      });
      exposureSol += spend;
      freeCash -= spend + 0.0002;
      slotsLeft -= 1;
    }

    // ---- build tranches toward target while the dip thesis holds ----
    if (scale > 0) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (pendingSell.has(mint) || pendingBuySol.has(mint)) continue;
        const held = this.held.get(mint);
        const c = this.coins.get(mint);
        if (!held || !c || held.probe || held.targetSol <= 0 || held.banked) continue;
        const spent = Number(pos.cost_lamports) / SOL;
        if (spent >= held.targetSol * 0.98) continue;
        const price = this.curvePrice(state, mint);
        const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
        if (price === null || avgCost <= 0) continue;
        const gain = price / avgCost - 1;
        if (gain < -0.07 || gain > 0.14) continue; // do not average into a falling knife or a runaway
        const w = this.flow(c, 180);
        const total = w.buySol + w.sellSol;
        if (total <= 0 || w.buySol / total < 0.5) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL * 0.85;
        const spend = Math.min(capSol, held.targetSol - spent, freeCash, eq * MAX_EXPOSURE_FRAC - exposureSol);
        if (spend < MIN_BUY_SOL) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(spend * SOL)),
          max_slippage_bps: 1000,
        });
        exposureSol += spend;
        freeCash -= spend + 0.0002;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }
}

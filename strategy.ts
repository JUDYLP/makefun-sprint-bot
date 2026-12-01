// Sprint strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Two sleeves share one account:
//
// 1. Dip sleeve (the earner). A curve that climbed to a real high and then fell
//    back hard — while the tape still shows buyers stepping in — often retraces
//    part of the drop. We buy that dip once, in a single tranche that stays
//    inside the harness size cap (hello.caps.max_order_bps_of_real_reserve of
//    the curve's real SOL reserve), and we sell the whole position on a
//    take-profit, a stop-loss, or a stale timer, whichever comes first. Only
//    deep curves qualify: thin curves gap through stops and their size cap
//    cannot carry a meaningful order anyway.
//
// 2. Coverage sleeve (the guardrail keeper). The competition only ranks
//    entries that complete a round trip of at least 0.01 SOL on at least 20
//    distinct coins. The dip sleeve usually covers that on its own, but if the
//    count of finished round trips falls behind the pace the window's block
//    time implies, this sleeve opens tiny round trips on liquid curves — buy
//    the minimum qualifying size, sell it as soon as it lands — until the
//    count is back on pace. Probes are insurance, sized to cost little.
//
// Everything is a pure function of the batch stream the harness sends: no
// clock, no randomness, no I/O. The two graded executions therefore produce
// byte-identical orders. All budgets below are counts (slots, trades, orders),
// never wall time.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SprintConfig {
  /** Slots of tape searched for the recent high a dip is measured from. */
  peakWindowSlots: number;
  /** Dip band: price at least this fraction under the peak... */
  dipMin: number;
  /** ...and at most this far under it (deeper is a collapse, not a dip). */
  dipMax: number;
  /** Real SOL (lamports) a curve must hold when an entry is decided. */
  reserveFloorLamports: bigint;
  /** The peak itself must have printed with at least this much real SOL. */
  peakReserveFloorLamports: bigint;
  /** Flow gate over the newest `flowTrades` prints of a coin. */
  flowTrades: number;
  flowMinBuys: number;
  /** Net lamports across the flow window must be at least this. */
  flowMinNetLamports: bigint;
  /** The newest print of all must be a buy (someone is catching the dip). */
  flowNewestMustBeBuy: boolean;
  /** Lamports per position: one tranche, never averaged into. */
  stakeLamports: bigint;
  /** Smallest buy worth its transaction fee. */
  minOrderLamports: bigint;
  /** Exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after this many slots in the position, whatever the tape says. */
  maxHoldSlots: number;
  /** Slots a coin is ignored after we exit it. */
  restSlots: number;
  /** Slippage tolerance (bps) for dip buys and for exits. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most fresh dip entries decided in one reply. */
  maxEntriesPerBatch: number;
  /** Coverage sleeve: round trips the run must finish (the guardrail). */
  probeTargetRoundTrips: number;
  /** Block-time length the pace is measured against (the final window: 6h). */
  probeWindowSecs: number;
  /** Probes only start once this much block time has elapsed. */
  probeDelaySecs: number;
  /** Probe buy size: just over the 0.01 SOL round-trip minimum. */
  probeStakeLamports: bigint;
  /** A probe target must hold at least this much real SOL (lamports). */
  probeReserveFloorLamports: bigint;
  /** Most probes open at once; dip entries keep the remaining slots. */
  maxProbesOpen: number;
}

// Tuned by repeated local grading on the dev window. The binding lessons:
// only deep curves (a 60 SOL reserve floor) keep the bleed near zero — looser
// floors trade more and pay for it in curve fees; the exits are quick and
// asymmetric (+12% banked, -3% cut, 600-slot stale limit) because most dips
// keep dipping; a trailing stop and higher take-profits both graded worse.
// Neighbouring settings sit on a plateau, so the numbers are mid-range
// rather than at any single run's best point.
export const SPRINT_CONFIG: SprintConfig = {
  peakWindowSlots: 2500,
  dipMin: 0.35,
  dipMax: 0.5,
  reserveFloorLamports: 60_000_000_000n,
  peakReserveFloorLamports: 3_000_000_000n,
  flowTrades: 6,
  flowMinBuys: 3,
  flowMinNetLamports: 0n,
  flowNewestMustBeBuy: true,
  stakeLamports: 200_000_000n,
  minOrderLamports: 8_000_000n,
  takeProfit: 0.12,
  stopLoss: 0.03,
  maxHoldSlots: 600,
  restSlots: 900,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
  probeTargetRoundTrips: 20,
  probeWindowSecs: 21_600,
  probeDelaySecs: 1_800,
  probeStakeLamports: 12_000_000n,
  probeReserveFloorLamports: 10_000_000_000n,
  maxProbesOpen: 2,
};

/** Curve fee the replay charges (protocol 95 bps + creator 30 bps). */
const CURVE_FEE_BPS = 125n;
const BPS_WHOLE = 10_000n;
/** Prints kept per coin: enough to cover the peak window on busy curves. */
const TAPE_LIMIT = 600;

/** One recorded trade on a curve. */
interface Print {
  slot: number;
  /** Marginal price: virtual quote reserves over virtual token reserves. */
  price: number;
  /** Real SOL reserve (lamports) right after this trade. */
  reserveLamports: bigint;
  isBuy: boolean;
  solLamports: bigint;
}

/** Per-coin memory carried from batch to batch. */
interface CoinBook {
  prints: Print[];
  /** Decision price, slot and peak of the live dip position, once opened. */
  entryPrice: number;
  entrySlot: number;
  /** Lamports sent for the live position's buys. */
  committedLamports: bigint;
  /** Ignore the coin until this slot (post-exit rest). */
  restUntilSlot: number;
  /** A sell order for the live position is in flight. */
  exitInFlight: boolean;
  /** Total filled buy quote (lamports) this run: feeds round-trip counting. */
  filledBuyLamports: bigint;
}

/**
 * The most one reply may spend on a mint, shaved by 3%: the harness checks
 * the cap against reserves already shifted by our own earlier fills on the
 * coin, which can sit a little below the reserves the SDK has recorded.
 */
function cappedBuy(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/**
 * What selling `tokens` right now would return, curve fee deducted, valued
 * against the harness marks for the mint (recorded reserves shifted by our
 * own net flow into the curve). Zero when the mint has no mark this batch.
 */
function sellProceeds(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vQuote = BigInt(mark.virtual_quote_reserves);
  const vToken = BigInt(mark.virtual_token_reserves);
  const rQuote = BigInt(mark.real_quote_reserves);
  if (vToken + tokens === 0n) return 0n;
  let gross = (tokens * vQuote) / (vToken + tokens);
  if (gross > rQuote) gross = rQuote;
  const fee = (gross * CURVE_FEE_BPS + BPS_WHOLE - 1n) / BPS_WHOLE;
  return gross - fee;
}

export function createSprintStrategy(cfg: SprintConfig = SPRINT_CONFIG) {
  const books = new Map<Pubkey, CoinBook>();
  /** Coverage probes in flight, by mint: 'buying' until the position lands. */
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  /** Mints with a finished round trip whose buys reached the 0.01 SOL bar. */
  const roundTripped = new Set<Pubkey>();
  /** Block time of the first and latest events seen (pace measurement). */
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        prints: [],
        entryPrice: 0,
        entrySlot: -1,
        committedLamports: 0n,
        restUntilSlot: -1,
        exitInFlight: false,
        filledBuyLamports: 0n,
      };
      books.set(mint, b);
    }
    return b;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;

    // -- Fold the batch in: block time for pacing, trades for the tapes. ----
    const tradedNow: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event !== 'TradeEvent') continue;
      const b = bookOf(e.mint);
      const vToken = BigInt(e.virtual_token_reserves);
      const price = vToken === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vToken);
      b.prints.push({
        slot,
        price,
        reserveLamports: BigInt(e.real_quote_reserves),
        isBuy: e.is_buy,
        solLamports: BigInt(e.sol_amount),
      });
      if (b.prints.length > TAPE_LIMIT) b.prints.splice(0, b.prints.length - TAPE_LIMIT);
      if (tradedNow[tradedNow.length - 1] !== e.mint && !tradedNow.includes(e.mint)) {
        tradedNow.push(e.mint);
      }
    }

    // -- Reconcile fills: round trips, exit retries, forgotten entries. -----
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        if (b !== undefined) b.filledBuyLamports += BigInt(f.quote_lamports);
      }
      if (f.side === 'sell') {
        // Any sell-side resolution (ours, or a harness close) ends a position
        // whose buys reached the bar: that mint's round trip is done.
        if (b !== undefined && b.filledBuyLamports >= 10_000_000n) roundTripped.add(f.mint);
        if (probes.get(f.mint) === 'selling' && !state.positions.has(f.mint)) probes.delete(f.mint);
        if (b === undefined) continue;
        b.exitInFlight = false;
        if (!state.positions.has(f.mint)) {
          b.committedLamports = 0n;
          b.entrySlot = -1;
          b.restUntilSlot = slot + cfg.restSlots;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        // An opening buy that never filled: forget the entry, unless another
        // order on the mint is still in flight.
        if (probes.get(f.mint) === 'buying') probes.delete(f.mint);
        if (b === undefined) continue;
        let stillOpen = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillOpen = true;
        if (!stillOpen) {
          b.committedLamports = 0n;
          b.entrySlot = -1;
        }
      }
    }
    // A probe whose buy landed is a position now: sell it on sight below.
    for (const [mint, phase] of probes) {
      if (phase === 'buying' && state.positions.has(mint)) probes.set(mint, 'selling');
    }

    const orders: OrderInput[] = [];
    const replyCap = state.hello.caps.max_orders_per_batch;
    const txCost = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const busyMints = new Set<Pubkey>();
    for (const o of state.pending.values()) busyMints.add(o.order.mint);

    // -- Dip sleeve exits, in sorted mint order (deterministic). ------------
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= replyCap) break;
      if (probes.has(mint)) continue; // the coverage sleeve owns this one
      const holding = state.positions.get(mint)!;
      const b = bookOf(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // the replay closes it
      if (b.exitInFlight || busyMints.has(mint)) continue;
      const value = sellProceeds(marks.get(mint), holding.token_amount);
      const gain =
        holding.cost_lamports > 0n
          ? Number(value - holding.cost_lamports) / Number(holding.cost_lamports)
          : 0;
      const heldFor = slot - (b.entrySlot < 0 ? slot : b.entrySlot);
      if (gain < cfg.takeProfit && gain > -cfg.stopLoss && heldFor < cfg.maxHoldSlots) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: cfg.sellSlippageBps,
      });
      b.exitInFlight = true;
      busyMints.add(mint);
    }

    // -- Coverage sleeve: close landed probes at once. -----------------------
    for (const [mint, phase] of probes) {
      if (orders.length >= replyCap) break;
      if (phase !== 'selling' || busyMints.has(mint)) continue;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined || curve.complete) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 10_000,
      });
      busyMints.add(mint);
    }

    // -- Dip sleeve entries on the coins that traded this batch. ------------
    let entries = 0;
    let openCount = state.committedPositionCount();
    for (const mint of tradedNow) {
      if (orders.length >= replyCap || entries >= cfg.maxEntriesPerBatch) break;
      if (openCount >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || busyMints.has(mint) || probes.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = bookOf(mint);
      if (slot < b.restUntilSlot) continue;
      const prints = b.prints;
      if (prints.length < cfg.flowTrades) continue;
      const newest = prints[prints.length - 1]!;
      if (newest.reserveLamports < cfg.reserveFloorLamports) continue;

      // Highest print inside the peak window, and the reserve it printed with.
      let peak = 0;
      let peakReserve = 0n;
      for (let i = prints.length - 1; i >= 0; i--) {
        const t = prints[i]!;
        if (slot - t.slot > cfg.peakWindowSlots) break;
        if (t.price > peak) {
          peak = t.price;
          peakReserve = t.reserveLamports;
        }
      }
      if (peak <= 0 || peakReserve < cfg.peakReserveFloorLamports) continue;
      const dip = 1 - newest.price / peak;
      if (dip < cfg.dipMin || dip > cfg.dipMax) continue;

      // Flow gate: of the newest prints, enough buys, non-negative net flow,
      // and the freshest print itself a buy.
      let buyCount = 0;
      let netFlow = 0n;
      for (let i = prints.length - cfg.flowTrades; i < prints.length; i++) {
        const t = prints[i]!;
        if (t.isBuy) {
          buyCount++;
          netFlow += t.solLamports;
        } else {
          netFlow -= t.solLamports;
        }
      }
      if (buyCount < cfg.flowMinBuys || netFlow < cfg.flowMinNetLamports) continue;
      if (cfg.flowNewestMustBeBuy && !newest.isBuy) continue;

      let amount = cfg.stakeLamports;
      const cap = cappedBuy(state, mint);
      if (amount > cap) amount = cap;
      if (amount < cfg.minOrderLamports) continue;
      if (state.freeCashLamports() - amount - txCost < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
      b.entryPrice = newest.price;
      b.entrySlot = slot;
      b.committedLamports = amount;
      b.exitInFlight = false;
      busyMints.add(mint);
      entries++;
      openCount++;
    }

    // -- Coverage sleeve: open a probe when round trips lag the pace. ------
    if (
      probes.size < cfg.maxProbesOpen &&
      orders.length < replyCap &&
      openCount < state.hello.caps.max_open_positions - 1 &&
      firstBlockTime !== null &&
      lastBlockTime !== null
    ) {
      const elapsed = lastBlockTime - firstBlockTime;
      const pace = Math.min(1, elapsed / cfg.probeWindowSecs);
      const due = Math.ceil(cfg.probeTargetRoundTrips * pace);
      const covered = roundTripped.size + probes.size;
      if (elapsed >= cfg.probeDelaySecs && covered < due) {
        for (const mint of tradedNow) {
          if (orders.length >= replyCap) break;
          if (state.positions.has(mint) || busyMints.has(mint) || probes.has(mint)) continue;
          if (roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < cfg.probeReserveFloorLamports) continue;
          const cap = cappedBuy(state, mint);
          if (cap < cfg.probeStakeLamports) continue;
          if (state.freeCashLamports() - cfg.probeStakeLamports - txCost < 0n) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: cfg.probeStakeLamports,
            max_slippage_bps: cfg.buySlippageBps,
          });
          probes.set(mint, 'buying');
          busyMints.add(mint);
          openCount++;
          break; // one probe per batch is enough
        }
      }
    }

    return orders;
  };
}

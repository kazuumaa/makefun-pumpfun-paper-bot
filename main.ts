// Pump.fun 6H Paper Bot — launch sniper with a rug filter (paper money only).
//
// Strategy, in plain words: watch every new bonding curve from the moment it
// is created. In a coin's first few slots, read its opening tape: how much SOL
// the creator put in themselves, how many different wallets piled in beside
// them (a launch bundled by many wallets is usually the creator's cluster
// waiting to dump), whether the creator has already sold, and how much real
// SOL the curve holds. Buy only launches that pass all of that, a small fixed
// slice (0.05 SOL) each, at most 5 open positions. Then exit fast: take a
// quick +5% pop, cut a coin that halves, never hold past 100 slots, and leave
// at once if the creator sells while the bot holds.
//
// Guardrails the strategy is built around: every buy is at least 0.01 SOL
// (the competition needs round trips of 0.01 SOL on 20+ coins), buys are
// clamped to the harness's per-mint size cap (1% of real SOL reserve) and to
// free cash, sells always exit the whole position, and slippage is left wide
// because fresh coins move several percent inside the 2-slot fill latency.
// No network, no wallet, no real funds, no clock, no randomness: every
// decision comes only from the replayed events, so two runs produce
// identical orders.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning

/** Basis points per unit: 10_000 bps = 100%. */
const BPS = 10_000n;
/** Curve fees on every trade: 95 bps protocol + 30 bps creator. */
const FEE_BPS = 125n;
/** Fixed stake per coin: 0.05 SOL of paper money. */
const STAKE_LAMPORTS = 50_000_000n;
/** Never send a buy smaller than this (round trips must be >= 0.01 SOL). */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** Oldest age (slots since create) at which a first buy may still be decided. */
const MAX_AGE_SLOTS = 3;
/** Real SOL reserve window at decision time (lamports). */
const MIN_REAL_SOL = 1_000_000_000n;
const MAX_REAL_SOL = 30_000_000_000n;
/** Creator's own buys in the create slot must stay under this (lamports). */
const MAX_DEV_BUY = 2_500_000_000n;
/** Distinct non-creator buyers seen before entry, at most. */
const MAX_BUYERS = 2;
/** Trades seen before entry, at least. */
const MIN_TRADES = 2;
/** Slippage allowed on any order (bps): fresh coins jump inside the latency. */
const SLIPPAGE_BPS = 10_000;
/** Take profit: sell when the position is worth this percent of its cost. */
const TAKE_PROFIT_PCT = 105n;
/** Stop loss: sell when the position is worth this percent of its cost. */
const STOP_LOSS_PCT = 50n;
/** Exit after holding this many slots. */
const MAX_HOLD_SLOTS = 50;

// ------------------------------------------------------------------ launch tape

interface Launch {
  mint: string;
  createSlot: number;
  creator: string;
  /** Lamports the creator bought in the create slot. */
  devBuy: bigint;
  /** Trades seen on this coin. */
  trades: number;
  /** Distinct non-creator buyers seen. */
  buyers: Set<string>;
  /** The creator sold at least once. */
  devSold: boolean;
  /** Decided for good: bought, filtered out, or completed. */
  done: boolean;
  complete: boolean;
  lastTradeSlot: number;
}

interface Held {
  /** Slot the buy filled. */
  openedSlot: number;
  /** Tx fees paid on this position so far (lamports). */
  txPaid: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

let buysSent = 0;
let sellsSent = 0;
let batchesSeen = 0;

/**
 * What selling `tokens` against reserves (vq, vt) would pay after curve fees.
 * Bonding-curve math: tokens buy q = tokens * vq / (vt + tokens) SOL of the
 * curve, minus the 1.25% protocol + creator fee on that amount.
 */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Fold one batch of chain events into the per-coin launch tapes. */
function foldEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      launches.set(event.mint, {
        mint: event.mint,
        createSlot: event.slot,
        creator: event.creator,
        devBuy: 0n,
        trades: 0,
        buyers: new Set<string>(),
        devSold: false,
        done: false,
        complete: false,
        lastTradeSlot: event.slot,
      });
      continue;
    }
    if (event.event === "TradeEvent") {
      const launch = launches.get(event.mint);
      if (launch === undefined) continue;
      const sol = BigInt(event.sol_amount);
      launch.trades += 1;
      launch.lastTradeSlot = event.slot;
      const isDev = event.user === launch.creator;
      if (event.is_buy) {
        if (isDev && event.slot === launch.createSlot) launch.devBuy += sol;
        else if (!isDev) launch.buyers.add(event.user);
      } else if (isDev) {
        launch.devSold = true;
      }
      continue;
    }
    // CompleteEvent: the curve is over; never buy it, and the harness
    // closes any position in it on its own.
    const launch = launches.get(event.mint);
    if (launch !== undefined) {
      launch.complete = true;
      launch.done = true;
    }
  }
}

/** Fold one batch's fills into the held-position records. */
function foldFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith("_")) {
      // A harness close (complete / flatten / write-off): position is gone.
      held.delete(fill.mint);
      continue;
    }
    if (fill.side === "buy" && fill.status === "filled") {
      const record = held.get(fill.mint);
      if (record === undefined) {
        held.set(fill.mint, {
          openedSlot: fill.slot,
          txPaid: BigInt(fill.tx_fee_lamports),
          devSoldAtOpen: launches.get(fill.mint)?.devSold ?? false,
        });
      } else {
        record.txPaid += BigInt(fill.tx_fee_lamports);
      }
    } else if (fill.side === "sell" && fill.status === "filled") {
      held.delete(fill.mint);
    }
  }
}

/** Decide the sell orders for positions held now (whole-position exits only). */
function sellOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  for (const [mint, holding] of state.positions) {
    // Do not stack a second sell on a position that already has one in flight.
    let sellPending = false;
    for (const pending of state.pending.values()) {
      if (pending.order.side === "sell" && pending.order.mint === mint) {
        sellPending = true;
        break;
      }
    }
    if (sellPending) continue;

    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let record = held.get(mint);
    if (record === undefined) {
      // Position appeared without a recorded buy fill (should not happen,
      // but stay safe): open its record from the current slot.
      record = {
        openedSlot: state.slot,
        txPaid: tx,
        devSoldAtOpen: launches.get(mint)?.devSold ?? false,
      };
      held.set(mint, record);
    }

    // What the position is worth now, after curve fees and one sell tx fee,
    // against what it cost including the buy tx fee.
    const value =
      sellValue(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      ) - tx;
    const basis = holding.cost_lamports + record.txPaid;

    let exit = false;
    if (basis > 0n) {
      if ((value * 100n) / basis >= TAKE_PROFIT_PCT) exit = true;
      if ((value * 100n) / basis <= STOP_LOSS_PCT) exit = true;
    }
    if (state.slot - record.openedSlot >= MAX_HOLD_SLOTS) exit = true;
    const launch = launches.get(mint);
    if (
      launch !== undefined &&
      launch.devSold &&
      !record.devSoldAtOpen
    ) {
      exit = true;
    }

    if (exit) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      sellsSent += 1;
    }
  }
  // Drop records for positions that are gone (sold, flattened, completed).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

/** Decide the buy orders for launches young enough to still enter. */
function buyOrders(state: BotState, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (budget <= 0) return orders;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  for (const launch of launches.values()) {
    if (orders.length >= budget) break;
    if (launch.done || launch.complete) continue;
    const age = state.slot - launch.createSlot;
    if (age > MAX_AGE_SLOTS) {
      // Too old to enter now; never reconsider it.
      launch.done = true;
      continue;
    }
    if (age < 0) continue;
    if (state.committedPositionCount() + orders.length >= state.hello.caps.max_open_positions) continue;

    // Rug filter: creator must not have sold, must not have loaded up too
    // big in the create slot, and only a couple of other wallets may have
    // bought in beside them.
    if (launch.devSold) {
      launch.done = true;
      continue;
    }
    if (launch.trades < MIN_TRADES) continue;
    if (launch.buyers.size > MAX_BUYERS) {
      launch.done = true;
      continue;
    }
    const curve = state.curves.get(launch.mint);
    if (curve === undefined || curve.complete) continue;
    const realSol = curve.real_quote_reserves;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    if (launch.devBuy > MAX_DEV_BUY) {
      launch.done = true;
      continue;
    }

    // Size: fixed slice, clamped to the per-mint cap and to free cash.
    let size = STAKE_LAMPORTS;
    const cap = state.maxBuyLamports(launch.mint);
    if (size > cap) size = cap;
    if (size > free - tx) size = free - tx;
    if (size < MIN_BUY_LAMPORTS) continue;

    orders.push({
      side: "buy",
      mint: launch.mint,
      quote_lamports: size,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    buysSent += 1;
    free -= size + tx;
    launch.done = true;
  }
  return orders;
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} open positions, ` +
        `seed ${state.hello.seed}`,
    );
  },

  onBatch(state, batch) {
    batchesSeen += 1;
    foldEvents(batch);
    foldFills(state, batch);
    const orders: OrderInput[] = [];
    orders.push(...sellOrders(state));
    const room = state.hello.caps.max_orders_per_batch - orders.length;
    orders.push(...buyOrders(state, room));
    return orders;
  },

  onDone(state, done) {
    console.error(
      `done (${done.reason}): ${batchesSeen} batches, ` +
        `${buysSent} buys sent, ${sellsSent} sells sent, ` +
        `final cash ${state.account.cash_lamports} lamports, ` +
        `${state.account.positions.length} positions left`,
    );
  },
});

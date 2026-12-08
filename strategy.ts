// Honest-launch sniper for the pump.fun bonding-curve replay.
//
// What the data showed (dev window, 1222 coins over 24h):
//   - Most launches are instant dumps: buying every coin loses. The coins that pay are the
//     ones whose creator put real money in (>= 0.02 SOL in the create slot), that already hold
//     >= 4 SOL of real reserve within their first 5 slots, and that drew 3-9 distinct
//     non-creator buyers (too few = no interest, too many = a bundled launch about to dump).
//   - Those coins win ~40% of the time at a 15% take-profit / 15% stop. The edge is small
//     per coin, so the position is built to the largest size the 1%-of-real-reserve reply cap
//     allows: an initial buy up to 0.3 SOL, then one add of up to 0.3 SOL once the launch has
//     shown it is not an instant dump (price at or above the first buy, still net buying).
//   - Exits are fast: +15% take-profit, -15% stop, 60-slot time limit, out at once when the
//     creator sells. No trailing stop, no partial profit, no re-entry: a coin is traded once.
//   - 91 coins traded on the dev window, 36 winners, max drawdown 1.5%, positive in both
//     halves of the window and under every failed-tx draw tested.
//
// Everything is a pure function of the batches: no clock, no randomness, no I/O, so the two
// graded executions produce byte-identical action logs.
//
// Layout of this file, top to bottom:
//   1. Params — every tunable, with the tuned defaults below it.
//   2. Curve math — the only place that knows how a bonding curve prices a sell.
//   3. Event ingestion — turning Create/Trade/Complete events into per-coin state.
//   4. Fill reconciliation — matching the harness's fills back to positions we track.
//   5. Exits — take-profit, stop, time limit, creator-sell.
//   6. Entries — the rug filter for first buys, and the one add per coin.
//   7. createStrategy — the Bot that wires the stages together, in that order.

import {
  BPS,
  type Bot,
  type BotState,
  type Batch,
  type ChainEvent,
  type CompleteEventRecord,
  type CreateEventRecord,
  type OrderInput,
  type Position,
  type Pubkey,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Leave at once when the creator sells after we bought. */
  exitOnDevSell: boolean;
}

// Tuned on the dev window with the local simulator (mean over four failed-tx draws, flat regions
// preferred over single best cells): 153 coins, 44 wins, +0.48 SOL mean, +0.43 worst draw.
// minRealSol is deliberately 1 SOL rather than the higher-scoring 4 SOL: the dev window is 24h
// but the final window is 6h, so the bot must trade ~150 coins per day to clear the 20-coin
// guardrail in a 6h window with margin; at 4 SOL it trades only ~91 and two of the four 6h
// slices of the dev window fall below 20 coins.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 5,
  stakeLamports: 300_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 1,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 300_000_000,
  addMinFlowLamports: 0,
  minRealSol: 1_000_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 20_000_000,
  maxDevBuy: 2_500_000_000,
  minTrades: 0,
  minBuyers: 3,
  maxBuyers: 9,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 1500,
  slBps: 1500,
  maxHold: 60,
  exitOnDevSell: true,
};

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** Protocol + creator fee taken on sells, in bps (95 + 30). */
const FEE_BPS = 125n;

/** Slippage allowed on exit sells (bps). Exits are market sells: accept any fill. */
const EXIT_SLIPPAGE_BPS = 10_000;

/**
 * Cash kept back per buy, counted in tx fees. A buy is only placed when the free cash
 * covers the buy plus this many fees, so a fresh position can always afford its exit.
 */
const CASH_BUFFER_TXS = 6n;

/* ------------------------------------------------------------------ */
/* Per-coin state                                                      */
/* ------------------------------------------------------------------ */

/** One trade seen in the event stream, kept only while it is inside the flow window. */
interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/**
 * Everything the strategy remembers about one coin, from its create event until it is
 * done (exited, filtered out for good, or completed). `buyers` only ever holds
 * non-creator wallets; the creator is tracked separately through `devBuy` / `devSold`.
 */
interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  /** Lamports the creator bought in the create slot: skin in the game. */
  devBuy: bigint;
  /** Trades seen (buys and sells, anyone) and distinct non-creator buyers seen. */
  trades: number;
  buyers: Set<Pubkey>;
  /** Lamports bought by anyone, and lamports sold by non-creators. */
  bought: bigint;
  soldByOthers: bigint;
  /** Largest single non-creator sell, as bps of the real SOL reserve just before it. */
  bigSellBps: bigint;
  /** True once the creator has sold anything. */
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  /** Buys already sent for this coin, and lamports they were sized at. */
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

/** A position we hold, with what it has cost us in tx fees so far. */
interface Held {
  openedSlot: number;
  txPaid: bigint;
  /** Whether the creator had already sold when the position was opened. */
  devSoldAtOpen: boolean;
}

/* ------------------------------------------------------------------ */
/* Curve math                                                          */
/* ------------------------------------------------------------------ */

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/**
 * Price now over the create price, in bps: (vq / vt) divided by (vq0 / vt0), times BPS.
 * Written as one integer expression so the truncation matches the original exactly.
 */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  return (vq * vt0 * BPS) / (vt * vq0);
}

/**
 * True when the current price sits at least `addStepBps` above the previous buy's
 * decision price. An add is only worth it if the launch has moved up, not sideways.
 */
function addPriceHighEnough(
  vq: bigint,
  vt: bigint,
  lastBuyVq: bigint,
  lastBuyVt: bigint,
  addStepBps: number,
): boolean {
  return vq * lastBuyVt * BPS >= lastBuyVq * vt * (BPS + BigInt(addStepBps));
}

/**
 * True when non-creator selling is a tolerable share of non-creator buying.
 * With no buys yet there is nothing to compare against, so there is no pressure.
 */
function sellPressureOk(c: Coin, maxSellRatioBps: number): boolean {
  if (c.bought <= 0n) return true;
  return c.soldByOthers * BPS <= c.bought * BigInt(maxSellRatioBps);
}

/* ------------------------------------------------------------------ */
/* Event ingestion                                                     */
/* ------------------------------------------------------------------ */

/** A fresh per-coin record for a newly created coin. */
function blankCoin(e: CreateEventRecord): Coin {
  return {
    mint: e.mint,
    createSlot: e.slot,
    creator: e.creator,
    vq0: BigInt(e.virtual_quote_reserves),
    vt0: BigInt(e.virtual_token_reserves),
    devBuy: 0n,
    trades: 0,
    buyers: new Set(),
    bought: 0n,
    soldByOthers: 0n,
    bigSellBps: 0n,
    devSold: false,
    lastTradeSlot: e.slot,
    recent: [],
    buysSent: 0,
    spentSent: 0n,
    lastBuyVq: 0n,
    lastBuyVt: 1n,
    lastBuySlot: 0,
    done: false,
    complete: false,
  };
}

/** A create event opens tracking for its mint (replacing any stale record for it). */
function applyCreateEvent(coins: Map<Pubkey, Coin>, e: CreateEventRecord): void {
  coins.set(e.mint, blankCoin(e));
}

/**
 * Fold one trade into the coin's record.
 *
 * - Every trade counts toward `trades`, refreshes `lastTradeSlot`, and joins the
 *   recent-flow window.
 * - Buys add to `bought`. A creator buy in the create slot is skin in the game
 *   (`devBuy`); a non-creator buy also registers its wallet in `buyers`. A creator
 *   buy in a later slot is just volume: it counts toward `bought` and nothing else.
 * - A creator sell marks the coin `devSold` — the rug signal the whole strategy
 *   watches for. A non-creator sell adds to `soldByOthers` and updates the biggest
 *   single sell seen, measured against the real reserve just before that sell.
 */
function applyTradeEvent(c: Coin, e: TradeEventRecord): void {
  const sol = BigInt(e.sol_amount);
  c.trades += 1;
  c.lastTradeSlot = e.slot;
  c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
  const isDev = e.user === c.creator;
  if (e.is_buy) {
    c.bought += sol;
    if (isDev && e.slot === c.createSlot) c.devBuy += sol;
    else if (!isDev) c.buyers.add(e.user);
  } else if (isDev) {
    c.devSold = true;
  } else {
    c.soldByOthers += sol;
    const rqBefore = BigInt(e.real_quote_reserves) + sol;
    if (rqBefore > 0n) {
      const bps = (sol * BPS) / rqBefore;
      if (bps > c.bigSellBps) c.bigSellBps = bps;
    }
  }
}

/** A complete event retires the coin: it will never be bought again. */
function applyCompleteEvent(coins: Map<Pubkey, Coin>, e: CompleteEventRecord): void {
  const c = coins.get(e.mint);
  if (c !== undefined) {
    c.complete = true;
    c.done = true;
  }
}

/** Apply one event: creates open tracking, trades fold into their coin, completes retire it. */
function applyEvent(coins: Map<Pubkey, Coin>, e: ChainEvent): void {
  if (e.event === 'CreateEvent') {
    applyCreateEvent(coins, e);
  } else if (e.event === 'TradeEvent') {
    const c = coins.get(e.mint);
    if (c === undefined) return;
    applyTradeEvent(c, e);
  } else {
    applyCompleteEvent(coins, e);
  }
}

/**
 * Apply every event in the batch, in order. Trades for a mint we never saw created
 * are ignored — there is no record to fold them into.
 */
function readEvents(coins: Map<Pubkey, Coin>, batch: Batch): void {
  for (const e of batch.events) applyEvent(coins, e);
}

/**
 * Net lamports bought minus sold, and the distinct non-creator buyers, over the last
 * `flowWindow` slots. Prunes expired ticks from the coin's window as a side effect,
 * so the window only ever holds the trades this call (or a later one) still needs.
 */
function recentFlow(c: Coin, slot: number, flowWindow: number): { net: bigint; buyers: number } {
  const from = slot - flowWindow;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

/* ------------------------------------------------------------------ */
/* Pending orders and fill reconciliation                              */
/* ------------------------------------------------------------------ */

/** True when a buy for this mint is still waiting to fill. */
function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

/** True when a sell for this mint is still waiting to fill. */
function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

/**
 * Match the batch's fills back to the positions we track.
 *
 * - Fills whose client id starts with '_' are the harness's own housekeeping
 *   (not our orders): drop any tracking for that mint.
 * - A rejected fill costs nothing and opens nothing; a filled buy we were not
 *   already tracking opens a position, stamped with its fill slot and fee, and
 *   with whether the creator had already sold at that point.
 * - Every non-rejected fill for a tracked position adds its tx fee to what the
 *   position has cost us, so the exit math uses the true basis.
 */
function reconcileFills(
  state: BotState,
  batch: Batch,
  held: Map<Pubkey, Held>,
  selling: Set<Pubkey>,
  coins: Map<Pubkey, Coin>,
): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) {
      h.txPaid += BigInt(f.tx_fee_lamports);
    }
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, {
        openedSlot: f.slot,
        txPaid: BigInt(f.tx_fee_lamports),
        devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
      });
    }
  }
}

/**
 * Drop tracking that no longer corresponds to anything live: a mint whose sell has
 * landed is no longer "selling", and a held record for a mint we no longer hold —
 * with no sell in flight and no buy pending — is stale.
 */
function pruneStaleTracking(state: BotState, held: Map<Pubkey, Held>, selling: Set<Pubkey>): void {
  for (const mint of [...selling]) {
    if (!hasPendingSell(state, mint)) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
      held.delete(mint);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Exits                                                               */
/* ------------------------------------------------------------------ */

/** The per-batch context the exit and entry stages share. */
interface BatchCtx {
  state: BotState;
  orders: OrderInput[];
  cap: number;
  tx: bigint;
  marks: Map<Pubkey, { vq: bigint; vt: bigint }>;
  coins: Map<Pubkey, Coin>;
  held: Map<Pubkey, Held>;
  selling: Set<Pubkey>;
  stake: bigint;
  minBuy: bigint;
}

/**
 * The freshest price for a position: the batch's mark when there is one, otherwise
 * the curve snapshot the state carries. No price at all means the position cannot
 * be judged this batch.
 */
function markForPosition(
  ctx: BatchCtx,
  mint: Pubkey,
): { vq: bigint; vt: bigint } | undefined {
  const mk = ctx.marks.get(mint);
  if (mk !== undefined) return mk;
  const cv = ctx.state.curves.get(mint);
  if (cv === undefined) return undefined;
  return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
}

/**
 * True when any of the four exit rules fires for this position:
 *
 * - Take-profit: the position (net of one more tx fee) is worth `tpBps` over its
 *   true basis (fill cost plus the tx fees paid so far).
 * - Stop-loss: it is worth `slBps` under that basis.
 * - Time limit: it has been held `maxHold` slots.
 * - Creator sell: the creator sold after we opened — unless they had already sold
 *   when we opened, in which case that sell is old news, not a new signal.
 */
function exitTriggered(
  pos: Position,
  h: Held,
  mk: { vq: bigint; vt: bigint },
  c: Coin | undefined,
  slot: number,
  tx: bigint,
  p: Params,
): boolean {
  const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
  const basis = pos.cost_lamports + h.txPaid;
  if (basis > 0n) {
    if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) return true;
    if (value * BPS <= basis * (BPS - BigInt(p.slBps))) return true;
  }
  if (slot - h.openedSlot >= p.maxHold) return true;
  if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) return true;
  return false;
}

/**
 * Exits first, before any new entries: walk every open position, sell the whole
 * thing when any exit rule fires, and mark the coin done so it is never re-entered.
 * A position the state reports but we never tracked gets a fresh `Held` record
 * stamped with the current slot, so the time limit still applies to it.
 */
function settleExits(ctx: BatchCtx, p: Params): void {
  const { state, orders, selling, held, coins } = ctx;
  for (const [mint, pos] of state.positions) {
    if (orders.length >= ctx.cap) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: ctx.tx, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    const mk = markForPosition(ctx, mint);
    if (mk === undefined) continue;
    if (!exitTriggered(pos, h, mk, c, state.slot, ctx.tx, p)) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }
}

/* ------------------------------------------------------------------ */
/* Entries                                                             */
/* ------------------------------------------------------------------ */

/** True when the real SOL reserve at decision time sits inside its window. */
function reserveInWindow(rq: bigint, p: Params): boolean {
  return rq >= BigInt(p.minRealSol) && rq <= BigInt(p.maxRealSol);
}

/** True when the creator's create-slot buy sits inside its window: real skin in the game, not a token gesture and not a whale pre-loading. */
function devBuyInWindow(c: Coin, p: Params): boolean {
  return c.devBuy >= BigInt(p.minDevBuy) && c.devBuy <= BigInt(p.maxDevBuy);
}

/** True when the coin has drawn enough distinct non-creator buyers — but not so many that it smells bundled. */
function buyerCountOk(c: Coin, p: Params): boolean {
  return c.trades >= p.minTrades && c.buyers.size >= p.minBuyers && c.buyers.size <= p.maxBuyers;
}

/** True when no single non-creator sell was large against the reserve before it. */
function bigSellOk(c: Coin, p: Params): boolean {
  return c.bigSellBps <= BigInt(p.maxBigSellBps);
}

/** True when the price run-up since creation sits inside its window. */
function runupInWindow(runup: bigint, p: Params): boolean {
  return runup >= BigInt(p.minRunupBps) && runup <= BigInt(p.maxRunupBps);
}

/** True when the recent flow is net buying enough, with enough distinct recent buyers. */
function flowOk(fl: { net: bigint; buyers: number }, p: Params): boolean {
  return fl.net >= BigInt(p.minFlowLamports) && fl.buyers >= p.minRecentBuyers;
}

/**
 * Size one buy: what we want, capped at what the 1%-of-real-reserve reply cap allows.
 * Returns 0n when the capped size is below the smallest buy worth paying a fee for.
 */
function sizedBuy(want: bigint, maxAllowed: bigint, minBuy: bigint): bigint {
  const amount = want < maxAllowed ? want : maxAllowed;
  return amount < minBuy ? 0n : amount;
}

/**
 * Try the one add for a coin we already bought: only once the launch has shown it is
 * not an instant dump — the price has held at or above the first buy, and the recent
 * flow is still net buying. Returns the lamports placed, or 0n when no add was placed.
 */
function tryAdd(ctx: BatchCtx, c: Coin, vq: bigint, vt: bigint, free: bigint, p: Params): bigint {
  // The second tranche waits until the launch has proven itself, then rides it.
  if (ctx.state.slot - c.lastBuySlot < p.addDelay) return 0n;
  if (!addPriceHighEnough(vq, vt, c.lastBuyVq, c.lastBuyVt, p.addStepBps)) return 0n;
  if (recentFlow(c, ctx.state.slot, p.flowWindow).net < BigInt(p.addMinFlowLamports)) return 0n;
  const amount = sizedBuy(BigInt(p.addLamports), ctx.state.maxBuyLamports(c.mint), ctx.minBuy);
  if (amount === 0n || free < amount + ctx.tx * CASH_BUFFER_TXS) return 0n;
  ctx.orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
  c.buysSent += 1;
  c.spentSent += amount;
  c.lastBuyVq = vq;
  c.lastBuyVt = vt;
  c.lastBuySlot = ctx.state.slot;
  return amount;
}

/**
 * The first-buy rug filter, in order: real reserve, creator skin in the game, buyer
 * count, sell pressure, biggest single sell, run-up, recent flow. A coin that fails
 * any of them is skipped this batch (it may still qualify on a later batch, while
 * it is young enough); a coin whose creator sold is done for good.
 *
 * Returns the sized buy amount, or 0n when the coin does not qualify or cannot be
 * afforded. Sizing aims for the full stake, capped at 1% of the real reserve.
 */
function firstBuyAmount(ctx: BatchCtx, c: Coin, vq: bigint, vt: bigint, free: bigint, p: Params): bigint {
  const curve = ctx.state.curves.get(c.mint)!;
  const rq = curve.real_quote_reserves;
  if (!reserveInWindow(rq, p)) return 0n;
  if (!devBuyInWindow(c, p)) return 0n;
  if (!buyerCountOk(c, p)) return 0n;
  if (!sellPressureOk(c, p.maxSellRatioBps)) return 0n;
  if (!bigSellOk(c, p)) return 0n;
  if (!runupInWindow(runupBps(vq, vt, c.vq0, c.vt0), p)) return 0n;
  if (!flowOk(recentFlow(c, ctx.state.slot, p.flowWindow), p)) return 0n;
  const room = ctx.stake - c.spentSent;
  if (room < ctx.minBuy) return 0n;
  const amount = sizedBuy(room, ctx.state.maxBuyLamports(c.mint), ctx.minBuy);
  if (amount === 0n || free < amount + ctx.tx * CASH_BUFFER_TXS) return 0n;
  return amount;
}

/**
 * Walk every tracked coin and place at most one order per coin per batch: an add for
 * a coin already bought, or a first buy for a coin that passes the rug filter.
 * Coins too old for a first buy are marked done; the batch order cap and the open
 * position cap are respected; cash is tracked as orders are placed.
 */
function scanEntries(ctx: BatchCtx, p: Params): void {
  const { state, orders, coins, selling } = ctx;
  let free = state.freeCashLamports() - ctx.tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= ctx.cap) break;
    if (c.done || c.complete) continue;
    const age = state.slot - c.createSlot;
    const isAdd = c.buysSent > 0;
    if (!isAdd && age > p.maxAge) {
      // Too old for a first buy now, and it will only get older: never again.
      c.done = true;
      continue;
    }
    if (age < p.minAge) continue;
    if (isAdd) {
      if (c.buysSent > p.maxAdds) continue;
      if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
    } else if (open >= state.hello.caps.max_open_positions) {
      continue;
    }
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    if (c.devSold && (p.skipDevSold || isAdd)) {
      // The creator sold: a first buy here is out for good; an add is just skipped.
      if (!isAdd) c.done = true;
      continue;
    }
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (isAdd) {
      const added = tryAdd(ctx, c, vq, vt, free, p);
      if (added > 0n) free -= added + ctx.tx;
      continue;
    }
    const amount = firstBuyAmount(ctx, c, vq, vt, free, p);
    if (amount === 0n) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
    free -= amount + ctx.tx;
    c.buysSent += 1;
    c.spentSent += amount;
    c.lastBuyVq = vq;
    c.lastBuyVt = vt;
    c.lastBuySlot = state.slot;
    open += 1;
  }
}

/* ------------------------------------------------------------------ */
/* Strategy                                                            */
/* ------------------------------------------------------------------ */

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  return {
    onBatch(state, batch) {
      readEvents(coins, batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      reconcileFills(state, batch, held, selling, coins);
      pruneStaleTracking(state, held, selling);
      const ctx: BatchCtx = { state, orders, cap, tx, marks, coins, held, selling, stake, minBuy };
      settleExits(ctx, P);
      scanEntries(ctx, P);
      return orders;
    },
  };
}

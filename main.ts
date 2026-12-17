// pump-dec17-paper-bot: a deterministic paper-trading bot for the make.fun
// pumpfun-replay template (6-hour forward window, ranked by net PnL).
//
// Idea, in one paragraph: most fresh pump.fun curves die within minutes, and
// the round-trip fee load (~1.25% each side plus tx fees) means a trade needs
// a real move just to break even. So this bot only takes "quality" trades on
// young coins that already show broad, repeated buying -- many distinct
// buyers, buy volume well ahead of sell volume, real SOL reserve already in
// the curve, price up from launch but not vertical, and no creator sell --
// and it sizes those at the harness size cap (1% of real reserve, capped at
// 0.4 SOL) because absolute PnL is what ranks, while a concentration filter
// (no single buyer, creator included, may dominate buy volume) keeps one
// wallet's dump from deciding the whole trade. Exits are mechanical: take
// profit, stop loss, trailing stop off the peak, a hard time stop, or an
// immediate exit if the creator starts selling. Separately, small "filler"
// round trips (0.011 SOL, just over the 0.01 SOL guardrail minimum) on
// established liquid coins keep the >=20-coin guardrail satisfied cheaply if
// quality setups are scarce, so fee bleed on filler stays negligible.
// One filled buy per mint, ever: no averaging down, no revenge re-entries.
// No clock, no randomness, no network: decisions depend only on batch data,
// so the two grading executions produce identical action logs.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- window / pacing -------------------------------------------------------
// The final window is 6 hours. All ages/holds use event timestamps (seconds),
// not slots: slot rate is not a reliable clock. Stop opening new trades late
// so positions are exited by our own rules, not only by flattening.
const WINDOW_SEC = 21_600;
const NO_NEW_AFTER_SEC = 20_800;
// Guardrail: round trips of >=0.01 SOL on >=20 coins. Aim well past it, and
// front-load filler pace so a quiet final hour cannot strand us below 20.
const TARGET_ROUND_TRIPS = 28;

// ---- quality (momentum) entries -------------------------------------------
const MIN_RESERVE_SOL = 3; // size cap (1% of reserve) is then >= 0.03 SOL
const MAX_RESERVE_SOL = 70; // near graduation the easy part is over
const MAX_STAKE_SOL = 0.4;
const MIN_AGE_SEC = 25; // let the first sniper burst settle
const MAX_AGE_SEC = 2_000; // still young, already proven
const MIN_BUYERS = 6;
const MIN_BUYS = 8;
const MAX_SELL_SHARE = 0.6; // lifetime sell SOL / buy SOL
const MAX_RECENT_SELL_SHARE = 0.5; // same, over the recent window
const RECENT_SEC = 60;
const MIN_RISE_FROM_LAUNCH = 1.15; // price vs first observed trade
const MAX_RISE_FROM_LAUNCH = 4.5; // beyond this we would be exit liquidity
const MIN_RECENT_RISE = 0.03; // price vs RECENT_SEC ago
const MAX_RECENT_RISE = 1.2;
const MAX_WHALE_SHARE = 0.6; // biggest single buy / total buy SOL
const MAX_TOP_BUYER_SHARE = 0.3; // biggest buyer (all their buys) / buy SOL
const MAX_CREATOR_SHARE = 0.45; // creator's buys / total buy SOL

// ---- exits -----------------------------------------------------------------
const TAKE_PROFIT = 1.35; // value / cost
const STOP_LOSS = 0.92;
// Tight trailing: creator dumps arrive ~2 minutes after launch, so banking a
// modest gain fast beats holding for a runner that may never come.
const TRAIL_ARM = 1.08; // trailing stop arms once peak ratio reaches this
const TRAIL_GIVEBACK = 0.95; // sell if ratio falls to 95% of peak
const MAX_HOLD_SEC = 600; // 10 minutes: momentum or out

// ---- filler entries (guardrail insurance, tiny size) -----------------------
const FILLER_STAKE_SOL = 0.011; // just over the 0.01 SOL round-trip minimum
const FILLER_MIN_RESERVE_SOL = 2.5; // size cap is then >= 0.025 SOL
const FILLER_MIN_BUYERS = 7;
// Old enough that the usual creator-dump window (~2 minutes) has passed.
const FILLER_MIN_AGE_SEC = 300;
const FILLER_TAKE_PROFIT = 1.04;
const FILLER_STOP_LOSS = 0.96;
const FILLER_MAX_HOLD_SEC = 180; // recycle the slot; count is the point

const BUY_SLIPPAGE_BPS = 1_000;
const SELL_SLIPPAGE_BPS = 5_000; // exits must go through even in a dump
const MAX_BUY_ATTEMPTS = 3; // rejected/failed buys may retry, filled never

interface Snapshot {
  ts: number;
  price: number;
  cumBuySol: number;
  cumSellSol: number;
}

interface Coin {
  mint: string;
  createdTs: number;
  creator: string;
  creatorSold: boolean;
  firstPrice: number;
  lastPrice: number;
  reserveSol: number;
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  maxBuySol: number;
  userBuySol: Map<string, number>;
  topBuyerSol: number;
  creatorBuySol: number;
  history: Snapshot[];
}

interface OpenTrade {
  entryTs: number;
  peakRatio: number;
  filler: boolean;
  buyLamports: bigint;
}

const coins = new Map<string, Coin>();
const openTrades = new Map<string, OpenTrade>();
const filledBuys = new Map<string, bigint>(); // mint -> lamports spent (filled)
const buyAttempts = new Map<string, number>();
const pendingSellMints = new Set<string>();
const pendingBuyFiller = new Map<string, boolean>(); // client_id -> filler?
let firstTs = -1;
let nowTs = -1;
let roundTrips = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  return t > 0 ? q / t : 0;
}

function snapshotAt(coin: Coin, ts: number): Snapshot | null {
  // Latest snapshot at or before `ts` (history is time-ordered).
  let best: Snapshot | null = null;
  for (const s of coin.history) {
    if (s.ts > ts) break;
    best = s;
  }
  return best;
}

function qualityScore(coin: Coin, ts: number): number | null {
  const age = ts - coin.createdTs;
  if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) return null;
  if (coin.creatorSold) return null;
  if (coin.reserveSol < MIN_RESERVE_SOL || coin.reserveSol > MAX_RESERVE_SOL) return null;
  if (coin.buyers.size < MIN_BUYERS || coin.buys < MIN_BUYS) return null;
  if (coin.buySol <= 0 || coin.sellSol > MAX_SELL_SHARE * coin.buySol) return null;
  if (coin.maxBuySol > MAX_WHALE_SHARE * coin.buySol) return null;
  if (coin.topBuyerSol > MAX_TOP_BUYER_SHARE * coin.buySol) return null;
  if (coin.creatorBuySol > MAX_CREATOR_SHARE * coin.buySol) return null;
  if (coin.firstPrice <= 0 || coin.lastPrice <= 0) return null;
  const rise = coin.lastPrice / coin.firstPrice;
  if (rise < MIN_RISE_FROM_LAUNCH || rise > MAX_RISE_FROM_LAUNCH) return null;
  const past = snapshotAt(coin, ts - RECENT_SEC);
  if (past === null || past.price <= 0) return null;
  const recentRise = coin.lastPrice / past.price - 1;
  if (recentRise < MIN_RECENT_RISE || recentRise > MAX_RECENT_RISE) return null;
  const recentBuy = coin.buySol - past.cumBuySol;
  const recentSell = coin.sellSol - past.cumSellSol;
  if (recentBuy <= 0 || recentSell > MAX_RECENT_SELL_SHARE * recentBuy) return null;
  // Rank qualifying coins: breadth of buyers first, then fresh buy pressure.
  return coin.buyers.size * 10 + Math.min(recentBuy, 20) + recentRise * 20;
}

function newCoin(mint: string, createdTs: number, creator: string): Coin {
  return {
    mint,
    createdTs,
    creator,
    creatorSold: false,
    firstPrice: 0,
    lastPrice: 0,
    reserveSol: 0,
    trades: 0,
    buys: 0,
    sells: 0,
    buyers: new Set(),
    buySol: 0,
    sellSol: 0,
    maxBuySol: 0,
    userBuySol: new Map(),
    topBuyerSol: 0,
    creatorBuySol: 0,
    history: [],
  };
}

function fillerOk(coin: Coin, ts: number, desperate: boolean): boolean {
  const age = ts - coin.createdTs;
  if (coin.creatorSold) return false;
  const past = snapshotAt(coin, ts - RECENT_SEC);
  if (past === null || past.price <= 0) return false;
  const recent = coin.lastPrice / past.price;
  if (desperate) {
    // Guardrail insurance at 0.011 SOL: almost any liquid, not-yet-dumped
    // coin counts. A bad filler costs ~0.002 SOL; missing the 20-coin
    // guardrail ranks below every entry that meets it.
    if (age < 60) return false;
    if (coin.reserveSol < 1.5) return false;
    if (coin.buyers.size < 4) return false;
    if (coin.buySol <= 0 || coin.sellSol > 1.5 * coin.buySol) return false;
    return recent > 0.8;
  }
  if (age < FILLER_MIN_AGE_SEC) return false;
  if (coin.reserveSol < FILLER_MIN_RESERVE_SOL) return false;
  if (coin.buyers.size < FILLER_MIN_BUYERS) return false;
  if (coin.buySol <= 0 || coin.sellSol > 1.0 * coin.buySol) return false;
  if (coin.topBuyerSol > 0.35 * coin.buySol) return false;
  if (coin.creatorBuySol > 0.35 * coin.buySol) return false;
  // Calm right now: neither freefall nor a vertical spike about to revert.
  return recent > 0.9 && recent < 1.15;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > nowTs) nowTs = ts;
    }
    if (firstTs < 0 && nowTs > 0) firstTs = nowTs;
    const elapsed = firstTs < 0 ? 0 : nowTs - firstTs;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- bookkeeping from fills -------------------------------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const wasFiller = pendingBuyFiller.get(fill.client_id) ?? false;
        pendingBuyFiller.delete(fill.client_id);
        if (fill.status === 'filled') {
          const spent = BigInt(fill.quote_lamports);
          filledBuys.set(fill.mint, spent);
          if (!openTrades.has(fill.mint)) {
            openTrades.set(fill.mint, {
              entryTs: nowTs,
              peakRatio: 1,
              filler: wasFiller,
              buyLamports: spent,
            });
          }
        }
      } else {
        pendingSellMints.delete(fill.mint);
        if (fill.status === 'filled') {
          const spent = filledBuys.get(fill.mint) ?? 0n;
          if (spent >= LAMPORTS_PER_SOL / 100n) roundTrips += 1;
          openTrades.delete(fill.mint);
        }
      }
    }

    // ---- ingest events ------------------------------------------------------
    const touched = new Set<string>();
    const batchNetSol = new Map<string, number>(); // buy SOL - sell SOL, this batch
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, newCoin(e.mint, Number(e.timestamp), e.creator));
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        // First seen through a trade (created before the window): age is
        // unknown, so date it from now; the age gates keep us out early.
        coin = newCoin(e.mint, Number(e.timestamp), e.creator);
        coins.set(e.mint, coin);
      }
      const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      coin.trades += 1;
      coin.lastPrice = price;
      if (coin.firstPrice <= 0 && price > 0) coin.firstPrice = price;
      coin.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      batchNetSol.set(e.mint, (batchNetSol.get(e.mint) ?? 0) + (e.is_buy ? sol : -sol));
      if (e.is_buy) {
        coin.buys += 1;
        coin.buyers.add(e.user);
        coin.buySol += sol;
        if (sol > coin.maxBuySol) coin.maxBuySol = sol;
        const userTotal = (coin.userBuySol.get(e.user) ?? 0) + sol;
        coin.userBuySol.set(e.user, userTotal);
        if (userTotal > coin.topBuyerSol) coin.topBuyerSol = userTotal;
        if (e.user === coin.creator) coin.creatorBuySol += sol;
      } else {
        coin.sells += 1;
        coin.sellSol += sol;
        if (e.user === coin.creator) coin.creatorSold = true;
      }
      const last = coin.history[coin.history.length - 1];
      const ts = Number(e.timestamp);
      if (last === undefined || ts - last.ts >= 5) {
        coin.history.push({ ts, price, cumBuySol: coin.buySol, cumSellSol: coin.sellSol });
        if (coin.history.length > 600) coin.history.splice(0, coin.history.length - 600);
      }
      touched.add(e.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry --------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const trade = openTrades.get(mint);
      const price =
        curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : 0;
      if (price <= 0 || holding.cost_lamports <= 0n) continue;
      const valueLamports = Number(holding.token_amount) * price;
      const ratio = valueLamports / Number(holding.cost_lamports);
      if (trade !== undefined && ratio > trade.peakRatio) trade.peakRatio = ratio;
      const coin = coins.get(mint);
      const heldSec = trade === undefined ? MAX_HOLD_SEC : nowTs - trade.entryTs;
      const filler = trade?.filler ?? false;
      const tp = filler ? FILLER_TAKE_PROFIT : TAKE_PROFIT;
      const sl = filler ? FILLER_STOP_LOSS : STOP_LOSS;
      const maxHold = filler ? FILLER_MAX_HOLD_SEC : MAX_HOLD_SEC;
      const trailing =
        !filler &&
        trade !== undefined &&
        trade.peakRatio >= TRAIL_ARM &&
        ratio <= trade.peakRatio * TRAIL_GIVEBACK;
      const creatorDump = coin?.creatorSold ?? false;
      if (ratio >= tp || ratio <= sl || trailing || heldSec >= maxHold || creatorDump) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSellMints.add(mint);
      }
    }

    // ---- entries ------------------------------------------------------------
    if (elapsed > NO_NEW_AFTER_SEC) return orders;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells queued above do not free a committed slot until they fill, so
    // slotsFree is already conservative.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    const committed = roundTrips + openTrades.size + pendingBuyFiller.size;
    const expectedByNow = (TARGET_ROUND_TRIPS * elapsed) / WINDOW_SEC;
    // Front-loaded hard: the 20-coin guardrail is binary, filler is nearly
    // free at 0.011 SOL, so bank round trips early while slots are idle.
    const behindPace = elapsed > 600 && committed < expectedByNow + 8;
    const lateShortfall = elapsed > 12_000 && committed < TARGET_ROUND_TRIPS;
    // Not comfortably ahead of linear pace: relax filler quality.
    const desperate = committed < expectedByNow + 2 || lateShortfall;
    let fillerOpen = 0;
    for (const t of openTrades.values()) if (t.filler) fillerOpen += 1;
    for (const f of pendingBuyFiller.values()) if (f) fillerOpen += 1;

    interface Candidate {
      coin: Coin;
      score: number;
      filler: boolean;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (filledBuys.has(mint) || openTrades.has(mint)) continue;
      if ((buyAttempts.get(mint) ?? 0) >= MAX_BUY_ATTEMPTS) continue;
      let pending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) {
          pending = true;
          break;
        }
      }
      if (pending) continue;
      const coin = coins.get(mint);
      if (coin === undefined) continue;
      // Never buy into a batch that is net-selling this coin hard: that is
      // how a dump in progress first shows up.
      if ((batchNetSol.get(mint) ?? 0) < -0.5) continue;
      const score = qualityScore(coin, nowTs);
      if (score !== null) {
        candidates.push({ coin, score, filler: false });
      } else if ((behindPace || lateShortfall) && fillerOk(coin, nowTs, false)) {
        candidates.push({ coin, score: coin.buyers.size + 100, filler: true });
      } else if ((behindPace || lateShortfall) && desperate && fillerOk(coin, nowTs, true)) {
        candidates.push({ coin, score: coin.buyers.size, filler: true });
      }
    }
    // Quality before filler, then score, then mint for a stable order.
    candidates.sort((a, b) => {
      if (a.filler !== b.filler) return a.filler ? 1 : -1;
      if (b.score !== a.score) return b.score - a.score;
      return a.coin.mint < b.coin.mint ? -1 : 1;
    });

    for (const cand of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (cand.filler) {
        // Filler must not crowd out quality: cap concurrent filler and keep
        // a slot free, unless we are late and still short of the guardrail.
        const maxFiller = lateShortfall ? 4 : 3;
        const keepFree = lateShortfall ? 1 : 2;
        if (fillerOpen >= maxFiller || slotsFree < keepFree) continue;
      }
      const cap = state.maxBuyLamports(cand.coin.mint);
      const wanted = cand.filler
        ? BigInt(Math.round(FILLER_STAKE_SOL * SOL))
        : BigInt(Math.round(MAX_STAKE_SOL * SOL));
      const amount = cap < wanted ? cap : wanted;
      if (amount < LAMPORTS_PER_SOL / 100n) continue; // below guardrail size
      if (freeCash < amount + txFee) continue;
      const clientId = `b${buyAttempts.size}-${cand.coin.mint.slice(0, 8)}-${slot}`;
      orders.push({
        side: 'buy',
        mint: cand.coin.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
      pendingBuyFiller.set(clientId, cand.filler);
      if (cand.filler) fillerOpen += 1;
      buyAttempts.set(cand.coin.mint, (buyAttempts.get(cand.coin.mint) ?? 0) + 1);
      freeCash -= amount + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});

// BTC Ledger bot: dual-window momentum trend follower.
//
// Idea: ETH, SOL and RAY quoted in BTC mostly drift sideways, then break into
// multi-hour runs (the practice window's third day rose 9-11% against BTC).
// This bot only rides a run once it is confirmed on two horizons, and only
// exits when the longer horizon turns clearly negative. Everything else is a
// hold, so in flat or falling markets it stays in cash and keeps its 1 BTC.
//
// Decisions use only past closes (causal). All money math is exact BigInt:
// the bot keeps its own ledger (BTC balance, quantities, latest closes and
// orders waiting to fill) and derives every percent from total holdings E,
// the same way the replay does. No floats, no clock, no randomness, no
// network, no imports, one file, runs as `node main.ts` on Node 22.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;

// After the 0.3% fee: a fill keeps 9970/10000 of the amount.
const FEE_KEEP_NUM = 9970n;
const FEE_KEEP_DEN = 10_000n;

// Signal horizons, in candles (15 minutes each): 12 candles is 3 hours,
// 6 candles is 90 minutes.
const LONG_N = 12;
const SHORT_N = 6;
// Entry needs the 12-candle return above 2.5% AND the 6-candle return above
// 1.5%: the move must be both large and recent (accelerating), which filters
// out slow drifts and dead-cat bounces inside a downtrend.
// Exit needs the 12-candle return below -2.5%.
const ENTRY_LONG_BPS = 250;
const ENTRY_SHORT_BPS = 150;
const EXIT_LONG_BPS = 250;
// Each entry risks a third of total holdings, so three assets can be held at
// once and the account is at most ~99% invested.
const BUY_PCT = 33;
const SELL_PCT = 100;

const HOLD_LINE = '{"action":"hold"}\n';

/** What the bot knows about one asset. */
interface AssetBook {
  closes: bigint[];
  qty: bigint;
  latest: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const books = new Map<string, AssetBook>();
let btc = START_PBTC;

/** floor(q * p / 10^12): the pBTC q units are worth at price p. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

/** floor(x * 9970 / 10000): an amount after the 0.3% fee. */
function afterFee(x: bigint): bigint {
  return (x * FEE_KEEP_NUM) / FEE_KEEP_DEN;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const b of books.values()) {
    if (b.qty > 0n) e += valueOf(b.qty, b.latest);
  }
  return e;
}

/** The BTC still free for a new buy: balance less the spends of buys waiting. */
function freeBtc(): bigint {
  let waiting = 0n;
  for (const b of books.values()) {
    if (b.pending !== null && b.pending.side === 'buy') waiting += b.pending.amount;
  }
  return btc - waiting;
}

function bookOf(asset: string): AssetBook {
  let b = books.get(asset);
  if (b === undefined) {
    b = { closes: [], qty: 0n, latest: 0n, pending: null };
    books.set(asset, b);
  }
  return b;
}

/**
 * One line's decision. First settles this asset's waiting order: it filled
 * at this candle's open when this is the very next step after the decision,
 * otherwise the replay rejected it (the asset had no candle at the next
 * step) and nothing changed. Then the close is recorded and the signal is
 * read from the close history alone.
 *
 * A note on exactness: orders of *other* assets decided last step have
 * already filled at this step's opens, but their opens are not known until
 * those assets' lines arrive. Until then this ledger still counts their
 * spends as cash and their quantities as not yet held, which understates E
 * by at most the 0.3% fee plus one candle of drift on those positions, and
 * makes the buy-affordability check below conservative (waiting buys still
 * count against the balance, waiting sells are not yet credited).
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (c === null || typeof c !== 'object') return HOLD_LINE;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_LINE;
  }
  const book = bookOf(asset);
  const now = BigInt(close);

  // Settle this asset's waiting order, if any.
  const p = book.pending;
  book.pending = null;
  if (p !== null && (t as number) === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * PBTC) / BigInt(open);
      if (q > 0n) {
        btc -= p.amount;
        book.qty += q;
      }
    } else {
      btc += afterFee(valueOf(p.amount, BigInt(open)));
      book.qty -= p.amount;
    }
  }

  book.latest = now;
  book.closes.push(now);
  if (book.closes.length <= LONG_N) return HOLD_LINE;

  const e = equity();
  const holding = book.qty > 0n;
  const closes = book.closes;
  const latest = closes[closes.length - 1]!;
  const longAgo = closes[closes.length - 1 - LONG_N]!;
  const shortAgo = closes[closes.length - 1 - SHORT_N]!;

  // Returns as exact integer comparisons: r > x bps  <=>  now * 10000 > ago * (10000 + x).
  const longUp = latest * 10_000n > longAgo * BigInt(10_000 + ENTRY_LONG_BPS);
  const shortUp = latest * 10_000n > shortAgo * BigInt(10_000 + ENTRY_SHORT_BPS);
  const longDown = latest * 10_000n < longAgo * BigInt(10_000 - EXIT_LONG_BPS);

  if (!holding && longUp && shortUp) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > freeBtc()) return HOLD_LINE;
    book.pending = { side: 'buy', amount: spend, t: t as number };
    return `{"action":"buy","pct":${BUY_PCT}}\n`;
  }
  if (holding && longDown) {
    // A sell of 100% of holdings always covers the whole position: the
    // replay caps the quantity at what is held. Do not stack a second sell
    // on top of one still waiting to fill. (A buy can never be waiting while
    // a position is held: a second buy needs qty == 0, so no case is missed.)
    if (book.pending !== null && book.pending.side === 'sell') return HOLD_LINE;
    let left = book.qty;
    const want = (e * BigInt(SELL_PCT)) / 100n;
    const q = (want * PBTC) / book.latest;
    if (q === 0n) return HOLD_LINE;
    if (q < left) left = q;
    book.pending = { side: 'sell', amount: left, t: t as number };
    return `{"action":"sell","pct":${SELL_PCT}}\n`;
  }
  return HOLD_LINE;
}

/** Lines from stdin, split on "\n" alone; every line is answered in lockstep. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

# Strategy: dual-window momentum trend follower

## Idea

ETH, SOL and RAY quoted in BTC mostly drift sideways, then break into
multi-hour runs. In the practice window (2026-12-01 to 2026-12-04) the first
two days were flat (each asset between −1.6% and +0.6% per day) and the third
day all three rose 9–11% against BTC. A bot that buys every small wiggle
pays 0.3% per trade and bleeds on fees; a bot that buys and holds everything
wins that window but would lose ~9% in a mirror-image down window. This bot
only rides a run once it is confirmed on two horizons, and otherwise stays
in cash.

## Rules (per asset, using only past closes — fully causal)

- Keep the close history of each asset. A decision is possible once 13
  closes exist (the 12-candle lookback needs 13 points).
- **Buy** 33% of total holdings when both hold:
  - 12-candle return (3 hours) above **+2.5%**, and
  - 6-candle return (90 minutes) above **+1.5%**.
  The move must be both large *and* recent (accelerating). Requiring the
  short horizon to confirm filters out slow drifts and dead-cat bounces
  inside a downtrend.
- **Sell** 100% of the position when the 12-candle return falls below
  **−2.5%**.
- Otherwise **hold**. No pyramiding, no trailing stop, no equity stop: in
  research each of those additions lost money to fees and whipsaw on this
  data (see below).

## Parameters

| Parameter | Value | Meaning |
|---|---|---|
| `LONG_N` | 12 candles | 3-hour momentum window |
| `SHORT_N` | 6 candles | 90-minute confirmation window |
| `ENTRY_LONG_BPS` | 250 | enter above +2.5% over 3 h |
| `ENTRY_SHORT_BPS` | 150 | …and above +1.5% over 90 min |
| `EXIT_LONG_BPS` | 250 | exit below −2.5% over 3 h |
| `BUY_PCT` | 33 | buy size, % of total holdings |

All comparisons are exact integer arithmetic on BigInt closes
(`now * 10000 > ago * (10000 + bps)`), so the two grading runs agree
exactly. There is no randomness, no clock and no network.

## Ledger

The bot keeps its own exact ledger, as the replay does: BTC balance,
quantity held per asset, latest close per asset, and the order waiting to
fill for each asset. An order decided on a line fills at that asset's next
candle open, so when a line arrives the bot first settles the waiting order
(filled at this candle's open if this is the very next step, otherwise
rejected — the asset had no candle at the next step), then records the
close and computes total holdings E = BTC + Σ value(qty, latest close).
Buy size is `floor(E × 33 / 100)` and a buy is only sent when it fits in
the BTC balance less waiting buys, so the replay never rejects it for
insufficient funds. A sell of 100% always covers the whole position.

One approximation is documented, not hidden: orders of *other* assets
decided last step have already filled at this step's opens, but their opens
are unknown until those assets' lines arrive. Until then the ledger still
counts their spends as cash and their quantities as not yet held. That
understates E by at most the 0.3% fee plus one candle of drift on those
positions, and makes the buy-affordability check conservative.

## Risk control / why the drawdown stays shallow

- **It is mostly in cash.** On the practice window it traded only on the
  third day (4 trades) and sat out the two flat days entirely, so flat
  markets cost it nothing.
- **High entry bar.** A 2.5%/3 h move is roughly 7× the typical 15-minute
  noise (~0.3–0.45%), so random wiggles do not trigger entries.
- **Two-horizon confirmation.** A bounce inside a downtrend rarely has both
  a strong 3-hour and a strong 90-minute return, so the bot does not catch
  falling knives.
- **One exit rule, no re-entry churn.** The exit only fires on a clear
  3-hour reversal; there is no tight trailing stop to get shaken out of a
  real run by 15-minute noise, and no equity stop to trigger repeated
  sell-and-rebuy cycles (in research a 1–1.5% equity stop produced 120–146
  trades and a score of 0.78–0.81).
- **Position cap.** 33% per asset means at most ~99% invested and no single
  asset can sink the account; a full exit is always one decision away.

## Measured results (practice window, grade-local, `--driver process`)

- Full window: **score 1.035002 BTC, final 1.054348 BTC, worst drawdown
  18348 ppm, 4 trades, 0 rejected decisions.**
- Day 1 (steps 0–95): score 1.000000, 0 trades. Day 2 (96–191): score
  1.000000, 0 trades. Day 3 (192–287): score 1.035002, 4 trades.
- The Python backtester in the research notes reproduces the official
  engine exactly (verified: the momentum baseline scores identically under
  both), and the final bot's backtest matches grade-local to the pBTC.
- Stress tests (same bot, synthetic windows): price-inverted window
  (a mirror-image crash) 1.0000 with 0 trades; shuffled-returns window
  1.0236; returns halved 0.9945; returns ×1.5: 1.0640; returns ×2: 1.0883.
  Neighbouring parameters (thresholds 250/275/300 bps) all score 1.03–1.04
  on the practice window, so the choice is not a knife-edge optimum.

## What it does not do

It does not predict the final window: if 2026-12-11 to 2026-12-14 has no
move above the entry bar, it finishes near 1.000 BTC, which is the safe
floor this strategy is designed to protect. Its edge is asymmetry — it
pays almost nothing to wait, and risks a third of holdings per asset only
when a strong, confirmed run is already under way.

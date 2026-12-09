# LongTail Lens — Solana token risk & momentum screener with a decision log

**Track:** Analytics, data and media (CoinGecko “Long Tail” hackathon, Superteam Earn)

LongTail Lens screens long-tail Solana-ecosystem tokens with **transparent** risk and
momentum scores computed from live CoinGecko data, verifies each token's supply and
mint/freeze authorities **on Solana itself**, and lets you record your research
decisions in a personal log you can export and grade later. Every formula is shown
in the app and in this README — no black boxes, no fabricated numbers.

![Screener](shots/01-screener.png)

## Run it (30 seconds, no build step)

Static HTML/CSS/JS. Any of these work:

```bash
# Option A — local server (recommended)
cd longtail-lens
python3 -m http.server 8000
# open http://localhost:8000

# Option B — any static host (GitHub Pages, Netlify, Vercel…)
# just deploy this folder as-is.

# Option C — open index.html directly in a browser.
```

No API key is required. The app calls CoinGecko's public API keyless (lower rate
limits) and public Solana RPCs. If you have a CoinGecko Analyst/Demo key, paste it
in **Settings** (stored only in your browser's localStorage) or serve the app behind
your own proxy — see `.env.example`. **Never commit a real key.**

## What it does

1. **Live screener** — top 100 Solana-ecosystem tokens from CoinGecko, with search,
   universe presets (Long tail < $500M default, Micro < $50M, All, Watchlist),
   risk/momentum/liquidity sliders, stablecoin hiding, and sortable columns.
2. **Transparent scores** — Liquidity, Momentum and Risk (0–100) per token, with
   every component broken out in the detail drawer (volatility, illiquidity, size,
   ATH drawdown, dilution).
3. **On-chain verification** — the token's Solana mint is resolved from CoinGecko,
   then checked live on Solana: on-chain supply vs CoinGecko's reported supply,
   decimals, and whether mint/freeze authorities are still active.
4. **Solana network strip** — live slot, epoch, epoch progress and recent TPS.
5. **Decision log** — record *watch / research / avoid* with a note; the price and
   scores at decision time are frozen into the entry. Stored in localStorage,
   exportable as JSON or Markdown. Paper-trade your own judgment and grade it.
6. **Honest failure modes** — 5-minute cache with age shown; if the API is
   unreachable the app falls back to a real captured snapshot (`sample-data.js`,
   timestamped) under a clear **SAMPLE** banner. Sample data is never presented
   as live, and decisions made on it are tagged `(sample data)`.

## How CoinGecko API is used

Base: `https://api.coingecko.com/api/v3` (keyless; optional `x-cg-demo-api-key`
header when a key is provided in Settings).

| Endpoint | Used for |
|---|---|
| `GET /coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=24h,7d` | The screener universe: price, market cap, 24h volume, 24h/7d % change, ATH change, FDV, supplies, 7-day hourly sparkline (168 pts) |
| `GET /coins/{id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false` | Resolving the token's Solana mint from `platforms.solana` for the on-chain check |

Attribution: “Data by CoinGecko” appears under the table and in the footer, with a
link to coingecko.com, wherever CoinGecko data is displayed.

## How Solana is used

Read-only JSON-RPC against public endpoints (`https://api.mainnet-beta.solana.com`
with `https://solana-rpc.publicnode.com` fallback; configurable in Settings or via
`?rpc=<url>`). No wallet, signing, or transaction is ever required to view data.

| Method | Used for |
|---|---|
| `getSlot` | Live slot in the network strip |
| `getEpochInfo` | Epoch + epoch progress (and slot fallback) |
| `getRecentPerformanceSamples` | Recent TPS estimate (avg of `numTransactions / samplePeriodSecs`) |
| `getAccountInfo` (`jsonParsed`) | Mint verification: supply, decimals, **mint authority** and **freeze authority** status |
| `getTokenSupply` | Fallback supply source when parsed mint info is unavailable |

The on-chain check compares the mint's actual supply with CoinGecko's reported
supply and flags mismatches > 2%, plus live mint/freeze authorities (an active mint
authority can inflate supply; an active freeze authority can freeze accounts).
Each check links out to Solscan for independent verification.

## Methodology (all formulas)

Inputs per token come from `/coins/markets` (above).

**Liquidity (0–100, higher = healthier)**
```
volMcap   = total_volume / market_cap
liquidity = clamp(50 + 35 × log10(volMcap / 0.05), 0, 100)
```
Anchors: vol/mcap 0.005 → 15 · 0.05 → 50 · 0.5 → 85.

**Momentum (0–100, 50 = flat)**
```
m24 = 50 + 50 × tanh(p24 / 10)
m7  = 50 + 50 × tanh(p7 / 25)
momentum = 0.4 × m24 + 0.6 × m7
```
`tanh` caps outliers so one wild candle cannot dominate the ranking.

**Risk (0–100, higher = riskier)**
```
risk = 0.30·volatility + 0.25·(100 − liquidity) + 0.20·size + 0.15·drawdown + 0.10·dilution
volatility = clamp(dailyVol% / 15 × 100)      dailyVol% = stdev(hourly log-returns in 7d sparkline) × √24 × 100
size       = clamp((9 − log10(market_cap)) / 4 × 100)        $1B → 0 · $10M → 50 · $100k → 100
drawdown   = clamp(−ath_change_percentage)
dilution   = clamp((FDV/market_cap − 1) / 2 × 100)           FDV 3× mcap → 100 (25 if supply data unknown, disclosed)
```

**Signal label:** Momentum ≥ 60 & Risk < 50 → `Momentum ↑` · Momentum ≥ 60 & Risk ≥ 70 →
`Hot but risky` · Momentum < 40 & Risk ≥ 70 → `Weak & risky` · otherwise `Neutral`.

**Stablecoin heuristic (toggle, on by default):** price within 2% of $1 and |7d change| < 2%.

**Limits:** scores describe market structure, not project quality. Volume can be
wash-traded. 7-day volatility misses unlock/news shocks. Keyless data may be cached
up to ~5 minutes (age is displayed). Nothing here is financial advice.

## Screenshots

Captured with headless Chromium against the running app with **live** CoinGecko and
Solana data on 2026-12-06. The build sandbox's network restrictions required routing
API traffic through a local proxy during capture, which is why the RPC endpoint label
reads `localhost`; in normal use it shows the public RPC hostname. All numbers in
the shots are real API responses from capture time.

| | |
|---|---|
| ![Screener sorted by momentum](shots/01-screener.png) | ![Token detail with on-chain check](shots/02-token-detail-onchain.png) |
| ![Decision log](shots/03-decision-log.png) | ![Methodology](shots/04-methodology.png) |

## Project structure

```
index.html      UI shell + methodology section
styles.css      styling (dark, responsive)
app.js          data fetching, scoring, Solana RPC, decision log
sample-data.js  real captured CoinGecko snapshot — offline SAMPLE fallback only
.env.example    optional API-key / RPC configuration (placeholders only)
shots/          screenshots of the running app
demo-script.md  3-minute demo video script + shot list
```

## Deployment notes

- Optional URL params: `?cg=<base>` routes CoinGecko calls through your own proxy;
  `?rpc=<url>` sets a custom Solana RPC. Useful for shared rate-limit management.
- Public RPCs are flaky: the app retries each endpoint once and falls back across
  endpoints; each network stat settles independently so one failure never blanks the UI.

## License / credits

Built for the CoinGecko “Long Tail” hackathon. Market data by
[CoinGecko](https://www.coingecko.com). On-chain data via public Solana RPC.
Not financial advice.

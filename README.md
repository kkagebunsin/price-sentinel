# Price Sentinel

Pre-trade price check for Solana agent trades. Price Sentinel compares a Jupiter swap quote against CoinGecko market prices — onchain, listed, and a 24h pool TWAP — and returns an **ALLOW / REVIEW / BLOCK** verdict before an agent acts.

**Paper-check only.** No wallet, no private key, no signing, no execution. Quotes are read-only (Jupiter Swap API V2 `/order` **without** a `taker`, so no transaction is ever built; legacy V6 `/quote` as fallback). A quote is indicative, not a guaranteed fill — every quote in the output carries its fetch timestamp and route so that limitation is visible, not hidden.

Built for the CoinGecko Long Tail hackathon, AI Agents track (deadline 15 Dec 2026 23:59 UTC).
Planned repo: `github.com/kkagebunsin/price-sentinel` · X: [@mencarialasan3](https://x.com/mencarialasan3)

## Quick start

Requires Node.js 20+.

```bash
npm install
cp .env.example .env        # optional; keyless mode works out of the box
npm run build
npm test                    # 19 unit tests, no network needed

# Live check, 0.1 SOL -> USDC, tested at 0.25x / 1x / 4x sizes
node dist/src/cli.js check --input SOL --output USDC --amount 0.1

# Live check, $10 USDC -> SOL
node dist/src/cli.js check --input USDC --output SOL --amount 10

# Offline replay of a captured fixture (no network, no API key)
node dist/src/cli.js replay --fixture fixtures/liquid-sol-usdc.json

# Dashboard
npm start                   # http://localhost:3000

# MCP server (stdio)
npm run mcp
```

## How it works

```
Jupiter quote (V2 /order, no taker) ─┐
CoinGecko onchain token_price ───────┤
CoinGecko listed simple/price ───────┼─> gap per source (never averaged)
CoinGecko pool OHLCV 24h TWAP ───────┘   + cross-reference spread
        + risk (GT score, mint/freeze, honeypot, holder concentration)
        + data-quality gate (liquidity, pools, decimals, freshness)
        └─> ALLOW / REVIEW / BLOCK, evaluated at 0.25x / 1x / 4x sizes
```

### Three references — and an honest caveat about independence

The two CoinGecko references (onchain `token_price` and listed `simple/price`) are **not fully independent** for long-tail tokens: both are often derived from the same thin pool. That is why there is a third reference — a volume-weighted TWAP computed from the top pool's 24h OHLCV candles — and why gaps are reported **per source** and never silently averaged. If the references disagree with each other beyond the liquidity tier's band, the verdict is REVIEW (`CROSS_REFERENCE_DIVERGENCE`), even if the quote itself looks fine.

### Liquidity-tier thresholds

One global 50/200 bps band would flood thin long-tail tokens with false positives, so thresholds are calibrated per liquidity tier (top-pool reserve):

| Tier | Liquidity | ALLOW gap | REVIEW gap | ALLOW impact | REVIEW impact | Cross-reference band |
|---|---|---|---|---|---|---|
| liquid | ≥ $500k | ≤ 50 bps | ≤ 200 bps | ≤ 0.5% | ≤ 2% | ≤ 100 bps |
| medium | ≥ $50k | ≤ 100 bps | ≤ 400 bps | ≤ 1% | ≤ 3% | ≤ 250 bps |
| thin | < $50k | ≤ 250 bps | ≤ 800 bps | ≤ 2% | ≤ 5% | ≤ 500 bps |

Above the REVIEW band, or with price impact above the tier ceiling, the verdict is BLOCK.

### Data-quality gate

A gap is only as trustworthy as the data behind it, so weak data caps the verdict at REVIEW before any gap test runs:

- Missing onchain reference (but a listed reference exists) → REVIEW (`ONCHAIN_REFERENCE_UNAVAILABLE`)
- No reference at all → BLOCK (`NO_REFERENCE`)
- Missing TWAP third reference → REVIEW (`TWAP_MISSING`)
- Unknown token decimals → REVIEW (`DECIMALS_UNKNOWN`)
- No pools found / unknown liquidity → REVIEW
- Data older than 120s → REVIEW; older than 600s → BLOCK (`STALE_DATA`)
- Liquidity below $1k → BLOCK (`LOW_LIQUIDITY`)
- Risk endpoint unavailable → REVIEW (`RISK_DATA_UNAVAILABLE`), without double-penalising the unknown sub-fields
- Honeypot / active mint or freeze authority → BLOCK (centrally-issued stablecoins are exempt from the authority block — they have issuer controls by design, noted as `STABLECOIN_ISSUER_CONTROLS`)
- Honeypot status `unknown`, GT score < 40, or top-10 holders > 50% → REVIEW

### Size-awareness

The quote is tested at several simulated sizes (default 0.25x, 1x, 4x of the requested amount). Slippage grows with size; the worst size decides the overall verdict. Every quote — with timestamp and route — is appended to the evidence ledger (`data/checks.jsonl`, append-only JSONL).

### Evidence ledger

Every number in the output carries its endpoint, timestamp and age (`evidence[]`). Each check is appended to `data/checks.jsonl` with the verdict, reasons, quotes and per-size results, so a decision can be audited after the fact.

## How CoinGecko API is used

CoinGecko data is the core of the product: it supplies all three reference prices, liquidity, pool context and risk flags. The Jupiter quote is the thing being judged; CoinGecko is the judge.

| Endpoint | Used for |
|---|---|
| `GET /onchain/simple/networks/solana/token_price/{address}` | Onchain reference price for the priced token |
| `GET /simple/price?ids={id}&vs_currencies=usd&include_last_updated_at=true&precision=full` | Listed (aggregated) reference price, with update timestamp |
| `GET /onchain/networks/solana/tokens/{address}?include=top_pools` | Token snapshot, reserve/liquidity, top pools |
| `GET /onchain/networks/solana/tokens/{address}/info` | Risk: GT score, mint/freeze authority, honeypot, holder concentration |
| `GET /onchain/networks/solana/tokens/{address}/pools` | Pool list, reserve, base/quote prices |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=24` | 24h candles → volume-weighted TWAP (third reference) |
| `GET /coins/solana/contract/{address}` | Token decimals fallback |

Configuration is via environment (see `.env.example`): `COINGECKO_PLAN=keyless|demo|pro`, `COINGECKO_API_KEY`, and optional `COINGECKO_BASE_URL` (e.g. a local key-injecting proxy, so the key never enters this process). Responses are cached for 20 seconds; HTTP 429s are retried with exponential back-off (respecting `Retry-After`). No API key is ever hard-coded or committed.

**Keyless reality, verified live on 11 Dec 2026:** without a key, CoinGecko's onchain endpoints above return `401 Requests without API key are not allowed for this endpoint`; only `simple/price` works keyless. Price Sentinel therefore degrades gracefully in keyless mode: the listed price is the single reference, the data-quality gate caps the verdict at REVIEW, and every unavailable endpoint is recorded in `warnings`. With a Demo/Pro/Analyst key the full three-reference check lights up with no code change. **Update 15 Dec 2026:** the complimentary Analyst key arrived and the full three-reference check was captured live the same day (fixtures below, `coingeckoPlan: pro`, zero warnings). Live SOL/USDC: onchain $55.25, listed $55.01, 24h pool TWAP $57.10 — verdict REVIEW (`HONEYPOT_UNKNOWN`, `HOLDER_CONCENTRATION_HIGH`, `TWAP_DIVERGENCE`; quote gap itself `GAP_OK`, impact low). The keyed capture also exposed and fixed three bugs: TWAP read the wrong side of the pool, candle order made data look stale, and the slow-moving 24h TWAP could block a verdict on its own — it is now a review-level context signal (`TWAP_DIVERGENCE`), never a blocker.

Attribution: Price data by CoinGecko. On-chain data provided by GeckoTerminal. Scores, labels and trading decisions computed by Price Sentinel are ours, not CoinGecko fields.

## How Solana is used

- Solana is the chain being checked: token mints, onchain pool data (network `solana`), and Jupiter routing across Solana DEXes (Raydium, Orca, JupiterZ, …).
- Quotes come from Jupiter Swap API V2 (`GET https://api.jup.ag/swap/v2/order`) **without** a `taker`, which returns a quote only and builds no transaction; the legacy V6 `/quote` endpoint is a fallback. The code never sends a `taker`, never calls `/execute` or `/swap`, and never signs anything.
- Amounts are handled in raw token units with per-token decimals resolved from CoinGecko (preset table for SOL/USDC/USDT/BONK/JUP/POPCAT/WIF as a certain fallback); a wrong decimal would corrupt every price by 10^n, so unknown decimals force REVIEW.
- No wallet is connected and no funds move. The agent-facing surface is the MCP server (`price_check`, `token_risk`, `pool_context`), so an autonomous agent can gate its own trades through this check before acting elsewhere.

## Surfaces

- **CLI** — `check`, `batch`, `history`, `replay` (see `node dist/src/cli.js --help`)
- **MCP server (stdio)** — `npm run mcp`; tools: `price_check`, `token_risk`, `pool_context`
- **Dashboard** — `npm start`, then http://localhost:3000 (`/api/check`, `/api/history`, `/api/fixtures`, `/api/fixture?name=…`)
- **Library** — `evaluate()` in `src/check.ts` is pure and unit-tested; `runPriceCheck()` in `src/service.ts` orchestrates fetching

## Fixtures and replay

`fixtures/` holds replay snapshots captured from the live APIs, most recently on 15 Dec 2026 with the Analyst key (`npm run capture-fixtures` re-captures them). Nothing in a fixture is invented: every number came from a live response at capture time, and gaps caused by key-gated endpoints are recorded in the fixture's `provenance.warnings`.

- `liquid-sol-usdc.json` — SOL -> USDC 0.1 SOL, captured live with all three references (onchain $55.25 / listed $55.01 / TWAP $57.10), verdict REVIEW for honeypot-unknown, holder concentration and TWAP divergence — the quote gap itself is `GAP_OK`
- `memecoin-popcat.json` — USDC -> POPCAT $10, captured live with all three references (onchain $0.02260 / listed $0.02250 / TWAP $0.02339), verdict REVIEW (`HONEYPOT_UNKNOWN`, `TWAP_DIVERGENCE`)
- `stale-sol-usdc.json` — derived from the liquid capture by ageing every timestamp by 900s (labelled in the file; no price changed), to exercise the staleness gate → BLOCK

Replay any of them offline: `node dist/src/cli.js replay --fixture fixtures/stale-sol-usdc.json`

## Project layout

```
src/
  coingecko.ts   REST client (Demo/keyless + Pro), 20s cache, 429 back-off
  jupiter.ts     Jupiter V2 quote-only (+ V6 fallback), effective price math
  check.ts       Pure verdict logic: tiers, data-quality gate, risk gate
  service.ts     Orchestration, evidence ledger, env config
  cli.ts         check / batch / history / replay
  mcp.ts         MCP stdio server (price_check, token_risk, pool_context)
  server.ts      HTTP dashboard + JSON API
public/index.html  Dashboard UI
fixtures/          Captured live snapshots for offline replay
scripts/capture-fixtures.ts
tests/check.test.ts  Vitest unit tests for the verdict logic
data/checks.jsonl    Append-only evidence ledger (created at runtime)
```

## What was built from 1 Dec 2026 onwards

Everything in this repository was built during the hackathon window, starting 11 Dec 2026: the verdict engine (liquidity tiers, data-quality gate, risk gate, cross-reference spread), the CoinGecko and Jupiter clients, the CLI/MCP/dashboard surfaces, the evidence ledger, the captured fixtures and the test suite. It is a new project, not a reskin of a Builder Kit recipe (the kit's "24/7 market agent" and trading-screener recipes were read as guidance only and not copied).

## Screenshots

CLI fixture replay (offline, no network — captured live snapshots replayed through the same verdict engine):

![REVIEW verdict, liquid SOL/USDC fixture](docs/cli-review.png)

![Size-aware evidence at 0.25x / 1x / 4x](docs/cli-evidence.png)

![BLOCK verdict, stale-data fixture](docs/cli-block.png)

The screenshots above are from the earlier keyless capture; the current fixtures carry the full three-reference live data captured 15 Dec 2026 with the Analyst key. No live ALLOW is claimed: both live captures honestly verdict REVIEW for the named risk/context reasons, while the stale fixture BLOCKs. To see the dashboard, run `npm start` and open http://localhost:3000, or replay a fixture from the dashboard's "Replay liquid fixture" button.

## Limitations (honest list)

- A Jupiter quote without a `taker` is indicative, not a guaranteed fill; RFQ routes can expire. Quote age is recorded on every result.
- Pool prices are last-trade ratios and can be manipulated in thin pools; listed prices aggregate CEX+DEX. Small spreads on liquid pairs are normal — that is why thresholds scale with liquidity.
- In keyless mode only the listed reference is available, so verdicts are capped at REVIEW. The full check needs a CoinGecko API key.
- Token identity is the mint address, never the symbol (many tokens share tickers).
- This tool judges a proposed trade; it does not execute one, and a verdict is not financial advice.

## License

MIT — see `LICENSE`.

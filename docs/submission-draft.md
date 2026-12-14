# Price Sentinel — Superteam submission draft (DO NOT SUBMIT without final approval)

Prepared 11 Dec 2026. Deadline: 15 Dec 2026 23:59 UTC.
Gate: no public repo, push, video upload, or submit until the final entry
is presented and approved by name.

## Title
Price Sentinel — pre-trade price check for Solana AI agents

## One-liner
Compares a Jupiter swap quote against three CoinGecko references
(onchain, listed, 24h pool TWAP) and returns ALLOW / REVIEW / BLOCK
before an agent trades. Paper-check only: no wallet, no signing.

## Description (paste-ready)
AI agents swapping on Solana trust a single number: the quote. If that
quote is far from the market price, the agent overpays or walks into a
thin, manipulated pool. Price Sentinel checks the quote first.

It takes a read-only Jupiter Swap API V2 quote (no `taker`, so no
transaction is ever built) and compares the effective price against
CoinGecko onchain token price, CoinGecko listed price, and a
volume-weighted 24h TWAP computed from the top pool's OHLCV candles.
The third reference matters: for long-tail tokens the first two often
derive from the same thin pool, so gaps are reported per source and
never silently averaged, and cross-reference divergence caps the
verdict at REVIEW.

Thresholds are calibrated per liquidity tier (liquid / medium / thin),
not one global band, and every check is size-aware: the gap is
evaluated at 0.25x, 1x, and 4x the requested amount. A data-quality
gate caps weak data at REVIEW and names exactly what is missing
(stale data, missing reference, unknown decimals, low liquidity);
honeypot or active mint/freeze authority is BLOCK. Every figure
carries its endpoint, timestamp, and data age in an evidence ledger,
so a judge — or an agent — can audit the decision.

Interfaces: CLI, dashboard (localhost:3000), and an MCP server
(price_check, token_risk, pool_context) so agents can call it
directly. Fixtures replay offline, so everything verifies without an
API key: clone, npm install, npm test (19/19).

Honest limitation: without a CoinGecko API key the onchain endpoints
return 401 and the verdict is capped at REVIEW — by design, weak data
is never upgraded to ALLOW. With the Analyst key the same code lights
up all three references.

## Links (fill at submit time)
- Repo: https://github.com/kkagebunsin3/price-sentinel (not created yet)
- Demo video (≤3:00): TBD — script in docs/demo-script.md
- X: @mencarialasan3

## Checklist before submit
- [ ] Analyst key arrived; re-capture fixtures; re-run live check
- [x] Screenshots: dashboard-review.png + dashboard-block.png taken
      12 Dec from fixture replay (labelled as such in-frame)
- [ ] Screenshot dashboard-allow.png once the Analyst key arrives
      (or submit with REVIEW/BLOCK shots if no key by 14 Dec)
- [ ] Demo video ≤3:00 recorded and approved (Unlisted/Public decision)
- [ ] Final entry presented to user and approved by name (submission gate)
- [ ] Repo created under kkagebunsin3 (VM git auth is geminigisa — login first)
- [ ] No API key, email, or wallet visible in any screenshot/frame

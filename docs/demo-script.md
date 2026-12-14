# Price Sentinel — demo video script (≤3:00) + screenshot shot list

Prepared 11 Dec 2026, before the Analyst key arrives, so recording is not
compressed against the 15 Dec 23:59 UTC submission deadline. The Analyst
form was submitted Fri 11 Dec 14:01 WIB with the key promised within
1 business day — that can land Mon 14 Dec. Everything below can be
recorded keyless today; only scene 3 is re-shot (30 seconds) once the
key is in, to show the full three-reference ALLOW.

## Script (English voiceover, ~390 words ≈ 2:45 at normal pace)

**0:00–0:25 — Problem.** Dashboard on screen, idle.
"An AI agent about to swap on Solana trusts one number: the quote.
If that quote is far from the market price, the agent overpays —
or walks into a thin, manipulated pool. Price Sentinel checks the
quote before the agent acts. Paper-check only: no wallet, no signing,
no execution."

**0:25–1:05 — Live check.** Run SOL→USDC 0.1 SOL in dashboard/CLI.
"Here is a live Jupiter Swap V2 quote for 0.1 SOL, compared against
CoinGecko. Effective price, listed price, gap in basis points —
minus fifteen basis points here — plus price impact, checked at a
quarter, one, and four times the requested size, because a gap that
is fine at ten dollars can be dangerous at ten thousand."

**1:05–1:45 — Why REVIEW, honestly.** Zoom on verdict + warnings.
"Today this verdict is REVIEW, and that is the point. Without an API
key, CoinGecko's onchain endpoints return 401; only the listed price
is available. Price Sentinel never averages references silently and
never upgrades weak data to ALLOW. The data-quality gate caps the
verdict and names exactly what is missing. With a CoinGecko key, the
same code lights up three references: onchain price, listed price,
and a 24-hour volume-weighted TWAP from the top pool's OHLCV — the
third reference matters because for long-tail tokens the first two
often come from the same thin pool."

**1:45–2:20 — BLOCK case.** Replay stale/memecoin fixture.
"Replay a stale fixture and the verdict is BLOCK: data older than
ten minutes, or a gap beyond the liquidity tier's band, stops the
trade. Thresholds are per liquidity tier, not one global number.
Every figure carries its endpoint, timestamp, and data age in an
evidence ledger, so a judge — or an agent — can audit the decision."

**2:20–2:50 — MCP + close.** Show MCP tool list / README quickstart.
"Agents call it over MCP: price_check, token_risk, pool_context.
Humans get the CLI and this dashboard. Fixtures replay offline, so
you can verify everything without a key: clone, npm test, nineteen
of nineteen. Price Sentinel: check the price before your agent
trusts it."

## Screenshot shot list (2–4 required; README names these files)

1. `docs/dashboard-review.png` — keyless SOL→USDC verdict REVIEW with
   gap −14.7 bps and warnings visible. Capturable TODAY.
2. `docs/dashboard-evidence.png` — evidence table / ledger rows with
   endpoint + timestamp + age. Capturable TODAY (fixture replay).
3. `docs/dashboard-allow.png` — full three-reference ALLOW. Needs the
   Analyst key; re-capture fixtures first, then shoot. If the key has
   not arrived by 14 Dec, ship screenshots 1–2 plus a BLOCK fixture
   shot instead — do not fake an ALLOW.
4. Optional: CLI output of the same check, for the README.

## Recording checklist

- [ ] `npm start`, dashboard at http://localhost:3000, replay liquid fixture once to warm the cache
- [ ] Terminal font large; no API key, email, or wallet visible in any frame
- [ ] Record scenes 1, 2, 4, 5 keyless now; leave a 30s gap for scene 3 re-shoot
- [ ] Export ≤3:00; check audio levels; captions if time permits
- [ ] Nothing public (repo/video/submit) until the final entry is presented and approved by name — submission gate

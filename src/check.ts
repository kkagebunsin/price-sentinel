/**
 * check.ts — pure, unit-testable verdict logic for Price Sentinel.
 *
 * No network, no wallet, no signing. Everything in this file is a pure
 * function of its input, so the same snapshot can be replayed offline
 * (see `replay` in the CLI and the fixtures in `fixtures/`).
 *
 * Design notes (from the SubQ review applied 11 Dec 2026):
 * - The two CoinGecko references (onchain token_price and listed simple
 *   price) are NOT fully independent for long-tail tokens — both are often
 *   derived from the same thin pool. A third reference is therefore
 *   required: a volume-weighted TWAP from the top pool's 24h OHLCV.
 *   Gaps are reported per source and never silently averaged.
 * - Thresholds are calibrated per liquidity tier (liquid / medium / thin),
 *   not one global 50/200 bps band — thin long-tail tokens would otherwise
 *   flood REVIEW/BLOCK with false positives.
 * - A data-quality gate runs before the gap test: weak data (missing TWAP,
 *   unknown decimals, too few pools, stale prices) produces REVIEW, not a
 *   confident ALLOW.
 * - Size-awareness: the verdict is evaluated at several simulated sizes;
 *   the worst size decides the overall verdict.
 */

export type Verdict = 'ALLOW' | 'REVIEW' | 'BLOCK';
export type LiquidityTier = 'liquid' | 'medium' | 'thin';

export interface Reference {
  source: string;
  priceUsd: number | null;
  /** ISO timestamp of the underlying data point, if known. */
  at: string | null;
  /** Age of the data point in seconds at check time, if known. */
  ageSec: number | null;
  endpoint: string;
}

export interface RiskInfo {
  gtScore: number | null;
  gtVerified: boolean | null;
  /** "no" | "yes" | null (unknown) */
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** "true" | "false" | "unknown" | null */
  isHoneypot: string | null;
  holdersCount: number | null;
  top10Pct: number | null;
  developerHoldingPct: number | null;
}

export interface QuoteAtSize {
  /** Multiplier of the requested amount (e.g. 0.25, 1, 4). */
  sizeMultiplier: number;
  amountHuman: number;
  inAmount: string;
  outAmount: string;
  effectivePriceUsd: number;
  priceImpactPct: number | null;
  otherAmountThreshold: string | null;
  route: { dex: string; percent: number }[];
  quoteSource: 'jupiter-v2' | 'jupiter-v6';
  fetchedAt: string;
}

export interface EvidenceItem {
  field: string;
  endpoint: string;
  value: number | string | null;
  at: string | null;
  ageSec: number | null;
}

export interface SizeResult {
  sizeMultiplier: number;
  amountHuman: number;
  effectivePriceUsd: number;
  gapOnchainBps: number | null;
  gapListedBps: number | null;
  gapTwapBps: number | null;
  /** Largest absolute gap across the available references. */
  maxAbsGapBps: number | null;
  priceImpactPct: number | null;
  verdict: Verdict;
  reasons: string[];
}

export interface CheckInput {
  inputMint: string;
  outputMint: string;
  inputSymbol: string;
  outputSymbol: string;
  amountHuman: number;
  slippageBps: number;
  /** Price of the priced token from the onchain DEX feed. */
  onchain: Reference;
  /** Price of the priced token from the listed (aggregated) feed. May be null. */
  listed: Reference | null;
  /** Volume-weighted TWAP from the top pool's 24h OHLCV. May be null. */
  twap: Reference | null;
  /** Total reserve (liquidity) in USD of the top pool(s). */
  liquidityUsd: number | null;
  /** Number of pools found for the priced token. */
  poolCount: number;
  /** True when token decimals were resolved (CoinGecko or preset table). */
  decimalsKnown: boolean;
  /** True when the CoinGecko risk endpoint was unavailable (e.g. key-gated). */
  riskUnavailable?: boolean;
  /** True when the priced token is a centrally-issued stablecoin. */
  isStable?: boolean;
  risk: RiskInfo;
  quotes: QuoteAtSize[];
}

export interface VerdictResult {
  verdict: Verdict;
  liquidityTier: LiquidityTier;
  liquidityUsd: number | null;
  poolCount: number;
  maxAbsGapBps: number | null;
  /** Spread between the highest and lowest available reference, in bps. */
  crossSpreadBps: number | null;
  crossDivergenceBps: number | null;
  reasons: string[];
  risk: RiskInfo;
  freshness: {
    onchainAgeSec: number | null;
    listedAgeSec: number | null;
    twapAgeSec: number | null;
    stale: boolean;
  };
  sizes: SizeResult[];
  evidence: EvidenceItem[];
  paperOnly: true;
  checkedAt: string;
}

export const TIER_THRESHOLDS: Record<
  LiquidityTier,
  {
    allowGapBps: number;
    reviewGapBps: number;
    allowImpactPct: number;
    reviewImpactPct: number;
    /** Max spread between independent references before REVIEW. */
    allowCrossBps: number;
  }
> = {
  // Deep, liquid pairs: tight bands are meaningful.
  liquid: { allowGapBps: 50, reviewGapBps: 200, allowImpactPct: 0.5, reviewImpactPct: 2, allowCrossBps: 100 },
  // Mid-liquidity: normal spreads are wider.
  medium: { allowGapBps: 100, reviewGapBps: 400, allowImpactPct: 1, reviewImpactPct: 3, allowCrossBps: 250 },
  // Thin long-tail: wide bands, or everything is a false positive.
  thin: { allowGapBps: 250, reviewGapBps: 800, allowImpactPct: 2, reviewImpactPct: 5, allowCrossBps: 500 },
};

export function liquidityTier(liquidityUsd: number | null): LiquidityTier {
  if (liquidityUsd === null) return 'thin';
  if (liquidityUsd >= 500_000) return 'liquid';
  if (liquidityUsd >= 50_000) return 'medium';
  return 'thin';
}

export function gapBps(effective: number, reference: number | null): number | null {
  if (reference === null || reference === 0 || !Number.isFinite(effective) || !Number.isFinite(reference)) {
    return null;
  }
  return ((effective - reference) / reference) * 10_000;
}

function spreadBps(prices: (number | null)[]): number | null {
  const vals = prices.filter((p): p is number => p !== null && p > 0 && Number.isFinite(p));
  if (vals.length < 2) return null;
  const hi = Math.max(...vals);
  const lo = Math.min(...vals);
  return ((hi - lo) / lo) * 10_000;
}

const rank: Record<Verdict, number> = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };
function worst(a: Verdict, b: Verdict): Verdict {
  return rank[a] >= rank[b] ? a : b;
}

function evaluateSize(
  quote: QuoteAtSize,
  input: CheckInput,
  tier: LiquidityTier,
  crossSpread: number | null,
): SizeResult {
  const t = TIER_THRESHOLDS[tier];
  const reasons: string[] = [];
  let verdict: Verdict = 'ALLOW';

  const gOn = gapBps(quote.effectivePriceUsd, input.onchain.priceUsd);
  const gLi = gapBps(quote.effectivePriceUsd, input.listed?.priceUsd ?? null);
  const gTw = gapBps(quote.effectivePriceUsd, input.twap?.priceUsd ?? null);
  // The 24h TWAP is a slow-moving context reference: in a trending market it
  // legitimately sits percent away from spot, so it never blocks on its own.
  // Blocking gaps are measured against the live references (onchain/listed);
  // a large TWAP gap is surfaced as a review reason below.
  const gaps = [gOn, gLi].filter((g): g is number => g !== null);
  const maxAbs = gaps.length ? Math.max(...gaps.map((g) => Math.abs(g))) : null;

  const block = (code: string) => {
    verdict = 'BLOCK';
    reasons.push(code);
  };
  const review = (code: string) => {
    if (verdict === 'ALLOW') verdict = 'REVIEW';
    reasons.push(code);
  };

  if (maxAbs === null) {
    block('NO_GAP_MEASURABLE');
  } else if (maxAbs > t.reviewGapBps) {
    block('GAP_TOO_LARGE');
  } else if (maxAbs > t.allowGapBps) {
    review('GAP_ELEVATED');
  } else {
    reasons.push('GAP_OK');
  }

  const impact = quote.priceImpactPct;
  if (impact !== null) {
    if (impact > t.reviewImpactPct) block('PRICE_IMPACT_TOO_HIGH');
    else if (impact > t.allowImpactPct) review('PRICE_IMPACT_ELEVATED');
    else reasons.push('LOW_IMPACT');
  } else {
    review('IMPACT_UNKNOWN');
  }

  if (crossSpread !== null && crossSpread > t.allowCrossBps) {
    review('CROSS_REFERENCE_DIVERGENCE');
  }
  if (gTw !== null && Math.abs(gTw) > t.reviewGapBps) {
    review('TWAP_DIVERGENCE');
  }

  return {
    sizeMultiplier: quote.sizeMultiplier,
    amountHuman: quote.amountHuman,
    effectivePriceUsd: quote.effectivePriceUsd,
    gapOnchainBps: gOn,
    gapListedBps: gLi,
    gapTwapBps: gTw,
    maxAbsGapBps: maxAbs,
    priceImpactPct: impact,
    verdict,
    reasons,
  };
}

/**
 * Evaluate a fully-fetched check snapshot. Pure: same input, same output.
 * The data-quality gate runs first; a gap verdict is only as trustworthy
 * as the data behind it.
 */
export function evaluate(input: CheckInput, nowIso: string = new Date().toISOString()): VerdictResult {
  const tier = liquidityTier(input.liquidityUsd);
  const reasons: string[] = [];
  let verdict: Verdict = 'ALLOW';

  const block = (code: string) => {
    verdict = 'BLOCK';
    reasons.push(code);
  };
  const review = (code: string) => {
    if (verdict === 'ALLOW') verdict = 'REVIEW';
    reasons.push(code);
  };

  // ---- Data-quality gate (before trusting any gap) ----
  const hasAnyReference =
    input.onchain.priceUsd !== null ||
    (input.listed?.priceUsd ?? null) !== null ||
    (input.twap?.priceUsd ?? null) !== null;
  if (!hasAnyReference) {
    block('NO_REFERENCE');
  } else if (input.onchain.priceUsd === null) {
    // The onchain feed is key-gated on CoinGecko; in keyless mode the listed
    // price is the only reference. That is usable, but it is a single
    // reference — cap the verdict at REVIEW and say why.
    review('ONCHAIN_REFERENCE_UNAVAILABLE');
  }
  if (input.liquidityUsd !== null && input.liquidityUsd < 1_000) {
    block('LOW_LIQUIDITY');
  }
  if (input.liquidityUsd === null) {
    review('LIQUIDITY_UNKNOWN');
  }
  if (input.poolCount === 0) {
    review('NO_POOLS_FOUND');
  }
  if (!input.decimalsKnown) {
    review('DECIMALS_UNKNOWN');
  }
  if (input.twap === null || input.twap.priceUsd === null) {
    // Weak data: the independent third reference is missing.
    review('TWAP_MISSING');
  }

  // Staleness is judged on the live references only. The TWAP's timestamp is
  // the start of its newest hourly candle, so it is always up to an hour old
  // by construction and must not trip the stale gate.
  const ages = [input.onchain.ageSec, input.listed?.ageSec ?? null].filter(
    (a): a is number => a !== null,
  );
  const maxAge = ages.length ? Math.max(...ages) : null;
  const stale = maxAge !== null && maxAge > 600;
  if (stale) {
    block('STALE_DATA');
  } else if (maxAge !== null && maxAge > 120) {
    review('DATA_AGING');
  }

  // ---- Risk gate ----
  const r = input.risk;
  if (input.riskUnavailable) {
    // Risk endpoint unavailable (e.g. key-gated in keyless mode). That is a
    // data limitation, not evidence the token is risky — REVIEW, and do not
    // double-penalise the unknown sub-fields below.
    review('RISK_DATA_UNAVAILABLE');
  } else {
    if (r.isHoneypot === 'true') block('HONEYPOT');
    else if (r.isHoneypot === 'unknown' || r.isHoneypot === null) review('HONEYPOT_UNKNOWN');
    if (input.isStable) {
      // Centrally-issued stablecoins have mint/freeze authority by design;
      // blocking them for it would be a false positive. Note it, don't block.
      if (r.mintAuthority === 'yes' || r.freezeAuthority === 'yes') {
        reasons.push('STABLECOIN_ISSUER_CONTROLS');
      }
    } else {
      if (r.mintAuthority === 'yes') block('MINT_AUTHORITY_ACTIVE');
      else if (r.mintAuthority === null) review('MINT_AUTHORITY_UNKNOWN');
      if (r.freezeAuthority === 'yes') block('FREEZE_AUTHORITY_ACTIVE');
      else if (r.freezeAuthority === null) review('FREEZE_AUTHORITY_UNKNOWN');
    }
    if (r.gtScore !== null && r.gtScore < 40) review('LOW_GT_SCORE');
    if (r.top10Pct !== null && r.top10Pct > 50) review('HOLDER_CONCENTRATION_HIGH');
  }

  // ---- Cross-reference spread (all available references) ----
  const crossSpread = spreadBps([input.onchain.priceUsd, input.listed?.priceUsd ?? null]);
  const crossDivergence =
    input.listed?.priceUsd != null
      ? gapBps(input.listed.priceUsd, input.onchain.priceUsd)
      : null;

  // ---- Per-size evaluation; the worst size decides ----
  const sizes = input.quotes.map((q) => evaluateSize(q, input, tier, crossSpread));
  for (const s of sizes) {
    verdict = worst(verdict, s.verdict);
    for (const code of s.reasons) {
      if (!reasons.includes(code)) reasons.push(code);
    }
  }
  if (sizes.length === 0) {
    block('NO_QUOTE');
  }

  const maxAbsGap =
    sizes.length && sizes.some((s) => s.maxAbsGapBps !== null)
      ? Math.max(...sizes.filter((s) => s.maxAbsGapBps !== null).map((s) => s.maxAbsGapBps as number))
      : null;

  const evidence: EvidenceItem[] = [
    { field: 'referencePriceUsd.onchain', endpoint: input.onchain.endpoint, value: input.onchain.priceUsd, at: input.onchain.at, ageSec: input.onchain.ageSec },
    { field: 'referencePriceUsd.listed', endpoint: input.listed?.endpoint ?? 'n/a', value: input.listed?.priceUsd ?? null, at: input.listed?.at ?? null, ageSec: input.listed?.ageSec ?? null },
    { field: 'referencePriceUsd.twap24h', endpoint: input.twap?.endpoint ?? 'n/a', value: input.twap?.priceUsd ?? null, at: input.twap?.at ?? null, ageSec: input.twap?.ageSec ?? null },
    { field: 'liquidityUsd', endpoint: 'GET /onchain/networks/solana/tokens/{address}', value: input.liquidityUsd, at: nowIso, ageSec: input.onchain.ageSec },
    { field: 'poolCount', endpoint: 'GET /onchain/networks/solana/tokens/{address}/pools', value: input.poolCount, at: nowIso, ageSec: null },
  ];
  for (const q of input.quotes) {
    evidence.push({
      field: `quote.${q.sizeMultiplier}x.effectivePriceUsd`,
      endpoint: q.quoteSource === 'jupiter-v2' ? 'GET https://api.jup.ag/swap/v2/order' : 'GET https://quote-api.jup.ag/v6/quote',
      value: q.effectivePriceUsd,
      at: q.fetchedAt,
      ageSec: null,
    });
  }

  return {
    verdict,
    liquidityTier: tier,
    liquidityUsd: input.liquidityUsd,
    poolCount: input.poolCount,
    maxAbsGapBps: maxAbsGap,
    crossSpreadBps: crossSpread,
    crossDivergenceBps: crossDivergence,
    reasons,
    risk: r,
    freshness: {
      onchainAgeSec: input.onchain.ageSec,
      listedAgeSec: input.listed?.ageSec ?? null,
      twapAgeSec: input.twap?.ageSec ?? null,
      stale,
    },
    sizes,
    evidence,
    paperOnly: true,
    checkedAt: nowIso,
  };
}

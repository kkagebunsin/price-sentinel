/**
 * service.ts — orchestration: fetch CoinGecko + Jupiter, build the check
 * snapshot, evaluate it with check.ts, and append to the evidence ledger.
 *
 * Paper-check only: no wallet, no private key, no taker, no /execute,
 * no signing. Jupiter quotes are quote-only (`/swap/v2/order` without a
 * taker, V6 `/quote` as fallback).
 *
 * Keyless reality (verified live 11 Dec 2026): CoinGecko's onchain
 * endpoints (token_price, token data, token info, pools, OHLCV) return
 * 401 without an API key; only simple/price works keyless. The service
 * therefore degrades gracefully: each unavailable endpoint is recorded in
 * `warnings`, the corresponding reference is null, and the data-quality
 * gate in check.ts caps the verdict at REVIEW. With a Demo/Pro/Analyst
 * key the full three-reference check lights up with no code change.
 */

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CoinGeckoClient,
  KNOWN_COIN_IDS,
  KNOWN_DECIMALS,
  STABLE_MINTS,
  type CoinGeckoPlan,
  type TokenData,
  type TokenRisk,
} from './coingecko.js';
import { effectivePrice, quoteAtSizes, type JupiterQuote } from './jupiter.js';
import {
  evaluate,
  type CheckInput,
  type Reference,
  type VerdictResult,
  type QuoteAtSize,
} from './check.js';

export interface PriceCheckOptions {
  inputMint: string;
  outputMint: string;
  amountHuman: number;
  slippageBps?: number;
  /** Size multipliers of the requested amount (default [0.25, 1, 4]). */
  sizes?: number[];
  coingeckoPlan?: CoinGeckoPlan;
  coingeckoApiKey?: string;
  jupiterApiKey?: string;
  ledgerPath?: string | null;
  /** Skip the multi-size Jupiter calls (single size = 1). */
  singleSize?: boolean;
}

export interface PriceCheckOutcome {
  input: { inputMint: string; outputMint: string; amountHuman: number; slippageBps: number };
  checkInput: CheckInput;
  result: VerdictResult;
  quotes: JupiterQuote[];
  warnings: string[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
// Works both from src/ (tsx) and dist/src/ (built): find the project root.
function findRoot(): string {
  for (const cand of [join(HERE, '..'), join(HERE, '..', '..')]) {
    if (existsSync(join(cand, 'package.json'))) return cand;
  }
  return join(HERE, '..');
}
const ROOT = findRoot();

const SYMBOL_BY_MINT: Record<string, string> = {
  So11111111111111111111111111111111111111112: 'SOL',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'BONK',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 'JUP',
  '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr': 'POPCAT',
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: 'WIF',
};

export function loadEnv(path = join(ROOT, '.env')): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

export function configFromEnv(): {
  plan: CoinGeckoPlan;
  apiKey: string | undefined;
  baseUrl: string | undefined;
  jupiterApiKey: string | undefined;
  ledgerPath: string | null;
} {
  const env = { ...process.env, ...loadEnv() };
  const plan = (env.COINGECKO_PLAN as CoinGeckoPlan) || 'keyless';
  return {
    plan: ['keyless', 'demo', 'pro'].includes(plan) ? plan : 'keyless',
    apiKey: env.COINGECKO_API_KEY || undefined,
    baseUrl: env.COINGECKO_BASE_URL || undefined,
    jupiterApiKey: env.JUPITER_API_KEY || undefined,
    ledgerPath: env.LEDGER_PATH === '' ? null : (env.LEDGER_PATH ?? join(ROOT, 'data', 'checks.jsonl')),
  };
}

function ageSec(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((now.getTime() - t) / 1000));
}

/** Run a fetch, converting any failure into a warning + null. */
async function safe<T>(
  label: string,
  warnings: string[],
  fn: () => Promise<T>,
): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

const EMPTY_RISK: TokenRisk = {
  gtScore: null,
  gtVerified: null,
  mintAuthority: null,
  freezeAuthority: null,
  isHoneypot: null,
  holdersCount: null,
  top10Pct: null,
  developerHoldingPct: null,
  decimals: null,
};

/** Resolve token decimals from CoinGecko, then the preset table. */
async function resolveDecimals(
  cg: CoinGeckoClient,
  mint: string,
  infoDecimals: number | null,
  dataDecimals: number | null,
  warnings: string[],
): Promise<{ decimals: number; known: boolean }> {
  if (infoDecimals !== null) return { decimals: infoDecimals, known: true };
  if (dataDecimals !== null) return { decimals: dataDecimals, known: true };
  if (KNOWN_DECIMALS[mint] !== undefined) return { decimals: KNOWN_DECIMALS[mint], known: true };
  const fromContract = await safe('decimals', warnings, () => cg.coinContractDecimals(mint));
  if (fromContract !== null && fromContract !== undefined) return { decimals: fromContract, known: true };
  return { decimals: 9, known: false };
}

export async function runPriceCheck(opts: PriceCheckOptions): Promise<PriceCheckOutcome> {
  const now = new Date();
  const nowIso = now.toISOString();
  const slippageBps = opts.slippageBps ?? 50;
  const sizes = opts.singleSize ? [1] : (opts.sizes ?? [0.25, 1, 4]);
  const cfg = configFromEnv();
  const cg = new CoinGeckoClient({
    plan: opts.coingeckoPlan ?? cfg.plan,
    apiKey: opts.coingeckoApiKey ?? cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
  const jupiterKey = opts.jupiterApiKey ?? cfg.jupiterApiKey;
  const warnings: string[] = [];

  const { inputMint, outputMint, amountHuman } = opts;
  const inputIsStable = STABLE_MINTS.has(inputMint);
  const outputIsStable = STABLE_MINTS.has(outputMint);
  // The token whose USD price we compare against: the non-stable side.
  const pricedMint = inputIsStable && !outputIsStable ? outputMint : inputMint;

  // ---- CoinGecko references (each endpoint degrades independently) ----
  const [priceRows, tokenData, tokenInfo, pools] = await Promise.all([
    safe('token_price', warnings, () => cg.tokenPrice([pricedMint])),
    safe('token_data', warnings, () => cg.tokenData(pricedMint)),
    safe('token_info', warnings, () => cg.tokenInfo(pricedMint)),
    safe('token_pools', warnings, () => cg.tokenPools(pricedMint)),
  ]);
  const priceRow = priceRows?.[0] ?? null;
  const data: TokenData | null = tokenData;
  const riskUnavailable = tokenInfo === null;
  const risk: TokenRisk = tokenInfo ?? EMPTY_RISK;
  const poolList = pools ?? [];

  const topPool = [...poolList]
    .filter((p) => p.reserveUsd !== null)
    .sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0];
  // Onchain price: dedicated endpoint, else token data, else the top pool's
  // own base/quote price for the priced token.
  const poolPriceUsd =
    topPool === undefined
      ? null
      : topPool.baseMint === pricedMint
        ? topPool.basePriceUsd
        : topPool.quoteMint === pricedMint
          ? topPool.quotePriceUsd
          : null;
  const onchainPrice = priceRow?.priceUsd ?? data?.priceUsd ?? poolPriceUsd ?? null;

  // Listed (aggregated) price, when the token has a CoinGecko id.
  let listed: Reference | null = null;
  const coinId = KNOWN_COIN_IDS[pricedMint];
  if (coinId) {
    const simple = await safe('simple_price', warnings, () => cg.simplePrice([coinId]));
    const row = simple?.[coinId];
    if (row?.usd != null) {
      listed = {
        source: 'coingecko-simple-price',
        priceUsd: row.usd,
        at: row.lastUpdatedAt,
        ageSec: ageSec(row.lastUpdatedAt, now),
        endpoint: 'GET /simple/price?ids={id}&vs_currencies=usd&include_last_updated_at=true&precision=full',
      };
    }
  }

  // ---- Third reference: volume-weighted TWAP from the top pool's 24h OHLCV ----
  let twap: Reference | null = null;
  if (topPool) {
    const ohlcv = await safe('pool_ohlcv', warnings, () =>
      cg.poolOhlcv(topPool.address, 'hour', 24, topPool.quoteMint === pricedMint ? 'quote' : 'base'),
    );
    if (ohlcv?.twapUsd != null) {
      twap = {
        source: 'coingecko-pool-ohlcv-twap24h',
        priceUsd: ohlcv.twapUsd,
        at: ohlcv.lastCandleAt,
        ageSec: ageSec(ohlcv.lastCandleAt, now),
        endpoint: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=24',
      };
    }
  }

  const liquidityUsd = data?.totalReserveUsd ?? priceRow?.totalReserveUsd ?? topPool?.reserveUsd ?? null;

  // ---- Decimals ----
  const inDec = await resolveDecimals(
    cg,
    inputMint,
    inputMint === pricedMint ? risk.decimals : null,
    inputMint === pricedMint ? (data?.decimals ?? null) : null,
    warnings,
  );
  const outDec = await resolveDecimals(
    cg,
    outputMint,
    outputMint === pricedMint ? risk.decimals : null,
    outputMint === pricedMint ? (data?.decimals ?? null) : null,
    warnings,
  );

  // For token->token trades we need the output token's USD price to express
  // the effective price in USD.
  let outputRefUsd: number | null = null;
  if (!inputIsStable && !outputIsStable) {
    const rows = await safe('output_token_price', warnings, () => cg.tokenPrice([outputMint]));
    outputRefUsd = rows?.[0]?.priceUsd ?? null;
  }

  // ---- Jupiter quotes at several sizes ----
  const inDecimals = inDec.decimals;
  const baseRaw = BigInt(Math.round(amountHuman * 10 ** inDecimals));
  const rawQuotes = await quoteAtSizes(inputMint, outputMint, baseRaw, sizes, slippageBps, jupiterKey);
  const quotes: QuoteAtSize[] = rawQuotes.map((q, i) => {
    const { inHuman, outHuman, inputPriceInOutput } = effectivePrice(q, inDecimals, outDec.decimals);
    let effectivePriceUsd: number;
    if (outputIsStable) {
      effectivePriceUsd = inputPriceInOutput; // USDC per input token
    } else if (inputIsStable) {
      effectivePriceUsd = inHuman > 0 && outHuman > 0 ? inHuman / outHuman : NaN; // USDC per output token
    } else {
      effectivePriceUsd =
        Number.isFinite(inputPriceInOutput) && outputRefUsd !== null
          ? inputPriceInOutput * outputRefUsd
          : NaN;
    }
    return {
      sizeMultiplier: sizes[i],
      amountHuman: amountHuman * sizes[i],
      inAmount: q.inAmount,
      outAmount: q.outAmount,
      effectivePriceUsd,
      priceImpactPct: q.priceImpactPct,
      otherAmountThreshold: q.otherAmountThreshold,
      route: q.routePlan,
      quoteSource: q.source,
      fetchedAt: q.fetchedAt,
    };
  });

  const onchain: Reference = {
    source: 'coingecko-onchain-token_price',
    priceUsd: onchainPrice,
    at: nowIso,
    ageSec: null, // token_price carries no update timestamp; age is unknown, not zero
    endpoint: 'GET /onchain/simple/networks/solana/token_price/{address}',
  };

  const checkInput: CheckInput = {
    inputMint,
    outputMint,
    inputSymbol: SYMBOL_BY_MINT[inputMint] ?? data?.symbol ?? inputMint.slice(0, 8),
    outputSymbol: SYMBOL_BY_MINT[outputMint] ?? outputMint.slice(0, 8),
    amountHuman,
    slippageBps,
    onchain,
    listed,
    twap,
    liquidityUsd,
    poolCount: poolList.length,
    decimalsKnown: inDec.known && outDec.known,
    riskUnavailable,
    isStable: STABLE_MINTS.has(pricedMint),
    risk: {
      gtScore: risk.gtScore,
      gtVerified: risk.gtVerified,
      mintAuthority: risk.mintAuthority,
      freezeAuthority: risk.freezeAuthority,
      isHoneypot: risk.isHoneypot,
      holdersCount: risk.holdersCount,
      top10Pct: risk.top10Pct,
      developerHoldingPct: risk.developerHoldingPct,
    },
    quotes,
  };

  const result = evaluate(checkInput, nowIso);

  const outcome: PriceCheckOutcome = {
    input: { inputMint, outputMint, amountHuman, slippageBps },
    checkInput,
    result,
    quotes: rawQuotes,
    warnings,
  };

  const ledgerPath = opts.ledgerPath === undefined ? cfg.ledgerPath : opts.ledgerPath;
  if (ledgerPath) appendLedger(ledgerPath, outcome);
  return outcome;
}

/** Evaluate a previously captured snapshot without any network access. */
export function runPriceCheckFromSnapshot(snapshot: {
  checkInput: CheckInput;
}): VerdictResult {
  return evaluate(snapshot.checkInput, snapshot.checkInput.quotes[0]?.fetchedAt ?? new Date().toISOString());
}

export function appendLedger(path: string, outcome: PriceCheckOutcome): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const entry = {
      checkedAt: outcome.result.checkedAt,
      inputMint: outcome.input.inputMint,
      outputMint: outcome.input.outputMint,
      amountHuman: outcome.input.amountHuman,
      slippageBps: outcome.input.slippageBps,
      verdict: outcome.result.verdict,
      liquidityTier: outcome.result.liquidityTier,
      maxAbsGapBps: outcome.result.maxAbsGapBps,
      crossSpreadBps: outcome.result.crossSpreadBps,
      reasons: outcome.result.reasons,
      warnings: outcome.warnings,
      quotes: outcome.quotes.map((q) => ({
        source: q.source,
        inAmount: q.inAmount,
        outAmount: q.outAmount,
        priceImpactPct: q.priceImpactPct,
        route: q.routePlan,
        fetchedAt: q.fetchedAt,
      })),
      sizes: outcome.result.sizes,
    };
    appendFileSync(path, JSON.stringify(entry) + '\n');
  } catch (err) {
    console.error(`[price-sentinel] failed to append ledger ${path}: ${String(err)}`);
  }
}

export function readHistory(path: string, limit = 20): unknown[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
  return lines
    .slice(-limit)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function writeJsonFile(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
}

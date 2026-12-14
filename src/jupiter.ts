/**
 * jupiter.ts — Jupiter Swap API quotes, READ-ONLY.
 *
 * Primary: Swap API V2 `GET /swap/v2/order` WITHOUT a `taker` — that returns
 * a quote only, no transaction. Fallback: legacy V6 `/quote` (verified live
 * at build time; V1 is no longer actively maintained per Jupiter docs).
 *
 * This module NEVER sends a taker, NEVER calls /execute or /swap, and NEVER
 * signs anything. A quote is indicative, not a guaranteed fill — the verdict
 * logic treats it as such (freshness is recorded on every quote).
 *
 * Docs: https://developers.jup.ag/docs/swap
 */

export interface JupiterQuote {
  source: 'jupiter-v2' | 'jupiter-v6';
  inMint: string;
  outMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string | null;
  priceImpactPct: number | null;
  routePlan: { dex: string; percent: number }[];
  router: string | null;
  contextSlot: number | null;
  fetchedAt: string;
}

const V2_BASE = 'https://api.jup.ag/swap/v2';
const V6_BASE = 'https://quote-api.jup.ag/v6';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

async function fetchJson(url: string, apiKey?: string): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Jupiter ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

/** V2 quote-only order request (no taker => no transaction is built). */
export async function quoteV2(
  inputMint: string,
  outputMint: string,
  amountRaw: string,
  slippageBps = 50,
  apiKey?: string,
): Promise<JupiterQuote> {
  const qs = new URLSearchParams({ inputMint, outputMint, amount: amountRaw, slippageBps: String(slippageBps) });
  const data = (await fetchJson(`${V2_BASE}/order?${qs}`, apiKey)) as Record<string, unknown>;
  const routePlan = Array.isArray(data.routePlan)
    ? (data.routePlan as Record<string, unknown>[]).map((step) => {
        const swap = (step.swapInfo ?? {}) as Record<string, unknown>;
        return {
          dex: String(swap.label ?? swap.ammKey ?? 'unknown'),
          percent: num(step.percent) ?? 0,
        };
      })
    : [];
  return {
    source: 'jupiter-v2',
    inMint: inputMint,
    outMint: outputMint,
    inAmount: String(data.inAmount ?? amountRaw),
    outAmount: String(data.outAmount ?? ''),
    otherAmountThreshold: data.otherAmountThreshold != null ? String(data.otherAmountThreshold) : null,
    priceImpactPct: num(data.priceImpactPct),
    routePlan,
    router: typeof data.router === 'string' ? data.router : null,
    contextSlot: num(data.contextSlot),
    fetchedAt: new Date().toISOString(),
  };
}

/** Legacy V6 quote (fallback only). */
export async function quoteV6(
  inputMint: string,
  outputMint: string,
  amountRaw: string,
  slippageBps = 50,
  apiKey?: string,
): Promise<JupiterQuote> {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amountRaw,
    slippageBps: String(slippageBps),
  });
  const data = (await fetchJson(`${V6_BASE}/quote?${qs}`, apiKey)) as Record<string, unknown>;
  const routePlan = Array.isArray(data.routePlan)
    ? (data.routePlan as Record<string, unknown>[]).map((step) => {
        const swap = (step.swapInfo ?? {}) as Record<string, unknown>;
        return {
          dex: String(swap.label ?? swap.ammKey ?? 'unknown'),
          percent: num(step.percent) ?? 0,
        };
      })
    : [];
  return {
    source: 'jupiter-v6',
    inMint: inputMint,
    outMint: outputMint,
    inAmount: String(data.inAmount ?? amountRaw),
    outAmount: String(data.outAmount ?? ''),
    otherAmountThreshold: data.otherAmountThreshold != null ? String(data.otherAmountThreshold) : null,
    priceImpactPct: num(data.priceImpactPct),
    routePlan,
    router: null,
    contextSlot: num(data.contextSlot),
    fetchedAt: new Date().toISOString(),
  };
}

/** Try V2 first, fall back to V6 if V2 fails. */
export async function getQuote(
  inputMint: string,
  outputMint: string,
  amountRaw: string,
  slippageBps = 50,
  apiKey?: string,
): Promise<JupiterQuote> {
  try {
    return await quoteV2(inputMint, outputMint, amountRaw, slippageBps, apiKey);
  } catch (err) {
    const v6 = await quoteV6(inputMint, outputMint, amountRaw, slippageBps, apiKey);
    (v6 as unknown as Record<string, unknown>).fallbackFromV2Error = String(err);
    return v6;
  }
}

/**
 * Effective price of the input token, expressed in units of the output token.
 * e.g. SOL -> USDC gives USDC per SOL; USDC -> TOKEN gives TOKEN per USDC.
 */
export function effectivePrice(
  quote: JupiterQuote,
  inDecimals: number,
  outDecimals: number,
): { inHuman: number; outHuman: number; inputPriceInOutput: number } {
  const inHuman = Number(BigInt(quote.inAmount)) / 10 ** inDecimals;
  const outHuman = Number(BigInt(quote.outAmount)) / 10 ** outDecimals;
  return { inHuman, outHuman, inputPriceInOutput: inHuman > 0 ? outHuman / inHuman : NaN };
}

/** Fetch quotes at several size multipliers of a base raw amount. Keyless V2 is 0.5 req/s, so we pace calls. */
export async function quoteAtSizes(
  inputMint: string,
  outputMint: string,
  baseAmountRaw: bigint,
  multipliers: number[],
  slippageBps = 50,
  apiKey?: string,
): Promise<JupiterQuote[]> {
  const out: JupiterQuote[] = [];
  for (let i = 0; i < multipliers.length; i++) {
    if (i > 0) await sleep(2100); // respect keyless 0.5 req/s
    const amount = (baseAmountRaw * BigInt(Math.round(multipliers[i] * 1000))) / 1000n;
    out.push(await getQuote(inputMint, outputMint, amount.toString(), slippageBps, apiKey));
  }
  return out;
}

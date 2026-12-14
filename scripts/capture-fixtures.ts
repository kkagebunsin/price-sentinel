/**
 * capture-fixtures.ts — capture REAL live data once and store it as
 * timestamped replay fixtures. Nothing here is invented: every number in a
 * fixture came from a live CoinGecko / Jupiter response at capture time.
 *
 *   npm run capture-fixtures
 *
 * Cases:
 *   1. liquid-sol-usdc — SOL -> USDC 0.1 SOL (deep pair).
 *   2. memecoin-popcat — USDC -> POPCAT $10 (memecoin; the thin-token case
 *      will be re-captured with the Analyst API key, because CoinGecko's
 *      onchain pool-discovery endpoints are key-gated in keyless mode).
 *   3. stale-sol-usdc — derived from fixture 1 by ageing every timestamp
 *      by 900s, labelled as derived, to exercise the staleness gate.
 *
 * In keyless mode the CoinGecko onchain endpoints return 401; those gaps
 * are recorded in the fixture provenance as warnings, never papered over.
 * Re-run this script with COINGECKO_PLAN=demo|pro and a key to refresh the
 * fixtures with the full three-reference data.
 */
import { runPriceCheck, configFromEnv, writeJsonFile } from '../src/service.js';
import { join } from 'node:path';

const ROOT = join(new URL('.', import.meta.url).pathname, '..');
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const POPCAT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';

interface FixtureFile {
  kind: 'price-sentinel-fixture';
  version: 1;
  name: string;
  capturedAt: string;
  derivedFrom?: string;
  derivation?: string;
  input: { inputMint: string; outputMint: string; amountHuman: number; slippageBps: number };
  checkInput: unknown;
  result: unknown;
  provenance: { coingeckoPlan: string; endpoints: string[]; warnings: string[] };
}

async function capture(
  name: string,
  inputMint: string,
  outputMint: string,
  amountHuman: number,
): Promise<FixtureFile | null> {
  try {
    const outcome = await runPriceCheck({
      inputMint,
      outputMint,
      amountHuman,
      slippageBps: 50,
      ledgerPath: null,
    });
    return {
      kind: 'price-sentinel-fixture',
      version: 1,
      name,
      capturedAt: outcome.result.checkedAt,
      input: outcome.input,
      checkInput: outcome.checkInput,
      result: outcome.result,
      provenance: {
        coingeckoPlan: configFromEnv().plan,
        endpoints: outcome.result.evidence.map((e) => e.endpoint),
        warnings: outcome.warnings,
      },
    };
  } catch (err) {
    console.error(`${name} capture failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function deriveStale(liquid: FixtureFile): FixtureFile {
  const aged = JSON.parse(JSON.stringify(liquid)) as FixtureFile;
  const shift = (iso: string | null): string | null => {
    if (!iso) return iso;
    return new Date(new Date(iso).getTime() - 900_000).toISOString();
  };
  const ci = aged.checkInput as Record<string, unknown>;
  for (const key of ['onchain', 'listed', 'twap']) {
    const ref = ci[key] as Record<string, unknown> | null;
    if (ref) {
      ref.at = shift(ref.at as string | null);
      ref.ageSec = typeof ref.ageSec === 'number' ? ref.ageSec + 900 : 900;
    }
  }
  return {
    ...aged,
    name: 'stale-sol-usdc',
    derivedFrom: 'liquid-sol-usdc',
    derivation:
      'All timestamps in the live liquid-sol-usdc capture were aged by 900s to simulate stale data. No price was changed or invented.',
  };
}

async function main(): Promise<void> {
  const liquid = await capture('liquid-sol-usdc', SOL, USDC, 0.1);
  if (liquid) {
    writeJsonFile(join(ROOT, 'fixtures', 'liquid-sol-usdc.json'), liquid);
    console.log(
      `wrote fixtures/liquid-sol-usdc.json — verdict ${String((liquid.result as Record<string, unknown>).verdict)}, warnings ${liquid.provenance.warnings.length}`,
    );
  }
  const memecoin = await capture('memecoin-popcat', USDC, POPCAT, 10);
  if (memecoin) {
    writeJsonFile(join(ROOT, 'fixtures', 'memecoin-popcat.json'), memecoin);
    console.log(
      `wrote fixtures/memecoin-popcat.json — verdict ${String((memecoin.result as Record<string, unknown>).verdict)}, warnings ${memecoin.provenance.warnings.length}`,
    );
  }
  if (liquid) {
    const stale = deriveStale(liquid);
    const { evaluate } = await import('../src/check.js');
    stale.result = evaluate(stale.checkInput as never, liquid.capturedAt);
    writeJsonFile(join(ROOT, 'fixtures', 'stale-sol-usdc.json'), stale);
    console.log(
      `wrote fixtures/stale-sol-usdc.json — verdict ${String((stale.result as Record<string, unknown>).verdict)}`,
    );
  }
  if (!liquid && !memecoin) {
    console.error('All live captures failed — no fixtures written.');
    process.exit(1);
  }
}

void main();

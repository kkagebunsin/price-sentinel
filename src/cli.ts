#!/usr/bin/env node
/**
 * cli.ts — Price Sentinel command line.
 *
 *   price-sentinel check --input <mint> --output <mint> --amount <human> [--slippage 50] [--sizes 0.25,1,4] [--fixture name] [--json] [--no-ledger]
 *   price-sentinel batch --file checks.json
 *   price-sentinel history [--limit 20]
 *   price-sentinel replay --fixture fixtures/liquid-sol-usdc.json
 *
 * Paper-check only: quotes are read-only (Jupiter /order without a taker).
 * No wallet, no signing, no execution.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  runPriceCheck,
  runPriceCheckFromSnapshot,
  readHistory,
  configFromEnv,
  type PriceCheckOptions,
} from './service.js';
import type { CheckInput } from './check.js';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const PRESETS: Record<string, string> = {
  SOL,
  USDC,
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
};

function resolveMint(s: string): string {
  return PRESETS[s.toUpperCase()] ?? s;
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const eq = key.indexOf('=');
      if (eq >= 0) out[key.slice(0, eq)] = key.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
      else out[key] = true;
    }
  }
  return out;
}

function fmtBps(v: number | null): string {
  return v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(1)} bps`;
}

function printSummary(outcome: Awaited<ReturnType<typeof runPriceCheck>>): void {
  const r = outcome.result;
  const s = outcome.checkInput;
  console.log(`\nPrice Sentinel — ${s.inputSymbol} -> ${s.outputSymbol} (amount ${s.amountHuman})`);
  console.log(`Verdict: ${r.verdict}  [tier: ${r.liquidityTier}, liquidity $${r.liquidityUsd?.toLocaleString() ?? 'unknown'}, pools: ${r.poolCount}]`);
  console.log(`Max gap: ${fmtBps(r.maxAbsGapBps)}   Cross-reference spread: ${fmtBps(r.crossSpreadBps)}`);
  console.log(`References: onchain $${s.onchain.priceUsd ?? 'n/a'} | listed $${s.listed?.priceUsd ?? 'n/a'} | TWAP24h $${s.twap?.priceUsd ?? 'n/a'}`);
  console.log(`Risk: GT ${s.risk.gtScore ?? 'n/a'} | mint ${s.risk.mintAuthority ?? '?'} | freeze ${s.risk.freezeAuthority ?? '?'} | honeypot ${s.risk.isHoneypot ?? '?'} | top10 ${s.risk.top10Pct ?? 'n/a'}%`);
  console.log(`Reasons: ${r.reasons.join(', ') || '—'}`);
  for (const sz of r.sizes) {
    console.log(
      `  ${sz.sizeMultiplier}x (${sz.amountHuman}): effective $${sz.effectivePriceUsd.toFixed(6)} | gap onchain ${fmtBps(sz.gapOnchainBps)} listed ${fmtBps(sz.gapListedBps)} twap ${fmtBps(sz.gapTwapBps)} | impact ${sz.priceImpactPct ?? 'n/a'}% -> ${sz.verdict}`,
    );
  }
  console.log('Paper-check only: no wallet, no signing, no execution.\n');
}

async function cmdCheck(args: Record<string, string | boolean>): Promise<void> {
  if (typeof args.fixture === 'string') {
    return cmdReplay({ fixture: args.fixture, json: args.json });
  }
  const inputMint = resolveMint(String(args.input ?? SOL));
  const outputMint = resolveMint(String(args.output ?? USDC));
  const amountHuman = Number(args.amount ?? 0.1);
  if (!Number.isFinite(amountHuman) || amountHuman <= 0) {
    console.error('error: --amount must be a positive number (human units)');
    process.exit(2);
  }
  const opts: PriceCheckOptions = {
    inputMint,
    outputMint,
    amountHuman,
    slippageBps: Number(args.slippage ?? 50),
    sizes: typeof args.sizes === 'string' ? args.sizes.split(',').map(Number) : undefined,
    ledgerPath: args['no-ledger'] ? null : undefined,
  };
  const outcome = await runPriceCheck(opts);
  if (args.json) {
    console.log(JSON.stringify({ input: outcome.input, result: outcome.result }, null, 2));
  } else {
    printSummary(outcome);
    console.log(JSON.stringify(outcome.result, null, 2));
  }
}

async function cmdBatch(args: Record<string, string | boolean>): Promise<void> {
  const file = String(args.file ?? '');
  if (!file || !existsSync(file)) {
    console.error('error: --file <checks.json> is required');
    process.exit(2);
  }
  const items = JSON.parse(readFileSync(file, 'utf8')) as {
    input: string;
    output: string;
    amount: number;
    slippageBps?: number;
  }[];
  for (const item of items) {
    const outcome = await runPriceCheck({
      inputMint: resolveMint(item.input),
      outputMint: resolveMint(item.output),
      amountHuman: item.amount,
      slippageBps: item.slippageBps ?? 50,
      singleSize: true,
    });
    console.log(`${item.input} -> ${item.output} x${item.amount}: ${outcome.result.verdict} (max gap ${fmtBps(outcome.result.maxAbsGapBps)})`);
  }
}

function cmdHistory(args: Record<string, string | boolean>): void {
  const cfg = configFromEnv();
  const limit = Number(args.limit ?? 20);
  const rows = cfg.ledgerPath ? readHistory(cfg.ledgerPath, limit) : [];
  console.log(JSON.stringify(rows, null, 2));
}

async function cmdReplay(args: Record<string, string | boolean>): Promise<void> {
  const file = String(args.fixture ?? '');
  if (!file || !existsSync(file)) {
    console.error('error: --fixture <file.json> is required');
    process.exit(2);
  }
  const snap = JSON.parse(readFileSync(file, 'utf8')) as {
    name?: string;
    capturedAt?: string;
    checkInput: CheckInput;
  };
  const result = runPriceCheckFromSnapshot(snap);
  console.log(`Replay of fixture ${snap.name ?? file} (captured ${snap.capturedAt ?? 'unknown'}) — no network used.`);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Verdict: ${result.verdict} | tier ${result.liquidityTier} | max gap ${fmtBps(result.maxAbsGapBps)} | reasons: ${result.reasons.join(', ')}`);
    console.log(JSON.stringify(result, null, 2));
  }
}

function usage(): void {
  console.log(`Price Sentinel ${'0.1.0'} — paper-only pre-trade price check for Solana agent trades.
Usage:
  price-sentinel check --input SOL --output USDC --amount 0.1 [--slippage 50] [--sizes 0.25,1,4] [--json] [--no-ledger]
  price-sentinel check --fixture fixtures/liquid-sol-usdc.json
  price-sentinel batch --file checks.json
  price-sentinel history [--limit 20]
  price-sentinel replay --fixture fixtures/liquid-sol-usdc.json [--json]

Mints can be preset symbols (SOL, USDC, USDT, BONK, JUP) or full addresses.
No wallet, no signing, no execution — quotes only.`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  try {
    switch (cmd) {
      case 'check':
        await cmdCheck(args);
        break;
      case 'batch':
        await cmdBatch(args);
        break;
      case 'history':
        cmdHistory(args);
        break;
      case 'replay':
        await cmdReplay(args);
        break;
      case undefined:
      case '--help':
      case '-h':
        usage();
        break;
      default:
        console.error(`unknown command: ${cmd}`);
        usage();
        process.exit(2);
    }
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

void main();

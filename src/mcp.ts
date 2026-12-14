#!/usr/bin/env node
/**
 * mcp.ts — Price Sentinel MCP server (stdio, JSON-RPC 2.0).
 *
 * Tools (3 only):
 *   price_check  — full verdict for a proposed swap (multi-size by default)
 *   token_risk   — CoinGecko risk snapshot for a mint
 *   pool_context — top pools + 24h OHLCV TWAP for a mint
 *
 * Paper-check only: the server never holds a key, never signs, and never
 * executes a swap. It only reads quotes (Jupiter, no taker) and prices.
 */
import * as readline from 'node:readline';
import { CoinGeckoClient } from './coingecko.js';
import { runPriceCheck, configFromEnv } from './service.js';

const TOOLS = [
  {
    name: 'price_check',
    description:
      'Pre-trade price check for a Solana swap. Compares a Jupiter quote (quote-only, no taker) against CoinGecko onchain price, listed price and a 24h pool TWAP, and returns ALLOW / REVIEW / BLOCK with per-source gaps, liquidity tier, risk flags and evidence. Paper-check only: no wallet, no signing, no execution.',
    inputSchema: {
      type: 'object',
      properties: {
        inputMint: { type: 'string', description: 'Input token mint address (or SOL/USDC/USDT/BONK/JUP)' },
        outputMint: { type: 'string', description: 'Output token mint address (or SOL/USDC/USDT/BONK/JUP)' },
        amountHuman: { type: 'number', description: 'Amount of the input token in human units' },
        slippageBps: { type: 'number', description: 'Slippage tolerance in bps (default 50)' },
        sizes: { type: 'array', items: { type: 'number' }, description: 'Size multipliers to test (default [0.25, 1, 4])' },
      },
      required: ['inputMint', 'outputMint', 'amountHuman'],
    },
  },
  {
    name: 'token_risk',
    description:
      'CoinGecko risk snapshot for a Solana token mint: GT score, mint/freeze authority, honeypot flag, holder concentration, liquidity and top pools.',
    inputSchema: {
      type: 'object',
      properties: { mint: { type: 'string', description: 'Token mint address' } },
      required: ['mint'],
    },
  },
  {
    name: 'pool_context',
    description:
      'Top pools and 24h OHLCV volume-weighted TWAP for a Solana token mint, from CoinGecko onchain data.',
    inputSchema: {
      type: 'object',
      properties: { mint: { type: 'string', description: 'Token mint address' } },
      required: ['mint'],
    },
  },
];

const PRESETS: Record<string, string> = {
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
};
const resolveMint = (s: string) => PRESETS[s.toUpperCase()] ?? s;

type JsonRpc = { jsonrpc: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function result(id: string | number | null, payload: unknown) {
  return JSON.stringify({ jsonrpc: '2.0', id, result: payload });
}
function error(id: string | number | null, code: number, message: string) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}
function textContent(obj: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const cfg = configFromEnv();
  if (name === 'price_check') {
    const outcome = await runPriceCheck({
      inputMint: resolveMint(String(args.inputMint)),
      outputMint: resolveMint(String(args.outputMint)),
      amountHuman: Number(args.amountHuman),
      slippageBps: args.slippageBps !== undefined ? Number(args.slippageBps) : 50,
      sizes: Array.isArray(args.sizes) ? (args.sizes as number[]) : undefined,
      ledgerPath: null,
    });
    return textContent({ input: outcome.input, result: outcome.result });
  }
  const cg = new CoinGeckoClient({ plan: cfg.plan, apiKey: cfg.apiKey });
  if (name === 'token_risk') {
    const mint = String(args.mint);
    const [info, data] = await Promise.all([cg.tokenInfo(mint), cg.tokenData(mint)]);
    return textContent({ mint, risk: info, priceUsd: data.priceUsd, liquidityUsd: data.totalReserveUsd, topPools: data.topPools });
  }
  if (name === 'pool_context') {
    const mint = String(args.mint);
    const pools = await cg.tokenPools(mint);
    const top = [...pools].sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0];
    let twap: unknown = null;
    if (top) {
      const ohlcv = await cg.poolOhlcv(top.address, 'hour', 24);
      twap = { pool: top.address, twapUsd: ohlcv.twapUsd, candles: ohlcv.candles.length, lastCandleAt: ohlcv.lastCandleAt };
    }
    return textContent({ mint, pools, topPool: top ?? null, twap24h: twap });
  }
  throw new Error(`unknown tool: ${name}`);
}

async function handle(msg: JsonRpc): Promise<string | null> {
  const id = msg.id ?? null;
  try {
    switch (msg.method) {
      case 'initialize':
        return result(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'price-sentinel', version: '0.1.0' },
        });
      case 'notifications/initialized':
        return null;
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: TOOLS });
      case 'tools/call': {
        const params = msg.params ?? {};
        const toolName = String(params.name ?? '');
        const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
        const out = await callTool(toolName, toolArgs);
        return result(id, out);
      }
      default:
        return error(id, -32601, `method not found: ${msg.method}`);
    }
  } catch (err) {
    return error(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: JsonRpc;
  try {
    msg = JSON.parse(line) as JsonRpc;
  } catch {
    return;
  }
  void handle(msg).then((out) => {
    if (out) process.stdout.write(out + '\n');
  });
});

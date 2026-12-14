#!/usr/bin/env node
/**
 * server.ts — tiny HTTP dashboard server for Price Sentinel.
 *
 *   GET  /                  dashboard (public/index.html)
 *   GET  /api/check?input=SOL&output=USDC&amount=0.1[&slippage=50]
 *   POST /api/check         {inputMint, outputMint, amountHuman, slippageBps?}
 *   GET  /api/history?limit=20
 *   GET  /api/fixtures      list of replay fixtures
 *   GET  /api/fixture?name=liquid-sol-usdc
 *
 * Paper-check only: quotes are read-only (Jupiter /order without a taker).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPriceCheck, readHistory, configFromEnv, loadEnv } from './service.js';
import { runPriceCheckFromSnapshot } from './service.js';
import type { CheckInput } from './check.js';

const HERE = new URL('.', import.meta.url).pathname;
// Works both from src/ (tsx) and dist/src/ (built): find the project root.
function findRoot(): string {
  for (const cand of [join(HERE, '..'), join(HERE, '..', '..')]) {
    if (existsSync(join(cand, 'public', 'index.html'))) return cand;
  }
  return join(HERE, '..');
}
const ROOT = findRoot();
const PUBLIC = join(ROOT, 'public');
const FIXTURES = join(ROOT, 'fixtures');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function send(res: ServerResponse, status: number, body: string | Buffer, type = 'application/json'): void {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/api/check') {
      let input = '';
      let output = '';
      let amount = 0.1;
      let slippage = 50;
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
        input = String(body.inputMint ?? body.input ?? 'SOL');
        output = String(body.outputMint ?? body.output ?? 'USDC');
        amount = Number(body.amountHuman ?? body.amount ?? 0.1);
        slippage = Number(body.slippageBps ?? body.slippage ?? 50);
      } else {
        input = url.searchParams.get('input') ?? 'SOL';
        output = url.searchParams.get('output') ?? 'USDC';
        amount = Number(url.searchParams.get('amount') ?? 0.1);
        slippage = Number(url.searchParams.get('slippage') ?? 50);
      }
      const PRESETS: Record<string, string> = {
        SOL: 'So11111111111111111111111111111111111111112',
        USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
        BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
        JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
      };
      const outcome = await runPriceCheck({
        inputMint: PRESETS[input.toUpperCase()] ?? input,
        outputMint: PRESETS[output.toUpperCase()] ?? output,
        amountHuman: amount,
        slippageBps: slippage,
      });
      send(res, 200, JSON.stringify({ input: outcome.input, result: outcome.result }));
      return;
    }
    if (url.pathname === '/api/history') {
      const cfg = configFromEnv();
      const rows = cfg.ledgerPath ? readHistory(cfg.ledgerPath, Number(url.searchParams.get('limit') ?? 20)) : [];
      send(res, 200, JSON.stringify(rows));
      return;
    }
    if (url.pathname === '/api/fixtures') {
      const names = existsSync(FIXTURES)
        ? readdirSync(FIXTURES).filter((f) => f.endsWith('.json'))
        : [];
      send(res, 200, JSON.stringify(names));
      return;
    }
    if (url.pathname === '/api/fixture') {
      const name = url.searchParams.get('name') ?? '';
      const safe = name.replace(/[^a-z0-9._-]/gi, '');
      const file = join(FIXTURES, safe.endsWith('.json') ? safe : `${safe}.json`);
      if (!existsSync(file)) {
        send(res, 404, JSON.stringify({ error: 'fixture not found' }));
        return;
      }
      const snap = JSON.parse(readFileSync(file, 'utf8')) as { checkInput: CheckInput; name?: string; capturedAt?: string };
      const result = runPriceCheckFromSnapshot(snap);
      send(res, 200, JSON.stringify({ name: snap.name ?? name, capturedAt: snap.capturedAt, result }));
      return;
    }
    // Static files
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    const file = join(PUBLIC, rel);
    if (existsSync(file) && file.startsWith(PUBLIC)) {
      send(res, 200, readFileSync(file), MIME[extname(file)] ?? 'application/octet-stream');
      return;
    }
    send(res, 404, JSON.stringify({ error: 'not found' }));
  } catch (err) {
    send(res, 500, JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

const env = { ...process.env, ...loadEnv() };
const port = Number(env.PORT ?? 3000);
server.listen(port, () => {
  console.log(`Price Sentinel dashboard at http://localhost:${port}`);
  console.log('Paper-check only: no wallet, no signing, no execution.');
});

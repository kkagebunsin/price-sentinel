/**
 * coingecko.ts — CoinGecko REST client (Demo/keyless + Pro).
 *
 * No API key is ever hard-coded. Set COINGECKO_PLAN=keyless|demo|pro and
 * COINGECKO_API_KEY when using demo/pro. Responses are cached for 20s and
 * HTTP 429s are retried with exponential back-off (respecting Retry-After).
 *
 * Sources: https://docs.coingecko.com/reference/endpoint-overview
 * (onchain endpoints live under /onchain/... on the same /api/v3 base).
 */

export type CoinGeckoPlan = 'keyless' | 'demo' | 'pro';

export interface CoinGeckoConfig {
  apiKey?: string;
  plan?: CoinGeckoPlan;
  /** Optional base URL override (e.g. a local key-injecting proxy). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
}

export interface TokenPrice {
  address: string;
  priceUsd: number | null;
  change24hPct: number | null;
  vol24hUsd: number | null;
  totalReserveUsd: number | null;
  updatedAt: string;
}

export interface TopPool {
  address: string;
  name: string | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
}

export interface TokenData {
  address: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  priceUsd: number | null;
  fdvUsd: number | null;
  totalReserveUsd: number | null;
  volume24hUsd: number | null;
  topPools: TopPool[];
}

export interface TokenRisk {
  gtScore: number | null;
  gtVerified: boolean | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  isHoneypot: string | null;
  holdersCount: number | null;
  top10Pct: number | null;
  developerHoldingPct: number | null;
  decimals: number | null;
}

export interface PoolInfo {
  address: string;
  name: string | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
  baseMint: string | null;
  quoteMint: string | null;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
}

export interface OhlcvCandle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const DEMO_BASE = 'https://api.coingecko.com/api/v3';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export class CoinGeckoClient {
  private base: string;
  private keyHeader: string | null;
  private apiKey: string | undefined;
  private fetchImpl: typeof fetch;
  private cache = new Map<string, { at: number; data: unknown }>();
  private cacheTtlMs: number;

  constructor(cfg: CoinGeckoConfig = {}) {
    const plan = cfg.plan ?? 'keyless';
    this.base = cfg.baseUrl ?? (plan === 'pro' ? PRO_BASE : DEMO_BASE);
    this.apiKey = cfg.apiKey;
    this.keyHeader = plan === 'pro' ? 'x-cg-pro-api-key' : plan === 'demo' ? 'x-cg-demo-api-key' : null;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.cacheTtlMs = cfg.cacheTtlMs ?? 20_000;
  }

  get planBase(): string {
    return this.base;
  }

  private async request(path: string, params: Record<string, string | number | boolean> = {}): Promise<unknown> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    const url = `${this.base}${path}${qs.size ? `?${qs}` : ''}`;
    const cached = this.cache.get(url);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) return cached.data;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (this.keyHeader && this.apiKey) headers[this.keyHeader] = this.apiKey;
      const res = await this.fetchImpl(url, { headers });
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after') ?? '0');
        const wait = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        lastErr = new Error(`CoinGecko 429 rate limited (attempt ${attempt + 1})`);
        await sleep(Math.min(wait, 30_000));
        continue;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`CoinGecko ${res.status} on ${path}: ${body.slice(0, 300)}`);
      }
      const data = await res.json();
      this.cache.set(url, { at: Date.now(), data });
      return data;
    }
    throw lastErr ?? new Error('CoinGecko request failed');
  }

  /** GET /onchain/simple/networks/solana/token_price/{addresses} */
  async tokenPrice(addresses: string[]): Promise<TokenPrice[]> {
    const joined = addresses.join(',');
    const data = (await this.request(`/onchain/simple/networks/solana/token_price/${joined}`, {
      include_24hr_price_change: true,
      include_24hr_vol: true,
      include_total_reserve_in_usd: true,
    })) as Record<string, unknown>;
    const now = new Date().toISOString();
    // JSON:API shape: data.attributes.token_prices[address] = {usd, ...}
    const map: Record<string, unknown> =
      (data?.data as Record<string, unknown> | undefined)?.attributes &&
      (((data.data as Record<string, unknown>).attributes as Record<string, unknown>).token_prices as Record<string, unknown>)
        ? (((data.data as Record<string, unknown>).attributes as Record<string, unknown>).token_prices as Record<string, unknown>)
        : ((data ?? {}) as Record<string, unknown>);
    return addresses.map((addr) => {
      const raw = map[addr] as Record<string, unknown> | number | undefined;
      if (typeof raw === 'number') {
        return { address: addr, priceUsd: raw, change24hPct: null, vol24hUsd: null, totalReserveUsd: null, updatedAt: now };
      }
      return {
        address: addr,
        priceUsd: num(raw?.usd ?? raw?.price_usd),
        change24hPct: num(raw?.usd_24h_change),
        vol24hUsd: num(raw?.usd_24h_vol),
        totalReserveUsd: num(raw?.total_reserve_in_usd),
        updatedAt: now,
      };
    });
  }

  /** GET /simple/price — listed (aggregated) price for a CoinGecko coin id. */
  async simplePrice(
    ids: string[],
  ): Promise<Record<string, { usd: number | null; lastUpdatedAt: string | null }>> {
    const data = (await this.request('/simple/price', {
      ids: ids.join(','),
      vs_currencies: 'usd',
      include_last_updated_at: true,
      precision: 'full',
    })) as Record<string, Record<string, unknown>>;
    const out: Record<string, { usd: number | null; lastUpdatedAt: string | null }> = {};
    for (const id of ids) {
      const row = data?.[id];
      out[id] = {
        usd: num(row?.usd),
        lastUpdatedAt:
          typeof row?.last_updated_at === 'number'
            ? new Date(row.last_updated_at * 1000).toISOString()
            : null,
      };
    }
    return out;
  }

  /** GET /onchain/networks/solana/tokens/{address}?include=top_pools */
  async tokenData(address: string): Promise<TokenData> {
    const data = (await this.request(`/onchain/networks/solana/tokens/${address}`, {
      include: 'top_pools',
    })) as Record<string, unknown>;
    const attrs = ((data?.data as Record<string, unknown> | undefined)?.attributes ?? {}) as Record<string, unknown>;
    const included = Array.isArray(data?.included) ? (data.included as Record<string, unknown>[]) : [];
    const topPools: TopPool[] = included
      .filter((i) => i.type === 'pool')
      .map((i) => {
        const a = (i.attributes ?? {}) as Record<string, unknown>;
        return {
          address: str(a.address) ?? str(i.id) ?? '',
          name: str(a.name),
          reserveUsd: num(a.reserve_in_usd),
          volume24hUsd: num(a.volume_24h ?? a.h24_volume_usd),
          priceUsd: num(a.token_price_usd),
        };
      });
    // Some responses embed top pools directly in attributes.
    if (topPools.length === 0 && Array.isArray(attrs.top_pools)) {
      for (const p of attrs.top_pools as Record<string, unknown>[]) {
        topPools.push({
          address: str(p.address) ?? '',
          name: str(p.name),
          reserveUsd: num(p.reserve_in_usd),
          volume24hUsd: num(p.volume_24h),
          priceUsd: num(p.token_price_usd),
        });
      }
    }
    return {
      address,
      name: str(attrs.name),
      symbol: str(attrs.symbol),
      decimals: num(attrs.decimals),
      priceUsd: num(attrs.price_usd),
      fdvUsd: num(attrs.fdv_usd),
      totalReserveUsd: num(attrs.total_reserve_in_usd),
      volume24hUsd: num(attrs.volume_24h),
      topPools,
    };
  }

  /** GET /onchain/networks/solana/tokens/{address}/info */
  async tokenInfo(address: string): Promise<TokenRisk> {
    const data = (await this.request(`/onchain/networks/solana/tokens/${address}/info`)) as Record<string, unknown>;
    const attrs = ((data?.data as Record<string, unknown> | undefined)?.attributes ?? {}) as Record<string, unknown>;
    const holders = (attrs.holders ?? {}) as Record<string, unknown>;
    const dist = (holders.distribution_percentage ?? {}) as Record<string, unknown>;
    return {
      gtScore: num(attrs.gt_score),
      gtVerified: typeof attrs.gt_verified === 'boolean' ? (attrs.gt_verified as boolean) : null,
      mintAuthority:
        attrs.mint_authority === undefined || attrs.mint_authority === null
          ? null
          : String(attrs.mint_authority),
      freezeAuthority:
        attrs.freeze_authority === undefined || attrs.freeze_authority === null
          ? null
          : String(attrs.freeze_authority),
      isHoneypot:
        attrs.is_honeypot === undefined || attrs.is_honeypot === null
          ? null
          : String(attrs.is_honeypot),
      holdersCount: num(holders.count),
      top10Pct: num(dist.top_10),
      developerHoldingPct: num(attrs.developer_holding_percentage),
      decimals: num(attrs.decimals),
    };
  }

  /** GET /onchain/networks/solana/tokens/{address}/pools */
  async tokenPools(address: string): Promise<PoolInfo[]> {
    const data = (await this.request(`/onchain/networks/solana/tokens/${address}/pools`)) as Record<string, unknown>;
    const rows = Array.isArray(data?.data) ? (data.data as Record<string, unknown>[]) : [];
    const mintFromId = (id: unknown): string | null => {
      if (typeof id !== 'string') return null;
      return id.startsWith('solana_') ? id.slice('solana_'.length) : id;
    };
    return rows.map((row) => {
      const a = (row.attributes ?? {}) as Record<string, unknown>;
      const rels = (row.relationships ?? {}) as Record<string, Record<string, { id?: unknown }>>;
      return {
        address: str(a.address) ?? str(row.id) ?? '',
        name: str(a.name),
        reserveUsd: num(a.reserve_in_usd),
        volume24hUsd: num(a.volume_24h ?? a.h24_volume_usd),
        priceUsd: num(a.token_price_usd),
        baseMint: mintFromId(rels?.base_token?.data?.id),
        quoteMint: mintFromId(rels?.quote_token?.data?.id),
        basePriceUsd: num(a.base_token_price_usd),
        quotePriceUsd: num(a.quote_token_price_usd),
      };
    });
  }

  /**
   * GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}
   * Returns candles plus a volume-weighted TWAP of closes over the window.
   */
  async poolOhlcv(
    poolAddress: string,
    timeframe: 'hour' | 'day' = 'hour',
    limit = 24,
    token: 'base' | 'quote' = 'base',
  ): Promise<{ candles: OhlcvCandle[]; twapUsd: number | null; lastCandleAt: string | null }> {
    const data = (await this.request(`/onchain/networks/solana/pools/${poolAddress}/ohlcv/${timeframe}`, {
      aggregate: 1,
      limit,
      token,
      currency: 'usd',
    })) as Record<string, unknown>;
    const attrs = ((data?.data as Record<string, unknown> | undefined)?.attributes ?? {}) as Record<string, unknown>;
    const list = Array.isArray(attrs.ohlcv_list) ? (attrs.ohlcv_list as unknown[][]) : [];
    const candles: OhlcvCandle[] = list
      .map((c) => ({
        timestamp: new Date(Number(c[0]) * 1000).toISOString(),
        open: Number(c[1]),
        high: Number(c[2]),
        low: Number(c[3]),
        close: Number(c[4]),
        volume: Number(c[5]),
      }))
      .filter((c) => Number.isFinite(c.close) && c.close > 0)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    if (!candles.length) return { candles, twapUsd: null, lastCandleAt: null };
    const volSum = candles.reduce((s, c) => s + (Number.isFinite(c.volume) ? c.volume : 0), 0);
    const twapUsd =
      volSum > 0
        ? candles.reduce((s, c) => s + c.close * (Number.isFinite(c.volume) ? c.volume : 0), 0) / volSum
        : candles.reduce((s, c) => s + c.close, 0) / candles.length;
    return { candles, twapUsd, lastCandleAt: candles[candles.length - 1].timestamp };
  }

  /** GET /coins/solana/contract/{address} — decimals for listed tokens. */
  async coinContractDecimals(address: string): Promise<number | null> {
    try {
      const data = (await this.request(`/coins/solana/contract/${address}`)) as Record<string, unknown>;
      const platforms = (data?.detail_platforms ?? {}) as Record<string, Record<string, unknown>>;
      return num(platforms?.solana?.decimal_place);
    } catch {
      return null;
    }
  }
}

/** Well-known CoinGecko ids for listed-price lookup. Extend as needed. */
export const KNOWN_COIN_IDS: Record<string, string> = {
  So11111111111111111111111111111111111111112: 'solana',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'usd-coin',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'tether',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'bonk',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 'jupiter',
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: 'msol',
  '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iDk6f2yTgQd8k': 'lido-staked-sol',
  '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr': 'popcat',
  'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm': 'dogwifcoin',
};

/** Well-known decimals for preset tokens (public, certain values). */
export const KNOWN_DECIMALS: Record<string, number> = {
  So11111111111111111111111111111111111111112: 9, // SOL (wrapped)
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 6, // USDC
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 6, // USDT
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 5, // BONK
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 6, // JUP
  '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr': 9, // POPCAT
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: 6, // WIF
};

export const STABLE_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

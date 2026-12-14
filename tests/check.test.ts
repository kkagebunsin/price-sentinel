import { describe, it, expect } from 'vitest';
import { evaluate, gapBps, liquidityTier, type CheckInput } from '../src/check.js';

function baseInput(overrides: Partial<CheckInput> = {}): CheckInput {
  return {
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    inputSymbol: 'SOL',
    outputSymbol: 'USDC',
    amountHuman: 0.1,
    slippageBps: 50,
    onchain: {
      source: 'coingecko-onchain-token_price',
      priceUsd: 100,
      at: '2026-12-11T07:00:00Z',
      ageSec: 10,
      endpoint: 'GET /onchain/simple/networks/solana/token_price/{address}',
    },
    listed: {
      source: 'coingecko-simple-price',
      priceUsd: 100.05,
      at: '2026-12-11T07:00:00Z',
      ageSec: 20,
      endpoint: 'GET /simple/price',
    },
    twap: {
      source: 'coingecko-pool-ohlcv-twap24h',
      priceUsd: 99.95,
      at: '2026-12-11T07:00:00Z',
      ageSec: 60,
      endpoint: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/hour',
    },
    liquidityUsd: 800_000,
    poolCount: 12,
    decimalsKnown: true,
    risk: {
      gtScore: 80,
      gtVerified: true,
      mintAuthority: 'no',
      freezeAuthority: 'no',
      isHoneypot: 'false',
      holdersCount: 100_000,
      top10Pct: 20,
      developerHoldingPct: 1,
    },
    quotes: [
      {
        sizeMultiplier: 1,
        amountHuman: 0.1,
        inAmount: '100000000',
        outAmount: '10010000',
        effectivePriceUsd: 100.1,
        priceImpactPct: 0.1,
        otherAmountThreshold: '9950000',
        route: [{ dex: 'Raydium', percent: 100 }],
        quoteSource: 'jupiter-v2',
        fetchedAt: '2026-12-11T07:00:00Z',
      },
    ],
    ...overrides,
  };
}

describe('gapBps', () => {
  it('computes signed basis points', () => {
    expect(gapBps(101, 100)).toBeCloseTo(100);
    expect(gapBps(99, 100)).toBeCloseTo(-100);
    expect(gapBps(100, 100)).toBe(0);
  });
  it('returns null for missing/zero reference', () => {
    expect(gapBps(100, null)).toBeNull();
    expect(gapBps(100, 0)).toBeNull();
  });
});

describe('liquidityTier', () => {
  it('classifies tiers', () => {
    expect(liquidityTier(1_000_000)).toBe('liquid');
    expect(liquidityTier(100_000)).toBe('medium');
    expect(liquidityTier(10_000)).toBe('thin');
    expect(liquidityTier(null)).toBe('thin');
  });
});

describe('evaluate — liquid pair', () => {
  it('ALLOWs a tight, fresh, low-impact quote', () => {
    // TWAP age is 3600s in the base fixture, so use a fresh TWAP here.
    const input = baseInput({
      twap: { source: 'twap', priceUsd: 100.02, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('ALLOW');
    expect(r.liquidityTier).toBe('liquid');
    expect(r.reasons).toContain('GAP_OK');
  });

  it('BLOCKs a gap above the liquid review band', () => {
    const input = baseInput({
      twap: { source: 'twap', priceUsd: 100.02, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
      quotes: [
        {
          sizeMultiplier: 1,
          amountHuman: 0.1,
          inAmount: '100000000',
          outAmount: '10300000',
          effectivePriceUsd: 103,
          priceImpactPct: 0.1,
          otherAmountThreshold: '10200000',
          route: [{ dex: 'Raydium', percent: 100 }],
          quoteSource: 'jupiter-v2',
          fetchedAt: '2026-12-11T07:00:00Z',
        },
      ],
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('GAP_TOO_LARGE');
  });
});

describe('evaluate — thin tier calibration', () => {
  it('does not BLOCK a thin token for a 300 bps gap (REVIEW band is 800 bps)', () => {
    const input = baseInput({
      liquidityUsd: 20_000,
      poolCount: 2,
      twap: { source: 'twap', priceUsd: 100.02, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
      quotes: [
        {
          sizeMultiplier: 1,
          amountHuman: 10,
          inAmount: '10000000',
          outAmount: '1030000',
          effectivePriceUsd: 103,
          priceImpactPct: 1.5,
          otherAmountThreshold: '1000000',
          route: [{ dex: 'PumpSwap', percent: 100 }],
          quoteSource: 'jupiter-v2',
          fetchedAt: '2026-12-11T07:00:00Z',
        },
      ],
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.liquidityTier).toBe('thin');
    expect(r.verdict).toBe('REVIEW');
    expect(r.reasons).toContain('GAP_ELEVATED');
  });

  it('BLOCKs a thin token below $1k liquidity regardless of gap', () => {
    const r = evaluate(baseInput({ liquidityUsd: 500 }), '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('LOW_LIQUIDITY');
  });
});

describe('evaluate — data-quality gate', () => {
  it('REVIEWs when the TWAP third reference is missing', () => {
    const r = evaluate(baseInput({ twap: null }), '2026-12-11T07:00:05Z');
    expect(r.reasons).toContain('TWAP_MISSING');
    expect(r.verdict).toBe('REVIEW');
  });

  it('BLOCKs when every reference is missing', () => {
    const input = baseInput({ listed: null, twap: null });
    input.onchain.priceUsd = null;
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('NO_REFERENCE');
  });

  it('REVIEWs (does not BLOCK) when only the onchain reference is unavailable', () => {
    const input = baseInput();
    input.onchain.priceUsd = null;
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('REVIEW');
    expect(r.reasons).toContain('ONCHAIN_REFERENCE_UNAVAILABLE');
  });

  it('REVIEWs when risk data is unavailable, without double-penalising unknowns', () => {
    const input = baseInput({
      riskUnavailable: true,
      risk: {
        gtScore: null,
        gtVerified: null,
        mintAuthority: null,
        freezeAuthority: null,
        isHoneypot: null,
        holdersCount: null,
        top10Pct: null,
        developerHoldingPct: null,
      },
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('REVIEW');
    expect(r.reasons).toContain('RISK_DATA_UNAVAILABLE');
    expect(r.reasons).not.toContain('HONEYPOT_UNKNOWN');
  });

  it('does not BLOCK a stablecoin for issuer mint/freeze authority', () => {
    const input = baseInput({
      isStable: true,
      risk: { ...baseInput().risk, mintAuthority: 'yes', freezeAuthority: 'yes' },
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).not.toBe('BLOCK');
    expect(r.reasons).toContain('STABLECOIN_ISSUER_CONTROLS');
    expect(r.reasons).not.toContain('MINT_AUTHORITY_ACTIVE');
  });

  it('REVIEWs on unknown decimals', () => {
    const r = evaluate(baseInput({ decimalsKnown: false }), '2026-12-11T07:00:05Z');
    expect(r.reasons).toContain('DECIMALS_UNKNOWN');
    expect(r.verdict).toBe('REVIEW');
  });

  it('BLOCKs on stale data (>600s)', () => {
    const input = baseInput({
      onchain: { source: 'x', priceUsd: 100, at: '2026-12-11T06:40:00Z', ageSec: 1200, endpoint: 'x' },
      listed: { source: 'x', priceUsd: 100.05, at: '2026-12-11T06:40:00Z', ageSec: 1200, endpoint: 'x' },
      twap: { source: 'x', priceUsd: 100.02, at: '2026-12-11T06:40:00Z', ageSec: 1200, endpoint: 'x' },
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('STALE_DATA');
  });
});

describe('evaluate — risk gate', () => {
  it('BLOCKs a honeypot', () => {
    const r = evaluate(baseInput({ risk: { ...baseInput().risk, isHoneypot: 'true' } }), '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('HONEYPOT');
  });

  it('REVIEWs unknown honeypot status instead of blocking', () => {
    const r = evaluate(
      baseInput({
        risk: { ...baseInput().risk, isHoneypot: 'unknown' },
        twap: { source: 'twap', priceUsd: 100.02, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
      }),
      '2026-12-11T07:00:05Z',
    );
    expect(r.verdict).toBe('REVIEW');
    expect(r.reasons).toContain('HONEYPOT_UNKNOWN');
  });

  it('BLOCKs active mint authority', () => {
    const r = evaluate(baseInput({ risk: { ...baseInput().risk, mintAuthority: 'yes' } }), '2026-12-11T07:00:05Z');
    expect(r.verdict).toBe('BLOCK');
    expect(r.reasons).toContain('MINT_AUTHORITY_ACTIVE');
  });
});

describe('evaluate — size awareness', () => {
  it('takes the worst size verdict overall', () => {
    const input = baseInput({
      twap: { source: 'twap', priceUsd: 100.02, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
      quotes: [
        {
          sizeMultiplier: 0.25,
          amountHuman: 0.025,
          inAmount: '25000000',
          outAmount: '2502500',
          effectivePriceUsd: 100.1,
          priceImpactPct: 0.05,
          otherAmountThreshold: '2490000',
          route: [{ dex: 'Raydium', percent: 100 }],
          quoteSource: 'jupiter-v2',
          fetchedAt: '2026-12-11T07:00:00Z',
        },
        {
          sizeMultiplier: 4,
          amountHuman: 0.4,
          inAmount: '400000000',
          outAmount: '42000000',
          effectivePriceUsd: 105,
          priceImpactPct: 3.5,
          otherAmountThreshold: '41000000',
          route: [{ dex: 'Raydium', percent: 100 }],
          quoteSource: 'jupiter-v2',
          fetchedAt: '2026-12-11T07:00:00Z',
        },
      ],
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.sizes[0].verdict).toBe('ALLOW');
    expect(r.sizes[1].verdict).toBe('BLOCK');
    expect(r.verdict).toBe('BLOCK');
  });
});

describe('evaluate — cross-reference divergence', () => {
  it('REVIEWs when listed and onchain disagree beyond the tier band', () => {
    const input = baseInput({
      listed: { source: 'listed', priceUsd: 102, at: '2026-12-11T07:00:00Z', ageSec: 20, endpoint: 'x' },
      twap: { source: 'twap', priceUsd: 101.5, at: '2026-12-11T07:00:00Z', ageSec: 60, endpoint: 'twap' },
    });
    const r = evaluate(input, '2026-12-11T07:00:05Z');
    expect(r.reasons).toContain('CROSS_REFERENCE_DIVERGENCE');
    expect(r.verdict).toBe('REVIEW');
  });
});

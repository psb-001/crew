import type { ContextBudgetResult } from './contracts';

export const AUTO_RESERVE_TOKENS = 16_384;
export const QUALITY_CEILING_TOKENS = 128_000;
export const RECENT_HISTORY_CAP_MAX = 20_000;
export const MIN_MANUAL_FRACTION = 0.5;
export const MAX_MANUAL_FRACTION = 0.9;

export interface ContextBudgetOptions {
  /**
   * Accepts a fraction in `[0.50, 0.90]` or the corresponding percentage in `[50, 90]`.
   * Values outside the range are clamped and rounded to hundredths (whole percentage points).
   */
  manualFraction?: number;
  /**
   * When true, enforces the quality ceiling so reserve >= W - 128,000
   * (keeping threshold <= 128,000).
   */
  applyQualityCeiling?: boolean;
}

/**
 * Exact context budget calculation from MECHANICS.md (agent/compaction):
 * - Let W be the nonnegative integer context window.
 * - Auto reserves 16,384 tokens.
 * - Manual fraction accepts 0.50–0.90 (or 50–90 percentage), clamps, rounds to hundredths,
 *   and reserves max(16,384, W - floor(W * roundedPct / 100)).
 * - When `applyQualityCeiling` is true, reserve is at least W - 128,000.
 * - thresholdTokens = max(0, W - reserveTokens).
 * - recentHistoryCap = min(20,000, floor(thresholdTokens / 4)).
 */
export function computeContextBudget(
  contextWindow: number,
  options?: ContextBudgetOptions,
): ContextBudgetResult {
  const W =
    Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 0;

  let reserveTokens = AUTO_RESERVE_TOKENS;

  if (options?.manualFraction !== undefined && Number.isFinite(options.manualFraction)) {
    const raw = options.manualFraction;
    const asFraction = raw > 1 ? raw / 100 : raw;
    const clamped = Math.min(MAX_MANUAL_FRACTION, Math.max(MIN_MANUAL_FRACTION, asFraction));
    const roundedPct = Math.round(clamped * 100);
    const targetUsage = Math.floor((W * roundedPct) / 100);
    reserveTokens = Math.max(AUTO_RESERVE_TOKENS, W - targetUsage);
  }

  if (options?.applyQualityCeiling) {
    reserveTokens = Math.max(reserveTokens, W - QUALITY_CEILING_TOKENS);
  }

  const thresholdTokens = Math.max(0, W - reserveTokens);
  const recentHistoryCap = Math.min(RECENT_HISTORY_CAP_MAX, Math.floor(thresholdTokens / 4));

  return {
    contextWindow: W,
    reserveTokens,
    thresholdTokens,
    recentHistoryCap,
  };
}

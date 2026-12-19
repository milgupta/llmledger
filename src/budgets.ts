import type { DatabaseSync } from 'node:sqlite';
import { startOfUtcMonth } from './time.ts';

/** Monthly budgets in USD, keyed by feature name. The key `*` is a budget for all traffic. */
export type Budgets = Record<string, number>;

export const TOTAL_BUDGET_KEY = '*';

export interface BudgetStatus {
  /** Feature name, or `*` for the all-traffic budget. */
  feature: string;
  budget_usd: number;
  /** Recorded cost so far this UTC calendar month. Unpriced requests contribute nothing. */
  spent_usd: number;
  /** spent / budget, as a fraction (1.0 = 100%). */
  used: number;
  over: boolean;
}

export interface BudgetReport {
  /** `YYYY-MM` (UTC). */
  month: string;
  month_start: number;
  budgets: BudgetStatus[];
}

/**
 * Month-to-date spend against each configured budget. Purely informational:
 * llmledger never blocks or throttles a request because of a budget.
 */
export function budgetReport(db: DatabaseSync, budgets: Budgets, now: number = Date.now()): BudgetReport {
  const monthStart = startOfUtcMonth(now);
  const perFeature = db.prepare(
    'SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM requests WHERE ts >= ? AND ts <= ? AND feature = ?',
  );
  const total = db.prepare(
    'SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM requests WHERE ts >= ? AND ts <= ?',
  );

  const statuses: BudgetStatus[] = [];
  for (const [feature, budget] of Object.entries(budgets)) {
    const row = (
      feature === TOTAL_BUDGET_KEY ? total.get(monthStart, now) : perFeature.get(monthStart, now, feature)
    ) as { spent: number };
    const used = budget > 0 ? row.spent / budget : row.spent > 0 ? Infinity : 0;
    statuses.push({
      feature,
      budget_usd: budget,
      spent_usd: row.spent,
      used: Number.isFinite(used) ? used : 1,
      over: row.spent > budget,
    });
  }
  statuses.sort((a, b) => b.used - a.used || a.feature.localeCompare(b.feature));
  return { month: new Date(monthStart).toISOString().slice(0, 7), month_start: monthStart, budgets: statuses };
}

/** Validate the `budgets` section of a config file. */
export function parseBudgets(value: unknown): Budgets {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('config: "budgets" must be an object of { "feature": monthlyUsd }');
  }
  const out: Budgets = {};
  for (const [feature, amount] of Object.entries(value)) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new Error(`config: budget for "${feature}" must be a non-negative number of USD per month`);
    }
    out[feature] = amount;
  }
  return out;
}

import type { ModelRequest, Ports } from './ports';
import { getSetting } from './settings';

const DEFAULT_MONTHLY_USD = 40;

export class BudgetError extends Error {}

export async function spentThisMonth(ports: Ports): Promise<{ spent: number; limit: number }> {
  const month = `${ports.now().toISOString().slice(0, 7)}-01`;
  const [row] = await ports.sql.all<{ spent: number }>('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_calls WHERE at >= ?', month);
  return { spent: row?.spent ?? 0, limit: Number((await getSetting(ports, 'monthly_budget_usd')) ?? DEFAULT_MONTHLY_USD) };
}

/** Every model call goes through here, so spending is recorded and capped in one place. */
export async function think(ports: Ports, request: ModelRequest): Promise<string> {
  const { spent, limit } = await spentThisMonth(ports);
  if (spent >= limit) throw new BudgetError(`The monthly model budget of $${limit} is used up; this resumes next month`);
  const { text, usage } = await ports.thinker.think(request);
  await ports.sql.batch([
    {
      sql: 'INSERT INTO model_calls (at, purpose, model, input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?)',
      params: [ports.now().toISOString(), request.purpose, usage.model, usage.inputTokens, usage.outputTokens, usage.costUsd],
    },
  ]);
  return text;
}

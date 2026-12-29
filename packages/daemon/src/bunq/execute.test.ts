import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, closeDb } from '../memory/db.js';
import {
  buildStepRequest,
  cancelPlan,
  confirmPlan,
  createExecutionPlan,
  executePlan,
} from './execute.js';
import type { ExecutionStep } from '@bunqsy/shared';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bunqsy-exec-'));
  closeDb();
  process.env.DB_PATH = join(dir, 'test.db');
  process.env.BUNQ_OFFLINE_MODE = 'true';
});

afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.DB_PATH;
  delete process.env.BUNQ_OFFLINE_MODE;
});

function step(overrides: Partial<ExecutionStep> = {}): ExecutionStep {
  return {
    id: 'step-1',
    type: 'PAYMENT',
    description: 'Pay invoice',
    payload: {
      fromAccountId: 1,
      amount: '12.50',
      currency: 'EUR',
      toIban: 'NL91ABNA0417164300',
      toName: 'Vendor',
      description: 'Invoice 1',
    },
    ...overrides,
  };
}

describe('execution step validation', () => {
  it('rejects path injection and malformed card payloads', async () => {
    await expect(createExecutionPlan([step({
      type: 'CARD_FREEZE',
      payload: { cardId: 12, cardEndpoint: '../../payment' },
    })], 'Freeze')).rejects.toThrow(/cardEndpoint/);

    await expect(createExecutionPlan([step({
      type: 'CARD_FREEZE',
      payload: { cardId: 'not-a-number', cardEndpoint: 'card-debit' },
    })], 'Freeze')).rejects.toThrow(/cardId/);
  });

  it('rejects invalid IBANs, amounts and account IDs', async () => {
    await expect(createExecutionPlan([step({
      payload: { ...step().payload as object, toIban: 'not-an-iban' },
    })], 'Pay')).rejects.toThrow(/IBAN/);

    await expect(createExecutionPlan([step({
      payload: { ...step().payload as object, amount: '-5' },
    })], 'Pay')).rejects.toThrow(/amount/);

    await expect(createExecutionPlan([step({
      payload: { ...step().payload as object, fromAccountId: 0 },
    })], 'Pay')).rejects.toThrow(/fromAccountId/);
  });

  it('builds safe card request paths and blocks traversal', () => {
    const req = buildStepRequest(step({
      type: 'CARD_UNFREEZE',
      payload: { cardId: 42, cardEndpoint: 'card-credit' },
    }), 7);
    expect(req.method).toBe('PUT');
    expect(req.path).toBe('/user/7/card-credit/42');
    expect(req.body).toEqual({ status: 'ACTIVE' });

    expect(() => buildStepRequest(step({
      type: 'CARD_UNFREEZE',
      payload: { cardId: 42, cardEndpoint: 'card-debit/../../user' },
    }), 7)).toThrow(/cardEndpoint/);
  });
});

describe('single-use execution claim', () => {
  it('executes a confirmed plan exactly once', async () => {
    const plan = await createExecutionPlan([step()], 'Pay invoice');
    await confirmPlan(plan.id);
    await executePlan(plan.id);

    const db = getDb();
    const row = db.prepare('SELECT status FROM execution_plans WHERE id = ?').get(plan.id) as { status: string };
    expect(row.status).toBe('EXECUTED');

    await expect(executePlan(plan.id)).rejects.toThrow(/CONFIRMED/);
  });

  it('allows only one of two concurrent execute calls to claim the plan', async () => {
    const plan = await createExecutionPlan([step()], 'Pay invoice');
    await confirmPlan(plan.id);

    const results = await Promise.allSettled([executePlan(plan.id), executePlan(plan.id)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const db = getDb();
    const count = db
      .prepare('SELECT COUNT(*) AS cnt FROM execution_step_results WHERE plan_id = ?')
      .get(plan.id) as { cnt: number };
    expect(count.cnt).toBe(1);
  });

  it('marks a plan FAILED if execution fails after claim', async () => {
    process.env.BUNQ_OFFLINE_MODE = 'false';
    delete process.env.BUNQ_SANDBOX_URL;
    const plan = await createExecutionPlan([step()], 'Pay invoice');
    await confirmPlan(plan.id);

    await expect(executePlan(plan.id)).rejects.toThrow(/No active session/);
    const db = getDb();
    const row = db.prepare('SELECT status FROM execution_plans WHERE id = ?').get(plan.id) as { status: string };
    expect(row.status).toBe('FAILED');
  });

  it('refuses to cancel executed or executing plans', async () => {
    const plan = await createExecutionPlan([step()], 'Pay invoice');
    await cancelPlan(plan.id);
    await expect(confirmPlan(plan.id)).rejects.toThrow(/PENDING/);
  });
});

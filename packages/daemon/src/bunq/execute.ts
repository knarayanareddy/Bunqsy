/**
 * ⚠️  WRITE GATEWAY — CONSTITUTIONAL BOUNDARY  ⚠️
 * This is the ONLY file in the entire codebase permitted to make
 * POST, PUT, or DELETE requests to the bunq API.
 * All write operations must flow through executePlan().
 * Direct fetch/axios write calls anywhere else are a constitutional violation.
 * See CLAUDE.md Rule 2.
 */

import { v4 as uuid } from 'uuid';
import { signRequestBody } from './signing.js';
import { getDb } from '../memory/db.js';
import type {
  ExecutionStep,
  ExecutionPlan,
  ExecutionStepType,
  ExecutionPlanStatus,
} from '@bunqsy/shared';

export type { ExecutionStep, ExecutionPlan, ExecutionStepType, ExecutionPlanStatus };

function getBunqBaseUrl(): string {
  const env = process.env.BUNQ_ENV;
  if (env === 'production') {
    const url = process.env.BUNQ_PRODUCTION_URL;
    if (!url) throw new Error('BUNQ_PRODUCTION_URL is not set');
    return url;
  }
  const url = process.env.BUNQ_SANDBOX_URL;
  if (!url) throw new Error('BUNQ_SANDBOX_URL is not set');
  return url;
}

const CARD_ENDPOINTS = new Set(['card-debit', 'card-credit']);

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requirePositiveInt(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
  if (!Number.isSafeInteger(numeric) || numeric <= 0 || numeric > max) {
    throw new Error(`${field} must be a positive integer`);
  }
  return numeric;
}

function normalizeAmount(value: unknown, field = 'amount'): string {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.trim())
      : NaN;
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 1_000_000) {
    throw new Error(`${field} must be a positive amount up to 1,000,000`);
  }
  return numeric.toFixed(2);
}

function normalizeCurrency(value: unknown): string {
  const currency = value === undefined ? 'EUR' : value;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error('currency must be a 3-letter uppercase code');
  }
  return currency;
}

function optionalText(value: unknown, field: string, maxLength: number, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  if (value.length > maxLength) throw new Error(`${field} is too long`);
  return value;
}

function requireText(value: unknown, field: string, maxLength: number): string {
  const text = optionalText(value, field, maxLength).trim();
  if (!text) throw new Error(`${field} is required`);
  return text;
}

function requireKey(value: unknown, field: string, maxLength: number): string {
  const text = requireText(value, field, maxLength);
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`${field} has invalid characters`);
  return text;
}

function normalizeIban(value: unknown): string {
  const iban = requireText(value, 'toIban', 34).replace(/\s+/g, '');
  if (!/^[A-Za-z]{2}\d{2}[A-Za-z0-9]{10,30}$/.test(iban)) {
    throw new Error('toIban is not a valid IBAN');
  }
  return iban;
}

function normalizeCardEndpoint(value: unknown): 'card-debit' | 'card-credit' {
  const endpoint = value === undefined ? 'card-debit' : value;
  if (typeof endpoint !== 'string' || !CARD_ENDPOINTS.has(endpoint)) {
    throw new Error('cardEndpoint must be card-debit or card-credit');
  }
  return endpoint as 'card-debit' | 'card-credit';
}

function validateDraftEntry(value: unknown): Record<string, unknown> {
  const entry = asRecord(value, 'entry');
  const amount = asRecord(entry['amount'], 'entry.amount');
  const alias = asRecord(entry['counterparty_alias'], 'entry.counterparty_alias');
  return {
    ...entry,
    amount: {
      value: normalizeAmount(amount['value'], 'entry.amount.value'),
      currency: normalizeCurrency(amount['currency']),
    },
    counterparty_alias: {
      ...alias,
      type: requireText(alias['type'], 'entry.counterparty_alias.type', 20),
      value: requireText(alias['value'], 'entry.counterparty_alias.value', 80),
    },
    description: optionalText(entry['description'], 'entry.description', 140),
  };
}

/** Validate and normalize an execution step payload before persistence/execution. */
export function validateExecutionStep(step: ExecutionStep): ExecutionStep {
  if (!step || typeof step !== 'object') throw new Error('Execution step must be an object');
  requireText(step.id, 'step.id', 100);
  requireText(step.description, 'step.description', 300);
  const payload = asRecord(step.payload, `${step.type}.payload`);
  let normalized: Record<string, unknown>;

  switch (step.type) {
    case 'PAYMENT':
      normalized = {
        fromAccountId: requirePositiveInt(payload['fromAccountId'], 'fromAccountId'),
        amount: normalizeAmount(payload['amount']),
        currency: normalizeCurrency(payload['currency']),
        toIban: normalizeIban(payload['toIban']),
        toName: optionalText(payload['toName'], 'toName', 80),
        description: optionalText(payload['description'], 'description', 140),
      };
      break;
    case 'SAVINGS_TRANSFER':
      normalized = {
        fromAccountId: requirePositiveInt(payload['fromAccountId'], 'fromAccountId'),
        toAccountId: requirePositiveInt(payload['toAccountId'], 'toAccountId'),
        amount: normalizeAmount(payload['amount']),
        currency: normalizeCurrency(payload['currency']),
        description: optionalText(payload['description'], 'description', 140, 'BUNQSY auto-save'),
      };
      break;
    case 'DRAFT_PAYMENT':
      normalized = { entry: validateDraftEntry(payload['entry']) };
      break;
    case 'CANCEL_DRAFT':
      normalized = { draftPaymentId: requireKey(payload['draftPaymentId'], 'draftPaymentId', 64) };
      break;
    case 'SANDBOX_FUND':
      normalized = {
        accountId: requirePositiveInt(payload['accountId'], 'accountId'),
        amount: normalizeAmount(payload['amount'] ?? '500'),
        description: optionalText(payload['description'], 'description', 140, 'Fund sandbox account'),
      };
      break;
    case 'CARD_FREEZE':
    case 'CARD_UNFREEZE':
      normalized = {
        cardId: requirePositiveInt(payload['cardId'], 'cardId'),
        cardEndpoint: normalizeCardEndpoint(payload['cardEndpoint']),
      };
      break;
    case 'CREATE_SAVINGS_GOAL':
      normalized = {
        accountId: requirePositiveInt(payload['accountId'], 'accountId'),
        name: requireText(payload['name'], 'name', 64),
        amount: normalizeAmount(payload['amount']),
        currency: normalizeCurrency(payload['currency']),
      };
      break;
    default: {
      const exhaustive: never = step.type;
      throw new Error(`Unknown step type: ${String(exhaustive)}`);
    }
  }

  return {
    id: step.id,
    type: step.type,
    description: step.description,
    payload: normalized,
  };
}

export async function createExecutionPlan(
  steps: ExecutionStep[],
  narratedText: string,
): Promise<ExecutionPlan> {
  const validatedSteps = steps.map(validateExecutionStep);
  const plan: ExecutionPlan = {
    id: uuid(),
    createdAt: new Date(),
    narratedText,
    steps: validatedSteps,
    status: 'PENDING',
  };

  const db = getDb();
  db.prepare(
    `INSERT INTO execution_plans (id, narrated_text, steps, status, created_at)
     VALUES (?, ?, ?, ?, datetime('now'))`,
  ).run(plan.id, plan.narratedText, JSON.stringify(plan.steps), plan.status);

  return plan;
}

export async function confirmPlan(planId: string): Promise<void> {
  const db = getDb();
  const row = db
    .prepare(`SELECT status FROM execution_plans WHERE id = ?`)
    .get(planId) as { status: string } | undefined;

  if (!row) throw new Error(`Plan ${planId} not found`);
  if (row.status !== 'PENDING') {
    throw new Error(`Plan ${planId} must be PENDING to confirm (current: ${row.status})`);
  }

  db.prepare(
    `UPDATE execution_plans SET status = 'CONFIRMED', confirmed_at = datetime('now') WHERE id = ?`,
  ).run(planId);
}

export async function executePlan(planId: string): Promise<void> {
  const db = getDb();

  const row = db
    .prepare(`SELECT * FROM execution_plans WHERE id = ?`)
    .get(planId) as {
    id: string;
    narrated_text: string;
    steps: string;
    status: string;
  } | undefined;

  if (!row) throw new Error(`Plan ${planId} not found`);
  if (row.status !== 'CONFIRMED') {
    throw new Error(`Plan ${planId} must be CONFIRMED before execution (current: ${row.status})`);
  }

  // Single-use claim: only one concurrent request can move CONFIRMED → EXECUTING.
  const claim = db
    .prepare(`UPDATE execution_plans SET status = 'EXECUTING' WHERE id = ? AND status = 'CONFIRMED'`)
    .run(planId);
  if (claim.changes !== 1) {
    const latest = db.prepare(`SELECT status FROM execution_plans WHERE id = ?`).get(planId) as { status?: string } | undefined;
    throw new Error(`Plan ${planId} is already being executed or finished (current: ${latest?.status ?? 'unknown'})`);
  }

  const markFailed = (): void => {
    db.prepare(`UPDATE execution_plans SET status = 'FAILED' WHERE id = ? AND status = 'EXECUTING'`).run(planId);
  };

  try {
    const steps = stepsFromRow(row.steps);

    // SRE offline fallback — short-circuit bunq writes when sandbox is down.
    // Plans still go through CONFIRMED → EXECUTED lifecycle so the UI demo works.
    if (process.env.BUNQ_OFFLINE_MODE === 'true') {
      console.warn(`[bunq] OFFLINE_MODE — simulating ${steps.length} step(s) for plan ${planId}`);
      for (const step of steps) {
        db.prepare(
          `INSERT INTO execution_step_results
             (id, plan_id, step_id, success, bunq_response, error_message, executed_at)
           VALUES (?, ?, ?, 1, ?, NULL, datetime('now'))`,
        ).run(uuid(), planId, step.id, JSON.stringify({ offline: true, simulated: true, stepType: step.type }));
      }
      db.prepare(
        `UPDATE execution_plans SET status = 'EXECUTED', executed_at = datetime('now') WHERE id = ?`,
      ).run(planId);
      return;
    }

    // Load latest session for signing credentials
    const sessionRow = db
      .prepare(
        `SELECT session_token, private_key_pem, user_id
         FROM sessions ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get() as {
      session_token: string;
      private_key_pem: string;
      user_id: number;
    } | undefined;

    if (!sessionRow) throw new Error('No active session found in DB');

    const baseUrl = getBunqBaseUrl();

    for (const step of steps) {
      let success = false;
      let bunqResponse: string | null = null;
      let errorMessage: string | null = null;

      try {
        const { method, path, body } = buildStepRequest(step, sessionRow.user_id);
        const bodyStr = JSON.stringify(body);
        const signature = signRequestBody(bodyStr, sessionRow.private_key_pem);

        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'BunqsyFinance/1.0',
            'X-Bunq-Client-Authentication': sessionRow.session_token,
            'X-Bunq-Client-Signature': signature,
          },
          body: bodyStr,
        });

        const text = await res.text();
        if (!res.ok) {
          errorMessage = `HTTP ${res.status}: ${text.slice(0, 500)}`;
        } else {
          success = true;
          bunqResponse = text;
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }

      // Append-only step result log
      db.prepare(
        `INSERT INTO execution_step_results
           (id, plan_id, step_id, success, bunq_response, error_message, executed_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
      ).run(uuid(), planId, step.id, success ? 1 : 0, bunqResponse, errorMessage);

      if (!success) {
        throw new Error(`Step ${step.id} (${step.type}) failed: ${errorMessage}`);
      }
    }

    db.prepare(
      `UPDATE execution_plans SET status = 'EXECUTED', executed_at = datetime('now') WHERE id = ?`,
    ).run(planId);
  } catch (err) {
    markFailed();
    throw err;
  }
}

function stepsFromRow(stepsJson: string): ExecutionStep[] {
  const parsed: unknown = JSON.parse(stepsJson);
  if (!Array.isArray(parsed)) throw new Error('Plan steps are corrupt');
  return (parsed as ExecutionStep[]).map(validateExecutionStep);
}

/**
 * Registers bunq notification filters (webhooks) for PAYMENT and MUTATION events.
 * Only runs when WEBHOOK_PUBLIC_URL is set. Safe to call on every boot — bunq
 * overwrites existing filters for the same account.
 */
export async function registerNotificationFilter(
  userId: number,
  accountId: number,
  callbackUrl: string,
): Promise<void> {
  const db = getDb();
  const sessionRow = db
    .prepare(`SELECT session_token, private_key_pem FROM sessions ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get() as { session_token: string; private_key_pem: string } | undefined;

  if (!sessionRow) throw new Error('No active session for webhook registration');

  const baseUrl = getBunqBaseUrl();
  const path    = `/user/${userId}/monetary-account/${accountId}/notification-filter-url`;
  const body    = JSON.stringify({
    notification_filters: [
      { category: 'PAYMENT',  notification_target: callbackUrl },
      { category: 'MUTATION', notification_target: callbackUrl },
    ],
  });
  const signature = signRequestBody(body, sessionRow.private_key_pem);

  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'BunqsyFinance/1.0',
      'X-Bunq-Client-Authentication': sessionRow.session_token,
      'X-Bunq-Client-Signature': signature,
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Notification filter registration failed: ${res.status} ${text}`);
  }

  console.log(`[bunqsy] Webhook registered → ${callbackUrl} (PAYMENT + MUTATION)`);
}

export async function cancelPlan(planId: string): Promise<void> {
  const db = getDb();
  const row = db
    .prepare(`SELECT status FROM execution_plans WHERE id = ?`)
    .get(planId) as { status: string } | undefined;

  if (!row) throw new Error(`Plan ${planId} not found`);
  if (row.status === 'EXECUTED') {
    throw new Error(`Plan ${planId} has already been executed and cannot be cancelled`);
  }
  if (row.status === 'EXECUTING') {
    throw new Error(`Plan ${planId} is currently executing and cannot be cancelled`);
  }

  const result = db.prepare(
    `UPDATE execution_plans SET status = 'CANCELLED' WHERE id = ? AND status IN ('PENDING', 'CONFIRMED')`,
  ).run(planId);
  if (result.changes !== 1) {
    throw new Error(`Plan ${planId} cannot be cancelled from status ${row.status}`);
  }
}

// ─── Step → bunq request mapper ──────────────────────────────────────────────

interface BunqRequest {
  method: 'POST' | 'PUT' | 'DELETE';
  path: string;
  body: unknown;
}

export function buildStepRequest(step: ExecutionStep, userId: number): BunqRequest {
  const normalized = validateExecutionStep(step);
  const payload = normalized.payload as Record<string, unknown>;

  switch (normalized.type) {
    case 'PAYMENT':
      return {
        method: 'POST',
        path: `/user/${userId}/monetary-account/${payload['fromAccountId']}/payment`,
        body: {
          amount: { value: payload['amount'], currency: payload['currency'] },
          counterparty_alias: {
            type: 'IBAN',
            value: payload['toIban'],
            name: payload['toName'],
          },
          description: payload['description'],
        },
      };

    case 'SAVINGS_TRANSFER':
      return {
        method: 'POST',
        path: `/user/${userId}/monetary-account/${payload['fromAccountId']}/payment`,
        body: {
          amount: { value: payload['amount'], currency: payload['currency'] },
          counterparty_alias: {
            type: 'ID',
            value: String(payload['toAccountId']),
          },
          description: payload['description'],
        },
      };

    case 'DRAFT_PAYMENT':
      return {
        method: 'POST',
        path: `/user/${userId}/draft-payment`,
        body: {
          number_of_required_accepts: 1,
          entries: [payload['entry']],
        },
      };

    case 'CANCEL_DRAFT':
      return {
        method: 'DELETE',
        path: `/user/${userId}/draft-payment/${payload['draftPaymentId']}`,
        body: {},
      };

    case 'SANDBOX_FUND':
      return {
        method: 'POST',
        path: `/user/${userId}/monetary-account/${payload['accountId']}/request-inquiry`,
        body: {
          amount_inquired: {
            value:    payload['amount'],
            currency: 'EUR',
          },
          counterparty_alias: {
            type:  'EMAIL',
            value: 'sugardaddy@bunq.com',
            name:  'Sugar Daddy',
          },
          description:  payload['description'],
          allow_bunqme: false,
        },
      };

    case 'CARD_FREEZE':
      return {
        method: 'PUT',
        path: `/user/${userId}/${payload['cardEndpoint']}/${payload['cardId']}`,
        body: { status: 'DEACTIVATED' },
      };

    case 'CARD_UNFREEZE':
      return {
        method: 'PUT',
        path: `/user/${userId}/${payload['cardEndpoint']}/${payload['cardId']}`,
        body: { status: 'ACTIVE' },
      };

    case 'CREATE_SAVINGS_GOAL':
      return {
        method: 'POST',
        path: `/user/${userId}/monetary-account/${payload['accountId']}/savings-goal`,
        body: {
          name:        payload['name'],
          goal_amount: { value: payload['amount'], currency: payload['currency'] },
        },
      };

    default: {
      const exhaustive: never = normalized.type;
      throw new Error(`Unknown step type: ${String(exhaustive)}`);
    }
  }
}

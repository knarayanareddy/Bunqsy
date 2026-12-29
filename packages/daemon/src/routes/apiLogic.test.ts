import { describe, expect, it } from 'vitest';
import { normalizeConfirmAction, parseTransactionLimit } from './api.js';
import { isDemoAllowed } from './demo.js';
import { handleSimulateFraud, handleSimulateSalary } from '../voice/actions.js';
import type Database from 'better-sqlite3';

describe('transactions limit', () => {
  it('clamps to a finite 1..100 range', () => {
    expect(parseTransactionLimit(undefined)).toBe(30);
    expect(parseTransactionLimit('abc')).toBe(30);
    expect(parseTransactionLimit('-5')).toBe(1);
    expect(parseTransactionLimit('0')).toBe(1);
    expect(parseTransactionLimit('999')).toBe(100);
    expect(parseTransactionLimit('25')).toBe(25);
    expect(parseTransactionLimit('12.9')).toBe(12);
  });
});

describe('confirm action validation', () => {
  it('accepts only allow/block and rejects unknown values', () => {
    expect(normalizeConfirmAction('allow')).toBe('allow');
    expect(normalizeConfirmAction('block')).toBe('block');
    expect(normalizeConfirmAction(undefined)).toBe('block');
    expect(normalizeConfirmAction('delete-all')).toBeNull();
    expect(normalizeConfirmAction(true)).toBeNull();
  });
});

describe('demo production guard', () => {
  it('blocks every demo route in production', () => {
    expect(isDemoAllowed('production')).toBe(false);
    expect(isDemoAllowed('sandbox')).toBe(true);
    expect(isDemoAllowed(undefined)).toBe(true);
  });

  it('refuses voice simulations in production without touching the database', () => {
    const previous = process.env.BUNQ_ENV;
    process.env.BUNQ_ENV = 'production';
    try {
      const fakeDb = {} as Database.Database;
      expect(handleSimulateSalary(fakeDb, 1, undefined).spokenResponse).toMatch(/sandbox/);
      expect(handleSimulateFraud(fakeDb, 1, undefined).spokenResponse).toMatch(/sandbox/);
    } finally {
      if (previous === undefined) delete process.env.BUNQ_ENV;
      else process.env.BUNQ_ENV = previous;
    }
  });
});

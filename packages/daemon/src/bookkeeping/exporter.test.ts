import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  escapeCSV,
  exportToCSV,
  exportToMT940,
  sanitizeMT940Field,
  validateDateRange,
} from './exporter.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY,
      counterparty_name TEXT,
      counterparty_iban TEXT
    );
    CREATE TABLE journal_entries (
      id TEXT PRIMARY KEY,
      tx_id TEXT,
      date TEXT,
      description TEXT,
      amount_cents INTEGER,
      vat_amount_cents INTEGER,
      category TEXT,
      debit_account TEXT,
      credit_account TEXT,
      is_business_expense INTEGER
    );
  `);
  db.prepare(`INSERT INTO transactions (id, counterparty_name, counterparty_iban) VALUES ('tx1', ?, 'NL91ABNA0417164300')`)
    .run('+Evil Corp\r\n:86:INJECT');
  db.prepare(`
    INSERT INTO journal_entries
      (id, tx_id, date, description, amount_cents, vat_amount_cents, category, debit_account, credit_account, is_business_expense)
    VALUES ('j1', 'tx1', '2026-01-15', '=HYPERLINK("http://evil")', -1250, 0, '-category', '6400', '1000', 0)
  `).run();
  return db;
}

describe('CSV formula injection protection', () => {
  it('prefixes formula-leading cells with an apostrophe', () => {
    expect(escapeCSV('=1+1')).toBe("'=1+1");
    expect(escapeCSV('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(escapeCSV('-2+3')).toBe("'-2+3");
    expect(escapeCSV('@cmd')).toBe("'@cmd");
    expect(escapeCSV('\tcmd')).toBe("'\tcmd");
    expect(escapeCSV('plain')).toBe('plain');
  });

  it('escapes formula cells and quotes in exported CSV', () => {
    const csv = exportToCSV(makeDb(), '2026-01-01', '2026-01-31');
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain(`"'+Evil Corp`);
    expect(csv).toContain(`,'-category,`);
  });
});

describe('MT940 injection protection', () => {
  it('strips CR/LF, control chars and field delimiters', () => {
    expect(sanitizeMT940Field('Evil\r\n:86:INJECT')).toBe('Evil -86-INJECT');
  });

  it('keeps MT940 :86: lines single-line and colon-safe', () => {
    const mt940 = exportToMT940(makeDb(), '2026-01-01', '2026-01-31', 'NL91ABNA0417164300');
    const line86 = mt940.split('\r\n').filter((l) => l.startsWith(':86:'));
    expect(line86).toHaveLength(1);
    expect(line86[0]).toBe(':86:-category/+Evil Corp -86-INJECT');
    expect(mt940).not.toContain('\n:86:INJECT');
  });
});

describe('date range validation', () => {
  it('accepts valid bounded ranges and rejects bad input', () => {
    expect(validateDateRange('2026-01-01', '2026-01-31')).toEqual({ ok: true, start: '2026-01-01', end: '2026-01-31' });
    expect(validateDateRange('2026-02-30', '2026-03-01').ok).toBe(false);
    expect(validateDateRange('2026-02-01', '2026-01-01').ok).toBe(false);
    expect(validateDateRange('2026-1-1', '2026-01-02').ok).toBe(false);
    expect(validateDateRange('2000-01-01', '2026-01-01').ok).toBe(false);
  });
});

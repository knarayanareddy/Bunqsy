import type Database from 'better-sqlite3';

interface JournalRow {
  date: string;
  description: string | null;
  amount_cents: number;
  vat_amount_cents: number;
  category: string;
  debit_account: string;
  credit_account: string;
  is_business_expense: number;
  counterparty_name: string | null;
}

/** Validate an ISO date (YYYY-MM-DD) and ensure start <= end, bounded to 5 years. */
export function validateDateRange(start: unknown, end: unknown): { ok: true; start: string; end: string } | { ok: false; error: string } {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof start !== 'string' || typeof end !== 'string' || !iso.test(start) || !iso.test(end)) {
    return { ok: false, error: 'start and end must be YYYY-MM-DD dates' };
  }
  const startDate = new Date(`${start}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())
    || startDate.toISOString().slice(0, 10) !== start
    || endDate.toISOString().slice(0, 10) !== end) {
    return { ok: false, error: 'start or end is not a real calendar date' };
  }
  if (startDate.getTime() > endDate.getTime()) {
    return { ok: false, error: 'start must be before or equal to end' };
  }
  const maxRangeMs = 5 * 366 * 24 * 60 * 60 * 1000;
  if (endDate.getTime() - startDate.getTime() > maxRangeMs) {
    return { ok: false, error: 'date range is too large (max 5 years)' };
  }
  return { ok: true, start, end };
}

/** Strip control characters/newlines and MT940 field delimiters from free text. */
export function sanitizeMT940Field(value: string): string {
  return value
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/:/g, '-')
    .slice(0, 80)
    .trim();
}

export function exportToCSV(
  db: Database.Database,
  startDate: string,
  endDate: string,
): string {
  const rows = db.prepare(`
    SELECT j.date, j.description, j.amount_cents, j.vat_amount_cents,
           j.category, j.debit_account, j.credit_account, j.is_business_expense,
           t.counterparty_name
    FROM journal_entries j
    LEFT JOIN transactions t ON t.id = j.tx_id
    WHERE j.date BETWEEN ? AND ?
    ORDER BY j.date DESC
  `).all(startDate, endDate) as JournalRow[];

  const headers = [
    'Date', 'Counterparty', 'Description', 'Amount (EUR)', 'VAT (EUR)',
    'Category', 'Debit Account', 'Credit Account', 'Business Expense',
  ];

  const lines = [headers.join(',')];
  for (const row of rows) {
    const fields = [
      escapeCSV(row.date),
      escapeCSV(row.counterparty_name ?? ''),
      escapeCSV(row.description ?? ''),
      (row.amount_cents / 100).toFixed(2),
      (row.vat_amount_cents / 100).toFixed(2),
      escapeCSV(row.category),
      escapeCSV(row.debit_account),
      escapeCSV(row.credit_account),
      row.is_business_expense ? 'YES' : 'NO',
    ];
    lines.push(fields.join(','));
  }

  return lines.join('\r\n');
}

export function escapeCSV(value: string): string {
  // Neutralize spreadsheet formula injection before quoting.
  let safe = value;
  if (/^[=+\-@\t\r]/.test(safe)) {
    safe = `'${safe}`;
  }
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function exportToMT940(
  db: Database.Database,
  startDate: string,
  endDate: string,
  iban: string,
): string {
  const rows = db.prepare(`
    SELECT j.date, j.description, j.amount_cents, t.counterparty_name,
           t.counterparty_iban, j.category
    FROM journal_entries j
    LEFT JOIN transactions t ON t.id = j.tx_id
    WHERE j.date BETWEEN ? AND ?
    ORDER BY j.date ASC
  `).all(startDate, endDate) as (JournalRow & { counterparty_iban: string | null })[];

  // Opening balance
  const openingRow = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) as total
    FROM journal_entries j
    WHERE j.date < ?
  `).get(startDate) as { total: number };

  const openingBalance = openingRow.total / 100;

  const formatDate = (iso: string) =>
    iso.replace(/-/g, '').slice(2, 8); // YYMMDD

  const lines: string[] = [];
  lines.push(`:20:BUNQSY-EXPORT`);
  lines.push(`:25:${sanitizeMT940Field(iban)}`);
  lines.push(`:28C:00001/001`);

  const sign = openingBalance >= 0 ? 'C' : 'D';
  lines.push(`:60F:${sign}${formatDate(startDate)}EUR${Math.abs(openingBalance).toFixed(2)}`);

  let runningBalance = openingBalance;
  for (const row of rows) {
    const amount = row.amount_cents / 100;
    const cr = amount >= 0 ? 'C' : 'D';
    const absAmount = Math.abs(amount).toFixed(2);
    const dateStr   = formatDate(row.date);
    lines.push(`:61:${dateStr}${dateStr}${cr}${absAmount}NONREF`);
    lines.push(`:86:${sanitizeMT940Field(row.category)}/${sanitizeMT940Field(row.counterparty_name ?? 'UNKNOWN')}`);
    runningBalance += amount;
  }

  const closingSign = runningBalance >= 0 ? 'C' : 'D';
  lines.push(`:62F:${closingSign}${formatDate(endDate)}EUR${Math.abs(runningBalance).toFixed(2)}`);
  lines.push('-');

  return lines.join('\r\n');
}

export function generateTaxPackage(
  db: Database.Database,
  year: number,
  iban: string,
): { csv: string; mt940: string } {
  const start = `${year}-01-01`;
  const end   = `${year}-12-31`;
  return {
    csv:   exportToCSV(db, start, end),
    mt940: exportToMT940(db, start, end, iban),
  };
}

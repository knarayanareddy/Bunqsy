import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getDb } from '../memory/db.js';
import { getReviewQueue, approveReviewItem, bulkApproveQueue, getPendingReviewCount } from '../bookkeeping/review-queue.js';
import { generateProfitAndLoss, generateTaxSummary } from '../bookkeeping/reports.js';
import { getAllVatPeriods, markVatPeriodFiled } from '../bookkeeping/vat-tracker.js';
import { exportToCSV, exportToMT940, validateDateRange } from '../bookkeeping/exporter.js';
import { getUncategorizedCount } from '../bookkeeping/ledger.js';
import type { TaxCategory } from '@bunqsy/shared';
import { TaxCategorySchema } from '@bunqsy/shared';
import { wsEmit } from './ws.js';

function resolveDateRange(query: { start?: string; end?: string }):
  { ok: true; start: string; end: string } | { ok: false; error: string } {
  const now = new Date();
  return validateDateRange(
    query.start ?? `${now.getUTCFullYear()}-01-01`,
    query.end ?? now.toISOString().slice(0, 10),
  );
}

export async function registerBookkeepingRoutes(
  fastify: FastifyInstance,
  getIBAN: () => string,
): Promise<void> {
  const db = getDb();

  // ── GET /api/bookkeeping/review-queue ────────────────────────────────────────
  fastify.get('/api/bookkeeping/review-queue', async (_req: FastifyRequest, reply: FastifyReply) => {
    const queue = getReviewQueue(db);
    return reply.send({ items: queue, total: queue.length });
  });

  // ── POST /api/bookkeeping/review-queue/:entryId/approve ─────────────────────
  fastify.post(
    '/api/bookkeeping/review-queue/:entryId/approve',
    async (req: FastifyRequest<{ Params: { entryId: string }; Body: { categoryOverride?: string } }>, reply: FastifyReply) => {
      const { entryId } = req.params;
      const body        = req.body as { categoryOverride?: string } | undefined;
      let override: TaxCategory | undefined;

      if (body?.categoryOverride) {
        const parsed = TaxCategorySchema.safeParse(body.categoryOverride);
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid category' });
        }
        override = parsed.data;
      }

      const ok = approveReviewItem(db, entryId, override);
      if (!ok) return reply.status(404).send({ error: 'Entry not found' });

      // Push updated count
      wsEmit({ type: 'review_queue_update', payload: { pendingCount: getPendingReviewCount(db) } } as Parameters<typeof wsEmit>[0]);

      return reply.send({ success: true });
    },
  );

  // ── POST /api/bookkeeping/review-queue/bulk-approve ─────────────────────────
  fastify.post('/api/bookkeeping/review-queue/bulk-approve', async (_req: FastifyRequest, reply: FastifyReply) => {
    const count = bulkApproveQueue(db);
    wsEmit({ type: 'review_queue_update', payload: { pendingCount: 0 } } as Parameters<typeof wsEmit>[0]);
    return reply.send({ approved: count });
  });

  // ── GET /api/bookkeeping/pl ───────────────────────────────────────────────────
  fastify.get(
    '/api/bookkeeping/pl',
    async (req: FastifyRequest<{ Querystring: { start?: string; end?: string } }>, reply: FastifyReply) => {
      const range = resolveDateRange(req.query);
      if (!range.ok) return reply.status(400).send({ error: range.error });
      const pl = generateProfitAndLoss(db, range.start, range.end);
      return reply.send(pl);
    },
  );

  // ── GET /api/bookkeeping/tax-summary ─────────────────────────────────────────
  fastify.get(
    '/api/bookkeeping/tax-summary',
    async (req: FastifyRequest<{ Querystring: { year?: string } }>, reply: FastifyReply) => {
      const year = Number(req.query.year ?? String(new Date().getUTCFullYear()));
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        return reply.status(400).send({ error: 'year must be an integer between 2000 and 2100' });
      }
      const summary = generateTaxSummary(db, year);
      return reply.send(summary);
    },
  );

  // ── GET /api/bookkeeping/vat ──────────────────────────────────────────────────
  fastify.get('/api/bookkeeping/vat', async (_req: FastifyRequest, reply: FastifyReply) => {
    const periods = getAllVatPeriods(db);
    return reply.send({ periods });
  });

  // ── POST /api/bookkeeping/vat/:quarter/file ───────────────────────────────────
  fastify.post(
    '/api/bookkeeping/vat/:quarter/file',
    async (req: FastifyRequest<{ Params: { quarter: string }; Body: { year?: number } }>, reply: FastifyReply) => {
      const quarter = Number(req.params.quarter);
      const year    = (req.body as { year?: number } | undefined)?.year ?? new Date().getUTCFullYear();
      if (!Number.isInteger(quarter) || quarter < 1 || quarter > 4 || !Number.isInteger(year) || year < 2000 || year > 2100) {
        return reply.status(400).send({ error: 'Invalid quarter or year' });
      }
      const ok = markVatPeriodFiled(db, year, quarter);
      if (!ok) return reply.status(404).send({ error: 'Period not found or already filed' });
      return reply.send({ success: true });
    },
  );

  // ── GET /api/bookkeeping/export/csv ──────────────────────────────────────────
  fastify.get(
    '/api/bookkeeping/export/csv',
    async (req: FastifyRequest<{ Querystring: { start?: string; end?: string } }>, reply: FastifyReply) => {
      const range = resolveDateRange(req.query);
      if (!range.ok) return reply.status(400).send({ error: range.error });
      const csv = exportToCSV(db, range.start, range.end);
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="bunqsy-export.csv"')
        .send(csv);
    },
  );

  // ── GET /api/bookkeeping/export/mt940 ─────────────────────────────────────────
  fastify.get(
    '/api/bookkeeping/export/mt940',
    async (req: FastifyRequest<{ Querystring: { start?: string; end?: string } }>, reply: FastifyReply) => {
      const range = resolveDateRange(req.query);
      if (!range.ok) return reply.status(400).send({ error: range.error });
      const iban  = getIBAN();
      const mt940 = exportToMT940(db, range.start, range.end, iban);
      return reply
        .header('Content-Type', 'text/plain; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="bunqsy-export.mt940"')
        .send(mt940);
    },
  );

  // ── GET /api/bookkeeping/status ───────────────────────────────────────────────
  fastify.get('/api/bookkeeping/status', async (_req: FastifyRequest, reply: FastifyReply) => {
    const uncategorized  = getUncategorizedCount(db);
    const pendingReview  = getPendingReviewCount(db);
    const totalRow = db.prepare(`SELECT COUNT(*) as cnt FROM transactions`).get() as { cnt: number };
    const journalRow = db.prepare(`SELECT COUNT(*) as cnt FROM journal_entries`).get() as { cnt: number };

    return reply.send({
      totalTransactions: totalRow.cnt,
      journalEntries:    journalRow.cnt,
      uncategorized,
      pendingReview,
    });
  });
}

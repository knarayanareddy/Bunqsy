import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../../../.env') });
import Fastify from 'fastify';
import { getDb, closeDb } from './memory/db.js';
import { createSession, refreshSessionIfNeeded } from './bunq/auth.js';
import { loadLatestSession, storeSession } from './bunq/sessionStore.js';
import { BunqClient } from './bunq/client.js';
import { isAuthorizedRequest, isProtectedPath } from './lib/apiAuth.js';
import { setRawBody } from './lib/rawBody.js';
import { createOracle } from './oracle/index.js';
import { dispatchIntervention } from './intervention/engine.js';
import { startHeartbeatLoop, runTick } from './heartbeat/loop.js';
import multipart from '@fastify/multipart';
import { wsEmit, registerWsRoute } from './routes/ws.js';
import { registerApiRoutes } from './routes/api.js';
import { registerVoiceRoute } from './routes/voice.js';
import { registerReceiptRoute } from './routes/receipt.js';
import { registerDreamRoutes } from './routes/dream.js';
import { registerForecastRoute } from './routes/forecast.js';
import { registerDemoRoute } from './routes/demo.js';
import { registerBookkeepingRoutes } from './routes/bookkeeping.js';
import { scheduleDreamMode } from './dream/scheduler.js';
import { triggerDream } from './dream/trigger.js';
import type { BUNQSYScore, InterventionPayload, OracleVerdict, ScoreDeltaExplainPayload } from '@bunqsy/shared';
import type { RecallSnapshot } from './heartbeat/recall.js';
import { setAccountSummaries, setLastScore } from './state.js';
import { registerNotificationFilter } from './bunq/execute.js';

// ─── Boot ─────────────────────────────────────────────────────────────────────

async function boot(): Promise<void> {
  const port = parseInt(process.env['PORT'] ?? '3001', 10);

  // ── Database ───────────────────────────────────────────────────────────────
  const db = getDb();
  console.log('[bunqsy] Database ready');

  // ── bunq session ───────────────────────────────────────────────────────────
  let session = loadLatestSession();

  if (!session) {
    const apiKey = process.env['BUNQ_API_KEY'];
    if (!apiKey) throw new Error('BUNQ_API_KEY is not set in environment');

    console.log('[bunqsy] Creating new bunq session...');
    session = await createSession(apiKey);
    storeSession(session);
    console.log(`[bunqsy] Session created for userId=${session.userId}`);
  } else {
    console.log(`[bunqsy] Restored session for userId=${session.userId}`);
    const previous = session;
    session = await refreshSessionIfNeeded(previous);
    if (session !== previous) storeSession(session);
  }

  // ── Fastify ────────────────────────────────────────────────────────────────
  const fastify = Fastify({ logger: { level: 'warn' } });

  // Expose the unparsed JSON body to the webhook handler so signatures verify
  // against the exact bytes bunq signed.
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    setRawBody(req, raw);
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Optional bearer auth. When DAEMON_API_TOKEN is unset the daemon relies on
  // loopback binding; when set, every /api/* route (except the signature-checked
  // bunq webhook) and the WebSocket require the token.
  const apiToken = process.env['DAEMON_API_TOKEN']?.trim();
  if (apiToken) {
    fastify.addHook('onRequest', async (req, reply) => {
      if (req.method === 'OPTIONS') return;
      if (!isProtectedPath(req.url)) return;
      if (!isAuthorizedRequest(req.headers, req.url, apiToken)) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
    });
  }

  // CORS — required because frontend (5173) and daemon (3001) are different origins.
  // Production origins must be explicitly configured; never fall back to allow-all.
  const prodOrigins = [
    process.env.FRONTEND_URL,
    process.env.WEBHOOK_PUBLIC_URL,
  ].filter(Boolean) as string[];
  const isProduction = process.env.BUNQ_ENV === 'production';
  if (isProduction && prodOrigins.length === 0) {
    console.warn('[bunqsy] BUNQ_ENV=production with no FRONTEND_URL/WEBHOOK_PUBLIC_URL — cross-origin browser requests are blocked');
  }
  const allowedOrigins = new Set<string>([
    ...prodOrigins,
    ...(isProduction ? [] : [
      'http://localhost:5173', 'http://127.0.0.1:5173',
      'http://localhost:4173', 'http://127.0.0.1:4173',
      'http://localhost:5174', 'http://127.0.0.1:5174',
    ]),
  ]);
  await fastify.register((await import('@fastify/cors')).default, {
    origin: (origin, cb) => {
      // Non-browser clients send no Origin header; browsers must match the allowlist.
      if (!origin || allowedOrigins.has(origin)) {
        cb(null, true);
      } else {
        cb(null, false);
      }
    },
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });

  // Register multipart once at the top level — shared by voice + receipt routes
  await fastify.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1 } });

  let activeAID = 1;
  let webhookRegistered = false;
  const webhookPublicUrl = process.env['WEBHOOK_PUBLIC_URL'];

  const client  = new BunqClient(session);
  const oracle  = createOracle(db, wsEmit);
  const heartbeatDeps = {
    client,
    runOracle: oracle,
    dispatchIntervention: (verdict: OracleVerdict, snapshot: RecallSnapshot) =>
      dispatchIntervention(verdict, snapshot, db),
    onScore:        (score: BUNQSYScore)          => { setLastScore(score); wsEmit({ type: 'score_update', payload: score }); },
    onScoreDelta:   (payload: ScoreDeltaExplainPayload) => { wsEmit({ type: 'score_delta_explain', payload }); },
    onIntervention: (payload: InterventionPayload) => { wsEmit({ type: 'intervention', payload }); },
    onTickRecord:   (snapshot: RecallSnapshot)     => {
      activeAID = snapshot.primaryAccountId;
      setAccountSummaries(snapshot.accountSummaries ?? []);
      // Register webhook once we know the real account ID from the first tick
      if (webhookPublicUrl && !webhookRegistered) {
        webhookRegistered = true;
        const callbackUrl = `${webhookPublicUrl.replace(/\/$/, '')}/api/webhook`;
        registerNotificationFilter(session.userId, activeAID, callbackUrl)
          .catch((err: Error) => console.warn('[bunqsy] Webhook registration failed (non-fatal):', err.message));
      }
    },
    onBookkeepingUpdate: (msg: import('@bunqsy/shared').WSMessage) => { wsEmit(msg); },
    onError:        (err: Error) => { console.error('[heartbeat]', err.message); },
  };

  await registerWsRoute(fastify);
  await registerApiRoutes(fastify, () => runTick(heartbeatDeps), client);
  await registerVoiceRoute(fastify, () => runTick(heartbeatDeps), () => activeAID);
  await registerReceiptRoute(fastify);
  await registerDreamRoutes(fastify);
  await registerForecastRoute(fastify);
  await registerDemoRoute(fastify, () => runTick(heartbeatDeps), () => activeAID);
  await registerBookkeepingRoutes(fastify, () => {
    // Try to get the primary account IBAN from the session
    const row = db.prepare(`SELECT counterparty_iban FROM transactions WHERE counterparty_iban IS NOT NULL LIMIT 1`).get() as { counterparty_iban?: string } | undefined;
    return row?.counterparty_iban ?? 'NL00BUNQ0000000000';
  });

  // ── Listen ─────────────────────────────────────────────────────────────────
  const host = process.env['HOST']?.trim() || '127.0.0.1';
  await fastify.listen({ port, host });
  console.log(`[bunqsy] Server listening on http://${host}:${port}`);

  if (!webhookPublicUrl) {
    console.log('[bunqsy] WEBHOOK_PUBLIC_URL not set — webhook push disabled, polling only');
  }

  // ── Heartbeat ──────────────────────────────────────────────────────────────
  const intervalMs = parseInt(process.env['HEARTBEAT_INTERVAL_MS'] ?? '30000', 10);

  const stopLoop = startHeartbeatLoop(heartbeatDeps, intervalMs);

  console.log(`[bunqsy] Heartbeat started (interval=${intervalMs}ms)`);

  // ── Dream Mode scheduler ───────────────────────────────────────────────────
  const profileRow = db
    .prepare(`SELECT timezone FROM user_profile WHERE id = 1`)
    .get() as { timezone: string } | undefined;
  const timezone = profileRow?.timezone ?? 'Europe/Amsterdam';

  const dreamTask = scheduleDreamMode(
    () => { void triggerDream(db, wsEmit, 'scheduled'); },
    timezone,
  );
  console.log(`[bunqsy] Dream Mode scheduled at 02:00 ${timezone}`);

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  const shutdown = (): void => {
    console.log('[bunqsy] Shutting down...');
    stopLoop();
    dreamTask.stop();
    try { closeDb(); } catch { /* ignore */ }
    void fastify.close().then(() => { process.exit(0); });
  };

  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
}

boot().catch((err: unknown) => {
  console.error('[bunqsy] Fatal boot error:', err);
  process.exit(1);
});

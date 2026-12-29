import type Database from 'better-sqlite3';
import { getDb } from '../memory/db.js';
import type { BunqSession } from './auth.js';

interface SessionRow {
  installation_token: string;
  session_token: string;
  user_id: number;
  public_key_pem: string;
  private_key_pem: string;
  server_public_key: string;
  expires_at: string;
}

/** Persist a bunq session so reads, writes and webhooks share the latest credentials. */
export function storeSession(session: BunqSession, db: Database.Database = getDb()): void {
  db.prepare(`
    INSERT INTO sessions
      (installation_token, session_token, user_id, public_key_pem, private_key_pem,
       server_public_key, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    session.installationToken,
    session.sessionToken,
    session.userId,
    session.keyPair.publicKeyPem,
    session.keyPair.privateKeyPem,
    session.serverPublicKey,
    session.expiresAt.toISOString(),
  );
}

/** Load the newest persisted session, ignoring sessions about to expire. */
export function loadLatestSession(db: Database.Database = getDb()): BunqSession | null {
  const row = db
    .prepare(`SELECT * FROM sessions ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get() as SessionRow | undefined;

  if (!row) return null;
  const expiresAt = new Date(row.expires_at);
  if (!Number.isFinite(expiresAt.getTime())) return null;
  // Discard sessions that expire within the next 5 minutes.
  if (expiresAt.getTime() - Date.now() < 5 * 60 * 1000) return null;

  return {
    installationToken: row.installation_token,
    sessionToken: row.session_token,
    userId: row.user_id,
    keyPair: { privateKeyPem: row.private_key_pem, publicKeyPem: row.public_key_pem },
    expiresAt,
    serverPublicKey: row.server_public_key,
  };
}

export function getLatestServerPublicKey(db: Database.Database = getDb()): string | undefined {
  const row = db
    .prepare(`SELECT server_public_key FROM sessions ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get() as { server_public_key?: string } | undefined;
  return row?.server_public_key || undefined;
}

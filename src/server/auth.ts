import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { nowUtcIso } from './time.ts';

export interface OrganiserRequest extends Request {
  organiser?: {
    uid: string;
    email: string;
    role: string;
  };
}

export interface StaffRequest extends Request {
  staff?: {
    eventId: number;
    staffName: string;
  };
}

export interface OrganiserMiddlewareOptions {
  requireFirebaseAuth?: boolean;
  enforceAllowlist?: boolean;
  verifyIdTokenOverride?: (token: string) => Promise<{ uid: string; email?: string; email_verified?: boolean }>;
}

/**
 * Accounts that are always owners with full rights. They can never be locked out, even when the tool
 * restarts with an empty organiser list or another account signs in first.
 * OWNER_EMAIL (one or more emails separated by commas) adds to this list.
 */
const BUILT_IN_OWNER_EMAILS = ['shuklaswati20031@gmail.com'];

export function isPermanentOwnerEmail(email: string): boolean {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return false;
  const fromEnv = (process.env['OWNER_EMAIL'] ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return BUILT_IN_OWNER_EMAILS.includes(wanted) || fromEnv.includes(wanted);
}

let cachedFirebaseProjectId: string | null | undefined;

function getConfiguredFirebaseProjectId(): string | null {
  if (cachedFirebaseProjectId !== undefined) return cachedFirebaseProjectId;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: unknown };
      const pid = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
      if (pid && pid !== 'remixed-project-id') {
        cachedFirebaseProjectId = pid;
        return pid;
      }
    }
  } catch {
    // ignore malformed config
  }
  cachedFirebaseProjectId = null;
  return null;
}

function getFirebaseAdminAuth() {
  const projectId = getConfiguredFirebaseProjectId();
  if (!projectId) return null;
  const existing = getApps().find((a) => a.name === 'sso-events-verifier');
  const app = existing ?? initializeApp({ projectId }, 'sso-events-verifier');
  return getAuth(app);
}

/**
 * After the live tool has been asleep its access list is empty until the saved copy is loaded. So that an
 * added person does not have to wait for the owner to open the tool first, look the person up in the
 * saved copy itself (read with that person's own Google sign-in). Answers are remembered for a minute.
 */
const cloudRoleCache = new Map<string, { role: string | null; at: number }>();

export function parseCloudAllowlistRole(doc: unknown, email: string): string | null {
  const wanted = email.trim().toLowerCase();
  const values = (doc as any)?.fields?.payload?.mapValue?.fields?.allowlist?.arrayValue?.values;
  if (!Array.isArray(values)) return null;
  for (const v of values) {
    const f = v?.mapValue?.fields;
    const rowEmail = String(f?.email?.stringValue ?? '').trim().toLowerCase();
    if (rowEmail && rowEmail === wanted) {
      const role = String(f?.role?.stringValue ?? '');
      return role === 'owner' || role === 'organiser' || role === 'viewer' ? role : 'organiser';
    }
  }
  return null;
}

async function lookupRoleInCloudCopy(idToken: string, email: string): Promise<string | null> {
  const cached = cloudRoleCache.get(email);
  if (cached && Date.now() - cached.at < 60_000) return cached.role;
  let role: string | null = null;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string; firestoreDatabaseId?: string };
    const projectId = String(cfg.projectId ?? '').trim();
    const databaseId = String(cfg.firestoreDatabaseId ?? '').trim() || '(default)';
    if (projectId) {
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(
        databaseId,
      )}/documents/shared_events/workspace-metadata`;
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok) role = parseCloudAllowlistRole(await resp.json(), email);
    }
  } catch {
    role = null;
  }
  cloudRoleCache.set(email, { role, at: Date.now() });
  if (cloudRoleCache.size > 500) cloudRoleCache.clear();
  return role;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createOrganiserMiddleware(db: Database.Database, options: OrganiserMiddlewareOptions = {}) {
  const requireAuth = Boolean(options.requireFirebaseAuth);

  return async (req: OrganiserRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';

    if (token) {
      try {
        const decoded = options.verifyIdTokenOverride
          ? await options.verifyIdTokenOverride(token)
          : await getFirebaseAdminAuth()?.verifyIdToken(token);

        if (!decoded) {
          res.status(503).json({ error: 'Firebase authentication verifier is not configured on the server.' });
          return;
        }
        if (!decoded.email || decoded.email_verified !== true) {
          res.status(403).json({ error: 'Please sign in with a verified Google account.' });
          return;
        }

        const email = decoded.email.toLowerCase();

        // A permanent owner always gets in with full rights
        if (isPermanentOwnerEmail(email)) {
          const nowOwner = nowUtcIso();
          db.prepare(
            `INSERT INTO allowlist (email, role, added_by, created_at) VALUES (?, 'owner', 'permanent_owner', ?)
             ON CONFLICT(email) DO UPDATE SET role = 'owner'`,
          ).run(email, nowOwner);
          db.prepare(
            `INSERT INTO settings (key, value, updated_at) VALUES ('allowlist_bootstrapped', '1', ?)
             ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
          ).run(nowOwner);
        }

        let entry = db
          .prepare('SELECT email, role FROM allowlist WHERE LOWER(email) = ?')
          .get(email) as { email: string; role: string } | undefined;

        if (!entry && process.env['K_SERVICE'] && !options.verifyIdTokenOverride) {
          const restoreDone = (
            db.prepare("SELECT value FROM settings WHERE key = 'cloud_restore_checked'").get() as { value: string } | undefined
          )?.value === '1';
          if (!restoreDone) {
            const cloudRole = await lookupRoleInCloudCopy(token, email);
            if (cloudRole) {
              db.prepare(
                `INSERT INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, 'cloud_copy', ?)
                 ON CONFLICT(email) DO UPDATE SET role = excluded.role`,
              ).run(email, cloudRole, nowUtcIso());
              entry = { email, role: cloudRole };
            }
          }
        }

        if (!entry) {
          const totalCount = (db.prepare('SELECT COUNT(*) AS cnt FROM allowlist').get() as { cnt: number }).cnt;
          const bootstrappedRow = db
            .prepare("SELECT value FROM settings WHERE key = 'allowlist_bootstrapped'")
            .get() as { value: string } | undefined;

          // On the live tool nobody becomes owner just by signing in first: after a restart the access list
          // is empty for a moment, and it comes back from the cloud copy as soon as the owner opens the tool.
          const firstSignInBecomesOwner = !process.env['K_SERVICE'];
          if (totalCount === 0 && bootstrappedRow?.value !== '1' && firstSignInBecomesOwner) {
            const envOwner = process.env['OWNER_EMAIL']?.trim().toLowerCase() || '';
            const now = nowUtcIso();
            if (envOwner && envOwner !== email) {
              db.prepare(
                'INSERT OR IGNORE INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, ?, ?)',
              ).run(envOwner, 'owner', 'env_owner', now);
              db.prepare(
                `INSERT INTO settings (key, value, updated_at) VALUES ('allowlist_bootstrapped', '1', ?)
                 ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
              ).run(now);
              res.status(403).json({ error: 'Not authorised' });
              return;
            }

            db.prepare(
              'INSERT OR IGNORE INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, ?, ?)',
            ).run(email, 'owner', 'bootstrap', now);
            db.prepare(
              `INSERT INTO settings (key, value, updated_at) VALUES ('allowlist_bootstrapped', '1', ?)
               ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
            ).run(now);
            entry = { email, role: 'owner' };
          } else {
            res.status(403).json({ error: 'Not authorised' });
            return;
          }
        }

        const role =
          entry.role === 'owner' || entry.role === 'organiser' || entry.role === 'viewer'
            ? entry.role
            : 'viewer';

        req.organiser = {
          uid: decoded.uid,
          email: entry.email.toLowerCase(),
          role,
        };
        next();
        return;
      } catch {
        res.status(401).json({ error: 'Your Google sign-in session expired. Please sign in again.' });
        return;
      }
    }

    if (requireAuth || options.enforceAllowlist) {
      res.status(401).json({ error: 'Please sign in with Google to access the organiser dashboard.' });
      return;
    }

    req.organiser = {
      uid: 'organiser',
      email: 'Organiser',
      role: 'owner',
    };
    next();
  };
}

export function requireEditorRole(req: OrganiserRequest, res: Response, next: NextFunction): void {
  const role = req.organiser?.role;
  if (role === 'owner' || role === 'organiser') {
    next();
    return;
  }
  res.status(403).json({ error: 'Not authorised: viewers cannot send messages or modify data.' });
}

export function requireOwnerRole(req: OrganiserRequest, res: Response, next: NextFunction): void {
  if (req.organiser?.role === 'owner') {
    next();
    return;
  }
  res.status(403).json({ error: 'Not authorised: only the owner can manage organiser access.' });
}

export function hashStaffToken(token: string): string {
  return hashToken(token);
}

export function getClientDeviceKey(req: Request): string {
  const ip =
    (typeof req.headers['x-forwarded-for'] === 'string' && req.headers['x-forwarded-for'].split(',')[0].trim()) ||
    req.ip ||
    'unknown';
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 80);
  return crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 24);
}

export function checkPinRateLimit(
  db: Database.Database,
  deviceKey: string,
  eventId: number,
): { allowed: boolean; remainingAttempts: number } {
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  db.prepare('DELETE FROM pin_attempts WHERE failed_at < ?').run(cutoff);

  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM pin_attempts WHERE device_key = ? AND event_id = ? AND failed_at >= ?')
    .get(deviceKey, eventId, cutoff) as { cnt: number };

  const count = row.cnt;
  return {
    allowed: count < 5,
    remainingAttempts: Math.max(0, 5 - count),
  };
}

export function recordFailedPinAttempt(db: Database.Database, deviceKey: string, eventId: number): void {
  db.prepare('INSERT INTO pin_attempts (device_key, event_id, failed_at) VALUES (?, ?, ?)').run(
    deviceKey,
    eventId,
    nowUtcIso(),
  );
}

export function clearPinAttempts(db: Database.Database, deviceKey: string, eventId: number): void {
  db.prepare('DELETE FROM pin_attempts WHERE device_key = ? AND event_id = ?').run(deviceKey, eventId);
}

export function createStaffSession(db: Database.Database, eventId: number, staffName: string): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashStaffToken(token);
  const now = nowUtcIso();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  db.prepare(
    'INSERT INTO staff_sessions (token_hash, event_id, staff_name, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(tokenHash, eventId, staffName.trim(), expiresAt, now);

  return { token, expiresAt };
}

export function createStaffMiddleware(db: Database.Database) {
  return (req: StaffRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Staff sign-in required.' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const tokenHash = hashStaffToken(token);
    const session = db
      .prepare('SELECT event_id, staff_name, expires_at FROM staff_sessions WHERE token_hash = ?')
      .get(tokenHash) as { event_id: number; staff_name: string; expires_at: string } | undefined;

    if (!session || Date.parse(session.expires_at) <= Date.now()) {
      if (session) {
        db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(tokenHash);
      }
      res.status(401).json({ error: 'Staff session expired. Please enter the event PIN again.' });
      return;
    }

    req.staff = {
      eventId: session.event_id,
      staffName: session.staff_name,
    };
    next();
  };
}

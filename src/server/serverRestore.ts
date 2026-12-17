import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { getApps, initializeApp } from 'firebase-admin/app';
import { restoreWorkspaceBackupSnapshot } from './cloudBackup.ts';
import {
  applyDefaultAndheriSheet,
  applyDefaultSendOnCheckin,
  saveReminderPhoto,
  isCloudRestorePending,
  markCloudRestoreChecked,
} from './db.ts';

/**
 * The live tool forgets everything whenever it has been asleep. Until now the saved copy only came back
 * when an organiser opened the dashboard, so a guest's "Yes" that arrived in between found no guest list.
 * Here the tool reads the saved copy by itself as soon as it wakes up. If it is not allowed to read it,
 * nothing changes: the dashboard still brings the copy back the old way.
 */

const WORKSPACE_DOC_ID = 'workspace-metadata';
const MAX_CHUNKS = 100;

let lastNote = 'not tried yet';
let inFlight: Promise<boolean> | null = null;
let lastAttemptAt = 0;

export function getServerRestoreNote(): string {
  return lastNote;
}

function readFirebaseConfig(): { projectId: string; databaseId: string } | null {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string; firestoreDatabaseId?: string };
    const projectId = String(cfg.projectId ?? '').trim();
    if (!projectId || projectId === 'remixed-project-id') return null;
    return { projectId, databaseId: String(cfg.firestoreDatabaseId ?? '').trim() };
  } catch {
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Turns the saved documents into the same shape the dashboard sends when it brings the copy back. */
export function buildRestoreSnapshotFromDocs(
  eventDocs: Array<{ id: string; data: Record<string, unknown> }>,
  chunksByEvent: Map<string, Array<Record<string, unknown>>>,
): { snapshot: Record<string, unknown>; eventCount: number; guestCount: number } {
  const events: Array<Record<string, unknown>> = [];
  let extras: Record<string, unknown> | null = null;
  let guestCount = 0;

  for (const doc of eventDocs) {
    const data = doc.data;
    const payload = data['payload'] as Record<string, unknown> | undefined;
    if (!data['slug'] || !data['name'] || !payload || typeof payload !== 'object') continue;
    if (doc.id === WORKSPACE_DOC_ID || data['slug'] === WORKSPACE_DOC_ID) {
      extras = payload;
      continue;
    }
    const chunkCount = Math.max(0, Math.min(MAX_CHUNKS, Number(data['chunkCount'] ?? 0)));
    const guests: Array<Record<string, unknown>> = [];
    const chunks = (chunksByEvent.get(doc.id) ?? [])
      .filter((c) => typeof c['chunkIndex'] === 'number' && (c['chunkIndex'] as number) < chunkCount)
      .sort((a, b) => Number(a['chunkIndex'] ?? 0) - Number(b['chunkIndex'] ?? 0));
    for (const ch of chunks) {
      if (Array.isArray(ch['guests'])) guests.push(...(ch['guests'] as Array<Record<string, unknown>>));
    }
    guestCount += guests.length;
    const list = (key: string) => (Array.isArray(payload[key]) ? (payload[key] as unknown[]) : []);
    events.push({
      event: payload,
      guests,
      deletedGuests: list('deletedGuests'),
      rejectedImports: list('rejectedImports'),
      messageLogs: list('messageLogs'),
      sheetWriteQueue: list('sheetWriteQueue'),
    });
  }

  const extraList = (key: string) => (extras && Array.isArray(extras[key]) ? (extras[key] as unknown[]) : []);
  return {
    snapshot: {
      version: 2,
      events,
      replacePristineDefault: true,
      allowlist: extraList('allowlist'),
      needsAttentionReplies: extraList('needsAttentionReplies'),
      webhookEvents: extraList('webhookEvents'),
      activityLogs: extraList('activityLogs'),
      settings: extras && extras['settings'] && typeof extras['settings'] === 'object' ? extras['settings'] : {},
    },
    eventCount: events.length,
    guestCount,
  };
}

async function runServerRestore(db: Database.Database): Promise<boolean> {
  const cfg = readFirebaseConfig();
  if (!cfg) {
    lastNote = 'no saved-copy settings found';
    return false;
  }
  const existing = getApps().find((a) => a.name === 'sso-events-restore');
  const app = existing ?? initializeApp({ projectId: cfg.projectId }, 'sso-events-restore');
  // Loaded only when needed, so the tool still starts normally even if this part is unavailable
  const { getFirestore } = await import('firebase-admin/firestore');
  const fsdb = cfg.databaseId ? getFirestore(app, cfg.databaseId) : getFirestore(app);

  const eventSnap = await withTimeout(fsdb.collection('shared_events').limit(60).get(), 20_000, 'Reading the saved copy');
  const eventDocs = eventSnap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> }));
  const chunksByEvent = new Map<string, Array<Record<string, unknown>>>();
  const savedPhotos: Array<{ slug: string; wave: number; mime: string; data: Buffer }> = [];
  for (const doc of eventDocs) {
    if (doc.id === WORKSPACE_DOC_ID) continue;
    if (Number(doc.data['chunkCount'] ?? 0) <= 0) continue;
    const chunkSnap = await withTimeout(
      fsdb.collection('shared_events').doc(doc.id).collection('chunks').limit(MAX_CHUNKS + 10).get(),
      20_000,
      'Reading the saved guest list',
    );
    chunksByEvent.set(
      doc.id,
      chunkSnap.docs.map((d) => d.data() as Record<string, unknown>),
    );
    // The organiser's own reminder photos are kept beside the guest list
    for (const d of chunkSnap.docs) {
      const first = (d.data() as { guests?: Array<Record<string, unknown>> }).guests?.[0];
      if (!first || first['kind'] !== 'reminder_photo') continue;
      const wave = Number(first['wave']);
      const base64 = String(first['data'] ?? '');
      if (![1, 2, 3].includes(wave) || !base64) continue;
      savedPhotos.push({
        slug: String(doc.data['slug'] ?? doc.id),
        wave,
        mime: first['mime'] === 'image/png' ? 'image/png' : 'image/jpeg',
        data: Buffer.from(base64, 'base64'),
      });
    }
  }

  const built = buildRestoreSnapshotFromDocs(eventDocs, chunksByEvent);
  if (built.eventCount === 0) {
    // Nothing found: leave the decision to the dashboard, exactly as before.
    lastNote = 'read ok, but no saved events were found';
    return false;
  }
  if (!isCloudRestorePending(db)) {
    lastNote = 'already loaded by the dashboard';
    return true;
  }
  const result = restoreWorkspaceBackupSnapshot(db, built.snapshot as never, { replacePristineDefault: true });
  applyDefaultAndheriSheet(db);
  applyDefaultSendOnCheckin(db);
  for (const ph of savedPhotos) {
    try {
      saveReminderPhoto(db, ph.slug, ph.wave, ph.mime, ph.data);
    } catch {
      // a photo that cannot be brought back must never stop the guest list from loading
    }
  }
  markCloudRestoreChecked(db);
  lastNote = `loaded by itself at ${new Date().toISOString()}: ${result.restoredEvents} event(s), ${result.restoredGuests} guest(s)`;
  return true;
}

/**
 * Loads the saved copy if it has not been loaded yet. Safe to call often: one attempt runs at a time and a
 * failed attempt is not repeated for 30 seconds. Resolves true when the saved copy is in place.
 */
export function ensureServerRestore(db: Database.Database): Promise<boolean> {
  if (!isCloudRestorePending(db)) return Promise.resolve(true);
  if (inFlight) return inFlight;
  if (Date.now() - lastAttemptAt < 30_000) return Promise.resolve(false);
  lastAttemptAt = Date.now();
  inFlight = runServerRestore(db)
    .catch((err) => {
      lastNote = `could not load by itself: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
      return false;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import {
  OperationType,
  apiFetch,
  db,
  handleFirestoreError,
  syncOrganiserProfile,
} from './firebase.ts';

const CHUNK_SIZE = 250;
const MAX_CHUNKS = 100;
// Firestore refuses document ids of the form __name__ ("reserved"), which made every cloud save fail.
const WORKSPACE_DOC_ID = 'workspace-metadata';

interface SnapshotEventEntry {
  event: Record<string, unknown>;
  guests: Array<Record<string, unknown>>;
  deletedGuests?: Array<Record<string, unknown>>;
  rejectedImports?: Array<Record<string, unknown>>;
  messageLogs?: Array<Record<string, unknown>>;
  sheetWriteQueue?: Array<Record<string, unknown>>;
}

interface WorkspaceSnapshotResponse {
  version?: number;
  events?: SnapshotEventEntry[];
  webhookEvents?: Array<Record<string, unknown>>;
  activityLogs?: Array<Record<string, unknown>>;
  allowlist?: Array<Record<string, unknown>>;
  needsAttentionReplies?: Array<Record<string, unknown>>;
  settings?: Record<string, string>;
}

// Per-session in-memory hashes to skip unchanged Firestore writes and preserve free-tier quota
const lastEventPayloadHash = new Map<string, string>();
const lastChunkHash = new Map<string, string>();
const lastChunkCountBySlug = new Map<string, number>();
const ensuredProfileUids = new Set<string>();

let activeBackupPromise: Promise<void> | null = null;
let backupQueued = false;

export function clearFirestoreBackupSessionCaches(): void {
  lastEventPayloadHash.clear();
  lastChunkHash.clear();
  lastChunkCountBySlug.clear();
  ensuredProfileUids.clear();
  backupQueued = false;
}

function fastHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 255);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${input.length}`;
}

function sanitizeDocId(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'event'
  );
}

function sanitizePlainValue(val: unknown): unknown {
  if (val === undefined) return null;
  if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(sanitizePlainValue);
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizePlainValue(v);
      }
    }
    return out;
  }
  return String(val);
}

function buildCompactMessageLog(log: Record<string, unknown>): Record<string, unknown> {
  return sanitizePlainValue({
    guestName: String(log.guestName ?? log.guest_name ?? '').slice(0, 120),
    phone: String(log.phone ?? '').slice(0, 30),
    kind: String(log.kind ?? 'invite'),
    templateName: String(log.templateName ?? log.template_name ?? '').slice(0, 120),
    providerMessageId: String(log.providerMessageId ?? log.provider_message_id ?? '').slice(0, 120),
    status: String(log.status ?? 'sent'),
    errorCode: String(log.errorCode ?? log.error_code ?? '').slice(0, 60),
    errorDetail: String(log.errorDetail ?? log.error_detail ?? '').slice(0, 250),
    rawResponse: String(log.rawResponse ?? log.raw_response ?? '').slice(0, 250),
    createdAt: log.createdAt ?? log.created_at ?? '',
    updatedAt: log.updatedAt ?? log.updated_at ?? '',
  }) as Record<string, unknown>;
}

function buildCompactEventPayload(
  ev: Record<string, unknown>,
  extras?: {
    deletedGuests?: Array<Record<string, unknown>>;
    rejectedImports?: Array<Record<string, unknown>>;
    messageLogs?: Array<Record<string, unknown>>;
    sheetWriteQueue?: Array<Record<string, unknown>>;
  },
): Record<string, unknown> {
  return sanitizePlainValue({
    slug: ev.slug ?? '',
    name: ev.name ?? '',
    eventDate: ev.eventDate ?? '',
    startTime: ev.startTime ?? '',
    endTime: ev.endTime ?? '',
    venueName: ev.venueName ?? '',
    venueAddress: ev.venueAddress ?? '',
    status: ev.status ?? 'draft',
    staffPin: ev.staffPin ?? '',
    passPrefix: ev.passPrefix ?? 'SSO',
    inviteImageUrl: ev.inviteImageUrl ?? '',
    passLayout: ev.passLayout ?? {},
    templateInvite: ev.templateInvite ?? '',
    templateInviteBodyVars: ev.templateInviteBodyVars ?? 'none',
    templateInvitePersonal: ev.templateInvitePersonal ?? '',
    templateInvitePersonalBodyVars: ev.templateInvitePersonalBodyVars ?? 'guest_name',
    templatePass: ev.templatePass ?? '',
    templatePassBodyVars: ev.templatePassBodyVars ?? 'guest_name',
    templateReminder: ev.templateReminder ?? '',
    templateReminderBodyVars: ev.templateReminderBodyVars ?? 'guest_name',
    templateReminder2: ev.templateReminder2 ?? '',
    templateReminder2BodyVars: ev.templateReminder2BodyVars ?? 'guest_name',
    templateReminder3: ev.templateReminder3 ?? '',
    templateReminder3BodyVars: ev.templateReminder3BodyVars ?? 'guest_name',
    templateCheckin: ev.templateCheckin ?? '',
    templateCheckinBodyVars: ev.templateCheckinBodyVars ?? 'guest_name',
    sendOnCheckin: Boolean(ev.sendOnCheckin),
    templateThankyou: ev.templateThankyou ?? '',
    templateThankyouBodyVars: ev.templateThankyouBodyVars ?? 'guest_name',
    templateLanguage: ev.templateLanguage ?? 'en',
    dailyCap: ev.dailyCap ?? null,
    sendRateMs: ev.sendRateMs ?? 500,
    sendConcurrency: ev.sendConcurrency ?? 2,
    qrOnYes: ev.qrOnYes ?? true,
    practiceMode: ev.practiceMode ?? false,
    yesPhrases: ev.yesPhrases ?? [],
    noPhrases: ev.noPhrases ?? [],
    sheetId: ev.sheetId ?? '',
    sheetName: ev.sheetName ?? '',
    sheetTab: ev.sheetTab ?? 'qr_invite',
    sheetAutoSync: ev.sheetAutoSync ?? false,
    appsScriptUrl: ev.appsScriptUrl ?? '',
    bridgeToken: ev.bridgeToken ?? '',
    deletedGuests: Array.isArray(extras?.deletedGuests) ? extras.deletedGuests.slice(0, 200) : [],
    rejectedImports: Array.isArray(extras?.rejectedImports) ? extras.rejectedImports.slice(0, 150) : [],
    messageLogs: Array.isArray(extras?.messageLogs)
      ? extras.messageLogs.slice(0, 150).map(buildCompactMessageLog)
      : [],
    sheetWriteQueue: Array.isArray(extras?.sheetWriteQueue) ? extras.sheetWriteQueue.slice(0, 250) : [],
    createdAt: ev.createdAt ?? '',
    updatedAt: ev.updatedAt ?? '',
  }) as Record<string, unknown>;
}

function buildCompactGuest(g: Record<string, unknown>): Record<string, unknown> {
  return sanitizePlainValue({
    name: g.name ?? '',
    phone: g.phone ?? '',
    passId: g.passId ?? '',
    rsvp: g.rsvp ?? '',
    rsvpAt: g.rsvpAt ?? null,
    inviteStatus: g.inviteStatus ?? 'not_invited',
    inviteAt: g.inviteAt ?? null,
    passStatus: g.passStatus ?? 'not_sent',
    passAt: g.passAt ?? null,
    passAttempt: Number(g.passAttempt ?? 0),
    passRetryCount: Number(g.passRetryCount ?? 0),
    passNextRetryAt: g.passNextRetryAt ?? null,
    passClaimedForRsvpAt: g.passClaimedForRsvpAt ?? null,
    sheetRowIndex: g.sheetRowIndex ?? null,
    needsSheetSync: Boolean(g.needsSheetSync),
    reminderStatus: g.reminderStatus ?? 'not_sent',
    reminderAt: g.reminderAt ?? null,
    reminderCount: Number(g.reminderCount ?? 0),
    reminder1At: g.reminder1At ?? null,
    reminder2At: g.reminder2At ?? null,
    reminder3At: g.reminder3At ?? null,
    reminder4At: g.reminder4At ?? null,
    checkinMsgStatus: g.checkinMsgStatus ?? 'not_sent',
    checkinMsgAt: g.checkinMsgAt ?? null,
    thankyouStatus: g.thankyouStatus ?? 'not_sent',
    thankyouAt: g.thankyouAt ?? null,
    checkedInAt: g.checkedInAt ?? null,
    checkedInBy: g.checkedInBy ?? '',
    remarks: g.remarks ?? '',
    sheetExcluded: Boolean(g.sheetExcluded),
    lastError: g.lastError ?? '',
    lastResult: g.lastResult ?? '',
    createdAt: g.createdAt ?? '',
    updatedAt: g.updatedAt ?? '',
  }) as Record<string, unknown>;
}

function buildWorkspaceMetadataPayload(data: WorkspaceSnapshotResponse): Record<string, unknown> {
  return sanitizePlainValue({
    kind: 'workspace_extras',
    version: 2,
    allowlist: Array.isArray(data.allowlist) ? data.allowlist.slice(0, 100) : [],
    needsAttentionReplies: Array.isArray(data.needsAttentionReplies)
      ? data.needsAttentionReplies.slice(0, 150)
      : [],
    webhookEvents: Array.isArray(data.webhookEvents)
      ? data.webhookEvents.slice(0, 200).map((w) => ({
          ...w,
          payload_snippet: String(w.payload_snippet ?? '').slice(0, 250),
        }))
      : [],
    activityLogs: Array.isArray(data.activityLogs) ? data.activityLogs.slice(0, 200) : [],
    settings: data.settings ?? {},
  }) as Record<string, unknown>;
}

function isPermissionDeniedError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'permission-denied' ||
    msg.toLowerCase().includes('missing or insufficient permissions') ||
    msg.toLowerCase().includes('permission-denied')
  );
}

async function reportCloudSyncAck(ok: boolean, error?: string): Promise<void> {
  try {
    await apiFetch('/api/organiser/cloud-sync-ack', {
      method: 'POST',
      body: JSON.stringify(
        ok
          ? { ok: true, savedAt: new Date().toISOString() }
          : { ok: false, error: (error || 'Firestore backup failed').slice(0, 300) },
      ),
    });
  } catch {
    // Non-fatal UI telemetry ack
  }
}

/**
 * Restores events, guests, message logs, webhook events, activity logs, allowlist & queues from Firestore.
 * Reads from `/shared_events` first so every allowlisted team member shares the same state, falling back
 * to legacy per-user backups if `/shared_events` is empty or unavailable.
 */
// ---------------------------------------------------------------------------
// The organiser's own photo for Reminder 1, 2, 3. Kept beside the guest list in the saved copy, under a
// number (100) that real guest lists never use (they use 0 to 99), so it comes back after a restart.
// ---------------------------------------------------------------------------
const REMINDER_PHOTO_INDEX = 100;

function base64ToBlob(base64: string, mime: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function saveReminderPhotoToCloud(
  user: User,
  rawSlug: string,
  wave: number,
  mime: string,
  base64: string,
): Promise<void> {
  const slug = sanitizeDocId(String(rawSlug ?? '')).slice(0, 80);
  if (!slug) throw new Error('Event not found.');
  await setDoc(doc(db, 'shared_events', slug, 'chunks', `reminder-photo-${wave}`), {
    ownerId: user.uid,
    chunkIndex: REMINDER_PHOTO_INDEX,
    guests: [{ kind: 'reminder_photo', wave, mime, data: base64 }],
    updatedAt: serverTimestamp(),
  });
}

export async function deleteReminderPhotoFromCloud(rawSlug: string, wave: number): Promise<void> {
  const slug = sanitizeDocId(String(rawSlug ?? '')).slice(0, 80);
  if (!slug) return;
  await deleteDoc(doc(db, 'shared_events', slug, 'chunks', `reminder-photo-${wave}`));
}
export async function restoreFromFirestoreIfNeeded(
  user: User,
  options: { replacePristineDefault?: boolean } = {},
): Promise<{ restoredEvents: number; restoredGuests: number }> {
  if (!user.uid || !user.emailVerified) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  let useSharedCollection = true;
  let eventDocs;
  const sharedEventsPath = 'shared_events';
  try {
    const sharedQ = query(collection(db, 'shared_events'), limit(60));
    eventDocs = await getDocs(sharedQ);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      useSharedCollection = false;
      eventDocs = undefined;
    } else {
      handleFirestoreError(err, OperationType.LIST, sharedEventsPath);
    }
  }

  if (!eventDocs || eventDocs.empty) {
    useSharedCollection = false;
    const legacyEventsPath = `users/${user.uid}/events`;
    try {
      const legacyQ = query(
        collection(db, 'users', user.uid, 'events'),
        where('ownerId', '==', user.uid),
        limit(60),
      );
      eventDocs = await getDocs(legacyQ);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, legacyEventsPath);
    }
  }

  if (!eventDocs || eventDocs.empty) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  const payloadEvents: Array<{
    event: Record<string, unknown>;
    guests: Array<Record<string, unknown>>;
    deletedGuests?: Array<Record<string, unknown>>;
    rejectedImports?: Array<Record<string, unknown>>;
    messageLogs?: Array<Record<string, unknown>>;
    sheetWriteQueue?: Array<Record<string, unknown>>;
  }> = [];

  let workspaceExtras: Record<string, unknown> | null = null;
  const savedReminderPhotos: Array<{ slug: string; wave: number; mime: string; data: string }> = [];

  for (const evDoc of eventDocs.docs) {
    const data = evDoc.data() as {
      slug?: string;
      name?: string;
      payload?: Record<string, unknown>;
      chunkCount?: number;
    };
    if (!data?.slug || !data?.name || !data?.payload) continue;

    if (evDoc.id === WORKSPACE_DOC_ID || data.slug === WORKSPACE_DOC_ID) {
      workspaceExtras = data.payload;
      continue;
    }

    const chunkCount = Math.max(0, Math.min(MAX_CHUNKS, Number(data.chunkCount ?? 0)));
    const chunksPath = useSharedCollection
      ? `shared_events/${evDoc.id}/chunks`
      : `users/${user.uid}/events/${evDoc.id}/chunks`;
    const allGuests: Array<Record<string, unknown>> = [];

    if (chunkCount > 0) {
      try {
        const cq = useSharedCollection
          ? query(collection(db, 'shared_events', evDoc.id, 'chunks'), limit(MAX_CHUNKS + 10))
          : query(
              collection(db, 'users', user.uid, 'events', evDoc.id, 'chunks'),
              where('ownerId', '==', user.uid),
              limit(MAX_CHUNKS),
            );
        const chunkSnap = await getDocs(cq);
        // The organiser's own reminder photos are kept beside the guest list
        for (const d of chunkSnap.docs) {
          const first = (d.data() as { guests?: Array<Record<string, unknown>> }).guests?.[0];
          if (!first || first.kind !== 'reminder_photo') continue;
          const wave = Number(first.wave);
          const b64 = String(first.data ?? '');
          if ([1, 2, 3].includes(wave) && b64) {
            savedReminderPhotos.push({
              slug: String(data.slug),
              wave,
              mime: first.mime === 'image/png' ? 'image/png' : 'image/jpeg',
              data: b64,
            });
          }
        }
        const sortedChunks = chunkSnap.docs
          .map((d) => d.data() as { chunkIndex?: number; guests?: Array<Record<string, unknown>> })
          .filter((c) => typeof c.chunkIndex === 'number' && c.chunkIndex < chunkCount)
          .sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));

        for (const ch of sortedChunks) {
          if (Array.isArray(ch.guests)) {
            const idx = ch.chunkIndex ?? 0;
            const compactList = ch.guests.map(buildCompactGuest);
            const prefix = useSharedCollection ? 'shared' : 'personal';
            lastChunkHash.set(`${prefix}:${evDoc.id}:${idx}`, fastHash(JSON.stringify(compactList)));
            allGuests.push(...compactList);
          }
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, chunksPath);
      }
    }

    const rawPayload = data.payload;
    const deletedGuests = Array.isArray(rawPayload.deletedGuests)
      ? (rawPayload.deletedGuests as Array<Record<string, unknown>>)
      : [];
    const rejectedImports = Array.isArray(rawPayload.rejectedImports)
      ? (rawPayload.rejectedImports as Array<Record<string, unknown>>)
      : [];
    const messageLogs = Array.isArray(rawPayload.messageLogs)
      ? (rawPayload.messageLogs as Array<Record<string, unknown>>)
      : [];
    const sheetWriteQueue = Array.isArray(rawPayload.sheetWriteQueue)
      ? (rawPayload.sheetWriteQueue as Array<Record<string, unknown>>)
      : [];

    const compactPayload = buildCompactEventPayload(rawPayload, {
      deletedGuests,
      rejectedImports,
      messageLogs,
      sheetWriteQueue,
    });
    const prefix = useSharedCollection ? 'shared' : 'personal';
    lastEventPayloadHash.set(`${prefix}:${evDoc.id}`, fastHash(JSON.stringify({ payload: compactPayload, chunkCount })));
    lastChunkCountBySlug.set(`${prefix}:${evDoc.id}`, chunkCount);

    payloadEvents.push({
      event: compactPayload,
      guests: allGuests,
      deletedGuests,
      rejectedImports,
      messageLogs,
      sheetWriteQueue,
    });
  }

  if (payloadEvents.length === 0 && !workspaceExtras) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  const res = await apiFetch('/api/organiser/restore-backup', {
    method: 'POST',
    body: JSON.stringify({
      version: 2,
      events: payloadEvents,
      replacePristineDefault: Boolean(options.replacePristineDefault),
      allowlist: Array.isArray(workspaceExtras?.allowlist) ? workspaceExtras?.allowlist : [],
      needsAttentionReplies: Array.isArray(workspaceExtras?.needsAttentionReplies)
        ? workspaceExtras?.needsAttentionReplies
        : [],
      webhookEvents: Array.isArray(workspaceExtras?.webhookEvents) ? workspaceExtras?.webhookEvents : [],
      activityLogs: Array.isArray(workspaceExtras?.activityLogs) ? workspaceExtras?.activityLogs : [],
      settings:
        workspaceExtras?.settings && typeof workspaceExtras.settings === 'object' ? workspaceExtras.settings : {},
    }),
  });
  if (!res.ok) {
    throw new Error(`Bringing back the saved copy failed (${res.status}).`);
  }
  const result = (await res.json()) as { restoredEvents?: number; restoredGuests?: number };
  // Put the organiser's own reminder photos back as well (a failure here never blocks the guest list)
  for (const ph of savedReminderPhotos) {
    try {
      const form = new FormData();
      form.append('file', base64ToBlob(ph.data, ph.mime), `reminder-${ph.wave}.jpg`);
      form.append('quiet', '1');
      await apiFetch(`/api/organiser/reminder-photos/${encodeURIComponent(ph.slug)}/${ph.wave}`, { method: 'POST', body: form });
    } catch {
      // ignore
    }
  }
  return {
    restoredEvents: Number(result.restoredEvents ?? 0),
    restoredGuests: Number(result.restoredGuests ?? 0),
  };
}

export async function restoreFromFirestoreIfServerEmpty(
  user: User,
): Promise<{ restoredEvents: number; restoredGuests: number }> {
  return restoreFromFirestoreIfNeeded(user, { replacePristineDefault: false });
}

let sharedBackupAvailable = true;

async function writeEventToTarget(
  user: User,
  target: 'shared' | 'personal',
  slug: string,
  name: string,
  compactPayload: Record<string, unknown>,
  chunks: Array<Array<Record<string, unknown>>>,
  evHash: string,
): Promise<void> {
  const chunkCount = chunks.length;
  const eventPath = target === 'shared' ? `shared_events/${slug}` : `users/${user.uid}/events/${slug}`;
  const eventRef =
    target === 'shared' ? doc(db, 'shared_events', slug) : doc(db, 'users', user.uid, 'events', slug);

  if (lastEventPayloadHash.get(`${target}:${slug}`) !== evHash) {
    try {
      await setDoc(eventRef, {
        ownerId: user.uid,
        slug,
        name,
        payload: compactPayload,
        chunkCount,
        updatedAt: serverTimestamp(),
      });
      lastEventPayloadHash.set(`${target}:${slug}`, evHash);
    } catch (err) {
      if (target === 'shared' && isPermissionDeniedError(err)) {
        throw err;
      }
      handleFirestoreError(err, OperationType.WRITE, eventPath);
    }
  }

  // Only the parts of the guest list that changed are written, several at the same time, so a big list saves quickly
  const writeChunk = async (idx: number): Promise<void> => {
    const chunkGuests = chunks[idx];
    const key = `${target}:${slug}:${idx}`;
    const chHash = fastHash(JSON.stringify(chunkGuests));
    if (lastChunkHash.get(key) === chHash) return;

    const chunkPath =
      target === 'shared'
        ? `shared_events/${slug}/chunks/${idx}`
        : `users/${user.uid}/events/${slug}/chunks/${idx}`;
    const chunkRef =
      target === 'shared'
        ? doc(db, 'shared_events', slug, 'chunks', String(idx))
        : doc(db, 'users', user.uid, 'events', slug, 'chunks', String(idx));
    try {
      await setDoc(chunkRef, {
        ownerId: user.uid,
        chunkIndex: idx,
        guests: chunkGuests,
        updatedAt: serverTimestamp(),
      });
      lastChunkHash.set(key, chHash);
    } catch (err) {
      if (target === 'shared' && isPermissionDeniedError(err)) {
        throw err;
      }
      handleFirestoreError(err, OperationType.WRITE, chunkPath);
    }
  };
  let nextChunk = 0;
  const chunkWorker = async (): Promise<void> => {
    while (nextChunk < chunks.length) {
      const idx = nextChunk++;
      await writeChunk(idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, chunks.length) }, () => chunkWorker()));

  const prevChunkCount = lastChunkCountBySlug.get(`${target}:${slug}`) ?? 0;
  if (prevChunkCount > chunkCount) {
    for (let staleIdx = chunkCount; staleIdx < prevChunkCount; staleIdx++) {
      const stalePath =
        target === 'shared'
          ? `shared_events/${slug}/chunks/${staleIdx}`
          : `users/${user.uid}/events/${slug}/chunks/${staleIdx}`;
      const staleRef =
        target === 'shared'
          ? doc(db, 'shared_events', slug, 'chunks', String(staleIdx))
          : doc(db, 'users', user.uid, 'events', slug, 'chunks', String(staleIdx));
      try {
        await deleteDoc(staleRef);
        lastChunkHash.delete(`${target}:${slug}:${staleIdx}`);
      } catch (err) {
        if (target === 'shared' && isPermissionDeniedError(err)) {
          throw err;
        }
        handleFirestoreError(err, OperationType.DELETE, stalePath);
      }
    }
  }
  lastChunkCountBySlug.set(`${target}:${slug}`, chunkCount);
}

/** What the last finished save really wrote, so the screen can say it instead of a bare "Saved". */
let lastBackupSummary: { events: number; guests: number; at: number } | null = null;
export function getLastBackupSummary(): { events: number; guests: number; at: number } | null {
  return lastBackupSummary;
}

async function runBackupPass(user: User): Promise<void> {
  const res = await apiFetch('/api/organiser/backup-snapshot');
  if (!res.ok) {
    // Never pretend: if the app would not hand over its data, nothing was saved.
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      res.status === 409
        ? 'NOTHING WAS SAVED. The app has just woken up and is still loading your last saved copy. Wait one minute, press the refresh icon, check your events and guests are back, then press Save to cloud now again.'
        : `NOTHING WAS SAVED. ${body.error || `The app answered with error ${res.status}`}`,
    );
  }
  const data = (await res.json()) as WorkspaceSnapshotResponse;
  const entries = Array.isArray(data.events) ? data.events : [];
  if (entries.length === 0) {
    throw new Error('NOTHING WAS SAVED. The app has no events to save right now.');
  }
  lastBackupSummary = {
    events: entries.length,
    guests: entries.reduce((sum, e) => sum + (Array.isArray(e.guests) ? e.guests.length : 0), 0),
    at: Date.now(),
  };

  // SAFETY: after the app has been asleep it can briefly show an empty "basic" copy. That empty copy must never
  // be written over a saved copy that has guests in it. Check before writing anything at all.
  if (sharedBackupAvailable) {
    const emptied: string[] = [];
    try {
      for (const entry of entries) {
        const guestCount = Array.isArray(entry.guests) ? entry.guests.length : 0;
        const deletedCount = Array.isArray(entry.deletedGuests) ? entry.deletedGuests.length : 0;
        if (guestCount > 0 || deletedCount > 0) continue; // has guests, or the organiser removed them on purpose
        const slug = sanitizeDocId(String(entry.event.slug ?? '')).slice(0, 80);
        if (!slug) continue;
        const saved = await getDoc(doc(db, 'shared_events', slug));
        if (saved.exists() && Number((saved.data() as { chunkCount?: number }).chunkCount ?? 0) > 0) {
          emptied.push(String(entry.event.name ?? slug));
        }
      }
      const onlyBasicEvent =
        entries.length === 1 &&
        String(entries[0].event.slug ?? '') === 'sso-andheri' &&
        (Array.isArray(entries[0].guests) ? entries[0].guests.length : 0) === 0;
      if (onlyBasicEvent && emptied.length === 0) {
        const savedDocs = await getDocs(query(collection(db, 'shared_events'), limit(10)));
        const otherSaved = savedDocs.docs.filter((d) => d.id !== WORKSPACE_DOC_ID && d.id !== 'sso-andheri');
        if (otherSaved.length > 0) emptied.push('the basic starting event');
      }
    } catch (err) {
      if (!isPermissionDeniedError(err)) throw err;
    }
    if (emptied.length > 0) {
      throw new Error(
        `NOTHING WAS SAVED. The app is showing an empty copy (${emptied.join(', ')}) but your saved copy has your guests and settings. To protect it, the saved copy was NOT overwritten. Press "Bring back saved copy" next to this button.`,
      );
    }
  }
  if (!ensuredProfileUids.has(user.uid)) {
    await syncOrganiserProfile(user);
    ensuredProfileUids.add(user.uid);
  }

  for (const entry of entries) {
    const ev = entry.event;
    const slug = sanitizeDocId(String(ev.slug ?? '')).slice(0, 80);
    const name = String(ev.name ?? '').trim().slice(0, 200);
    if (!slug || !name || slug === WORKSPACE_DOC_ID) continue;

    const guests = Array.isArray(entry.guests) ? entry.guests.map(buildCompactGuest) : [];
    const chunks: Array<Array<Record<string, unknown>>> = [];
    for (let i = 0; i < guests.length && chunks.length < MAX_CHUNKS; i += CHUNK_SIZE) {
      chunks.push(guests.slice(i, i + CHUNK_SIZE));
    }
    const chunkCount = chunks.length;
    const compactPayload = buildCompactEventPayload(ev, {
      deletedGuests: entry.deletedGuests,
      rejectedImports: entry.rejectedImports,
      messageLogs: entry.messageLogs,
      sheetWriteQueue: entry.sheetWriteQueue,
    });
    const evHash = fastHash(JSON.stringify({ payload: compactPayload, chunkCount }));

    if (sharedBackupAvailable) {
      try {
        await writeEventToTarget(user, 'shared', slug, name, compactPayload, chunks, evHash);
        continue;
      } catch (err) {
        if (isPermissionDeniedError(err)) {
          sharedBackupAvailable = false;
        } else {
          throw err;
        }
      }
    }

    await writeEventToTarget(user, 'personal', slug, name, compactPayload, chunks, evHash);
  }

  const workspacePayload = buildWorkspaceMetadataPayload(data);
  const wsHash = fastHash(JSON.stringify(workspacePayload));
  if (sharedBackupAvailable) {
    try {
      await writeEventToTarget(
        user,
        'shared',
        WORKSPACE_DOC_ID,
        'Workspace Metadata',
        workspacePayload,
        [],
        wsHash,
      );
      await reportCloudSyncAck(true);
      return;
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        sharedBackupAvailable = false;
      } else {
        await reportCloudSyncAck(false, err instanceof Error ? err.message : String(err));
        throw err;
      }
    }
  }

  try {
    await writeEventToTarget(
      user,
      'personal',
      WORKSPACE_DOC_ID,
      'Workspace Metadata',
      workspacePayload,
      [],
      wsHash,
    );
    await reportCloudSyncAck(true);
  } catch (err) {
    await reportCloudSyncAck(false, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * Incrementally backs up all events, guest chunks, message logs, webhook events, activity logs,
 * allowlist, and sheet queue entries from the server to Firestore free tier.
 */
export async function backupSnapshotToFirestore(user: User): Promise<void> {
  if (!user.uid || !user.emailVerified) return;
  if (activeBackupPromise) {
    backupQueued = true;
    return activeBackupPromise;
  }

  activeBackupPromise = (async () => {
    try {
      do {
        backupQueued = false;
        await runBackupPass(user);
      } while (backupQueued);
    } finally {
      activeBackupPromise = null;
    }
  })();

  return activeBackupPromise;
}

/**
 * Deletes an event backup document and all of its chunk subcollection documents from Firestore
 * (both shared and legacy per-user paths) so a deleted event is never resurrected on reload.
 */
export async function deleteEventBackupFromFirestore(user: User, rawSlug: string): Promise<void> {
  if (!user.uid || !user.emailVerified || !rawSlug.trim()) return;
  const slug = sanitizeDocId(rawSlug).slice(0, 80);
  if (slug === WORKSPACE_DOC_ID) return;

  if (activeBackupPromise) {
    backupQueued = false;
    await activeBackupPromise.catch(() => {});
  }

  for (const prefix of ['shared', 'personal']) {
    lastEventPayloadHash.delete(`${prefix}:${slug}`);
    lastChunkCountBySlug.delete(`${prefix}:${slug}`);
    for (const key of Array.from(lastChunkHash.keys())) {
      if (key.startsWith(`${prefix}:${slug}:`)) {
        lastChunkHash.delete(key);
      }
    }
  }

  if (sharedBackupAvailable) {
    const sharedChunksPath = `shared_events/${slug}/chunks`;
    try {
      while (true) {
        const cq = query(collection(db, 'shared_events', slug, 'chunks'), limit(100));
        const snap = await getDocs(cq);
        if (snap.empty) break;
        for (const chunkDoc of snap.docs) {
          await deleteDoc(doc(db, 'shared_events', slug, 'chunks', chunkDoc.id));
        }
        if (snap.docs.length < 100) break;
      }
      await deleteDoc(doc(db, 'shared_events', slug));
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        sharedBackupAvailable = false;
      } else {
        handleFirestoreError(err, OperationType.DELETE, sharedChunksPath);
      }
    }
  }

  const legacyChunksPath = `users/${user.uid}/events/${slug}/chunks`;
  try {
    while (true) {
      const cq = query(
        collection(db, 'users', user.uid, 'events', slug, 'chunks'),
        where('ownerId', '==', user.uid),
        limit(100),
      );
      const snap = await getDocs(cq);
      if (snap.empty) break;
      for (const chunkDoc of snap.docs) {
        await deleteDoc(doc(db, 'users', user.uid, 'events', slug, 'chunks', chunkDoc.id));
      }
      if (snap.docs.length < 100) break;
    }
    await deleteDoc(doc(db, 'users', user.uid, 'events', slug));
  } catch (err) {
    if (!isPermissionDeniedError(err)) {
      handleFirestoreError(err, OperationType.DELETE, legacyChunksPath);
    }
  }
}

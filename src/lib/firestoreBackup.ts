import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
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

interface SnapshotEventEntry {
  event: Record<string, unknown>;
  guests: Array<Record<string, unknown>>;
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
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'event';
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

function buildCompactEventPayload(ev: Record<string, unknown>): Record<string, unknown> {
  // Exclude volatile/binary fields; keep all structural config, templates & layout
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
    sheetTab: ev.sheetTab ?? 'qr_invite',
    sheetAutoSync: ev.sheetAutoSync ?? false,
    appsScriptUrl: ev.appsScriptUrl ?? '',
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
    reminderStatus: g.reminderStatus ?? 'not_sent',
    reminderAt: g.reminderAt ?? null,
    reminderCount: Number(g.reminderCount ?? 0),
    reminder1At: g.reminder1At ?? null,
    reminder2At: g.reminder2At ?? null,
    reminder3At: g.reminder3At ?? null,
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

/**
 * Restores events and guests from Firestore if the server SQLite database started empty or with a pristine seed.
 * Reads from the shared `/shared_events` workspace collection first so every verified organiser sees the same
 * live dashboard, falling back to legacy per-user backups if `/shared_events` is empty or unavailable.
 */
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
    const sharedQ = query(collection(db, 'shared_events'), limit(50));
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
        limit(50),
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
    slug: string;
    name: string;
    payload: Record<string, unknown>;
    guests: Array<Record<string, unknown>>;
  }> = [];

  for (const evDoc of eventDocs.docs) {
    const data = evDoc.data() as {
      slug?: string;
      name?: string;
      payload?: Record<string, unknown>;
      chunkCount?: number;
    };
    if (!data?.slug || !data?.name || !data?.payload) continue;

    const chunkCount = Math.max(0, Math.min(MAX_CHUNKS, Number(data.chunkCount ?? 0)));
    const chunksPath = useSharedCollection
      ? `shared_events/${evDoc.id}/chunks`
      : `users/${user.uid}/events/${evDoc.id}/chunks`;
    const allGuests: Array<Record<string, unknown>> = [];

    if (chunkCount > 0) {
      try {
        const cq = useSharedCollection
          ? query(collection(db, 'shared_events', evDoc.id, 'chunks'), limit(MAX_CHUNKS))
          : query(
              collection(db, 'users', user.uid, 'events', evDoc.id, 'chunks'),
              where('ownerId', '==', user.uid),
              limit(MAX_CHUNKS),
            );
        const chunkSnap = await getDocs(cq);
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

    const compactPayload = buildCompactEventPayload(data.payload);
    const prefix = useSharedCollection ? 'shared' : 'personal';
    lastEventPayloadHash.set(`${prefix}:${evDoc.id}`, fastHash(JSON.stringify({ payload: compactPayload, chunkCount })));
    lastChunkCountBySlug.set(`${prefix}:${evDoc.id}`, chunkCount);

    payloadEvents.push({
      slug: data.slug,
      name: data.name,
      payload: compactPayload,
      guests: allGuests,
    });
  }

  if (payloadEvents.length === 0) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  const res = await apiFetch('/api/organiser/restore-backup', {
    method: 'POST',
    body: JSON.stringify({
      events: payloadEvents,
      replacePristineDefault: Boolean(options.replacePristineDefault),
    }),
  });
  if (!res.ok) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }
  const result = (await res.json()) as { restoredEvents?: number; restoredGuests?: number };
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

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunkGuests = chunks[idx];
    const key = `${target}:${slug}:${idx}`;
    const chHash = fastHash(JSON.stringify(chunkGuests));
    if (lastChunkHash.get(key) === chHash) continue;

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
  }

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

async function runBackupPass(user: User): Promise<void> {
  const res = await apiFetch('/api/organiser/backup-snapshot');
  if (!res.ok) return;
  const data = (await res.json()) as { events?: SnapshotEventEntry[] };
  const entries = Array.isArray(data.events) ? data.events : [];
  if (entries.length === 0) return;

  if (!ensuredProfileUids.has(user.uid)) {
    await syncOrganiserProfile(user);
    ensuredProfileUids.add(user.uid);
  }

  for (const entry of entries) {
    const ev = entry.event;
    const slug = sanitizeDocId(String(ev.slug ?? '')).slice(0, 80);
    const name = String(ev.name ?? '').trim().slice(0, 200);
    if (!slug || !name) continue;

    const guests = Array.isArray(entry.guests) ? entry.guests.map(buildCompactGuest) : [];
    const chunks: Array<Array<Record<string, unknown>>> = [];
    for (let i = 0; i < guests.length && chunks.length < MAX_CHUNKS; i += CHUNK_SIZE) {
      chunks.push(guests.slice(i, i + CHUNK_SIZE));
    }
    const chunkCount = chunks.length;
    const compactPayload = buildCompactEventPayload(ev);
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
}

/**
 * Incrementally backs up all events and chunked guest lists from the server to Firestore free tier.
 * Queues one follow-up pass if mutations happen while an upload is in flight so rapid edits are never dropped.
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

  // Delete from shared workspace collection when permitted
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

  // Clean up per-user path as well so old personal backups never resurrect the deleted event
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

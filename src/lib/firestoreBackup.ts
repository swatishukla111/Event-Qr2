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
  // Exclude volatile/binary fields; keep all structural config & layout
  const clean = sanitizePlainValue({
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
    templatePass: ev.templatePass ?? '',
    templatePassBodyVars: ev.templatePassBodyVars ?? 'guest_name',
    templateReminder: ev.templateReminder ?? '',
    templateReminderBodyVars: ev.templateReminderBodyVars ?? 'guest_name',
    templateLanguage: ev.templateLanguage ?? 'en',
    dailyCap: ev.dailyCap ?? null,
    sendRateMs: ev.sendRateMs ?? 1000,
    qrOnYes: ev.qrOnYes ?? true,
    practiceMode: ev.practiceMode ?? false,
    yesPhrases: ev.yesPhrases ?? [],
    noPhrases: ev.noPhrases ?? [],
    sheetId: ev.sheetId ?? '',
    sheetTab: ev.sheetTab ?? '',
    sheetAutoSync: ev.sheetAutoSync ?? false,
    createdAt: ev.createdAt ?? '',
    updatedAt: ev.updatedAt ?? '',
  }) as Record<string, unknown>;
  return clean;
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
    checkedInAt: g.checkedInAt ?? null,
    checkedInBy: g.checkedInBy ?? '',
    remarks: g.remarks ?? '',
    lastError: g.lastError ?? '',
    lastResult: g.lastResult ?? '',
    createdAt: g.createdAt ?? '',
    updatedAt: g.updatedAt ?? '',
  }) as Record<string, unknown>;
}

/**
 * Restores events and guests from Firestore if the server SQLite database started empty.
 */
export async function restoreFromFirestoreIfServerEmpty(
  user: User,
): Promise<{ restoredEvents: number; restoredGuests: number }> {
  if (!user.uid || !user.emailVerified) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  const eventsPath = `users/${user.uid}/events`;
  let eventDocs;
  try {
    const q = query(collection(db, 'users', user.uid, 'events'), where('ownerId', '==', user.uid), limit(50));
    eventDocs = await getDocs(q);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, eventsPath);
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
    const chunksPath = `users/${user.uid}/events/${evDoc.id}/chunks`;
    const allGuests: Array<Record<string, unknown>> = [];

    if (chunkCount > 0) {
      try {
        const cq = query(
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
            lastChunkHash.set(`${evDoc.id}:${idx}`, fastHash(JSON.stringify(compactList)));
            allGuests.push(...compactList);
          }
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, chunksPath);
      }
    }

    const compactPayload = buildCompactEventPayload(data.payload);
    lastEventPayloadHash.set(evDoc.id, fastHash(JSON.stringify({ payload: compactPayload, chunkCount })));
    lastChunkCountBySlug.set(evDoc.id, chunkCount);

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
    body: JSON.stringify({ events: payloadEvents }),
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

const ensuredProfileUids = new Set<string>();
let backupInFlight = false;

/**
 * Incrementally backs up all events and chunked guest lists from the server to Firestore free tier.
 * Skips unchanged event and chunk documents so repeated calls consume zero extra write quota.
 */
export async function backupSnapshotToFirestore(user: User): Promise<void> {
  if (!user.uid || !user.emailVerified || backupInFlight) return;
  backupInFlight = true;

  try {
    const res = await apiFetch('/api/organiser/backup-snapshot');
    if (!res.ok) return;
    const data = (await res.json()) as { events?: SnapshotEventEntry[] };
    const entries = Array.isArray(data.events) ? data.events : [];
    if (entries.length === 0) return;

    // Parent /users/{uid} document MUST exist before creating /users/{uid}/events/{eventId}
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
      const eventPath = `users/${user.uid}/events/${slug}`;

      if (lastEventPayloadHash.get(slug) !== evHash) {
        try {
          await setDoc(doc(db, 'users', user.uid, 'events', slug), {
            ownerId: user.uid,
            slug,
            name,
            payload: compactPayload,
            chunkCount,
            updatedAt: serverTimestamp(),
          });
          lastEventPayloadHash.set(slug, evHash);
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, eventPath);
        }
      }

      for (let idx = 0; idx < chunks.length; idx++) {
        const chunkGuests = chunks[idx];
        const key = `${slug}:${idx}`;
        const chHash = fastHash(JSON.stringify(chunkGuests));
        if (lastChunkHash.get(key) === chHash) continue;

        const chunkPath = `users/${user.uid}/events/${slug}/chunks/${idx}`;
        try {
          await setDoc(doc(db, 'users', user.uid, 'events', slug, 'chunks', String(idx)), {
            ownerId: user.uid,
            chunkIndex: idx,
            guests: chunkGuests,
            updatedAt: serverTimestamp(),
          });
          lastChunkHash.set(key, chHash);
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, chunkPath);
        }
      }

      const prevChunkCount = lastChunkCountBySlug.get(slug) ?? 0;
      if (prevChunkCount > chunkCount) {
        for (let staleIdx = chunkCount; staleIdx < prevChunkCount; staleIdx++) {
          const stalePath = `users/${user.uid}/events/${slug}/chunks/${staleIdx}`;
          try {
            await deleteDoc(doc(db, 'users', user.uid, 'events', slug, 'chunks', String(staleIdx)));
            lastChunkHash.delete(`${slug}:${staleIdx}`);
          } catch (err) {
            handleFirestoreError(err, OperationType.DELETE, stalePath);
          }
        }
      }
      lastChunkCountBySlug.set(slug, chunkCount);
    }
  } finally {
    backupInFlight = false;
  }
}

/**
 * Deletes an event backup document and all of its chunk subcollection documents from Firestore
 * so a deleted event is never resurrected on reload.
 */
export async function deleteEventBackupFromFirestore(user: User, rawSlug: string): Promise<void> {
  if (!user.uid || !user.emailVerified || !rawSlug.trim()) return;
  const slug = sanitizeDocId(rawSlug).slice(0, 80);

  // Wait briefly if a background snapshot write is currently finishing to prevent race re-creation
  const deadline = Date.now() + 3000;
  while (backupInFlight && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  lastEventPayloadHash.delete(slug);
  lastChunkCountBySlug.delete(slug);
  for (const key of Array.from(lastChunkHash.keys())) {
    if (key.startsWith(`${slug}:`)) {
      lastChunkHash.delete(key);
    }
  }

  const chunksPath = `users/${user.uid}/events/${slug}/chunks`;
  while (true) {
    let snap;
    try {
      const cq = query(
        collection(db, 'users', user.uid, 'events', slug, 'chunks'),
        where('ownerId', '==', user.uid),
        limit(100),
      );
      snap = await getDocs(cq);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, chunksPath);
    }
    if (!snap || snap.empty) break;

    for (const chunkDoc of snap.docs) {
      const chunkDocPath = `${chunksPath}/${chunkDoc.id}`;
      try {
        await deleteDoc(doc(db, 'users', user.uid, 'events', slug, 'chunks', chunkDoc.id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, chunkDocPath);
      }
    }
    if (snap.docs.length < 100) break;
  }

  const eventPath = `users/${user.uid}/events/${slug}`;
  try {
    await deleteDoc(doc(db, 'users', user.uid, 'events', slug));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, eventPath);
  }
}

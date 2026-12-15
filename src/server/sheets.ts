import type Database from 'better-sqlite3';
import {
  generateUniquePassIdForEvent,
  isGuestDeletedTombstone,
  logActivity,
  notifyCloudDirty,
  type EventRow,
  type GuestRow,
} from './db.ts';
import { cleanGuestName, cleanPhoneNumber } from './domain.ts';
import { formatIst, nowUtcIso, parseIstTimestampToUtcIso } from './time.ts';

export const QR_INVITE_TAB = 'qr_invite';

export const SHEET_COLUMNS = [
  'Name',
  'Phone Number',
  'Invite status (RSVP)',
  'QR sent',
  'Pass ID',
  'Checked in',
  'Check-in time',
  'Checked in by',
  'Reminder Sent',
  'Remarks',
  'Check-in Welcome',
  'Thank-you Sent',
  'Invite Sent',
] as const;

const MIRROR_HEADERS = [
  'Invite status (RSVP)',
  'QR sent',
  'Pass ID',
  'Checked in',
  'Check-in time',
  'Checked in by',
  'Reminder Sent',
  'Check-in Welcome',
  'Thank-you Sent',
  'Invite Sent',
];

export function extractSpreadsheetId(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : trimmed;
}

function colIndexToA1(idx: number): string {
  let n = idx;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode((n % 26) + 65) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

export function formatReminderCell(guest: GuestRow): string {
  const times: string[] = [];
  if (guest.reminder_1_at) times.push(`#1 ${formatIst(guest.reminder_1_at)}`);
  if (guest.reminder_2_at) times.push(`#2 ${formatIst(guest.reminder_2_at)}`);
  if (guest.reminder_3_at) times.push(`#3 ${formatIst(guest.reminder_3_at)}`);
  if (guest.reminder_4_at) times.push(`#4 ${formatIst(guest.reminder_4_at)}`);
  if (times.length > 0) return times.join(' | ');
  if (
    guest.reminder_status === 'sent' ||
    guest.reminder_status === 'delivered' ||
    guest.reminder_status === 'read'
  ) {
    return `Yes (${formatIst(guest.reminder_at)})`;
  }
  if (guest.reminder_status === 'practice') return 'Practice';
  return '';
}

export function formatQrSentCell(guest: GuestRow): string {
  if (guest.pass_status === 'sent' || guest.pass_status === 'delivered' || guest.pass_status === 'read') {
    return formatIst(guest.pass_at) || 'Yes';
  }
  if (guest.pass_status === 'practice') return `Practice (${formatIst(guest.pass_at)})`;
  if (guest.pass_status === 'failed') return 'Failed';
  return '';
}

export function formatInviteRsvpCell(guest: GuestRow): string {
  if (guest.rsvp === 'yes') return 'Yes';
  if (guest.rsvp === 'no') return 'No';
  if (guest.invite_status === 'not_invited') return '';
  return guest.invite_status;
}

export function formatInviteSentCell(guest: GuestRow): string {
  if (guest.invite_status === 'sent' || guest.invite_status === 'delivered' || guest.invite_status === 'read') {
    return guest.invite_at ? `Yes (${formatIst(guest.invite_at)})` : 'Yes';
  }
  if (guest.invite_status === 'practice') {
    return guest.invite_at ? `Practice (${formatIst(guest.invite_at)})` : 'Practice';
  }
  if (guest.invite_status === 'failed') return 'Failed';
  return 'No';
}

export function formatCheckinWelcomeCell(guest: GuestRow): string {
  if (
    guest.checkin_msg_status === 'sent' ||
    guest.checkin_msg_status === 'delivered' ||
    guest.checkin_msg_status === 'read'
  ) {
    return formatIst(guest.checkin_msg_at) || 'Yes';
  }
  if (guest.checkin_msg_status === 'practice') return `Practice (${formatIst(guest.checkin_msg_at)})`;
  if (guest.checkin_msg_status === 'failed') return 'Failed';
  return '';
}

export function formatThankyouCell(guest: GuestRow): string {
  if (
    guest.thankyou_status === 'sent' ||
    guest.thankyou_status === 'delivered' ||
    guest.thankyou_status === 'read'
  ) {
    return formatIst(guest.thankyou_at) || 'Yes';
  }
  if (guest.thankyou_status === 'practice') return `Practice (${formatIst(guest.thankyou_at)})`;
  if (guest.thankyou_status === 'failed') return 'Failed';
  return '';
}

export function isGuestCompletelyUntouched(g: GuestRow): boolean {
  return (
    g.invite_status === 'not_invited' &&
    g.pass_status === 'not_sent' &&
    g.reminder_status === 'not_sent' &&
    g.reminder_count === 0 &&
    (g.checkin_msg_status === 'not_sent' || !g.checkin_msg_status) &&
    (g.thankyou_status === 'not_sent' || !g.thankyou_status) &&
    !g.checked_in_at &&
    !g.rsvp
  );
}

// In-memory cache of the active Google Sheets OAuth access token (never written to disk/DB).
const activeSheetsTokens = new Map<number, { token: string; expiresAt: number }>();

export function setInMemorySheetsToken(eventId: number, accessToken: string): void {
  if (!accessToken.trim()) return;
  activeSheetsTokens.set(eventId, {
    token: accessToken.trim(),
    expiresAt: Date.now() + 50 * 60 * 1000,
  });
}

export function getInMemorySheetsToken(eventId: number): string | null {
  const item = activeSheetsTokens.get(eventId);
  if (item && Date.now() <= item.expiresAt) return item.token;
  // Permanent access: the tool's own Google account, once the sheet has been shared with it
  if (serverSheetsToken && Date.now() < serverSheetsToken.expiresAt && serverAccessEventIds.has(eventId)) {
    return serverSheetsToken.token;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Permanent Google Sheet access through the tool's own Google account.
// When the tool runs on Google Cloud Run it has its own Google account (an email address).
// Once a sheet is shared with that address as Editor, the tool can write to the sheet at any
// time: nobody has to stay signed in, and nothing has to be reconnected after a restart.
// ---------------------------------------------------------------------------
const GOOGLE_METADATA_BASE = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

let serverSheetsToken: { token: string; expiresAt: number } | null = null;
let serverSheetsAccountEmail = '';
let serverSheetsLastError = '';
const serverAccessEventIds = new Set<number>();

function serverSheetsAccountAvailable(): boolean {
  return Boolean(process.env['K_SERVICE']);
}

async function fetchGoogleMetadata(pathAndQuery: string): Promise<Response> {
  return fetch(`${GOOGLE_METADATA_BASE}${pathAndQuery}`, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(5000),
  });
}

export function getServerSheetsAccess(eventId: number): { accountEmail: string; active: boolean; lastError: string } {
  return {
    accountEmail: serverSheetsAccountEmail,
    active: Boolean(
      serverSheetsToken && Date.now() < serverSheetsToken.expiresAt && serverAccessEventIds.has(eventId),
    ),
    lastError: serverSheetsLastError,
  };
}

/** Looks up the tool's own Google account and checks which connected sheets have been shared with it. */
export async function refreshServerSheetsAccess(db: Database.Database): Promise<void> {
  if (!serverSheetsAccountAvailable()) return;
  try {
    if (!serverSheetsAccountEmail) {
      const emailRes = await fetchGoogleMetadata('/email');
      if (emailRes.ok) serverSheetsAccountEmail = (await emailRes.text()).trim();
    }

    if (!serverSheetsToken || Date.now() > serverSheetsToken.expiresAt - 10 * 60 * 1000) {
      const tokenRes = await fetchGoogleMetadata(`/token?scopes=${encodeURIComponent(SHEETS_SCOPE)}`);
      if (!tokenRes.ok) {
        serverSheetsLastError = `Could not get the tool's Google access (${tokenRes.status}).`;
        return;
      }
      const data = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        serverSheetsLastError = "Could not get the tool's Google access.";
        return;
      }
      const lifetimeMs = Math.max(60, Number(data.expires_in) || 3000) * 1000;
      serverSheetsToken = { token: data.access_token, expiresAt: Date.now() + lifetimeMs - 60_000 };
    }

    const events = db
      .prepare("SELECT id, sheet_id, sheet_permission_lost FROM events WHERE TRIM(sheet_id) != ''")
      .all() as Array<{ id: number; sheet_id: string; sheet_permission_lost: number }>;
    const stillConnected = new Set(events.map((e) => e.id));
    for (const id of [...serverAccessEventIds]) {
      if (!stillConnected.has(id)) serverAccessEventIds.delete(id);
    }

    for (const ev of events) {
      try {
        const res = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(ev.sheet_id.trim())}?fields=properties.title`,
          { headers: { Authorization: `Bearer ${serverSheetsToken.token}` }, signal: AbortSignal.timeout(10_000) },
        );
        if (res.ok) {
          const hadAccess = serverAccessEventIds.has(ev.id);
          serverAccessEventIds.add(ev.id);
          serverSheetsLastError = '';
          if (!hadAccess && ev.sheet_permission_lost === 1) {
            db.prepare("UPDATE events SET sheet_permission_lost = 0, sheet_last_error = '' WHERE id = ?").run(ev.id);
          }
        } else {
          serverAccessEventIds.delete(ev.id);
          if (res.status !== 403 && res.status !== 404) {
            serverSheetsLastError = `Google Sheets answered ${res.status} to the tool's own account.`;
          } else {
            const body = await res.text().catch(() => '');
            // 403 because the Sheets service is switched off for the project (not because the sheet is unshared)
            serverSheetsLastError = /has not been used|is disabled|SERVICE_DISABLED/i.test(body)
              ? 'Google Sheets is not switched on for this tool\'s Google project.'
              : '';
          }
        }
      } catch {
        // network hiccup: keep the previous answer and try again on the next round
      }
    }
  } catch (err) {
    serverSheetsLastError = err instanceof Error ? err.message.slice(0, 200) : 'Could not check permanent sheet access.';
  }
}

export function clearInMemorySheetsToken(eventId: number): void {
  activeSheetsTokens.delete(eventId);
  serverAccessEventIds.delete(eventId); // checked again on the next round
  const pendingTimer = immediateSyncTimers.get(eventId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    immediateSyncTimers.delete(eventId);
  }
}

function isGoogleAuthOrPermError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('(401)') ||
    lower.includes('(403)') ||
    lower.includes('unauthenticated') ||
    lower.includes('invalid authentication') ||
    lower.includes('insufficient permission') ||
    lower.includes('caller does not have permission')
  );
}

async function resolveSheetTabAndTitle(
  spreadsheetId: string,
  preferredTab: string,
  accessToken: string,
): Promise<{ tab: string; spreadsheetTitle: string }> {
  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties.title,properties.title`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!metaRes.ok) {
    const errText = await metaRes.text();
    throw new Error(`Google Sheets metadata error (${metaRes.status}): ${errText.slice(0, 180)}`);
  }
  const meta = (await metaRes.json()) as {
    properties?: { title?: string };
    sheets?: Array<{ properties?: { title?: string } }>;
  };
  const spreadsheetTitle = String(meta.properties?.title ?? '').trim();
  const titles = (meta.sheets ?? [])
    .map((s) => s.properties?.title)
    .filter((t): t is string => Boolean(t));
  if (titles.length === 0) throw new Error('Could not find any worksheet tab in that Google Sheet.');

  const preferred = preferredTab.trim();
  if (preferred) {
    const exactMatch = titles.find((t) => t.trim().toLowerCase() === preferred.toLowerCase());
    if (exactMatch) return { tab: exactMatch, spreadsheetTitle };

    if (preferred.toLowerCase() === QR_INVITE_TAB) {
      const legacy = titles.find((t) => t.trim().toLowerCase() === 'qr+invite');
      if (legacy) return { tab: legacy, spreadsheetTitle };
    }

    // Auto-create the requested tab if it does not exist yet
    const createRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title: preferred } } }],
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (createRes.ok) {
      return { tab: preferred, spreadsheetTitle };
    }
    return { tab: titles[0], spreadsheetTitle };
  }

  const exactTab = titles.find((t) => t.trim().toLowerCase() === 'qr_invite');
  const legacyTab = titles.find((t) => t.trim().toLowerCase() === 'qr+invite');
  return { tab: exactTab ?? legacyTab ?? titles[0], spreadsheetTitle };
}

function normalizeSheetBool(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1' || s === 'checked in';
}

function isSheetTruthyHistoryCell(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (s.startsWith('no ') || s.startsWith('no(') || s.startsWith('failed')) return false;
  return !new Set([
    '-',
    'null',
    'na',
    'n/a',
    'no',
    'false',
    '0',
    'not sent',
    'not_sent',
    'not invited',
    'not_invited',
    'none',
    'waiting',
    'pending',
    'failed',
  ]).has(s);
}

function extractHistoryTimestampIso(raw: string): string | null {
  const direct = parseIstTimestampToUtcIso(raw);
  if (direct) return direct;
  const wrapped = raw.match(/\(([^)]+)\)/);
  if (wrapped) return parseIstTimestampToUtcIso(wrapped[1]);
  return null;
}

function rsvpCellRank(raw: string): number {
  const s = raw.trim().toLowerCase();
  if (!s || s === 'not_invited' || s === 'not invited') return 0;
  if (s === 'failed') return 1;
  if (s === 'practice') return 2;
  if (s === 'sent') return 3;
  if (s === 'delivered') return 4;
  if (s === 'read') return 5;
  if (s === 'yes' || s === 'no' || s === 'y' || s === 'n' || s === 'attending' || s === 'confirmed') return 6;
  return 2;
}

function statusTimestampRank(raw: string): number {
  const s = raw.trim().toLowerCase();
  if (!s || s === 'no' || s === 'not sent' || s === 'not_sent' || s === 'false' || s === '-') return 0;
  if (s === 'failed') return 1;
  if (s.startsWith('practice')) return 2;
  return 3;
}

function pickMonotonicStatusCell(existingCell: string, expectedCell: string): string | null {
  const cur = existingCell.trim();
  const next = expectedCell.trim();
  if (cur === next) return null;
  const curRank = statusTimestampRank(cur);
  const nextRank = statusTimestampRank(next);
  if (nextRank < curRank) return null;
  if (nextRank === curRank && curRank >= 2) {
    const curIso = extractHistoryTimestampIso(cur);
    const nextIso = extractHistoryTimestampIso(next);
    if (curIso && nextIso && Date.parse(curIso) > Date.parse(nextIso)) {
      return null;
    }
  }
  return expectedCell;
}

function pickMonotonicRsvpCell(existingCell: string, expectedCell: string): string | null {
  const cur = existingCell.trim();
  const next = expectedCell.trim();
  if (cur.toLowerCase() === next.toLowerCase() && cur === next) return null;
  const curRank = rsvpCellRank(cur);
  const nextRank = rsvpCellRank(next);
  if (nextRank < curRank) return null;
  return expectedCell;
}

function pickMonotonicReminderCell(existingCell: string, expectedCell: string): string | null {
  const cur = existingCell.trim();
  const next = expectedCell.trim();
  if (cur === next) return null;
  if (!next && cur) return null;
  const waveCount = (v: string) => (v.match(/#\d+/g) ?? []).length || (statusTimestampRank(v) >= 2 ? 1 : 0);
  if (waveCount(next) < waveCount(cur)) return null;
  return expectedCell;
}

type SheetSyncResult = Awaited<ReturnType<typeof runGoogleSheetSyncForEvent>>;

// One sheet sync at a time per event. Overlapping syncs (button press + background writer + a new reply)
// used to run side by side, each re-reading and re-writing the whole sheet, which made connecting and
// syncing very slow. Now a sync that arrives while one is running waits for it and shares one follow-up run.
const sheetSyncRunning = new Map<number, Promise<unknown>>();
const sheetSyncWaiting = new Map<number, Promise<SheetSyncResult>>();

export function syncGoogleSheetForEvent(
  db: Database.Database,
  event: EventRow,
  accessToken: string,
  passIdSecret: string,
  actor: string,
  options?: { assumeAllInvited?: boolean },
): Promise<SheetSyncResult> {
  const running = sheetSyncRunning.get(event.id);
  const start = (): Promise<SheetSyncResult> => {
    // Always work from the newest saved event details
    const fresh = (db.prepare('SELECT * FROM events WHERE id = ?').get(event.id) as EventRow | undefined) ?? event;
    const run = runGoogleSheetSyncForEvent(db, fresh, accessToken, passIdSecret, actor, options);
    const tracked = run.finally(() => {
      if (sheetSyncRunning.get(event.id) === tracked) sheetSyncRunning.delete(event.id);
    });
    sheetSyncRunning.set(event.id, tracked);
    tracked.catch(() => {});
    return run;
  };
  if (!running) return start();

  // A plain background sync can share the follow-up run that is already waiting
  const waiting = sheetSyncWaiting.get(event.id);
  if (waiting && !options?.assumeAllInvited) return waiting;
  const next = running
    .catch(() => {})
    .then(() => {
      if (sheetSyncWaiting.get(event.id) === next) sheetSyncWaiting.delete(event.id);
      return start();
    });
  if (!options?.assumeAllInvited) sheetSyncWaiting.set(event.id, next);
  next.catch(() => {});
  return next;
}

async function runGoogleSheetSyncForEvent(
  db: Database.Database,
  event: EventRow,
  accessToken: string,
  passIdSecret: string,
  actor: string,
  options?: { assumeAllInvited?: boolean },
): Promise<{
  imported: number;
  mirrored: number;
  appendedToSheet: number;
  removedUntouched: number;
  skippedDeleted: number;
  skippedDuplicates: number;
  rejected: number;
  markedInvited: number;
  tab: string;
  sheetName: string;
  /** How long this sync took and where the time went (shown to the organiser) */
  timing: { totalMs: number; readMs: number; writeMs: number; sheetRows: number; cellsWritten: number };
}> {
  const timingStart = Date.now();
  const sheetId = extractSpreadsheetId(event.sheet_id);
  if (!sheetId) {
    throw new Error('No Google Sheet ID is configured for this event.');
  }

  const { tab, spreadsheetTitle } = await resolveSheetTabAndTitle(
    sheetId,
    event.sheet_tab || QR_INVITE_TAB,
    accessToken,
  );
  const resolvedSheetName = spreadsheetTitle || event.sheet_name || '';
  const encodedTab = encodeURIComponent(`'${tab}'`);

  const valuesRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodedTab}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!valuesRes.ok) {
    const errText = await valuesRes.text();
    throw new Error(`Could not read sheet "${tab}" (${valuesRes.status}): ${errText.slice(0, 180)}`);
  }

  const valuesJson = (await valuesRes.json()) as { values?: string[][] };
  let rows = valuesJson.values ?? [];
  const timingReadMs = Date.now() - timingStart;

  // Initialize blank tab automatically with the standard 13 headers so guests mirror immediately
  if (rows.length === 0 || (rows.length === 1 && rows[0].every((c) => !String(c ?? '').trim()))) {
    const initEndA1 = colIndexToA1(SHEET_COLUMNS.length - 1);
    const initRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'!A1:${initEndA1}1`)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [[...SHEET_COLUMNS]] }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!initRes.ok) {
      const errText = await initRes.text();
      throw new Error(`Could not initialize headers in "${tab}" (${initRes.status}): ${errText.slice(0, 180)}`);
    }
    rows = [[...SHEET_COLUMNS]];
  }

  const headers = rows[0].map((h) => String(h ?? '').trim());
  const nameColIdx = headers.findIndex((h) =>
    ['name', 'guest name', 'doctor name', 'full name'].includes(h.toLowerCase()),
  );
  const phoneColIdx = headers.findIndex((h) =>
    ['phone number', 'phone', 'mobile', 'mobile number', 'whatsapp', 'whatsapp number'].includes(h.toLowerCase()),
  );
  const remarksColIdx = headers.findIndex((h) => ['remarks', 'remark', 'notes', 'note'].includes(h.toLowerCase()));

  if (nameColIdx === -1 || phoneColIdx === -1) {
    throw new Error('Sheet row 1 must contain "Name" and "Phone Number" columns.');
  }

  const now = nowUtcIso();
  const assumeAllInvited = Boolean(options?.assumeAllInvited);
  let imported = 0;
  let skippedDuplicates = 0;
  let skippedDeleted = 0;
  let removedUntouched = 0;
  let rejected = 0;
  let markedInvited = 0;

  // Ensure mirror columns exist in header row (leaving Remarks and any custom columns intact)
  const mirrorColMap = new Map<string, number>();
  let nextCol = headers.length;
  let headerNeedsUpdate = false;
  const updatedHeaders = [...headers];

  for (const colName of MIRROR_HEADERS) {
    const existingIdx = updatedHeaders.findIndex((h) => {
      const lower = h.toLowerCase();
      if (lower === colName.toLowerCase()) return true;
      if (colName === 'Invite Sent' && ['invite send or not', 'invite sent or not'].includes(lower)) return true;
      return false;
    });
    if (existingIdx !== -1) {
      mirrorColMap.set(colName, existingIdx);
    } else {
      mirrorColMap.set(colName, nextCol);
      updatedHeaders.push(colName);
      nextCol++;
      headerNeedsUpdate = true;
    }
  }

  if (headerNeedsUpdate) {
    const endColA1 = colIndexToA1(updatedHeaders.length - 1);
    const hdrRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'!A1:${endColA1}1`)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [updatedHeaders] }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!hdrRes.ok) {
      const errText = await hdrRes.text();
      throw new Error(`Could not update header columns in "${tab}" (${hdrRes.status}): ${errText.slice(0, 180)}`);
    }
  }

  const existingGuests = db.prepare('SELECT * FROM guests WHERE event_id = ?').all(event.id) as GuestRow[];
  const existingKeyMap = new Map<string, GuestRow>();
  const existingPassMap = new Map<string, GuestRow>();
  const existingPassLowerMap = new Map<string, GuestRow>();
  const existingPhone10Map = new Map<string, GuestRow[]>();
  for (const g of existingGuests) {
    existingKeyMap.set(`${g.name.trim().toLowerCase()}|${g.phone_last10}`, g);
    existingPassMap.set(g.pass_id, g);
    existingPassLowerMap.set(g.pass_id.toLowerCase(), g);
    const list = existingPhone10Map.get(g.phone_last10) ?? [];
    list.push(g);
    existingPhone10Map.set(g.phone_last10, list);
  }

  const passColIdx = mirrorColMap.get('Pass ID');
  const rsvpColIdx = mirrorColMap.get('Invite status (RSVP)');
  const inviteSentColIdx = mirrorColMap.get('Invite Sent');
  const qrSentColIdx = mirrorColMap.get('QR sent');
  const checkedInColIdx = mirrorColMap.get('Checked in');
  const checkInTimeColIdx = mirrorColMap.get('Check-in time');
  const checkedInByColIdx = mirrorColMap.get('Checked in by');
  const reminderColIdx = mirrorColMap.get('Reminder Sent');
  const seenKeysInSheet = new Set<string>();
  const matchedGuestIds = new Set<number>();
  const rowMapping = new Map<number, GuestRow>();

  // All guest-list changes of this pass are saved in one go (much faster than one save per row)
  const removedOrExcludedIds = new Set<number>();
  const ownsTransaction = !db.inTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
  for (let r = 1; r < rows.length; r++) {
    const rowArr = rows[r] ?? [];
    const rawName = cleanGuestName(rowArr[nameColIdx] ?? '');
    const rawPhone = String(rowArr[phoneColIdx] ?? '').trim();
    if (!rawName && !rawPhone) continue;

    const cleaned = cleanPhoneNumber(rawPhone);
    if (!rawName || !cleaned.ok) {
      rejected++;
      db.prepare(
        'INSERT INTO rejected_imports (event_id, raw_name, raw_phone, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        event.id,
        rawName || '(blank)',
        rawPhone || '(blank)',
        !rawName ? 'Missing guest name' : cleaned.reason || 'Invalid phone',
        now,
      );
      continue;
    }

    const dupKey = `${rawName.toLowerCase()}|${cleaned.last10}`;
    seenKeysInSheet.add(dupKey);

    const sheetPassId = passColIdx != null ? String(rowArr[passColIdx] ?? '').trim() : '';
    const phoneMatches = existingPhone10Map.get(cleaned.last10) ?? [];
    let existingGuest =
      existingKeyMap.get(dupKey) ||
      (sheetPassId ? existingPassMap.get(sheetPassId) : undefined) ||
      (phoneMatches.length === 1 && !matchedGuestIds.has(phoneMatches[0].id) ? phoneMatches[0] : undefined);

    if (existingGuest) {
      skippedDuplicates++;
      matchedGuestIds.add(existingGuest.id);
      seenKeysInSheet.add(`${existingGuest.name.trim().toLowerCase()}|${existingGuest.phone_last10}`);
      if (existingGuest.sheet_row_index !== r + 1 || existingGuest.sheet_excluded !== 0) {
        db.prepare('UPDATE guests SET sheet_row_index = ?, sheet_excluded = 0 WHERE id = ?').run(r + 1, existingGuest.id);
        existingGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(existingGuest.id) as GuestRow;
      }
      const rawInviteSentCell = inviteSentColIdx != null ? String(rowArr[inviteSentColIdx] ?? '').trim() : '';
      const sheetExplicitInviteSent = isSheetTruthyHistoryCell(rawInviteSentCell);
      if (
        (assumeAllInvited && (existingGuest.invite_status === 'not_invited' || existingGuest.invite_status === 'failed')) ||
        (sheetExplicitInviteSent && existingGuest.invite_status === 'not_invited')
      ) {
        const parsedInviteAt = extractHistoryTimestampIso(rawInviteSentCell) ?? now;
        db.prepare(
          `UPDATE guests
           SET invite_status = 'sent',
               invite_at = COALESCE(invite_at, ?),
               last_error = CASE WHEN invite_status = 'failed' THEN '' ELSE last_error END,
               last_result = 'Marked as already invited from previous sheet',
               needs_sheet_sync = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(parsedInviteAt, now, existingGuest.id);
        existingGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(existingGuest.id) as GuestRow;
        markedInvited++;
      }
      rowMapping.set(r + 1, existingGuest);
      continue;
    }

    // Safety rule: deleted in tool stays deleted (sheet row won't bring them back)
    if (isGuestDeletedTombstone(db, event.id, rawName, cleaned.last10)) {
      skippedDeleted++;
      continue;
    }

    // Safety rule: old Yes/No sitting in a new sheet row before any invite is ignored/wiped unless user explicitly imports a previous sheet.
    // Preserve valid existing Pass ID on the sheet row if not already assigned to another guest in this event.
    let passId = '';
    let attempt = 0;
    if (/^[A-Za-z0-9_-]{4,32}$/.test(sheetPassId) && !existingPassLowerMap.has(sheetPassId.toLowerCase())) {
      passId = sheetPassId;
    } else {
      const alloc = generateUniquePassIdForEvent(
        db,
        passIdSecret,
        event.id,
        event.pass_prefix,
        rawName,
        cleaned.phone,
      );
      passId = alloc.passId;
      attempt = alloc.attempt;
    }

    const rawRemarks = remarksColIdx !== -1 ? String(rowArr[remarksColIdx] ?? '').trim() : '';
    const rawInviteSentCell = inviteSentColIdx != null ? String(rowArr[inviteSentColIdx] ?? '').trim() : '';
    const sheetExplicitInviteSent = isSheetTruthyHistoryCell(rawInviteSentCell);

    let insertInfo;
    if (assumeAllInvited || sheetExplicitInviteSent) {
      const rawRsvpCell = rsvpColIdx != null ? String(rowArr[rsvpColIdx] ?? '').trim() : '';
      const rawRsvpLower = rawRsvpCell.toLowerCase();
      const rsvp: '' | 'yes' | 'no' =
        rawRsvpLower === 'yes' || rawRsvpLower === 'y' || rawRsvpLower === 'attending' || rawRsvpLower === 'confirmed'
          ? 'yes'
          : rawRsvpLower === 'no' || rawRsvpLower === 'n' || rawRsvpLower === 'not attending' || rawRsvpLower === 'declined'
            ? 'no'
            : '';
      const rsvpAt = rsvp ? now : null;
      const inviteStatus =
        rawRsvpLower === 'read' || rawRsvpLower === 'delivered' || rawRsvpLower === 'practice'
          ? rawRsvpLower
          : rawInviteSentCell.trim().toLowerCase().startsWith('practice')
            ? 'practice'
            : 'sent';
      const inviteAt = extractHistoryTimestampIso(rawInviteSentCell) ?? now;

      const rawQrCell = qrSentColIdx != null ? String(rowArr[qrSentColIdx] ?? '').trim() : '';
      const rawQrLower = rawQrCell.toLowerCase();
      const passSent = isSheetTruthyHistoryCell(rawQrCell);
      const passStatus = passSent
        ? rawQrLower === 'read' || rawQrLower === 'delivered' || rawQrLower === 'practice'
          ? rawQrLower
          : 'sent'
        : 'not_sent';
      const passAt = passSent ? (extractHistoryTimestampIso(rawQrCell) ?? now) : null;
      const passClaimedForRsvpAt = rsvp === 'yes' && passSent ? (rsvpAt ?? passAt ?? now) : null;

      const rawReminderCell = reminderColIdx != null ? String(rowArr[reminderColIdx] ?? '').trim() : '';
      const reminderSent = isSheetTruthyHistoryCell(rawReminderCell);
      const reminderStatus = reminderSent ? 'sent' : 'not_sent';
      const reminderAt = reminderSent ? (extractHistoryTimestampIso(rawReminderCell) ?? now) : null;

      const rawCheckedInCell = checkedInColIdx != null ? String(rowArr[checkedInColIdx] ?? '').trim() : '';
      const rawCheckInTimeCell = checkInTimeColIdx != null ? String(rowArr[checkInTimeColIdx] ?? '').trim() : '';
      const rawCheckedInByCell = checkedInByColIdx != null ? String(rowArr[checkedInByColIdx] ?? '').trim() : '';
      const parsedCheckInIso = parseIstTimestampToUtcIso(rawCheckInTimeCell);
      const checkedIn = Boolean(normalizeSheetBool(rawCheckedInCell) || parsedCheckInIso);
      const checkedInAt = checkedIn ? (parsedCheckInIso ?? now) : null;
      const checkedInBy = checkedIn ? (cleanGuestName(rawCheckedInByCell) || null) : null;

      insertInfo = db
        .prepare(
          `INSERT INTO guests
           (event_id, name, phone, phone_last10, pass_id, pass_attempt,
            rsvp, rsvp_at,
            invite_status, invite_at,
            pass_status, pass_at, pass_claimed_for_rsvp_at,
            reminder_status, reminder_at, reminder_count, reminder_1_at,
            checked_in_at, checked_in_by,
            remarks, sheet_row_index, needs_sheet_sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          event.id,
          rawName,
          cleaned.phone,
          cleaned.last10,
          passId,
          attempt,
          rsvp,
          rsvpAt,
          inviteStatus,
          inviteAt,
          passStatus,
          passAt,
          passClaimedForRsvpAt,
          reminderStatus,
          reminderAt,
          reminderSent ? 1 : 0,
          reminderAt,
          checkedInAt,
          checkedInBy,
          rawRemarks,
          r + 1,
          now,
          now,
        );
      markedInvited++;
    } else {
      insertInfo = db
        .prepare(
          `INSERT INTO guests
           (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, sheet_row_index, needs_sheet_sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(event.id, rawName, cleaned.phone, cleaned.last10, passId, attempt, rawRemarks, r + 1, now, now);
    }

    const inserted = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(insertInfo.lastInsertRowid)) as GuestRow;
    existingKeyMap.set(dupKey, inserted);
    existingPassMap.set(inserted.pass_id, inserted);
    existingPassLowerMap.set(inserted.pass_id.toLowerCase(), inserted);
    matchedGuestIds.add(inserted.id);
    rowMapping.set(r + 1, inserted);
    imported++;
  }

  // Safety rule: row removed from sheet removes guest from tool if untouched,
  // or excludes them from re-appearing in the sheet if invites/passes were already sent.
  const lastSyncIso = event.sheet_last_sync_at || '';
  const sheetHasExistingRows = matchedGuestIds.size > 0 || rows.length > 1;
  for (const g of existingGuests) {
    if (matchedGuestIds.has(g.id)) continue;
    if (g.sheet_excluded === 1) {
      removedOrExcludedIds.add(g.id);
      continue;
    }
    const wasInSheet =
      g.sheet_row_index != null ||
      (Boolean(lastSyncIso) && g.created_at <= lastSyncIso && sheetHasExistingRows);
    if (!wasInSheet) continue;

    removedOrExcludedIds.add(g.id);
    if (isGuestCompletelyUntouched(g)) {
      db.prepare('DELETE FROM guests WHERE id = ? AND event_id = ?').run(g.id, event.id);
      existingKeyMap.delete(`${g.name.trim().toLowerCase()}|${g.phone_last10}`);
      removedUntouched++;
    } else {
      db.prepare('UPDATE guests SET sheet_excluded = 1, sheet_row_index = NULL, needs_sheet_sync = 0 WHERE id = ?').run(
        g.id,
      );
    }
  }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (err) {
    if (ownsTransaction && db.inTransaction) db.exec('ROLLBACK');
    throw err;
  }

  // Flow 2: Update matching rows in sheet whenever ANY mirrored cell differs or needs_sheet_sync is set
  const batchData: Array<{ range: string; values: unknown[][] }> = [];
  let mirrored = 0;

  for (const [sheetRowNum, guest] of rowMapping.entries()) {
    const rowArr = rows[sheetRowNum - 1] ?? [];

    const expectedRsvp = formatInviteRsvpCell(guest);
    const expectedQrSent = formatQrSentCell(guest);
    const expectedPassId = guest.pass_id;
    const expectedCheckedIn = Boolean(guest.checked_in_at);
    const expectedCheckInTime = formatIst(guest.checked_in_at);
    const expectedCheckedInBy = guest.checked_in_by ?? '';
    const expectedReminder = formatReminderCell(guest);
    const expectedCheckinWelcome = formatCheckinWelcomeCell(guest);
    const expectedThankyou = formatThankyouCell(guest);
    const expectedInviteSent = formatInviteSentCell(guest);

    const getCellStr = (headerName: string) => {
      const idx = mirrorColMap.get(headerName);
      return idx != null ? String(rowArr[idx] ?? '').trim() : '';
    };

    // Monotonic non-downgrading cell updates (never touch Remarks or other custom columns)
    const updatesForRow: Array<[string, unknown]> = [];

    const nextRsvp = pickMonotonicRsvpCell(getCellStr('Invite status (RSVP)'), expectedRsvp);
    if (nextRsvp !== null) updatesForRow.push(['Invite status (RSVP)', nextRsvp]);

    const nextQr = pickMonotonicStatusCell(getCellStr('QR sent'), expectedQrSent);
    if (nextQr !== null) updatesForRow.push(['QR sent', nextQr]);

    const existingPassCell = getCellStr('Pass ID');
    if (expectedPassId.trim() && existingPassCell !== expectedPassId.trim()) {
      updatesForRow.push(['Pass ID', expectedPassId]);
    }

    const existingCheckedIn = normalizeSheetBool(getCellStr('Checked in'));
    if (expectedCheckedIn && !existingCheckedIn) {
      updatesForRow.push(['Checked in', true]);
    }
    if (expectedCheckedIn || !existingCheckedIn) {
      const curTime = getCellStr('Check-in time');
      if (expectedCheckInTime.trim() && curTime !== expectedCheckInTime.trim()) {
        updatesForRow.push(['Check-in time', expectedCheckInTime]);
      }
      const curBy = getCellStr('Checked in by');
      if (expectedCheckedInBy.trim() && curBy !== expectedCheckedInBy.trim()) {
        updatesForRow.push(['Checked in by', expectedCheckedInBy]);
      }
    }

    const nextRem = pickMonotonicReminderCell(getCellStr('Reminder Sent'), expectedReminder);
    if (nextRem !== null) updatesForRow.push(['Reminder Sent', nextRem]);

    const nextCw = pickMonotonicStatusCell(getCellStr('Check-in Welcome'), expectedCheckinWelcome);
    if (nextCw !== null) updatesForRow.push(['Check-in Welcome', nextCw]);

    const nextTy = pickMonotonicStatusCell(getCellStr('Thank-you Sent'), expectedThankyou);
    if (nextTy !== null) updatesForRow.push(['Thank-you Sent', nextTy]);

    const nextInv = pickMonotonicStatusCell(getCellStr('Invite Sent'), expectedInviteSent);
    if (nextInv !== null) updatesForRow.push(['Invite Sent', nextInv]);

    if (updatesForRow.length === 0) continue;

    for (const [headerName, val] of updatesForRow) {
      const colIdx = mirrorColMap.get(headerName);
      if (colIdx == null) continue;
      const a1 = `${colIndexToA1(colIdx)}${sheetRowNum}`;
      batchData.push({
        range: `'${tab}'!${a1}`,
        values: [[val]],
      });
    }
    mirrored++;
  }

  // Write in large batches: 1,400 guests go in 2-3 requests instead of 30 (each request costs seconds
  // and counts against Google's per-minute limit)
  const timingWriteStart = Date.now();
  const CELL_BATCH = 8000;
  for (let i = 0; i < batchData.length; i += CELL_BATCH) {
    const chunk = batchData.slice(i, i + CELL_BATCH);
    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: chunk,
        }),
        signal: AbortSignal.timeout(90000),
      },
    );
    if (!batchRes.ok) {
      const errText = await batchRes.text();
      throw new Error(`Sheet batch update error (${batchRes.status}): ${errText.slice(0, 180)}`);
    }
  }

  // Append doctors added directly in the tool (not yet present in sheet and not removed from sheet)
  const toolOnlyGuests = existingGuests.filter(
    (g) => !matchedGuestIds.has(g.id) && !removedOrExcludedIds.has(g.id) && g.sheet_excluded !== 1,
  );
  let appendedToSheet = 0;
  if (toolOnlyGuests.length > 0) {
    const rowsToAppend = toolOnlyGuests.map((g) => {
      const out = Array(updatedHeaders.length).fill('');
      out[nameColIdx] = g.name;
      out[phoneColIdx] = g.phone;
      if (remarksColIdx !== -1) out[remarksColIdx] = g.remarks;
      const setCol = (name: string, val: unknown) => {
        const idx = mirrorColMap.get(name);
        if (idx != null) out[idx] = val;
      };
      setCol('Invite status (RSVP)', formatInviteRsvpCell(g));
      setCol('QR sent', formatQrSentCell(g));
      setCol('Pass ID', g.pass_id);
      setCol('Checked in', Boolean(g.checked_in_at));
      setCol('Check-in time', formatIst(g.checked_in_at));
      setCol('Checked in by', g.checked_in_by ?? '');
      setCol('Reminder Sent', formatReminderCell(g));
      setCol('Check-in Welcome', formatCheckinWelcomeCell(g));
      setCol('Thank-you Sent', formatThankyouCell(g));
      setCol('Invite Sent', formatInviteSentCell(g));
      return out;
    });

    let nextSheetRow = rows.length + 1;
    const ROW_BATCH = 5000;
    for (let i = 0; i < rowsToAppend.length; i += ROW_BATCH) {
      const chunkRows = rowsToAppend.slice(i, i + ROW_BATCH);
      const chunkGuests = toolOnlyGuests.slice(i, i + ROW_BATCH);
      const appendRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: chunkRows }),
          signal: AbortSignal.timeout(90000),
        },
      );
      if (!appendRes.ok) {
        const errText = await appendRes.text();
        throw new Error(`Sheet append rows error (${appendRes.status}): ${errText.slice(0, 180)}`);
      }
      const appendJson = (await appendRes.json().catch(() => ({}))) as {
        updates?: { updatedRange?: string };
      };
      const rangeMatch = String(appendJson.updates?.updatedRange ?? '').match(/![A-Z]+(\d+):/i);
      const startRowNum = rangeMatch ? Number.parseInt(rangeMatch[1], 10) : nextSheetRow;
      const stmtRowIdx = db.prepare('UPDATE guests SET sheet_row_index = ?, sheet_excluded = 0 WHERE id = ?');
      for (let j = 0; j < chunkGuests.length; j++) {
        stmtRowIdx.run(startRowNum + j, chunkGuests[j].id);
      }
      nextSheetRow = startRowNum + chunkGuests.length;
      appendedToSheet += chunkRows.length;
    }
  }

  const timingSheetWriteMs = Date.now() - timingWriteStart;
  db.prepare('UPDATE guests SET needs_sheet_sync = 0 WHERE event_id = ?').run(event.id);
  db.prepare('DELETE FROM sheet_write_queue WHERE event_id = ?').run(event.id);
  db.prepare(
    `UPDATE events
     SET sheet_tab = ?,
         sheet_name = CASE WHEN ? != '' THEN ? ELSE sheet_name END,
         sheet_last_sync_at = ?,
         sheet_last_error = '',
         sheet_permission_lost = 0,
         updated_at = ?
     WHERE id = ?`,
  ).run(tab, resolvedSheetName, resolvedSheetName, now, now, event.id);

  if (imported > 0 || mirrored > 0 || removedUntouched > 0 || appendedToSheet > 0 || markedInvited > 0) {
    logActivity(
      db,
      event.id,
      actor,
      'sheets_sync',
      `Synced "${tab}": ${imported} imported, ${mirrored} updated, ${appendedToSheet} added to sheet, ${removedUntouched} untouched removed, ${skippedDeleted} deleted skipped${markedInvited > 0 ? `, ${markedInvited} marked already invited (history only)` : ''}.`,
    );
  } else {
    notifyCloudDirty(db);
  }

  return {
    imported,
    mirrored,
    appendedToSheet,
    removedUntouched,
    skippedDeleted,
    skippedDuplicates,
    rejected,
    markedInvited,
    tab,
    sheetName: resolvedSheetName,
    timing: {
      totalMs: Date.now() - timingStart,
      readMs: timingReadMs,
      writeMs: timingSheetWriteMs,
      sheetRows: rows.length,
      cellsWritten: batchData.length,
    },
  };
}

export async function pushUpdatesToAppsScriptDetailed(
  db: Database.Database,
  event: EventRow,
  options?: { pushAll?: boolean },
): Promise<{ ok: boolean; count: number; error?: string; guestIds: number[] }> {
  const url = (event.apps_script_url ?? '').trim();
  const token = (event.bridge_token ?? '').trim();
  if (!url || !token) {
    return { ok: false, count: 0, error: 'Apps Script Web App URL is not configured.', guestIds: [] };
  }

  const dirty = (
    options?.pushAll
      ? db.prepare('SELECT * FROM guests WHERE event_id = ? AND sheet_excluded = 0 ORDER BY id ASC LIMIT 2000').all(event.id)
      : db
          .prepare(
            `SELECT DISTINCT g.*
             FROM guests g
             LEFT JOIN sheet_write_queue q ON q.event_id = g.event_id AND q.guest_id = g.id
             WHERE g.event_id = ?
               AND g.sheet_excluded = 0
               AND (g.needs_sheet_sync = 1 OR q.id IS NOT NULL)
             ORDER BY g.id ASC
             LIMIT 250`,
          )
          .all(event.id)
  ) as GuestRow[];
  if (dirty.length === 0) return { ok: true, count: 0, guestIds: [] };

  const updates = dirty.map((g) => ({
    passId: g.pass_id,
    name: g.name,
    phone: g.phone,
    inviteRsvp: formatInviteRsvpCell(g),
    qrSent: formatQrSentCell(g),
    checkedIn: Boolean(g.checked_in_at),
    checkInTime: formatIst(g.checked_in_at),
    checkedInBy: g.checked_in_by ?? '',
    reminderSent: formatReminderCell(g),
    remarks: g.remarks,
    checkinWelcome: formatCheckinWelcomeCell(g),
    thankyouSent: formatThankyouCell(g),
    inviteSent: formatInviteSentCell(g),
  }));

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'sync_updates',
        bridgeToken: token,
        eventSlug: event.slug,
        updates,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        count: 0,
        error: `Apps Script HTTP ${res.status}: ${text.slice(0, 160)}`,
        guestIds: dirty.map((g) => g.id),
      };
    }
    let parsed: { ok?: boolean; error?: string } = {};
    try {
      parsed = JSON.parse(text) as { ok?: boolean; error?: string };
    } catch {
      return { ok: false, count: 0, error: 'Apps Script returned invalid JSON response.', guestIds: dirty.map((g) => g.id) };
    }
    if (!parsed.ok) {
      return {
        ok: false,
        count: 0,
        error: parsed.error || 'Apps Script rejected update push.',
        guestIds: dirty.map((g) => g.id),
      };
    }

    const now = nowUtcIso();
    const ids = dirty.map((g) => g.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`UPDATE guests SET needs_sheet_sync = 0 WHERE id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM sheet_write_queue WHERE event_id = ? AND guest_id IN (${placeholders})`).run(
      event.id,
      ...ids,
    );
    db.prepare(
      'UPDATE events SET sheet_last_sync_at = ?, sheet_last_error = ?, sheet_permission_lost = 0, updated_at = ? WHERE id = ?',
    ).run(now, '', now, event.id);
    notifyCloudDirty(db);
    return { ok: true, count: dirty.length, guestIds: ids };
  } catch (err) {
    return {
      ok: false,
      count: 0,
      error: err instanceof Error ? err.message : 'Network error reaching Google Apps Script',
      guestIds: dirty.map((g) => g.id),
    };
  }
}

/**
 * Directly pushes dirty guest rows to a configured Apps Script Web App URL
 * so updates appear in Google Sheets without waiting for a 1-minute script trigger.
 */
export async function pushUpdatesToAppsScript(
  db: Database.Database,
  event: EventRow,
  options?: { pushAll?: boolean },
): Promise<number> {
  const res = await pushUpdatesToAppsScriptDetailed(db, event, options);
  return res.ok ? res.count : 0;
}

export function enqueueSheetWrite(
  db: Database.Database,
  eventId: number,
  guestId: number | null,
  reason = 'update',
): void {
  const now = nowUtcIso();
  try {
    const ev = db
      .prepare('SELECT id, sheet_id, apps_script_url FROM events WHERE id = ?')
      .get(eventId) as { id: number; sheet_id: string; apps_script_url: string } | undefined;
    if (!ev) return;

    if (guestId != null) {
      db.prepare('UPDATE guests SET needs_sheet_sync = 1 WHERE id = ? AND event_id = ?').run(guestId, eventId);
    }

    // Queue write if the event has a sheet configured (or already has queue entries)
    if (ev.sheet_id.trim() || ev.apps_script_url.trim()) {
      if (guestId != null) {
        db.prepare(
          `INSERT INTO sheet_write_queue (event_id, guest_id, reason, attempts, last_error, next_retry_at, created_at, updated_at)
           VALUES (?, ?, ?, 0, '', NULL, ?, ?)
           ON CONFLICT(event_id, guest_id) DO UPDATE SET
             reason = excluded.reason,
             next_retry_at = NULL,
             updated_at = excluded.updated_at`,
        ).run(eventId, guestId, reason, now, now);
      }
      notifyCloudDirty(db);
    }
  } catch {
    // Non-fatal if DB closed during shutdown
  }
}

export function enqueueAllGuestsForSheet(
  db: Database.Database,
  eventId: number,
  reason = 'manual_write_all',
): number {
  const now = nowUtcIso();
  const guests = db
    .prepare('SELECT id FROM guests WHERE event_id = ? AND sheet_excluded = 0')
    .all(eventId) as Array<{ id: number }>;

  const tx = db.transaction(() => {
    db.prepare('UPDATE guests SET needs_sheet_sync = 1 WHERE event_id = ? AND sheet_excluded = 0').run(eventId);
    const stmt = db.prepare(
      `INSERT INTO sheet_write_queue (event_id, guest_id, reason, attempts, last_error, next_retry_at, created_at, updated_at)
       VALUES (?, ?, ?, 0, '', NULL, ?, ?)
       ON CONFLICT(event_id, guest_id) DO UPDATE SET
         reason = excluded.reason,
         next_retry_at = NULL,
         updated_at = excluded.updated_at`,
    );
    for (const g of guests) {
      stmt.run(eventId, g.id, reason, now, now);
    }
  });
  tx();
  notifyCloudDirty(db);
  return guests.length;
}

export interface EventSheetStatus {
  connected: boolean;
  viaOAuth: boolean;
  viaAppsScript: boolean;
  sessionTokenActive: boolean;
  sheetId: string;
  sheetTab: string;
  sheetName: string;
  autoSync: boolean;
  lastWrittenAt: string | null;
  lastWrittenIst: string;
  pendingCount: number;
  oldestPendingAt: string | null;
  permissionLost: boolean;
  lastError: string;
  staleOver5Min: boolean;
  waitingOver5Min: boolean;
  /** The tool's own Google account; share the sheet with it (Editor) for permanent saving. */
  permanentAccountEmail: string;
  permanentAccessActive: boolean;
  permanentAccessError: string;
}

export function getEventSheetStatus(db: Database.Database, event: EventRow): EventSheetStatus {
  const viaOAuth = Boolean(event.sheet_id.trim());
  const viaAppsScript = Boolean(event.apps_script_url.trim());
  const connected = viaOAuth || viaAppsScript;
  const sessionTokenActive = Boolean(getInMemorySheetsToken(event.id));
  const serverAccess = getServerSheetsAccess(event.id);

  const qRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest
       FROM sheet_write_queue
       WHERE event_id = ?`,
    )
    .get(event.id) as { cnt: number; oldest: string | null };

  const dirtyRow = connected
    ? (db
        .prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND sheet_excluded = 0 AND needs_sheet_sync = 1')
        .get(event.id) as { cnt: number })
    : { cnt: 0 };

  const pendingCount = connected ? Math.max(qRow.cnt, dirtyRow.cnt) : 0;
  const oldestPendingAt = qRow.oldest;
  let staleOver5Min = false;
  if (connected && pendingCount > 0 && oldestPendingAt) {
    const ms = Date.parse(oldestPendingAt);
    if (!Number.isNaN(ms) && Date.now() - ms > 5 * 60 * 1000) {
      staleOver5Min = true;
    }
  }

  return {
    connected,
    viaOAuth,
    viaAppsScript,
    sessionTokenActive,
    sheetId: event.sheet_id,
    sheetTab: event.sheet_tab,
    sheetName: event.sheet_name || (viaOAuth ? `Sheet ${event.sheet_id.slice(0, 8)}...` : viaAppsScript ? 'Apps Script Bridge' : ''),
    autoSync: event.sheet_auto_sync === 1,
    lastWrittenAt: event.sheet_last_sync_at,
    lastWrittenIst: formatIst(event.sheet_last_sync_at),
    pendingCount,
    oldestPendingAt,
    permissionLost: event.sheet_permission_lost === 1,
    lastError: event.sheet_last_error,
    staleOver5Min,
    waitingOver5Min: staleOver5Min,
    permanentAccountEmail: serverAccess.accountEmail,
    permanentAccessActive: serverAccess.active,
    permanentAccessError: serverAccess.lastError,
  };
}

export async function processSheetWriteQueueForEvent(
  db: Database.Database,
  event: EventRow,
  passIdSecret: string,
  options?: { forceRetry?: boolean; actor?: string },
): Promise<{ ok: boolean; written: number; pending: number; error?: string }> {
  const now = nowUtcIso();
  const dueClause = options?.forceRetry ? '' : 'AND (next_retry_at IS NULL OR next_retry_at <= ?)';
  const dueArgs: unknown[] = options?.forceRetry ? [event.id] : [event.id, now];

  const queueCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM sheet_write_queue WHERE event_id = ? ${dueClause}`)
    .get(...dueArgs) as { cnt: number };

  const dirtyCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND sheet_excluded = 0 AND needs_sheet_sync = 1')
    .get(event.id) as { cnt: number };

  if (queueCountRow.cnt === 0 && dirtyCountRow.cnt === 0) {
    return { ok: true, written: 0, pending: 0 };
  }

  const totalPending = Math.max(queueCountRow.cnt, dirtyCountRow.cnt);
  const token = getInMemorySheetsToken(event.id);
  const appsUrl = event.apps_script_url.trim();

  if (token && event.sheet_id.trim() && passIdSecret) {
    try {
      const res = await syncGoogleSheetForEvent(db, event, token, passIdSecret, options?.actor || 'sheet-queue');
      return { ok: true, written: res.mirrored + res.appendedToSheet, pending: 0 };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Sheets write failed';
      const permLost = isGoogleAuthOrPermError(msg) ? 1 : 0;
      const backoffRow = db
        .prepare('SELECT MAX(attempts) AS max_att FROM sheet_write_queue WHERE event_id = ?')
        .get(event.id) as { max_att: number | null };
      const nextAttempt = (backoffRow?.max_att ?? 0) + 1;
      const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, Math.min(nextAttempt - 1, 4)));
      const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();

      db.prepare(
        `UPDATE sheet_write_queue
         SET attempts = attempts + 1,
             last_error = ?,
             next_retry_at = ?,
             updated_at = ?
         WHERE event_id = ?`,
      ).run(msg.slice(0, 300), nextRetryAt, now, event.id);

      db.prepare(
        `UPDATE events
         SET sheet_last_error = ?,
             sheet_permission_lost = CASE WHEN ? = 1 THEN 1 ELSE sheet_permission_lost END,
             updated_at = ?
         WHERE id = ?`,
      ).run(msg.slice(0, 300), permLost, now, event.id);

      if (permLost) {
        clearInMemorySheetsToken(event.id);
      }
      notifyCloudDirty(db);
      return { ok: false, written: 0, pending: totalPending, error: msg };
    }
  }

  if (appsUrl && event.bridge_token.trim()) {
    const pushRes = await pushUpdatesToAppsScriptDetailed(db, event);
    if (pushRes.ok) {
      const remaining = (
        db.prepare('SELECT COUNT(*) AS cnt FROM sheet_write_queue WHERE event_id = ?').get(event.id) as { cnt: number }
      ).cnt;
      return { ok: true, written: pushRes.count, pending: remaining };
    }
    const errMsg = pushRes.error || 'Apps Script write failed';
    const backoffRow = db
      .prepare('SELECT MAX(attempts) AS max_att FROM sheet_write_queue WHERE event_id = ?')
      .get(event.id) as { max_att: number | null };
    const nextAttempt = (backoffRow?.max_att ?? 0) + 1;
    const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, Math.min(nextAttempt - 1, 4)));
    const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();

    db.prepare(
      `UPDATE sheet_write_queue
       SET attempts = attempts + 1,
           last_error = ?,
           next_retry_at = ?,
           updated_at = ?
       WHERE event_id = ?`,
    ).run(errMsg.slice(0, 300), nextRetryAt, now, event.id);
    db.prepare('UPDATE events SET sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
      errMsg.slice(0, 300),
      now,
      event.id,
    );
    notifyCloudDirty(db);
    return { ok: false, written: 0, pending: totalPending, error: errMsg };
  }

  // Sheet is connected in DB (e.g. sheet_id saved across restart) but neither browser OAuth token nor Apps Script URL is active yet.
  // Keep everything safely in queue until a sheet write channel becomes reachable!
  if (event.sheet_id.trim()) {
    const waitingMsg =
      'Google Sheet authorization needed in browser (or configure Apps Script URL) to flush queued changes.';
    db.prepare(
      `UPDATE sheet_write_queue
       SET last_error = ?,
           updated_at = ?
       WHERE event_id = ?`,
    ).run(waitingMsg, now, event.id);
    return { ok: false, written: 0, pending: totalPending, error: waitingMsg };
  }

  return { ok: false, written: 0, pending: totalPending, error: 'No Google Sheet connected.' };
}

export async function processAllSheetWriteQueues(
  db: Database.Database,
  passIdSecret: string,
): Promise<void> {
  const eventsWithPending = db
    .prepare(
      `SELECT DISTINCT e.*
       FROM events e
       WHERE (e.sheet_id != '' OR e.apps_script_url != '')
         AND (
           EXISTS (SELECT 1 FROM sheet_write_queue q WHERE q.event_id = e.id)
           OR EXISTS (SELECT 1 FROM guests g WHERE g.event_id = e.id AND g.sheet_excluded = 0 AND g.needs_sheet_sync = 1)
         )`,
    )
    .all() as EventRow[];

  for (const ev of eventsWithPending) {
    await processSheetWriteQueueForEvent(db, ev, passIdSecret).catch(() => {});
  }
}

export async function reconcileSheetsAfterStartup(
  db: Database.Database,
  passIdSecret: string,
): Promise<void> {
  const connectedEvents = db
    .prepare("SELECT * FROM events WHERE sheet_id != '' OR apps_script_url != ''")
    .all() as EventRow[];
  const now = nowUtcIso();

  for (const ev of connectedEvents) {
    const dirtyGuests = db
      .prepare('SELECT id FROM guests WHERE event_id = ? AND sheet_excluded = 0 AND needs_sheet_sync = 1')
      .all(ev.id) as Array<{ id: number }>;
    for (const g of dirtyGuests) {
      db.prepare(
        `INSERT INTO sheet_write_queue (event_id, guest_id, reason, attempts, last_error, next_retry_at, created_at, updated_at)
         VALUES (?, ?, 'startup_reconcile', 0, '', NULL, ?, ?)
         ON CONFLICT(event_id, guest_id) DO NOTHING`,
      ).run(ev.id, g.id, now, now);
    }
  }
  await processAllSheetWriteQueues(db, passIdSecret);
}

let registeredPassIdSecret = '';
const immediateSyncTimers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Debounced trigger (600ms) so sending QR passes, invites, reminders, or checking in guests
 * immediately reflects in Google Sheets (via active OAuth token and/or Apps Script Web App),
 * while persistently queueing changes if Google cannot be reached.
 */
export function scheduleImmediateSheetSync(
  db: Database.Database,
  eventId: number,
  passIdSecret?: string,
  guestId?: number | null,
  reason = 'update',
): void {
  if (guestId !== undefined) {
    enqueueSheetWrite(db, eventId, guestId, reason);
  }

  const effectiveSecret = passIdSecret || registeredPassIdSecret;
  if (!effectiveSecret && !getInMemorySheetsToken(eventId)) {
    const ev = db.prepare('SELECT apps_script_url FROM events WHERE id = ?').get(eventId) as
      | { apps_script_url: string }
      | undefined;
    if (!ev?.apps_script_url?.trim()) return;
  }

  const existing = immediateSyncTimers.get(eventId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(async () => {
    immediateSyncTimers.delete(eventId);
    try {
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
      if (!ev) return;
      await processSheetWriteQueueForEvent(db, ev, effectiveSecret, { forceRetry: true, actor: 'auto-sync' });
    } catch {
      // Non-fatal background sync (items remain safely queued)
    }
  }, 600);

  if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
    (timer as unknown as { unref: () => void }).unref();
  }
  immediateSyncTimers.set(eventId, timer);
}

let sheetsTimerStarted = false;
let sheetsBusy = false;
let sheetPollTick = 0;

export function startSheetsBackgroundPoller(db: Database.Database, passIdSecret: string): void {
  registeredPassIdSecret = passIdSecret;
  if (sheetsTimerStarted) return;
  sheetsTimerStarted = true;

  // Permanent sheet access through the tool's own Google account: check now, then every 2 minutes
  void refreshServerSheetsAccess(db);
  setInterval(() => void refreshServerSheetsAccess(db), 120_000);

  // Flush queued writes every 10s (well within 1 minute) + run full auto-sync every 30s
  setInterval(async () => {
    if (sheetsBusy) return;
    sheetsBusy = true;
    sheetPollTick++;
    try {
      await processAllSheetWriteQueues(db, passIdSecret);

      if (sheetPollTick % 3 === 0) {
        const autoEvents = db
          .prepare("SELECT * FROM events WHERE sheet_auto_sync = 1 AND (sheet_id != '' OR apps_script_url != '')")
          .all() as EventRow[];

        for (const ev of autoEvents) {
          const token = getInMemorySheetsToken(ev.id);
          if (token && ev.sheet_id.trim()) {
            try {
              await syncGoogleSheetForEvent(db, ev, token, passIdSecret, 'sheets-mirror');
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Google Sheets sync paused';
              const permLost = isGoogleAuthOrPermError(msg) ? 1 : 0;
              db.prepare(
                `UPDATE events
                 SET sheet_last_error = ?,
                     sheet_permission_lost = CASE WHEN ? = 1 THEN 1 ELSE sheet_permission_lost END,
                     updated_at = ?
                 WHERE id = ?`,
              ).run(msg.slice(0, 300), permLost, nowUtcIso(), ev.id);
              if (permLost) clearInMemorySheetsToken(ev.id);
            }
          } else if (ev.apps_script_url.trim()) {
            await pushUpdatesToAppsScriptDetailed(db, ev).catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error('[sheets] background pass failed:', err instanceof Error ? err.message : err);
    } finally {
      sheetsBusy = false;
    }
  }, 10_000);
}

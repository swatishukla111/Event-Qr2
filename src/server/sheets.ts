import type Database from 'better-sqlite3';
import {
  generateUniquePassIdForEvent,
  isGuestDeletedTombstone,
  logActivity,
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
  if (!item || Date.now() > item.expiresAt) return null;
  return item.token;
}

export function clearInMemorySheetsToken(eventId: number): void {
  activeSheetsTokens.delete(eventId);
  const pendingTimer = immediateSyncTimers.get(eventId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    immediateSyncTimers.delete(eventId);
  }
}

async function resolveSheetTab(spreadsheetId: string, preferredTab: string, accessToken: string): Promise<string> {
  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties.title`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!metaRes.ok) {
    const errText = await metaRes.text();
    throw new Error(`Google Sheets metadata error (${metaRes.status}): ${errText.slice(0, 180)}`);
  }
  const meta = (await metaRes.json()) as { sheets?: Array<{ properties?: { title?: string } }> };
  const titles = (meta.sheets ?? [])
    .map((s) => s.properties?.title)
    .filter((t): t is string => Boolean(t));
  if (titles.length === 0) throw new Error('Could not find any worksheet tab in that Google Sheet.');

  const preferred = preferredTab.trim();
  if (preferred) {
    const exactMatch = titles.find((t) => t.trim().toLowerCase() === preferred.toLowerCase());
    if (exactMatch) return exactMatch;

    if (preferred.toLowerCase() === QR_INVITE_TAB) {
      const legacy = titles.find((t) => t.trim().toLowerCase() === 'qr+invite');
      if (legacy) return legacy;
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
      return preferred;
    }
    // Fallback to first existing tab if addSheet failed
    return titles[0];
  }

  const exactTab = titles.find((t) => t.trim().toLowerCase() === 'qr_invite');
  const legacyTab = titles.find((t) => t.trim().toLowerCase() === 'qr+invite');
  return exactTab ?? legacyTab ?? titles[0];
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

export async function syncGoogleSheetForEvent(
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
}> {
  const sheetId = extractSpreadsheetId(event.sheet_id);
  if (!sheetId) {
    throw new Error('No Google Sheet ID is configured for this event.');
  }

  const tab = await resolveSheetTab(sheetId, event.sheet_tab || QR_INVITE_TAB, accessToken);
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
  const removedOrExcludedIds = new Set<number>();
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

    const anyCellDiffers =
      getCellStr('Invite status (RSVP)') !== expectedRsvp.trim() ||
      getCellStr('QR sent') !== expectedQrSent.trim() ||
      getCellStr('Pass ID') !== expectedPassId.trim() ||
      normalizeSheetBool(getCellStr('Checked in')) !== expectedCheckedIn ||
      getCellStr('Check-in time') !== expectedCheckInTime.trim() ||
      getCellStr('Checked in by') !== expectedCheckedInBy.trim() ||
      getCellStr('Reminder Sent') !== expectedReminder.trim() ||
      getCellStr('Check-in Welcome') !== expectedCheckinWelcome.trim() ||
      getCellStr('Thank-you Sent') !== expectedThankyou.trim() ||
      getCellStr('Invite Sent') !== expectedInviteSent.trim();

    if (guest.needs_sheet_sync !== 1 && !anyCellDiffers) continue;

    const colValues: Array<[string, unknown]> = [
      ['Invite status (RSVP)', expectedRsvp],
      ['QR sent', expectedQrSent],
      ['Pass ID', expectedPassId],
      ['Checked in', expectedCheckedIn],
      ['Check-in time', expectedCheckInTime],
      ['Checked in by', expectedCheckedInBy],
      ['Reminder Sent', expectedReminder],
      ['Check-in Welcome', expectedCheckinWelcome],
      ['Thank-you Sent', expectedThankyou],
      ['Invite Sent', expectedInviteSent],
    ];

    for (const [headerName, val] of colValues) {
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

  // Batch writes in chunks of 500 cell updates to remain reliable on 20k+ rows
  for (let i = 0; i < batchData.length; i += 500) {
    const chunk = batchData.slice(i, i + 500);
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
        signal: AbortSignal.timeout(15000),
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
    for (let i = 0; i < rowsToAppend.length; i += 500) {
      const chunkRows = rowsToAppend.slice(i, i + 500);
      const chunkGuests = toolOnlyGuests.slice(i, i + 500);
      const appendRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: chunkRows }),
          signal: AbortSignal.timeout(15000),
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

  db.prepare('UPDATE guests SET needs_sheet_sync = 0 WHERE event_id = ?').run(event.id);
  db.prepare(
    'UPDATE events SET sheet_tab = ?, sheet_last_sync_at = ?, sheet_last_error = ?, updated_at = ? WHERE id = ?',
  ).run(tab, now, '', now, event.id);

  if (imported > 0 || mirrored > 0 || removedUntouched > 0 || appendedToSheet > 0 || markedInvited > 0) {
    logActivity(
      db,
      event.id,
      actor,
      'sheets_sync',
      `Synced "${tab}": ${imported} imported, ${mirrored} updated, ${appendedToSheet} added to sheet, ${removedUntouched} untouched removed, ${skippedDeleted} deleted skipped${markedInvited > 0 ? `, ${markedInvited} marked already invited (history only)` : ''}.`,
    );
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
  };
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
  const url = (event.apps_script_url ?? '').trim();
  const token = (event.bridge_token ?? '').trim();
  if (!url || !token) return 0;

  const dirty = (
    options?.pushAll
      ? db.prepare('SELECT * FROM guests WHERE event_id = ? AND sheet_excluded = 0 ORDER BY id ASC LIMIT 2000').all(event.id)
      : db
          .prepare('SELECT * FROM guests WHERE event_id = ? AND sheet_excluded = 0 AND needs_sheet_sync = 1 ORDER BY id ASC LIMIT 250')
          .all(event.id)
  ) as GuestRow[];
  if (dirty.length === 0) return 0;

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
  if (!res.ok) return 0;
  const text = await res.text();
  // Apps Script returns JSON { ok: true } when our handler succeeded
  try {
    const parsed = JSON.parse(text) as { ok?: boolean };
    if (!parsed.ok) return 0;
  } catch {
    return 0;
  }

  const ids = dirty.map((g) => g.id);
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(`UPDATE guests SET needs_sheet_sync = 0 WHERE id IN (${placeholders})`).run(...ids);
  db.prepare('UPDATE events SET sheet_last_sync_at = ?, sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
    nowUtcIso(),
    '',
    nowUtcIso(),
    event.id,
  );
  return dirty.length;
}

let registeredPassIdSecret = '';
const immediateSyncTimers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Debounced trigger (900ms) so sending QR passes, invites, reminders, or checking in guests
 * immediately reflects in Google Sheets (via active OAuth token and/or Apps Script Web App).
 */
export function scheduleImmediateSheetSync(
  db: Database.Database,
  eventId: number,
  passIdSecret?: string,
): void {
  const effectiveSecret = passIdSecret || registeredPassIdSecret;
  if (!effectiveSecret && !getInMemorySheetsToken(eventId)) {
    // Still allow Apps Script push if configured even without registeredPassIdSecret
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

      const token = getInMemorySheetsToken(eventId);
      if (token && ev.sheet_id.trim() && effectiveSecret) {
        try {
          await syncGoogleSheetForEvent(db, ev, token, effectiveSecret, 'auto-sync');
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Google Sheets sync failed';
          db.prepare('UPDATE events SET sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
            msg.slice(0, 300),
            nowUtcIso(),
            ev.id,
          );
        }
      } else if (ev.apps_script_url.trim()) {
        await pushUpdatesToAppsScript(db, ev).catch(() => 0);
      }
    } catch {
      // Non-fatal background sync
    }
  }, 900);

  if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
    (timer as unknown as { unref: () => void }).unref();
  }
  immediateSyncTimers.set(eventId, timer);
}

let sheetsTimerStarted = false;
let sheetsBusy = false;

export function startSheetsBackgroundPoller(db: Database.Database, passIdSecret: string): void {
  registeredPassIdSecret = passIdSecret;
  if (sheetsTimerStarted) return;
  sheetsTimerStarted = true;

  // Regular sync about every half minute (30s)
  setInterval(async () => {
    if (sheetsBusy) return;
    sheetsBusy = true;
    try {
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
            db.prepare('UPDATE events SET sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
              msg.slice(0, 300),
              nowUtcIso(),
              ev.id,
            );
          }
        } else if (ev.apps_script_url.trim()) {
          await pushUpdatesToAppsScript(db, ev).catch(() => 0);
        }
      }
    } finally {
      sheetsBusy = false;
    }
  }, 30_000);
}

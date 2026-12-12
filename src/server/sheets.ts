import type Database from 'better-sqlite3';
import {
  generateUniquePassIdForEvent,
  isGuestDeletedTombstone,
  logActivity,
  type EventRow,
  type GuestRow,
} from './db.ts';
import { cleanGuestName, cleanPhoneNumber } from './domain.ts';
import { formatIst, nowUtcIso } from './time.ts';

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
] as const;

const MIRROR_HEADERS = [
  'Invite status (RSVP)',
  'QR sent',
  'Pass ID',
  'Checked in',
  'Check-in time',
  'Checked in by',
  'Reminder Sent',
];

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

async function resolveSheetTab(spreadsheetId: string, preferredTab: string, accessToken: string): Promise<string> {
  if (preferredTab.trim()) return preferredTab.trim();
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
  const exactTab = titles.find((t) => t.trim().toLowerCase() === 'qr_invite');
  const legacyTab = titles.find((t) => t.trim().toLowerCase() === 'qr+invite');
  return exactTab ?? legacyTab ?? titles[0];
}

export async function syncGoogleSheetForEvent(
  db: Database.Database,
  event: EventRow,
  accessToken: string,
  passIdSecret: string,
  actor: string,
): Promise<{
  imported: number;
  mirrored: number;
  appendedToSheet: number;
  removedUntouched: number;
  skippedDeleted: number;
  skippedDuplicates: number;
  rejected: number;
  tab: string;
}> {
  if (!event.sheet_id.trim()) {
    throw new Error('No Google Sheet ID is configured for this event.');
  }

  const sheetId = event.sheet_id.trim();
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
  const rows = valuesJson.values ?? [];
  if (rows.length === 0) {
    throw new Error(`Sheet "${tab}" is empty. Add row 1 headers starting with "Name" and "Phone Number".`);
  }

  const headers = rows[0].map((h) => String(h ?? '').trim());
  const nameColIdx = headers.findIndex((h) => h.toLowerCase() === 'name');
  const phoneColIdx = headers.findIndex((h) => h.toLowerCase() === 'phone number' || h.toLowerCase() === 'phone');
  const remarksColIdx = headers.findIndex((h) => h.toLowerCase() === 'remarks' || h.toLowerCase() === 'remark');

  if (nameColIdx === -1 || phoneColIdx === -1) {
    throw new Error('Sheet row 1 must contain "Name" and "Phone Number" columns.');
  }

  const now = nowUtcIso();
  let imported = 0;
  let skippedDuplicates = 0;
  let skippedDeleted = 0;
  let removedUntouched = 0;
  let rejected = 0;

  // Ensure mirror columns exist in header row (leaving Remarks and any custom columns intact)
  const mirrorColMap = new Map<string, number>();
  let nextCol = headers.length;
  let headerNeedsUpdate = false;
  const updatedHeaders = [...headers];

  for (const colName of MIRROR_HEADERS) {
    const existingIdx = updatedHeaders.findIndex((h) => h.toLowerCase() === colName.toLowerCase());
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
    await fetch(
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
  }

  const existingGuests = db.prepare('SELECT * FROM guests WHERE event_id = ?').all(event.id) as GuestRow[];
  const existingKeyMap = new Map<string, GuestRow>();
  for (const g of existingGuests) {
    existingKeyMap.set(`${g.name.trim().toLowerCase()}|${g.phone_last10}`, g);
  }

  const seenKeysInSheet = new Set<string>();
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

    // Safety rule: deleted in tool stays deleted (sheet row won't bring them back)
    if (!existingKeyMap.has(dupKey) && isGuestDeletedTombstone(db, event.id, rawName, cleaned.last10)) {
      skippedDeleted++;
      continue;
    }

    const existingGuest = existingKeyMap.get(dupKey);
    if (existingGuest) {
      skippedDuplicates++;
      if (existingGuest.sheet_row_index !== r + 1) {
        db.prepare('UPDATE guests SET sheet_row_index = ? WHERE id = ?').run(r + 1, existingGuest.id);
      }
      rowMapping.set(r + 1, existingGuest);
      continue;
    }

    // Safety rule: old Yes/No sitting in a new sheet row before any invite is ignored/wiped; never triggers send.
    const { passId, attempt } = generateUniquePassIdForEvent(
      db,
      passIdSecret,
      event.id,
      event.pass_prefix,
      rawName,
      cleaned.phone,
    );

    const rawRemarks = remarksColIdx !== -1 ? String(rowArr[remarksColIdx] ?? '').trim() : '';

    const insertInfo = db
      .prepare(
        `INSERT INTO guests
         (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, sheet_row_index, needs_sheet_sync, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(event.id, rawName, cleaned.phone, cleaned.last10, passId, attempt, rawRemarks, r + 1, now, now);

    const inserted = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(insertInfo.lastInsertRowid)) as GuestRow;
    existingKeyMap.set(dupKey, inserted);
    rowMapping.set(r + 1, inserted);
    imported++;
  }

  // Safety rule: row removed from sheet removes guest from tool ONLY if nothing was ever sent to them
  for (const g of existingGuests) {
    const key = `${g.name.trim().toLowerCase()}|${g.phone_last10}`;
    if (g.sheet_row_index != null && !seenKeysInSheet.has(key) && isGuestCompletelyUntouched(g)) {
      db.prepare('DELETE FROM guests WHERE id = ? AND event_id = ?').run(g.id, event.id);
      existingKeyMap.delete(key);
      removedUntouched++;
    }
  }

  // Flow 2: Update matching rows in sheet (only dirty or missing Pass ID rows to stay within Sheets quotas at 20k scale)
  const batchData: Array<{ range: string; values: unknown[][] }> = [];
  let mirrored = 0;

  for (const [sheetRowNum, guest] of rowMapping.entries()) {
    const rowArr = rows[sheetRowNum - 1] ?? [];
    const passColIdx = mirrorColMap.get('Pass ID');
    const existingPassInSheet = passColIdx != null ? String(rowArr[passColIdx] ?? '').trim() : '';
    const needsWrite = guest.needs_sheet_sync === 1 || !existingPassInSheet || existingPassInSheet !== guest.pass_id;
    if (!needsWrite) continue;

    const colValues: Array<[string, unknown]> = [
      ['Invite status (RSVP)', formatInviteRsvpCell(guest)],
      ['QR sent', formatQrSentCell(guest)],
      ['Pass ID', guest.pass_id],
      ['Checked in', Boolean(guest.checked_in_at)],
      ['Check-in time', formatIst(guest.checked_in_at)],
      ['Checked in by', guest.checked_in_by ?? ''],
      ['Reminder Sent', formatReminderCell(guest)],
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

  // Append doctors added directly in the tool (not yet present in sheet)
  const toolOnlyGuests = Array.from(existingKeyMap.values()).filter(
    (g) => !seenKeysInSheet.has(`${g.name.trim().toLowerCase()}|${g.phone_last10}`),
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
      return out;
    });

    const appendRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: rowsToAppend }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (appendRes.ok) {
      appendedToSheet = toolOnlyGuests.length;
    }
  }

  db.prepare('UPDATE guests SET needs_sheet_sync = 0 WHERE event_id = ?').run(event.id);
  db.prepare(
    'UPDATE events SET sheet_tab = ?, sheet_last_sync_at = ?, sheet_last_error = ?, updated_at = ? WHERE id = ?',
  ).run(tab, now, '', now, event.id);

  if (imported > 0 || removedUntouched > 0 || appendedToSheet > 0) {
    logActivity(
      db,
      event.id,
      actor,
      'sheets_sync',
      `Synced "${tab}": ${imported} imported, ${mirrored} updated, ${appendedToSheet} added to sheet, ${removedUntouched} untouched removed, ${skippedDeleted} deleted skipped.`,
    );
  }

  return { imported, mirrored, appendedToSheet, removedUntouched, skippedDeleted, skippedDuplicates, rejected, tab };
}

let sheetsTimerStarted = false;
let sheetsBusy = false;

export function startSheetsBackgroundPoller(db: Database.Database, passIdSecret: string): void {
  if (sheetsTimerStarted) return;
  sheetsTimerStarted = true;

  // Regular sync about every half minute (30s)
  setInterval(async () => {
    if (sheetsBusy) return;
    sheetsBusy = true;
    try {
      const autoEvents = db
        .prepare("SELECT * FROM events WHERE sheet_auto_sync = 1 AND sheet_id != ''")
        .all() as EventRow[];

      for (const ev of autoEvents) {
        const token = getInMemorySheetsToken(ev.id);
        if (!token) continue;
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
      }
    } finally {
      sheetsBusy = false;
    }
  }, 30_000);
}

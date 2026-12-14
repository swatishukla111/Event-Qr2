import type Database from 'better-sqlite3';
import Papa from 'papaparse';
import { logActivity, type EventRow, type GuestRow } from './db.ts';
import { cleanGuestName, cleanPhoneNumber, computePassId } from './domain.ts';
import { nowUtcIso, parseIstTimestampToUtcIso } from './time.ts';

export interface PassIdMismatchItem {
  rowNum: number;
  name: string;
  phone: string;
  filePassId: string;
  expectedPassId: string;
}

export interface LegacyImportRejectedRow {
  rowNum: number;
  rawName: string;
  rawPhone: string;
  rawPassId: string;
  reason: string;
}

export interface LegacyImportSummary {
  totalRows: number;
  imported: number;
  updated: number;
  skipped: number;
  rejectedCount: number;
  invitesSent: number;
  saidYes: number;
  saidNo: number;
  qrPassesSent: number;
  remindersSent: number;
  checkedIn: number;
  passIdTotal: number;
  passIdMatched: number;
  passIdMismatchCount: number;
  passIdMismatches: PassIdMismatchItem[];
  rejectedRows: LegacyImportRejectedRow[];
}

function normalizeHeaderKey(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
}

function isTruthyHistoryMarker(raw: string): boolean {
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

function extractWrappedHistoryIso(raw: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const direct = parseIstTimestampToUtcIso(trimmed);
  if (direct) return direct;

  // Strip common status prefixes/suffixes like "Sent 2026-12-13 12:01:13 (auto)" or "Yes (13 Dec 2026, 12:01)"
  const stripped = trimmed
    .replace(/^(?:sent|yes|delivered|read|practice|auto|checked\s*in|#\d+)\b[\s:\-]*/i, '')
    .replace(/\s*\((?:auto|manual|ist|bot|history|whatsapp)\)\s*$/i, '')
    .trim();
  if (stripped && stripped !== trimmed) {
    const parsedStripped = parseIstTimestampToUtcIso(stripped);
    if (parsedStripped) return parsedStripped;
  }

  const wrapped = trimmed.match(/\(([^)]+)\)/);
  if (wrapped) {
    const inner = parseIstTimestampToUtcIso(wrapped[1]);
    if (inner) return inner;
  }
  return null;
}

function parseExplicitMessageStatus(raw: string): 'read' | 'delivered' | 'sent' | 'practice' | 'failed' | '' {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s === 'read' || s.startsWith('read ') || s.startsWith('read(')) return 'read';
  if (s === 'delivered' || s.startsWith('delivered ') || s.startsWith('delivered(')) return 'delivered';
  if (
    s === 'sent' ||
    s.startsWith('sent ') ||
    s.startsWith('sent(') ||
    s === 'accepted' ||
    s === 'invited' ||
    s === 'yes' ||
    s === 'true' ||
    s === '1' ||
    s.startsWith('yes ') ||
    s.startsWith('yes(')
  ) {
    return 'sent';
  }
  if (s === 'practice' || s.startsWith('practice ') || s.startsWith('practice(')) return 'practice';
  if (s === 'failed' || s.startsWith('failed ') || s.startsWith('failed(')) return 'failed';
  return '';
}

function parseRsvpValue(raw: string): '' | 'yes' | 'no' {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s === 'yes' || s === 'y' || s === 'attending' || s === 'confirmed') return 'yes';
  if (s === 'no' || s === 'n' || s === 'not attending' || s === 'declined') return 'no';
  return '';
}

function statusRank(status: string | null | undefined): number {
  switch ((status ?? '').toLowerCase()) {
    case 'read':
      return 4;
    case 'delivered':
      return 3;
    case 'sent':
    case 'practice':
      return 2;
    case 'failed':
    case 'retry_wait':
    case 'claiming':
      return 1;
    case 'not_invited':
    case 'not_sent':
    default:
      return 0;
  }
}

function isStrictlyNewerIso(candidateIso: string | null, baselineIso: string | null): boolean {
  if (!candidateIso) return false;
  const candMs = Date.parse(candidateIso);
  if (Number.isNaN(candMs)) return false;
  if (!baselineIso) return true;
  const baseMs = Date.parse(baselineIso);
  if (Number.isNaN(baseMs)) return true;
  return candMs > baseMs;
}

function pickNewerIso(existingIso: string | null, incomingIso: string | null): string | null {
  if (!incomingIso) return existingIso;
  if (!existingIso) return incomingIso;
  return isStrictlyNewerIso(incomingIso, existingIso) ? incomingIso : existingIso;
}

function findColumnIndex(headers: string[], aliases: string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

interface ParsedLegacyRow {
  rowNum: number;
  name: string;
  phone: string;
  phoneLast10: string;
  passId: string;
  inviteSent: boolean;
  inviteStatus: 'not_invited' | 'sent' | 'delivered' | 'read' | 'practice';
  inviteAt: string | null;
  rsvp: '' | 'yes' | 'no';
  rsvpAt: string | null;
  passSent: boolean;
  passStatus: 'not_sent' | 'sent' | 'delivered' | 'read' | 'practice';
  passAt: string | null;
  reminderSent: boolean;
  reminderStatus: 'not_sent' | 'sent' | 'delivered' | 'read' | 'practice';
  reminderAt: string | null;
  checkedIn: boolean;
  checkedInAt: string | null;
  checkedInBy: string | null;
  remarks: string;
}

export function importPreviousToolCsv(
  db: Database.Database,
  event: EventRow,
  csvText: string,
  options: {
    passIdSecret: string;
    actor: string;
    assumeAllInvited?: boolean;
  },
): LegacyImportSummary {
  const cleanText = String(csvText ?? '').replace(/^\uFEFF/, '');
  if (!cleanText.trim()) {
    throw new Error('The CSV input is empty.');
  }

  const parsed = Papa.parse<string[]>(cleanText, { skipEmptyLines: 'greedy' });
  const rows = parsed.data;
  if (rows.length < 2) {
    throw new Error('CSV must include a header row and at least one guest row.');
  }

  const headers = rows[0].map(normalizeHeaderKey);
  const idxName = findColumnIndex(headers, ['name', 'guest name', 'doctor name', 'full name']);
  const idxPhone = findColumnIndex(headers, ['phone', 'phone number', 'mobile', 'mobile number', 'whatsapp', 'whatsapp number']);
  const idxPassId = findColumnIndex(headers, ['pass id', 'passid']);
  const idxInviteAt = findColumnIndex(headers, [
    'invite sent at',
    'invite at',
    'invited at',
    'invite time',
    'invite time ist',
    'invite time (ist)',
  ]);
  const idxInviteStatus = findColumnIndex(headers, [
    'invite status',
    'invite status (rsvp)',
    'invite status rsvp',
    'invite sent',
    'invite send or not',
    'invite sent or not',
    'invited',
    'invite',
    'invitation status',
    'invitation sent',
    'invitation sent at',
  ]);
  const idxInviteSentOnly = findColumnIndex(headers, [
    'invite sent',
    'invite send or not',
    'invite sent or not',
    'invited',
  ]);
  const idxRsvp = findColumnIndex(headers, ['rsvp', 'rsvp status']);
  const idxRsvpAt = findColumnIndex(headers, ['rsvp at', 'rsvp time', 'rsvp time ist', 'rsvp time (ist)']);
  const idxPassAt = findColumnIndex(headers, [
    'qr pass sent at',
    'qr sent at',
    'pass sent at',
    'qr pass time',
    'qr pass time (ist)',
    'pass at',
    'qr sent',
  ]);
  const idxPassStatus = findColumnIndex(headers, ['qr pass status', 'pass status']);
  const idxReminderAt = findColumnIndex(headers, [
    'reminder sent at',
    'reminder at',
    'reminder time',
    'reminder time ist',
    'reminder time (ist)',
    'reminder sent',
  ]);
  const idxReminderStatus = findColumnIndex(headers, ['reminder status']);
  const idxCheckedInFlag = findColumnIndex(headers, ['checked in', 'checked in status', 'checkin']);
  const idxCheckedInAt = findColumnIndex(headers, [
    'checked in at',
    'checked in time',
    'checked in time (ist)',
    'check in time',
    'checked in time ist',
    'checked in',
  ]);
  const idxCheckedInBy = findColumnIndex(headers, ['checked in by', 'check in by', 'scanned by', 'staff']);
  const idxRemarks = findColumnIndex(headers, ['remarks', 'remark', 'notes', 'note']);

  if (idxName === -1 || idxPhone === -1 || idxPassId === -1) {
    throw new Error('CSV header must contain at least "Name", "Phone", and "Pass ID" columns.');
  }

  const validRows: ParsedLegacyRow[] = [];
  const rejectedRows: LegacyImportRejectedRow[] = [];
  let totalDataRows = 0;

  for (let i = 1; i < rows.length; i++) {
    const rawRow = rows[i];
    if (!rawRow || rawRow.every((c) => !String(c ?? '').trim())) continue;
    totalDataRows++;

    const rowNum = i + 1;
    const rawName = String(rawRow[idxName] ?? '');
    const rawPhone = String(rawRow[idxPhone] ?? '');
    const rawPassId = String(rawRow[idxPassId] ?? '').trim();

    const name = cleanGuestName(rawName);
    if (!name) {
      rejectedRows.push({
        rowNum,
        rawName: rawName.trim() || '(blank)',
        rawPhone: rawPhone.trim() || '(blank)',
        rawPassId,
        reason: 'Missing guest name',
      });
      continue;
    }

    const cleanedPhone = cleanPhoneNumber(rawPhone);
    if (!cleanedPhone.ok) {
      rejectedRows.push({
        rowNum,
        rawName: name,
        rawPhone: rawPhone.trim() || '(blank)',
        rawPassId,
        reason: cleanedPhone.reason || 'Invalid phone number',
      });
      continue;
    }

    if (!rawPassId) {
      rejectedRows.push({
        rowNum,
        rawName: name,
        rawPhone: cleanedPhone.phone,
        rawPassId: '(blank)',
        reason: 'Missing Pass ID',
      });
      continue;
    }

    const rawInviteAt = idxInviteAt !== -1 ? String(rawRow[idxInviteAt] ?? '').trim() : '';
    const rawInviteStatus = idxInviteStatus !== -1 ? String(rawRow[idxInviteStatus] ?? '').trim() : '';
    const rawInviteSentOnly = idxInviteSentOnly !== -1 ? String(rawRow[idxInviteSentOnly] ?? '').trim() : '';
    const inviteAt =
      extractWrappedHistoryIso(rawInviteAt) ??
      extractWrappedHistoryIso(rawInviteSentOnly) ??
      extractWrappedHistoryIso(rawInviteStatus);
    const parsedInviteExplicit =
      parseExplicitMessageStatus(rawInviteSentOnly) || parseExplicitMessageStatus(rawInviteStatus);

    const rawRsvpDirect = idxRsvp !== -1 ? String(rawRow[idxRsvp] ?? '').trim() : '';
    // Support combined "Invite status (RSVP)" column containing Yes / No when no separate RSVP column is present
    const rsvp =
      parseRsvpValue(rawRsvpDirect) ||
      (idxRsvp === -1 && idxInviteStatus !== -1 ? parseRsvpValue(rawInviteStatus) : '');
    const rawRsvpAt = idxRsvpAt !== -1 ? String(rawRow[idxRsvpAt] ?? '').trim() : '';
    const rsvpAt = parseIstTimestampToUtcIso(rawRsvpAt);

    const rawPassAt = idxPassAt !== -1 ? String(rawRow[idxPassAt] ?? '').trim() : '';
    const rawPassStatus = idxPassStatus !== -1 ? String(rawRow[idxPassStatus] ?? '').trim() : '';
    const passAt = parseIstTimestampToUtcIso(rawPassAt);
    const parsedPassExplicit = parseExplicitMessageStatus(rawPassStatus || rawPassAt);
    const passSent = Boolean(
      passAt ||
        (parsedPassExplicit && parsedPassExplicit !== 'failed') ||
        isTruthyHistoryMarker(rawPassAt) ||
        isTruthyHistoryMarker(rawPassStatus),
    );
    const passStatus: ParsedLegacyRow['passStatus'] = passSent
      ? parsedPassExplicit === 'read' || parsedPassExplicit === 'delivered' || parsedPassExplicit === 'practice'
        ? parsedPassExplicit
        : 'sent'
      : 'not_sent';

    const rawReminderAt = idxReminderAt !== -1 ? String(rawRow[idxReminderAt] ?? '').trim() : '';
    const rawReminderStatus = idxReminderStatus !== -1 ? String(rawRow[idxReminderStatus] ?? '').trim() : '';
    const reminderAt = parseIstTimestampToUtcIso(rawReminderAt);
    const parsedReminderExplicit = parseExplicitMessageStatus(rawReminderStatus || rawReminderAt);
    const reminderSent = Boolean(
      reminderAt ||
        (parsedReminderExplicit && parsedReminderExplicit !== 'failed') ||
        isTruthyHistoryMarker(rawReminderAt) ||
        isTruthyHistoryMarker(rawReminderStatus),
    );
    const reminderStatus: ParsedLegacyRow['reminderStatus'] = reminderSent
      ? parsedReminderExplicit === 'read' ||
        parsedReminderExplicit === 'delivered' ||
        parsedReminderExplicit === 'practice'
        ? parsedReminderExplicit
        : 'sent'
      : 'not_sent';

    const rawCheckedInAt = idxCheckedInAt !== -1 ? String(rawRow[idxCheckedInAt] ?? '').trim() : '';
    const checkedInAt = parseIstTimestampToUtcIso(rawCheckedInAt);
    const checkedIn = Boolean(checkedInAt || isTruthyHistoryMarker(rawCheckedInAt));
    const checkedInBy = idxCheckedInBy !== -1 ? cleanGuestName(rawRow[idxCheckedInBy] ?? '') || null : null;

    // Determine inviteSent from explicit timestamp/status, downstream interactions, or explicit assumeAllInvited flag
    const inviteMarkerTrue =
      Boolean(inviteAt) ||
      (Boolean(parsedInviteExplicit) && parsedInviteExplicit !== 'failed') ||
      isTruthyHistoryMarker(rawInviteAt) ||
      isTruthyHistoryMarker(rawInviteSentOnly) ||
      isTruthyHistoryMarker(rawInviteStatus);
    const hasDownstreamActivity = Boolean(rsvp || passSent || reminderSent || checkedIn);
    const inviteSent = Boolean(inviteMarkerTrue || hasDownstreamActivity || options.assumeAllInvited);
    const inviteStatus: ParsedLegacyRow['inviteStatus'] = inviteSent
      ? parsedInviteExplicit === 'read' ||
        parsedInviteExplicit === 'delivered' ||
        parsedInviteExplicit === 'practice'
        ? parsedInviteExplicit
        : 'sent'
      : 'not_invited';

    validRows.push({
      rowNum,
      name,
      phone: cleanedPhone.phone,
      phoneLast10: cleanedPhone.last10,
      passId: rawPassId,
      inviteSent,
      inviteStatus,
      inviteAt,
      rsvp,
      rsvpAt,
      passSent,
      passStatus,
      passAt,
      reminderSent,
      reminderStatus,
      reminderAt,
      checkedIn,
      checkedInAt,
      checkedInBy,
    });
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const processedGuests: Array<{ rowNum: number; name: string; phone: string; passId: string; guest: GuestRow }> = [];
  const now = nowUtcIso();

  const tx = db.transaction(() => {
    const existingAll = db.prepare('SELECT * FROM guests WHERE event_id = ?').all(event.id) as GuestRow[];
    const byNameAndPhone = new Map<string, GuestRow>();
    const byNameAndLast10 = new Map<string, GuestRow>();
    const byPassIdLower = new Map<string, GuestRow>();

    const indexGuest = (g: GuestRow) => {
      const nameLower = cleanGuestName(g.name).toLowerCase();
      byNameAndPhone.set(`${nameLower}|${g.phone}`, g);
      byNameAndLast10.set(`${nameLower}|${g.phone_last10}`, g);
      byPassIdLower.set(g.pass_id.toLowerCase(), g);
    };

    for (const g of existingAll) {
      indexGuest(g);
    }

    const insertStmt = db.prepare(
      `INSERT INTO guests
       (event_id, name, phone, phone_last10, pass_id, pass_attempt,
        rsvp, rsvp_at,
        invite_status, invite_at,
        pass_status, pass_at, pass_claimed_for_rsvp_at,
        reminder_status, reminder_at, reminder_count, reminder_1_at,
        checked_in_at, checked_in_by,
        needs_sheet_sync, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );

    const updateStmt = db.prepare(
      `UPDATE guests
       SET phone = ?,
           phone_last10 = ?,
           pass_id = ?,
           rsvp = ?,
           rsvp_at = ?,
           invite_status = ?,
           invite_at = ?,
           pass_status = ?,
           pass_at = ?,
           pass_claimed_for_rsvp_at = ?,
           reminder_status = ?,
           reminder_at = ?,
           reminder_count = ?,
           reminder_1_at = ?,
           checked_in_at = ?,
           checked_in_by = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ? AND event_id = ?`,
    );

    const getByIdStmt = db.prepare('SELECT * FROM guests WHERE id = ?');

    for (const row of validRows) {
      const nameLower = row.name.toLowerCase();
      const existing =
        byNameAndPhone.get(`${nameLower}|${row.phone}`) ??
        byNameAndLast10.get(`${nameLower}|${row.phoneLast10}`);

      const passOwner = byPassIdLower.get(row.passId.toLowerCase());
      if (passOwner && (!existing || passOwner.id !== existing.id)) {
        rejectedRows.push({
          rowNum: row.rowNum,
          rawName: row.name,
          rawPhone: row.phone,
          rawPassId: row.passId,
          reason: `Pass ID "${row.passId}" is already assigned to "${passOwner.name}" (${passOwner.phone})`,
        });
        skipped++;
        continue;
      }

      if (!existing) {
        const inviteStatus = row.inviteSent ? row.inviteStatus : 'not_invited';
        const inviteAt = row.inviteSent ? (row.inviteAt ?? now) : null;
        const passStatus = row.passSent ? row.passStatus : 'not_sent';
        const passAt = row.passSent ? (row.passAt ?? now) : null;
        const passClaimedForRsvpAt =
          row.rsvp === 'yes' && row.passSent ? (row.rsvpAt ?? passAt ?? now) : null;
        const reminderStatus = row.reminderSent ? row.reminderStatus : 'not_sent';
        const reminderAt = row.reminderSent ? (row.reminderAt ?? now) : null;
        const reminderCount = row.reminderSent ? 1 : 0;
        const reminder1At = row.reminderSent ? (row.reminderAt ?? now) : null;
        const checkedInAt = row.checkedIn ? (row.checkedInAt ?? now) : null;
        const checkedInBy = row.checkedIn ? row.checkedInBy : null;

        const info = insertStmt.run(
          event.id,
          row.name,
          row.phone,
          row.phoneLast10,
          row.passId,
          row.rsvp,
          row.rsvp ? (row.rsvpAt ?? null) : null,
          inviteStatus,
          inviteAt,
          passStatus,
          passAt,
          passClaimedForRsvpAt,
          reminderStatus,
          reminderAt,
          reminderCount,
          reminder1At,
          checkedInAt,
          checkedInBy,
          now,
          now,
        );

        const created = getByIdStmt.get(Number(info.lastInsertRowid)) as GuestRow;
        indexGuest(created);
        processedGuests.push({ rowNum: row.rowNum, name: created.name, phone: created.phone, passId: created.pass_id, guest: created });
        imported++;
        continue;
      }

      // Existing guest matched by (name, phone): merge chronologically without overwriting newer status with older status
      const keptPassId = row.passId;

      // 1. Invite
      let nextInviteStatus = existing.invite_status;
      let nextInviteAt = existing.invite_at;
      if (row.inviteSent) {
        const incomingAt = row.inviteAt ?? existing.invite_at ?? now;
        if (statusRank(row.inviteStatus) > statusRank(existing.invite_status)) {
          nextInviteStatus = row.inviteStatus;
        } else if (statusRank(existing.invite_status) >= 2) {
          nextInviteStatus = existing.invite_status;
        } else {
          nextInviteStatus = row.inviteStatus;
        }
        nextInviteAt = pickNewerIso(existing.invite_at, incomingAt);
      }

      // 2. RSVP
      let nextRsvp = existing.rsvp;
      let nextRsvpAt = existing.rsvp_at;
      if (row.rsvp) {
        if (!existing.rsvp) {
          nextRsvp = row.rsvp;
          nextRsvpAt = row.rsvpAt ?? existing.rsvp_at;
        } else if (isStrictlyNewerIso(row.rsvpAt, existing.rsvp_at)) {
          nextRsvp = row.rsvp;
          nextRsvpAt = row.rsvpAt;
        } else if (!existing.rsvp_at && row.rsvpAt && existing.rsvp === row.rsvp) {
          nextRsvpAt = row.rsvpAt;
        }
      }

      // 3. QR Pass
      let nextPassStatus = existing.pass_status;
      let nextPassAt = existing.pass_at;
      let nextPassClaimedAt = existing.pass_claimed_for_rsvp_at;
      if (row.passSent) {
        const incomingAt = row.passAt ?? existing.pass_at ?? now;
        if (statusRank(existing.pass_status) >= 2) {
          nextPassStatus = existing.pass_status;
          nextPassAt = pickNewerIso(existing.pass_at, incomingAt);
        } else {
          nextPassStatus = 'sent';
          nextPassAt = pickNewerIso(existing.pass_at, incomingAt);
        }
      }
      if (nextRsvp === 'yes' && statusRank(nextPassStatus) >= 2 && !nextPassClaimedAt) {
        nextPassClaimedAt = nextRsvpAt ?? nextPassAt ?? now;
      }

      // 4. Reminder
      let nextReminderStatus = existing.reminder_status;
      let nextReminderAt = existing.reminder_at;
      let nextReminderCount = existing.reminder_count || 0;
      let nextReminder1At = existing.reminder_1_at;
      if (row.reminderSent) {
        const incomingAt = row.reminderAt ?? existing.reminder_at ?? now;
        nextReminderStatus = statusRank(existing.reminder_status) >= 2 ? existing.reminder_status : 'sent';
        nextReminderAt = pickNewerIso(existing.reminder_at, incomingAt);
        nextReminderCount = Math.max(nextReminderCount, 1);
        nextReminder1At = existing.reminder_1_at
          ? pickNewerIso(existing.reminder_1_at, row.reminderAt)
          : (row.reminderAt ?? nextReminderAt ?? now);
      }

      // 5. Check-in
      let nextCheckedInAt = existing.checked_in_at;
      let nextCheckedInBy = existing.checked_in_by;
      if (row.checkedIn) {
        if (!existing.checked_in_at) {
          nextCheckedInAt = row.checkedInAt ?? now;
          nextCheckedInBy = row.checkedInBy;
        } else if (isStrictlyNewerIso(row.checkedInAt, existing.checked_in_at)) {
          nextCheckedInAt = row.checkedInAt;
          nextCheckedInBy = row.checkedInBy || existing.checked_in_by;
        } else if (!existing.checked_in_by && row.checkedInBy) {
          nextCheckedInBy = row.checkedInBy;
        }
      }

      if (existing.pass_id.toLowerCase() !== keptPassId.toLowerCase()) {
        byPassIdLower.delete(existing.pass_id.toLowerCase());
      }

      updateStmt.run(
        row.phone,
        row.phoneLast10,
        keptPassId,
        nextRsvp,
        nextRsvpAt,
        nextInviteStatus,
        nextInviteAt,
        nextPassStatus,
        nextPassAt,
        nextPassClaimedAt,
        nextReminderStatus,
        nextReminderAt,
        nextReminderCount,
        nextReminder1At,
        nextCheckedInAt,
        nextCheckedInBy,
        now,
        existing.id,
        event.id,
      );

      const refreshed = getByIdStmt.get(existing.id) as GuestRow;
      indexGuest(refreshed);

      const existingProcIdx = processedGuests.findIndex((p) => p.guest.id === refreshed.id);
      const entry = {
        rowNum: row.rowNum,
        name: refreshed.name,
        phone: refreshed.phone,
        passId: refreshed.pass_id,
        guest: refreshed,
      };
      if (existingProcIdx !== -1) {
        processedGuests[existingProcIdx] = entry;
      } else {
        processedGuests.push(entry);
      }
      updated++;
    }
  });

  tx.immediate();

  // Recompute Pass ID for every imported/updated guest and verify against the CSV file's Pass ID
  const prefix = event.pass_prefix || 'SSO';
  let passIdMatched = 0;
  const passIdMismatches: PassIdMismatchItem[] = [];

  for (const item of processedGuests) {
    const expectedPassId = computePassId(options.passIdSecret, prefix, item.name, item.phone, 0);
    if (expectedPassId === item.passId) {
      passIdMatched++;
    } else {
      passIdMismatches.push({
        rowNum: item.rowNum,
        name: item.name,
        phone: item.phone,
        filePassId: item.passId,
        expectedPassId,
      });
    }
  }

  let invitesSent = 0;
  let saidYes = 0;
  let saidNo = 0;
  let qrPassesSent = 0;
  let remindersSent = 0;
  let checkedIn = 0;

  for (const item of processedGuests) {
    const g = item.guest;
    if (statusRank(g.invite_status) >= 2) invitesSent++;
    if (g.rsvp === 'yes') saidYes++;
    if (g.rsvp === 'no') saidNo++;
    if (statusRank(g.pass_status) >= 2) qrPassesSent++;
    if (statusRank(g.reminder_status) >= 2 || (g.reminder_count || 0) > 0) remindersSent++;
    if (g.checked_in_at) checkedIn++;
  }

  logActivity(
    db,
    event.id,
    options.actor,
    'previous_tool_import',
    `Imported from previous tool: ${imported} created, ${updated} updated, ${invitesSent} invites sent, ${saidYes} Yes, ${saidNo} No, ${qrPassesSent} QR passes sent, ${checkedIn} checked in. Pass ID verification: ${passIdMatched}/${processedGuests.length} matched.`,
  );

  return {
    totalRows: totalDataRows,
    imported,
    updated,
    skipped,
    rejectedCount: rejectedRows.length,
    invitesSent,
    saidYes,
    saidNo,
    qrPassesSent,
    remindersSent,
    checkedIn,
    passIdTotal: processedGuests.length,
    passIdMatched,
    passIdMismatchCount: passIdMismatches.length,
    passIdMismatches,
    rejectedRows,
  };
}

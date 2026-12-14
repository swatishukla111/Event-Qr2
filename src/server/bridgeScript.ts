import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import {
  generateUniquePassIdForEvent,
  isGuestDeletedTombstone,
  logActivity,
  notifyCloudDirty,
  type EventRow,
  type GuestRow,
} from './db.ts';
import { cleanGuestName, cleanPhoneNumber } from './domain.ts';
import {
  formatCheckinWelcomeCell,
  formatInviteRsvpCell,
  formatInviteSentCell,
  formatQrSentCell,
  formatReminderCell,
  formatThankyouCell,
  isGuestCompletelyUntouched,
} from './sheets.ts';
import { formatIst, nowUtcIso } from './time.ts';

export interface SignedCheckinNote {
  action: 'checkin_tick';
  eventSlug: string;
  passId: string;
  name: string;
  checkedInAt: string;
  checkedInIst: string;
  checkedInBy: string;
  ts: number;
  sig: string;
}

/**
 * Signs a single Pass ID check-in event so the door scanner phone can forward it
 * directly to the Google Apps Script Web App without granting full edit access.
 */
export function signCheckinNote(
  bridgeToken: string,
  payload: {
    eventSlug: string;
    passId: string;
    name: string;
    checkedInAt: string;
    checkedInIst: string;
    checkedInBy: string;
  },
): SignedCheckinNote {
  const ts = Math.floor(Date.now() / 1000);
  const canonical = `${payload.eventSlug}|${payload.passId}|${payload.checkedInAt}|${payload.checkedInBy}|${ts}`;
  const sig = crypto.createHmac('sha256', bridgeToken).update(canonical, 'utf8').digest('hex');
  return {
    action: 'checkin_tick',
    eventSlug: payload.eventSlug,
    passId: payload.passId,
    name: payload.name,
    checkedInAt: payload.checkedInAt,
    checkedInIst: payload.checkedInIst,
    checkedInBy: payload.checkedInBy,
    ts,
    sig,
  };
}

export interface BridgeSyncRowInput {
  rowIndex?: number;
  name?: string;
  phone?: string;
  rsvp?: string;
  qrSent?: string;
  passId?: string;
  remarks?: string;
  inviteSent?: string;
}

export interface BridgeReplyNoteInput {
  phone?: string;
  rsvp?: 'yes' | 'no' | string;
  rsvpAt?: string;
  qrSentAt?: string;
  note?: string;
}

export interface BridgeSyncResult {
  imported: number;
  repliesCollected: number;
  removedUntouched: number;
  skippedDeleted: number;
  updates: Array<{
    passId: string;
    name: string;
    phone: string;
    inviteRsvp: string;
    qrSent: string;
    checkedIn: boolean;
    checkInTime: string;
    checkedInBy: string;
    reminderSent: string;
    remarks: string;
    checkinWelcome: string;
    thankyouSent: string;
    inviteSent: string;
  }>;
  deletedKeys: Array<{ nameLower: string; phoneLast10: string; passId: string }>;
  syncedAtIst: string;
}

/**
 * Core logic for POST /api/bridge/sync (Flow 1 + Flow 2 + Flow 3 reply notes + safety rules).
 */
export function processBridgeSync(
  db: Database.Database,
  event: EventRow,
  passIdSecret: string,
  input: {
    rows?: BridgeSyncRowInput[];
    replyNotes?: BridgeReplyNoteInput[];
    fullSnapshot?: boolean;
    dirtyOnly?: boolean;
  },
): BridgeSyncResult {
  const now = nowUtcIso();
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const replyNotes = Array.isArray(input.replyNotes) ? input.replyNotes : [];

  let imported = 0;
  let repliesCollected = 0;
  let removedUntouched = 0;
  let skippedDeleted = 0;

  const existingGuests = db.prepare('SELECT * FROM guests WHERE event_id = ?').all(event.id) as GuestRow[];
  const byKey = new Map<string, GuestRow>();
  const byPassId = new Map<string, GuestRow>();
  const byPassIdLower = new Map<string, GuestRow>();
  const byPhone10 = new Map<string, GuestRow[]>();
  for (const g of existingGuests) {
    byKey.set(`${g.name.trim().toLowerCase()}|${g.phone_last10}`, g);
    byPassId.set(g.pass_id, g);
    byPassIdLower.set(g.pass_id.toLowerCase(), g);
    const list = byPhone10.get(g.phone_last10) ?? [];
    list.push(g);
    byPhone10.set(g.phone_last10, list);
  }

  const seenKeys = new Set<string>();

  const tx = db.transaction(() => {
    // Flow 1: sheet -> tool (new doctors)
    for (const r of rows) {
      const name = cleanGuestName(String(r.name ?? ''));
      const rawPhone = String(r.phone ?? '').trim();
      if (!name || !rawPhone) continue;

      const cleaned = cleanPhoneNumber(rawPhone);
      if (!cleaned.ok) continue;

      const key = `${name.toLowerCase()}|${cleaned.last10}`;
      seenKeys.add(key);

      const phoneHits = byPhone10.get(cleaned.last10) ?? [];
      const existing =
        byKey.get(key) ||
        (r.passId ? byPassId.get(String(r.passId).trim()) : undefined) ||
        (phoneHits.length === 1 ? phoneHits[0] : undefined);
      if (existing) {
        seenKeys.add(`${existing.name.trim().toLowerCase()}|${existing.phone_last10}`);
        if ((r.rowIndex && existing.sheet_row_index !== r.rowIndex) || existing.sheet_excluded !== 0) {
          db.prepare('UPDATE guests SET sheet_row_index = ?, sheet_excluded = 0 WHERE id = ?').run(
            r.rowIndex ?? existing.sheet_row_index,
            existing.id,
          );
        }
        // Safety rule: old Yes/No sitting in a row before an invite was sent is ignored/wiped
        if (existing.invite_status === 'not_invited' && existing.rsvp === '' && r.rsvp && r.rsvp.trim() !== '') {
          db.prepare('UPDATE guests SET needs_sheet_sync = 1 WHERE id = ?').run(existing.id);
        }
        continue;
      }

      // Safety rule: doctors deleted in the tool are remembered and never re-imported
      if (isGuestDeletedTombstone(db, event.id, name, cleaned.last10)) {
        skippedDeleted++;
        continue;
      }

      const sheetPassId = String(r.passId ?? '').trim();
      let passId = '';
      let attempt = 0;
      if (/^[A-Za-z0-9_-]{4,32}$/.test(sheetPassId) && !byPassIdLower.has(sheetPassId.toLowerCase())) {
        passId = sheetPassId;
      } else {
        const alloc = generateUniquePassIdForEvent(
          db,
          passIdSecret,
          event.id,
          event.pass_prefix,
          name,
          cleaned.phone,
        );
        passId = alloc.passId;
        attempt = alloc.attempt;
      }

      // Safety rule: adding a row in the sheet creates a Pass ID only; NEVER sends messages and ignores any stale RSVP
      const info = db
        .prepare(
          `INSERT INTO guests
           (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, sheet_row_index, needs_sheet_sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          event.id,
          name,
          cleaned.phone,
          cleaned.last10,
          passId,
          attempt,
          String(r.remarks ?? '').trim(),
          r.rowIndex ?? null,
          now,
          now,
        );

      const inserted = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(info.lastInsertRowid)) as GuestRow;
      byKey.set(key, inserted);
      byPassId.set(inserted.pass_id, inserted);
      byPassIdLower.set(inserted.pass_id.toLowerCase(), inserted);
      const list = byPhone10.get(inserted.phone_last10) ?? [];
      list.push(inserted);
      byPhone10.set(inserted.phone_last10, list);
      imported++;
    }

    // Flow 3 reply notes collected from Apps Script (sent while laptop was off)
    for (const note of replyNotes) {
      const cleaned = cleanPhoneNumber(String(note.phone ?? ''));
      const intent = String(note.rsvp ?? '').toLowerCase().trim();
      if (!cleaned.ok || (intent !== 'yes' && intent !== 'no')) continue;
      const matches = byPhone10.get(cleaned.last10) ?? [];
      if (matches.length !== 1) continue;
      const g = matches[0];
      const rsvpAt = note.rsvpAt && !Number.isNaN(Date.parse(note.rsvpAt)) ? note.rsvpAt : now;
      const qrSentAt = note.qrSentAt && !Number.isNaN(Date.parse(note.qrSentAt)) ? note.qrSentAt : null;

      if (intent === 'yes' && qrSentAt && g.pass_status === 'not_sent') {
        db.prepare(
          `UPDATE guests
           SET rsvp = 'yes', rsvp_at = ?, pass_status = 'sent', pass_at = ?, pass_claimed_for_rsvp_at = ?, needs_sheet_sync = 0, updated_at = ?
           WHERE id = ?`,
        ).run(rsvpAt, qrSentAt, rsvpAt, now, g.id);
      } else {
        db.prepare(
          `UPDATE guests
           SET rsvp = ?, rsvp_at = COALESCE(rsvp_at, ?), needs_sheet_sync = 1, updated_at = ?
           WHERE id = ?`,
        ).run(intent, rsvpAt, now, g.id);
      }
      repliesCollected++;
    }

    // Safety rule: row removed from sheet removes guest from tool if untouched,
    // or marks sheet_excluded = 1 so active/invited guests are not re-appended back into the sheet.
    if (input.fullSnapshot) {
      const lastSyncIso = event.sheet_last_sync_at || '';
      const sheetHasExistingRows = seenKeys.size > 0;
      for (const g of existingGuests) {
        const key = `${g.name.trim().toLowerCase()}|${g.phone_last10}`;
        if (seenKeys.has(key) || g.sheet_excluded === 1) continue;
        const wasInSheet =
          g.sheet_row_index != null ||
          (Boolean(lastSyncIso) && g.created_at <= lastSyncIso && sheetHasExistingRows);
        if (!wasInSheet) continue;

        if (isGuestCompletelyUntouched(g)) {
          db.prepare('DELETE FROM guests WHERE id = ? AND event_id = ?').run(g.id, event.id);
          removedUntouched++;
        } else {
          db.prepare('UPDATE guests SET sheet_excluded = 1, sheet_row_index = NULL, needs_sheet_sync = 0 WHERE id = ?').run(
            g.id,
          );
        }
      }
    }
  });

  tx();

  // Flow 2: tool -> sheet updates (dirty-only by default for 20k+ performance)
  const latestGuests = (
    input.dirtyOnly
      ? db.prepare('SELECT * FROM guests WHERE event_id = ? AND sheet_excluded = 0 AND needs_sheet_sync = 1 ORDER BY id ASC LIMIT 500').all(event.id)
      : db.prepare('SELECT * FROM guests WHERE event_id = ? AND sheet_excluded = 0 ORDER BY id ASC LIMIT 5000').all(event.id)
  ) as GuestRow[];

  const updates = latestGuests.map((g) => ({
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

  if (latestGuests.length > 0) {
    const ids = latestGuests.map((g) => g.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`UPDATE guests SET needs_sheet_sync = 0 WHERE id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM sheet_write_queue WHERE event_id = ? AND guest_id IN (${placeholders})`).run(event.id, ...ids);
  }

  db.prepare(
    'UPDATE events SET sheet_last_sync_at = ?, sheet_last_error = ?, sheet_permission_lost = 0, updated_at = ? WHERE id = ?',
  ).run(now, '', now, event.id);
  notifyCloudDirty(db);

  if (imported > 0 || repliesCollected > 0 || removedUntouched > 0) {
    logActivity(
      db,
      event.id,
      'apps_script_bridge',
      'bridge_sync',
      `Bridge sync: ${imported} imported, ${repliesCollected} replies collected, ${removedUntouched} untouched removed, ${skippedDeleted} deleted skipped.`,
    );
  }

  const tombstones = db
    .prepare('SELECT name_lower, phone_last10, pass_id FROM deleted_guests WHERE event_id = ? ORDER BY id DESC LIMIT 1000')
    .all(event.id) as Array<{ name_lower: string; phone_last10: string; pass_id: string }>;

  return {
    imported,
    repliesCollected,
    removedUntouched,
    skippedDeleted,
    updates,
    deletedKeys: tombstones.map((t) => ({
      nameLower: t.name_lower,
      phoneLast10: t.phone_last10,
      passId: t.pass_id,
    })),
    syncedAtIst: formatIst(now),
  };
}

/**
 * Generates the ready-to-paste Google Apps Script (Code.gs) implementing all 4 flows + safety rules
 * on the exact "qr_invite" tab and 13 columns.
 */
export function generateAppsScriptCode(event: EventRow, appBaseUrl: string): string {
  const safeBase = appBaseUrl.replace(/\/+$/, '');
  const yesPhrases = event.yes_phrases_json || '["yes"]';
  const noPhrases = event.no_phrases_json || '["no"]';
  const templatePass = event.template_pass || 'sso_andheri_pass_attendance_confirm_v3';
  const templateLang = event.template_language || 'en';
  const tabName = event.sheet_tab?.trim() || 'qr_invite';

  return `/**
 * SSO Events — Google Apps Script Bridge (Tab: "${tabName}")
 * Supports all 4 flows + Safety Rules (works even with laptop off!):
 *
 * Flow 1: sheet -> tool (new doctors create Pass IDs; sending NEVER starts from sheet)
 * Flow 2: tool -> sheet (updates Pass ID, RSVP, QR sent, Reminder Sent, Check-in)
 * Flow 3: Tubelight WhatsApp reply -> sheet (button tap Yes/No, sends QR pass if empty + 5-min marker)
 * Flow 4: Scanner phone -> sheet (verifies signed note, skips script lock, ticks one row only)
 *
 * SETUP:
 * 1. Open your Google Sheet -> Extensions -> Apps Script -> paste this file as Code.gs.
 * 2. In Project Settings -> Script Properties, add:
 *    - BRIDGE_TOKEN = ${event.bridge_token}
 *    - WEBHOOK_SECRET = (choose any long random string, add ?token=<WEBHOOK_SECRET> to Tubelight webhook URL)
 *    - TUBELIGHT_USERNAME = <your Tubelight username>
 *    - TUBELIGHT_PASSWORD = <your Tubelight password>
 * 3. Deploy -> New deployment -> Web app (Execute as: Me, Who has access: Anyone).
 *    Copy the Web App URL back into SSO Events -> Settings -> Apps Script Web App URL.
 * 4. Add a Time-driven Trigger for syncWithTool -> Every minute (runs Flows 1 & 2 automatically).
 */

const CONFIG = {
  TAB_NAME: ${JSON.stringify(tabName)},
  EVENT_SLUG: ${JSON.stringify(event.slug)},
  APP_URL: ${JSON.stringify(safeBase)},
  SYNC_URL: ${JSON.stringify(`${safeBase}/api/bridge/${event.slug}/sync`)},
  TEMPLATE_PASS: ${JSON.stringify(templatePass)},
  TEMPLATE_LANG: ${JSON.stringify(templateLang)},
  PASS_BODY_VARS: ${JSON.stringify(event.template_pass_body_vars || 'guest_name')},
  YES_PHRASES: ${yesPhrases},
  NO_PHRASES: ${noPhrases},
};

const COL = {
  NAME: 0,
  PHONE: 1,
  RSVP: 2,
  QR_SENT: 3,
  PASS_ID: 4,
  CHECKED_IN: 5,
  CHECKIN_TIME: 6,
  CHECKED_IN_BY: 7,
  REMINDER_SENT: 8,
  REMARKS: 9,
  CHECKIN_WELCOME: 10,
  THANKYOU_SENT: 11,
  INVITE_SENT: 12,
};

function ensureHeaders_(sh) {
  const expected = ['Check-in Welcome', 'Thank-you Sent', 'Invite Sent'];
  const lastCol = Math.max(10, sh.getLastColumn());
  const hdrs = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  if (String(hdrs[COL.CHECKIN_WELCOME] || '').trim() !== expected[0]) {
    sh.getRange(1, COL.CHECKIN_WELCOME + 1).setValue(expected[0]);
  }
  if (String(hdrs[COL.THANKYOU_SENT] || '').trim() !== expected[1]) {
    sh.getRange(1, COL.THANKYOU_SENT + 1).setValue(expected[1]);
  }
  if (String(hdrs[COL.INVITE_SENT] || '').trim() !== expected[2]) {
    sh.getRange(1, COL.INVITE_SENT + 1).setValue(expected[2]);
  }
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(CONFIG.TAB_NAME);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.TAB_NAME);
    sh.appendRow([
      'Name', 'Phone Number', 'Invite status (RSVP)', 'QR sent',
      'Pass ID', 'Checked in', 'Check-in time', 'Checked in by',
      'Reminder Sent', 'Remarks', 'Check-in Welcome', 'Thank-you Sent', 'Invite Sent'
    ]);
  } else if (sh.getLastRow() >= 1) {
    ensureHeaders_(sh);
  }
  return sh;
}

function normPhone10_(val) {
  const d = String(val || '').replace(/\\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
}

function formatIstNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, HH:mm');
}

function prop_(k) {
  return PropertiesService.getScriptProperties().getProperty(k) || '';
}

// ---------- FLOW 1 & FLOW 2: Regular Sync (Sheet <-> Tool) ----------
function syncWithTool() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return; // One writer at a time
  try {
    const sh = getSheet_();
    const values = sh.getDataRange().getValues();
    if (values.length === 0) return;

    const props = PropertiesService.getScriptProperties();
    const pendingRepliesJson = props.getProperty('PENDING_REPLY_NOTES') || '[]';
    const pendingReplies = JSON.parse(pendingRepliesJson);

    const rows = [];
    const keyToRowNum = {};
    const passToRowNum = {};
    for (let i = 1; i < values.length; i++) {
      const r = values[i];
      const name = String(r[COL.NAME] || '').trim();
      const phone = String(r[COL.PHONE] || '').trim();
      if (!name && !phone) continue;
      const p10 = normPhone10_(phone);
      const pid = String(r[COL.PASS_ID] || '').trim();
      rows.push({
        rowIndex: i + 1,
        name: name,
        phone: phone,
        rsvp: String(r[COL.RSVP] || '').trim(),
        qrSent: String(r[COL.QR_SENT] || '').trim(),
        passId: pid,
        remarks: String(r[COL.REMARKS] || '').trim(),
        inviteSent: String(r[COL.INVITE_SENT] || '').trim(),
      });
      if (p10) keyToRowNum[name.toLowerCase() + '|' + p10] = i + 1;
      if (pid) passToRowNum[pid] = i + 1;
    }

    const res = UrlFetchApp.fetch(CONFIG.SYNC_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Bridge-Token': prop_('BRIDGE_TOKEN') },
      payload: JSON.stringify({
        rows: rows,
        replyNotes: pendingReplies,
        fullSnapshot: true,
        dirtyOnly: false,
      }),
      muteHttpExceptions: true,
    });

    if (res.getResponseCode() !== 200) return;
    const data = JSON.parse(res.getContentText());

    // Clear collected Flow 3 reply notes once acknowledged by tool
    if (pendingReplies.length > 0) {
      props.setProperty('PENDING_REPLY_NOTES', '[]');
    }

    const deletedSet = {};
    (data.deletedKeys || []).forEach(function (d) {
      deletedSet[d.nameLower + '|' + d.phoneLast10] = true;
    });

    const toAppend = [];
    (data.updates || []).forEach(function (u) {
      const p10 = normPhone10_(u.phone);
      const key = u.name.trim().toLowerCase() + '|' + p10;
      if (deletedSet[key]) return;
      const rowNum = (u.passId && passToRowNum[u.passId]) || keyToRowNum[key];
      if (rowNum) {
        writeMonotonicRowCells_(sh, rowNum, values[rowNum - 1] || [], u);
      } else {
        toAppend.push([
          u.name, u.phone, u.inviteRsvp, u.qrSent, u.passId,
          u.checkedIn, u.checkInTime, u.checkedInBy, u.reminderSent, u.remarks || '',
          u.checkinWelcome || '', u.thankyouSent || '', u.inviteSent || ''
        ]);
      }
    });

    if (toAppend.length > 0) {
      sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, 13).setValues(toAppend);
    }
  } finally {
    lock.releaseLock();
  }
}

function rsvpRank_(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s || s === 'not_invited' || s === 'not invited') return 0;
  if (s === 'failed') return 1;
  if (s === 'practice') return 2;
  if (s === 'sent') return 3;
  if (s === 'delivered') return 4;
  if (s === 'read') return 5;
  if (s === 'yes' || s === 'no' || s === 'y' || s === 'n') return 6;
  return 2;
}

function sentRank_(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s || s === 'no' || s === 'not sent' || s === 'not_sent' || s === 'false' || s === '-') return 0;
  if (s === 'failed') return 1;
  if (s.indexOf('practice') === 0) return 2;
  return 3;
}

function pickMonotonicStatus_(curVal, nextVal) {
  const cur = String(curVal || '').trim();
  const next = String(nextVal || '').trim();
  if (cur === next) return curVal;
  return sentRank_(next) >= sentRank_(cur) ? nextVal : curVal;
}

function pickMonotonicReminder_(curVal, nextVal) {
  const cur = String(curVal || '').trim();
  const next = String(nextVal || '').trim();
  if (!next && cur) return curVal;
  const wc = function (v) {
    const m = v.match(/#\\d+/g);
    return m ? m.length : (sentRank_(v) >= 2 ? 1 : 0);
  };
  return wc(next) >= wc(cur) ? nextVal : curVal;
}

function writeMonotonicRowCells_(sh, rowNum, curRow, u) {
  const curRsvp = curRow[COL.RSVP] || '';
  const nextRsvp = rsvpRank_(u.inviteRsvp) >= rsvpRank_(curRsvp) ? u.inviteRsvp : curRsvp;
  const nextQr = pickMonotonicStatus_(curRow[COL.QR_SENT], u.qrSent);
  const nextPass = String(u.passId || '').trim() || String(curRow[COL.PASS_ID] || '');
  const curCheckedIn = curRow[COL.CHECKED_IN] === true || String(curRow[COL.CHECKED_IN] || '').toLowerCase() === 'true';
  const nextCheckedIn = Boolean(curCheckedIn || u.checkedIn);
  const nextCheckinTime = curCheckedIn && !u.checkedIn ? curRow[COL.CHECKIN_TIME] : (u.checkInTime || curRow[COL.CHECKIN_TIME] || '');
  const nextCheckedInBy = curCheckedIn && !u.checkedIn ? curRow[COL.CHECKED_IN_BY] : (u.checkedInBy || curRow[COL.CHECKED_IN_BY] || '');
  const nextReminder = pickMonotonicReminder_(curRow[COL.REMINDER_SENT], u.reminderSent);
  const nextCw = pickMonotonicStatus_(curRow[COL.CHECKIN_WELCOME], u.checkinWelcome || '');
  const nextTy = pickMonotonicStatus_(curRow[COL.THANKYOU_SENT], u.thankyouSent || '');
  const nextInv = pickMonotonicStatus_(curRow[COL.INVITE_SENT], u.inviteSent || '');

  sh.getRange(rowNum, COL.RSVP + 1, 1, 7).setValues([[
    nextRsvp,
    nextQr,
    nextPass,
    nextCheckedIn,
    nextCheckinTime,
    nextCheckedInBy,
    nextReminder
  ]]);
  sh.getRange(rowNum, COL.CHECKIN_WELCOME + 1, 1, 3).setValues([[
    nextCw,
    nextTy,
    nextInv
  ]]);
}

function handleToolSyncPush_(body) {
  const token = String(body.bridgeToken || '').trim();
  if (!token || token !== prop_('BRIDGE_TOKEN')) {
    return jsonOut_({ ok: false, error: 'Forbidden' });
  }
  const updates = Array.isArray(body.updates) ? body.updates : [];
  if (updates.length === 0) return jsonOut_({ ok: true, updated: 0 });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return jsonOut_({ ok: false, busy: true });
  try {
    const sh = getSheet_();
    const values = sh.getDataRange().getValues();
    const keyToRowNum = {};
    const passToRowNum = {};
    const phoneToRowNum = {};
    for (let i = 1; i < values.length; i++) {
      const r = values[i];
      const n = String(r[COL.NAME] || '').trim().toLowerCase();
      const p10 = normPhone10_(r[COL.PHONE]);
      const pid = String(r[COL.PASS_ID] || '').trim();
      if (n && p10) keyToRowNum[n + '|' + p10] = i + 1;
      if (pid) passToRowNum[pid] = i + 1;
      if (p10) phoneToRowNum[p10] = phoneToRowNum[p10] ? -1 : i + 1;
    }

    const toAppend = [];
    let updatedCount = 0;
    updates.forEach(function (u) {
      const p10 = normPhone10_(u.phone);
      const key = String(u.name || '').trim().toLowerCase() + '|' + p10;
      const uniquePhoneRow = phoneToRowNum[p10] > 0 ? phoneToRowNum[p10] : 0;
      const rowNum = (u.passId && passToRowNum[u.passId]) || keyToRowNum[key] || uniquePhoneRow;
      if (rowNum) {
        writeMonotonicRowCells_(sh, rowNum, values[rowNum - 1] || [], u);
        updatedCount++;
      } else {
        toAppend.push([
          u.name, u.phone, u.inviteRsvp, u.qrSent, u.passId,
          u.checkedIn, u.checkInTime, u.checkedInBy, u.reminderSent, u.remarks || '',
          u.checkinWelcome || '', u.thankyouSent || '', u.inviteSent || ''
        ]);
      }
    });

    if (toAppend.length > 0) {
      sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, 13).setValues(toAppend);
    }
    return jsonOut_({ ok: true, updated: updatedCount, appended: toAppend.length });
  } finally {
    lock.releaseLock();
  }
}

// ---------- FLOW 3 (Tubelight Reply) & FLOW 4 (Signed Check-in Note) ----------
function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonOut_({ ok: false, error: 'Invalid JSON' });
  }

  // FLOW 2 Immediate Push from SSO Events tool
  if (body.action === 'sync_updates') {
    return handleToolSyncPush_(body);
  }

  // FLOW 4: Signed check-in tick from scanner phone (SKIPS script lock because each touches only 1 row!)
  if (body.action === 'checkin_tick') {
    return handleSignedCheckInTick_(body);
  }

  // FLOW 3: Tubelight WhatsApp webhook (requires secret token)
  const providedToken = (e.parameter && e.parameter.token) || body.token || '';
  if (!providedToken || providedToken !== prop_('WEBHOOK_SECRET')) {
    return jsonOut_({ ok: false, error: 'Forbidden' });
  }

  const parsed = extractReplyAndPhone_(body);
  const intent = matchButtonTap_(parsed.texts);
  if (!intent || !parsed.phone10) {
    // Only the two button taps count. Anything else is dropped.
    return jsonOut_({ ok: true, ignored: true });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return jsonOut_({ ok: false, busy: true });
  try {
    const sh = getSheet_();
    const values = sh.getDataRange().getValues();
    let hitRow = -1;
    for (let i = 1; i < values.length; i++) {
      if (normPhone10_(values[i][COL.PHONE]) === parsed.phone10) {
        if (hitRow !== -1) return jsonOut_({ ok: true, ambiguous: true });
        hitRow = i + 1;
      }
    }
    if (hitRow === -1) return jsonOut_({ ok: true, unmatched: true });

    const row = values[hitRow - 1];
    const guestName = String(row[COL.NAME] || '').trim();
    const fullPhone = String(row[COL.PHONE] || '').replace(/\\D/g, '');
    const passId = String(row[COL.PASS_ID] || '').trim();
    const qrSentVal = String(row[COL.QR_SENT] || '').trim();
    const rsvpIso = new Date().toISOString();

    sh.getRange(hitRow, COL.RSVP + 1).setValue(intent === 'yes' ? 'Yes' : 'No');

    let qrSentIso = '';
    if (intent === 'yes' && passId && !qrSentVal) {
      // No double pass: 5-minute cache marker
      const cache = CacheService.getScriptCache();
      const markerKey = 'qr_lock_' + parsed.phone10;
      if (!cache.get(markerKey)) {
        cache.put(markerKey, '1', 300); // 5 minutes
        const sentOk = sendPassViaTubelight_(fullPhone, guestName, passId);
        if (sentOk) {
          qrSentIso = new Date().toISOString();
          sh.getRange(hitRow, COL.QR_SENT + 1).setValue(formatIstNow_());
        } else {
          cache.remove(markerKey);
        }
      }
    }

    // Store short reply note so Flow 1/2 sync keeps the tool in agreement
    const props = PropertiesService.getScriptProperties();
    const notes = JSON.parse(props.getProperty('PENDING_REPLY_NOTES') || '[]');
    notes.push({ phone: fullPhone, rsvp: intent, rsvpAt: rsvpIso, qrSentAt: qrSentIso });
    props.setProperty('PENDING_REPLY_NOTES', JSON.stringify(notes.slice(-200)));

    return jsonOut_({ ok: true, rsvp: intent, qrSent: Boolean(qrSentIso) });
  } finally {
    lock.releaseLock();
  }
}

function handleSignedCheckInTick_(note) {
  const secret = prop_('BRIDGE_TOKEN');
  if (!secret || !note.passId || !note.sig || !note.ts) {
    return jsonOut_({ ok: false, error: 'Missing signature' });
  }
  const canonical = [note.eventSlug, note.passId, note.checkedInAt, note.checkedInBy, note.ts].join('|');
  const sigBytes = Utilities.computeHmacSha256Signature(canonical, secret);
  const expected = sigBytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  if (expected !== note.sig) {
    return jsonOut_({ ok: false, error: 'Invalid signature' });
  }

  // No script lock here — touches ONLY this single guest row
  const sh = getSheet_();
  const passIds = sh.getRange(2, COL.PASS_ID + 1, Math.max(1, sh.getLastRow() - 1), 1).getValues();
  for (let i = 0; i < passIds.length; i++) {
    if (String(passIds[i][0] || '').trim() === note.passId) {
      const targetRow = i + 2;
      sh.getRange(targetRow, COL.CHECKED_IN + 1, 1, 3).setValues([[
        true,
        note.checkedInIst || formatIstNow_(),
        note.checkedInBy || 'Door staff',
      ]]);
      return jsonOut_({ ok: true, row: targetRow });
    }
  }
  return jsonOut_({ ok: false, error: 'Pass ID not found in sheet' });
}

function sendPassViaTubelight_(toPhone, guestName, passId) {
  const u = prop_('TUBELIGHT_USERNAME');
  const p = prop_('TUBELIGHT_PASSWORD');
  if (!u || !p) return false;
  const loginRes = UrlFetchApp.fetch('https://portal.tubelightcommunications.com/api/authentication/login', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ username: u, password: p, validityTime: 120 }),
    muteHttpExceptions: true,
  });
  if (loginRes.getResponseCode() !== 200) return false;
  const loginJson = JSON.parse(loginRes.getContentText());
  const token = loginJson.accessToken || loginJson.access_token || loginJson.token || '';
  if (!token) return false;

  const passUrl = CONFIG.APP_URL + '/pass/' + encodeURIComponent(passId) + '.png?v=' + Math.floor(Date.now() / 1000);
  const bodyParams = CONFIG.PASS_BODY_VARS === 'none' ? [] : [guestName];
  const phoneNormalized = toPhone.length === 10 ? '91' + toPhone : toPhone;

  const sendRes = UrlFetchApp.fetch('https://portal.tubelightcommunications.com/whatsapp/api/v1/bulk/send', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({
      to: [phoneNormalized],
      message: {
        template_name: CONFIG.TEMPLATE_PASS,
        language: CONFIG.TEMPLATE_LANG,
        type: 'template',
        body_params: bodyParams,
        header_params: [passUrl],
      },
    }),
    muteHttpExceptions: true,
  });
  return sendRes.getResponseCode() >= 200 && sendRes.getResponseCode() < 300;
}

function matchButtonTap_(texts) {
  const yesSet = CONFIG.YES_PHRASES.map(function (s) { return s.toLowerCase().trim().replace(/\\s+/g, ' '); });
  const noSet = CONFIG.NO_PHRASES.map(function (s) { return s.toLowerCase().trim().replace(/\\s+/g, ' '); });
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] || '').toLowerCase().trim().replace(/\\s+/g, ' ');
    if (yesSet.indexOf(t) !== -1) return 'yes';
    if (noSet.indexOf(t) !== -1) return 'no';
  }
  return null;
}

function extractReplyAndPhone_(payload) {
  const texts = [];
  let phone10 = '';
  const walk = function (node, key, depth) {
    if (node == null || depth > 12) return;
    const k = String(key || '').toLowerCase();
    if (typeof node === 'string' || typeof node === 'number') {
      if (!phone10 && ['from', 'sender', 'phone', 'mobile', 'wa_id', 'msisdn', 'contact_number'].indexOf(k) !== -1) {
        const p = normPhone10_(node);
        if (p) phone10 = p;
      }
      if (['text', 'body', 'button_text', 'buttontext', 'payload', 'title', 'reply', 'answer'].indexOf(k) !== -1) {
        texts.push(String(node));
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(function (item) { walk(item, key, depth + 1); });
      return;
    }
    if (typeof node === 'object') {
      Object.keys(node).forEach(function (prop) { walk(node[prop], prop, depth + 1); });
    }
  };
  walk(payload, '', 0);
  return { texts: texts, phone10: phone10 };
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
`;
}

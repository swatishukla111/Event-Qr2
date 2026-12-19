import crypto from 'node:crypto';
import http from 'node:http';
import ExcelJS from 'exceljs';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { registerAppRoutes, reminder4AudienceWhere } from '../src/server/routes.ts';
import { cleanTemplateParam } from '../src/server/tubelight.ts';
import {
  checkPinRateLimit,
  clearPinAttempts,
  createStaffSession,
  hashStaffToken,
  recordFailedPinAttempt,
} from '../src/server/auth.ts';
import {
  generateAppsScriptCode,
  processBridgeSync,
  signCheckinNote,
} from '../src/server/bridgeScript.ts';
import {
  attachCloudBackupAdapter,
  flushCloudBackup,
  restoreCloudOnStartup,
  type CloudBackupAdapter,
  type CloudBackupPayload,
} from '../src/server/cloudBackup.ts';
import {
  DEFAULT_SCANNER_PIN,
  claimCheckinMsgForGuest,
  claimPassForYes,
  createDatabase,
  ensureDefaultEvent,
  generateUniquePassIdForEvent,
  getDefaultEventPayload,
  getEnvSecretStrict,
  isGuestDeletedTombstone,
  performAtomicCheckIn,
  rememberDeletedGuest,
  type EventRow,
  type GuestRow,
} from '../src/server/db.ts';
import {
  DEFAULT_NO_PHRASES,
  DEFAULT_PASS_LAYOUT,
  DEFAULT_YES_PHRASES,
  PASS_ALPHABET,
  cleanGuestName,
  cleanPhoneNumber,
  computePassId,
  explainWhatsAppError,
  extractWebhookSignals,
  matchReplyIntent,
  normalizeScannedPassId,
} from '../src/server/domain.ts';
import { renderPassPngBuffer } from '../src/server/passRenderer.ts';
import {
  enqueueSheetWrite,
  extractSpreadsheetId,
  formatInviteSentCell,
  processSheetWriteQueueForEvent,
  pushUpdatesToAppsScript,
  syncGoogleSheetForEvent,
  getEventSheetStatus,
  clearInMemorySheetsToken,
  getInMemorySheetsToken,
  refreshServerSheetsAccess,
} from '../src/server/sheets.ts';
import { processAutoThankyou } from '../src/server/workers.ts';
import { buildWorkspaceBackupSnapshot, restoreWorkspaceBackupSnapshot } from '../src/server/cloudBackup.ts';
import {
  getEventExtras,
  saveEventExtras,
  applyDefaultSendOnCheckin,
  markSendOnCheckinChosen,
  isCloudRestorePending,
  markCloudRestoreChecked,
  noteCloudRestoreError,
  applyDefaultAndheriSheet,
  markEventEditedLocally,
} from '../src/server/db.ts';
import { sendReminderToGuest as sendReminderToGuest4 } from '../src/server/workers.ts';
import { importPreviousToolCsv } from '../src/server/legacyImport.ts';
import { formatIst, parseIstTimestampToUtcIso } from '../src/server/time.ts';
import {
  inspectTemplateMetadata,
  isLimitOrQuotaError,
  parseTubelightFailure,
  resolveTemplateBodyParams,
  saveTubelightCredentials,
  sendWhatsAppTemplate,
} from '../src/server/tubelight.ts';
import {
  applyGuestRsvpDecision,
  assessAppUrlForWhatsApp,
  processNextRunningBatch,
  processWebhookEvent,
  recordIncomingWebhook,
  sendCheckinMessageToGuest,
  sendReminderToGuest,
  sendThankyouToGuest,
  verifyPublicPassUrl,
} from '../src/server/workers.ts';

function seedTestEvent(db: ReturnType<typeof createDatabase>, status: 'draft' | 'live' | 'closed' = 'live') {
  const def = getDefaultEventPayload('Test Oncology Summit');
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO events
       (slug, name, event_date, start_time, end_time, venue_name, venue_address, status, staff_pin, pass_prefix, pass_layout_json, yes_phrases_json, no_phrases_json, practice_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      `test-event-${Math.random().toString(36).slice(2, 8)}`,
      def.name,
      def.event_date,
      def.start_time,
      def.end_time,
      def.venue_name,
      def.venue_address,
      status,
      '123456',
      'SSO',
      def.pass_layout_json,
      def.yes_phrases_json,
      def.no_phrases_json,
      now,
      now,
    );
  return Number(info.lastInsertRowid);
}

describe('SSO Events Core Guarantees', () => {
  it('formats UTC timestamps in Asia/Kolkata IST as DD Mon YYYY, HH:mm', () => {
    expect(formatIst('2026-12-12T04:30:00.000Z')).toBe('12 Dec 2026, 10:00');
  });

  it('preserves guest titles like Dr. verbatim while trimming extra spaces', () => {
    expect(cleanGuestName('   Dr.   Ananya   Deshmukh  ')).toBe('Dr. Ananya Deshmukh');
    expect(cleanGuestName('Prof. K. Nair')).toBe('Prof. K. Nair');
  });

  it('cleans phone numbers: prepends 91 to 10-digit numbers and rejects invalid lengths', () => {
    expect(cleanPhoneNumber('98201 23456')).toEqual({
      ok: true,
      phone: '919820123456',
      last10: '9820123456',
    });
    expect(cleanPhoneNumber('+91-98201-23456')).toEqual({
      ok: true,
      phone: '919820123456',
      last10: '9820123456',
    });
    expect(cleanPhoneNumber('+44 7700 900077')).toEqual({
      ok: true,
      phone: '447700900077',
      last10: '7700900077',
    });
    expect(cleanPhoneNumber('12345').ok).toBe(false);
    expect(cleanPhoneNumber('1234567890123456').ok).toBe(false);
    expect(cleanPhoneNumber('').ok).toBe(false);
  });

  it('computes deterministic Pass IDs with no look-alike letters (i, l, o) and resolves collisions uniquely', () => {
    const secret = 'test-hmac-secret-value';
    const id1 = computePassId(secret, 'SSO', 'Dr. Ananya Deshmukh', '919820123456', 0);
    const id2 = computePassId(secret, 'SSO', 'dr. ananya deshmukh', '919820123456', 0);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^SSO\d{4}[a-z]{3}$/);

    const suffix = id1.slice(-3);
    for (const ch of suffix) {
      expect(PASS_ALPHABET.includes(ch)).toBe(true);
      expect(['i', 'l', 'o'].includes(ch)).toBe(false);
    }

    // Collision resolution inside DB
    const db = createDatabase(':memory:');
    const eventId = seedTestEvent(db);
    const now = new Date().toISOString();
    const first = generateUniquePassIdForEvent(db, secret, eventId, 'SSO', 'Dr. A', '919820000001');
    db.prepare(
      'INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, pass_attempt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(eventId, 'Dr. A', '919820000001', '9820000001', first.passId, first.attempt, now, now);

    // Force a simulated collision by inserting another row with attempt 0 candidate for guest B
    const collidingId = computePassId(secret, 'SSO', 'Dr. B', '919820000002', 0);
    db.prepare(
      'INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, pass_attempt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(eventId, 'Dr. Placeholder', '919820000009', '9820000009', collidingId, 0, now, now);

    const resolved = generateUniquePassIdForEvent(db, secret, eventId, 'SSO', 'Dr. B', '919820000002');
    expect(resolved.passId).not.toBe(collidingId);
    expect(resolved.attempt).toBe(1);
    db.close();
  });

  it('extracts reply text and phone from arbitrary webhook shapes and matches Yes/No phrases ignoring case/spaces', () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.12345',
                    from: '+91 98201 23456',
                    button: { text: '  YES  -  I WILL ATTEND ' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const signals = extractWebhookSignals(payload);
    expect(signals.senderPhonesLast10).toContain('9820123456');
    expect(matchReplyIntent(signals.replyTexts, DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBe('yes');
    expect(matchReplyIntent(['  Unable   to   attend  '], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBe('no');
    expect(matchReplyIntent(['What is the parking gate?'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBeNull();
  });

  it('guarantees exactly one QR pass claim on repeated or concurrent Yes taps', () => {
    const db = createDatabase(':memory:');
    const eventId = seedTestEvent(db);
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, rsvp, rsvp_at, created_at, updated_at)
         VALUES (?, 'Dr. Meera Iyer', '919820111222', '9820111222', 'SSO0123abc', 'yes', ?, ?, ?)`,
      )
      .run(eventId, now, now, now);
    const guestId = Number(res.lastInsertRowid);

    const claim1 = claimPassForYes(db, guestId, now);
    const claim2 = claimPassForYes(db, guestId, now);
    const claim3 = claimPassForYes(db, guestId, now);

    expect(claim1).toBe(true);
    expect(claim2).toBe(false);
    expect(claim3).toBe(false);
    db.close();
  });

  it('enforces atomic check-in: only the first of two simultaneous scans succeeds', async () => {
    const db = createDatabase(':memory:');
    const eventId = seedTestEvent(db, 'live');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
       VALUES (?, 'Dr. Sanjay Kapoor', '919820333444', '9820333444', 'SSO0456xyz', ?, ?)`,
    ).run(eventId, now, now);

    const [scanA, scanB] = await Promise.all([
      Promise.resolve().then(() => performAtomicCheckIn(db, eventId, { passId: 'SSO0456xyz' }, 'Gate 1')),
      Promise.resolve().then(() => performAtomicCheckIn(db, eventId, { passId: 'SSO0456xyz' }, 'Gate 2')),
    ]);

    const outcomes = [scanA.outcome, scanB.outcome].sort();
    expect(outcomes).toEqual(['already_checked_in', 'welcome']);
    expect(performAtomicCheckIn(db, eventId, { passId: 'WRONG999aaa' }, 'Gate 1').outcome).toBe('invalid');
    db.close();
  });

  it('enforces webhook idempotency so processing the same webhook twice has no extra effect', async () => {
    const db = createDatabase(':memory:');
    const eventId = seedTestEvent(db, 'live');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
       VALUES (?, 'Dr. Kavita Rao', '919820555666', '9820555666', 'SSO0789mnp', ?, ?)`,
    ).run(eventId, now, now);

    const webhookBody = {
      id: 'evt_unique_9988',
      from: '919820555666',
      text: 'Yes, I\'ll attend',
    };

    const first = recordIncomingWebhook(db, webhookBody);
    const second = recordIncomingWebhook(db, webhookBody);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);

    await processWebhookEvent(db, first.webhookId, 'http://localhost:3000');

    const guestAfter = db
      .prepare('SELECT rsvp, pass_status FROM guests WHERE event_id = ? AND pass_id = ?')
      .get(eventId, 'SSO0789mnp') as { rsvp: string; pass_status: string };
    const logCount = (
      db.prepare('SELECT COUNT(*) AS cnt FROM message_logs WHERE event_id = ?').get(eventId) as { cnt: number }
    ).cnt;

    expect(guestAfter.rsvp).toBe('yes');
    expect(guestAfter.pass_status).toBe('practice');
    expect(logCount).toBe(1);
    db.close();
  });

  it('renders a pixel-identical 1600x1600 pass PNG under 1 MB on redraw', async () => {
    const params = {
      eventId: 1,
      eventName: 'Andheri Centre Inauguration',
      venueName: 'SSO Cancer Hospital',
      eventDateLabel: '12 Dec 2026',
      passId: 'SSO0798ksb',
      guestName: 'Dr. Ananya Deshmukh',
      artworkBuffer: null,
      layout: DEFAULT_PASS_LAYOUT,
    };

    const png1 = await renderPassPngBuffer(params);
    const png2 = await renderPassPngBuffer(params);

    expect(png1.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(png1.readUInt32BE(16)).toBe(1600);
    expect(png1.readUInt32BE(20)).toBe(1600);
    expect(png1.byteLength).toBeLessThan(1024 * 1024);
    expect(png1.equals(png2)).toBe(true);
  });

  it('enforces door staff PIN rate limiting and creates verifiable 24-hour staff sessions', () => {
    const db = createDatabase(':memory:');
    const eventId = seedTestEvent(db, 'live');
    const deviceKey = 'gate-tablet-1';

    try {
      for (let i = 0; i < 5; i++) {
        expect(checkPinRateLimit(db, deviceKey, eventId).allowed).toBe(true);
        recordFailedPinAttempt(db, deviceKey, eventId);
      }
      expect(checkPinRateLimit(db, deviceKey, eventId)).toEqual({ allowed: false, remainingAttempts: 0 });

      clearPinAttempts(db, deviceKey, eventId);
      expect(checkPinRateLimit(db, deviceKey, eventId)).toEqual({ allowed: true, remainingAttempts: 5 });

      const session = createStaffSession(db, eventId, 'Gate Desk A');
      const stored = db
        .prepare('SELECT event_id, staff_name FROM staff_sessions WHERE token_hash = ?')
        .get(hashStaffToken(session.token)) as { event_id: number; staff_name: string } | undefined;
      expect(stored).toEqual({ event_id: eventId, staff_name: 'Gate Desk A' });
    } finally {
      db.close();
    }
  });

  it('defaults template body variables to invite=none, pass=guest_name, reminder=guest_name and builds body_params accordingly', () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const ev = db
        .prepare(
          'SELECT template_invite_body_vars, template_pass_body_vars, template_reminder_body_vars FROM events WHERE id = ?',
        )
        .get(eventId) as {
        template_invite_body_vars: string;
        template_pass_body_vars: string;
        template_reminder_body_vars: string;
      };
      expect(ev.template_invite_body_vars).toBe('none');
      expect(ev.template_pass_body_vars).toBe('guest_name');
      expect(ev.template_reminder_body_vars).toBe('guest_name');

      expect(resolveTemplateBodyParams('none', 'Dr. Ananya Deshmukh', 1)).toEqual([]);
      expect(resolveTemplateBodyParams('none', 'Dr. Ananya Deshmukh', null)).toEqual([]);
      expect(resolveTemplateBodyParams('guest_name', 'Dr. Ananya Deshmukh', 0)).toEqual(['Dr. Ananya Deshmukh']);
    } finally {
      db.close();
    }
  });

  it('counts {{n}} placeholders from Tubelight template components and direct body fields', () => {
    expect(
      inspectTemplateMetadata({
        template_name: 'sso_andheri_invite_ver4',
        components: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'You are warmly invited to the SSO Andheri inauguration.' },
        ],
      }),
    ).toEqual({ bodyParamCount: 0, headerFormat: 'IMAGE' });

    expect(
      inspectTemplateMetadata({
        template_name: 'sso_andheri_pass_attendance_confirm_v3',
        components: JSON.stringify([
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Dear {{1}}, here is your personal QR pass for SSO.' },
        ]),
      }),
    ).toEqual({ bodyParamCount: 1, headerFormat: 'IMAGE' });

    expect(
      inspectTemplateMetadata({
        template_name: 'custom_no_components',
        bodyText: 'Hello {{1}}, see you on {{2}}.',
      }).bodyParamCount,
    ).toBe(2);

    expect(
      inspectTemplateMetadata({
        template_name: 'no_body_returned',
      }).bodyParamCount,
    ).toBeNull();
  });

  it('explains WhatsApp error 132000 in plain language and detects Tubelight rejections', () => {
    expect(explainWhatsAppError('number of localizable_params (1) does not match', '132000')).toBe(
      'Error 132000: The number of fill-in values does not match the template.',
    );

    const nestedRejection = parseTubelightFailure(200, '{}', {
      status: 'SUCCESS',
      data: {
        messages: [
          {
            status: 'failed',
            errors: [
              {
                code: 132000,
                error_data: {
                  details: 'number of localizable_params (1) does not match the expected number of params (0)',
                },
              },
            ],
          },
        ],
      },
    });
    expect(nestedRejection.failed).toBe(true);
    expect(nestedRejection.errorCode).toBe('132000');
  });

  it('updates message_logs and guest status from WhatsApp webhook delivery failure reports (including Meta 132000 payload)', async () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      const guestRes = db
        .prepare(
          `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, created_at, updated_at)
           VALUES (?, 'Dr. Suresh Nair', '919820777888', '9820777888', 'SSO1111abc', 'sent', ?, ?)`,
        )
        .run(eventId, now, now);
      const guestId = Number(guestRes.lastInsertRowid);

      db.prepare(
        `INSERT INTO message_logs
         (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
         VALUES (?, ?, 'Dr. Suresh Nair', '919820777888', 'invite', 'sso_andheri_invite_ver4', 'wamid.test_132000', 'sent', '', '', '{"status":"SUCCESS"}', ?, ?)`,
      ).run(eventId, guestId, now, now);

      const failureWebhook = {
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    {
                      id: 'wamid.test_132000',
                      status: 'failed',
                      recipient_id: '919820777888',
                      errors: [
                        {
                          code: 132000,
                          title: 'Template param count mismatch',
                          error_data: {
                            details: 'number of localizable_params (1) does not match the expected number of params (0)',
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      };

      const signals = extractWebhookSignals(failureWebhook);
      expect(signals.statuses).toHaveLength(1);
      expect(signals.statuses[0].errorCode).toBe('132000');

      const { webhookId } = recordIncomingWebhook(db, failureWebhook);
      await processWebhookEvent(db, webhookId, 'http://localhost:3000');

      const guestAfterFail = db
        .prepare('SELECT invite_status, last_error FROM guests WHERE id = ?')
        .get(guestId) as { invite_status: string; last_error: string };
      const logAfterFail = db
        .prepare('SELECT status, error_code, error_detail, raw_response FROM message_logs WHERE guest_id = ?')
        .get(guestId) as { status: string; error_code: string; error_detail: string; raw_response: string };

      expect(guestAfterFail.invite_status).toBe('failed');
      expect(guestAfterFail.last_error).toContain('The number of fill-in values does not match the template.');
      expect(logAfterFail.status).toBe('failed');
      expect(logAfterFail.error_code).toBe('132000');
      expect(logAfterFail.error_detail).toBe('Error 132000: The number of fill-in values does not match the template.');
      expect(logAfterFail.raw_response).toContain('localizable_params (1)');

      // A later delivered webhook clears last_error and marks guest delivered
      const deliveredWebhook = {
        id: 'wamid.test_132000',
        status: 'delivered',
        recipient_id: '919820777888',
      };
      const deliveredIngest = recordIncomingWebhook(db, deliveredWebhook);
      expect(deliveredIngest.duplicate).toBe(false);
      await processWebhookEvent(db, deliveredIngest.webhookId, 'http://localhost:3000');

      const guestAfterDelivered = db
        .prepare('SELECT invite_status, last_error FROM guests WHERE id = ?')
        .get(guestId) as { invite_status: string; last_error: string };
      expect(guestAfterDelivered.invite_status).toBe('delivered');
      expect(guestAfterDelivered.last_error).toBe('');
    } finally {
      db.close();
    }
  });

  it('keeps default scanner PIN fixed to 344004 for default and seeded live events', () => {
    const db = createDatabase(':memory:');
    try {
      expect(DEFAULT_SCANNER_PIN).toBe('344004');
      expect(getDefaultEventPayload().staff_pin).toBe('344004');
      const seeded = ensureDefaultEvent(db);
      expect(seeded.staff_pin).toBe('344004');
      expect(seeded.status).toBe('live');
      expect(seeded.template_invite_body_vars).toBe('none');
      expect(seeded.template_pass_body_vars).toBe('guest_name');
    } finally {
      db.close();
    }
  });

  it('handles simulated Yes (once and repeated 3x), No, and Yes after No on the shared RSVP -> Pass path', async () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      const now = new Date().toISOString();

      const insertGuest = (name: string, phone: string, passId: string) => {
        const res = db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(eventId, name, phone, phone.slice(-10), passId, now, now);
        return db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(res.lastInsertRowid)) as GuestRow;
      };

      // 1. Simulated Yes 3 times sends ONLY 1 pass
      const g1 = insertGuest('Dr. Priya Shah', '919820001111', 'SSO1001abc');
      const r1 = await applyGuestRsvpDecision(db, ev, g1, 'yes', 'http://localhost:3000', {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
      });
      const r2 = await applyGuestRsvpDecision(db, ev, g1, 'yes', 'http://localhost:3000', {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
      });
      const r3 = await applyGuestRsvpDecision(db, ev, g1, 'yes', 'http://localhost:3000', {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
      });

      expect(r1.passClaimed).toBe(true);
      expect(r1.passOk).toBe(true);
      expect(r2.passClaimed).toBe(false);
      expect(r3.passClaimed).toBe(false);

      const g1Logs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM message_logs WHERE guest_id = ? AND kind = 'pass'").get(g1.id) as {
          cnt: number;
        }
      ).cnt;
      expect(g1Logs).toBe(1);

      // 2. Simulated No sends 0 passes; subsequent Yes sends 1 pass
      const g2 = insertGuest('Dr. Rohan Kulkarni', '919820002222', 'SSO1002def');
      const noRes = await applyGuestRsvpDecision(db, ev, g2, 'no', 'http://localhost:3000', {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
      });
      expect(noRes.rsvp).toBe('no');
      expect(noRes.passClaimed).toBe(false);

      const g2AfterNo = db.prepare('SELECT rsvp, pass_status FROM guests WHERE id = ?').get(g2.id) as {
        rsvp: string;
        pass_status: string;
      };
      expect(g2AfterNo.rsvp).toBe('no');
      expect(g2AfterNo.pass_status).toBe('not_sent');

      const yesAfterNo = await applyGuestRsvpDecision(db, ev, g2, 'yes', 'http://localhost:3000', {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
      });
      expect(yesAfterNo.passClaimed).toBe(true);
      expect(yesAfterNo.passOk).toBe(true);

      const g2Logs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM message_logs WHERE guest_id = ? AND kind = 'pass'").get(g2.id) as {
          cnt: number;
        }
      ).cnt;
      expect(g2Logs).toBe(1);

      const activityActions = (
        db.prepare('SELECT action FROM activity_logs WHERE event_id = ?').all(eventId) as Array<{ action: string }>
      ).map((a) => a.action);
      expect(activityActions).toContain('rsvp_no');
      expect(activityActions).toContain('rsvp_yes');
      expect(activityActions).toContain('pass_attempt');
    } finally {
      db.close();
    }
  });

  it('blocks pass send and marks QR failed when pass picture URL returns 404 or a sign-in HTML/redirect page', async () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const server = http.createServer((req, res) => {
      if (req.url === '/ok.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(validPng);
        return;
      }
      if (req.url === '/signin-html.png') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>Sign in with Google</body></html>');
        return;
      }
      if (req.url === '/redirect.png') {
        res.writeHead(302, { Location: 'https://accounts.google.com/v3/signin' });
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    const db = createDatabase(':memory:');
    try {
      expect((await verifyPublicPassUrl(`${base}/ok.png`)).ok).toBe(true);
      expect((await verifyPublicPassUrl(`${base}/missing.png`)).ok).toBe(false);
      expect((await verifyPublicPassUrl(`${base}/signin-html.png`)).ok).toBe(false);
      expect((await verifyPublicPassUrl(`${base}/redirect.png`)).ok).toBe(false);

      const eventId = seedTestEvent(db, 'live');
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      const now = new Date().toISOString();

      const insertGuest = (name: string, phone: string, passId: string) => {
        const res = db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(eventId, name, phone, phone.slice(-10), passId, now, now);
        return db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(res.lastInsertRowid)) as GuestRow;
      };

      const g404 = insertGuest('Dr. Four Zero Four', '919820004040', 'SSO4040abc');
      const res404 = await applyGuestRsvpDecision(db, ev, g404, 'yes', base, {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
        forcePublicUrlCheck: true,
        passImageUrlOverride: `${base}/missing.png`,
      });
      expect(res404.passOk).toBe(false);
      expect(res404.error).toContain('404');

      const g404After = db.prepare('SELECT pass_status, last_error FROM guests WHERE id = ?').get(g404.id) as {
        pass_status: string;
        last_error: string;
      };
      expect(g404After.pass_status).toBe('failed');
      expect(g404After.last_error).toContain('404');

      const gSignIn = insertGuest('Dr. Sign In Page', '919820003020', 'SSO3020xyz');
      const resSignIn = await applyGuestRsvpDecision(db, ev, gSignIn, 'yes', base, {
        actor: 'organiser',
        sourceLabel: 'Simulate reply',
        forcePublicUrlCheck: true,
        passImageUrlOverride: `${base}/signin-html.png`,
      });
      expect(resSignIn.passOk).toBe(false);
      expect(resSignIn.error?.toLowerCase()).toContain('sign-in');

      const gSignInAfter = db.prepare('SELECT pass_status, last_error FROM guests WHERE id = ?').get(gSignIn.id) as {
        pass_status: string;
        last_error: string;
      };
      expect(gSignInAfter.pass_status).toBe('failed');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('flags non-public APP_URLs and records webhook call summary columns without leaking secrets', async () => {
    expect(assessAppUrlForWhatsApp('').unsafe).toBe(true);
    expect(assessAppUrlForWhatsApp('http://example.com').unsafe).toBe(true);
    expect(assessAppUrlForWhatsApp('https://ais-dev-abc123.asia-east1.run.app').unsafe).toBe(true);
    expect(assessAppUrlForWhatsApp('https://events.ssohospital.org').unsafe).toBe(false);

    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. Meenal Joshi', '919820666777', '9820666777', 'SSO6677abc', ?, ?)`,
      ).run(eventId, now, now);

      const { webhookId } = recordIncomingWebhook(db, {
        id: 'wh_summary_test_1',
        sender: '919820666777',
        button: { text: 'Yes' },
      });
      await processWebhookEvent(db, webhookId, 'http://localhost:3000');

      const wh = db
        .prepare('SELECT sender_last4, reply_text, matched_guest, action_taken FROM webhook_events WHERE id = ?')
        .get(webhookId) as {
        sender_last4: string;
        reply_text: string;
        matched_guest: string;
        action_taken: string;
      };
      expect(wh.sender_last4).toBe('6777');
      expect(wh.reply_text).toBe('Yes');
      expect(wh.matched_guest).toBe('Dr. Meenal Joshi');
      expect(wh.action_taken).toContain('Dr. Meenal Joshi');
    } finally {
      db.close();
    }
  });

  it('enforces qr_invite bridge safety rules: tombstones, untouched removal, old RSVP wipe, and Flow 3 reply collection', () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      const now = new Date().toISOString();

      // Pre-seed two doctors who already synced with sheet_row_index:
      // 1) Untouched doctor (removed from sheet -> should delete from tool)
      // 2) Invited doctor (removed from sheet -> must NOT delete; keep & re-sync to sheet)
      // 3) Uninvited doctor whose sheet row has stale 'Yes' -> wipe RSVP to '' & never send pass
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, sheet_row_index, invite_status, rsvp, created_at, updated_at)
         VALUES
         (?, 'Dr. Untouched', '919820000101', '9820000101', 'SSO0101abc', 2, 'not_invited', '', ?, ?),
         (?, 'Dr. Invited Keep', '919820000102', '9820000102', 'SSO0102abc', 3, 'sent', '', ?, ?),
         (?, 'Dr. Stale Yes', '919820000103', '9820000103', 'SSO0103abc', 4, 'not_invited', '', ?, ?)`,
      ).run(eventId, now, now, eventId, now, now, eventId, now, now);

      // Deleted tombstone for a doctor deleted in tool
      rememberDeletedGuest(db, eventId, {
        name: 'Dr. Deleted Forever',
        phone_last10: '9820000104',
        pass_id: 'SSO0104del',
      });
      expect(isGuestDeletedTombstone(db, eventId, 'dr. deleted forever', '9820000104')).toBe(true);

      const syncRes = processBridgeSync(db, ev, 'test-hmac-secret', {
        fullSnapshot: true,
        dirtyOnly: false,
        rows: [
          // Row 2 (Dr. Untouched) & Row 3 (Dr. Invited Keep) omitted from sheet!
          { rowIndex: 4, name: 'Dr. Stale Yes', phone: '9820000103', rsvp: 'Yes' },
          { rowIndex: 5, name: 'Dr. Deleted Forever', phone: '9820000104', rsvp: '' },
          { rowIndex: 6, name: 'Dr. Fresh Sheet', phone: '9820000105', rsvp: 'Yes', remarks: 'VIP' },
        ],
        replyNotes: [
          {
            phone: '9820000102',
            rsvp: 'yes',
            rsvpAt: '2026-12-12T06:00:00.000Z',
            qrSentAt: '2026-12-12T06:00:05.000Z',
          },
        ],
      });

      expect(syncRes.imported).toBe(1); // Dr. Fresh Sheet only
      expect(syncRes.skippedDeleted).toBe(1); // Dr. Deleted Forever blocked
      expect(syncRes.removedUntouched).toBe(1); // Dr. Untouched deleted
      expect(syncRes.repliesCollected).toBe(1); // Dr. Invited Keep reply collected

      expect(db.prepare('SELECT id FROM guests WHERE name = ?').get('Dr. Untouched')).toBeUndefined();
      expect(db.prepare('SELECT id FROM guests WHERE name = ?').get('Dr. Deleted Forever')).toBeUndefined();

      const kept = db.prepare('SELECT rsvp, pass_status FROM guests WHERE name = ?').get('Dr. Invited Keep') as {
        rsvp: string;
        pass_status: string;
      };
      expect(kept.rsvp).toBe('yes');
      expect(kept.pass_status).toBe('sent');

      // Stale/old RSVP on uninvited rows is wiped, never triggers QR pass
      const stale = db.prepare('SELECT rsvp, pass_status FROM guests WHERE name = ?').get('Dr. Stale Yes') as {
        rsvp: string;
        pass_status: string;
      };
      expect(stale.rsvp).toBe('');
      expect(stale.pass_status).toBe('not_sent');

      const fresh = db.prepare('SELECT rsvp, pass_status, pass_id, remarks FROM guests WHERE name = ?').get('Dr. Fresh Sheet') as {
        rsvp: string;
        pass_status: string;
        pass_id: string;
        remarks: string;
      };
      expect(fresh.rsvp).toBe('');
      expect(fresh.pass_status).toBe('not_sent');
      expect(fresh.pass_id).toMatch(/^SSO\d{4}[a-z]{3}$/);
      expect(fresh.remarks).toBe('VIP');

      const staleUpdate = syncRes.updates.find((u) => u.name === 'Dr. Stale Yes');
      expect(staleUpdate?.inviteRsvp).toBe('');
    } finally {
      db.close();
    }
  });

  it('signs Flow 4 check-in notes with HMAC-SHA256 and generates qr_invite Apps Script without hardcoded passwords', () => {
    const bridgeToken = 'test_bridge_secret_123456';
    const note = signCheckinNote(bridgeToken, {
      eventSlug: 'sso-andheri',
      passId: 'SSO0123abc',
      name: 'Dr. Kavita Rao',
      checkedInAt: '2026-12-20T05:30:00.000Z',
      checkedInIst: '20 Dec 2026, 11:00',
      checkedInBy: 'Gate 1',
    });

    const canonical = `${note.eventSlug}|${note.passId}|${note.checkedInAt}|${note.checkedInBy}|${note.ts}`;
    const expectedSig = crypto.createHmac('sha256', bridgeToken).update(canonical, 'utf8').digest('hex');
    expect(note.action).toBe('checkin_tick');
    expect(note.sig).toBe(expectedSig);

    const db = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(db);
      // The Andheri event is connected to its default Google Sheet (tab Sheet1) out of the box
      expect(ev.sheet_tab).toBe('Sheet1');
      expect(ev.sheet_id).toBe('10F7e5vSKGvNKgHgP1TmmSi_8dA_WrjwOx7j0dIPDgNY');
      const code = generateAppsScriptCode(ev, 'https://events.example.org');
      expect(code).toContain("TAB_NAME: \"Sheet1\"");
      expect(code).toContain("'Name', 'Phone Number', 'Invite status (RSVP)', 'QR sent'");
      expect(code).toContain("'Pass ID', 'Checked in', 'Check-in time', 'Checked in by'");
      expect(code).toContain("'Reminder Sent', 'Remarks', 'Check-in Welcome', 'Thank-you Sent', 'Invite Sent'");
      expect(code).toContain('CHECKIN_WELCOME: 10');
      expect(code).toContain('THANKYOU_SENT: 11');
      expect(code).toContain('INVITE_SENT: 12');
      expect(code).toContain('LockService.getScriptLock()');
      expect(code).toContain('CacheService.getScriptCache()');
      expect(code).toContain('300');
      expect(code).toContain('handleSignedCheckInTick_');
      expect(code).toContain("prop_('TUBELIGHT_PASSWORD')");
    } finally {
      db.close();
    }
  });

  it('tracks Reminders 1-3 waves, atomic Check-in Welcome claim/send, and Thank-you messages', async () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      db.prepare(
        `UPDATE events
         SET template_reminder = 'rem_wave_1',
             template_reminder_2 = 'rem_wave_2',
             template_reminder_3 = '',
             template_checkin = 'welcome_checkin_tpl',
             send_on_checkin = 1,
             template_thankyou = 'thankyou_tpl'
         WHERE id = ?`,
      ).run(eventId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      const now = new Date().toISOString();

      const ins = db
        .prepare(
          `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, rsvp, checked_in_at, created_at, updated_at)
           VALUES (?, 'Dr. Rajesh Patil', '919820999111', '9820999111', 'SSO9991abc', 'yes', ?, ?, ?)`,
        )
        .run(eventId, now, now, now);
      const guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(ins.lastInsertRowid)) as GuestRow;

      // Reminders 1, 2, 3 (wave 3 falls back to template_reminder when template_reminder_3 is blank)
      expect((await sendReminderToGuest(db, ev, guest, 'http://localhost:3000', 1)).ok).toBe(true);
      expect((await sendReminderToGuest(db, ev, guest, 'http://localhost:3000', 2)).ok).toBe(true);
      expect((await sendReminderToGuest(db, ev, guest, 'http://localhost:3000', 3)).ok).toBe(true);

      const afterRem = db
        .prepare(
          'SELECT reminder_count, reminder_1_at, reminder_2_at, reminder_3_at, reminder_status FROM guests WHERE id = ?',
        )
        .get(guest.id) as {
        reminder_count: number;
        reminder_1_at: string | null;
        reminder_2_at: string | null;
        reminder_3_at: string | null;
        reminder_status: string;
      };
      expect(afterRem.reminder_count).toBe(3);
      expect(afterRem.reminder_1_at).toBeTruthy();
      expect(afterRem.reminder_2_at).toBeTruthy();
      expect(afterRem.reminder_3_at).toBeTruthy();
      expect(afterRem.reminder_status).toBe('practice');

      const remLogs = db
        .prepare("SELECT kind, template_name FROM message_logs WHERE guest_id = ? AND kind LIKE 'reminder%' ORDER BY id ASC")
        .all(guest.id) as Array<{ kind: string; template_name: string }>;
      expect(remLogs).toEqual([
        { kind: 'reminder', template_name: 'rem_wave_1' },
        { kind: 'reminder_2', template_name: 'rem_wave_2' },
        { kind: 'reminder_3', template_name: 'rem_wave_1' },
      ]);

      // Atomic check-in welcome claim works strictly once
      expect(claimCheckinMsgForGuest(db, guest.id)).toBe(true);
      expect(claimCheckinMsgForGuest(db, guest.id)).toBe(false);
      expect((await sendCheckinMessageToGuest(db, ev, guest, 'http://localhost:3000')).ok).toBe(true);
      expect((await sendThankyouToGuest(db, ev, guest, 'http://localhost:3000')).ok).toBe(true);

      const finalGuest = db
        .prepare('SELECT checkin_msg_status, checkin_msg_at, thankyou_status, thankyou_at FROM guests WHERE id = ?')
        .get(guest.id) as {
        checkin_msg_status: string;
        checkin_msg_at: string | null;
        thankyou_status: string;
        thankyou_at: string | null;
      };
      expect(finalGuest.checkin_msg_status).toBe('practice');
      expect(finalGuest.checkin_msg_at).toBeTruthy();
      expect(finalGuest.thankyou_status).toBe('practice');
      expect(finalGuest.thankyou_at).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('normalizes USB HID scanner inputs (Caps Lock inverted case, CR/LF suffixes, and pass URLs) on check-in', () => {
    expect(normalizeScannedPassId('sso0798KSB\r\n')).toBe('SSO0798ksb');
    expect(normalizeScannedPassId('https://events.example.org/pass/SSO0798ksb.png?v=123\n')).toBe('SSO0798ksb');
    expect(normalizeScannedPassId('  sso1234ABC\t ')).toBe('SSO1234abc');
    // QR codes printed by the previous tool: Pass ID in capitals, with or without the old SSOEVT: start
    expect(normalizeScannedPassId('SSO9966GTS')).toBe('SSO9966gts');
    expect(normalizeScannedPassId('SSOEVT:SSO9966gts')).toBe('SSO9966gts');
    expect(normalizeScannedPassId('ssoevt:SSO9966GTS\r\n')).toBe('SSO9966gts');

    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. Sunita Deshpande', '919820888999', '9820888999', 'SSO8899xyz', ?, ?)`,
      ).run(eventId, now, now);

      // Simulate Posiflow USB scanner with Caps Lock accidentally ON + trailing CR/LF
      const first = performAtomicCheckIn(db, eventId, { passId: 'sso8899XYZ\r\n' }, 'Self Check-in Kiosk 1');
      expect(first.outcome).toBe('welcome');
      if (first.outcome === 'welcome') {
        expect(first.passId).toBe('SSO8899xyz');
        expect(first.checkedInBy).toBe('Self Check-in Kiosk 1');
      }

      // Second scan (guest still holding phone) reports already_checked_in safely
      const second = performAtomicCheckIn(
        db,
        eventId,
        { passId: 'https://events.example.org/pass/SSO8899xyz.png' },
        'Self Check-in Kiosk 1',
      );
      expect(second.outcome).toBe('already_checked_in');
    } finally {
      db.close();
    }
  });

  it('detects Tubelight/Meta daily quota errors and auto-pauses running batches with accurate unreceived counts', async () => {
    expect(isLimitOrQuotaError('130429', '')).toBe(true);
    expect(isLimitOrQuotaError('131056', '')).toBe(true);
    expect(isLimitOrQuotaError('429', '')).toBe(true);
    expect(isLimitOrQuotaError('', 'Daily messaging limit reached for this account')).toBe(true);
    expect(isLimitOrQuotaError('', 'API quota exceeded for today')).toBe(true);
    expect(isLimitOrQuotaError('132000', 'number of localizable_params (1) does not match')).toBe(false);

    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      db.prepare('UPDATE events SET send_concurrency = 1, send_rate_ms = 50 WHERE id = ?').run(eventId);
      const now = new Date().toISOString();

      const ids: number[] = [];
      for (let i = 1; i <= 4; i++) {
        const res = db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(eventId, `Dr. Batch ${i}`, `91982010000${i}`, `982010000${i}`, `SSO200${i}abc`, now, now);
        ids.push(Number(res.lastInsertRowid));
      }

      const batchRes = db
        .prepare(
          `INSERT INTO send_batches (event_id, kind, status, guest_ids_json, total_count, started_by, created_at, updated_at)
           VALUES (?, 'invite', 'running', ?, ?, 'organiser', ?, ?)`,
        )
        .run(eventId, JSON.stringify(ids), ids.length, now, now);
      const batchId = Number(batchRes.lastInsertRowid);

      let calls = 0;
      const didRun = await processNextRunningBatch(db, 'http://localhost:3000', async (_ev, guest) => {
        calls += 1;
        if (calls === 1) {
          db.prepare("UPDATE guests SET invite_status = 'sent', invite_at = ? WHERE id = ?").run(now, guest.id);
          return { ok: true };
        }
        // 2nd call hits Tubelight daily quota
        db.prepare("UPDATE guests SET invite_status = 'failed', last_error = 'Daily limit reached' WHERE id = ?").run(
          guest.id,
        );
        return { ok: false, limitReached: true, error: 'Daily limit reached' };
      });

      expect(didRun).toBe(true);
      expect(calls).toBe(2); // Stopped immediately instead of burning calls for guests 3 & 4

      const batchRow = db
        .prepare('SELECT status, processed_count, sent_count, failed_count, deferred_count FROM send_batches WHERE id = ?')
        .get(batchId) as {
        status: string;
        processed_count: number;
        sent_count: number;
        failed_count: number;
        deferred_count: number;
      };

      expect(batchRow.status).toBe('paused_cap');
      expect(batchRow.processed_count).toBe(2);
      expect(batchRow.sent_count).toBe(1);
      expect(batchRow.failed_count).toBe(1);
      // 2 unsent remaining + 1 failed at quota boundary = 3 unreceived
      expect(batchRow.deferred_count).toBe(3);

      const limitLog = db
        .prepare("SELECT action, details FROM activity_logs WHERE event_id = ? AND action = 'tubelight_limit_reached'")
        .get(eventId) as { action: string; details: string } | undefined;
      expect(limitLog).toBeTruthy();
      expect(limitLog?.details).toContain('3 guest(s) still need delivery');

      // Unreceived query for next day skips guest 1 (already sent) and targets only guests 2, 3, 4
      const unreceivedInviteIds = (
        db
          .prepare(
            "SELECT id FROM guests WHERE event_id = ? AND invite_status IN ('not_invited', 'failed') ORDER BY id ASC",
          )
          .all(eventId) as Array<{ id: number }>
      ).map((r) => r.id);
      expect(unreceivedInviteIds).toEqual([ids[1], ids[2], ids[3]]);
    } finally {
      db.close();
    }
  });

  it('targets only unreceived guests for QR passes (Yes guests) and Wave 1 reminders after partial failure', () => {
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();

      // 1) Yes + QR already delivered -> skipped by both QR unreceived and invited-unreceived
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, reminder_1_at, created_at, updated_at)
         VALUES (?, 'Dr. Already Received', '919820300001', '9820300001', 'SSO3001abc', 'delivered', 'yes', 'delivered', ?, ?, ?)`,
      ).run(eventId, now, now, now);

      // 2) Yes + QR failed (quota expired) + no reminder 1 -> targeted by QR unreceived AND R1 unreceived
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, created_at, updated_at)
         VALUES (?, 'Dr. Yes Quota Failed', '919820300002', '9820300002', 'SSO3002abc', 'sent', 'yes', 'failed', ?, ?)`,
      ).run(eventId, now, now);

      // 3) No + QR not_sent -> NOT targeted by QR unreceived (only Yes guests get QR passes)
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, created_at, updated_at)
         VALUES (?, 'Dr. Said No', '919820300003', '9820300003', 'SSO3003abc', 'sent', 'no', 'not_sent', ?, ?)`,
      ).run(eventId, now, now);

      const qrUnreceivedNames = (
        db
          .prepare(
            "SELECT name FROM guests WHERE event_id = ? AND rsvp = 'yes' AND pass_status IN ('not_sent', 'failed', 'retry_wait', 'claiming') ORDER BY id ASC",
          )
          .all(eventId) as Array<{ name: string }>
      ).map((r) => r.name);
      expect(qrUnreceivedNames).toEqual(['Dr. Yes Quota Failed']);

      const r1UnreceivedNames = (
        db
          .prepare(
            "SELECT name FROM guests WHERE event_id = ? AND (rsvp = 'yes' OR rsvp = '') AND reminder_1_at IS NULL ORDER BY id ASC",
          )
          .all(eventId) as Array<{ name: string }>
      ).map((r) => r.name);
      expect(r1UnreceivedNames).toEqual(['Dr. Yes Quota Failed']);
    } finally {
      db.close();
    }
  });

  it('extracts Spreadsheet ID from full URLs, pushes dirty QR updates to Apps Script, and mirrors QR sent diffs even when needs_sheet_sync is 0', async () => {
    expect(extractSpreadsheetId('https://docs.google.com/spreadsheets/d/1AbCDefGhIjkLMN0123/edit#gid=0')).toBe(
      '1AbCDefGhIjkLMN0123',
    );
    expect(extractSpreadsheetId('1AbCDefGhIjkLMN0123')).toBe('1AbCDefGhIjkLMN0123');

    let capturedAppsScriptPayload: Record<string, unknown> | null = null;
    const bridgeServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedAppsScriptPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, updated: 1 }));
      });
    });

    let capturedSheetBatch: Array<{ range: string; values: unknown[][] }> = [];
    const originalFetch = globalThis.fetch;

    await new Promise<void>((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgeAddr = bridgeServer.address() as { port: number };
    const db = createDatabase(':memory:');
    try {
      const eventId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE events
         SET sheet_id = 'https://docs.google.com/spreadsheets/d/test_sheet_99/edit',
             sheet_tab = 'qr_invite',
             bridge_token = 'bridge_tok_test_1',
             apps_script_url = ?
         WHERE id = ?`,
      ).run(`http://127.0.0.1:${bridgeAddr.port}`, eventId);

      // Guest has needs_sheet_sync = 1 initially -> pushUpdatesToAppsScript sends QR sent, Check-in Welcome & Thank-you Sent statuses
      db.prepare(
        `INSERT INTO guests
         (event_id, name, phone, phone_last10, pass_id, rsvp, invite_status, pass_status, pass_at, checkin_msg_status, checkin_msg_at, thankyou_status, thankyou_at, needs_sheet_sync, created_at, updated_at)
         VALUES (?, 'Dr. Kavita Mehta', '919820444555', '9820444555', 'SSO4455abc', 'yes', 'sent', 'sent', ?, 'sent', ?, 'delivered', ?, 1, ?, ?)`,
      ).run(eventId, now, now, now, now, now);

      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      const code = generateAppsScriptCode(ev, 'https://events.example.org');
      expect(code).toContain("body.action === 'sync_updates'");
      expect(code).toContain('handleToolSyncPush_');
      expect(code).toContain("'Check-in Welcome', 'Thank-you Sent'");

      const pushed = await pushUpdatesToAppsScript(db, ev);
      expect(pushed).toBe(1);
      const sentPayload = capturedAppsScriptPayload as Record<string, unknown> | null;
      expect(sentPayload?.action).toBe('sync_updates');
      const pushedUpdates = sentPayload?.updates as Array<{
        qrSent: string;
        passId: string;
        checkinWelcome: string;
        thankyouSent: string;
        inviteSent: string;
      }>;
      expect(pushedUpdates?.[0]?.passId).toBe('SSO4455abc');
      expect(pushedUpdates?.[0]?.qrSent).toBeTruthy();
      expect(pushedUpdates?.[0]?.checkinWelcome).toBeTruthy();
      expect(pushedUpdates?.[0]?.thankyouSent).toBeTruthy();
      expect(pushedUpdates?.[0]?.inviteSent).toBe('Yes');

      let updatedHeaderRow: string[] = [];
      // Now simulate Google Sheets REST API where Pass ID is already in sheet, needs_sheet_sync is 0,
      // and legacy 10-column sheet is missing Check-in Welcome / Thank-you Sent / Invite Sent headers & values
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { values?: string[][] };
          updatedHeaderRow = parsed.values?.[0] ?? [];
          return new Response(JSON.stringify({ updatedCells: updatedHeaderRow.length }), { status: 200 });
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Kavita Mehta', '919820444555', 'Yes', '', 'SSO4455abc', 'FALSE', '', '', '', ''],
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(':batchUpdate')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            data: Array<{ range: string; values: unknown[][] }>;
          };
          capturedSheetBatch = parsed.data;
          return new Response(JSON.stringify({ totalUpdatedCells: parsed.data.length }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const syncOut = await syncGoogleSheetForEvent(db, ev, 'fake-oauth-token', 'secret-1', 'test@sso.org');
      expect(syncOut.mirrored).toBe(1);
      expect(updatedHeaderRow.slice(-3)).toEqual(['Check-in Welcome', 'Thank-you Sent', 'Invite Sent']);
      const qrCellUpdate = capturedSheetBatch.find((c) => c.range === "'qr_invite'!D2");
      const welcomeCellUpdate = capturedSheetBatch.find((c) => c.range === "'qr_invite'!K2");
      const thankyouCellUpdate = capturedSheetBatch.find((c) => c.range === "'qr_invite'!L2");
      const inviteSentCellUpdate = capturedSheetBatch.find((c) => c.range === "'qr_invite'!M2");
      expect(qrCellUpdate?.values?.[0]?.[0]).toBeTruthy();
      expect(welcomeCellUpdate?.values?.[0]?.[0]).toBeTruthy();
      expect(thankyouCellUpdate?.values?.[0]?.[0]).toBeTruthy();
      expect(inviteSentCellUpdate?.values?.[0]?.[0]).toBe('Yes');
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
      await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
    }
  });

  it('reuses Tubelight templates, body vars, artwork/layout, and scanner PIN 344004 across new & existing events without copying guests', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-pass-secret', webhookToken: 'test-webhook-token' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const sourceId = seedTestEvent(db, 'live');
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      db.prepare(
        `UPDATE events
         SET template_invite = 'custom_launch_invite_v9',
             template_invite_body_vars = 'none',
             template_pass = 'custom_qr_pass_v5',
             template_pass_body_vars = 'guest_name',
             template_reminder = 'custom_rem_1',
             template_reminder_2 = 'custom_rem_2',
             template_reminder_3 = 'custom_rem_3',
             template_checkin = 'custom_welcome_scan',
             send_on_checkin = 1,
             template_thankyou = 'custom_thankyou_msg',
             template_language = 'en',
             daily_cap = 950,
             pass_artwork_blob = ?,
             pass_artwork_mime = 'image/png'
         WHERE id = ?`,
      ).run(fakePng, sourceId);

      // Seed a guest on source event to confirm guests are NEVER copied to new events
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. Source Only', '919820777888', '9820777888', 'SSO7788abc', ?, ?)`,
      ).run(sourceId, now, now);

      // 1) Create new event copying setup from sourceId + full Google Sheet URL
      const createRes = await fetch(`${apiBase}/api/organiser/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'SSO Borivali Launch',
          eventDate: '2027-01-15',
          venueName: 'SSO Borivali',
          copyFromEventId: sourceId,
          copyArtwork: true,
          sheetId: 'https://docs.google.com/spreadsheets/d/1ReuseSheetXYZ123/edit#gid=0',
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as {
        event: {
          id: number;
          staffPin: string;
          sheetId: string;
          sheetTab: string;
          sheetAutoSync: boolean;
          hasUploadedArtwork: boolean;
          templateInvite: string;
          templateInviteBodyVars: string;
          templatePass: string;
          templateReminder: string;
          templateReminder2: string;
          templateReminder3: string;
          templateCheckin: string;
          sendOnCheckin: boolean;
          templateThankyou: string;
          dailyCap: number | null;
        };
      };
      const created = createdJson.event;
      expect(created.staffPin).toBe('344004');
      expect(created.sheetId).toBe('1ReuseSheetXYZ123');
      expect(created.sheetTab).toBe('qr_invite');
      expect(created.sheetAutoSync).toBe(true);
      expect(created.hasUploadedArtwork).toBe(true);
      expect(created.templateInvite).toBe('custom_launch_invite_v9');
      expect(created.templateInviteBodyVars).toBe('none');
      expect(created.templatePass).toBe('custom_qr_pass_v5');
      expect(created.templateReminder).toBe('custom_rem_1');
      expect(created.templateReminder2).toBe('custom_rem_2');
      expect(created.templateReminder3).toBe('custom_rem_3');
      expect(created.templateCheckin).toBe('custom_welcome_scan');
      expect(created.sendOnCheckin).toBe(true);
      expect(created.templateThankyou).toBe('custom_thankyou_msg');
      expect(created.dailyCap).toBe(950);

      const newGuestsCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ?').get(created.id) as { cnt: number }
      ).cnt;
      expect(newGuestsCount).toBe(0);

      // 2) Create a blank event and later copy setup into it via /copy-setup
      const blankRes = await fetch(`${apiBase}/api/organiser/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Blank Event' }),
      });
      const blankId = ((await blankRes.json()) as { event: { id: number } }).event.id;

      const copyRes = await fetch(`${apiBase}/api/organiser/events/${blankId}/copy-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceEventId: sourceId, includeArtwork: true }),
      });
      expect(copyRes.status).toBe(200);
      const copied = ((await copyRes.json()) as {
        event: { templateInvite: string; templateThankyou: string; hasUploadedArtwork: boolean };
      }).event;
      expect(copied.templateInvite).toBe('custom_launch_invite_v9');
      expect(copied.templateThankyou).toBe('custom_thankyou_msg');
      expect(copied.hasUploadedArtwork).toBe(true);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('deletes an event cleanly with full child cascade, non-cascading log cleanup, and safe mid-batch abort', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json({ limit: '15mb' }));
    registerAppRoutes(app, db, { passIdSecret: 'test-pass-secret', webhookToken: 'test-webhook-token' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const eventId = seedTestEvent(db, 'live');
      const evRow = db.prepare('SELECT slug FROM events WHERE id = ?').get(eventId) as { slug: string };
      const now = new Date().toISOString();

      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. Cascade Test', '919820111222', '9820111222', 'SSO1122abc', ?, ?)`,
      ).run(eventId, now, now);
      const guestRow = db.prepare('SELECT id FROM guests WHERE event_id = ?').get(eventId) as { id: number };

      db.prepare(
        `INSERT INTO message_logs (event_id, guest_id, guest_name, phone, kind, template_name, status, created_at, updated_at)
         VALUES (?, ?, 'Dr. Cascade Test', '919820111222', 'invite', 'tpl_inv', 'sent', ?, ?)`,
      ).run(eventId, guestRow.id, now, now);
      db.prepare(
        `INSERT INTO send_batches (event_id, kind, status, guest_ids_json, total_count, started_by, created_at, updated_at)
         VALUES (?, 'invite', 'running', ?, 1, 'organiser@test', ?, ?)`,
      ).run(eventId, JSON.stringify([guestRow.id]), now, now);
      db.prepare(
        `INSERT INTO webhook_events (event_hash, event_id, raw_payload, created_at) VALUES (?, ?, '{"test":true}', ?)`,
      ).run(`hash-${eventId}`, eventId, now);
      db.prepare(
        `INSERT INTO activity_logs (event_id, actor, action, details, created_at) VALUES (?, 'organiser@test', 'seeded', 'Seeded activity', ?)`,
      ).run(eventId, now);
      db.prepare(
        `INSERT INTO staff_sessions (event_id, staff_name, token_hash, expires_at, created_at) VALUES (?, 'Gate 1', 'hash123', ?, ?)`,
      ).run(eventId, new Date(Date.now() + 3600_000).toISOString(), now);

      const badRes = await fetch(`${apiBase}/api/organiser/events/not-an-id`, { method: 'DELETE' });
      expect(badRes.status).toBe(400);

      const missingRes = await fetch(`${apiBase}/api/organiser/events/999999`, { method: 'DELETE' });
      expect(missingRes.status).toBe(404);

      await expect(
        processNextRunningBatch(db, apiBase, async () => {
          const delRes = await fetch(`${apiBase}/api/organiser/events/${eventId}`, { method: 'DELETE' });
          expect(delRes.status).toBe(200);
          const delJson = (await delRes.json()) as {
            ok: boolean;
            deletedId: number;
            deletedSlug: string;
            remainingCount: number;
          };
          expect(delJson.ok).toBe(true);
          expect(delJson.deletedId).toBe(eventId);
          expect(delJson.deletedSlug).toBe(evRow.slug);
          expect(delJson.remainingCount).toBe(0);
          return { ok: true };
        }),
      ).resolves.toBe(true);

      expect((db.prepare('SELECT COUNT(*) AS c FROM events WHERE id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM guests WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM send_batches WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM webhook_events WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM staff_sessions WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM activity_logs WHERE event_id = ?').get(eventId) as { c: number }).c).toBe(0);

      const auditRow = db
        .prepare("SELECT action, event_id FROM activity_logs WHERE action = 'event_deleted' ORDER BY id DESC LIMIT 1")
        .get() as { action: string; event_id: number | null } | undefined;
      expect(auditRow?.action).toBe('event_deleted');
      expect(auditRow?.event_id).toBeNull();

      const scanRes = await fetch(`${apiBase}/api/scan/${evRow.slug}/info`);
      expect(scanRes.status).toBe(404);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it(
    'UAT 22,000-guest scale: bulk import, paginated search, live analytics, 500-burst scanner check-in, batch queue, and bridge sync',
    { timeout: 30000 },
    async () => {
      const db = createDatabase(':memory:');
      const app = express();
      app.use(express.json({ limit: '15mb' }));
      registerAppRoutes(app, db, { passIdSecret: 'uat-pass-secret-22k', webhookToken: 'uat-webhook-22k' });

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const apiBase = `http://127.0.0.1:${addr.port}`;

      try {
        const eventId = seedTestEvent(db, 'live');
        const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;

        // 1. Bulk HTTP import of 22,000 unique guests
        const TOTAL = 22000;
        const rows = Array.from({ length: TOTAL }, (_, idx) => {
          const num = 9000000000 + idx;
          return {
            name: `Dr. Delegate ${idx + 1}`,
            phone: `+91 ${num}`,
            remarks: idx % 10 === 0 ? 'VIP Speaker' : '',
          };
        });

        const tImport0 = performance.now();
        const importRes = await fetch(`${apiBase}/api/organiser/events/${eventId}/guests/commit-import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rows, invalidRows: [] }),
        });
        const importMs = Math.round(performance.now() - tImport0);
        expect(importRes.status).toBe(200);
        const importJson = (await importRes.json()) as { added: number; rejectedRecorded: number };
        expect(importJson.added).toBe(TOTAL);
        expect(importJson.rejectedRecorded).toBe(0);
        expect(importMs).toBeLessThan(10000);

        // 2. Paginated guest list + partial search + filter on 22,000 rows
        const tSearch0 = performance.now();
        const listRes = await fetch(`${apiBase}/api/organiser/events/${eventId}/guests?page=40&pageSize=50&filter=not_invited`);
        const searchRes = await fetch(`${apiBase}/api/organiser/events/${eventId}/guests?search=Delegate%2021995&page=1&pageSize=50`);
        const searchMs = Math.round(performance.now() - tSearch0);

        expect(listRes.status).toBe(200);
        const listJson = (await listRes.json()) as {
          counts: { total: number; inviteUnreceived: number };
          pagination: { page: number; totalPages: number; totalFiltered: number };
          guests: Array<{ id: number; passId: string }>;
        };
        expect(listJson.counts.total).toBe(TOTAL);
        expect(listJson.counts.inviteUnreceived).toBe(TOTAL);
        expect(listJson.pagination.totalFiltered).toBe(TOTAL);
        expect(listJson.pagination.totalPages).toBe(440);
        expect(listJson.guests).toHaveLength(50);

        expect(searchRes.status).toBe(200);
        const searchJson = (await searchRes.json()) as {
          guests: Array<{ name: string; passId: string }>;
          pagination: { totalFiltered: number };
        };
        expect(searchJson.pagination.totalFiltered).toBeGreaterThanOrEqual(1);
        expect(searchJson.guests.some((g) => g.name === 'Dr. Delegate 21995')).toBe(true);

        // 3. Seed realistic mid-event RSVP & pass telemetry
        db.transaction(() => {
          db.prepare(
            `UPDATE guests
             SET invite_status = 'delivered',
                 rsvp = CASE WHEN id % 5 = 0 THEN 'no' WHEN id % 2 = 0 THEN 'yes' ELSE '' END,
                 pass_status = CASE WHEN id % 5 != 0 AND id % 2 = 0 THEN 'delivered' ELSE 'not_sent' END
             WHERE event_id = ? AND id <= 15000`,
          ).run(eventId);
        })();

        const loginRes = await fetch(`${apiBase}/api/scan/${ev.slug}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: ev.staff_pin, staffName: 'Main Gate USB 1' }),
        });
        expect(loginRes.status).toBe(200);
        const { token: staffToken } = (await loginRes.json()) as { token: string };

        // 4. Simulated 500-guest burst from door scanner / USB wedge behind single IP
        const burstPasses = db
          .prepare('SELECT pass_id FROM guests WHERE event_id = ? ORDER BY id ASC LIMIT 500')
          .all(eventId) as Array<{ pass_id: string }>;

        const tBurst0 = performance.now();
        const burstResults = await Promise.all(
          burstPasses.map((row) =>
            fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${staffToken}`,
              },
              body: JSON.stringify({ passId: row.pass_id }),
            }).then(async (r) => ({ status: r.status, body: (await r.json()) as { outcome?: string } })),
          ),
        );
        const burstMs = Math.round(performance.now() - tBurst0);
        expect(burstResults.every((r) => r.status === 200 && r.body.outcome === 'welcome')).toBe(true);

        const dupRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffToken}` },
          body: JSON.stringify({ passId: burstPasses[0].pass_id }),
        });
        expect(dupRes.status).toBe(200);
        expect(((await dupRes.json()) as { outcome: string }).outcome).toBe('already_checked_in');

        // 5. Analytics across 22,000 guests
        const tAnalytics0 = performance.now();
        const analyticsRes = await fetch(`${apiBase}/api/organiser/events/${eventId}/analytics`);
        const analyticsMs = Math.round(performance.now() - tAnalytics0);
        expect(analyticsRes.status).toBe(200);
        const analyticsJson = (await analyticsRes.json()) as {
          counts: { total: number; checkedIn: number };
          gateBreakdown: Array<{ staffName: string; count: number }>;
        };
        expect(analyticsJson.counts.total).toBe(TOTAL);
        expect(analyticsJson.counts.checkedIn).toBe(500);
        expect(analyticsJson.gateBreakdown[0]).toEqual({ staffName: 'Main Gate USB 1', count: 500 });

        // 6. Start bulk invite batch for remaining 7,000 pending guests & exercise worker daily-cap pause
        db.prepare('UPDATE events SET send_concurrency = 8, send_rate_ms = 50 WHERE id = ?').run(eventId);
        const tBatch0 = performance.now();
        const batchRes = await fetch(`${apiBase}/api/organiser/events/${eventId}/batches`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'invite', scope: 'pending' }),
        });
        const batchQueueMs = Math.round(performance.now() - tBatch0);
        expect(batchRes.status).toBe(201);
        const batchJson = (await batchRes.json()) as { batchId: number; totalCount: number };
        expect(batchJson.totalCount).toBe(TOTAL - 15000);

        let processedViaWorker = 0;
        db.prepare('UPDATE events SET practice_mode = 0, daily_cap = 16 WHERE id = ?').run(eventId);
        const workerRes = await processNextRunningBatch(db, apiBase, async (_ev, guest) => {
          db.prepare("UPDATE guests SET invite_status = 'sent', updated_at = ? WHERE id = ?").run(
            new Date().toISOString(),
            guest.id,
          );
          db.prepare(
            `INSERT INTO message_logs (event_id, guest_id, guest_name, phone, kind, template_name, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'invite', 'tpl', 'sent', ?, ?)`,
          ).run(eventId, guest.id, guest.name, guest.phone, new Date().toISOString(), new Date().toISOString());
          processedViaWorker++;
          return { ok: true };
        });
        expect(workerRes).toBe(true);
        expect(processedViaWorker).toBeGreaterThanOrEqual(16);

        const pausedRow = db.prepare('SELECT status, deferred_count FROM send_batches WHERE id = ?').get(batchJson.batchId) as {
          status: string;
          deferred_count: number;
        };
        expect(pausedRow.status).toBe('paused_cap');
        expect(pausedRow.deferred_count).toBeGreaterThan(6900);

        // 7. Bridge sync dirty-snapshot across 22,000 rows (batched 500 per sync cycle to stay under Apps Script limits)
        const tBridge0 = performance.now();
        const bridgeOut = processBridgeSync(db, ev, 'uat-pass-secret-22k', {
          dirtyOnly: true,
          rows: [],
        });
        const bridgeMs = Math.round(performance.now() - tBridge0);
        expect(bridgeOut.syncedAtIst).toBeTruthy();
        expect(bridgeOut.updates.length).toBe(500);

        console.log(
          `[22k UAT timings] commit-import=${importMs}ms | list+search=${searchMs}ms | 500-burst-checkin=${burstMs}ms | analytics=${analyticsMs}ms | queue-batch=${batchQueueMs}ms | bridge-22k=${bridgeMs}ms`,
        );
      } finally {
        db.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

describe('Import from previous tool (legacy CSV migration & scanner compatibility)', () => {
  it('converts IST timestamps across common export formats to UTC ISO regardless of host TZ', () => {
    expect(parseIstTimestampToUtcIso('')).toBeNull();
    expect(parseIstTimestampToUtcIso('-')).toBeNull();
    expect(parseIstTimestampToUtcIso('Not sent')).toBeNull();
    expect(parseIstTimestampToUtcIso('2026-12-11 14:30:00')).toBe('2026-12-11T09:00:00.000Z');
    expect(parseIstTimestampToUtcIso('11 Dec 2026, 14:30')).toBe('2026-12-11T09:00:00.000Z');
    expect(parseIstTimestampToUtcIso('11/12/2026 02:30 PM')).toBe('2026-12-11T09:00:00.000Z');
    expect(parseIstTimestampToUtcIso('11-12-2026 14:30:45')).toBe('2026-12-11T09:00:45.000Z');
    expect(parseIstTimestampToUtcIso('Dec 11, 2026, 2:30 PM')).toBe('2026-12-11T09:00:00.000Z');
    expect(parseIstTimestampToUtcIso('2026-12-11T14:30:00+05:30')).toBe('2026-12-11T09:00:00.000Z');
  });

  it('imports history verbatim, verifies HMAC Pass IDs, skips WhatsApp sends, stays non-downgrading on re-import, and scans bare Pass IDs case-insensitively', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    const passSecret = 'legacy-shared-hmac-secret';
    registerAppRoutes(app, db, {
      passIdSecret: passSecret,
      webhookToken: 'test-webhook',
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const ev = ensureDefaultEvent(db);
      db.prepare("UPDATE events SET status = 'live' WHERE id = ?").run(ev.id);
      expect(ev.slug).toBe('sso-andheri');

      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const apiBase = `http://127.0.0.1:${port}`;

      // Compute authentic legacy Pass IDs using exact formula: lowercase(single-spaced name) + "|" + phone
      const passA = computePassId(passSecret, 'SSO', 'Dr. Asha Mehta', '919820011223', 0);
      const passB = computePassId(passSecret, 'SSO', 'Dr. Vikram Patel', '919820044556', 0);
      const passC = computePassId(passSecret, 'SSO', 'Dr. Neha Kulkarni', '919820077889', 0);
      // Intentional mismatch (e.g., created with old spelling or manual override) — MUST keep file Pass ID verbatim
      const mismatchedPassD = 'SSO9999zzz';

      const csvText = [
        'Name,Phone,Pass ID,Invite sent at,RSVP,RSVP at,QR pass sent at,Reminder sent at,Checked in at,Checked in by',
        `"Dr.   Asha Mehta",919820011223,${passA},"2026-12-11 10:00:00",Yes,"2026-12-11 11:15:00","2026-12-11 11:16:00",,,`,
        `"Dr. Vikram Patel",919820044556,${passB},"11/12/2026 10:05 AM",No,"11/12/2026 12:00 PM",,,,`,
        `"Dr. Neha Kulkarni",919820077889,${passC},"11 Dec 2026, 10:10",,,"",12 Dec 2026 09:00,,`,
        `"Dr. Rohan Joshi",919820099001,${mismatchedPassD},"2026-12-11 10:20:00",yes,"2026-12-11 13:00:00","2026-12-11 13:01:00",,,`,
      ].join('\n');

      // Upload via multipart/form-data just like the UI modal
      const formData = new FormData();
      formData.append('file', new Blob([csvText], { type: 'text/csv' }), 'previous_export.csv');

      const importRes = await fetch(`${apiBase}/api/organiser/events/${ev.id}/guests/import-previous`, {
        method: 'POST',
        body: formData,
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        ok: boolean;
        summary: {
          totalRows: number;
          imported: number;
          updated: number;
          invitesSent: number;
          saidYes: number;
          saidNo: number;
          qrPassesSent: number;
          remindersSent: number;
          checkedIn: number;
          passIdTotal: number;
          passIdMatched: number;
          passIdMismatchCount: number;
          passIdMismatches: Array<{ name: string; filePassId: string; expectedPassId: string }>;
        };
      };

      expect(importJson.ok).toBe(true);
      expect(importJson.summary.imported).toBe(4);
      expect(importJson.summary.updated).toBe(0);
      expect(importJson.summary.invitesSent).toBe(4);
      expect(importJson.summary.saidYes).toBe(2);
      expect(importJson.summary.saidNo).toBe(1);
      expect(importJson.summary.qrPassesSent).toBe(2);
      expect(importJson.summary.remindersSent).toBe(1);
      expect(importJson.summary.checkedIn).toBe(0);
      expect(importJson.summary.passIdTotal).toBe(4);
      expect(importJson.summary.passIdMatched).toBe(3);
      expect(importJson.summary.passIdMismatchCount).toBe(1);
      expect(importJson.summary.passIdMismatches[0]).toMatchObject({
        name: 'Dr. Rohan Joshi',
        filePassId: mismatchedPassD,
      });

      // Verify Rule 2, 4 & 5 in DB
      const rohan = db
        .prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?')
        .get(ev.id, '919820099001') as GuestRow;
      expect(rohan.pass_id).toBe(mismatchedPassD);
      expect(rohan.pass_status).toBe('sent');
      expect(rohan.rsvp).toBe('yes');
      expect(rohan.pass_at).toBe('2026-12-11T07:31:00.000Z');

      const asha = db
        .prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?')
        .get(ev.id, '919820011223') as GuestRow;
      expect(asha.invite_at).toBe('2026-12-11T04:30:00.000Z'); // 10:00 IST -> 04:30 UTC
      expect(asha.rsvp_at).toBe('2026-12-11T05:45:00.000Z');
      expect(asha.pass_claimed_for_rsvp_at).toBe('2026-12-11T05:45:00.000Z');

      // Zero WhatsApp messages logged or batches queued
      const logCount = (db.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c;
      const batchCount = (db.prepare('SELECT COUNT(*) AS c FROM send_batches').get() as { c: number }).c;
      expect(logCount).toBe(0);
      expect(batchCount).toBe(0);

      // Neither Asha nor Rohan may ever be auto-sent a QR pass again
      expect(claimPassForYes(db, asha.id, asha.rsvp_at ?? '')).toBe(false);
      expect(claimPassForYes(db, rohan.id, rohan.rsvp_at ?? '')).toBe(false);
      const pendingQrCount = (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM guests WHERE event_id = ? AND rsvp = 'yes' AND pass_status = 'not_sent'",
          )
          .get(ev.id) as { c: number }
      ).c;
      expect(pendingQrCount).toBe(0);

      // Verify Rule 6: advance statuses on existing rows, re-run CSV import -> zero duplicates & zero downgrades
      const newerRsvpIso = '2026-12-15T10:00:00.000Z';
      const gateCheckinIso = '2026-12-20T09:00:00.000Z';
      db.prepare(
        `UPDATE guests
         SET invite_status = 'delivered',
             pass_status = 'read',
             checked_in_at = ?,
             checked_in_by = 'Main Desk'
         WHERE id = ?`,
      ).run(gateCheckinIso, asha.id);

      db.prepare(
        `UPDATE guests
         SET rsvp = 'yes',
             rsvp_at = ?,
             invite_status = 'read'
         WHERE id = ?`,
      ).run(
        newerRsvpIso,
        (db.prepare('SELECT id FROM guests WHERE event_id = ? AND phone = ?').get(ev.id, '919820044556') as { id: number }).id,
      );

      const rerunSummary = importPreviousToolCsv(db, ev, csvText, {
        passIdSecret: passSecret,
        actor: 'organiser@test',
      });
      expect(rerunSummary.imported).toBe(0);
      expect(rerunSummary.updated).toBe(4);
      const totalGuestsAfterRerun = (
        db.prepare('SELECT COUNT(*) AS c FROM guests WHERE event_id = ?').get(ev.id) as { c: number }
      ).c;
      expect(totalGuestsAfterRerun).toBe(4);

      const ashaAfter = db.prepare('SELECT * FROM guests WHERE id = ?').get(asha.id) as GuestRow;
      expect(ashaAfter.invite_status).toBe('delivered');
      expect(ashaAfter.pass_status).toBe('read');
      expect(ashaAfter.checked_in_at).toBe(gateCheckinIso);
      expect(ashaAfter.checked_in_by).toBe('Main Desk');

      const vikramAfter = db
        .prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?')
        .get(ev.id, '919820044556') as GuestRow;
      expect(vikramAfter.rsvp).toBe('yes'); // Newer 'yes' was NOT overwritten by older CSV 'No'
      expect(vikramAfter.rsvp_at).toBe(newerRsvpIso);
      expect(vikramAfter.invite_status).toBe('read');

      // Verify Rule 2 & 8: Door scanner accepts bare imported Pass IDs in uppercase or lowercase and returns Welcome
      const loginRes = await fetch(`${apiBase}/api/scan/${ev.slug}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: DEFAULT_SCANNER_PIN, staffName: 'Andheri Gate 1' }),
      });
      expect(loginRes.status).toBe(200);
      const { token: staffToken } = (await loginRes.json()) as { token: string };

      // Scan Neha's imported Pass ID in ALL LOWERCASE and Rohan's mismatched Pass ID in UPPERCASE
      const nehaScanRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ passId: passC.toLowerCase() }),
      });
      expect(nehaScanRes.status).toBe(200);
      const nehaScan = (await nehaScanRes.json()) as { outcome: string; name?: string; passId?: string };
      expect(nehaScan.outcome).toBe('welcome');
      expect(nehaScan.passId).toBe(passC);

      const rohanScanRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ passId: mismatchedPassD.toUpperCase() }),
      });
      expect(rohanScanRes.status).toBe(200);
      const rohanScan = (await rohanScanRes.json()) as { outcome: string; name?: string; passId?: string };
      expect(rohanScan.outcome).toBe('welcome');
      expect(rohanScan.passId).toBe(mismatchedPassD);

      // Re-scanning lowercase passC should now recognize already_checked_in
      const dupScanRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ passId: passC.toUpperCase() }),
      });
      expect(dupScanRes.status).toBe(200);
      expect(((await dupScanRes.json()) as { outcome: string }).outcome).toBe('already_checked_in');

      // Pass PNG route also resolves case-insensitively
      const pngRes = await fetch(`${apiBase}/pass/${passC.toLowerCase()}.png`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toContain('image/png');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces Firebase Google ID tokens when requireFirebaseAuth is enabled and restores full backups over pristine default seed', async () => {
    const db = createDatabase(':memory:');
    ensureDefaultEvent(db);

    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, {
      passIdSecret: 'test-pass-secret-for-auth',
      webhookToken: 'test-webhook-token-for-auth',
      requireFirebaseAuth: true,
      verifyIdTokenOverride: async (token: string) => {
        if (token === 'valid-google-token') {
          return { uid: 'uid-google-123', email: 'Doctor.Admin@Hospital.org', email_verified: true };
        }
        if (token === 'unverified-google-token') {
          return { uid: 'uid-unverified', email: 'unverified@hospital.org', email_verified: false };
        }
        throw new Error('Invalid token');
      },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Missing token -> 401
      const noTokenRes = await fetch(`${apiBase}/api/organiser/me`);
      expect(noTokenRes.status).toBe(401);

      // 2. Invalid/expired token -> 401
      const badTokenRes = await fetch(`${apiBase}/api/organiser/me`, {
        headers: { Authorization: 'Bearer expired-token' },
      });
      expect(badTokenRes.status).toBe(401);

      // 3. Unverified email -> 403
      const unverifiedRes = await fetch(`${apiBase}/api/organiser/me`, {
        headers: { Authorization: 'Bearer unverified-google-token' },
      });
      expect(unverifiedRes.status).toBe(403);

      // 4. Verified Google account -> 200 and pristine default seed detected
      const meRes = await fetch(`${apiBase}/api/organiser/me`, {
        headers: { Authorization: 'Bearer valid-google-token' },
      });
      expect(meRes.status).toBe(200);
      const meJson = (await meRes.json()) as {
        email: string;
        isPristineDefault: boolean;
        totalGuests: number;
      };
      expect(meJson.email).toBe('doctor.admin@hospital.org');
      expect(meJson.isPristineDefault).toBe(true);
      expect(meJson.totalGuests).toBe(0);

      // 5. Restore backup replaces blank default seed and preserves all extended templates & guest fields
      const restoreRes = await fetch(`${apiBase}/api/organiser/restore-backup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-google-token',
        },
        body: JSON.stringify({
          replacePristineDefault: true,
          events: [
            {
              slug: 'oncology-annual-2026',
              name: 'Oncology Annual Summit 2026',
              payload: {
                slug: 'oncology-annual-2026',
                name: 'Oncology Annual Summit 2026',
                status: 'live',
                templateInvite: 'invite_v2',
                templatePass: 'pass_v2',
                templateReminder: 'rem_1',
                templateReminder2: 'rem_2',
                templateReminder3: 'rem_3',
                templateCheckin: 'welcome_door',
                sendOnCheckin: true,
                templateThankyou: 'thankyou_v1',
                sendConcurrency: 4,
                appsScriptUrl: 'https://script.google.com/macros/s/test/exec',
              },
              guests: [
                {
                  name: 'Dr. Kavita Rao',
                  phone: '919820112233',
                  passId: 'LEGACY9001xyz',
                  rsvp: 'yes',
                  rsvpAt: '2026-12-10T10:00:00.000Z',
                  inviteStatus: 'delivered',
                  passStatus: 'sent',
                  reminderStatus: 'delivered',
                  reminderCount: 2,
                  reminder1At: '2026-12-11T08:00:00.000Z',
                  reminder2At: '2026-12-12T08:00:00.000Z',
                  checkinMsgStatus: 'sent',
                  checkinMsgAt: '2026-12-13T05:00:00.000Z',
                  thankyouStatus: 'delivered',
                  thankyouAt: '2026-12-13T12:00:00.000Z',
                },
              ],
            },
          ],
        }),
      });
      expect(restoreRes.status).toBe(200);
      const restoreJson = (await restoreRes.json()) as { restoredEvents: number; restoredGuests: number };
      expect(restoreJson.restoredEvents).toBe(1);
      expect(restoreJson.restoredGuests).toBe(1);

      const evListRes = await fetch(`${apiBase}/api/organiser/events`, {
        headers: { Authorization: 'Bearer valid-google-token' },
      });
      const evList = (await evListRes.json()) as { events: Array<Record<string, unknown>> };
      expect(evList.events).toHaveLength(1);
      expect(evList.events[0].slug).toBe('oncology-annual-2026');
      expect(evList.events[0].templateReminder2).toBe('rem_2');
      expect(evList.events[0].templateReminder3).toBe('rem_3');
      expect(evList.events[0].templateCheckin).toBe('welcome_door');
      expect(evList.events[0].sendOnCheckin).toBe(true);
      expect(evList.events[0].templateThankyou).toBe('thankyou_v1');
      expect(evList.events[0].sendConcurrency).toBe(4);
      expect(evList.events[0].appsScriptUrl).toBe('https://script.google.com/macros/s/test/exec');

      const restoredGuest = db
        .prepare('SELECT pass_id, reminder_count, checkin_msg_status, thankyou_status FROM guests WHERE phone = ?')
        .get('919820112233') as {
        pass_id: string;
        reminder_count: number;
        checkin_msg_status: string;
        thankyou_status: string;
      };
      expect(restoredGuest.pass_id).toBe('LEGACY9001xyz');
      expect(restoredGuest.reminder_count).toBe(2);
      expect(restoredGuest.checkin_msg_status).toBe('sent');
      expect(restoredGuest.thankyou_status).toBe('delivered');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves existing Sheet/Bridge Pass IDs and keeps Pass ID stable across letter-casing guest edits', async () => {
    const db = createDatabase(':memory:');
    const evId = seedTestEvent(db, 'live');
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;

    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, {
      passIdSecret: 'different-random-secret',
      webhookToken: 'test-webhook',
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Bridge sync with pre-existing Pass ID on sheet preserves that exact Pass ID
      const bridgeRes = processBridgeSync(db, ev, 'different-random-secret', {
        fullSnapshot: false,
        dirtyOnly: false,
        rows: [
          {
            rowIndex: 2,
            name: 'dr. kavita rao',
            phone: '9820777888',
            passId: 'SSO7788abc',
            remarks: 'Speaker',
          },
        ],
      });
      expect(bridgeRes.imported).toBe(1);
      const guest = db.prepare('SELECT * FROM guests WHERE event_id = ?').get(evId) as GuestRow;
      expect(guest.pass_id).toBe('SSO7788abc');

      // 2. Editing capitalization ('dr. kavita rao' -> 'Dr. Kavita Rao') keeps the exact same Pass ID
      const patchRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/${guest.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Dr. Kavita Rao',
          phone: '919820777888',
          remarks: 'Keynote Speaker',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { passIdChanged: boolean; guest: { passId: string } };
      expect(patchJson.passIdChanged).toBe(false);
      expect(patchJson.guest.passId).toBe('SSO7788abc');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never re-appends guests whose rows were removed from the connected Google Sheet (untouched or already invited)', async () => {
    const db = createDatabase(':memory:');
    const evId = seedTestEvent(db, 'live');
    db.prepare("UPDATE events SET sheet_id = 'sheet-del-test-123', sheet_tab = 'qr_invite' WHERE id = ?").run(evId);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
    const now = new Date().toISOString();

    // Seed: 1 untouched guest previously synced to row 2, 1 invited guest previously synced to row 3, 1 staying guest at row 4,
    // and 1 brand-new tool-only guest never added to the sheet yet.
    db.prepare(
      `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, sheet_row_index, invite_status, rsvp, created_at, updated_at)
       VALUES
       (?, 'Dr. Sheet Removed Untouched', '919820111001', '9820111001', 'SSO1001aaa', 2, 'not_invited', '', ?, ?),
       (?, 'Dr. Sheet Removed Invited', '919820111002', '9820111002', 'SSO1002bbb', 3, 'sent', '', ?, ?),
       (?, 'Dr. Staying Guest', '919820111003', '9820111003', 'SSO1003ccc', 4, 'sent', 'yes', ?, ?),
       (?, 'Dr. New Tool Only', '919820111004', '9820111004', 'SSO1004ddd', NULL, 'not_invited', '', ?, ?)`,
    ).run(evId, now, now, evId, now, now, evId, now, now, evId, now, now);

    const appendedRowsHistory: unknown[][][] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && url.includes(':append')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { values?: unknown[][] };
          appendedRowsHistory.push(parsed.values ?? []);
          return new Response(
            JSON.stringify({ updates: { updatedRange: "'qr_invite'!A3:L3" } }),
            { status: 200 },
          );
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          // Sheet now ONLY contains Dr. Staying Guest (rows for Untouched & Invited were deleted by the user in Google Sheets)
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Staying Guest', '919820111003', 'Yes', '', 'SSO1003ccc', 'FALSE', '', '', '', '', '', ''],
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(':batchUpdate')) {
          return new Response(JSON.stringify({ totalUpdatedCells: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      // Sync #1: Only Dr. New Tool Only is appended; the two sheet-deleted rows MUST NOT be re-appended!
      const sync1 = await syncGoogleSheetForEvent(db, ev, 'fake-token', 'secret-1', 'organiser@sso.org');
      expect(sync1.removedUntouched).toBe(1);
      expect(sync1.appendedToSheet).toBe(1);
      expect(appendedRowsHistory).toHaveLength(1);
      expect(appendedRowsHistory[0]).toHaveLength(1);
      expect(appendedRowsHistory[0][0][0]).toBe('Dr. New Tool Only');

      expect(db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO1001aaa')).toBeUndefined();
      const keptExcluded = db.prepare('SELECT sheet_excluded, sheet_row_index FROM guests WHERE pass_id = ?').get('SSO1002bbb') as {
        sheet_excluded: number;
        sheet_row_index: number | null;
      };
      expect(keptExcluded.sheet_excluded).toBe(1);
      expect(keptExcluded.sheet_row_index).toBeNull();

      // Sync #2 (assuming user sees New Tool Only on row 3, still deleted Untouched & Invited): zero appends!
      const updatedEv = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      appendedRowsHistory.length = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && url.includes(':append')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { values?: unknown[][] };
          appendedRowsHistory.push(parsed.values ?? []);
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Staying Guest', '919820111003', 'Yes', '', 'SSO1003ccc', 'FALSE', '', '', '', '', '', ''],
                ['Dr. New Tool Only', '919820111004', '', '', 'SSO1004ddd', 'FALSE', '', '', '', '', '', ''],
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const sync2 = await syncGoogleSheetForEvent(db, updatedEv, 'fake-token', 'secret-1', 'organiser@sso.org');
      expect(sync2.appendedToSheet).toBe(0);
      expect(appendedRowsHistory).toHaveLength(0);

      // Apps Script Bridge sync also omits sheet_excluded rows so Apps Script does not re-append them
      const bridgeRes = processBridgeSync(db, updatedEv, 'secret-1', {
        fullSnapshot: true,
        dirtyOnly: false,
        rows: [
          { rowIndex: 2, name: 'Dr. Staying Guest', phone: '919820111003', passId: 'SSO1003ccc', rsvp: 'Yes' },
          { rowIndex: 3, name: 'Dr. New Tool Only', phone: '919820111004', passId: 'SSO1004ddd', rsvp: '' },
        ],
      });
      expect(bridgeRes.updates.some((u) => u.passId === 'SSO1002bbb')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
    }
  });

  it('fixes unreceived invites on previous-tool import, supports history-only mark-invited, and sends personalised invites scannable at the door', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-personal-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;

      // 1. CSV exported with "Invite status (RSVP)" & "Invite Status" headers + blank invite inferred from RSVP/QR/checkin + untouched row
      const sheetLikeCsv = [
        'Name,Phone Number,Invite status (RSVP),QR sent,Pass ID,Checked in,Remarks',
        'Dr. Alpha,919820222001,delivered,,SSO2001aaa,FALSE,Speaker',
        'Dr. Beta,919820222002,Yes,12 Dec 2026 10:00,SSO2002bbb,FALSE,',
        'Dr. Gamma,919820222003,,12 Dec 2026 10:05,SSO2003ccc,FALSE,',
        'Dr. Delta,919820222004,,,SSO2004ddd,FALSE,No timestamp column',
      ].join('\n');

      const summaryInferred = importPreviousToolCsv(db, ev, sheetLikeCsv, {
        passIdSecret: 'test-personal-secret',
        actor: 'organiser@sso.org',
      });
      expect(summaryInferred.invitesSent).toBe(3); // Alpha (delivered), Beta (Yes), Gamma (QR sent inferred)
      expect(summaryInferred.saidYes).toBe(1);

      // Re-run with assumeAllInvited: true -> Delta is also marked invited with 0 WhatsApp sends
      const summaryAll = importPreviousToolCsv(db, ev, sheetLikeCsv, {
        passIdSecret: 'test-personal-secret',
        actor: 'organiser@sso.org',
        assumeAllInvited: true,
      });
      expect(summaryAll.invitesSent).toBe(4);
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c).toBe(0);

      // 2. Test mark-invited endpoint on fresh unreceived/failed guests
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, created_at, updated_at)
         VALUES
         (?, 'Dr. Unreceived 1', '919820333001', '9820333001', 'SSO3001aaa', 'not_invited', ?, ?),
         (?, 'Dr. Failed 2', '919820333002', '9820333002', 'SSO3002bbb', 'failed', ?, ?)`,
      ).run(evId, now, now, evId, now, now);

      const selectedRow = db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO3002bbb') as { id: number };
      const markSelRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/mark-invited`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'selected', guestIds: [selectedRow.id] }),
      });
      expect(markSelRes.status).toBe(200);
      const markSelJson = (await markSelRes.json()) as { updatedCount: number; counts: { inviteUnreceived: number } };
      expect(markSelJson.updatedCount).toBe(1);
      expect(markSelJson.counts.inviteUnreceived).toBe(1);

      const markAllRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/mark-invited`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'all_unreceived' }),
      });
      expect(markAllRes.status).toBe(200);
      const markAllJson = (await markAllRes.json()) as { updatedCount: number; counts: { inviteUnreceived: number } };
      expect(markAllJson.updatedCount).toBe(1);
      expect(markAllJson.counts.inviteUnreceived).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c).toBe(0);

      // Verify Pass IDs untouched
      expect(
        (db.prepare('SELECT pass_id FROM guests WHERE id = ?').get(selectedRow.id) as { pass_id: string }).pass_id,
      ).toBe('SSO3002bbb');

      // 3. Send personalised invite (in practice mode) with guest_name_and_note + guest_qr_pass to already-invited Dr. Alpha & Dr. Beta
      db.prepare('UPDATE events SET practice_mode = 1 WHERE id = ?').run(evId);
      const alpha = db.prepare('SELECT id, pass_id FROM guests WHERE pass_id = ?').get('SSO2001aaa') as {
        id: number;
        pass_id: string;
      };
      const beta = db.prepare('SELECT id, pass_id FROM guests WHERE pass_id = ?').get('SSO2002bbb') as {
        id: number;
        pass_id: string;
      };

      const persRes = await fetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [alpha.id, beta.id],
          templateName: 'sso_vip_personal_invite',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name_and_note',
          personalNote: 'Honoured to invite you as Guest of Honour.',
          headerMode: 'guest_qr_pass',
          saveAsEventDefault: true,
        }),
      });
      expect(persRes.status).toBe(200);
      const persJson = (await persRes.json()) as {
        ok: boolean;
        mode: string;
        sentCount: number;
        failedCount: number;
        event: { templateInvitePersonal: string; templateInvitePersonalBodyVars: string };
      };
      expect(persJson.ok).toBe(true);
      expect(persJson.mode).toBe('immediate');
      expect(persJson.sentCount).toBe(2);
      expect(persJson.failedCount).toBe(0);
      expect(persJson.event.templateInvitePersonal).toBe('sso_vip_personal_invite');
      expect(persJson.event.templateInvitePersonalBodyVars).toBe('guest_name_and_note');

      // Verify logs recorded exact personalised template & Alpha pass_status updated from guest_qr_pass header
      const persLogs = db
        .prepare("SELECT template_name FROM message_logs WHERE event_id = ? AND template_name = 'sso_vip_personal_invite'")
        .all(evId) as Array<{ template_name: string }>;
      expect(persLogs).toHaveLength(2);

      const alphaAfter = db.prepare('SELECT pass_id, pass_status FROM guests WHERE id = ?').get(alpha.id) as {
        pass_id: string;
        pass_status: string;
      };
      expect(alphaAfter.pass_id).toBe('SSO2001aaa');
      expect(alphaAfter.pass_status).toBe('practice');

      // 4. Verify door scanner checks in Dr. Alpha with the exact same Pass ID
      const scanLogin = await fetch(`${apiBase}/api/scan/${ev.slug}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: ev.staff_pin, staffName: 'VIP Gate' }),
      });
      const { token } = (await scanLogin.json()) as { token: string };
      const checkinRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ passId: alphaAfter.pass_id }),
      });
      expect(checkinRes.status).toBe(200);
      const checkinJson = (await checkinRes.json()) as { outcome: string; name: string };
      expect(checkinJson.outcome).toBe('welcome');
      expect(checkinJson.name).toBe('Dr. Alpha');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uploads Name+Contact CSV for personalised invite, auto-triggers QR on send, syncs to GSheet, and includes in reminders/checkin/thankyou', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-personal-csv-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      db.prepare(
        "UPDATE events SET practice_mode = 1, template_checkin = 'sso_checkin_welcome', template_thankyou = 'sso_thankyou' WHERE id = ?",
      ).run(evId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;

      // Seed one existing invited guest alongside the upcoming CSV upload
      const existingGuestId = Number(
        db
          .prepare(
            `INSERT INTO guests
             (event_id, name, phone, phone_last10, pass_id, pass_attempt, invite_status, invite_at, needs_sheet_sync, created_at, updated_at)
             VALUES (?, 'Existing Guest', '919800001111', '9800001111', 'SSO9001exi', 0, 'practice', '2026-10-01T10:00:00Z', 1, '2026-10-01T10:00:00Z', '2026-10-01T10:00:00Z')`,
          )
          .run(evId).lastInsertRowid,
      );

      // 1. Upload Name + Contact CSV via multipart form
      const csvContent = [
        'Name,Contact,Note',
        'VIP Meera Kapoor,9822223333,Chief Guest',
        'Dr. Vivek Joshi,9822224444,Speaker',
        'Existing Guest,9800001111,Matched',
      ].join('\n');

      const form = new FormData();
      form.append('file', new Blob([csvContent], { type: 'text/csv' }), 'vip-list.csv');

      const importRes = await fetch(`${apiBase}/api/organiser/events/${evId}/personalised-invite/import-csv`, {
        method: 'POST',
        body: form,
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        ok: boolean;
        addedCount: number;
        matchedExistingCount: number;
        guests: Array<{ id: number; name: string; phone: string; passId: string }>;
      };
      expect(importJson.ok).toBe(true);
      expect(importJson.addedCount).toBe(2);
      expect(importJson.matchedExistingCount).toBe(1);
      expect(importJson.guests).toHaveLength(3);

      const meera = importJson.guests.find((g) => g.name === 'VIP Meera Kapoor')!;
      const vivek = importJson.guests.find((g) => g.name === 'Dr. Vivek Joshi')!;
      expect(meera.passId).toBeTruthy();
      expect(vivek.passId).toBeTruthy();

      // 2. Send personalised invite with autoTriggerQr: true to only the two newly uploaded VIPs
      const sendRes = await fetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [meera.id, vivek.id],
          templateName: 'sso_vip_special',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'invite_image',
          autoTriggerQr: true,
        }),
      });
      expect(sendRes.status).toBe(200);
      const sendJson = (await sendRes.json()) as {
        ok: boolean;
        sentCount: number;
        qrSentCount: number;
        failedCount: number;
      };
      expect(sendJson.ok).toBe(true);
      expect(sendJson.sentCount).toBe(2);
      expect(sendJson.qrSentCount).toBe(2);
      expect(sendJson.failedCount).toBe(0);

      // Verify DB: invite_status & pass_status updated, sheet_excluded=0, needs_sheet_sync=1
      const meeraRow = db
        .prepare('SELECT invite_status, pass_status, sheet_excluded, needs_sheet_sync FROM guests WHERE id = ?')
        .get(meera.id) as {
        invite_status: string;
        pass_status: string;
        sheet_excluded: number;
        needs_sheet_sync: number;
      };
      expect(meeraRow.invite_status).toBe('practice');
      expect(meeraRow.pass_status).toBe('practice');
      expect(meeraRow.sheet_excluded).toBe(0);
      expect(meeraRow.needs_sheet_sync).toBe(1);

      // Verify both personalised invite & auto-triggered QR pass appear in message_logs
      const passLogs = db
        .prepare("SELECT guest_id, kind, template_name FROM message_logs WHERE event_id = ? AND guest_id IN (?, ?)")
        .all(evId, meera.id, vivek.id) as Array<{ guest_id: number; kind: string; template_name: string }>;
      expect(passLogs.filter((l) => l.kind === 'invite' && l.template_name === 'sso_vip_special')).toHaveLength(2);
      expect(passLogs.filter((l) => l.kind === 'pass' && l.template_name === ev.template_pass)).toHaveLength(2);

      // 3. Verify Google Sheet bridge sync exports VIP Meera Kapoor & Dr. Vivek Joshi into the same sheet
      const bridgeRes = processBridgeSync(db, ev, 'test-personal-csv-secret', {
        fullSnapshot: true,
        dirtyOnly: false,
        rows: [],
      });
      const updatedNames = bridgeRes.updates.map((u) => u.name);
      expect(updatedNames).toContain('VIP Meera Kapoor');
      expect(updatedNames).toContain('Dr. Vivek Joshi');
      expect(updatedNames).toContain('Existing Guest');
      const meeraBridge = bridgeRes.updates.find((u) => u.name === 'VIP Meera Kapoor')!;
      expect(meeraBridge.inviteRsvp).toBe('practice');
      expect(meeraBridge.qrSent).toContain('Practice');

      // 4. Verify Reminder 1 batch ("all_invited") includes both new CSV guests AND Existing Guest
      const remBatchRes = await fetch(`${apiBase}/api/organiser/events/${evId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'reminder_1', scope: 'pending', audience: 'all_invited' }),
      });
      expect(remBatchRes.status).toBe(201);
      const remBatchJson = (await remBatchRes.json()) as { totalCount: number; batchId: number };
      expect(remBatchJson.totalCount).toBe(3);

      const batchRow = db
        .prepare('SELECT guest_ids_json FROM send_batches WHERE id = ?')
        .get(remBatchJson.batchId) as { guest_ids_json: string };
      const remIds = JSON.parse(batchRow.guest_ids_json) as number[];
      expect(remIds).toContain(existingGuestId);
      expect(remIds).toContain(meera.id);
      expect(remIds).toContain(vivek.id);

      // Stop batch cleanly so thankyou batch can be created, then verify check-in + thankyou batch
      db.prepare("UPDATE send_batches SET status = 'completed' WHERE id = ?").run(remBatchJson.batchId);

      // 5. Verify door scanner checks in VIP Meera Kapoor using her Pass ID
      const scanLogin = await fetch(`${apiBase}/api/scan/${ev.slug}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: ev.staff_pin, staffName: 'VIP Gate' }),
      });
      const { token } = (await scanLogin.json()) as { token: string };
      const checkinRes = await fetch(`${apiBase}/api/scan/${ev.slug}/checkin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ passId: meera.passId }),
      });
      expect(checkinRes.status).toBe(200);
      const checkinJson = (await checkinRes.json()) as { outcome: string; name: string };
      expect(checkinJson.outcome).toBe('welcome');
      expect(checkinJson.name).toBe('VIP Meera Kapoor');

      // 6. Verify Thank-you batch ("checked_in") picks up VIP Meera Kapoor
      const tyBatchRes = await fetch(`${apiBase}/api/organiser/events/${evId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'thankyou', scope: 'pending', audience: 'checked_in' }),
      });
      expect(tyBatchRes.status).toBe(201);
      const tyBatchJson = (await tyBatchRes.json()) as { totalCount: number; batchId: number };
      expect(tyBatchJson.totalCount).toBe(1);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it(
    'handles 30-guest personalised CSV batch with auto-QR separately from normal unreceived invites while syncing all to GSheet and reminders/checkin/thankyou',
    async () => {
      const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-30-vip-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      db.prepare(
        "UPDATE events SET practice_mode = 1, send_concurrency = 8, send_rate_ms = 50, template_invite = 'sso_regular', template_pass = 'sso_qr_pass', template_reminder = 'sso_rem1', template_checkin = 'sso_checkin', template_thankyou = 'sso_ty' WHERE id = ?",
      ).run(evId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;

      // 1. Add 50 regular guests waiting for normal invite
      const normalRows = Array.from({ length: 50 }, (_, idx) => ({
        name: `Dr. Regular ${idx + 1}`,
        phone: `9198100${String(idx + 1).padStart(5, '0')}`,
        remarks: 'Normal list',
      }));
      const normalImportRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/commit-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: normalRows, invalidRows: [] }),
      });
      expect(normalImportRes.status).toBe(200);
      expect(((await normalImportRes.json()) as { added: number }).added).toBe(50);

      // 2. Upload 30-guest BOM-prefixed Name + Contact CSV for Personalised Invite
      const vipLines = ['\uFEFFName,Contact'];
      for (let i = 1; i <= 30; i++) {
        vipLines.push(`Dr. VIP ${i},98200${String(i).padStart(5, '0')}`);
      }
      const vipForm = new FormData();
      vipForm.append('file', new Blob([vipLines.join('\n')], { type: 'text/csv' }), 'vip-30.csv');

      const vipImportRes = await fetch(`${apiBase}/api/organiser/events/${evId}/personalised-invite/import-csv`, {
        method: 'POST',
        body: vipForm,
      });
      expect(vipImportRes.status).toBe(200);
      const vipImportJson = (await vipImportRes.json()) as {
        ok: boolean;
        addedCount: number;
        guests: Array<{ id: number; name: string; passId: string }>;
      };
      expect(vipImportJson.ok).toBe(true);
      expect(vipImportJson.addedCount).toBe(30);
      expect(vipImportJson.guests).toHaveLength(30);

      // 3. Click Send for the 30 VIPs (> 15 -> queues invite_personal background batch with autoTriggerQr: true)
      const vipSendRes = await fetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: vipImportJson.guests.map((g) => g.id),
          templateName: 'sso_vip_personal',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'invite_image',
          autoTriggerQr: true,
        }),
      });
      expect(vipSendRes.status).toBe(201);
      const vipSendJson = (await vipSendRes.json()) as { ok: boolean; mode: string; batchId: number; totalCount: number };
      expect(vipSendJson.mode).toBe('batch');
      expect(vipSendJson.totalCount).toBe(30);

      // Run batch worker to process all 30 VIPs (personalised invite + auto-triggered QR pass)
      const ranVip = await processNextRunningBatch(db, apiBase);
      expect(ranVip).toBe(true);

      const vipBatch = db
        .prepare('SELECT kind, status, processed_count, sent_count, failed_count FROM send_batches WHERE id = ?')
        .get(vipSendJson.batchId) as {
        kind: string;
        status: string;
        processed_count: number;
        sent_count: number;
        failed_count: number;
      };
      expect(vipBatch.kind).toBe('invite_personal');
      expect(vipBatch.status).toBe('completed');
      expect(vipBatch.processed_count).toBe(30);
      expect(vipBatch.sent_count).toBe(30);
      expect(vipBatch.failed_count).toBe(0);

      // Verify auto-QR logs & DB counts: 30 VIPs received personalised invite + QR pass; 50 normal still await regular invite
      const qrLogCount = (
        db.prepare("SELECT COUNT(*) AS c FROM message_logs WHERE event_id = ? AND kind = 'pass'").get(evId) as { c: number }
      ).c;
      expect(qrLogCount).toBe(30);

      const guestsSummaryRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests?page=1&pageSize=10`);
      const guestsSummary = (await guestsSummaryRes.json()) as {
        counts: { total: number; inviteSent: number; inviteUnreceived: number; qrSent: number };
      };
      expect(guestsSummary.counts.total).toBe(80);
      expect(guestsSummary.counts.inviteSent).toBe(30);
      expect(guestsSummary.counts.inviteUnreceived).toBe(50);
      expect(guestsSummary.counts.qrSent).toBe(30);

      // 4. Trigger regular invite batch -> targets ONLY the 50 normal guests, never the 30 VIPs
      const normalBatchRes = await fetch(`${apiBase}/api/organiser/events/${evId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'invite', scope: 'pending' }),
      });
      expect(normalBatchRes.status).toBe(201);
      const normalBatchJson = (await normalBatchRes.json()) as { batchId: number; totalCount: number };
      expect(normalBatchJson.totalCount).toBe(50);

      await processNextRunningBatch(db, apiBase, async (_ev, guest) => {
        db.prepare("UPDATE guests SET invite_status = 'practice', needs_sheet_sync = 1, updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          guest.id,
        );
        return { ok: true };
      });

      // 5. GSheet sync exports all 80 guests (50 regular + 30 VIPs with Pass ID & QR sent)
      const bridgeRes = processBridgeSync(db, ev, 'test-30-vip-secret', {
        fullSnapshot: true,
        dirtyOnly: false,
        rows: [],
      });
      expect(bridgeRes.updates).toHaveLength(80);
      const vipRowInSheet = bridgeRes.updates.find((u) => u.name === 'Dr. VIP 15')!;
      expect(vipRowInSheet.passId).toBeTruthy();
      expect(vipRowInSheet.qrSent).toContain('Practice');

      // 6. Reminder 1 ("all_invited") sends to ALL 80 guests together
      const remRes = await fetch(`${apiBase}/api/organiser/events/${evId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'reminder_1', scope: 'pending', audience: 'all_invited' }),
      });
      expect(remRes.status).toBe(201);
      expect(((await remRes.json()) as { totalCount: number }).totalCount).toBe(80);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('preserves invited history on previous Google Sheet sync, supports .xlsx previous-tool uploads, and supports markAsInvited in commit-import', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-prev-sheet-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const originalFetch = globalThis.fetch;

    try {
      const evId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare("UPDATE events SET sheet_id = 'sheet-prev-123', sheet_tab = 'qr_invite' WHERE id = ?").run(evId);

      // Seed one previously-imported row that accidentally landed as not_invited (e.g. synced without checkbox earlier)
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, sheet_row_index, created_at, updated_at)
         VALUES (?, 'Dr. Already Synced Uninvited', '919820700001', '9820700001', 'SSO7001aaa', 'not_invited', 2, ?, ?)`,
      ).run(evId, now, now);

      let sheetBatchUpdates: Array<{ range: string; values: unknown[][] }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Already Synced Uninvited', '919820700001', '', '', 'SSO7001aaa', 'FALSE', '', '', '', ''],
                ['Dr. Prev Blank Row', '919820700002', '', '', 'SSO7002bbb', 'FALSE', '', '', '', 'Prior sheet'],
                ['Dr. Prev Said Yes QR', '919820700003', 'Yes', '11 Dec 2026 15:30', 'SSO7003ccc', 'TRUE', '12 Dec 2026 09:45', 'Desk A', 'Yes', 'VIP'],
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(':batchUpdate')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { data: Array<{ range: string; values: unknown[][] }> };
          sheetBatchUpdates = parsed.data;
          return new Response(JSON.stringify({ totalUpdatedCells: parsed.data.length }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      // Sync via API with assumeAllInvited: true -> upgrades existing uninvited row + imports new rows with history intact
      const syncRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/sheets/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Google-Access-Token': 'mock-oauth-token',
        },
        body: JSON.stringify({ assumeAllInvited: true }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { ok: boolean; imported: number; markedInvited: number };
      expect(syncJson.ok).toBe(true);
      expect(syncJson.imported).toBe(2);
      expect(syncJson.markedInvited).toBe(3);

      const g1 = db.prepare('SELECT invite_status FROM guests WHERE pass_id = ?').get('SSO7001aaa') as GuestRow;
      const g2 = db.prepare('SELECT invite_status, rsvp, pass_status FROM guests WHERE pass_id = ?').get('SSO7002bbb') as GuestRow;
      const g3 = db.prepare('SELECT invite_status, rsvp, pass_status, pass_claimed_for_rsvp_at, checked_in_at, checked_in_by, reminder_count FROM guests WHERE pass_id = ?').get('SSO7003ccc') as GuestRow;

      expect(g1.invite_status).toBe('sent');
      expect(g2.invite_status).toBe('sent');
      expect(g2.rsvp).toBe('');
      expect(g3.invite_status).toBe('sent');
      expect(g3.rsvp).toBe('yes');
      expect(g3.pass_status).toBe('sent');
      expect(g3.pass_claimed_for_rsvp_at).toBeTruthy();
      expect(g3.checked_in_at).toBe('2026-12-12T04:15:00.000Z'); // 12 Dec 2026 09:45 IST
      expect(g3.checked_in_by).toBe('Desk A');
      expect(g3.reminder_count).toBe(1);
      // QR pass must NOT be re-triggered automatically
      expect(claimPassForYes(db, (db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO7003ccc') as { id: number }).id, '')).toBe(false);
      // Batch update reflected 'sent' back on blank rows instead of wiping 'Yes'
      expect(sheetBatchUpdates.some((u) => u.range === "'qr_invite'!C2" && u.values[0][0] === 'sent')).toBe(true);
      expect(sheetBatchUpdates.some((u) => u.range === "'qr_invite'!C4" && u.values[0][0] === 'No')).toBe(false);

      // Zero WhatsApp messages logged during previous-sheet sync
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c).toBe(0);

      // 2. Test .xlsx file upload on /guests/import-previous with ExcelJS
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Previous');
      ws.addRow(['Name', 'Phone', 'Pass ID', 'Invite sent at', 'RSVP', 'QR pass sent at']);
      ws.addRow(['Dr. Excel Blank Invite', '919820700004', 'SSO7004ddd', '', '', '']);
      ws.addRow([
        'Dr. Excel With Date',
        '919820700005',
        'SSO7005eee',
        new Date(Date.UTC(2026, 11, 11, 10, 0, 0)), // wall-clock IST date stored by ExcelJS
        'Yes',
        new Date(Date.UTC(2026, 11, 11, 10, 5, 0)),
      ]);
      const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

      const form = new FormData();
      form.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'previous.xlsx');
      form.append('assumeAllInvited', 'true');

      const prevXlsxRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/guests/import-previous`, {
        method: 'POST',
        body: form,
      });
      expect(prevXlsxRes.status).toBe(200);
      const prevXlsxJson = (await prevXlsxRes.json()) as {
        ok: boolean;
        summary: { imported: number; invitesSent: number; saidYes: number; qrPassesSent: number };
        eventCounts: { inviteUnreceived: number };
      };
      expect(prevXlsxJson.ok).toBe(true);
      expect(prevXlsxJson.summary.imported).toBe(2);
      expect(prevXlsxJson.summary.invitesSent).toBe(2);
      expect(prevXlsxJson.summary.saidYes).toBe(1);
      expect(prevXlsxJson.summary.qrPassesSent).toBe(1);
      expect(prevXlsxJson.eventCounts.inviteUnreceived).toBe(0);

      const g5 = db.prepare('SELECT invite_at, pass_at FROM guests WHERE pass_id = ?').get('SSO7005eee') as GuestRow;
      expect(g5.invite_at).toBe('2026-12-11T04:30:00.000Z');
      expect(g5.pass_at).toBe('2026-12-11T04:35:00.000Z');

      // 3. Test regular commit-import with markAsInvited: true
      const commitRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/guests/commit-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [{ name: 'Dr. Regular Already Invited', phone: '919820700006', remarks: 'Previous list' }],
          invalidRows: [],
          markAsInvited: true,
        }),
      });
      expect(commitRes.status).toBe(200);
      const commitJson = (await commitRes.json()) as { added: number; markAsInvited: boolean };
      expect(commitJson.added).toBe(1);
      expect(commitJson.markAsInvited).toBe(true);

      const g6 = db.prepare('SELECT invite_status FROM guests WHERE phone = ?').get('919820700006') as GuestRow;
      expect(g6.invite_status).toBe('sent');
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('guards 0-variable sso_andheri_invite_ver4 against guest_name mismatch and delivers invite without QR when autoTriggerQr is false', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-ver4-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const originalFetch = globalThis.fetch;

    try {
      const evId = seedTestEvent(db, 'live');
      saveTubelightCredentials(db, 'testuser', 'testpass');

      const sentPayloads: Array<{ template_name: string; body_params: string[]; header_params: string[] }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/authentication/login')) {
          return new Response(JSON.stringify({ accessToken: 'mock-tl-token' }), { status: 200 });
        }
        if (url.includes('/retreive/template')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  name: 'sso_andheri_invite_ver4',
                  language: 'en',
                  status: 'APPROVED',
                  components: [
                    { type: 'HEADER', format: 'IMAGE' },
                    { type: 'BODY', text: 'You are cordially invited to SSO Andheri inauguration. Reply Yes to confirm.' },
                  ],
                },
                {
                  name: 'sso_andheri_pass_attendance_confirm_v3',
                  language: 'en',
                  status: 'APPROVED',
                  components: [
                    { type: 'HEADER', format: 'IMAGE' },
                    { type: 'BODY', text: 'Dear {{1}}, here is your QR entry pass.' },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/whatsapp/api/v1/bulk/send')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            message: { template_name: string; body_params: string[]; header_params: string[] };
          };
          sentPayloads.push(parsed.message);
          return new Response(JSON.stringify({ status: 'success', request_id: 'wamid_ver4_ok' }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      // Even if bodyVarsMode='guest_name' is accidentally passed for 0-var sso_andheri_invite_ver4,
      // sendWhatsAppTemplate enforces body_params=[] matching Tubelight's approved template spec
      const tplRes = await sendWhatsAppTemplate(db, {
        toPhone: '919820777001',
        guestName: 'Dr. VIP Ver4',
        templateName: 'sso_andheri_invite_ver4',
        language: 'en',
        headerImageUrl: 'https://events.example.org/api/public/events/sso-andheri/invite-image.png',
        practiceMode: false,
        bodyVarsMode: 'guest_name',
      });
      expect(tplRes.ok).toBe(true);
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].template_name).toBe('sso_andheri_invite_ver4');
      expect(sentPayloads[0].body_params).toEqual([]);

      // Also verify /send-personalised-invite with templateName=sso_andheri_invite_ver4 & omitted bodyVarsMode
      // sends ONLY the invite (no QR) when autoTriggerQr is false and does not overwrite pass_status
      db.prepare('UPDATE events SET practice_mode = 1 WHERE id = ?').run(evId);
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. Personal Invite Only', '919820777002', '9820777002', 'SSO7772abc', ?, ?)`,
      ).run(evId, now, now);
      const gRow = db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO7772abc') as { id: number };

      const persRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [gRow.id],
          templateName: 'sso_andheri_invite_ver4',
          headerMode: 'invite_image',
          autoTriggerQr: false,
        }),
      });
      expect(persRes.status).toBe(200);
      const persJson = (await persRes.json()) as { sentCount: number; qrSentCount: number };
      expect(persJson.sentCount).toBe(1);
      expect(persJson.qrSentCount).toBe(0);

      const gAfter = db.prepare('SELECT invite_status, pass_status FROM guests WHERE id = ?').get(gRow.id) as GuestRow;
      expect(gAfter.invite_status).toBe('practice');
      expect(gAfter.pass_status).toBe('not_sent');
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('adds and mirrors Invite Sent (Yes with IST / No / Failed / Practice) column in Google Sheets and respects explicit Invite Sent on sync', async () => {
    const db = createDatabase(':memory:');
    const originalFetch = globalThis.fetch;
    try {
      const evId = seedTestEvent(db, 'live');
      const now = '2026-12-14T10:00:00.000Z';
      db.prepare("UPDATE events SET sheet_id = 'sheet-invite-col-1', sheet_tab = 'qr_invite' WHERE id = ?").run(evId);

      // Seed 4 guests covering all Invite Sent states
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, invite_at, rsvp, sheet_row_index, needs_sheet_sync, created_at, updated_at)
         VALUES
         (?, 'Dr. Rsvp Yes', '919820810001', '9820810001', 'SSO8101aaa', 'sent', ?, 'yes', 2, 1, ?, ?),
         (?, 'Dr. Not Invited Yet', '919820810002', '9820810002', 'SSO8102bbb', 'not_invited', NULL, '', 3, 1, ?, ?),
         (?, 'Dr. Failed Invite', '919820810003', '9820810003', 'SSO8103ccc', 'failed', NULL, '', 4, 1, ?, ?),
         (?, 'Dr. Practice Invite', '919820810004', '9820810004', 'SSO8104ddd', 'practice', ?, '', 5, 1, ?, ?)`,
      ).run(evId, now, now, now, evId, now, now, evId, now, now, evId, now, now, now);

      const gRows = db.prepare('SELECT * FROM guests WHERE event_id = ? ORDER BY id ASC').all(evId) as GuestRow[];
      expect(formatInviteSentCell(gRows[0])).toBe('Yes (14 Dec 2026, 15:30)');
      expect(formatInviteSentCell(gRows[1])).toBe('No');
      expect(formatInviteSentCell(gRows[2])).toBe('Failed');
      expect(formatInviteSentCell(gRows[3])).toBe('Practice (14 Dec 2026, 15:30)');

      let capturedHeadersPut: string[] = [];
      let capturedBatch: Array<{ range: string; values: unknown[][] }> = [];
      let whatsappSends = 0;

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('tubelight')) {
          whatsappSends++;
          return new Response(JSON.stringify({}), { status: 500 });
        }
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { values?: string[][] };
          capturedHeadersPut = parsed.values?.[0] ?? [];
          return new Response(JSON.stringify({ updatedCells: capturedHeadersPut.length }), { status: 200 });
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Rsvp Yes', '919820810001', 'Yes', '', 'SSO8101aaa', 'FALSE', '', '', '', '', '', ''],
                ['Dr. Not Invited Yet', '919820810002', '', '', 'SSO8102bbb', 'FALSE', '', '', '', '', '', ''],
                ['Dr. Failed Invite', '919820810003', '', '', 'SSO8103ccc', 'FALSE', '', '', '', '', '', ''],
                ['Dr. Practice Invite', '919820810004', '', '', 'SSO8104ddd', 'FALSE', '', '', '', '', '', ''],
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(':batchUpdate')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { data: Array<{ range: string; values: unknown[][] }> };
          capturedBatch = parsed.data;
          return new Response(JSON.stringify({ totalUpdatedCells: parsed.data.length }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      const sync1 = await syncGoogleSheetForEvent(db, ev, 'mock-oauth', 'secret-1', 'test@sso.org');
      expect(sync1.mirrored).toBe(4);
      expect(capturedHeadersPut[12]).toBe('Invite Sent');
      expect(capturedBatch.find((c) => c.range === "'qr_invite'!M2")?.values?.[0]?.[0]).toBe('Yes (14 Dec 2026, 15:30)');
      expect(capturedBatch.find((c) => c.range === "'qr_invite'!M3")?.values?.[0]?.[0]).toBe('No');
      expect(capturedBatch.find((c) => c.range === "'qr_invite'!M4")?.values?.[0]?.[0]).toBe('Failed');
      expect(capturedBatch.find((c) => c.range === "'qr_invite'!M5")?.values?.[0]?.[0]).toBe('Practice (14 Dec 2026, 15:30)');

      // Now simulate adding 2 new rows directly in Google Sheets with Invite Sent = Yes vs No (no WhatsApp sent)
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('fields=sheets.properties.title')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: 'qr_invite' } }] }), { status: 200 });
        }
        if (url.includes('/values/') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              values: [
                [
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
                ],
                ['Dr. Sheet Marked Sent', '919820810005', '', '', 'SSO8105eee', 'FALSE', '', '', '', '', '', '', 'Yes (14 Dec 2026, 16:00)'],
                ['Dr. Sheet Marked Not', '919820810006', 'Yes', '', 'SSO8106fff', 'FALSE', '', '', '', '', '', '', 'No'],
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(':batchUpdate')) {
          return new Response(JSON.stringify({ totalUpdatedCells: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const sync2 = await syncGoogleSheetForEvent(db, ev, 'mock-oauth', 'secret-1', 'test@sso.org');
      expect(sync2.imported).toBe(2);
      const markedSent = db.prepare('SELECT invite_status, invite_at FROM guests WHERE pass_id = ?').get('SSO8105eee') as GuestRow;
      const markedNot = db.prepare('SELECT invite_status, rsvp FROM guests WHERE pass_id = ?').get('SSO8106fff') as GuestRow;
      expect(markedSent.invite_status).toBe('sent');
      expect(markedSent.invite_at).toBeTruthy();
      expect(markedNot.invite_status).toBe('not_invited');
      expect(markedNot.rsvp).toBe(''); // Stale Yes in RSVP still safely ignored when Invite Sent is No
      expect(whatsappSends).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
    }
  });

  it('auto-selects Main Event QR tab in multi-sheet Excel workbooks and connects QR passes, PRO outcome, wrapped timestamps, and Checked-in flags to the dashboard', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-multisheet-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');

      // Seed one pre-existing guest without QR pass yet (to verify updateExisting sync)
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, pass_status, created_at, updated_at)
         VALUES (?, 'Dr. Existing Sync', '919820990001', '9820990001', 'SSO9901old', 'sent', 'not_sent', ?, ?)`,
      ).run(evId, now, now);

      // Build a multi-tab Excel workbook modeled after Andheri Launch (Workbook Index first, Summary second, Main Event QR third with title banner on row 1)
      const wb = new ExcelJS.Workbook();
      const idxSheet = wb.addWorksheet('Workbook Index');
      idxSheet.addRow(['Andheri Launch — Workbook Index']);
      idxSheet.addRow(['Tab', 'Sheet Name', 'Purpose']);
      idxSheet.addRow([1, 'Lead Funnel Summary', 'Summary funnel']);
      idxSheet.addRow([2, 'Main Event QR', 'Main QR guest list']);

      const summarySheet = wb.addWorksheet('Lead Funnel Summary');
      summarySheet.addRow(['Stage', 'Count']);
      summarySheet.addRow(['Total Invited', 120]);

      const qrSheet = wb.addWorksheet('Main Event QR');
      qrSheet.addRow(['Andheri Launch — Main Event QR Guest List']);
      qrSheet.addRow(['Name', 'Phone Number', 'PRO outcome', 'Main Event QR', 'Pass ID', 'Checked in', 'Reminder status']);
      qrSheet.addRow([
        'Dr. Existing Sync',
        '9820990001',
        'Yes',
        'QR Sent (13 Dec 2026, 12:01)',
        'SSO9901new',
        'TRUE',
        'Delivered',
      ]);
      qrSheet.addRow([
        'Dr. MultiSheet New',
        '+91 98209 90002',
        'Confirmed',
        'Sent',
        'SSO9902bbb',
        'FALSE',
        '',
      ]);
      qrSheet.addRow([
        'Dr. Pending Only',
        '9820990003',
        '',
        'Not Sent',
        '',
        'FALSE',
        '',
      ]);

      const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

      // 1. Test "Import CSV / Excel" flow (preview-import -> commit-import with updateExisting)
      const previewForm = new FormData();
      previewForm.append(
        'file',
        new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        'andheri-launch.xlsx',
      );
      const previewRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/preview-import`, {
        method: 'POST',
        body: previewForm,
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        sheetName: string;
        availableSheets: string[];
        newRows: Array<{ name: string; passId?: string; passSent?: boolean }>;
        duplicateRows: Array<{ name: string; hasUpdatableStatuses?: boolean; passSent?: boolean }>;
        invalidRows: Array<unknown>;
        detectedHistory: { hasHistoryColumns: boolean; qrPassesSent: number; saidYes: number; checkedIn: number };
      };
      expect(previewJson.sheetName).toBe('Main Event QR');
      expect(previewJson.availableSheets).toEqual(['Workbook Index', 'Lead Funnel Summary', 'Main Event QR']);
      expect(previewJson.newRows).toHaveLength(2);
      expect(previewJson.duplicateRows).toHaveLength(1);
      expect(previewJson.duplicateRows[0].hasUpdatableStatuses).toBe(true);
      expect(previewJson.detectedHistory.hasHistoryColumns).toBe(true);
      expect(previewJson.detectedHistory.qrPassesSent).toBe(2);
      expect(previewJson.detectedHistory.saidYes).toBe(2);
      expect(previewJson.detectedHistory.checkedIn).toBe(1);

      const commitRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests/commit-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: previewJson.newRows,
          duplicateRows: previewJson.duplicateRows,
          invalidRows: previewJson.invalidRows,
          applyImportedStatuses: true,
          updateExisting: true,
        }),
      });
      expect(commitRes.status).toBe(200);
      const commitJson = (await commitRes.json()) as {
        added: number;
        updated: number;
        counts: { total: number; qrSent: number; saidYes: number; checkedIn: number };
      };
      expect(commitJson.added).toBe(2);
      expect(commitJson.updated).toBe(1);
      expect(commitJson.counts.total).toBe(3);
      expect(commitJson.counts.qrSent).toBe(2);
      expect(commitJson.counts.saidYes).toBe(2);
      expect(commitJson.counts.checkedIn).toBe(1);

      const syncedRow = db.prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?').get(evId, '919820990001') as GuestRow;
      expect(syncedRow.pass_id).toBe('SSO9901new');
      expect(syncedRow.pass_status).toBe('sent');
      expect(syncedRow.pass_at).toBe('2026-12-13T06:31:00.000Z'); // 12:01 IST -> 06:31 UTC
      expect(syncedRow.checked_in_at).toBeTruthy();

      const newQrRow = db.prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?').get(evId, '919820990002') as GuestRow;
      expect(newQrRow.pass_id).toBe('SSO9902bbb');
      expect(newQrRow.pass_status).toBe('sent');
      expect(newQrRow.rsvp).toBe('yes');

      const pendingRow = db.prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ?').get(evId, '919820990003') as GuestRow;
      expect(pendingRow.pass_status).toBe('not_sent');
      expect(pendingRow.pass_id).toMatch(/^SSO/);

      // 2. Test "Import from previous tool" on a fresh event using the exact same multi-tab workbook
      const ev2Id = seedTestEvent(db, 'live');
      const prevForm = new FormData();
      prevForm.append(
        'file',
        new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        'andheri-launch.xlsx',
      );
      const prevRes = await fetch(`${apiBase}/api/organiser/events/${ev2Id}/guests/import-previous`, {
        method: 'POST',
        body: prevForm,
      });
      expect(prevRes.status).toBe(200);
      const prevJson = (await prevRes.json()) as {
        ok: boolean;
        sheetName: string;
        summary: { imported: number; qrPassesSent: number; saidYes: number; checkedIn: number };
        eventCounts: { total: number; qrSent: number; checkedIn: number };
      };
      expect(prevJson.ok).toBe(true);
      expect(prevJson.sheetName).toBe('Main Event QR');
      expect(prevJson.summary.imported).toBe(3);
      expect(prevJson.summary.qrPassesSent).toBe(2);
      expect(prevJson.summary.saidYes).toBe(2);
      expect(prevJson.summary.checkedIn).toBe(1);
      expect(prevJson.eventCounts.qrSent).toBe(2);
      expect(prevJson.eventCounts.checkedIn).toBe(1);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports uploading a personalised invite image or sending without an image in personalised invite flows', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-personal-img-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const originalFetch = globalThis.fetch;

    try {
      const evId = seedTestEvent(db, 'live');
      // Switch event to live (non-practice) mode with Tubelight credentials so real template payloads are built
      db.prepare('UPDATE events SET practice_mode = 0 WHERE id = ?').run(evId);
      saveTubelightCredentials(db, 'testuser', 'testpass');

      const now = new Date().toISOString();
      const guestRes = db
        .prepare(
          `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
           VALUES (?, 'Dr. Custom Media Guest', '919820771122', '9820771122', 'SSO7711abc', ?, ?)`,
        )
        .run(evId, now, now);
      const guestId = Number(guestRes.lastInsertRowid);

      const sentPayloads: Array<{ header_params?: string[]; body_params?: string[]; template_name?: string }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('tubelightcommunications.com/api/authentication/login')) {
          return new Response(JSON.stringify({ accessToken: 'tok-personal-test' }), { status: 200 });
        }
        if (url.includes('retreive/template')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  template_name: 'vip_personal_img',
                  language: 'en',
                  status: 'APPROVED',
                  components: [
                    { type: 'HEADER', format: 'IMAGE' },
                    { type: 'BODY', text: 'Dear {{1}}, join us: {{2}}' },
                  ],
                },
                {
                  template_name: 'vip_personal_text_only',
                  language: 'en',
                  status: 'APPROVED',
                  components: [{ type: 'BODY', text: 'Dear {{1}}, welcome!' }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('bulk/send')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            message?: { header_params?: string[]; body_params?: string[]; template_name?: string };
          };
          if (parsed.message) sentPayloads.push(parsed.message);
          return new Response(JSON.stringify({ messages: [{ id: `wamid_${sentPayloads.length}` }] }), { status: 200 });
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      // 1. Reject custom_upload before any image is uploaded
      const missingRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'custom_upload',
        }),
      });
      expect(missingRes.status).toBe(400);

      // 2. Upload a valid minimal PNG specifically for personalised invites
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      ]);
      const uploadForm = new FormData();
      uploadForm.append('file', new Blob([pngBytes], { type: 'image/png' }), 'vip-banner.png');
      const uploadRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/personal-invite-image`, {
        method: 'POST',
        body: uploadForm,
      });
      expect(uploadRes.status).toBe(200);
      const uploadJson = (await uploadRes.json()) as {
        ok: boolean;
        event: { slug: string; hasUploadedInviteImage: boolean; hasUploadedPersonalInviteImage: boolean };
      };
      expect(uploadJson.ok).toBe(true);
      expect(uploadJson.event.hasUploadedPersonalInviteImage).toBe(true);
      expect(uploadJson.event.hasUploadedInviteImage).toBe(false);

      // Verify public personalised invite image route serves exact bytes
      const publicImgRes = await originalFetch(
        `${apiBase}/api/public/events/${encodeURIComponent(uploadJson.event.slug)}/personal-invite-image.png`,
      );
      expect(publicImgRes.status).toBe(200);
      expect(publicImgRes.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await publicImgRes.arrayBuffer())).toEqual(pngBytes);

      // 3. Send test + real personalised invite with custom_upload
      const testUploadRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/test-template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'invite_personal',
          phone: '9820771122',
          sampleName: 'Dr. Custom Media Guest',
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name_and_note',
          personalNote: 'Special VIP seating',
          headerMode: 'custom_upload',
        }),
      });
      expect(testUploadRes.status).toBe(200);
      expect(sentPayloads[0]?.header_params?.[0]).toContain('/personal-invite-image.png');
      expect(sentPayloads[0]?.body_params).toEqual(['Dr. Custom Media Guest', 'Special VIP seating']);

      const sendUploadRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name_and_note',
          personalNote: 'Front row reserved',
          headerMode: 'custom_upload',
        }),
      });
      expect(sendUploadRes.status).toBe(200);
      const sendUploadJson = (await sendUploadRes.json()) as { sentCount: number };
      expect(sendUploadJson.sentCount).toBe(1);
      expect(sentPayloads[1]?.header_params?.[0]).toContain('/personal-invite-image.png');

      // 4a. A template with a picture at the top must NOT go out with no_image: WhatsApp drops it.
      //     The server refuses with a clear message and nothing is posted to Tubelight.
      const blockedNoImgRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'no_image',
          autoTriggerQr: false,
        }),
      });
      expect(blockedNoImgRes.status).toBe(400);
      expect(((await blockedNoImgRes.json()) as { error: string }).error).toContain('Upload personalised image');
      const blockedTestRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/test-template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'invite_personal',
          phone: '9820771122',
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'no_image',
        }),
      });
      expect(blockedTestRes.status).toBe(400);
      expect(sentPayloads).toHaveLength(2);

      // 4b. The same picture template with the regular event invitation image is sent with a picture link.
      const sendRegularImgRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_personal_img',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'invite_image',
          autoTriggerQr: false,
        }),
      });
      expect(sendRegularImgRes.status).toBe(200);
      expect(((await sendRegularImgRes.json()) as { sentCount: number }).sentCount).toBe(1);
      expect(sentPayloads).toHaveLength(3);
      expect(sentPayloads[2]?.template_name).toBe('vip_personal_img');
      expect(sentPayloads[2]?.header_params?.[0]).toMatch(/^https?:\/\//);

      // 4c. A text-only template with no_image is sent with no picture,
      //     and neither regular invite nor QR pass is sent
      const sendNoImgRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_personal_text_only',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'no_image',
          autoTriggerQr: false,
        }),
      });
      expect(sendNoImgRes.status).toBe(200);
      const sendNoImgJson = (await sendNoImgRes.json()) as { sentCount: number; qrSentCount: number };
      expect(sendNoImgJson.sentCount).toBe(1);
      expect(sendNoImgJson.qrSentCount).toBe(0);
      expect(sentPayloads).toHaveLength(4);
      expect(sentPayloads[3]?.template_name).toBe('vip_personal_text_only');
      expect(sentPayloads[3]?.header_params).toEqual([]);
      expect(sentPayloads[3]?.body_params).toEqual(['Dr. Custom Media Guest']);
      const guestAfterPersonal = db.prepare('SELECT invite_status, pass_status FROM guests WHERE id = ?').get(guestId) as {
        invite_status: string;
        pass_status: string;
      };
      expect(guestAfterPersonal.invite_status).toBe('sent');
      expect(guestAfterPersonal.pass_status).toBe('not_sent');
      expect(explainWhatsAppError('header mismatch', '132012')).toContain('Upload personalised image');
      expect(explainWhatsAppError('header localizable_params', '132000')).toContain('Upload personalised image');

      // 5. Delete uploaded personalised image and confirm custom_upload is rejected again
      const delRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/personal-invite-image`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as { event: { hasUploadedPersonalInviteImage: boolean } };
      expect(delJson.event.hasUploadedPersonalInviteImage).toBe(false);

      const publicImgAfterDel = await originalFetch(
        `${apiBase}/api/public/events/${encodeURIComponent(uploadJson.event.slug)}/personal-invite-image.png`,
      );
      expect(publicImgAfterDel.status).toBe(404);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('deletes ALL guests from an event at once, stops running batches, records tombstones, and preserves event config', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-delete-all-secret', webhookToken: 'test-webhook' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      const oldUpdatedAt = '2026-12-01T00:00:00.000Z';
      db.prepare('UPDATE events SET created_at = ?, updated_at = ? WHERE id = ?').run(oldUpdatedAt, oldUpdatedAt, evId);

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES
         (?, 'Dr. First Wipe', '919820660001', '9820660001', 'SSO6601aaa', ?, ?),
         (?, 'Dr. Second Wipe', '919820660002', '9820660002', 'SSO6602bbb', ?, ?),
         (?, 'Dr. Third Wipe', '919820660003', '9820660003', 'SSO6603ccc', ?, ?)`,
      ).run(evId, now, now, evId, now, now, evId, now, now);

      db.prepare(
        `INSERT INTO send_batches (event_id, kind, status, guest_ids_json, total_count, started_by, created_at, updated_at)
         VALUES (?, 'invite', 'running', '[1,2,3]', 3, 'organiser@test.com', ?, ?)`,
      ).run(evId, now, now);

      const delAllRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests`, {
        method: 'DELETE',
      });
      expect(delAllRes.status).toBe(200);
      const delAllJson = (await delAllRes.json()) as {
        ok: boolean;
        deletedCount: number;
        stoppedBatches: number;
        counts: { total: number };
      };
      expect(delAllJson.ok).toBe(true);
      expect(delAllJson.deletedCount).toBe(3);
      expect(delAllJson.stoppedBatches).toBe(1);
      expect(delAllJson.counts.total).toBe(0);

      // Verify guests table empty, tombstones recorded, batch stopped, and event kept intact with bumped updated_at
      const remaining = (db.prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ?').get(evId) as { cnt: number }).cnt;
      expect(remaining).toBe(0);
      const tombstones = (db.prepare('SELECT COUNT(*) AS cnt FROM deleted_guests WHERE event_id = ?').get(evId) as { cnt: number }).cnt;
      expect(tombstones).toBe(3);
      const batchStatus = (db.prepare('SELECT status FROM send_batches WHERE event_id = ?').get(evId) as { status: string }).status;
      expect(batchStatus).toBe('stopped');
      const evRow = db.prepare('SELECT created_at, updated_at FROM events WHERE id = ?').get(evId) as {
        created_at: string;
        updated_at: string;
      };
      expect(evRow.updated_at).not.toBe(evRow.created_at);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Production hardening: allowlist RBAC, cloud restart restore, multi-live QR arbitration, sheet write queue', () => {
  it('enforces server-side allowlist, owner role management, viewer read-only restrictions, and actor tracking', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());

    const tokenUsers: Record<string, { uid: string; email: string; email_verified: boolean }> = {
      'tok-owner': { uid: 'u-owner', email: 'owner@ssohospitals.org', email_verified: true },
      'tok-org': { uid: 'u-org', email: 'organiser@ssohospitals.org', email_verified: true },
      'tok-viewer': { uid: 'u-viewer', email: 'viewer@ssohospitals.org', email_verified: true },
      'tok-stranger': { uid: 'u-stranger', email: 'stranger@gmail.com', email_verified: true },
      'tok-permanent': { uid: 'u-permanent', email: 'ShuklaSwati20031@gmail.com', email_verified: true },
    };

    registerAppRoutes(app, db, {
      passIdSecret: 'test-rbac-secret',
      webhookToken: 'test-rbac-webhook',
      requireFirebaseAuth: true,
      enforceAllowlist: true,
      verifyIdTokenOverride: async (tok) => {
        const found = tokenUsers[tok];
        if (!found) throw new Error('Invalid token');
        return found;
      },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, pass_at, checked_in_at, checked_in_by, created_at, updated_at)
         VALUES (?, 'Dr. Shared Guest', '919820111222', '9820111222', 'SSO1112shared', 'sent', 'yes', 'sent', ?, ?, 'Gate 1', ?, ?)`,
      ).run(evId, now, now, now, now);
      const guestRow = db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO1112shared') as { id: number };

      // 1. Unauthenticated request -> 401
      const noAuthRes = await fetch(`${apiBase}/api/organiser/me`);
      expect(noAuthRes.status).toBe(401);

      // 2. First verified Google account bootstraps as owner
      const ownerMeRes = await fetch(`${apiBase}/api/organiser/me`, {
        headers: { Authorization: 'Bearer tok-owner' },
      });
      expect(ownerMeRes.status).toBe(200);
      const ownerMe = (await ownerMeRes.json()) as { email: string; role: string };
      expect(ownerMe.email).toBe('owner@ssohospitals.org');
      expect(ownerMe.role).toBe('owner');

      // 3. Stranger not on allowlist -> 403 Not authorised across all /api/organiser routes and returns no data
      for (const route of ['/api/organiser/me', '/api/organiser/events', `/api/organiser/events/${evId}/guests`]) {
        const res = await fetch(`${apiBase}${route}`, {
          headers: { Authorization: 'Bearer tok-stranger' },
        });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string; events?: unknown; guests?: unknown };
        expect(body.error).toBe('Not authorised');
        expect(body.events).toBeUndefined();
        expect(body.guests).toBeUndefined();
      }

      // 3b. The permanent owner always gets in with full rights, even though another account became owner first
      const permanentMeRes = await fetch(`${apiBase}/api/organiser/me`, {
        headers: { Authorization: 'Bearer tok-permanent' },
      });
      expect(permanentMeRes.status).toBe(200);
      const permanentMe = (await permanentMeRes.json()) as { email: string; role: string };
      expect(permanentMe.email).toBe('shuklaswati20031@gmail.com');
      expect(permanentMe.role).toBe('owner');

      // 4. Owner adds an organiser and a viewer
      const addOrgRes = await fetch(`${apiBase}/api/organiser/allowlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner' },
        body: JSON.stringify({ email: 'organiser@ssohospitals.org', role: 'organiser' }),
      });
      expect(addOrgRes.status).toBe(201);

      const addViewerRes = await fetch(`${apiBase}/api/organiser/allowlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner' },
        body: JSON.stringify({ email: 'viewer@ssohospitals.org', role: 'viewer' }),
      });
      expect(addViewerRes.status).toBe(201);

      // 5. Viewer sees identical events & guest list (Invite, Yes/No, QR sent, Checked in)
      const ownerGuestsRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests`, {
        headers: { Authorization: 'Bearer tok-owner' },
      });
      const viewerGuestsRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests`, {
        headers: { Authorization: 'Bearer tok-viewer' },
      });
      expect(viewerGuestsRes.status).toBe(200);
      const ownerGuests = (await ownerGuestsRes.json()) as { guests: Array<Record<string, unknown>> };
      const viewerGuests = (await viewerGuestsRes.json()) as { guests: Array<Record<string, unknown>> };
      expect(viewerGuests.guests).toHaveLength(1);
      expect(viewerGuests.guests[0].inviteStatus).toBe(ownerGuests.guests[0].inviteStatus);
      expect(viewerGuests.guests[0].rsvp).toBe(ownerGuests.guests[0].rsvp);
      expect(viewerGuests.guests[0].passStatus).toBe(ownerGuests.guests[0].passStatus);
      expect(viewerGuests.guests[0].passIst).toBe(ownerGuests.guests[0].passIst);
      expect(viewerGuests.guests[0].checkedInAt).toBe(ownerGuests.guests[0].checkedInAt);

      // 6. Server refuses ALL Send, Edit, Import, Delete, and Allowlist actions for Viewer (403)
      const viewerForbiddenCalls: Array<{ path: string; method: string; body?: unknown }> = [
        { path: `/api/organiser/events/${evId}`, method: 'PATCH', body: { name: 'Hacked' } },
        { path: `/api/organiser/events/${evId}/guests`, method: 'POST', body: { name: 'V', phone: '9820111999' } },
        { path: `/api/organiser/events/${evId}/guests/${guestRow.id}`, method: 'PATCH', body: { name: 'Edited' } },
        { path: `/api/organiser/events/${evId}/guests/${guestRow.id}`, method: 'DELETE' },
        { path: `/api/organiser/events/${evId}/guests/commit-import`, method: 'POST', body: { rows: [] } },
        { path: `/api/organiser/events/${evId}/batches`, method: 'POST', body: { kind: 'invite', scope: 'pending' } },
        {
          path: `/api/organiser/events/${evId}/send-personalised-invite`,
          method: 'POST',
          body: { guestIds: [guestRow.id], templateName: 'vip_tpl' },
        },
        { path: '/api/organiser/allowlist', method: 'POST', body: { email: 'evil@gmail.com', role: 'owner' } },
      ];
      for (const call of viewerForbiddenCalls) {
        const res = await fetch(`${apiBase}${call.path}`, {
          method: call.method,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-viewer' },
          body: call.body ? JSON.stringify(call.body) : undefined,
        });
        expect(res.status).toBe(403);
      }

      // 7. Organiser CAN edit/send, cannot manage allowlist (owner-only), and Activity log + batch track actor email
      const orgAllowRes = await fetch(`${apiBase}/api/organiser/allowlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org' },
        body: JSON.stringify({ email: 'another@ssohospitals.org', role: 'viewer' }),
      });
      expect(orgAllowRes.status).toBe(403);

      const addByOrgRes = await fetch(`${apiBase}/api/organiser/events/${evId}/guests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org' },
        body: JSON.stringify({ name: 'Dr. Created By Org', phone: '9820111333' }),
      });
      expect(addByOrgRes.status).toBe(201);

      const sendPersByOrg = await fetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org' },
        body: JSON.stringify({
          guestIds: [guestRow.id],
          templateName: 'vip_invite',
          templateLanguage: 'en',
          bodyVarsMode: 'guest_name',
          headerMode: 'invite_image',
        }),
      });
      expect(sendPersByOrg.status).toBe(200);

      const actRows = db
        .prepare("SELECT action, actor FROM activity_logs WHERE actor = 'organiser@ssohospitals.org'")
        .all() as Array<{ action: string; actor: string }>;
      expect(actRows.some((r) => r.action === 'guest_added')).toBe(true);
      expect(actRows.some((r) => r.action === 'personalised_invite_sent')).toBe(true);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses silently creating PASS_ID_SECRET / WEBHOOK_TOKEN and restores full state on server restart', async () => {
    delete process.env['TEST_MISSING_ENV_SECRET_XYZ'];
    expect(getEnvSecretStrict('TEST_MISSING_ENV_SECRET_XYZ')).toBe('');

    // Verify missing secrets surface via /api/health and fail guest Pass ID creation cleanly with 503
    const brokenDb = createDatabase(':memory:');
    const brokenApp = express();
    brokenApp.use(express.json());
    registerAppRoutes(brokenApp, brokenDb, { passIdSecret: '', webhookToken: '' });
    const brokenServer = http.createServer(brokenApp);
    await new Promise<void>((resolve) => brokenServer.listen(0, '127.0.0.1', resolve));
    const brokenPort = (brokenServer.address() as { port: number }).port;
    try {
      const evId = seedTestEvent(brokenDb, 'live');
      const healthRes = await fetch(`http://127.0.0.1:${brokenPort}/api/health`);
      const healthJson = (await healthRes.json()) as { ok: boolean; missingSecrets: string[] };
      expect(healthJson.ok).toBe(false);
      expect(healthJson.missingSecrets).toEqual(['PASS_ID_SECRET', 'WEBHOOK_TOKEN']);

      const addFailRes = await fetch(`http://127.0.0.1:${brokenPort}/api/organiser/events/${evId}/guests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Dr. No Secret', phone: '9820444555' }),
      });
      expect(addFailRes.status).toBe(503);
    } finally {
      brokenDb.close();
      await new Promise<void>((resolve) => brokenServer.close(() => resolve()));
    }

    // Full server restart restore via CloudBackupAdapter
    let persistedSnapshot: CloudBackupPayload | null = null;
    const adapter: CloudBackupAdapter = {
      saveSnapshot: async (snap) => {
        persistedSnapshot = JSON.parse(JSON.stringify(snap)) as CloudBackupPayload;
      },
      loadSnapshot: async () => (persistedSnapshot ? (JSON.parse(JSON.stringify(persistedSnapshot)) as CloudBackupPayload) : null),
    };

    const db1 = createDatabase(':memory:');
    attachCloudBackupAdapter(db1, adapter, { debounceMs: 10 });
    const evId = seedTestEvent(db1, 'live');
    const now = new Date().toISOString();
    db1
      .prepare(
        `UPDATE events
         SET sheet_id = 'sheet-persist-1', sheet_tab = 'Guests', sheet_name = 'Launch Guest Sheet', bridge_token = 'bridge-fixed-tok', sheet_auto_sync = 1
         WHERE id = ?`,
      )
      .run(evId);
    const guestId = Number(
      db1
        .prepare(
          `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, checked_in_at, checked_in_by, created_at, updated_at)
           VALUES (?, 'Dr. Restart Survivor', '919820999111', '9820999111', 'SSO9991keep', 'sent', 'yes', 'sent', ?, 'Main Desk', ?, ?)`,
        )
        .run(evId, now, now, now).lastInsertRowid,
    );
    db1
      .prepare('INSERT INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, ?, ?)')
      .run('owner@sso.org', 'owner', 'bootstrap', now);
    db1
      .prepare(
        `INSERT INTO message_logs (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, created_at, updated_at)
         VALUES (?, ?, 'Dr. Restart Survivor', '919820999111', 'pass', 'sso_pass', 'wamid-123', 'delivered', ?, ?)`,
      )
      .run(evId, guestId, now, now);
    db1
      .prepare(
        `INSERT INTO webhook_events (event_hash, event_id, raw_payload, status, note, sender_last4, reply_text, matched_guest, action_taken, created_at, processed_at)
         VALUES ('hash-restart-1', ?, '{"from":"919820999111","text":"Yes"}', 'processed', '', '9111', 'Yes', 'Dr. Restart Survivor', 'qr_sent', ?, ?)`,
      )
      .run(evId, now, now);
    db1
      .prepare('INSERT INTO activity_logs (event_id, actor, action, details, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(evId, 'owner@sso.org', 'qr_sent', 'Sent QR pass SSO9991keep', now);
    db1
      .prepare(
        `INSERT INTO needs_attention_replies (phone, phone_last10, intent, reply_text, kind, candidate_event_ids_json, resolved, created_at)
         VALUES ('919820000999', '9820000999', 'yes', 'Yes', 'unmatched', '[]', 0, ?)`,
      )
      .run(now);
    enqueueSheetWrite(db1, evId, guestId, 'rsvp_yes');

    await flushCloudBackup(db1, adapter);
    expect(persistedSnapshot).not.toBeNull();
    db1.close();

    // Cold start DB with empty schema -> restoreCloudOnStartup restores EVERYTHING automatically
    const db2 = createDatabase(':memory:');
    ensureDefaultEvent(db2); // simulate default pristine event before restore
    const restoreRes = await restoreCloudOnStartup(db2, adapter);
    expect(restoreRes.restoredEvents).toBeGreaterThanOrEqual(1);
    expect(restoreRes.restoredGuests).toBe(1);

    const restoredEv = db2.prepare("SELECT * FROM events WHERE sheet_id = 'sheet-persist-1'").get() as EventRow | undefined;
    expect(restoredEv).toBeDefined();
    expect(restoredEv!.sheet_name).toBe('Launch Guest Sheet');
    expect(restoredEv!.bridge_token).toBe('bridge-fixed-tok');

    const restoredGuest = db2.prepare('SELECT * FROM guests WHERE pass_id = ?').get('SSO9991keep') as GuestRow | undefined;
    expect(restoredGuest).toBeDefined();
    expect(restoredGuest!.invite_status).toBe('sent');
    expect(restoredGuest!.rsvp).toBe('yes');
    expect(restoredGuest!.pass_status).toBe('sent');
    expect(restoredGuest!.checked_in_by).toBe('Main Desk');

    expect((db2.prepare('SELECT COUNT(*) AS c FROM message_logs').get() as { c: number }).c).toBe(1);
    expect((db2.prepare('SELECT COUNT(*) AS c FROM webhook_events').get() as { c: number }).c).toBe(1);
    expect((db2.prepare('SELECT COUNT(*) AS c FROM activity_logs WHERE action = ?').get('qr_sent') as { c: number }).c).toBe(1);
    expect((db2.prepare('SELECT COUNT(*) AS c FROM allowlist WHERE email = ?').get('owner@sso.org') as { c: number }).c).toBe(1);
    expect((db2.prepare('SELECT COUNT(*) AS c FROM needs_attention_replies WHERE resolved = 0').get() as { c: number }).c).toBe(1);
    expect((db2.prepare('SELECT COUNT(*) AS c FROM sheet_write_queue').get() as { c: number }).c).toBe(1);
    db2.close();
  });

  it('sends strictly one QR pass on Yes from a guest invited by the previous tool, and handles duplicate-phone across two Live events & unmatched replies', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-multi-live-secret', webhookToken: 'test-wh' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evA = seedTestEvent(db, 'live');
      const evB = seedTestEvent(db, 'live');
      db.prepare('UPDATE events SET practice_mode = 1, name = ? WHERE id = ?').run('Event A', evA);
      db.prepare('UPDATE events SET practice_mode = 1, name = ? WHERE id = ?').run('Event B', evB);
      const now = new Date().toISOString();

      // Case 1: Imported guest from previous tool (invite_status='not_invited', rsvp='', pass_status='not_sent')
      const prevGuestId = Number(
        db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, pass_status, created_at, updated_at)
             VALUES (?, 'Dr. Previous Tool', '919820100001', '9820100001', 'SSO1001prev', 'not_invited', 'not_sent', ?, ?)`,
          )
          .run(evA, now, now).lastInsertRowid,
      );

      const whPrev = recordIncomingWebhook(db, { sender: '919820100001', button: { text: 'Yes' }, id: 'w-prev-1' });
      await processWebhookEvent(db, whPrev.webhookId, apiBase);

      // Second duplicate Yes from same guest must NOT send a second QR pass
      const whPrev2 = recordIncomingWebhook(db, { sender: '919820100001', button: { text: 'YES' }, id: 'w-prev-2' });
      await processWebhookEvent(db, whPrev2.webhookId, apiBase);

      const prevAfter = db.prepare('SELECT rsvp, pass_status FROM guests WHERE id = ?').get(prevGuestId) as GuestRow;
      expect(prevAfter.rsvp).toBe('yes');
      expect(prevAfter.pass_status).toBe('practice');
      expect(
        (db.prepare("SELECT COUNT(*) AS c FROM message_logs WHERE guest_id = ? AND kind = 'pass'").get(prevGuestId) as { c: number }).c,
      ).toBe(1);

      // Case 2A: Same phone in two Live events, Event B invited more recently -> picks Event B automatically
      const gSharedOlder = Number(
        db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, invite_at, pass_status, created_at, updated_at)
             VALUES (?, 'Dr. Multi Newer', '919820100002', '9820100002', 'SSO1002evA', 'sent', '2026-12-10T10:00:00.000Z', 'not_sent', ?, ?)`,
          )
          .run(evA, now, now).lastInsertRowid,
      );
      const gSharedNewer = Number(
        db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, invite_at, pass_status, created_at, updated_at)
             VALUES (?, 'Dr. Multi Newer', '919820100002', '9820100002', 'SSO1002evB', 'sent', '2026-12-12T10:00:00.000Z', 'not_sent', ?, ?)`,
          )
          .run(evB, now, now).lastInsertRowid,
      );

      const whMultiNew = recordIncomingWebhook(db, { sender: '919820100002', button: { text: 'Yes' }, id: 'w-multi-new' });
      await processWebhookEvent(db, whMultiNew.webhookId, apiBase);

      const gOlderAfter = db.prepare('SELECT rsvp, pass_status FROM guests WHERE id = ?').get(gSharedOlder) as GuestRow;
      const gNewerAfter = db.prepare('SELECT rsvp, pass_status FROM guests WHERE id = ?').get(gSharedNewer) as GuestRow;
      expect(gOlderAfter.pass_status).toBe('not_sent');
      expect(gNewerAfter.rsvp).toBe('yes');
      expect(gNewerAfter.pass_status).toBe('practice');

      // Case 2B: Same phone in two Live events with no way to break tie (both have no invite_at) -> Needs attention ambiguous_live with Send QR per event
      const gTieA = Number(
        db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, pass_status, created_at, updated_at)
             VALUES (?, 'Dr. Tie Guest', '919820100003', '9820100003', 'SSO1003evA', 'not_invited', 'not_sent', ?, ?)`,
          )
          .run(evA, now, now).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, pass_status, created_at, updated_at)
         VALUES (?, 'Dr. Tie Guest', '919820100003', '9820100003', 'SSO1003evB', 'not_invited', 'not_sent', ?, ?)`,
      ).run(evB, now, now);

      const whTie = recordIncomingWebhook(db, { sender: '919820100003', button: { text: 'Yes' }, id: 'w-tie' });
      await processWebhookEvent(db, whTie.webhookId, apiBase);

      // Case 3: Phone matching zero Live events -> Needs attention unmatched
      const whUnknown = recordIncomingWebhook(db, { sender: '919820999888', button: { text: 'Yes' }, id: 'w-unknown' });
      await processWebhookEvent(db, whUnknown.webhookId, apiBase);

      const guestsRes = await fetch(`${apiBase}/api/organiser/events/${evA}/guests?page=1&pageSize=10`);
      expect(guestsRes.status).toBe(200);
      const guestsJson = (await guestsRes.json()) as {
        needsAttention: {
          replies: Array<{ id: number; phone: string; kind: string; candidateEvents: Array<{ id: number; name: string }> }>;
        };
      };
      const tieReply = guestsJson.needsAttention.replies.find((r) => r.phone === '919820100003');
      const unmatchedReply = guestsJson.needsAttention.replies.find((r) => r.phone === '919820999888');
      expect(tieReply).toBeDefined();
      expect(tieReply!.kind).toBe('ambiguous_live');
      expect(tieReply!.candidateEvents.map((m) => m.id).sort()).toEqual([evA, evB].sort());
      expect(unmatchedReply).toBeDefined();
      expect(unmatchedReply!.kind).toBe('unmatched');

      // Send QR for Event A via Needs attention endpoint -> marks resolved & sends strictly 1 pass
      const resolveRes = await fetch(`${apiBase}/api/organiser/needs-attention/${tieReply!.id}/send-qr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: evA }),
      });
      expect(resolveRes.status).toBe(200);
      const gTieAAfter = db.prepare('SELECT rsvp, pass_status FROM guests WHERE id = ?').get(gTieA) as GuestRow;
      expect(gTieAAfter.rsvp).toBe('yes');
      expect(gTieAAfter.pass_status).toBe('practice');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('logs refused personalised invites in activity_logs and retries failed sheet writes without dropping changes', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-log-queue-secret', webhookToken: 'test-wh' });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const originalFetch = globalThis.fetch;

    try {
      const evId = seedTestEvent(db, 'live');
      const now = new Date().toISOString();
      db.prepare(
        "UPDATE events SET apps_script_url = 'https://script.google.com/macros/s/test/exec', bridge_token = 'bridge-retry-tok' WHERE id = ?",
      ).run(evId);
      const guestId = Number(
        db
          .prepare(
            `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, pass_status, created_at, updated_at)
             VALUES (?, 'Dr. Queue Retry', '919820555111', '9820555111', 'SSO5551q', 'sent', 'yes', 'sent', ?, ?)`,
          )
          .run(evId, now, now).lastInsertRowid,
      );

      // 1. Refused personalised invite attempt (missing personal note when guest_name_and_note selected) -> written to activity_logs
      const refusedRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'vip_tpl',
          approvedTemplateNames: ['vip_tpl'],
          bodyVarsMode: 'guest_name_and_note',
          personalNote: '',
        }),
      });
      expect(refusedRes.status).toBe(400);
      const actRefused = db
        .prepare("SELECT details FROM activity_logs WHERE event_id = ? AND action = 'personalised_invite_refused'")
        .get(evId) as { details: string } | undefined;
      expect(actRefused).toBeDefined();
      expect(actRefused!.details.toLowerCase()).toContain('personal note');

      // 2. Unapproved template check writes personalised_invite_refused too
      const unapprovedRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestIds: [guestId],
          templateName: 'wrong_template',
          approvedTemplateNames: ['vip_tpl'],
          bodyVarsMode: 'guest_name',
        }),
      });
      expect(unapprovedRes.status).toBe(400);

      // 3. Sheet queue preserves change on transient failure and drains cleanly on retry
      enqueueSheetWrite(db, evId, guestId, 'qr_sent');
      expect((db.prepare('SELECT COUNT(*) AS c FROM sheet_write_queue WHERE event_id = ?').get(evId) as { c: number }).c).toBe(1);

      let failNext = true;
      globalThis.fetch = (async () => {
        if (failNext) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true, updatedRows: 1 }), { status: 200 });
      }) as typeof fetch;

      const evRow1 = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      const failAttempt = await processSheetWriteQueueForEvent(db, evRow1, 'test-log-queue-secret', { forceRetry: true });
      expect(failAttempt.ok).toBe(false);
      // Queue item MUST still be there with incremented attempts
      const qAfterFail = db
        .prepare('SELECT attempts, last_error FROM sheet_write_queue WHERE event_id = ? AND guest_id = ?')
        .get(evId, guestId) as { attempts: number; last_error: string } | undefined;
      expect(qAfterFail).toBeDefined();
      expect(qAfterFail!.attempts).toBe(1);

      failNext = false;
      const evRow2 = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      const retryAttempt = await processSheetWriteQueueForEvent(db, evRow2, 'test-log-queue-secret', { forceRetry: true });
      expect(retryAttempt.ok).toBe(true);
      expect(retryAttempt.pending).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM sheet_write_queue WHERE event_id = ?').get(evId) as { c: number }).c).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never defaults personalised invite or test send to the common invite template or common invite header image', async () => {
    const db = createDatabase(':memory:');
    const originalFetch = globalThis.fetch;
    try {
      const evId = seedTestEvent(db, 'live');
      saveTubelightCredentials(db, 'testuser', 'testpass');
      const now = new Date().toISOString();
      // Even if template_invite_personal was previously saved equal to template_invite, personalised invite must NOT default to it
      db.prepare(
        `UPDATE events
         SET template_invite = 'sso_andheri_invite_ver4',
             template_invite_personal = 'sso_andheri_invite_ver4',
             practice_mode = 0
         WHERE id = ?`,
      ).run(evId);
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, 'Dr. VIP Default Check', '919820778899', '9820778899', 'SSO8899abc', ?, ?)`,
      ).run(evId, now, now);
      const guestId = (db.prepare('SELECT id FROM guests WHERE pass_id = ?').get('SSO8899abc') as { id: number }).id;

      const sentPayloads: Array<{ template_name: string; header_params: string[] }> = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/authentication/login')) {
          return new Response(JSON.stringify({ accessToken: 'tok-pers-check' }), { status: 200 });
        }
        if (u.includes('/retreive/template')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  name: 'sso_andheri_invite_ver4',
                  language: 'en',
                  status: 'APPROVED',
                  components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Common invite' }],
                },
                {
                  name: 'sso_vip_personal_invite',
                  language: 'en',
                  status: 'APPROVED',
                  components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Dear {{1}}, VIP invite' }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/whatsapp/api/v1/bulk/send')) {
          if (init?.body) {
            const parsed = JSON.parse(String(init.body)) as { message?: { template_name: string; header_params: string[] } };
            if (parsed.message) {
              sentPayloads.push(parsed.message);
            }
          }
          return new Response(JSON.stringify({ status: 'success', request_id: `wamid_${sentPayloads.length}` }), { status: 200 });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      const app = express();
      app.use(express.json());
      registerAppRoutes(app, db, { passIdSecret: 'test-pers-default', webhookToken: 'test-wh' });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const apiBase = `http://127.0.0.1:${port}`;

      try {
        // 1. Omitting templateName when template_invite_personal matches template_invite refuses instead of sending common invite
        const omittedRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ guestIds: [guestId] }),
        });
        expect(omittedRes.status).toBe(400);
        expect(sentPayloads).toHaveLength(0);

        // 2. Sending templateName matching common invite with confirmRegularTemplate: false refuses & logs refusal
        const sameAsRegularRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guestIds: [guestId],
            templateName: 'sso_andheri_invite_ver4',
            confirmRegularTemplate: false,
          }),
        });
        expect(sameAsRegularRes.status).toBe(400);
        expect(sentPayloads).toHaveLength(0);
        const refusedLog = db
          .prepare("SELECT details FROM activity_logs WHERE event_id = ? AND action = 'personalised_invite_refused' ORDER BY id DESC LIMIT 1")
          .get(evId) as { details: string } | undefined;
        expect(refusedLog?.details).toContain('regular common Event Invite');

        // 3. Test-template for invite_personal with confirmRegularTemplate: false also refuses common invite
        const testCommonRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/test-template`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'invite_personal',
            phone: '9820778899',
            templateName: 'sso_andheri_invite_ver4',
            confirmRegularTemplate: false,
          }),
        });
        expect(testCommonRes.status).toBe(400);
        expect(sentPayloads).toHaveLength(0);

        // 4. Sending a distinct personalised PICTURE template without headerMode never falls back to the
        //    common invite-image.png, and is not posted with an empty picture either (WhatsApp would drop it):
        //    the server refuses and asks for a picture.
        const distinctRes = await originalFetch(`${apiBase}/api/organiser/events/${evId}/send-personalised-invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guestIds: [guestId],
            templateName: 'sso_vip_personal_invite',
            confirmRegularTemplate: false,
            saveAsEventDefault: true,
          }),
        });
        expect(distinctRes.status).toBe(400);
        expect(((await distinctRes.json()) as { error: string }).error).toContain('Upload personalised image');
        expect(sentPayloads).toHaveLength(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
    }
  });
});

describe('Permanent Google Sheet access through the tool\'s own Google account', () => {
  it('uses the tool\'s own account only for sheets shared with it, and never outside Google Cloud Run', async () => {
    const db = createDatabase(':memory:');
    const realFetch = globalThis.fetch;
    const hadKService = process.env['K_SERVICE'];
    let sheetShared = false;
    const calls: string[] = [];
    try {
      const ev = ensureDefaultEvent(db);
      expect(ev.sheet_id).not.toBe('');
      clearInMemorySheetsToken(ev.id); // forget any sign-in access left by earlier tests

      globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('metadata.google.internal')) {
          expect(init?.headers?.['Metadata-Flavor']).toBe('Google');
          if (url.endsWith('/email')) return new Response('tool-account@example.iam.gserviceaccount.com');
          return new Response(JSON.stringify({ access_token: 'server-token-1', expires_in: 3600 }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://sheets.googleapis.com/')) {
          return sheetShared
            ? new Response(JSON.stringify({ properties: { title: 'Andheri' } }), { status: 200 })
            : new Response(JSON.stringify({ error: { message: 'The caller does not have permission' } }), { status: 403 });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }) as typeof fetch;

      // Not on Cloud Run: nothing is looked up, nothing changes
      delete process.env['K_SERVICE'];
      await refreshServerSheetsAccess(db);
      expect(calls.length).toBe(0);
      expect(getInMemorySheetsToken(ev.id)).toBeNull();

      // On Cloud Run, sheet not shared yet: the address is shown, but no access is used
      process.env['K_SERVICE'] = 'sso-events';
      await refreshServerSheetsAccess(db);
      expect(getInMemorySheetsToken(ev.id)).toBeNull();
      let status = getEventSheetStatus(db, db.prepare('SELECT * FROM events WHERE id = ?').get(ev.id) as EventRow);
      expect(status.permanentAccountEmail).toBe('tool-account@example.iam.gserviceaccount.com');
      expect(status.permanentAccessActive).toBe(false);

      // Sheet shared with the tool's account: permanent access switches on and the old warning clears
      db.prepare("UPDATE events SET sheet_permission_lost = 1, sheet_last_error = 'old' WHERE id = ?").run(ev.id);
      sheetShared = true;
      await refreshServerSheetsAccess(db);
      expect(getInMemorySheetsToken(ev.id)).toBe('server-token-1');
      const after = db.prepare('SELECT * FROM events WHERE id = ?').get(ev.id) as EventRow;
      expect(after.sheet_permission_lost).toBe(0);
      status = getEventSheetStatus(db, after);
      expect(status.permanentAccessActive).toBe(true);

      // Sharing removed again: access stops being used
      sheetShared = false;
      await refreshServerSheetsAccess(db);
      expect(getInMemorySheetsToken(ev.id)).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
      if (hadKService === undefined) delete process.env['K_SERVICE'];
      else process.env['K_SERVICE'] = hadKService;
      db.close();
    }
  });
});

describe('Walk-in registration form and automatic Thank-you', () => {
  it('walk-in registration can send a message only (no QR pass) or nothing, as the organiser chooses', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-walkin-secret', webhookToken: 'test-walkin-webhook' });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      db.prepare("UPDATE events SET practice_mode = 1, template_thankyou = 'sso_thanks' WHERE id = ?").run(evId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      const post = (body: unknown) =>
        fetch(`${apiBase}/api/public/events/${ev.slug}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const count = (guestId: number, kind: string) =>
        (db.prepare('SELECT COUNT(*) AS c FROM message_logs WHERE guest_id = ? AND kind = ?').get(guestId, kind) as { c: number }).c;

      // The choice starts as "QR pass", exactly as before
      expect(getEventExtras(db, ev.slug).walkinReplyMode).toBe('qr');

      // 1. Message only: guest is added as Yes, gets the chosen template once, and no QR pass
      saveEventExtras(db, ev.slug, { walkinOpen: true, walkinReplyMode: 'message', walkinReplyTemplate: 'sso_register_thanks' });
      const r1 = await post({ name: 'Dr. Asha Message', phone: '9820555222', organisation: 'Oncology' });
      expect(r1.status).toBe(201);
      const j1 = (await r1.json()) as { passId: string; passSent: boolean; withQrPass: boolean };
      expect(j1.passId).toBe('');
      expect(j1.passSent).toBe(false);
      const g1 = db.prepare("SELECT * FROM guests WHERE event_id = ? AND phone_last10 = '9820555222'").get(evId) as GuestRow;
      expect(g1.rsvp).toBe('yes');
      expect(count(g1.id, 'pass')).toBe(0);
      expect(count(g1.id, 'walkin_msg')).toBe(1);
      expect(
        (db.prepare("SELECT template_name FROM message_logs WHERE guest_id = ? AND kind = 'walkin_msg'").get(g1.id) as { template_name: string })
          .template_name,
      ).toBe('sso_register_thanks');

      // The same number again: no second guest, no second message
      const r1b = await post({ name: 'Asha M', phone: '9820555222', organisation: 'Oncology' });
      expect(((await r1b.json()) as { alreadyRegistered: boolean }).alreadyRegistered).toBe(true);
      expect(count(g1.id, 'walkin_msg')).toBe(1);

      // With no template typed, the event's Thank-you template is used
      saveEventExtras(db, ev.slug, { walkinReplyTemplate: '' });
      await post({ name: 'Dr. Blank Template', phone: '9820555333', organisation: 'Surgery' });
      const g2 = db.prepare("SELECT * FROM guests WHERE event_id = ? AND phone_last10 = '9820555333'").get(evId) as GuestRow;
      expect(
        (db.prepare("SELECT template_name FROM message_logs WHERE guest_id = ? AND kind = 'walkin_msg'").get(g2.id) as { template_name: string })
          .template_name,
      ).toBe('sso_thanks');

      // 2. Nothing: guest is added as Yes and no message of any kind goes out
      saveEventExtras(db, ev.slug, { walkinReplyMode: 'none' });
      const r3 = await post({ name: 'Dr. Quiet Guest', phone: '9820555444', organisation: 'Medicine' });
      expect(r3.status).toBe(201);
      const g3 = db.prepare("SELECT * FROM guests WHERE event_id = ? AND phone_last10 = '9820555444'").get(evId) as GuestRow;
      expect(g3.rsvp).toBe('yes');
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_logs WHERE guest_id = ?').get(g3.id) as { c: number }).c).toBe(0);

      // 3. Back to QR pass: a new guest gets a pass again
      saveEventExtras(db, ev.slug, { walkinReplyMode: 'qr' });
      const r4 = await post({ name: 'Dr. Pass Again', phone: '9820555666', organisation: 'Radiology' });
      const j4 = (await r4.json()) as { passId: string };
      expect(j4.passId).toMatch(/^[A-Z]{2,6}\d{4}[a-z]{3}$/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
  it('registers a walk-in guest once, sends one QR pass, and sends Thank-you 8 hours after check-in', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    registerAppRoutes(app, db, { passIdSecret: 'test-walkin-secret', webhookToken: 'test-walkin-webhook' });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;

    try {
      const evId = seedTestEvent(db, 'live');
      db.prepare("UPDATE events SET practice_mode = 1, template_thankyou = 'sso_thanks' WHERE id = ?").run(evId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) as EventRow;
      const post = (body: unknown) =>
        fetch(`${apiBase}/api/public/events/${ev.slug}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const walkin = { name: 'Dr. Meera Walkin', phone: '9820555111', organisation: 'City Care Hospital' };

      // 1. Off by default: nobody is added
      expect(getEventExtras(db, ev.slug).walkinOpen).toBe(false);
      expect(getEventExtras(db, ev.slug).thankyouAutoHours).toBe(8);
      expect((await post(walkin)).status).toBe(403);
      expect((db.prepare('SELECT COUNT(*) AS c FROM guests WHERE event_id = ?').get(evId) as { c: number }).c).toBe(0);

      // 2. Switched on: missing details are refused
      saveEventExtras(db, ev.slug, { walkinOpen: true });
      const info = (await (await fetch(`${apiBase}/api/public/events/${ev.slug}/register-info`)).json()) as { open: boolean };
      expect(info.open).toBe(true);
      expect((await post({ ...walkin, organisation: '' })).status).toBe(400);
      expect((await post({ ...walkin, phone: '123' })).status).toBe(400);

      // 3. A proper registration adds the guest as Yes with a Pass ID and the hospital in remarks
      const okRes = await post(walkin);
      expect(okRes.status).toBe(201);
      const okJson = (await okRes.json()) as { passId: string; passSent: boolean; alreadyRegistered: boolean };
      expect(okJson.passId).toMatch(/^[A-Z]{2,6}\d{4}[a-z]{3}$/);
      expect(okJson.alreadyRegistered).toBe(false);
      const guest = db.prepare('SELECT * FROM guests WHERE event_id = ?').get(evId) as GuestRow;
      expect(guest.rsvp).toBe('yes');
      expect(guest.remarks).toBe('Walk-in · Speciality: City Care Hospital');
      expect(guest.pass_id).toBe(okJson.passId);
      const passLogs = () =>
        (db.prepare("SELECT COUNT(*) AS c FROM message_logs WHERE guest_id = ? AND kind = 'pass'").get(guest.id) as { c: number }).c;
      expect(passLogs()).toBe(1);

      // 4. The same number again: no second guest and no second QR pass
      const again = await post({ ...walkin, name: 'Meera W' });
      expect(again.status).toBe(200);
      expect(((await again.json()) as { alreadyRegistered: boolean }).alreadyRegistered).toBe(true);
      expect((db.prepare('SELECT COUNT(*) AS c FROM guests WHERE event_id = ?').get(evId) as { c: number }).c).toBe(1);
      expect(passLogs()).toBe(1);

      // 5. The door scanner accepts the walk-in pass
      const checkin = performAtomicCheckIn(db, evId, { passId: okJson.passId }, 'Gate 1');
      expect(checkin.outcome).toBe('welcome');

      // 6. Thank-you: nothing before 8 hours, exactly one after 8 hours, never a second one
      const thankyouLogs = () =>
        (db.prepare("SELECT COUNT(*) AS c FROM message_logs WHERE guest_id = ? AND kind = 'thankyou'").get(guest.id) as { c: number }).c;
      await processAutoThankyou(db, apiBase, Date.now() + 7 * 60 * 60 * 1000);
      expect(thankyouLogs()).toBe(0);
      const first = await processAutoThankyou(db, apiBase, Date.now() + 8 * 60 * 60 * 1000 + 60_000);
      expect(first.sent).toBe(1);
      expect(thankyouLogs()).toBe(1);
      await processAutoThankyou(db, apiBase, Date.now() + 9 * 60 * 60 * 1000);
      expect(thankyouLogs()).toBe(1);

      // 7. Hours set to 0 switches the automatic Thank-you off
      db.prepare("UPDATE guests SET thankyou_status = 'not_sent' WHERE id = ?").run(guest.id);
      saveEventExtras(db, ev.slug, { thankyouAutoHours: 0 });
      await processAutoThankyou(db, apiBase, Date.now() + 10 * 60 * 60 * 1000);
      expect(thankyouLogs()).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});

describe('Organiser access stays safe after a restart of the live tool', () => {
  it('never lets a stranger become owner by signing in first, and brings back the saved access list', async () => {
    const hadKService = process.env['K_SERVICE'];
    process.env['K_SERVICE'] = 'sso-events';
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json());
    const tokenUsers: Record<string, { uid: string; email: string; email_verified: boolean }> = {
      'tok-stranger': { uid: 'u1', email: 'stranger@gmail.com', email_verified: true },
      'tok-owner': { uid: 'u2', email: 'shuklaswati20031@gmail.com', email_verified: true },
      'tok-team': { uid: 'u3', email: 'team.member@gmail.com', email_verified: true },
    };
    registerAppRoutes(app, db, {
      passIdSecret: 'test-access-secret',
      webhookToken: 'test-access-webhook',
      requireFirebaseAuth: true,
      enforceAllowlist: true,
      verifyIdTokenOverride: async (tok) => {
        const found = tokenUsers[tok];
        if (!found) throw new Error('Invalid token');
        return found;
      },
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const me = (tok: string) => fetch(`${apiBase}/api/organiser/me`, { headers: { Authorization: `Bearer ${tok}` } });

    try {
      ensureDefaultEvent(db);

      // Fresh restart, empty access list: a stranger who signs in first is refused and does not become owner
      expect((await me('tok-stranger')).status).toBe(403);
      expect((db.prepare('SELECT COUNT(*) AS c FROM allowlist').get() as { c: number }).c).toBe(0);

      // The owner gets in with full rights
      const ownerRes = await me('tok-owner');
      expect(ownerRes.status).toBe(200);
      expect(((await ownerRes.json()) as { role: string }).role).toBe('owner');

      // The owner gives access to a team member; it is part of the cloud copy
      const addRes = await fetch(`${apiBase}/api/organiser/allowlist`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'team.member@gmail.com', role: 'organiser' }),
      });
      expect(addRes.status).toBeLessThan(300);
      expect((await me('tok-team')).status).toBe(200);
      const snapshot = buildWorkspaceBackupSnapshot(db);
      expect(JSON.stringify(snapshot.allowlist)).toContain('team.member@gmail.com');

      // After a restart (empty list) the saved access list comes back from the cloud copy
      db.prepare('DELETE FROM allowlist').run();
      expect((await me('tok-team')).status).toBe(403);
      restoreWorkspaceBackupSnapshot(db, snapshot, { replacePristineDefault: true });
      expect((await me('tok-team')).status).toBe(200);
      expect((await me('tok-stranger')).status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      if (hadKService === undefined) delete process.env['K_SERVICE'];
      else process.env['K_SERVICE'] = hadKService;
    }
  });
});

describe('Google Sheet sync speed', () => {
  it('writes 1,400 guests in one request and never runs two syncs of the same event side by side', async () => {
    const db = createDatabase(':memory:');
    const realFetch = globalThis.fetch;
    let sheetRows: unknown[][] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let appendCalls = 0;
    let readCalls = 0;
    try {
      const ev = ensureDefaultEvent(db);
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 1400; i++) {
        const last10 = String(9000000000 + i);
        insert.run(ev.id, `Dr. Guest ${i}`, `91${last10}`, last10, `SSO${String(i).padStart(4, '0')}abc`, now, now);
      }

      globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
        const url = String(input);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (url.includes(':append')) {
            appendCalls++;
            const body = JSON.parse(String(init?.body ?? '{}')) as { values: unknown[][] };
            const startRow = sheetRows.length + 1;
            sheetRows = sheetRows.concat(body.values);
            return new Response(JSON.stringify({ updates: { updatedRange: `'Sheet1'!A${startRow}:M${sheetRows.length}` } }));
          }
          if (url.includes('values:batchUpdate')) return new Response('{}');
          if (url.includes('/values/') && (init?.method ?? 'GET') === 'GET') {
            readCalls++;
            return new Response(JSON.stringify({ values: sheetRows }));
          }
          if (url.includes('/values/')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { values: unknown[][] };
            if (sheetRows.length === 0) sheetRows = [body.values[0]];
            else sheetRows[0] = body.values[0];
            return new Response('{}');
          }
          return new Response(
            JSON.stringify({ properties: { title: 'Andheri' }, sheets: [{ properties: { title: 'Sheet1' } }] }),
          );
        } finally {
          inFlight--;
        }
      }) as typeof fetch;

      // Three syncs asked for at the same moment (button + background writer + a new reply)
      const results = await Promise.all([
        syncGoogleSheetForEvent(db, ev, 'tok', 'test-speed-secret', 'a'),
        syncGoogleSheetForEvent(db, ev, 'tok', 'test-speed-secret', 'b'),
        syncGoogleSheetForEvent(db, ev, 'tok', 'test-speed-secret', 'c'),
      ]);

      expect(maxInFlight).toBe(1); // never side by side
      expect(readCalls).toBe(2); // the first run, then one shared follow-up run
      expect(appendCalls).toBe(1); // 1,400 guests in a single request
      expect(results[0].appendedToSheet).toBe(1400);
      expect(results[1].appendedToSheet).toBe(0); // nothing is written twice
      expect(sheetRows.length).toBe(1401); // header + 1,400 guests, no duplicates
    } finally {
      globalThis.fetch = realFetch;
      db.close();
    }
  });
});

describe('Check-in message switch is ON by default', () => {
  it('is on for a new event, comes back on after a restore of an older copy, and respects an organiser who switched it off', async () => {
    const db = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(db);
      expect(ev.send_on_checkin).toBe(1);

      // An older saved copy had it off and the organiser never chose: it is switched on
      db.prepare('UPDATE events SET send_on_checkin = 0 WHERE id = ?').run(ev.id);
      applyDefaultSendOnCheckin(db);
      expect((db.prepare('SELECT send_on_checkin AS v FROM events WHERE id = ?').get(ev.id) as { v: number }).v).toBe(1);

      // The organiser switches it off themselves: it stays off
      markSendOnCheckinChosen(db, ev.slug);
      db.prepare('UPDATE events SET send_on_checkin = 0 WHERE id = ?').run(ev.id);
      applyDefaultSendOnCheckin(db);
      ensureDefaultEvent(db);
      expect((db.prepare('SELECT send_on_checkin AS v FROM events WHERE id = ?').get(ev.id) as { v: number }).v).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('Reminder 4 and keeping everything after a restart', () => {
  it('sends Reminder 4 once per guest with its own template, with or without the QR pass', async () => {
    const db = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(db);
      db.prepare('UPDATE events SET practice_mode = 1 WHERE id = ?').run(ev.id);
      const event = db.prepare('SELECT * FROM events WHERE id = ?').get(ev.id) as typeof ev;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, reminder_count, created_at, updated_at)
         VALUES (?, 'Dr. Four', '919811100044', '9811100044', 'SSO4444abc', 'sent', 1, ?, ?)`,
      ).run(ev.id, now, now);
      const guest = db.prepare("SELECT * FROM guests WHERE pass_id = 'SSO4444abc'").get() as Parameters<typeof sendReminderToGuest4>[2];

      expect(getEventExtras(db, ev.slug).reminder4Template).toBe('');
      expect(getEventExtras(db, ev.slug).reminder4WithQr).toBe(false);
      saveEventExtras(db, ev.slug, { reminder4Template: ' sso_reminder_four ', reminder4WithQr: false });
      expect(getEventExtras(db, ev.slug).reminder4Template).toBe('sso_reminder_four');

      const res = await sendReminderToGuest4(db, event, guest, 'https://example.test', 4);
      expect(res.ok).toBe(true);
      const after = db.prepare("SELECT reminder_4_at, reminder_count FROM guests WHERE pass_id = 'SSO4444abc'").get() as {
        reminder_4_at: string | null;
        reminder_count: number;
      };
      expect(after.reminder_4_at).toBeNull(); // a practice run never uses up the guest's Reminder 4
      expect(after.reminder_count).toBe(1); // Reminder 1-3 counts are not disturbed
      const log = db.prepare("SELECT kind, template_name FROM message_logs WHERE kind = 'reminder_4'").get() as {
        kind: string;
        template_name: string;
      };
      expect(log.template_name).toBe('sso_reminder_four');

      // It is part of the saved copy
      expect(JSON.stringify(buildWorkspaceBackupSnapshot(db))).toContain('"reminder4At"');
    } finally {
      db.close();
    }
  });

  it('bulk Reminder + QR can go to everyone in the guest list, invited through the tool or not', () => {
    const db = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(db);
      const now = new Date().toISOString();
      const add = db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, rsvp, checked_in_at, reminder_4_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      add.run(ev.id, 'Invited', '919811100051', '9811100051', 'SSO5551abc', 'sent', '', null, null, now, now);
      add.run(ev.id, 'Never invited', '919811100052', '9811100052', 'SSO5552abc', 'not_invited', '', null, null, now, now);
      add.run(ev.id, 'Said yes', '919811100053', '9811100053', 'SSO5553abc', 'not_invited', 'yes', null, null, now, now);
      add.run(ev.id, 'Arrived', '919811100054', '9811100054', 'SSO5554abc', 'delivered', 'yes', now, null, now, now);
      add.run(ev.id, 'Has it', '919811100055', '9811100055', 'SSO5555abc', 'sent', '', null, now, now, now);
      const count = (audience: string) =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND pass_id LIKE 'SSO555%' AND ${reminder4AudienceWhere(audience)} AND reminder_4_at IS NULL`,
            )
            .get(ev.id) as { cnt: number }
        ).cnt;
      expect(count('all_guests')).toBe(4); // everyone except the guest who already has it
      expect(count('all')).toBe(2);
      expect(count('')).toBe(2); // the older "everyone invited" choice is unchanged
      expect(count('yes_only')).toBe(2);
      expect(count('not_checked_in')).toBe(1);
      expect(reminder4AudienceWhere("x'; DROP TABLE guests; --")).toBe(reminder4AudienceWhere('all'));
    } finally {
      db.close();
    }
  });

  it('cleans a guest name before it goes into a WhatsApp message blank', () => {
    expect(cleanTemplateParam('Dr. Asha\n Rao')).toBe('Dr. Asha Rao');
    expect(cleanTemplateParam('  Dr.\tAsha      Rao \r\n')).toBe('Dr. Asha Rao');
    expect(cleanTemplateParam('Dr. Asha\u00a0Rao')).toBe('Dr. Asha Rao');
    expect(cleanTemplateParam('Dr. Asha Rao')).toBe('Dr. Asha Rao');
    expect(cleanTemplateParam(' \n ')).toBe('');
  });

  it('after a restart of the live tool, asks for the saved copy first and never saves over it', () => {
    const db = createDatabase(':memory:');
    const before = process.env['K_SERVICE'];
    try {
      ensureDefaultEvent(db);
      delete process.env['K_SERVICE'];
      expect(isCloudRestorePending(db)).toBe(false); // on a laptop nothing changes

      process.env['K_SERVICE'] = 'live-tool';
      expect(isCloudRestorePending(db)).toBe(true);
      noteCloudRestoreError(db);
      noteCloudRestoreError(db);
      expect(isCloudRestorePending(db)).toBe(true);
      noteCloudRestoreError(db); // three quick failures are only a hiccup: keep protecting the saved copy
      expect(isCloudRestorePending(db)).toBe(true);
      db.prepare("UPDATE settings SET value = ? WHERE key = 'cloud_restore_first_error_ms'").run(String(Date.now() - 6 * 60 * 1000));
      noteCloudRestoreError(db); // still failing more than 5 minutes later: stop blocking
      expect(isCloudRestorePending(db)).toBe(false);

      const db2 = createDatabase(':memory:');
      try {
        ensureDefaultEvent(db2);
        expect(isCloudRestorePending(db2)).toBe(true);
        markCloudRestoreChecked(db2);
        expect(isCloudRestorePending(db2)).toBe(false);
        // The marker itself is never part of the saved copy
        expect(JSON.stringify(buildWorkspaceBackupSnapshot(db2))).not.toContain('cloud_restore_checked');
      } finally {
        db2.close();
      }
    } finally {
      if (before === undefined) delete process.env['K_SERVICE'];
      else process.env['K_SERVICE'] = before;
      db.close();
    }
  });
});

describe('Default Google Sheet comes back after the saved copy is restored', () => {
  it('fills the default sheet for a restored Andheri event saved under a longer name, and leaves a chosen sheet alone', () => {
    const db = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(db);
      // As after a restore of a copy that had no sheet saved, under a longer event code
      db.prepare("UPDATE events SET slug = 'sso-andheri-centre-opening', sheet_id = '', sheet_tab = 'qr_invite' WHERE id = ?").run(ev.id);
      applyDefaultAndheriSheet(db);
      const row = db.prepare('SELECT sheet_id, sheet_tab FROM events WHERE id = ?').get(ev.id) as { sheet_id: string; sheet_tab: string };
      expect(row.sheet_id).toBe('10F7e5vSKGvNKgHgP1TmmSi_8dA_WrjwOx7j0dIPDgNY');
      expect(row.sheet_tab).toBe('Sheet1');

      db.prepare("UPDATE events SET sheet_id = 'my-own-sheet', sheet_tab = 'Guests' WHERE id = ?").run(ev.id);
      applyDefaultAndheriSheet(db);
      const kept = db.prepare('SELECT sheet_id, sheet_tab FROM events WHERE id = ?').get(ev.id) as { sheet_id: string; sheet_tab: string };
      expect(kept.sheet_id).toBe('my-own-sheet');
      expect(kept.sheet_tab).toBe('Guests');
    } finally {
      db.close();
    }
  });
});

describe('A template saved just after a restart is not undone by the older saved copy', () => {
  it('keeps the newly saved Check-in template, but still brings back an untouched event', () => {
    const cloud = createDatabase(':memory:');
    const fresh = createDatabase(':memory:');
    const untouched = createDatabase(':memory:');
    try {
      // The saved copy: has an invite template, no check-in template yet
      const cloudEv = ensureDefaultEvent(cloud);
      cloud.prepare("UPDATE events SET template_invite = 'saved_invite', template_checkin = '' WHERE id = ?").run(cloudEv.id);
      const snapshot = buildWorkspaceBackupSnapshot(cloud);

      // Restarted tool: the organiser saves the Check-in template before the saved copy is brought back
      const ev = ensureDefaultEvent(fresh);
      fresh.prepare("UPDATE events SET template_checkin = 'sso_andheri_invite_after_check_in' WHERE id = ?").run(ev.id);
      markEventEditedLocally(fresh, ev.id);
      saveEventExtras(fresh, ev.slug, { reminder4Template: 'r4_new' });
      restoreWorkspaceBackupSnapshot(fresh, snapshot);
      const kept = fresh.prepare('SELECT template_checkin FROM events WHERE id = ?').get(ev.id) as { template_checkin: string };
      expect(kept.template_checkin).toBe('sso_andheri_invite_after_check_in');
      expect(getEventExtras(fresh, ev.slug).reminder4Template).toBe('r4_new');
      // The marker never travels into the saved copy
      expect(JSON.stringify(buildWorkspaceBackupSnapshot(fresh))).not.toContain('local_edit:');

      // Restarted tool nobody touched: the saved copy comes back in full
      const ev2 = ensureDefaultEvent(untouched);
      restoreWorkspaceBackupSnapshot(untouched, snapshot);
      const back = untouched.prepare('SELECT template_invite FROM events WHERE id = ?').get(ev2.id) as { template_invite: string };
      expect(back.template_invite).toBe('saved_invite');
    } finally {
      cloud.close();
      fresh.close();
      untouched.close();
    }
  });
});

describe('An added person can open the live tool even before the owner has opened it', () => {
  it('finds the person and their role in the saved copy, and nobody else', async () => {
    const { parseCloudAllowlistRole } = await import('../src/server/auth.ts');
    const row = (email: string, role: string) => ({
      mapValue: { fields: { email: { stringValue: email }, role: { stringValue: role } } },
    });
    const doc = {
      fields: {
        payload: {
          mapValue: {
            fields: { allowlist: { arrayValue: { values: [row('Helper@Example.com', 'organiser'), row('look@example.com', 'viewer')] } } },
          },
        },
      },
    };
    expect(parseCloudAllowlistRole(doc, 'helper@example.com')).toBe('organiser');
    expect(parseCloudAllowlistRole(doc, 'look@example.com')).toBe('viewer');
    expect(parseCloudAllowlistRole(doc, 'stranger@example.com')).toBeNull();
    expect(parseCloudAllowlistRole({}, 'helper@example.com')).toBeNull();
  });
});

describe('The tool loads its saved copy by itself, and a Yes reply is read even with different punctuation', () => {
  it('reads Yes / No button text regardless of commas, full stops or an emoji', async () => {
    const { matchReplyIntent, DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES } = await import('../src/server/domain.ts');
    expect(matchReplyIntent(['Yes, I will attend.'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBe('yes');
    expect(matchReplyIntent(['✅ Yes - I will attend'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBe('yes');
    expect(matchReplyIntent(['No, I will not attend!'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBe('no');
    expect(matchReplyIntent(['Yes but maybe late, will confirm'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBeNull();
    expect(matchReplyIntent(['Thank you'], DEFAULT_YES_PHRASES, DEFAULT_NO_PHRASES)).toBeNull();
  });

  it('turns the saved documents into a full restore: event, guests in order, and the access list', async () => {
    const { buildRestoreSnapshotFromDocs } = await import('../src/server/serverRestore.ts');
    const source = createDatabase(':memory:');
    const target = createDatabase(':memory:');
    try {
      const ev = ensureDefaultEvent(source);
      const now = new Date().toISOString();
      source.prepare("UPDATE events SET status = 'live', template_checkin = 'saved_checkin_tpl' WHERE id = ?").run(ev.id);
      source.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, created_at, updated_at)
         VALUES (?, 'Dr. Saved Guest', '919822200011', '9822200011', 'SSO1111abc', 'sent', ?, ?)`,
      ).run(ev.id, now, now);
      source.prepare("INSERT INTO allowlist (email, role, added_by, created_at) VALUES ('helper@example.com', 'organiser', 'owner', ?)").run(now);
      const snap = buildWorkspaceBackupSnapshot(source) as unknown as {
        events: Array<{ event: Record<string, unknown>; guests: Array<Record<string, unknown>> }>;
        allowlist: unknown[];
        settings: Record<string, string>;
      };
      const first = snap.events[0];
      const eventDocs = [
        { id: 'sso-andheri', data: { slug: 'sso-andheri', name: 'SSO', payload: first.event, chunkCount: 1 } },
        {
          id: 'workspace-metadata',
          data: { slug: 'workspace-metadata', name: 'Workspace Metadata', payload: { allowlist: snap.allowlist, settings: snap.settings }, chunkCount: 0 },
        },
      ];
      const chunks = new Map([['sso-andheri', [{ chunkIndex: 0, guests: first.guests }, { chunkIndex: 5, guests: [{ name: 'stale' }] }]]]);
      const built = buildRestoreSnapshotFromDocs(eventDocs, chunks);
      expect(built.eventCount).toBe(1);
      expect(built.guestCount).toBe(1); // the stale chunk beyond chunkCount is ignored

      ensureDefaultEvent(target);
      const res = restoreWorkspaceBackupSnapshot(target, built.snapshot as never, { replacePristineDefault: true });
      expect(res.restoredGuests).toBe(1);
      const g = target.prepare("SELECT name FROM guests WHERE phone_last10 = '9822200011'").get() as { name: string };
      expect(g.name).toBe('Dr. Saved Guest');
      const e = target.prepare("SELECT status, template_checkin FROM events WHERE slug = 'sso-andheri'").get() as { status: string; template_checkin: string };
      expect(e.status).toBe('live');
      expect(e.template_checkin).toBe('saved_checkin_tpl');
      expect(target.prepare("SELECT role FROM allowlist WHERE email = 'helper@example.com'").get()).toEqual({ role: 'organiser' });
    } finally {
      source.close();
      target.close();
    }
  });
});

describe('A reply shows the guest who replied, not our own WhatsApp number', () => {
  it('lists the sender before the number the reply was sent to', async () => {
    const { extractWebhookSignals } = await import('../src/server/domain.ts');
    const sig = extractWebhookSignals({ to: '918976897192', from: '917084456283', button_text: 'Yes - I will attend' });
    expect(sig.senderPhonesLast10[0]).toBe('7084456283');
    expect(sig.senderPhonesLast10).toContain('8976897192');
  });
});

describe('Guests who said Yes while the event was not Live can still get their QR pass', () => {
  it('re-reads the earlier reply once the event is Live, sends the pass once, and clears Needs attention', async () => {
    const db = createDatabase(':memory:');
    const app = express();
    app.use(express.json({ limit: '15mb' }));
    registerAppRoutes(app, db, { passIdSecret: 'test-pass-secret', webhookToken: 'test-webhook-token' });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const eventId = seedTestEvent(db, 'draft');
      db.prepare('UPDATE events SET practice_mode = 1, qr_on_yes = 1 WHERE id = ?').run(eventId);
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO guests (event_id, name, phone, phone_last10, pass_id, invite_status, created_at, updated_at)
         VALUES (?, 'Dr. Early Yes', '917084456283', '7084456283', 'SSO7777abc', 'sent', ?, ?)`,
      ).run(eventId, now, now);

      // The reply arrives while the event is still a draft: nobody is matched
      const { webhookId } = recordIncomingWebhook(db, { to: '918976897192', from: '917084456283', button_text: 'Yes - I will attend' });
      await processWebhookEvent(db, webhookId, 'http://localhost:3000');
      const open = () => (db.prepare('SELECT COUNT(*) AS c FROM needs_attention_replies WHERE resolved = 0').get() as { c: number }).c;
      expect(open()).toBe(1);
      const shown = db.prepare('SELECT phone_last10 FROM needs_attention_replies').get() as { phone_last10: string };
      expect(shown.phone_last10).toBe('7084456283'); // the guest's number, not our own line

      const call = async (dryRun: boolean) => {
        const res = await fetch(`${apiBase}/api/organiser/events/${eventId}/recheck-replies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun }),
        });
        return { status: res.status, data: (await res.json()) as Record<string, unknown> };
      };
      expect((await call(true)).status).toBe(400); // not Live yet

      db.prepare("UPDATE events SET status = 'live' WHERE id = ?").run(eventId);
      const preview = await call(true);
      expect(preview.data.qrToSend).toBe(1);
      expect((db.prepare('SELECT rsvp FROM guests WHERE event_id = ?').get(eventId) as { rsvp: string }).rsvp).not.toBe('yes'); // preview changes nothing

      const done = await call(false);
      expect(done.status).toBe(200);
      const g = db.prepare('SELECT rsvp, pass_status FROM guests WHERE event_id = ?').get(eventId) as { rsvp: string; pass_status: string };
      expect(g.rsvp).toBe('yes');
      expect(['practice', 'sent']).toContain(g.pass_status);
      expect(open()).toBe(0);
      expect((await call(true)).data.qrToSend).toBe(0); // never sent twice
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});

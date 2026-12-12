import crypto from 'node:crypto';
import http from 'node:http';
import { describe, expect, it } from 'vitest';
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
  DEFAULT_SCANNER_PIN,
  claimCheckinMsgForGuest,
  claimPassForYes,
  createDatabase,
  ensureDefaultEvent,
  generateUniquePassIdForEvent,
  getDefaultEventPayload,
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
import { formatIst } from '../src/server/time.ts';
import {
  inspectTemplateMetadata,
  isLimitOrQuotaError,
  parseTubelightFailure,
  resolveTemplateBodyParams,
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
      expect(ev.sheet_tab).toBe('qr_invite');
      const code = generateAppsScriptCode(ev, 'https://events.example.org');
      expect(code).toContain("TAB_NAME: \"qr_invite\"");
      expect(code).toContain("'Name', 'Phone Number', 'Invite status (RSVP)', 'QR sent'");
      expect(code).toContain("'Pass ID', 'Checked in', 'Check-in time', 'Checked in by'");
      expect(code).toContain("'Reminder Sent', 'Remarks'");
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
});




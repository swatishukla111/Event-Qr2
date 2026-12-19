import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import {
  claimPassForYes,
  getEventExtras,
  getReminderPhoto,
  logActivity,
  notifyCloudDirty,
  parseEventPassLayout,
  type EventRow,
  type GuestRow,
} from './db.ts';
import {
  DEFAULT_NO_PHRASES,
  DEFAULT_YES_PHRASES,
  explainWhatsAppError,
  extractWebhookSignals,
  matchReplyIntent,
} from './domain.ts';
import { renderOrLoadPassPng } from './passRenderer.ts';
import { enqueueSheetWrite, scheduleImmediateSheetSync } from './sheets.ts';
import { formatIst, getIstDayUtcBounds, nowUtcIso } from './time.ts';
import {
  fetchTubelightDeliveryStatus,
  sendWhatsAppTemplate,
  templateNeedsHeaderImage,
  type TemplateBodyVarsMode,
} from './tubelight.ts';

export function getPublicBaseUrl(fallbackBaseUrl?: string): string {
  const fromEnv = process.env['APP_URL']?.trim();
  const base = fromEnv && fromEnv !== 'MY_APP_URL' ? fromEnv : fallbackBaseUrl || 'http://localhost:3000';
  return base.replace(/\/+$/, '');
}

export function assessAppUrlForWhatsApp(appUrlRaw?: string): {
  unsafe: boolean;
  reason: string;
  resolvedAppUrl: string;
} {
  const raw = (appUrlRaw ?? process.env['APP_URL'] ?? '').trim();
  if (!raw || raw === 'MY_APP_URL') {
    return { unsafe: true, reason: 'APP_URL is empty.', resolvedAppUrl: '' };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { unsafe: true, reason: 'APP_URL is not a valid URL.', resolvedAppUrl: raw };
  }
  if (parsed.protocol !== 'https:') {
    return { unsafe: true, reason: 'APP_URL is not https.', resolvedAppUrl: raw };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.startsWith('ais-dev-') ||
    host.endsWith('aistudio.google.com') ||
    host === 'accounts.google.com'
  ) {
    return {
      unsafe: true,
      reason: 'APP_URL points to a local or sign-in protected preview address.',
      resolvedAppUrl: raw,
    };
  }
  return { unsafe: false, reason: '', resolvedAppUrl: raw };
}

export async function verifyPublicPassUrl(
  passUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  status?: number;
  contentType?: string;
  byteLength?: number;
  reason?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(passUrl);
  } catch {
    return { ok: false, reason: 'Pass picture link is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Pass picture link must use HTTP or HTTPS.' };
  }

  try {
    const res = await fetchImpl(passUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'image/png' },
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: res.status,
        reason: `Pass picture link redirected (HTTP ${res.status}, possibly a sign-in page); WhatsApp cannot follow login redirects.`,
      };
    }

    if (res.status !== 200) {
      return {
        ok: false,
        status: res.status,
        reason: `Pass picture link returned HTTP ${res.status} instead of 200.`,
      };
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('image/png')) {
      return {
        ok: false,
        status: res.status,
        contentType,
        reason: contentType.includes('text/html')
          ? 'Pass picture link returned a web/sign-in page (text/html) instead of a PNG image.'
          : `Pass picture link returned Content-Type "${contentType || 'unknown'}" instead of image/png.`,
      };
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      return {
        ok: false,
        status: res.status,
        contentType,
        byteLength: 0,
        reason: 'Pass picture link returned an empty 0-byte response.',
      };
    }
    if (buf.byteLength >= 1024 * 1024) {
      return {
        ok: false,
        status: res.status,
        contentType,
        byteLength: buf.byteLength,
        reason: `Pass picture size (${Math.round(buf.byteLength / 1024)} KB) exceeds 1 MB limit.`,
      };
    }

    const hasPngMagic =
      buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!hasPngMagic) {
      return {
        ok: false,
        status: res.status,
        contentType,
        byteLength: buf.byteLength,
        reason: 'Pass picture response is not a valid PNG image.',
      };
    }

    return { ok: true, status: res.status, contentType, byteLength: buf.byteLength };
  } catch (err) {
    return {
      ok: false,
      reason: `Could not reach pass picture link: ${err instanceof Error ? err.message : 'Network error'}`,
    };
  }
}

export function buildGuestPassImageUrl(baseUrl: string, passId: string, eventId?: number): string {
  const unix = Math.floor(Date.now() / 1000);
  // The event is named in the link, so a guest who is in two events always gets the right event's pass design
  const eventPart = eventId ? `&e=${eventId}` : '';
  return `${baseUrl}/pass/${encodeURIComponent(passId)}.png?v=${unix}${eventPart}`;
}

export function buildEventInviteImageUrl(baseUrl: string, event: EventRow): string {
  if (event.invite_image_url && /^https?:\/\//i.test(event.invite_image_url.trim())) {
    return event.invite_image_url.trim();
  }
  return `${baseUrl}/api/public/events/${encodeURIComponent(event.slug)}/invite-image.png`;
}

export function reminderPhotoMissingMessage(wave: number): string {
  return `The Reminder ${wave} template has a picture at the top, but no photo is uploaded for Reminder ${wave}. Upload your photo in the box "Your own photo for Reminder 1, 2, 3" and send again. (The QR pass is sent only by "Reminder + QR".)`;
}

/** Link to the organiser's own photo for Reminder 1, 2 or 3, or '' when none has been uploaded. */
export function buildReminderPhotoUrl(db: Database.Database, baseUrl: string, event: EventRow, wave: number): string {
  if (wave < 1 || wave > 3) return '';
  const photo = getReminderPhoto(db, event.slug, wave);
  if (!photo) return '';
  const ext = photo.mime === 'image/png' ? 'png' : 'jpg';
  return `${baseUrl}/api/public/events/${encodeURIComponent(event.slug)}/reminder-photo/${wave}.${ext}?v=${encodeURIComponent(photo.updatedAt)}`;
}

export function buildPersonalInviteImageUrl(baseUrl: string, event: EventRow): string {
  const versionTag = event.updated_at ? encodeURIComponent(event.updated_at) : String(Date.now());
  return `${baseUrl}/api/public/events/${encodeURIComponent(event.slug)}/personal-invite-image.png?v=${versionTag}`;
}

export function getTodaySendCount(db: Database.Database, eventId: number): number {
  const { startIso, endIso } = getIstDayUtcBounds();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM message_logs
       WHERE event_id = ?
         AND kind IN ('invite', 'reminder', 'reminder_2', 'reminder_3', 'reminder_4', 'checkin_msg', 'thankyou')
         AND status != 'practice'
         AND created_at >= ?
         AND created_at < ?`,
    )
    .get(eventId, startIso, endIso) as { cnt: number };
  return row.cnt;
}

export async function ensureGuestPassPngReady(event: EventRow, guest: GuestRow): Promise<void> {
  await renderOrLoadPassPng({
    eventId: event.id,
    eventName: event.name,
    venueName: event.venue_name,
    eventDateLabel: formatIst(`${event.event_date}T${event.start_time}:00+05:30`).split(',')[0] || event.event_date,
    passId: guest.pass_id,
    guestName: guest.name,
    artworkBuffer: event.pass_artwork_blob,
    layout: parseEventPassLayout(event.pass_layout_json),
  });
}

function scheduleDeliveryReportFollowUp(
  db: Database.Database,
  messageLogId: number,
  guestId: number,
  eventId: number,
  phone: string,
  templateName: string,
  providerMessageId: string,
  what: 'pass' | 'reminder_4' = 'pass',
): void {
  const timer = setTimeout(async () => {
    try {
      const logRow = db
        .prepare('SELECT id, status FROM message_logs WHERE id = ?')
        .get(messageLogId) as { id: number; status: string } | undefined;
      if (!logRow || logRow.status !== 'sent') {
        return;
      }

      const dlr = await fetchTubelightDeliveryStatus(db, {
        providerMessageId,
        phone,
        templateName,
      });

      if (!dlr.found || !dlr.status || dlr.status === 'sent') {
        return;
      }

      const now = nowUtcIso();
      const friendlyErr =
        dlr.status === 'failed' ? explainWhatsAppError(dlr.errorDetail ?? '', dlr.errorCode) : '';

      db.prepare(
        `UPDATE message_logs
         SET status = ?,
             error_code = ?,
             error_detail = ?,
             raw_response = CASE WHEN ? != '' THEN ? ELSE raw_response END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        dlr.status,
        dlr.status === 'failed' ? dlr.errorCode ?? '' : '',
        friendlyErr,
        dlr.rawSnippet ?? '',
        (dlr.rawSnippet ?? '').slice(0, 400),
        now,
        messageLogId,
      );

      if (what === 'reminder_4') {
        // Reminder + QR: WhatsApp's own answer is shown on the guest, and a refused one can be sent again
        if (dlr.status === 'failed') {
          db.prepare(
            `UPDATE guests
             SET reminder_status = 'failed',
                 reminder_4_at = NULL,
                 last_error = ?,
                 last_result = ?,
                 needs_sheet_sync = 1,
                 updated_at = ?
             WHERE id = ?`,
          ).run(friendlyErr, (dlr.errorDetail || friendlyErr).slice(0, 300), now, guestId);
          scheduleImmediateSheetSync(db, eventId, undefined, guestId, 'dlr_failed');
          logActivity(
            db,
            eventId,
            'tubelight_dlr',
            'reminder_4_failed',
            `WhatsApp did not deliver Reminder + QR to guest #${guestId}: ${friendlyErr}`,
          );
        } else {
          db.prepare(
            `UPDATE guests SET reminder_status = ?, last_result = ?, updated_at = ? WHERE id = ?`,
          ).run(dlr.status, `Delivery report: ${dlr.status}`, now, guestId);
        }
        notifyCloudDirty(db);
        return;
      }

      if (dlr.status === 'failed') {
        db.prepare(
          `UPDATE guests
           SET pass_status = 'failed',
               last_error = ?,
               last_result = ?,
               needs_sheet_sync = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(friendlyErr, (dlr.errorDetail || friendlyErr).slice(0, 300), now, guestId);
        scheduleImmediateSheetSync(db, eventId, undefined, guestId, 'dlr_failed');
        logActivity(
          db,
          eventId,
          'tubelight_dlr',
          'pass_failed',
          `Delivery report failure for guest #${guestId}: ${friendlyErr}`,
        );
      } else {
        db.prepare(
          `UPDATE guests
           SET pass_status = ?,
               last_error = CASE WHEN ? IN ('delivered', 'read') THEN '' ELSE last_error END,
               last_result = ?,
               needs_sheet_sync = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(dlr.status, dlr.status, `Delivery report: ${dlr.status}`, now, guestId);
        scheduleImmediateSheetSync(db, eventId, undefined, guestId, 'dlr_update');
      }
      notifyCloudDirty(db);
    } catch {
      // ignore transient follow-up check error
    }
  }, 60_000);
  timer.unref?.();
}

export async function sendPassToGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
  options: {
    isAutomaticYes: boolean;
    attemptNumber?: number;
    actor?: string;
    passImageUrlOverride?: string;
    forcePublicUrlCheck?: boolean;
    fetchImpl?: typeof fetch;
  },
): Promise<{ ok: boolean; error?: string; practice?: boolean; limitReached?: boolean }> {
  const now = nowUtcIso();
  const actor = options.actor || (options.isAutomaticYes ? 'webhook' : 'organiser');
  logActivity(
    db,
    event.id,
    actor,
    'pass_attempt',
    `Attempting QR pass send (${event.template_pass || 'no template'}) to "${guest.name}" (${guest.phone}).`,
  );

  try {
    await ensureGuestPassPngReady(event, guest);
    const passUrl = options.passImageUrlOverride ?? buildGuestPassImageUrl(baseUrl, guest.pass_id, event.id);

    if (event.practice_mode !== 1 || options.forcePublicUrlCheck) {
      const check = await verifyPublicPassUrl(passUrl, options.fetchImpl);
      if (!check.ok) {
        const reason = check.reason || 'Pass picture link is not publicly reachable.';
        db.prepare(
          `INSERT INTO message_logs
           (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pass', ?, '', 'failed', 'PASS_IMAGE_CHECK_FAILED', ?, ?, ?, ?)`,
        ).run(event.id, guest.id, guest.name, guest.phone, event.template_pass, reason, passUrl.slice(0, 400), now, now);

        db.prepare(
          `UPDATE guests
           SET pass_status = 'failed',
               last_error = ?,
               last_result = ?,
               needs_sheet_sync = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(reason.slice(0, 300), reason.slice(0, 300), now, guest.id);

        scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'pass_blocked');
        logActivity(
          db,
          event.id,
          actor,
          'pass_failed',
          `QR pass blocked for "${guest.name}" before sending: ${reason}`,
        );
        return { ok: false, error: reason };
      }
    }

    const result = await sendWhatsAppTemplate(db, {
      toPhone: guest.phone,
      guestName: guest.name,
      templateName: event.template_pass,
      language: event.template_language,
      headerImageUrl: passUrl,
      practiceMode: event.practice_mode === 1,
      bodyVarsMode: event.template_pass_body_vars ?? 'guest_name',
    });

    const logInfo = db
      .prepare(
        `INSERT INTO message_logs
         (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pass', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        guest.id,
        guest.name,
        guest.phone,
        event.template_pass,
        result.providerMessageId ?? '',
        result.ok ? (result.practice ? 'practice' : 'sent') : 'failed',
        result.errorCode ?? '',
        result.friendlyError ?? '',
        result.rawSnippet,
        now,
        now,
      );

    if (result.ok) {
      db.prepare(
        `UPDATE guests
         SET pass_status = ?,
             pass_at = ?,
             pass_retry_count = 0,
             pass_next_retry_at = NULL,
             last_error = '',
             last_result = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(result.practice ? 'practice' : 'sent', now, result.rawSnippet.slice(0, 300), now, guest.id);

      if (!result.practice) {
        scheduleDeliveryReportFollowUp(
          db,
          Number(logInfo.lastInsertRowid),
          guest.id,
          event.id,
          guest.phone,
          event.template_pass,
          result.providerMessageId ?? '',
        );
      }

      scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'pass_sent');
      notifyCloudDirty(db);
      return { ok: true, practice: result.practice };
    }

    const currentRetry = options.attemptNumber ?? guest.pass_retry_count ?? 0;
    logActivity(
      db,
      event.id,
      actor,
      'pass_failed',
      `QR pass failed for "${guest.name}": ${result.friendlyError ?? 'Unknown Tubelight error'}`,
    );

    if (options.isAutomaticYes && currentRetry < 6) {
      const nextRetryAt = new Date(Date.now() + 65_000).toISOString();
      db.prepare(
        `UPDATE guests
         SET pass_status = 'retry_wait',
             pass_retry_count = ?,
             pass_next_retry_at = ?,
             last_error = ?,
             last_result = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        currentRetry + 1,
        nextRetryAt,
        result.friendlyError ?? 'Pass send failed',
        result.rawSnippet.slice(0, 300),
        now,
        guest.id,
      );
    } else {
      db.prepare(
        `UPDATE guests
         SET pass_status = 'failed',
             last_error = ?,
             last_result = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(result.friendlyError ?? 'QR pass send failed', result.rawSnippet.slice(0, 300), now, guest.id);
    }

    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'pass_failed');
    return { ok: false, error: result.friendlyError, limitReached: result.limitReached };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected pass send error';
    db.prepare(
      `UPDATE guests
       SET pass_status = 'failed',
           last_error = ?,
           last_result = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(msg.slice(0, 300), msg.slice(0, 300), now, guest.id);
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'pass_error');
    logActivity(db, event.id, actor, 'pass_failed', `QR pass error for "${guest.name}": ${msg.slice(0, 200)}`);
    return { ok: false, error: msg };
  }
}

export interface ApplyRsvpOutcome {
  rsvp: 'yes' | 'no';
  passClaimed: boolean;
  passOk: boolean;
  error?: string;
  actionSummary: string;
}

/**
 * Shared RSVP handler used by:
 * 1) Real incoming webhooks after parsing
 * 2) Organiser "Simulate reply" tool
 * 3) Manual guest-row "Mark as Yes and send QR"
 */
export async function applyGuestRsvpDecision(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  intent: 'yes' | 'no',
  baseUrl: string,
  options: {
    actor: string;
    sourceLabel: string;
    ignoreQrOnYesSetting?: boolean;
    forcePublicUrlCheck?: boolean;
    passImageUrlOverride?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<ApplyRsvpOutcome> {
  const now = nowUtcIso();
  db.prepare(
    `UPDATE guests
     SET rsvp = ?,
         rsvp_at = ?,
         needs_sheet_sync = 1,
         updated_at = ?
     WHERE id = ?`,
  ).run(intent, now, now, guest.id);

  enqueueSheetWrite(db, event.id, guest.id, intent === 'yes' ? 'rsvp_yes' : 'rsvp_no');

  logActivity(
    db,
    event.id,
    options.actor,
    intent === 'yes' ? 'rsvp_yes' : 'rsvp_no',
    `${options.sourceLabel}: Recorded RSVP "${intent === 'yes' ? 'Yes' : 'No'}" for "${guest.name}" (${guest.phone}).`,
  );

  if (intent === 'no') {
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'rsvp_no');
    return {
      rsvp: 'no',
      passClaimed: false,
      passOk: false,
      actionSummary: `Recorded No for ${guest.name} (no QR sent)`,
    };
  }

  if (!options.ignoreQrOnYesSetting && event.qr_on_yes !== 1) {
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'rsvp_yes_no_auto_qr');
    return {
      rsvp: 'yes',
      passClaimed: false,
      passOk: false,
      actionSummary: `Recorded Yes for ${guest.name} (automatic QR is OFF)`,
    };
  }

  const claimed = claimPassForYes(db, guest.id, now);
  if (!claimed) {
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'rsvp_yes_already_sent');
    return {
      rsvp: 'yes',
      passClaimed: false,
      passOk: false,
      actionSummary: `Recorded Yes for ${guest.name}; QR pass already sent or queued`,
    };
  }

  const refreshedGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guest.id) as GuestRow;
  const sendOutcome = await sendPassToGuest(db, event, refreshedGuest, baseUrl, {
    isAutomaticYes: true,
    attemptNumber: 0,
    actor: options.actor,
    forcePublicUrlCheck: options.forcePublicUrlCheck,
    passImageUrlOverride: options.passImageUrlOverride,
    fetchImpl: options.fetchImpl,
  });

  if (sendOutcome.ok) {
    return {
      rsvp: 'yes',
      passClaimed: true,
      passOk: true,
      actionSummary: sendOutcome.practice
        ? `Recorded Yes and practice QR pass for ${guest.name}`
        : `Recorded Yes and sent QR pass to ${guest.name}`,
    };
  }

  return {
    rsvp: 'yes',
    passClaimed: true,
    passOk: false,
    error: sendOutcome.error,
    actionSummary: `Recorded Yes for ${guest.name}; QR pass failed: ${sendOutcome.error || 'send failed'}`,
  };
}

export interface PersonalisedInviteSendOptions {
  templateNameOverride?: string;
  templateLanguageOverride?: string;
  bodyVarsModeOverride?: TemplateBodyVarsMode;
  headerMode?: 'invite_image' | 'custom_upload' | 'guest_qr_pass' | 'custom_url' | 'no_image';
  customHeaderImageUrl?: string;
  personalNote?: string;
  autoTriggerQr?: boolean;
  actor?: string;
  fetchImpl?: typeof fetch;
}

export async function sendInviteToGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
  options?: PersonalisedInviteSendOptions,
): Promise<{ ok: boolean; error?: string; limitReached?: boolean }> {
  const now = nowUtcIso();
  const hasTemplateOverride = options?.templateNameOverride !== undefined;
  const templateName = hasTemplateOverride
    ? String(options?.templateNameOverride ?? '').trim()
    : event.template_invite.trim();
  const templateLanguage = (options?.templateLanguageOverride ?? event.template_language).trim() || 'en';
  const bodyVarsMode = options?.bodyVarsModeOverride ?? event.template_invite_body_vars ?? 'none';
  const headerMode = options?.headerMode ?? 'invite_image';

  if (!templateName) {
    const reason = 'Invite template name is empty.';
    db.prepare(
      `INSERT INTO message_logs
       (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'invite', '', '', 'failed', 'MISSING_TEMPLATE', ?, ?, ?, ?)`,
    ).run(event.id, guest.id, guest.name, guest.phone, reason, reason, now, now);
    db.prepare(
      `UPDATE guests
       SET invite_status = 'failed',
           last_error = ?,
           last_result = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(reason, reason, now, guest.id);
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_failed');
    notifyCloudDirty(db);
    return { ok: false, error: reason };
  }

  let headerUrl = buildEventInviteImageUrl(baseUrl, event);
  if (headerMode === 'no_image') {
    headerUrl = '';
  } else if (headerMode === 'custom_upload') {
    if (!event.personal_invite_image_blob || event.personal_invite_image_blob.length === 0) {
      const reason = 'Please upload a personalised invite image first.';
      db.prepare(
        `INSERT INTO message_logs
         (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'invite', ?, '', 'failed', 'PERSONAL_IMAGE_MISSING', ?, ?, ?, ?)`,
      ).run(event.id, guest.id, guest.name, guest.phone, templateName, reason, reason, now, now);
      db.prepare(
        `UPDATE guests
         SET invite_status = 'failed',
             last_error = ?,
             last_result = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(reason, reason, now, guest.id);
      scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_failed');
      notifyCloudDirty(db);
      return { ok: false, error: reason };
    }
    headerUrl = buildPersonalInviteImageUrl(baseUrl, event);
  } else if (headerMode === 'guest_qr_pass') {
    try {
      await ensureGuestPassPngReady(event, guest);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unable to generate QR pass image.';
      db.prepare(
        `INSERT INTO message_logs
         (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'invite', ?, '', 'failed', 'PASS_RENDER_FAILED', ?, ?, ?, ?)`,
      ).run(event.id, guest.id, guest.name, guest.phone, templateName, reason.slice(0, 300), reason.slice(0, 400), now, now);
      db.prepare(
        `UPDATE guests
         SET invite_status = 'failed',
             last_error = ?,
             last_result = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(reason.slice(0, 300), reason.slice(0, 300), now, guest.id);
      scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_failed');
      notifyCloudDirty(db);
      return { ok: false, error: reason };
    }
    headerUrl = buildGuestPassImageUrl(baseUrl, guest.pass_id, event.id);
    if (event.practice_mode !== 1) {
      const check = await verifyPublicPassUrl(headerUrl, options?.fetchImpl);
      if (!check.ok) {
        const reason = check.reason || 'Pass picture link is not publicly reachable.';
        db.prepare(
          `INSERT INTO message_logs
           (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'invite', ?, '', 'failed', 'PASS_IMAGE_CHECK_FAILED', ?, ?, ?, ?)`,
        ).run(event.id, guest.id, guest.name, guest.phone, templateName, reason, headerUrl.slice(0, 400), now, now);
        db.prepare(
          `UPDATE guests
           SET invite_status = 'failed',
               last_error = ?,
               last_result = ?,
               needs_sheet_sync = 1,
               updated_at = ?
           WHERE id = ?`,
        ).run(reason.slice(0, 300), reason.slice(0, 300), now, guest.id);
        scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_failed');
        notifyCloudDirty(db);
        return { ok: false, error: reason };
      }
    }
  } else if (headerMode === 'custom_url' && options?.customHeaderImageUrl?.trim()) {
    headerUrl = options.customHeaderImageUrl.trim();
  }

  const result = await sendWhatsAppTemplate(db, {
    toPhone: guest.phone,
    guestName: guest.name,
    templateName,
    language: templateLanguage,
    headerImageUrl: headerUrl || undefined,
    practiceMode: event.practice_mode === 1,
    bodyVarsMode,
    personalNote: options?.personalNote,
  });

  db.prepare(
    `INSERT INTO message_logs
     (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'invite', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    guest.id,
    guest.name,
    guest.phone,
    templateName,
    result.providerMessageId ?? '',
    result.ok ? (result.practice ? 'practice' : 'sent') : 'failed',
    result.errorCode ?? '',
    result.friendlyError ?? '',
    result.rawSnippet,
    now,
    now,
  );

  if (result.ok) {
    const sentState = result.practice ? 'practice' : 'sent';
    if (headerMode === 'guest_qr_pass') {
      db.prepare(
        `UPDATE guests
         SET invite_status = ?,
             invite_at = ?,
             pass_status = CASE WHEN pass_status IN ('not_sent', 'failed', 'retry_wait', 'claiming') THEN ? ELSE pass_status END,
             pass_at = COALESCE(pass_at, ?),
             pass_claimed_for_rsvp_at = COALESCE(pass_claimed_for_rsvp_at, ?),
             last_error = '',
             last_result = ?,
             sheet_excluded = 0,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(sentState, now, sentState, now, now, result.rawSnippet.slice(0, 300), now, guest.id);
    } else {
      db.prepare(
        `UPDATE guests
         SET invite_status = ?,
             invite_at = ?,
             last_error = '',
             last_result = ?,
             sheet_excluded = 0,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(sentState, now, result.rawSnippet.slice(0, 300), now, guest.id);
    }
    // Prepare the 1600x1600 pass PNG ahead of time so Yes -> QR send or door scan is immediate
    if (headerMode !== 'guest_qr_pass') {
      try {
        await ensureGuestPassPngReady(event, guest);
      } catch {
        // Non-fatal: pass will still be rendered on demand if pre-warm fails
      }
    }
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_sent');
    notifyCloudDirty(db);
    return { ok: true };
  }

  db.prepare(
    `UPDATE guests
     SET invite_status = 'failed',
         last_error = ?,
         last_result = ?,
         needs_sheet_sync = 1,
         updated_at = ?
     WHERE id = ?`,
  ).run(result.friendlyError ?? 'Invite send failed', result.rawSnippet.slice(0, 300), now, guest.id);
  scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'invite_failed');
  notifyCloudDirty(db);
  return { ok: false, error: result.friendlyError, limitReached: result.limitReached };
}

export async function sendPersonalisedInviteForGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
  options: PersonalisedInviteSendOptions,
): Promise<{
  ok: boolean;
  error?: string;
  limitReached?: boolean;
  qrTriggered?: boolean;
  qrError?: string;
}> {
  const resolvedTemplateName = String(options.templateNameOverride ?? '').trim();
  const safeOptions: PersonalisedInviteSendOptions = {
    ...options,
    templateNameOverride: resolvedTemplateName,
    headerMode: options.headerMode ?? 'no_image',
  };
  const inviteRes = await sendInviteToGuest(db, event, guest, baseUrl, safeOptions);
  if (!inviteRes.ok) {
    return inviteRes;
  }

  if (!options.autoTriggerQr || options.headerMode === 'guest_qr_pass') {
    return { ok: true };
  }

  const freshGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guest.id) as GuestRow | undefined;
  if (!freshGuest) {
    return { ok: true };
  }

  if (['sent', 'delivered', 'read', 'practice'].includes(freshGuest.pass_status)) {
    return { ok: true, qrTriggered: false };
  }

  if (!(event.template_pass || '').trim()) {
    return {
      ok: true,
      qrTriggered: false,
      qrError: 'Regular QR Pass template name is empty in Settings.',
    };
  }

  if (event.daily_cap != null && event.daily_cap > 0 && event.practice_mode !== 1) {
    const sentToday = getTodaySendCount(db, event.id);
    if (sentToday >= event.daily_cap) {
      return {
        ok: true,
        qrTriggered: false,
        limitReached: true,
        qrError: `Daily limit (${event.daily_cap}) reached before QR pass could be sent.`,
      };
    }
  }

  const passRes = await sendPassToGuest(db, event, freshGuest, baseUrl, {
    isAutomaticYes: true,
    attemptNumber: 0,
    actor: options.actor || 'personalised_invite',
    fetchImpl: options.fetchImpl,
  });

  if (passRes.ok) {
    const claimedAt = freshGuest.rsvp_at || nowUtcIso();
    db.prepare(
      `UPDATE guests
       SET pass_claimed_for_rsvp_at = COALESCE(pass_claimed_for_rsvp_at, ?),
           updated_at = ?
       WHERE id = ?`,
    ).run(claimedAt, nowUtcIso(), freshGuest.id);
    notifyCloudDirty(db);
    return { ok: true, qrTriggered: true };
  }

  return {
    ok: true,
    qrTriggered: false,
    limitReached: passRes.limitReached,
    qrError: passRes.error || 'QR pass send failed',
  };
}

export async function sendReminderToGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
  wave: 1 | 2 | 3 | 4 = 1,
): Promise<{ ok: boolean; error?: string; limitReached?: boolean }> {
  const now = nowUtcIso();
  // Reminder 4 has its own template and a tick-box for attaching the guest's QR pass
  const r4 = wave === 4 ? getEventExtras(db, event.slug) : null;
  // Reminder 1, 2, 3: the organiser's own photo when one is uploaded, otherwise no picture at all.
  // The QR pass is sent ONLY by Reminder + QR (the 4th one).
  if (wave === 4) await ensureGuestPassPngReady(event, guest);
  const passUrl: string | undefined =
    wave === 4 ? buildGuestPassImageUrl(baseUrl, guest.pass_id, event.id) : buildReminderPhotoUrl(db, baseUrl, event, wave) || undefined;
  const templateName =
    wave === 4
      ? r4?.reminder4Template || ''
      : wave === 3
      ? event.template_reminder_3?.trim() || event.template_reminder
      : wave === 2
        ? event.template_reminder_2?.trim() || event.template_reminder
        : event.template_reminder;
  const bodyVarsMode =
    wave === 3
      ? event.template_reminder_3_body_vars ?? event.template_reminder_body_vars ?? 'guest_name'
      : wave === 2
        ? event.template_reminder_2_body_vars ?? event.template_reminder_body_vars ?? 'guest_name'
        : event.template_reminder_body_vars ?? 'guest_name';
  const logKind = wave === 1 ? 'reminder' : `reminder_${wave}`;

  if (!passUrl && event.practice_mode !== 1 && (await templateNeedsHeaderImage(db, templateName, event.template_language))) {
    // never fall back to the QR pass: stop and say what is missing
    return { ok: false, error: reminderPhotoMissingMessage(wave) };
  }

  if (wave === 4 && passUrl && event.practice_mode !== 1) {
    // Same check as the QR pass message: WhatsApp must be able to open this guest's pass picture
    const check = await verifyPublicPassUrl(passUrl);
    if (!check.ok) {
      const reason = check.reason || 'Pass picture link is not publicly reachable.';
      db.prepare(
        `INSERT INTO message_logs
         (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '', 'failed', 'PASS_IMAGE_CHECK_FAILED', ?, ?, ?, ?)`,
      ).run(event.id, guest.id, guest.name, guest.phone, logKind, templateName, reason, passUrl.slice(0, 400), now, now);
      db.prepare(
        `UPDATE guests SET reminder_status = 'failed', last_error = ?, last_result = ?, updated_at = ? WHERE id = ?`,
      ).run(reason.slice(0, 300), reason.slice(0, 300), now, guest.id);
      notifyCloudDirty(db);
      return { ok: false, error: reason };
    }
  }

  const result = await sendWhatsAppTemplate(db, {
    toPhone: guest.phone,
    guestName: guest.name,
    templateName,
    language: event.template_language,
    headerImageUrl: passUrl,
    practiceMode: event.practice_mode === 1,
    bodyVarsMode,
  });

  const reminderLogInfo = db.prepare(
    `INSERT INTO message_logs
     (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    guest.id,
    guest.name,
    guest.phone,
    logKind,
    templateName,
    result.providerMessageId ?? '',
    result.ok ? (result.practice ? 'practice' : 'sent') : 'failed',
    result.errorCode ?? '',
    result.friendlyError ?? '',
    result.rawSnippet,
    now,
    now,
  );

  if (result.ok) {
    if (wave === 4 && result.practice) {
      db.prepare("UPDATE guests SET last_error = '', last_result = ?, updated_at = ? WHERE id = ?").run(
        result.rawSnippet.slice(0, 300),
        now,
        guest.id,
      );
      return { ok: true };
    }
    const waveCol =
      wave === 4 ? 'reminder_4_at' : wave === 3 ? 'reminder_3_at' : wave === 2 ? 'reminder_2_at' : 'reminder_1_at';
    db.prepare(
      `UPDATE guests
       SET reminder_status = ?,
           reminder_at = ?,
           reminder_count = CASE WHEN ? = 4 THEN reminder_count ELSE MAX(reminder_count + 1, ?) END,
           ${waveCol} = ?,
           last_error = '',
           last_result = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(result.practice ? 'practice' : 'sent', now, wave, wave, now, result.rawSnippet.slice(0, 300), now, guest.id);
    if (wave === 4 && !result.practice) {
      // A minute later, ask Tubelight what WhatsApp did with it, so a refused message does not stay as "sent"
      scheduleDeliveryReportFollowUp(
        db,
        Number(reminderLogInfo.lastInsertRowid),
        guest.id,
        event.id,
        guest.phone,
        templateName,
        result.providerMessageId ?? '',
        'reminder_4',
      );
    }
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'reminder_sent');
    notifyCloudDirty(db);
    return { ok: true };
  }

  db.prepare(
    `UPDATE guests
     SET reminder_status = 'failed',
         last_error = ?,
         last_result = ?,
         needs_sheet_sync = 1,
         updated_at = ?
     WHERE id = ?`,
  ).run(result.friendlyError ?? 'Reminder send failed', result.rawSnippet.slice(0, 300), now, guest.id);
  scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'reminder_failed');
  notifyCloudDirty(db);
  return { ok: false, error: result.friendlyError, limitReached: result.limitReached };
}

export async function sendCheckinMessageToGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
): Promise<{ ok: boolean; error?: string; limitReached?: boolean }> {
  const now = nowUtcIso();
  const headerUrl = buildEventInviteImageUrl(baseUrl, event);
  const result = await sendWhatsAppTemplate(db, {
    toPhone: guest.phone,
    guestName: guest.name,
    templateName: event.template_checkin,
    language: event.template_language,
    headerImageUrl: headerUrl,
    headerOptional: true,
    practiceMode: event.practice_mode === 1,
    bodyVarsMode: event.template_checkin_body_vars ?? 'guest_name',
  });

  db.prepare(
    `INSERT INTO message_logs
     (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'checkin_msg', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    guest.id,
    guest.name,
    guest.phone,
    event.template_checkin,
    result.providerMessageId ?? '',
    result.ok ? (result.practice ? 'practice' : 'sent') : 'failed',
    result.errorCode ?? '',
    result.friendlyError ?? '',
    result.rawSnippet,
    now,
    now,
  );

  if (result.ok) {
    db.prepare(
      `UPDATE guests
       SET checkin_msg_status = ?,
           checkin_msg_at = ?,
           last_error = '',
           last_result = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(result.practice ? 'practice' : 'sent', now, result.rawSnippet.slice(0, 300), now, guest.id);
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'checkin_msg_sent');
    notifyCloudDirty(db);
    return { ok: true };
  }

  db.prepare(
    `UPDATE guests
     SET checkin_msg_status = 'failed',
         last_error = ?,
         last_result = ?,
         needs_sheet_sync = 1,
         updated_at = ?
     WHERE id = ?`,
  ).run(result.friendlyError ?? 'Check-in message failed', result.rawSnippet.slice(0, 300), now, guest.id);
  scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'checkin_msg_failed');
  notifyCloudDirty(db);
  return { ok: false, error: result.friendlyError, limitReached: result.limitReached };
}

export async function sendThankyouToGuest(
  db: Database.Database,
  event: EventRow,
  guest: GuestRow,
  baseUrl: string,
): Promise<{ ok: boolean; error?: string; limitReached?: boolean }> {
  const now = nowUtcIso();
  const headerUrl = buildEventInviteImageUrl(baseUrl, event);
  const result = await sendWhatsAppTemplate(db, {
    toPhone: guest.phone,
    guestName: guest.name,
    templateName: event.template_thankyou,
    language: event.template_language,
    headerImageUrl: headerUrl,
    headerOptional: true,
    practiceMode: event.practice_mode === 1,
    bodyVarsMode: event.template_thankyou_body_vars ?? 'guest_name',
  });

  db.prepare(
    `INSERT INTO message_logs
     (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'thankyou', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    guest.id,
    guest.name,
    guest.phone,
    event.template_thankyou,
    result.providerMessageId ?? '',
    result.ok ? (result.practice ? 'practice' : 'sent') : 'failed',
    result.errorCode ?? '',
    result.friendlyError ?? '',
    result.rawSnippet,
    now,
    now,
  );

  if (result.ok) {
    db.prepare(
      `UPDATE guests
       SET thankyou_status = ?,
           thankyou_at = ?,
           last_error = '',
           last_result = ?,
           needs_sheet_sync = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(result.practice ? 'practice' : 'sent', now, result.rawSnippet.slice(0, 300), now, guest.id);
    scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'thankyou_sent');
    notifyCloudDirty(db);
    return { ok: true };
  }

  db.prepare(
    `UPDATE guests
     SET thankyou_status = 'failed',
         last_error = ?,
         last_result = ?,
         needs_sheet_sync = 1,
         updated_at = ?
     WHERE id = ?`,
  ).run(result.friendlyError ?? 'Thank-you message failed', result.rawSnippet.slice(0, 300), now, guest.id);
  scheduleImmediateSheetSync(db, event.id, undefined, guest.id, 'thankyou_failed');
  notifyCloudDirty(db);
  return { ok: false, error: result.friendlyError, limitReached: result.limitReached };
}

/**
 * Sends the Thank-you message by itself to guests who checked in the chosen number of hours ago.
 * Only when a Thank-you template is set for the event. Each guest gets it once.
 * Check-ins older than 2 days are left alone, so old imported history never triggers messages.
 */
export async function processAutoThankyou(
  db: Database.Database,
  baseUrl: string,
  nowMs = Date.now(),
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const events = db
    .prepare("SELECT * FROM events WHERE TRIM(COALESCE(template_thankyou, '')) != '' AND status != 'draft'")
    .all() as EventRow[];

  for (const event of events) {
    const hours = getEventExtras(db, event.slug).thankyouAutoHours;
    if (hours <= 0) continue;
    const dueBefore = new Date(nowMs - hours * 60 * 60 * 1000).toISOString();
    const notOlderThan = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
    const due = db
      .prepare(
        `SELECT * FROM guests
         WHERE event_id = ?
           AND checked_in_at IS NOT NULL
           AND checked_in_at <= ?
           AND checked_in_at >= ?
           AND (thankyou_status = 'not_sent' OR thankyou_status IS NULL OR thankyou_status = '')
         ORDER BY checked_in_at ASC
         LIMIT 25`,
      )
      .all(event.id, dueBefore, notOlderThan) as GuestRow[];

    for (const guest of due) {
      // Claim first, so a manual Thank-you batch running at the same moment cannot send a second copy
      const claim = db
        .prepare(
          `UPDATE guests SET thankyou_status = 'queued', updated_at = ?
           WHERE id = ? AND (thankyou_status = 'not_sent' OR thankyou_status IS NULL OR thankyou_status = '')`,
        )
        .run(nowUtcIso(), guest.id);
      if (claim.changes !== 1) continue;

      const outcome = await sendThankyouToGuest(db, event, guest, baseUrl);
      if (outcome.ok) {
        sent++;
      } else {
        failed++;
        if (outcome.limitReached) break;
      }
    }
    if (sent + failed > 0) {
      logActivity(
        db,
        event.id,
        'automatic',
        'thankyou_auto',
        `Automatic Thank-you (${hours} hours after check-in): ${sent} sent, ${failed} failed.`,
      );
    }
  }
  return { sent, failed };
}

export function computeWebhookEventHash(payload: unknown): string {
  const signals = extractWebhookSignals(payload);
  // If provider supplies stable event/message IDs + status/text, include them; otherwise hash full canonical JSON
  const basis =
    signals.eventIds.length > 0
      ? JSON.stringify({
          ids: signals.eventIds.sort(),
          texts: signals.replyTexts,
          statuses: signals.statuses.map((s) => `${s.messageId ?? ''}:${s.status}:${s.errorCode ?? ''}`),
        })
      : JSON.stringify(payload);
  return crypto.createHash('sha256').update(basis).digest('hex');
}

export interface IngestWebhookOutcome {
  duplicate: boolean;
  webhookId: number;
}

export function recordIncomingWebhook(db: Database.Database, payload: unknown): IngestWebhookOutcome {
  const eventHash = computeWebhookEventHash(payload);
  const raw = JSON.stringify(payload);
  const now = nowUtcIso();
  const signals = extractWebhookSignals(payload);
  const firstPhone = signals.senderPhonesLast10[0] ?? signals.statuses[0]?.recipientLast10 ?? '';
  const senderLast4 = firstPhone ? firstPhone.slice(-4) : '';
  const replyText = (signals.replyTexts[0] ?? '').slice(0, 120);

  const existing = db.prepare('SELECT id FROM webhook_events WHERE event_hash = ?').get(eventHash) as
    | { id: number }
    | undefined;
  if (existing) {
    return { duplicate: true, webhookId: existing.id };
  }

  const info = db
    .prepare(
      `INSERT INTO webhook_events
       (event_hash, raw_payload, status, sender_last4, reply_text, matched_guest, action_taken, created_at)
       VALUES (?, ?, 'received', ?, ?, 'no match', 'Pending', ?)`,
    )
    .run(eventHash, raw, senderLast4, replyText, now);

  return { duplicate: false, webhookId: Number(info.lastInsertRowid) };
}

export async function processWebhookEvent(
  db: Database.Database,
  webhookId: number,
  baseUrl: string,
): Promise<{ status: string; note: string }> {
  const row = db.prepare('SELECT id, raw_payload, status FROM webhook_events WHERE id = ?').get(webhookId) as
    | { id: number; raw_payload: string; status: string }
    | undefined;

  if (!row || row.status !== 'received') {
    return { status: row?.status ?? 'missing', note: 'Already processed' };
  }

  let payload: unknown = {};
  try {
    payload = JSON.parse(row.raw_payload);
  } catch {
    db.prepare(
      'UPDATE webhook_events SET status = ?, note = ?, action_taken = ?, processed_at = ? WHERE id = ?',
    ).run('error', 'Invalid JSON payload', 'Invalid JSON', nowUtcIso(), webhookId);
    return { status: 'error', note: 'Invalid JSON payload' };
  }

  const signals = extractWebhookSignals(payload);
  const now = nowUtcIso();
  const notes: string[] = [];
  let senderLast4 =
    signals.senderPhonesLast10[0]?.slice(-4) ?? signals.statuses[0]?.recipientLast10?.slice(-4) ?? '';
  let replyText = (signals.replyTexts[0] ?? '').slice(0, 120);
  let matchedGuest = 'no match';
  let matchedEventId: number | null = null;
  const actions: string[] = [];

  // 1. Handle delivery status reports if present
  for (const st of signals.statuses) {
    let logRow: { id: number; event_id: number; guest_id: number | null; guest_name: string; kind: string } | undefined;

    if (st.messageId) {
      logRow = db
        .prepare('SELECT id, event_id, guest_id, guest_name, kind FROM message_logs WHERE provider_message_id = ? ORDER BY id DESC LIMIT 1')
        .get(st.messageId) as { id: number; event_id: number; guest_id: number | null; guest_name: string; kind: string } | undefined;
    }

    if (!logRow && st.recipientLast10) {
      logRow = db
        .prepare(
          `SELECT id, event_id, guest_id, guest_name, kind
           FROM message_logs
           WHERE phone LIKE ?
             AND status IN ('sent', 'delivered', 'read', 'failed', 'retry_wait')
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(`%${st.recipientLast10}`) as
        | { id: number; event_id: number; guest_id: number | null; guest_name: string; kind: string }
        | undefined;
    }

    const friendlyErr = st.status === 'failed' ? explainWhatsAppError(st.errorDetail ?? '', st.errorCode) : '';

    if (logRow) {
      matchedEventId = logRow.event_id;
      if (logRow.guest_name) matchedGuest = logRow.guest_name;
      if (!senderLast4 && st.recipientLast10) senderLast4 = st.recipientLast10.slice(-4);
      if (!replyText) replyText = `DLR: ${st.status}`;

      db.prepare(
        `UPDATE message_logs
         SET status = ?,
             error_code = ?,
             error_detail = ?,
             raw_response = CASE WHEN ? != '' THEN ? ELSE raw_response END,
             provider_message_id = CASE WHEN provider_message_id = '' AND ? != '' THEN ? ELSE provider_message_id END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        st.status,
        st.status === 'failed' ? st.errorCode ?? '' : '',
        friendlyErr,
        st.status === 'failed' ? st.errorDetail ?? '' : '',
        st.status === 'failed' ? (st.errorDetail ?? '').slice(0, 400) : '',
        st.messageId ?? '',
        st.messageId ?? '',
        now,
        logRow.id,
      );

      if (logRow.guest_id) {
        const col =
          logRow.kind === 'invite'
            ? 'invite_status'
            : logRow.kind === 'pass'
              ? 'pass_status'
              : logRow.kind === 'reminder' || logRow.kind.startsWith('reminder_')
                ? 'reminder_status'
                : logRow.kind === 'checkin_msg'
                  ? 'checkin_msg_status'
                  : logRow.kind === 'thankyou'
                    ? 'thankyou_status'
                    : null;
        if (col) {
          if (st.status === 'failed') {
            db.prepare(
              `UPDATE guests
               SET ${col} = 'failed',
                   last_error = ?,
                   last_result = ?,
                   needs_sheet_sync = 1,
                   updated_at = ?
               WHERE id = ?`,
            ).run(friendlyErr, (st.errorDetail || friendlyErr).slice(0, 300), now, logRow.guest_id);
          } else {
            db.prepare(
              `UPDATE guests
               SET ${col} = ?,
                   last_error = CASE WHEN ? IN ('delivered', 'read') THEN '' ELSE last_error END,
                   last_result = ?,
                   needs_sheet_sync = 1,
                   updated_at = ?
               WHERE id = ?`,
            ).run(st.status, st.status, `Delivery report: ${st.status}`, now, logRow.guest_id);
          }
          enqueueSheetWrite(db, logRow.event_id, logRow.guest_id, 'webhook_dlr');
        }
      }
      notes.push(`Delivery ${st.status} for ${st.messageId || st.recipientLast10 || `log #${logRow.id}`}`);
      actions.push(`Updated ${logRow.kind} status: ${st.status}`);
    } else if (st.recipientLast10) {
      const fallbackGuests = db
        .prepare(
          `SELECT g.id, g.event_id, g.name, g.invite_status, g.pass_status, g.reminder_status
           FROM guests g
           JOIN events e ON e.id = g.event_id
           WHERE g.phone_last10 = ?
           ORDER BY CASE WHEN e.status = 'live' THEN 0 ELSE 1 END, g.updated_at DESC`,
        )
        .all(st.recipientLast10) as Array<{
        id: number;
        event_id: number;
        name: string;
        invite_status: string;
        pass_status: string;
        reminder_status: string;
      }>;
      if (fallbackGuests.length === 1) {
        const fg = fallbackGuests[0];
        matchedEventId = fg.event_id;
        matchedGuest = fg.name;
        if (!senderLast4) senderLast4 = st.recipientLast10.slice(-4);
        if (!replyText) replyText = `DLR: ${st.status}`;
        const col =
          fg.reminder_status === 'sent'
            ? 'reminder_status'
            : fg.pass_status === 'sent'
              ? 'pass_status'
              : fg.invite_status === 'sent'
                ? 'invite_status'
                : null;
        if (col) {
          if (st.status === 'failed') {
            db.prepare(
              `UPDATE guests SET ${col} = 'failed', last_error = ?, last_result = ?, needs_sheet_sync = 1, updated_at = ? WHERE id = ?`,
            ).run(friendlyErr, (st.errorDetail || friendlyErr).slice(0, 300), now, fg.id);
          } else {
            db.prepare(
              `UPDATE guests SET ${col} = ?, last_error = CASE WHEN ? IN ('delivered', 'read') THEN '' ELSE last_error END, last_result = ?, needs_sheet_sync = 1, updated_at = ? WHERE id = ?`,
            ).run(st.status, st.status, `Delivery report: ${st.status}`, now, fg.id);
          }
          enqueueSheetWrite(db, fg.event_id, fg.id, 'webhook_dlr');
          notes.push(`Delivery ${st.status} matched guest phone ${st.recipientLast10}`);
          actions.push(`Updated delivery status: ${st.status}`);
        }
      }
    }
  }

  // 2. Handle incoming Yes / No button or text replies
  if (signals.replyTexts.length > 0 && signals.senderPhonesLast10.length > 0) {
    const liveEvents = db.prepare("SELECT * FROM events WHERE status = 'live'").all() as EventRow[];
    const seenMatchIds = new Set<string>();
    const matchingGuests: Array<{ event: EventRow; guest: GuestRow }> = [];

    for (const ev of liveEvents) {
      for (const last10 of signals.senderPhonesLast10) {
        const rows = db
          .prepare('SELECT * FROM guests WHERE event_id = ? AND phone_last10 = ?')
          .all(ev.id, last10) as GuestRow[];
        for (const g of rows) {
          const uniq = `${ev.id}|${g.id}`;
          if (seenMatchIds.has(uniq)) continue;
          seenMatchIds.add(uniq);
          matchingGuests.push({ event: ev, guest: g });
        }
      }
    }

    const resolveIntentForEvent = (ev?: EventRow): 'yes' | 'no' | null => {
      let yesPhrases = DEFAULT_YES_PHRASES;
      let noPhrases = DEFAULT_NO_PHRASES;
      if (ev) {
        try {
          yesPhrases = JSON.parse(ev.yes_phrases_json) as string[];
          noPhrases = JSON.parse(ev.no_phrases_json) as string[];
        } catch {
          // fallback defaults
        }
      }
      return matchReplyIntent(signals.replyTexts, yesPhrases, noPhrases);
    };

    let resolvedMatch: { event: EventRow; guest: GuestRow } | null = null;
    if (matchingGuests.length === 1) {
      resolvedMatch = matchingGuests[0];
    } else if (matchingGuests.length > 1) {
      // Same phone in >1 Live events: choose the Live event whose invite was sent most recently if uniquely determinable
      const withInviteMs = matchingGuests
        .map((m) => ({
          match: m,
          inviteMs: m.guest.invite_at ? Date.parse(m.guest.invite_at) : NaN,
        }))
        .filter((item) => Number.isFinite(item.inviteMs));

      if (withInviteMs.length > 0) {
        const maxInviteMs = Math.max(...withInviteMs.map((item) => item.inviteMs));
        const newest = withInviteMs.filter((item) => item.inviteMs === maxInviteMs);
        if (newest.length === 1) {
          resolvedMatch = newest[0].match;
          notes.push(`Matched most recently invited live event "${resolvedMatch.event.name}"`);
        }
      }
    }

    if (matchingGuests.length === 0) {
      const phone10 = signals.senderPhonesLast10[0] ?? '';
      const intentGuess = resolveIntentForEvent(undefined) ?? '';
      db.prepare(
        `INSERT INTO needs_attention_replies
         (phone, phone_last10, reply_text, intent, kind, candidate_event_ids_json, resolved, created_at)
         VALUES (?, ?, ?, ?, 'unmatched', '[]', 0, ?)`,
      ).run(phone10.length === 10 ? `91${phone10}` : phone10, phone10, signals.replyTexts[0] ?? '', intentGuess, now);
      // Say exactly why, so the organiser knows what to fix
      let whyNoMatch = 'this number is not in the guest list of any event (a Test message does not add a guest)';
      for (const last10 of signals.senderPhonesLast10) {
        const elsewhere = db
          .prepare(
            `SELECT e.name AS event_name, e.status AS event_status FROM guests g JOIN events e ON e.id = g.event_id
             WHERE g.phone_last10 = ? LIMIT 1`,
          )
          .get(last10) as { event_name: string; event_status: string } | undefined;
        if (elsewhere) {
          whyNoMatch = `the number is a guest in "${elsewhere.event_name}", but that event is ${elsewhere.event_status}, not Live. Set it to Live`;
          break;
        }
      }
      if (liveEvents.length === 0) whyNoMatch = 'no event is set to Live. Set your event to Live';
      notes.push(`No live-event guest matched phone ${signals.senderPhonesLast10.join(', ')} — listed under Needs attention`);
      actions.push('Added to Needs attention (unmatched)');
      logActivity(
        db,
        null,
        'webhook',
        'webhook_unmatched',
        `Incoming reply "${signals.replyTexts[0]?.slice(0, 60)}" did not match any live guest (${signals.senderPhonesLast10.join(', ')}) — added to Needs attention. Reason: ${whyNoMatch}.`,
      );
      notifyCloudDirty(db);
    } else if (!resolvedMatch) {
      const candidateEventIds = [...new Set(matchingGuests.map((m) => m.event.id))];
      let intentGuess = resolveIntentForEvent(undefined) ?? '';
      if (!intentGuess) {
        for (const m of matchingGuests) {
          const hit = resolveIntentForEvent(m.event);
          if (hit) {
            intentGuess = hit;
            break;
          }
        }
      }
      const phoneRaw = matchingGuests[0].guest.phone;
      const phone10 = matchingGuests[0].guest.phone_last10;
      db.prepare(
        `INSERT INTO needs_attention_replies
         (phone, phone_last10, reply_text, intent, kind, candidate_event_ids_json, resolved, created_at)
         VALUES (?, ?, ?, ?, 'ambiguous_live', ?, 0, ?)`,
      ).run(phoneRaw, phone10, signals.replyTexts[0] ?? '', intentGuess, JSON.stringify(candidateEventIds), now);

      matchedGuest = matchingGuests.map((m) => m.guest.name).slice(0, 2).join(', ');
      notes.push(
        `Ambiguous match across ${candidateEventIds.length} live event(s) for ${phone10} — listed under Needs attention`,
      );
      actions.push('Added to Needs attention (multiple live events)');
      logActivity(
        db,
        null,
        'webhook',
        'webhook_ambiguous_needs_attention',
        `Incoming reply matched ${matchingGuests.length} guests across live event(s) [${candidateEventIds.join(', ')}] (${signals.senderPhonesLast10.join(', ')}) — listed under Needs attention.`,
      );
      notifyCloudDirty(db);
    } else {
      const { event, guest } = resolvedMatch;
      matchedEventId = event.id;
      matchedGuest = guest.name;
      senderLast4 = guest.phone.slice(-4);

      const intent = resolveIntentForEvent(event);
      if (intent) {
        const rsvpRes = await applyGuestRsvpDecision(db, event, guest, intent, baseUrl, {
          actor: 'webhook',
          sourceLabel: 'WhatsApp webhook',
        });
        notes.push(rsvpRes.actionSummary);
        actions.push(rsvpRes.actionSummary);
      } else {
        const msg = `Ignored non-RSVP text: "${signals.replyTexts[0]?.slice(0, 60)}"`;
        notes.push(msg);
        actions.push('Ignored non-RSVP text');
      }
    }
  }

  const finalStatus = notes.length > 0 ? 'processed' : 'ignored';
  const noteStr = notes.join('; ').slice(0, 500) || 'No actionable reply or delivery status';
  const actionStr = actions.join('; ').slice(0, 300) || noteStr.slice(0, 300);

  db.prepare(
    `UPDATE webhook_events
     SET status = ?,
         event_id = COALESCE(?, event_id),
         sender_last4 = CASE WHEN ? != '' THEN ? ELSE sender_last4 END,
         reply_text = CASE WHEN ? != '' THEN ? ELSE reply_text END,
         matched_guest = ?,
         action_taken = ?,
         note = ?,
         processed_at = ?
     WHERE id = ?`,
  ).run(
    finalStatus,
    matchedEventId,
    senderLast4,
    senderLast4,
    replyText,
    replyText,
    matchedGuest,
    actionStr,
    noteStr,
    nowUtcIso(),
    webhookId,
  );
  notifyCloudDirty(db);
  if (matchedEventId) {
    scheduleImmediateSheetSync(db, matchedEventId);
  }
  return { status: finalStatus, note: noteStr };
}

let workerStarted = false;
let batchBusy = false;
let retryBusy = false;

export async function processNextRunningBatch(
  db: Database.Database,
  baseUrl: string,
  sendGuestOverride?: (event: EventRow, guest: GuestRow, kind: string) => Promise<{ ok: boolean; limitReached?: boolean; error?: string }>,
): Promise<boolean> {
  const batch = db
    .prepare("SELECT * FROM send_batches WHERE status = 'running' ORDER BY id ASC LIMIT 1")
    .get() as
    | {
        id: number;
        event_id: number;
        kind:
          | 'invite'
          | 'invite_personal'
          | 'pass'
          | 'reminder'
          | 'reminder_1'
          | 'reminder_2'
          | 'reminder_3'
          | 'reminder_4'
          | 'checkin_msg'
          | 'thankyou';
        status: string;
        guest_ids_json: string;
        meta_json?: string;
        started_by?: string;
        total_count: number;
        processed_count: number;
        sent_count: number;
        failed_count: number;
        deferred_count: number;
      }
    | undefined;

  if (!batch) return false;

  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(batch.event_id) as EventRow | undefined;
  if (!event) {
    db.prepare("UPDATE send_batches SET status = 'stopped', updated_at = ? WHERE id = ?").run(nowUtcIso(), batch.id);
    return true;
  }

  let batchMeta: PersonalisedInviteSendOptions = {};
  if (batch.meta_json) {
    try {
      const parsedMeta = JSON.parse(batch.meta_json);
      if (parsedMeta && typeof parsedMeta === 'object') {
        batchMeta = parsedMeta as PersonalisedInviteSendOptions;
      }
    } catch {
      batchMeta = {};
    }
  }
  const batchActor = batch.started_by?.trim() || 'batch';

  const guestIds = JSON.parse(batch.guest_ids_json) as number[];
  const concurrency = Math.max(1, Math.min(8, event.send_concurrency || 2));
  const delayMs = Math.max(50, Math.min(10000, event.send_rate_ms || 500));

  let cursor = batch.processed_count;
  let stopRequested = false;
  let consecutiveFailures = 0;

  const sendOneGuest = async (gid: number): Promise<{ ok: boolean; limitReached?: boolean }> => {
    const guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(gid) as GuestRow | undefined;
    if (!guest) return { ok: false };
    if (sendGuestOverride) {
      return sendGuestOverride(event, guest, batch.kind);
    }
    if (batch.kind === 'invite') {
      return sendInviteToGuest(db, event, guest, baseUrl);
    }
    if (batch.kind === 'invite_personal') {
      return sendPersonalisedInviteForGuest(db, event, guest, baseUrl, {
        ...batchMeta,
        actor: batchMeta.actor || batchActor,
      });
    }
    if (batch.kind === 'pass') {
      return sendPassToGuest(db, event, guest, baseUrl, {
        isAutomaticYes: false,
        actor: batchActor,
      });
    }
    if (batch.kind === 'reminder' || batch.kind === 'reminder_1') {
      return sendReminderToGuest(db, event, guest, baseUrl, 1);
    }
    if (batch.kind === 'reminder_2') {
      return sendReminderToGuest(db, event, guest, baseUrl, 2);
    }
    if (batch.kind === 'reminder_3') {
      return sendReminderToGuest(db, event, guest, baseUrl, 3);
    }
    if (batch.kind === 'reminder_4') {
      // never send Reminder 4 twice to the same guest
      const fresh = db.prepare('SELECT reminder_4_at FROM guests WHERE id = ?').get(guest.id) as
        | { reminder_4_at: string | null }
        | undefined;
      if (fresh?.reminder_4_at) return { ok: true };
      return sendReminderToGuest(db, event, guest, baseUrl, 4);
    }
    if (batch.kind === 'checkin_msg') {
      return sendCheckinMessageToGuest(db, event, guest, baseUrl);
    }
    if (batch.kind === 'thankyou') {
      return sendThankyouToGuest(db, event, guest, baseUrl);
    }
    return { ok: false };
  };

  while (cursor < guestIds.length && !stopRequested) {
    const latestStatus = db.prepare('SELECT status FROM send_batches WHERE id = ?').get(batch.id) as
      | { status: string }
      | undefined;
    if (!latestStatus || latestStatus.status !== 'running') {
      break;
    }

    if (event.daily_cap != null && event.daily_cap > 0 && event.practice_mode !== 1) {
      const sentToday = getTodaySendCount(db, event.id);
      if (sentToday >= event.daily_cap) {
        const remaining = guestIds.length - cursor;
        db.prepare(
          "UPDATE send_batches SET status = 'paused_cap', deferred_count = ?, updated_at = ? WHERE id = ?",
        ).run(remaining, nowUtcIso(), batch.id);
        logActivity(
          db,
          event.id,
          'system',
          'daily_cap_reached',
          `Daily cap (${event.daily_cap}) reached during ${batch.kind} send. ${remaining} guest(s) have not received it yet.`,
        );
        stopRequested = true;
        break;
      }
    }

    const chunkIds = guestIds.slice(cursor, cursor + concurrency);
    let results: Array<{ ok: boolean; limitReached?: boolean }> = [];
    try {
      results = await Promise.all(chunkIds.map((gid) => sendOneGuest(gid)));
    } catch (err) {
      const stillExists = db.prepare('SELECT id FROM events WHERE id = ?').get(event.id);
      if (!stillExists) {
        return true;
      }
      throw err;
    }

    const stillExists = db.prepare('SELECT id FROM events WHERE id = ?').get(event.id);
    if (!stillExists) {
      return true;
    }

    const chunkSent = results.filter((r) => r.ok).length;
    const chunkFailed = results.length - chunkSent;
    const hitProviderLimit = results.some((r) => Boolean(r.limitReached));
    if (chunkSent > 0) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures += chunkFailed;
    }
    cursor += chunkIds.length;

    db.prepare(
      `UPDATE send_batches
       SET processed_count = ?,
           sent_count = sent_count + ?,
           failed_count = failed_count + ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(cursor, chunkSent, chunkFailed, nowUtcIso(), batch.id);

    if (hitProviderLimit || consecutiveFailures >= 6) {
      const remaining = Math.max(0, guestIds.length - cursor);
      db.prepare(
        "UPDATE send_batches SET status = 'paused_cap', deferred_count = ?, updated_at = ? WHERE id = ?",
      ).run(remaining + chunkFailed, nowUtcIso(), batch.id);
      logActivity(
        db,
        event.id,
        'system',
        'tubelight_limit_reached',
        `Tubelight daily limit or repeated delivery errors detected during ${batch.kind} send. ${remaining + chunkFailed} guest(s) still need delivery — use "Send to unreceived" tomorrow.`,
      );
      stopRequested = true;
      break;
    }

    if (cursor < guestIds.length) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  const finalRow = db
    .prepare('SELECT status, processed_count, total_count FROM send_batches WHERE id = ?')
    .get(batch.id) as { status: string; processed_count: number; total_count: number } | undefined;
  if (finalRow && finalRow.status === 'running' && finalRow.processed_count >= finalRow.total_count) {
    db.prepare("UPDATE send_batches SET status = 'completed', updated_at = ? WHERE id = ?").run(nowUtcIso(), batch.id);
  }
  scheduleImmediateSheetSync(db, batch.event_id);
  return true;
}

export function startBackgroundWorkers(db: Database.Database, baseUrlResolver: () => string): void {
  if (workerStarted) return;
  workerStarted = true;

  // 1. Bulk Invite / Pass / Reminder / Check-in Msg / Thank-you sender loop (concurrent, 20k-ready)
  setInterval(async () => {
    if (batchBusy) return;
    batchBusy = true;
    try {
      await processNextRunningBatch(db, baseUrlResolver());
    } catch (err) {
      console.error('Background batch worker error:', err);
    } finally {
      batchBusy = false;
    }
  }, 1000);

  // 1b. Automatic Thank-you some hours after check-in (checked every 5 minutes)
  let autoThankyouBusy = false;
  setInterval(async () => {
    if (autoThankyouBusy) return;
    autoThankyouBusy = true;
    try {
      await processAutoThankyou(db, baseUrlResolver());
    } catch (err) {
      console.error('Automatic Thank-you worker error:', err);
    } finally {
      autoThankyouBusy = false;
    }
  }, 5 * 60 * 1000);

  // 2. Pass-on-Yes retry worker (6 retries, >= 60s apart)
  setInterval(async () => {
    if (retryBusy) return;
    retryBusy = true;
    try {
      const now = nowUtcIso();
      const dueGuests = db
        .prepare(
          `SELECT * FROM guests
           WHERE pass_status = 'retry_wait'
             AND pass_next_retry_at IS NOT NULL
             AND pass_next_retry_at <= ?
           LIMIT 5`,
        )
        .all(now) as GuestRow[];

      const baseUrl = baseUrlResolver();
      for (const guest of dueGuests) {
        const event = db.prepare('SELECT * FROM events WHERE id = ?').get(guest.event_id) as EventRow | undefined;
        if (!event) continue;
        await sendPassToGuest(db, event, guest, baseUrl, {
          isAutomaticYes: true,
          attemptNumber: guest.pass_retry_count,
        });
      }
    } catch (err) {
      console.error('Background pass retry error:', err);
    } finally {
      retryBusy = false;
    }
  }, 5000);
}

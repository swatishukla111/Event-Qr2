import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  DEFAULT_NO_PHRASES,
  DEFAULT_YES_PHRASES,
  cleanGuestName,
  cleanPhoneNumber,
  sanitizePassPrefix,
} from './domain.ts';
import {
  DEFAULT_SCANNER_PIN,
  generateBridgeToken,
  getDefaultEventPayload,
  parseEventPassLayout,
  registerCloudDirtyHook,
  type EventRow,
  type GuestRow,
} from './db.ts';
import { formatIst, nowUtcIso } from './time.ts';

export interface CloudBackupEventEntry {
  event: Record<string, unknown>;
  guests: Array<Record<string, unknown>>;
  deletedGuests?: Array<Record<string, unknown>>;
  rejectedImports?: Array<Record<string, unknown>>;
  messageLogs?: Array<Record<string, unknown>>;
  sheetWriteQueue?: Array<Record<string, unknown>>;
}

export interface CloudBackupPayload {
  version?: number;
  exportedAt?: string;
  replacePristineDefault?: boolean;
  events: CloudBackupEventEntry[] | Array<{ slug: string; name: string; payload: Record<string, unknown>; guests: Array<Record<string, unknown>> }>;
  webhookEvents?: Array<Record<string, unknown>>;
  activityLogs?: Array<Record<string, unknown>>;
  allowlist?: Array<Record<string, unknown>>;
  needsAttentionReplies?: Array<Record<string, unknown>>;
  settings?: Record<string, string>;
}

export interface CloudBackupAdapter {
  saveSnapshot(snapshot: CloudBackupPayload): Promise<void>;
  loadSnapshot(): Promise<CloudBackupPayload | null>;
}

export interface CloudSyncStatus {
  lastDirtyAt: string | null;
  lastSavedAt: string | null;
  lastSavedIst: string;
  lastSaveError: string;
  unsavedChangesCount: number;
  hasUnsavedChanges: boolean;
  staleOver5Min: boolean;
}

const EXCLUDED_SETTING_KEYS = new Set([
  'pass_id_secret',
  'webhook_token',
  'encryption_master_key',
  'tubelight_password_enc',
  'tubelight_token',
  'tubelight_token_expires_at',
  'cloud_last_dirty_at',
  'cloud_last_saved_at',
  'cloud_last_save_error',
  'cloud_unsaved_count',
  'cloud_restore_checked',
  'cloud_restore_error_count',
  'cloud_restore_first_error_ms',
]);

function setSetting(db: Database.Database, key: string, value: string): void {
  const now = nowUtcIso();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

function getSetting(db: Database.Database, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

export function markCloudSaved(db: Database.Database, savedAtIso?: string): void {
  const ts = savedAtIso || nowUtcIso();
  setSetting(db, 'cloud_last_saved_at', ts);
  setSetting(db, 'cloud_unsaved_count', '0');
  setSetting(db, 'cloud_last_save_error', '');
}

export function markCloudSaveFailed(db: Database.Database, errorMessage: string): void {
  setSetting(db, 'cloud_last_save_error', (errorMessage || 'Cloud backup failed').slice(0, 300));
}

export function getCloudSyncStatus(db: Database.Database): CloudSyncStatus {
  const lastDirtyAt = getSetting(db, 'cloud_last_dirty_at') || null;
  const lastSavedAt = getSetting(db, 'cloud_last_saved_at') || null;
  const lastSaveError = getSetting(db, 'cloud_last_save_error');
  const unsavedChangesCount = Number.parseInt(getSetting(db, 'cloud_unsaved_count') || '0', 10) || 0;
  const hasUnsavedChanges =
    unsavedChangesCount > 0 ||
    Boolean(lastDirtyAt && (!lastSavedAt || Date.parse(lastDirtyAt) > Date.parse(lastSavedAt)));

  let staleOver5Min = false;
  if (hasUnsavedChanges) {
    const refIso = lastSavedAt || lastDirtyAt;
    if (refIso) {
      const refMs = Date.parse(refIso);
      if (!Number.isNaN(refMs) && Date.now() - refMs > 5 * 60 * 1000) {
        staleOver5Min = true;
      }
    }
  }

  return {
    lastDirtyAt,
    lastSavedAt,
    lastSavedIst: lastSavedAt ? formatIst(lastSavedAt) : '',
    lastSaveError,
    unsavedChangesCount,
    hasUnsavedChanges,
    staleOver5Min,
  };
}

export function buildWorkspaceBackupSnapshot(db: Database.Database): CloudBackupPayload {
  const eventRows = db.prepare('SELECT * FROM events ORDER BY id ASC').all() as EventRow[];
  const eventIdToSlug = new Map<number, string>();
  for (const e of eventRows) eventIdToSlug.set(e.id, e.slug);

  const events = eventRows.map((e) => {
    let yesPhrases = DEFAULT_YES_PHRASES;
    let noPhrases = DEFAULT_NO_PHRASES;
    try {
      yesPhrases = JSON.parse(e.yes_phrases_json) as string[];
      noPhrases = JSON.parse(e.no_phrases_json) as string[];
    } catch {
      // ignore
    }

    const guests = db.prepare('SELECT * FROM guests WHERE event_id = ? ORDER BY id ASC').all(e.id) as GuestRow[];
    const guestById = new Map<number, GuestRow>();
    for (const g of guests) guestById.set(g.id, g);

    const deletedGuests = db
      .prepare('SELECT name_lower, phone_last10, pass_id, deleted_at FROM deleted_guests WHERE event_id = ? ORDER BY id ASC')
      .all(e.id) as Array<{ name_lower: string; phone_last10: string; pass_id: string; deleted_at: string }>;

    const rejectedImports = db
      .prepare('SELECT raw_name, raw_phone, reason, resolved, created_at FROM rejected_imports WHERE event_id = ? ORDER BY id ASC')
      .all(e.id) as Array<{ raw_name: string; raw_phone: string; reason: string; resolved: number; created_at: string }>;

    const messageLogs = db
      .prepare(
        `SELECT guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at
         FROM message_logs
         WHERE event_id = ?
         ORDER BY id DESC
         LIMIT 5000`,
      )
      .all(e.id) as Array<{
      guest_id: number | null;
      guest_name: string;
      phone: string;
      kind: string;
      template_name: string;
      provider_message_id: string;
      status: string;
      error_code: string;
      error_detail: string;
      raw_response: string;
      created_at: string;
      updated_at: string;
    }>;

    const queueRows = db
      .prepare(
        `SELECT guest_id, reason, attempts, last_error, next_retry_at, created_at, updated_at
         FROM sheet_write_queue
         WHERE event_id = ?
         ORDER BY id ASC`,
      )
      .all(e.id) as Array<{
      guest_id: number | null;
      reason: string;
      attempts: number;
      last_error: string;
      next_retry_at: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return {
      event: {
        slug: e.slug,
        name: e.name,
        eventDate: e.event_date,
        startTime: e.start_time,
        endTime: e.end_time,
        venueName: e.venue_name,
        venueAddress: e.venue_address,
        status: e.status,
        staffPin: e.staff_pin,
        passPrefix: e.pass_prefix,
        inviteImageUrl: e.invite_image_url,
        passLayout: parseEventPassLayout(e.pass_layout_json),
        templateInvite: e.template_invite,
        templateInviteBodyVars: e.template_invite_body_vars,
        templateInvitePersonal: e.template_invite_personal,
        templateInvitePersonalBodyVars: e.template_invite_personal_body_vars,
        templatePass: e.template_pass,
        templatePassBodyVars: e.template_pass_body_vars,
        templateReminder: e.template_reminder,
        templateReminderBodyVars: e.template_reminder_body_vars,
        templateReminder2: e.template_reminder_2,
        templateReminder2BodyVars: e.template_reminder_2_body_vars,
        templateReminder3: e.template_reminder_3,
        templateReminder3BodyVars: e.template_reminder_3_body_vars,
        templateCheckin: e.template_checkin,
        templateCheckinBodyVars: e.template_checkin_body_vars,
        sendOnCheckin: e.send_on_checkin === 1,
        templateThankyou: e.template_thankyou,
        templateThankyouBodyVars: e.template_thankyou_body_vars,
        templateLanguage: e.template_language,
        dailyCap: e.daily_cap,
        sendRateMs: e.send_rate_ms,
        sendConcurrency: e.send_concurrency,
        qrOnYes: e.qr_on_yes === 1,
        practiceMode: e.practice_mode === 1,
        yesPhrases,
        noPhrases,
        sheetId: e.sheet_id,
        sheetTab: e.sheet_tab,
        sheetName: e.sheet_name,
        sheetAutoSync: e.sheet_auto_sync === 1,
        sheetLastSyncAt: e.sheet_last_sync_at,
        sheetLastError: e.sheet_last_error,
        sheetPermissionLost: e.sheet_permission_lost === 1,
        appsScriptUrl: e.apps_script_url,
        bridgeToken: e.bridge_token,
        createdAt: e.created_at,
        updatedAt: e.updated_at,
      },
      guests: guests.map((g) => ({
        name: g.name,
        phone: g.phone,
        phoneLast10: g.phone_last10,
        passId: g.pass_id,
        passAttempt: g.pass_attempt,
        rsvp: g.rsvp,
        rsvpAt: g.rsvp_at,
        inviteStatus: g.invite_status,
        inviteAt: g.invite_at,
        passStatus: g.pass_status,
        passAt: g.pass_at,
        passRetryCount: g.pass_retry_count,
        passNextRetryAt: g.pass_next_retry_at,
        passClaimedForRsvpAt: g.pass_claimed_for_rsvp_at,
        reminderStatus: g.reminder_status,
        reminderAt: g.reminder_at,
        reminderCount: g.reminder_count,
        reminder1At: g.reminder_1_at,
        reminder2At: g.reminder_2_at,
        reminder3At: g.reminder_3_at,
        reminder4At: g.reminder_4_at ?? null,
        checkinMsgStatus: g.checkin_msg_status,
        checkinMsgAt: g.checkin_msg_at,
        thankyouStatus: g.thankyou_status,
        thankyouAt: g.thankyou_at,
        checkedInAt: g.checked_in_at,
        checkedInBy: g.checked_in_by ?? '',
        remarks: g.remarks,
        lastError: g.last_error,
        lastResult: g.last_result,
        sheetRowIndex: g.sheet_row_index,
        needsSheetSync: g.needs_sheet_sync === 1,
        sheetExcluded: g.sheet_excluded === 1,
        createdAt: g.created_at,
        updatedAt: g.updated_at,
      })),
      deletedGuests: deletedGuests.map((d) => ({
        nameLower: d.name_lower,
        phoneLast10: d.phone_last10,
        passId: d.pass_id,
        deletedAt: d.deleted_at,
      })),
      rejectedImports: rejectedImports.map((r) => ({
        rawName: r.raw_name,
        rawPhone: r.raw_phone,
        reason: r.reason,
        resolved: r.resolved === 1,
        createdAt: r.created_at,
      })),
      messageLogs: messageLogs.reverse().map((m) => {
        const g = m.guest_id ? guestById.get(m.guest_id) : undefined;
        return {
          guestPassId: g?.pass_id ?? '',
          guestName: m.guest_name,
          phone: m.phone,
          kind: m.kind,
          templateName: m.template_name,
          providerMessageId: m.provider_message_id,
          status: m.status,
          errorCode: m.error_code,
          errorDetail: m.error_detail,
          rawResponse: m.raw_response,
          createdAt: m.created_at,
          updatedAt: m.updated_at,
        };
      }),
      sheetWriteQueue: queueRows.map((q) => {
        const g = q.guest_id ? guestById.get(q.guest_id) : undefined;
        return {
          guestPassId: g?.pass_id ?? '',
          guestPhone: g?.phone ?? '',
          reason: q.reason,
          attempts: q.attempts,
          lastError: q.last_error,
          nextRetryAt: q.next_retry_at,
          createdAt: q.created_at,
          updatedAt: q.updated_at,
        };
      }),
    };
  });

  const webhookRows = db
    .prepare(
      `SELECT event_hash, event_id, raw_payload, status, note, sender_last4, reply_text, matched_guest, action_taken, created_at, processed_at
       FROM webhook_events
       ORDER BY id DESC
       LIMIT 2000`,
    )
    .all() as Array<{
    event_hash: string;
    event_id: number | null;
    raw_payload: string;
    status: string;
    note: string;
    sender_last4: string;
    reply_text: string;
    matched_guest: string;
    action_taken: string;
    created_at: string;
    processed_at: string | null;
  }>;

  const activityRows = db
    .prepare(
      `SELECT event_id, actor, action, details, created_at
       FROM activity_logs
       ORDER BY id DESC
       LIMIT 2000`,
    )
    .all() as Array<{
    event_id: number | null;
    actor: string;
    action: string;
    details: string;
    created_at: string;
  }>;

  const allowlistRows = db
    .prepare('SELECT email, role, added_by, created_at FROM allowlist ORDER BY created_at ASC')
    .all() as Array<{ email: string; role: string; added_by: string; created_at: string }>;

  const needsAttentionRows = db
    .prepare(
      `SELECT phone, phone_last10, intent, reply_text, kind, candidate_event_ids_json, resolved, resolved_event_id, resolved_by, resolved_at, created_at
       FROM needs_attention_replies
       ORDER BY id DESC
       LIMIT 500`,
    )
    .all() as Array<{
    phone: string;
    phone_last10: string;
    intent: string;
    reply_text: string;
    kind: string;
    candidate_event_ids_json: string;
    resolved: number;
    resolved_event_id: number | null;
    resolved_by: string;
    resolved_at: string | null;
    created_at: string;
  }>;

  const settingRows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  const safeSettings: Record<string, string> = {};
  for (const s of settingRows) {
    if (!EXCLUDED_SETTING_KEYS.has(s.key) && !s.key.startsWith('local_edit:')) {
      safeSettings[s.key] = s.value;
    }
  }

  return {
    version: 2,
    exportedAt: nowUtcIso(),
    events,
    webhookEvents: webhookRows.reverse().map((w) => ({
      eventHash: w.event_hash,
      eventSlug: w.event_id ? eventIdToSlug.get(w.event_id) ?? '' : '',
      rawPayload: w.raw_payload,
      status: w.status,
      note: w.note,
      senderLast4: w.sender_last4,
      replyText: w.reply_text,
      matchedGuest: w.matched_guest,
      actionTaken: w.action_taken,
      createdAt: w.created_at,
      processedAt: w.processed_at,
    })),
    activityLogs: activityRows.reverse().map((a) => ({
      eventSlug: a.event_id ? eventIdToSlug.get(a.event_id) ?? '' : '',
      actor: a.actor,
      action: a.action,
      details: a.details,
      createdAt: a.created_at,
    })),
    allowlist: allowlistRows.map((m) => ({
      email: m.email,
      role: m.role,
      addedBy: m.added_by,
      createdAt: m.created_at,
    })),
    needsAttentionReplies: needsAttentionRows.reverse().map((n) => {
      let candIds: number[] = [];
      try {
        candIds = JSON.parse(n.candidate_event_ids_json) as number[];
      } catch {
        candIds = [];
      }
      return {
        phone: n.phone,
        phoneLast10: n.phone_last10,
        intent: n.intent,
        replyText: n.reply_text,
        kind: n.kind,
        candidateEventSlugs: candIds.map((id) => eventIdToSlug.get(id)).filter((s): s is string => Boolean(s)),
        resolved: n.resolved === 1,
        resolvedEventSlug: n.resolved_event_id ? eventIdToSlug.get(n.resolved_event_id) ?? '' : '',
        resolvedBy: n.resolved_by,
        resolvedAt: n.resolved_at,
        createdAt: n.created_at,
      };
    }),
    settings: safeSettings,
  };
}

export function restoreWorkspaceBackupSnapshot(
  db: Database.Database,
  snapshot: CloudBackupPayload,
  options?: { replacePristineDefault?: boolean },
): { restoredEvents: number; restoredGuests: number } {
  const incomingEvents = Array.isArray(snapshot.events) ? snapshot.events : [];
  if (
    incomingEvents.length === 0 &&
    !snapshot.allowlist?.length &&
    !snapshot.webhookEvents?.length &&
    !snapshot.activityLogs?.length
  ) {
    return { restoredEvents: 0, restoredGuests: 0 };
  }

  let restoredEvents = 0;
  let restoredGuests = 0;
  const now = nowUtcIso();
  const slugToEventId = new Map<string, number>();

  const tx = db.transaction(() => {
    const existingEvents = db.prepare('SELECT * FROM events ORDER BY id ASC').all() as EventRow[];
    const totalGuestsBefore = (db.prepare('SELECT COUNT(*) AS cnt FROM guests').get() as { cnt: number }).cnt;
    const isPristineSeed =
      existingEvents.length === 1 && existingEvents[0].slug === 'sso-andheri' && totalGuestsBefore === 0;

    if ((options?.replacePristineDefault ?? snapshot.replacePristineDefault) && isPristineSeed && incomingEvents.length > 0) {
      const backupHasDefaultSlug = incomingEvents.some((item) => {
        const evObj = 'payload' in item ? item.payload : item.event;
        const slug = String(('slug' in item ? item.slug : evObj?.slug) ?? '');
        return slug === 'sso-andheri';
      });
      if (!backupHasDefaultSlug) {
        db.prepare('DELETE FROM events WHERE id = ?').run(existingEvents[0].id);
      }
    }

    for (const rawItem of incomingEvents) {
      const itemAny = rawItem as Record<string, unknown>;
      const payload = (itemAny.payload && typeof itemAny.payload === 'object'
        ? itemAny.payload
        : itemAny.event && typeof itemAny.event === 'object'
          ? itemAny.event
          : {}) as Record<string, unknown>;
      const slug = String(itemAny.slug ?? payload.slug ?? '')
        .trim()
        .slice(0, 80);
      const name = String(itemAny.name ?? payload.name ?? '')
        .trim()
        .slice(0, 200);
      if (!slug || !name) continue;

      const existing = db.prepare('SELECT id, bridge_token FROM events WHERE slug = ?').get(slug) as
        | { id: number; bridge_token: string }
        | undefined;
      const def = getDefaultEventPayload(name);
      const status =
        payload.status === 'live' || payload.status === 'closed' || payload.status === 'draft'
          ? payload.status
          : 'draft';
      const yesArr = Array.isArray(payload.yesPhrases) ? payload.yesPhrases.map(String) : DEFAULT_YES_PHRASES;
      const noArr = Array.isArray(payload.noPhrases) ? payload.noPhrases.map(String) : DEFAULT_NO_PHRASES;
      const bodyVars = (v: unknown, fb: 'none' | 'guest_name' | 'guest_name_and_note') =>
        v === 'none' || v === 'guest_name' || v === 'guest_name_and_note' ? v : fb;
      const passLayoutJson = JSON.stringify(
        parseEventPassLayout(
          typeof payload.passLayout === 'string' ? payload.passLayout : JSON.stringify(payload.passLayout ?? {}),
        ),
      );
      const preservedBridgeToken =
        typeof payload.bridgeToken === 'string' && payload.bridgeToken.trim()
          ? payload.bridgeToken.trim()
          : existing?.bridge_token || generateBridgeToken();
      const sheetName = String(payload.sheetName ?? '').slice(0, 200);
      const sheetLastSyncAt = payload.sheetLastSyncAt ? String(payload.sheetLastSyncAt) : null;
      const sheetLastError = String(payload.sheetLastError ?? '').slice(0, 300);
      const sheetPermissionLost = payload.sheetPermissionLost ? 1 : 0;

      let eventId: number;
      if (existing && getSetting(db, `local_edit:event:${existing.id}`) === '1') {
        // Settings an organiser saved since the tool last started are newer than the saved copy: keep them
        eventId = existing.id;
      } else if (existing) {
        eventId = existing.id;
        db.prepare(
          `UPDATE events SET
            name = ?, event_date = ?, start_time = ?, end_time = ?, venue_name = ?, venue_address = ?,
            status = ?, staff_pin = ?, pass_prefix = ?, invite_image_url = ?, pass_layout_json = ?,
            template_invite = ?, template_invite_body_vars = ?,
            template_invite_personal = ?, template_invite_personal_body_vars = ?,
            template_pass = ?, template_pass_body_vars = ?,
            template_reminder = ?, template_reminder_body_vars = ?,
            template_reminder_2 = ?, template_reminder_2_body_vars = ?,
            template_reminder_3 = ?, template_reminder_3_body_vars = ?,
            template_checkin = ?, template_checkin_body_vars = ?, send_on_checkin = ?,
            template_thankyou = ?, template_thankyou_body_vars = ?,
            template_language = ?, daily_cap = ?, send_rate_ms = ?, send_concurrency = ?,
            qr_on_yes = ?, practice_mode = ?, yes_phrases_json = ?, no_phrases_json = ?,
            sheet_id = ?, sheet_tab = ?, sheet_name = ?, sheet_auto_sync = ?,
            sheet_last_sync_at = COALESCE(?, sheet_last_sync_at), sheet_last_error = ?, sheet_permission_lost = ?,
            apps_script_url = ?, bridge_token = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          name,
          String(payload.eventDate ?? def.event_date),
          String(payload.startTime ?? def.start_time),
          String(payload.endTime ?? def.end_time),
          String(payload.venueName ?? def.venue_name),
          String(payload.venueAddress ?? def.venue_address),
          status,
          String(payload.staffPin ?? DEFAULT_SCANNER_PIN),
          sanitizePassPrefix(String(payload.passPrefix ?? 'SSO')),
          String(payload.inviteImageUrl ?? ''),
          passLayoutJson,
          String(payload.templateInvite ?? def.template_invite),
          bodyVars(payload.templateInviteBodyVars, 'none'),
          String(payload.templateInvitePersonal ?? ''),
          bodyVars(payload.templateInvitePersonalBodyVars, 'guest_name'),
          String(payload.templatePass ?? def.template_pass),
          bodyVars(payload.templatePassBodyVars, 'guest_name'),
          String(payload.templateReminder ?? ''),
          bodyVars(payload.templateReminderBodyVars, 'guest_name'),
          String(payload.templateReminder2 ?? ''),
          bodyVars(payload.templateReminder2BodyVars, 'guest_name'),
          String(payload.templateReminder3 ?? ''),
          bodyVars(payload.templateReminder3BodyVars, 'guest_name'),
          String(payload.templateCheckin ?? ''),
          bodyVars(payload.templateCheckinBodyVars, 'guest_name'),
          payload.sendOnCheckin ? 1 : 0,
          String(payload.templateThankyou ?? ''),
          bodyVars(payload.templateThankyouBodyVars, 'guest_name'),
          String(payload.templateLanguage ?? 'en'),
          payload.dailyCap != null && Number.isFinite(Number(payload.dailyCap)) ? Number(payload.dailyCap) : null,
          Math.max(50, Math.min(10000, Number(payload.sendRateMs ?? 500) || 500)),
          Math.max(1, Math.min(8, Number(payload.sendConcurrency ?? 2) || 2)),
          payload.qrOnYes === false ? 0 : 1,
          payload.practiceMode ? 1 : 0,
          JSON.stringify(yesArr),
          JSON.stringify(noArr),
          String(payload.sheetId ?? ''),
          String(payload.sheetTab ?? 'qr_invite') || 'qr_invite',
          sheetName,
          payload.sheetAutoSync ? 1 : 0,
          sheetLastSyncAt,
          sheetLastError,
          sheetPermissionLost,
          String(payload.appsScriptUrl ?? ''),
          preservedBridgeToken,
          now,
          eventId,
        );
      } else {
        const info = db
          .prepare(
            `INSERT INTO events
             (slug, name, event_date, start_time, end_time, venue_name, venue_address, status, staff_pin, pass_prefix,
              invite_image_url, pass_layout_json,
              template_invite, template_invite_body_vars, template_invite_personal, template_invite_personal_body_vars,
              template_pass, template_pass_body_vars,
              template_reminder, template_reminder_body_vars, template_reminder_2, template_reminder_2_body_vars,
              template_reminder_3, template_reminder_3_body_vars,
              template_checkin, template_checkin_body_vars, send_on_checkin, template_thankyou, template_thankyou_body_vars,
              template_language, daily_cap, send_rate_ms, send_concurrency, qr_on_yes, practice_mode,
              yes_phrases_json, no_phrases_json,
              sheet_id, sheet_tab, sheet_name, sheet_auto_sync, sheet_last_sync_at, sheet_last_error, sheet_permission_lost,
              apps_script_url, bridge_token, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            slug,
            name,
            String(payload.eventDate ?? def.event_date),
            String(payload.startTime ?? def.start_time),
            String(payload.endTime ?? def.end_time),
            String(payload.venueName ?? def.venue_name),
            String(payload.venueAddress ?? def.venue_address),
            status,
            String(payload.staffPin ?? DEFAULT_SCANNER_PIN),
            sanitizePassPrefix(String(payload.passPrefix ?? 'SSO')),
            String(payload.inviteImageUrl ?? ''),
            passLayoutJson,
            String(payload.templateInvite ?? def.template_invite),
            bodyVars(payload.templateInviteBodyVars, 'none'),
            String(payload.templateInvitePersonal ?? ''),
            bodyVars(payload.templateInvitePersonalBodyVars, 'guest_name'),
            String(payload.templatePass ?? def.template_pass),
            bodyVars(payload.templatePassBodyVars, 'guest_name'),
            String(payload.templateReminder ?? ''),
            bodyVars(payload.templateReminderBodyVars, 'guest_name'),
            String(payload.templateReminder2 ?? ''),
            bodyVars(payload.templateReminder2BodyVars, 'guest_name'),
            String(payload.templateReminder3 ?? ''),
            bodyVars(payload.templateReminder3BodyVars, 'guest_name'),
            String(payload.templateCheckin ?? ''),
            bodyVars(payload.templateCheckinBodyVars, 'guest_name'),
            payload.sendOnCheckin ? 1 : 0,
            String(payload.templateThankyou ?? ''),
            bodyVars(payload.templateThankyouBodyVars, 'guest_name'),
            String(payload.templateLanguage ?? 'en'),
            payload.dailyCap != null && Number.isFinite(Number(payload.dailyCap)) ? Number(payload.dailyCap) : null,
            Math.max(50, Math.min(10000, Number(payload.sendRateMs ?? 500) || 500)),
            Math.max(1, Math.min(8, Number(payload.sendConcurrency ?? 2) || 2)),
            payload.qrOnYes === false ? 0 : 1,
            payload.practiceMode ? 1 : 0,
            JSON.stringify(yesArr),
            JSON.stringify(noArr),
            String(payload.sheetId ?? ''),
            String(payload.sheetTab ?? 'qr_invite') || 'qr_invite',
            sheetName,
            payload.sheetAutoSync ? 1 : 0,
            sheetLastSyncAt,
            sheetLastError,
            sheetPermissionLost,
            String(payload.appsScriptUrl ?? ''),
            preservedBridgeToken,
            String(payload.createdAt || now),
            now,
          );
        eventId = Number(info.lastInsertRowid);
      }

      slugToEventId.set(slug, eventId);
      restoredEvents++;

      // Map passId -> guestId after restoring guests
      const passToGuestId = new Map<string, number>();
      const phoneToGuestId = new Map<string, number>();

      const guestList = Array.isArray(itemAny.guests) ? (itemAny.guests as Array<Record<string, unknown>>) : [];
      for (const g of guestList) {
        const gName = cleanGuestName(String(g.name ?? ''));
        const cleaned = cleanPhoneNumber(String(g.phone ?? ''));
        const passId = String(g.passId ?? '').trim();
        if (!gName || !cleaned.ok || !passId) continue;

        const existingGuest = db
          .prepare('SELECT id FROM guests WHERE event_id = ? AND pass_id = ?')
          .get(eventId, passId) as { id: number } | undefined;

        const rsvp = g.rsvp === 'yes' || g.rsvp === 'no' ? g.rsvp : '';
        const rsvpAt = g.rsvpAt ? String(g.rsvpAt) : null;
        const passStatus = String(g.passStatus ?? 'not_sent');
        const passAt = g.passAt ? String(g.passAt) : null;
        const passClaimed =
          g.passClaimedForRsvpAt != null
            ? String(g.passClaimedForRsvpAt)
            : rsvp === 'yes' && ['sent', 'delivered', 'read', 'practice'].includes(passStatus)
              ? rsvpAt || passAt || now
              : null;

        let gid: number;
        if (!existingGuest) {
          const gInfo = db
            .prepare(
              `INSERT INTO guests
               (event_id, name, phone, phone_last10, pass_id, pass_attempt, rsvp, rsvp_at,
                invite_status, invite_at, pass_status, pass_at, pass_retry_count, pass_next_retry_at, pass_claimed_for_rsvp_at,
                reminder_status, reminder_at, reminder_count, reminder_1_at, reminder_2_at, reminder_3_at, reminder_4_at,
                checkin_msg_status, checkin_msg_at, thankyou_status, thankyou_at,
                checked_in_at, checked_in_by, remarks, last_error, last_result,
                sheet_row_index, needs_sheet_sync, sheet_excluded, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              eventId,
              gName,
              cleaned.phone,
              cleaned.last10,
              passId,
              Number(g.passAttempt ?? 0) || 0,
              rsvp,
              rsvpAt,
              String(g.inviteStatus ?? 'not_invited'),
              g.inviteAt ? String(g.inviteAt) : null,
              passStatus,
              passAt,
              Number(g.passRetryCount ?? 0) || 0,
              g.passNextRetryAt ? String(g.passNextRetryAt) : null,
              passClaimed,
              String(g.reminderStatus ?? 'not_sent'),
              g.reminderAt ? String(g.reminderAt) : null,
              Number(g.reminderCount ?? 0) || 0,
              g.reminder1At ? String(g.reminder1At) : null,
              g.reminder2At ? String(g.reminder2At) : null,
              g.reminder3At ? String(g.reminder3At) : null,
              g.reminder4At ? String(g.reminder4At) : null,
              String(g.checkinMsgStatus ?? 'not_sent'),
              g.checkinMsgAt ? String(g.checkinMsgAt) : null,
              String(g.thankyouStatus ?? 'not_sent'),
              g.thankyouAt ? String(g.thankyouAt) : null,
              g.checkedInAt ? String(g.checkedInAt) : null,
              g.checkedInBy ? String(g.checkedInBy) : null,
              String(g.remarks ?? ''),
              String(g.lastError ?? ''),
              String(g.lastResult ?? ''),
              g.sheetRowIndex != null ? Number(g.sheetRowIndex) : null,
              g.needsSheetSync ? 1 : 0,
              g.sheetExcluded ? 1 : 0,
              String(g.createdAt || now),
              String(g.updatedAt || now),
            );
          gid = Number(gInfo.lastInsertRowid);
          restoredGuests++;
        } else {
          gid = existingGuest.id;
        }
        passToGuestId.set(passId, gid);
        phoneToGuestId.set(cleaned.phone, gid);
      }

      // Restore deleted_guests tombstones
      const deletedList = Array.isArray(itemAny.deletedGuests)
        ? (itemAny.deletedGuests as Array<Record<string, unknown>>)
        : [];
      for (const d of deletedList) {
        const nameLower = String(d.nameLower ?? '').trim().toLowerCase();
        const phoneLast10 = String(d.phoneLast10 ?? '').trim();
        if (!nameLower || !phoneLast10) continue;
        db.prepare(
          `INSERT INTO deleted_guests (event_id, name_lower, phone_last10, pass_id, deleted_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(event_id, name_lower, phone_last10) DO NOTHING`,
        ).run(eventId, nameLower, phoneLast10, String(d.passId ?? ''), String(d.deletedAt || now));
      }

      // Restore rejected_imports
      const rejectedList = Array.isArray(itemAny.rejectedImports)
        ? (itemAny.rejectedImports as Array<Record<string, unknown>>)
        : [];
      for (const r of rejectedList) {
        const rawName = String(r.rawName ?? '');
        const rawPhone = String(r.rawPhone ?? '');
        const reason = String(r.reason ?? '');
        const createdAt = String(r.createdAt || now);
        const dup = db
          .prepare('SELECT id FROM rejected_imports WHERE event_id = ? AND raw_name = ? AND raw_phone = ? AND created_at = ?')
          .get(eventId, rawName, rawPhone, createdAt);
        if (!dup) {
          db.prepare(
            'INSERT INTO rejected_imports (event_id, raw_name, raw_phone, reason, resolved, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(eventId, rawName, rawPhone, reason, r.resolved ? 1 : 0, createdAt);
        }
      }

      // Restore message_logs
      const logList = Array.isArray(itemAny.messageLogs)
        ? (itemAny.messageLogs as Array<Record<string, unknown>>)
        : [];
      for (const m of logList) {
        const passId = String(m.guestPassId ?? '').trim();
        const phone = String(m.phone ?? '');
        const kind = String(m.kind ?? '');
        const createdAt = String(m.createdAt || now);
        const gid = (passId ? passToGuestId.get(passId) : undefined) ?? phoneToGuestId.get(phone) ?? null;
        const dup = db
          .prepare('SELECT id FROM message_logs WHERE event_id = ? AND phone = ? AND kind = ? AND created_at = ?')
          .get(eventId, phone, kind, createdAt);
        if (!dup) {
          db.prepare(
            `INSERT INTO message_logs
             (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            eventId,
            gid,
            String(m.guestName ?? ''),
            phone,
            kind,
            String(m.templateName ?? ''),
            String(m.providerMessageId ?? ''),
            String(m.status ?? 'sent'),
            String(m.errorCode ?? ''),
            String(m.errorDetail ?? ''),
            String(m.rawResponse ?? ''),
            createdAt,
            String(m.updatedAt || createdAt),
          );
        }
      }

      // Restore sheet_write_queue
      const queueList = Array.isArray(itemAny.sheetWriteQueue)
        ? (itemAny.sheetWriteQueue as Array<Record<string, unknown>>)
        : [];
      for (const q of queueList) {
        const passId = String(q.guestPassId ?? '').trim();
        const phone = String(q.guestPhone ?? '').trim();
        const gid = (passId ? passToGuestId.get(passId) : undefined) ?? (phone ? phoneToGuestId.get(phone) : undefined);
        if (!gid) continue;
        db.prepare(
          `INSERT INTO sheet_write_queue (event_id, guest_id, reason, attempts, last_error, next_retry_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(event_id, guest_id) DO NOTHING`,
        ).run(
          eventId,
          gid,
          String(q.reason ?? 'update'),
          Number(q.attempts ?? 0) || 0,
          String(q.lastError ?? ''),
          q.nextRetryAt ? String(q.nextRetryAt) : null,
          String(q.createdAt || now),
          String(q.updatedAt || now),
        );
      }
    }

    // Ensure slug map also includes any pre-existing events
    const allEvs = db.prepare('SELECT id, slug FROM events').all() as Array<{ id: number; slug: string }>;
    for (const e of allEvs) {
      if (!slugToEventId.has(e.slug)) slugToEventId.set(e.slug, e.id);
    }

    // Restore webhook_events
    for (const w of snapshot.webhookEvents ?? []) {
      const eventHash = String(w.eventHash ?? '').trim();
      const rawPayload = String(w.rawPayload ?? '{}');
      if (!eventHash) continue;
      const evSlug = String(w.eventSlug ?? '').trim();
      const evId = evSlug ? slugToEventId.get(evSlug) ?? null : null;
      db.prepare(
        `INSERT INTO webhook_events
         (event_hash, event_id, raw_payload, status, note, sender_last4, reply_text, matched_guest, action_taken, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_hash) DO NOTHING`,
      ).run(
        eventHash,
        evId,
        rawPayload,
        String(w.status ?? 'processed'),
        String(w.note ?? ''),
        String(w.senderLast4 ?? ''),
        String(w.replyText ?? ''),
        String(w.matchedGuest ?? 'no match'),
        String(w.actionTaken ?? ''),
        String(w.createdAt || now),
        w.processedAt ? String(w.processedAt) : null,
      );
    }

    // Restore activity_logs
    for (const a of snapshot.activityLogs ?? []) {
      const evSlug = String(a.eventSlug ?? '').trim();
      const evId = evSlug ? slugToEventId.get(evSlug) ?? null : null;
      const actor = String(a.actor ?? '');
      const action = String(a.action ?? '');
      const details = String(a.details ?? '');
      const createdAt = String(a.createdAt || now);
      const dup = db
        .prepare('SELECT id FROM activity_logs WHERE actor = ? AND action = ? AND details = ? AND created_at = ?')
        .get(actor, action, details, createdAt);
      if (!dup) {
        db.prepare(
          'INSERT INTO activity_logs (event_id, actor, action, details, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(evId, actor, action, details, createdAt);
      }
    }

    // Restore allowlist
    for (const m of snapshot.allowlist ?? []) {
      const email = String(m.email ?? '').trim().toLowerCase();
      if (!email) continue;
      const role = m.role === 'owner' || m.role === 'organiser' || m.role === 'viewer' ? m.role : 'organiser';
      db.prepare(
        `INSERT INTO allowlist (email, role, added_by, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET role = excluded.role`,
      ).run(email, role, String(m.addedBy ?? ''), String(m.createdAt || now));
    }

    // Restore needs_attention_replies
    for (const n of snapshot.needsAttentionReplies ?? []) {
      const phone = String(n.phone ?? '');
      const phoneLast10 = String(n.phoneLast10 ?? '');
      const kind = String(n.kind ?? 'unmatched');
      const createdAt = String(n.createdAt || now);
      const candSlugs = Array.isArray(n.candidateEventSlugs) ? n.candidateEventSlugs.map(String) : [];
      const candIds = candSlugs
        .map((s) => slugToEventId.get(s))
        .filter((id): id is number => typeof id === 'number');
      const resolvedSlug = String(n.resolvedEventSlug ?? '');
      const resolvedEvId = resolvedSlug ? slugToEventId.get(resolvedSlug) ?? null : null;

      const dup = db
        .prepare('SELECT id FROM needs_attention_replies WHERE phone_last10 = ? AND kind = ? AND created_at = ?')
        .get(phoneLast10, kind, createdAt);
      if (!dup) {
        db.prepare(
          `INSERT INTO needs_attention_replies
           (phone, phone_last10, intent, reply_text, kind, candidate_event_ids_json, resolved, resolved_event_id, resolved_by, resolved_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          phone,
          phoneLast10,
          String(n.intent ?? ''),
          String(n.replyText ?? ''),
          kind,
          JSON.stringify(candIds),
          n.resolved ? 1 : 0,
          resolvedEvId,
          String(n.resolvedBy ?? ''),
          n.resolvedAt ? String(n.resolvedAt) : null,
          createdAt,
        );
      }
    }

    // Restore non-secret settings (e.g. allowlist_bootstrapped)
    if (snapshot.settings && typeof snapshot.settings === 'object') {
      for (const [k, v] of Object.entries(snapshot.settings)) {
        if (EXCLUDED_SETTING_KEYS.has(k) || k.startsWith('local_edit:')) continue;
        // Per-event choices already saved here since the last start are newer than the saved copy
        if (k.includes(':') && getSetting(db, k) !== '') continue;
        if (typeof v === 'string') {
          setSetting(db, k, v);
        }
      }
    }

    markCloudSaved(db, snapshot.exportedAt || now);
  });

  tx();
  return { restoredEvents, restoredGuests };
}

const adapterQueues = new WeakMap<
  Database.Database,
  {
    adapter: CloudBackupAdapter;
    inFlight: Promise<void> | null;
    queued: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  }
>();

export async function flushCloudBackup(db: Database.Database, adapter?: CloudBackupAdapter): Promise<boolean> {
  const entry = adapterQueues.get(db);
  const targetAdapter = adapter ?? entry?.adapter;
  if (!targetAdapter) return false;

  if (entry?.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  if (entry?.inFlight) {
    entry.queued = true;
    await entry.inFlight;
    return true;
  }

  const runLoop = async () => {
    do {
      if (entry) entry.queued = false;
      const snap = buildWorkspaceBackupSnapshot(db);
      await targetAdapter.saveSnapshot(snap);
      markCloudSaved(db);
    } while (entry?.queued);
  };

  const p = runLoop().catch((err) => {
    const msg = err instanceof Error ? err.message : 'Cloud backup save failed';
    markCloudSaveFailed(db, msg);
    throw err;
  });

  if (entry) {
    entry.inFlight = p.finally(() => {
      if (entry) entry.inFlight = null;
    });
  }

  try {
    await p;
    return true;
  } catch {
    return false;
  }
}

export function attachCloudBackupAdapter(
  db: Database.Database,
  adapter: CloudBackupAdapter,
  options?: { debounceMs?: number },
): void {
  const debounceMs = options?.debounceMs ?? 150;
  const state = {
    adapter,
    inFlight: null as Promise<void> | null,
    queued: false,
    timer: null as ReturnType<typeof setTimeout> | null,
  };
  adapterQueues.set(db, state);

  registerCloudDirtyHook(db, () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      void flushCloudBackup(db, adapter);
    }, debounceMs);
    if (typeof (state.timer as unknown as { unref?: () => void }).unref === 'function') {
      (state.timer as unknown as { unref: () => void }).unref();
    }
  });
}

export async function restoreCloudOnStartup(
  db: Database.Database,
  adapter?: CloudBackupAdapter | null,
): Promise<{ restoredEvents: number; restoredGuests: number; hash?: string }> {
  if (!adapter) return { restoredEvents: 0, restoredGuests: 0 };
  try {
    const snapshot = await adapter.loadSnapshot();
    if (!snapshot) return { restoredEvents: 0, restoredGuests: 0 };
    const result = restoreWorkspaceBackupSnapshot(db, snapshot, { replacePristineDefault: true });
    const hash = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 12);
    return { ...result, hash };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Startup cloud restore failed';
    markCloudSaveFailed(db, msg);
    return { restoredEvents: 0, restoredGuests: 0 };
  }
}

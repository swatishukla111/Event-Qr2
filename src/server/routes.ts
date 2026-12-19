import { ensureServerRestore, getServerRestoreNote } from './serverRestore.ts';
import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import Papa from 'papaparse';
import QRCode from 'qrcode';
import {
  checkPinRateLimit,
  clearPinAttempts,
  createOrganiserMiddleware,
  createStaffMiddleware,
  createStaffSession,
  getClientDeviceKey,
  recordFailedPinAttempt,
  requireEditorRole,
  requireOwnerRole,
  type OrganiserRequest,
  type StaffRequest,
} from './auth.ts';
import {
  attachCloudBackupAdapter,
  buildWorkspaceBackupSnapshot,
  getCloudSyncStatus,
  markCloudSaveFailed,
  markCloudSaved,
  restoreWorkspaceBackupSnapshot,
  type CloudBackupAdapter,
} from './cloudBackup.ts';
import {
  DEFAULT_SCANNER_PIN,
  applyDefaultAndheriSheet,
  applyDefaultSendOnCheckin,
  markSendOnCheckinChosen,
  isCloudRestorePending,
  markEventEditedLocally,
  markCloudRestoreChecked,
  noteCloudRestoreError,
  getEventExtras,
  saveEventExtras,
  getReminderPhoto,
  saveReminderPhoto,
  deleteReminderPhoto,
  listReminderPhotos,
  isDefaultAndheriSheetId,
  claimCheckinMsgForGuest,
  generateBridgeToken,
  generateUniquePassIdForEvent,
  getDefaultEventPayload,
  logActivity,
  makeUniqueEventSlug,
  notifyCloudDirty,
  parseEventPassLayout,
  performAtomicCheckIn,
  rememberDeletedGuest,
  type EventRow,
  type GuestRow,
} from './db.ts';
import { extractWebhookSignals as readReplySignals, matchReplyIntent as readReplyIntent } from './domain.ts';
import {
  DEFAULT_NO_PHRASES,
  DEFAULT_YES_PHRASES,
  cleanGuestName,
  cleanPhoneNumber,
  computePassId,
  normalizeScannedPassId,
  sanitizePassPrefix,
  type PassLayout,
} from './domain.ts';
import {
  buildHistoryColumnMap,
  extractBestWorksheetFromWorkbook,
  findBestGuestHeaderRow,
  importPreviousToolCsv,
  isStrictlyNewerIso,
  parseRowHistoryWithMap,
  pickNewerIso,
  statusRank,
  type ParsedHistoryRowFields,
} from './legacyImport.ts';
import {
  evictCachedPassesForEvent,
  renderDefaultPassArtwork,
  renderOrLoadPassPng,
  renderPassPngBuffer,
} from './passRenderer.ts';
import { generateAppsScriptCode, processBridgeSync, signCheckinNote } from './bridgeScript.ts';
import {
  clearInMemorySheetsToken,
  enqueueAllGuestsForSheet,
  enqueueSheetWrite,
  extractSpreadsheetId,
  getEventSheetStatus,
  getInMemorySheetsToken,
  getServerSheetsAccess,
  refreshServerSheetsAccess,
  processSheetWriteQueueForEvent,
  pushUpdatesToAppsScript,
  reconcileSheetsAfterStartup,
  scheduleImmediateSheetSync,
  setInMemorySheetsToken,
  syncGoogleSheetForEvent,
} from './sheets.ts';
import { formatIst, getIstDayUtcBounds, nowUtcIso } from './time.ts';
import {
  HEADER_IMAGE_REQUIRED_MESSAGE,
  templateNeedsHeaderImage,
  fetchTubelightTemplates,
  getTubelightCredentials,
  loginTubelight,
  saveTubelightCredentials,
  sendWhatsAppTemplate,
} from './tubelight.ts';
import {
  applyGuestRsvpDecision,
  assessAppUrlForWhatsApp,
  buildEventInviteImageUrl,
  buildGuestPassImageUrl,
  buildPersonalInviteImageUrl,
  buildReminderPhotoUrl,
  reminderPhotoMissingMessage,
  computeWebhookEventHash,
  getPublicBaseUrl,
  getTodaySendCount,
  processWebhookEvent,
  recordIncomingWebhook,
  sendCheckinMessageToGuest,
  sendInviteToGuest,
  sendPassToGuest,
  sendPersonalisedInviteForGuest,
  sendReminderToGuest,
  sendThankyouToGuest,
} from './workers.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

function isValidImageBuffer(buf: Buffer): 'image/png' | 'image/jpeg' | null {
  if (buf.length < 8) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Simple fixed-window in-memory rate limiter with periodic pruning for public routes
function createRateLimiter(maxRequests: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let opsSincePrune = 0;
  return (req: Request, res: Response, next: express.NextFunction) => {
    const ip =
      (typeof req.headers['x-forwarded-for'] === 'string' && req.headers['x-forwarded-for'].split(',')[0].trim()) ||
      req.ip ||
      'unknown';
    const now = Date.now();
    opsSincePrune += 1;
    if (opsSincePrune >= 500 || hits.size > 5000) {
      opsSincePrune = 0;
      for (const [key, entry] of hits.entries()) {
        if (now >= entry.resetAt) hits.delete(key);
      }
    }
    const cur = hits.get(ip);
    if (!cur || now >= cur.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (cur.count >= maxRequests) {
      res.status(429).json({ error: 'Too many requests. Please slow down.' });
      return;
    }
    cur.count += 1;
    next();
  };
}

function normalizeBodyVars(
  val: unknown,
  fallback: 'none' | 'guest_name' | 'guest_name_and_note',
): 'none' | 'guest_name' | 'guest_name_and_note' {
  if (val === 'none' || val === 'guest_name' || val === 'guest_name_and_note') return val;
  return fallback;
}

interface MessageLogSummaryRow {
  id: number;
  guest_id: number | null;
  kind: string;
  status: string;
  error_code: string;
  error_detail: string;
  raw_response: string;
  updated_at: string;
}

interface GuestDeliveryMeta {
  inviteError?: string;
  passError?: string;
  reminderError?: string;
  checkinMsgError?: string;
  thankyouError?: string;
  latestDelivery?: {
    kind: string;
    status: string;
    errorCode: string;
    errorDetail: string;
    rawResponse: string;
    updatedIst: string;
  } | null;
}

function formatLogError(row: MessageLogSummaryRow): string {
  const code = row.error_code.trim();
  const detail = row.error_detail.trim();
  if (code && detail && !detail.includes(code)) return `[${code}] ${detail}`;
  return detail || (code ? `Error ${code}` : 'Delivery failed');
}

function buildGuestDeliveryMetaMap(
  db: Database.Database,
  eventId: number,
  guestIds?: number[],
): Map<number, GuestDeliveryMeta> {
  if (guestIds && guestIds.length === 0) {
    return new Map();
  }
  const rows = guestIds
    ? (db
        .prepare(
          `SELECT id, guest_id, kind, status, error_code, error_detail, raw_response, updated_at
           FROM message_logs
           WHERE event_id = ? AND guest_id IN (${guestIds.map(() => '?').join(',')})
           ORDER BY id DESC`,
        )
        .all(eventId, ...guestIds) as MessageLogSummaryRow[])
    : (db
        .prepare(
          `SELECT id, guest_id, kind, status, error_code, error_detail, raw_response, updated_at
           FROM message_logs
           WHERE event_id = ? AND guest_id IS NOT NULL
           ORDER BY id DESC
           LIMIT 5000`,
        )
        .all(eventId) as MessageLogSummaryRow[]);

  const map = new Map<number, GuestDeliveryMeta>();
  for (const r of rows) {
    if (!r.guest_id) continue;
    let meta = map.get(r.guest_id);
    if (!meta) {
      meta = {
        latestDelivery: {
          kind: r.kind,
          status: r.status,
          errorCode: r.error_code,
          errorDetail: r.error_detail,
          rawResponse: r.raw_response,
          updatedIst: formatIst(r.updated_at),
        },
      };
      map.set(r.guest_id, meta);
    }
    if (r.kind === 'invite' && meta.inviteError === undefined) {
      meta.inviteError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'pass' && meta.passError === undefined) {
      meta.passError = r.status === 'failed' ? formatLogError(r) : '';
    } else if ((r.kind === 'reminder' || r.kind.startsWith('reminder_')) && meta.reminderError === undefined) {
      meta.reminderError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'checkin_msg' && meta.checkinMsgError === undefined) {
      meta.checkinMsgError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'thankyou' && meta.thankyouError === undefined) {
      meta.thankyouError = r.status === 'failed' ? formatLogError(r) : '';
    }
  }
  return map;
}

function getSingleGuestDeliveryMeta(db: Database.Database, guestId: number): GuestDeliveryMeta | undefined {
  const rows = db
    .prepare(
      `SELECT id, guest_id, kind, status, error_code, error_detail, raw_response, updated_at
       FROM message_logs
       WHERE guest_id = ?
       ORDER BY id DESC
       LIMIT 20`,
    )
    .all(guestId) as MessageLogSummaryRow[];
  if (rows.length === 0) return undefined;
  const latest = rows[0];
  const meta: GuestDeliveryMeta = {
    latestDelivery: {
      kind: latest.kind,
      status: latest.status,
      errorCode: latest.error_code,
      errorDetail: latest.error_detail,
      rawResponse: latest.raw_response,
      updatedIst: formatIst(latest.updated_at),
    },
  };
  for (const r of rows) {
    if (r.kind === 'invite' && meta.inviteError === undefined) {
      meta.inviteError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'pass' && meta.passError === undefined) {
      meta.passError = r.status === 'failed' ? formatLogError(r) : '';
    } else if ((r.kind === 'reminder' || r.kind.startsWith('reminder_')) && meta.reminderError === undefined) {
      meta.reminderError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'checkin_msg' && meta.checkinMsgError === undefined) {
      meta.checkinMsgError = r.status === 'failed' ? formatLogError(r) : '';
    } else if (r.kind === 'thankyou' && meta.thankyouError === undefined) {
      meta.thankyouError = r.status === 'failed' ? formatLogError(r) : '';
    }
  }
  return meta;
}

function normalizePersonalHeaderMode(
  raw: unknown,
): 'invite_image' | 'custom_upload' | 'guest_qr_pass' | 'custom_url' | 'no_image' {
  if (
    raw === 'invite_image' ||
    raw === 'custom_upload' ||
    raw === 'guest_qr_pass' ||
    raw === 'custom_url' ||
    raw === 'no_image'
  ) {
    return raw;
  }
  return 'no_image';
}

function serializeEvent(ev: EventRow, db?: Database.Database) {
  let yesPhrases = DEFAULT_YES_PHRASES;
  let noPhrases = DEFAULT_NO_PHRASES;
  try {
    yesPhrases = JSON.parse(ev.yes_phrases_json) as string[];
    noPhrases = JSON.parse(ev.no_phrases_json) as string[];
  } catch {
    // defaults
  }
  const hasUploadedPersonalInviteImage = Boolean(
    ev.personal_invite_image_blob && ev.personal_invite_image_blob.length > 0,
  );
  const sheetStatus = db ? getEventSheetStatus(db, ev) : undefined;
  return {
    id: ev.id,
    slug: ev.slug,
    name: ev.name,
    eventDate: ev.event_date,
    startTime: ev.start_time,
    endTime: ev.end_time,
    venueName: ev.venue_name,
    venueAddress: ev.venue_address,
    status: ev.status,
    staffPin: ev.staff_pin,
    passPrefix: ev.pass_prefix,
    inviteImageUrl: ev.invite_image_url,
    hasUploadedInviteImage: Boolean(ev.invite_image_blob && ev.invite_image_blob.length > 0),
    hasUploadedPersonalInviteImage,
    personalInviteImageUrl: hasUploadedPersonalInviteImage
      ? `/api/public/events/${encodeURIComponent(ev.slug)}/personal-invite-image.png?v=${encodeURIComponent(ev.updated_at || '')}`
      : '',
    hasUploadedArtwork: Boolean(ev.pass_artwork_blob && ev.pass_artwork_blob.length > 0),
    passLayout: parseEventPassLayout(ev.pass_layout_json),
    templateInvite: ev.template_invite,
    templateInviteBodyVars: normalizeBodyVars(ev.template_invite_body_vars, 'none'),
    templateInvitePersonal: ev.template_invite_personal ?? '',
    templateInvitePersonalBodyVars: normalizeBodyVars(ev.template_invite_personal_body_vars, 'guest_name'),
    templatePass: ev.template_pass,
    templatePassBodyVars: normalizeBodyVars(ev.template_pass_body_vars, 'guest_name'),
    templateReminder: ev.template_reminder,
    templateReminderBodyVars: normalizeBodyVars(ev.template_reminder_body_vars, 'guest_name'),
    templateReminder2: ev.template_reminder_2 ?? '',
    templateReminder2BodyVars: normalizeBodyVars(ev.template_reminder_2_body_vars, 'guest_name'),
    templateReminder3: ev.template_reminder_3 ?? '',
    templateReminder3BodyVars: normalizeBodyVars(ev.template_reminder_3_body_vars, 'guest_name'),
    templateCheckin: ev.template_checkin ?? '',
    templateCheckinBodyVars: normalizeBodyVars(ev.template_checkin_body_vars, 'guest_name'),
    sendOnCheckin: ev.send_on_checkin === 1,
    templateThankyou: ev.template_thankyou ?? '',
    templateThankyouBodyVars: normalizeBodyVars(ev.template_thankyou_body_vars, 'guest_name'),
    templateLanguage: ev.template_language,
    dailyCap: ev.daily_cap,
    sendRateMs: ev.send_rate_ms,
    sendConcurrency: ev.send_concurrency || 2,
    qrOnYes: ev.qr_on_yes === 1,
    practiceMode: ev.practice_mode === 1,
    yesPhrases,
    noPhrases,
    sheetId: ev.sheet_id,
    sheetTab: ev.sheet_tab || 'qr_invite',
    sheetName: ev.sheet_name ?? '',
    sheetAutoSync: ev.sheet_auto_sync === 1,
    sheetLastSyncAt: ev.sheet_last_sync_at,
    sheetLastSyncIst: formatIst(ev.sheet_last_sync_at),
    sheetLastError: ev.sheet_last_error,
    sheetPermissionLost: ev.sheet_permission_lost === 1,
    sheetStatus,
    appsScriptUrl: ev.apps_script_url ?? '',
    bridgeToken: ev.bridge_token ?? '',
    createdAt: ev.created_at,
    updatedAt: ev.updated_at,
  };
}

/**
 * Who a bulk "Reminder + QR" goes to. 'all_guests' is everyone in the guest list, invited through this tool or not.
 * The text is fixed here (never built from what the browser sends).
 */
export function reminder4AudienceWhere(audience: string): string {
  if (audience === 'all_guests') return '1 = 1';
  if (audience === 'yes_only') return "rsvp = 'yes'";
  if (audience === 'not_checked_in') {
    return "invite_status IN ('sent', 'delivered', 'read', 'practice') AND checked_in_at IS NULL";
  }
  return "invite_status IN ('sent', 'delivered', 'read', 'practice')";
}

function serializeGuest(g: GuestRow, deliveryMeta?: GuestDeliveryMeta) {
  return {
    id: g.id,
    eventId: g.event_id,
    name: g.name,
    phone: g.phone,
    passId: g.pass_id,
    rsvp: g.rsvp,
    rsvpAt: g.rsvp_at,
    rsvpIst: formatIst(g.rsvp_at),
    inviteStatus: g.invite_status,
    inviteAt: g.invite_at,
    inviteIst: formatIst(g.invite_at),
    passStatus: g.pass_status,
    passAt: g.pass_at,
    passIst: formatIst(g.pass_at),
    reminderStatus: g.reminder_status,
    reminderAt: g.reminder_at,
    reminderIst: formatIst(g.reminder_at),
    reminderCount: g.reminder_count ?? 0,
    reminder1At: g.reminder_1_at ?? null,
    reminder1Ist: formatIst(g.reminder_1_at),
    reminder2At: g.reminder_2_at ?? null,
    reminder2Ist: formatIst(g.reminder_2_at),
    reminder3At: g.reminder_3_at ?? null,
    reminder3Ist: formatIst(g.reminder_3_at),
    reminder4At: g.reminder_4_at ?? null,
    reminder4Ist: formatIst(g.reminder_4_at),
    checkinMsgStatus: g.checkin_msg_status || 'not_sent',
    checkinMsgAt: g.checkin_msg_at ?? null,
    checkinMsgIst: formatIst(g.checkin_msg_at),
    thankyouStatus: g.thankyou_status || 'not_sent',
    thankyouAt: g.thankyou_at ?? null,
    thankyouIst: formatIst(g.thankyou_at),
    checkedInAt: g.checked_in_at,
    checkedInIst: formatIst(g.checked_in_at),
    checkedInBy: g.checked_in_by ?? '',
    remarks: g.remarks,
    sheetExcluded: g.sheet_excluded === 1,
    lastError: g.last_error,
    lastResult: g.last_result,
    inviteError: deliveryMeta?.inviteError || (g.invite_status === 'failed' ? g.last_error : ''),
    passError: deliveryMeta?.passError || (g.pass_status === 'failed' ? g.last_error : ''),
    reminderError: deliveryMeta?.reminderError || (g.reminder_status === 'failed' ? g.last_error : ''),
    checkinMsgError: deliveryMeta?.checkinMsgError || (g.checkin_msg_status === 'failed' ? g.last_error : ''),
    thankyouError: deliveryMeta?.thankyouError || (g.thankyou_status === 'failed' ? g.last_error : ''),
    latestDelivery: deliveryMeta?.latestDelivery ?? null,
    createdAt: g.created_at,
    updatedAt: g.updated_at,
  };
}

function csvEscape(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function registerAppRoutes(
  app: express.Express,
  db: Database.Database,
  secrets: {
    passIdSecret: string;
    webhookToken: string;
    localPort?: number;
    requireFirebaseAuth?: boolean;
    enforceAllowlist?: boolean;
    cloudBackupAdapter?: CloudBackupAdapter;
    verifyIdTokenOverride?: (token: string) => Promise<{ uid: string; email?: string; email_verified?: boolean }>;
  },
): void {
  if (secrets.cloudBackupAdapter) {
    attachCloudBackupAdapter(db, secrets.cloudBackupAdapter);
  }

  const missingSecrets: string[] = [];
  if (!secrets.passIdSecret) missingSecrets.push('PASS_ID_SECRET');
  if (!secrets.webhookToken) missingSecrets.push('WEBHOOK_TOKEN');

  const requireOrganiser = createOrganiserMiddleware(db, {
    requireFirebaseAuth: secrets.requireFirebaseAuth,
    enforceAllowlist: secrets.enforceAllowlist,
    verifyIdTokenOverride: secrets.verifyIdTokenOverride,
  });
  const requireStaff = createStaffMiddleware(db);

  const publicPassLimiter = createRateLimiter(3000, 60_000);
  const webhookLimiter = createRateLimiter(3000, 60_000);
  const scannerLimiter = createRateLimiter(3000, 60_000);
  const authLimiter = createRateLimiter(60, 60_000);

  // Replies that arrive while the saved guest list is not loaded yet are kept and handled right after it is.
  const heldWebhookIds = new Set<number>();
  const processHeldWebhooks = async (baseUrl: string) => {
    const ids = [...heldWebhookIds];
    heldWebhookIds.clear();
    for (const id of ids) {
      try {
        await processWebhookEvent(db, id, baseUrl);
      } catch (err) {
        console.error('[webhook] held reply failed:', err instanceof Error ? err.message : err);
      }
    }
  };
  const loadSavedCopyByItself = async (baseUrl: string): Promise<boolean> => {
    if (!isCloudRestorePending(db)) return true;
    const ok = await ensureServerRestore(db);
    if (ok && secrets.passIdSecret) {
      await reconcileSheetsAfterStartup(db, secrets.passIdSecret).catch(() => {});
    }
    if (!isCloudRestorePending(db)) await processHeldWebhooks(baseUrl);
    return !isCloudRestorePending(db);
  };
  // As soon as the live tool wakes up, bring the saved copy back without waiting for anyone to open it.
  if (process.env['K_SERVICE']) {
    setTimeout(() => void loadSavedCopyByItself(getPublicBaseUrl()).catch(() => {}), 1500);
  }

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: missingSecrets.length === 0,
      missingSecrets,
      cloudBackupStatus: getCloudSyncStatus(db),
      savedCopy: {
        waitingToLoad: isCloudRestorePending(db),
        note: getServerRestoreNote(),
        heldReplies: heldWebhookIds.size,
      },
    });
  });

  // --------------------------------------------------------------------------
  // 1. PUBLIC PASS PNG (/pass/<PassID>.png) — Section 7
  // --------------------------------------------------------------------------
  app.get('/pass/:passFile', publicPassLimiter, async (req: Request, res: Response) => {
    try {
      const rawFile = String(req.params.passFile ?? '');
      if (!rawFile.endsWith('.png')) {
        res.status(404).send('Not found');
        return;
      }
      const rawToken = rawFile.slice(0, -4).trim();
      const passId = normalizeScannedPassId(rawToken);
      if (!passId || !/^[A-Za-z]{2,6}\d{4}[A-Za-z]{3}$/.test(passId)) {
        res.status(404).send('Not found');
        return;
      }

      const row = db
        .prepare(
          `SELECT g.*, e.status AS event_status
           FROM guests g
           JOIN events e ON e.id = g.event_id
           WHERE LOWER(g.pass_id) = LOWER(?)
           ORDER BY CASE WHEN g.event_id = ? THEN 0 ELSE 1 END, CASE WHEN e.status = 'live' THEN 0 ELSE 1 END, g.id DESC
           LIMIT 1`,
        )
        .get(passId, Number(req.query.e) || 0) as (GuestRow & { event_status: string }) | undefined;

      if (!row) {
        res.status(404).send('Not found');
        return;
      }

      const event = db.prepare('SELECT * FROM events WHERE id = ?').get(row.event_id) as EventRow | undefined;
      if (!event) {
        res.status(404).send('Not found');
        return;
      }

      const png = await renderOrLoadPassPng({
        eventId: event.id,
        eventName: event.name,
        venueName: event.venue_name,
        eventDateLabel: formatIst(`${event.event_date}T${event.start_time}:00+05:30`).split(',')[0] || event.event_date,
        passId: row.pass_id,
        guestName: row.name,
        artworkBuffer: event.pass_artwork_blob,
        layout: parseEventPassLayout(event.pass_layout_json),
      });

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.status(200).send(png);
    } catch (err) {
      console.error('Pass PNG generation error:', err);
      res.status(500).send('Unable to generate pass');
    }
  });

  // Public invite image endpoint (used when organiser uploads invite banner directly)
  app.get('/api/public/events/:slug/invite-image.png', publicPassLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as EventRow | undefined;
    if (!ev) {
      res.status(404).send('Not found');
      return;
    }
    if (ev.invite_image_blob && ev.invite_image_blob.length > 0) {
      res.setHeader('Content-Type', ev.invite_image_mime || 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.status(200).send(ev.invite_image_blob);
      return;
    }
    const fallback = renderDefaultPassArtwork(ev.name, ev.venue_name, ev.event_date);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(200).send(fallback);
  });

  // Public personalised invite image endpoint (used when organiser uploads a custom image for personalised invites)
  app.get('/api/public/events/:slug/personal-invite-image.png', publicPassLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db
      .prepare('SELECT personal_invite_image_blob, personal_invite_image_mime FROM events WHERE slug = ?')
      .get(slug) as Pick<EventRow, 'personal_invite_image_blob' | 'personal_invite_image_mime'> | undefined;
    if (!ev || !ev.personal_invite_image_blob || ev.personal_invite_image_blob.length === 0) {
      res.status(404).send('Not found');
      return;
    }
    res.setHeader('Content-Type', ev.personal_invite_image_mime || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(200).send(ev.personal_invite_image_blob);
  });

  // --------------------------------------------------------------------------
  // 2. TUBELIGHT WEBHOOK (/webhook/tubelight/:token) — Section 9.2
  // --------------------------------------------------------------------------
  app.post('/webhook/tubelight/:token', webhookLimiter, (req: Request, res: Response) => {
    if (!secrets.webhookToken) {
      res.status(503).json({
        error: 'Configuration error: WEBHOOK_TOKEN is missing from server environment settings.',
      });
      return;
    }
    const provided = String(req.params.token ?? '');
    if (!timingSafeMatch(provided, secrets.webhookToken)) {
      res.status(403).json({ error: 'Invalid webhook token' });
      return;
    }

    const payload = req.body ?? {};
    const { duplicate, webhookId } = recordIncomingWebhook(db, payload);

    // Always reply 200 within 2 seconds before doing external or slow work
    res.status(200).json({ ok: true, duplicate });

    if (!duplicate) {
      const reqOrigin = `${req.protocol}://${req.get('host')}`;
      const baseUrl = getPublicBaseUrl(reqOrigin);
      setImmediate(() => {
        void (async () => {
          if (isCloudRestorePending(db)) {
            // The tool has just woken up: load the saved guest list first, otherwise this reply matches nobody.
            heldWebhookIds.add(webhookId);
            await loadSavedCopyByItself(baseUrl).catch(() => false);
            return; // handled by loadSavedCopyByItself, or later when the dashboard loads the saved copy
          }
          if (heldWebhookIds.size > 0) await processHeldWebhooks(baseUrl);
          await processWebhookEvent(db, webhookId, baseUrl);
        })().catch((err) => console.error('[webhook] failed:', err instanceof Error ? err.message : err));
      });
    }
  });

  // --------------------------------------------------------------------------
  // 3. DOOR SCANNER API (/api/scan/:slug/*) — Section 10
  // --------------------------------------------------------------------------
  app.get('/api/scan/:slug/info', scannerLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db
      .prepare('SELECT id, slug, name, event_date, start_time, end_time, venue_name, venue_address, status FROM events WHERE slug = ?')
      .get(slug) as
      | {
          id: number;
          slug: string;
          name: string;
          event_date: string;
          start_time: string;
          end_time: string;
          venue_name: string;
          venue_address: string;
          status: string;
        }
      | undefined;

    if (!ev) {
      res.status(404).json({ error: 'Event scanner link not found.' });
      return;
    }

    res.json({
      event: {
        id: ev.id,
        slug: ev.slug,
        name: ev.name,
        eventDate: ev.event_date,
        startTime: ev.start_time,
        endTime: ev.end_time,
        venueName: ev.venue_name,
        venueAddress: ev.venue_address,
        status: ev.status,
      },
    });
  });

  // --------------------------------------------------------------------------
  // PUBLIC WALK-IN REGISTRATION (guests who were not on the list)
  // A QR code at the venue opens /register/<event>. The guest types name, WhatsApp number and
  // hospital/organisation; they are added to the guest list as "Yes" and get their QR pass on WhatsApp.
  // Off until an organiser switches it on for the event.
  // --------------------------------------------------------------------------
  const walkinLimiter = createRateLimiter(60, 10 * 60_000);
  const WALKIN_MAX_PER_DAY = 1000;

  app.get('/api/public/events/:slug/register-info', publicPassLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    res.json({
      eventName: ev.name,
      venueName: ev.venue_name,
      open: getEventExtras(db, ev.slug).walkinOpen && ev.status !== 'closed',
      withQrPass: getEventExtras(db, ev.slug).walkinReplyMode === 'qr',
    });
  });

  app.get('/api/public/events/:slug/register-qr.png', publicPassLimiter, async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT slug FROM events WHERE slug = ?').get(slug) as { slug: string } | undefined;
    if (!ev) {
      res.status(404).send('Not found');
      return;
    }
    try {
      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      const png = await QRCode.toBuffer(`${baseUrl}/register/${encodeURIComponent(ev.slug)}`, {
        errorCorrectionLevel: 'M',
        margin: 3,
        width: 900,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(png);
    } catch {
      res.status(500).send('Could not draw the QR code');
    }
  });

  app.post('/api/public/events/:slug/register', walkinLimiter, async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    if (!getEventExtras(db, ev.slug).walkinOpen || ev.status === 'closed') {
      res.status(403).json({ error: 'Registration is not open for this event. Please speak to the reception desk.' });
      return;
    }
    if (!secrets.passIdSecret) {
      res.status(503).json({ error: 'Registration is not available right now. Please speak to the reception desk.' });
      return;
    }

    const name = cleanGuestName(req.body?.name ?? '');
    const organisation = String(req.body?.organisation ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!name || name.length < 2) {
      res.status(400).json({ error: 'Please type your full name.' });
      return;
    }
    if (!organisation) {
      res.status(400).json({ error: 'Please type your speciality.' });
      return;
    }
    const cleaned = cleanPhoneNumber(String(req.body?.phone ?? ''));
    if (!cleaned.ok) {
      res.status(400).json({ error: 'Please type a valid 10-digit WhatsApp number.' });
      return;
    }

    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    const now = nowUtcIso();

    // Same WhatsApp number already on the list: never add a second entry
    let guest = db
      .prepare('SELECT * FROM guests WHERE event_id = ? AND phone = ? ORDER BY id ASC LIMIT 1')
      .get(ev.id, cleaned.phone) as GuestRow | undefined;
    const alreadyOnList = Boolean(guest);

    if (!guest) {
      const dayStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const recent = db
        .prepare("SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND remarks LIKE 'Walk-in%' AND created_at >= ?")
        .get(ev.id, dayStart) as { cnt: number };
      if (recent.cnt >= WALKIN_MAX_PER_DAY) {
        res.status(429).json({ error: 'Registration is busy. Please speak to the reception desk.' });
        return;
      }

      const { passId, attempt } = generateUniquePassIdForEvent(
        db,
        secrets.passIdSecret,
        ev.id,
        ev.pass_prefix,
        name,
        cleaned.phone,
      );
      const info = db
        .prepare(
          `INSERT INTO guests
           (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, needs_sheet_sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(ev.id, name, cleaned.phone, cleaned.last10, passId, attempt, `Walk-in · Speciality: ${organisation}`, now, now);
      guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(info.lastInsertRowid)) as GuestRow;
      logActivity(
        db,
        ev.id,
        'walk-in form',
        'guest_added',
        `Walk-in registration: added "${name}" (${cleaned.phone}), speciality: ${organisation}.`,
      );
    }

    // The organiser chooses what a person gets after registering: their QR pass (default), a WhatsApp message
    // with no QR, or nothing at all.
    const walkinExtras = getEventExtras(db, ev.slug);
    if (walkinExtras.walkinReplyMode !== 'qr') {
      if (alreadyOnList && guest.rsvp === 'yes') {
        res.json({
          ok: true,
          alreadyRegistered: true,
          passSent: false,
          withQrPass: false,
          name: guest.name,
          passId: '',
          message: 'You are already registered. Thank you.',
        });
        return;
      }
      // Record the Yes without sending any QR pass
      await applyGuestRsvpDecision(db, { ...ev, qr_on_yes: 0 }, guest, 'yes', baseUrl, {
        actor: 'walk-in form',
        sourceLabel: 'Walk-in registration',
      });
      let messageOk = false;
      const replyTemplate = (walkinExtras.walkinReplyTemplate || ev.template_thankyou || '').trim();
      if (walkinExtras.walkinReplyMode === 'message' && replyTemplate) {
        try {
          const sendRes = await sendWhatsAppTemplate(db, {
            toPhone: guest.phone,
            guestName: guest.name,
            templateName: replyTemplate,
            language: ev.template_language,
            headerImageUrl: buildEventInviteImageUrl(baseUrl, ev),
            headerOptional: true,
            practiceMode: ev.practice_mode === 1,
            bodyVarsMode: 'guest_name',
          });
          messageOk = sendRes.ok;
          db.prepare(
            `INSERT INTO message_logs
             (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'walkin_msg', ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            ev.id,
            guest.id,
            guest.name,
            guest.phone,
            replyTemplate,
            sendRes.providerMessageId ?? '',
            sendRes.ok ? (sendRes.practice ? 'practice' : 'sent') : 'failed',
            sendRes.errorCode ?? '',
            sendRes.friendlyError ?? '',
            sendRes.rawSnippet,
            now,
            now,
          );
          logActivity(
            db,
            ev.id,
            'walk-in form',
            sendRes.ok ? 'walkin_msg_sent' : 'walkin_msg_failed',
            sendRes.ok
              ? `Registration message (${replyTemplate}) sent to "${guest.name}" (${guest.phone}).`
              : `Registration message (${replyTemplate}) to "${guest.name}" (${guest.phone}) FAILED. Reason: ${sendRes.friendlyError || 'not stated'}`,
          );
        } catch (err) {
          logActivity(
            db,
            ev.id,
            'walk-in form',
            'walkin_msg_failed',
            `Registration message to "${guest.name}" FAILED. Reason: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
          );
        }
      } else if (walkinExtras.walkinReplyMode === 'message') {
        logActivity(db, ev.id, 'walk-in form', 'walkin_msg_failed', `Registration message not sent to "${guest.name}": no template name is set for it.`);
      }
      scheduleImmediateSheetSync(db, ev.id, secrets.passIdSecret, guest.id, 'walkin_registered');
      res.status(alreadyOnList ? 200 : 201).json({
        ok: true,
        alreadyRegistered: false,
        passSent: false,
        withQrPass: false,
        name: guest.name,
        passId: '',
        message: messageOk
          ? 'You are registered. A message has been sent to your WhatsApp.'
          : 'You are registered. Thank you.',
      });
      return;
    }
    const passAlreadySent = ['sent', 'delivered', 'read', 'practice'].includes(String(guest.pass_status ?? ''));
    if (passAlreadySent) {
      scheduleImmediateSheetSync(db, ev.id, secrets.passIdSecret, guest.id, 'walkin_repeat');
      res.json({
        ok: true,
        alreadyRegistered: true,
        passSent: true,
        name: guest.name,
        passId: guest.pass_id,
        message: 'You are already registered. Your QR pass was sent to this WhatsApp number earlier.',
      });
      return;
    }

    const outcome = await applyGuestRsvpDecision(db, ev, guest, 'yes', baseUrl, {
      actor: 'walk-in form',
      sourceLabel: 'Walk-in registration',
      ignoreQrOnYesSetting: true,
    });
    scheduleImmediateSheetSync(db, ev.id, secrets.passIdSecret, guest.id, 'walkin_registered');

    res.status(alreadyOnList ? 200 : 201).json({
      ok: true,
      alreadyRegistered: alreadyOnList,
      passSent: outcome.passOk,
      name: guest.name,
      passId: guest.pass_id,
      message: outcome.passOk
        ? 'You are registered. Your QR pass has been sent to your WhatsApp.'
        : 'You are registered. If your QR pass does not arrive on WhatsApp in a minute, show this Pass ID at the reception desk.',
    });
  });

  // Organiser switches for the walk-in form and the automatic Thank-you
  // The organiser's own photo for Reminder 1, 2, 3 (WhatsApp fetches it from here when the reminder goes out)
  app.get('/api/public/events/:slug/reminder-photo/:file', publicPassLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const m = String(req.params.file ?? '').match(/^([123])\.(?:jpg|jpeg|png)$/i);
    const photo = m ? getReminderPhoto(db, slug, Number(m[1])) : undefined;
    if (!photo) {
      res.status(404).send('Not found');
      return;
    }
    res.setHeader('Content-Type', photo.mime);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(200).send(photo.data);
  });

  const reminderPhotoList = (slug: string) => {
    const have = listReminderPhotos(db, slug);
    return [1, 2, 3].map((wave) => {
      const hit = have.find((h) => h.wave === wave);
      return {
        wave,
        hasPhoto: Boolean(hit),
        url: hit
          ? `/api/public/events/${encodeURIComponent(slug)}/reminder-photo/${wave}.jpg?v=${encodeURIComponent(hit.updatedAt)}`
          : '',
      };
    });
  };

  app.get('/api/organiser/reminder-photos/:slug', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    res.json({ photos: reminderPhotoList(slug) });
  });

  app.post(
    '/api/organiser/reminder-photos/:slug/:wave',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    (req: OrganiserRequest, res: Response) => {
      const slug = String(req.params.slug ?? '').trim();
      const wave = Number(req.params.wave);
      const ev = db.prepare('SELECT id, slug FROM events WHERE slug = ?').get(slug) as { id: number; slug: string } | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (![1, 2, 3].includes(wave)) {
        res.status(400).json({ error: 'A photo can be set for Reminder 1, 2 or 3 only.' });
        return;
      }
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'No photo received.' });
        return;
      }
      const mime = isValidImageBuffer(req.file.buffer);
      if (!mime) {
        res.status(400).json({ error: 'The photo must be a JPG or PNG picture.' });
        return;
      }
      if (req.file.buffer.length > 4 * 1024 * 1024) {
        res.status(400).json({ error: 'This photo is too large. Please use one under 4 MB.' });
        return;
      }
      saveReminderPhoto(db, ev.slug, wave, mime, req.file.buffer);
      // "quiet" is used when the saved copy is being loaded back, so the activity list is not filled with repeats
      if (String(req.body?.quiet ?? '') !== '1') {
        logActivity(db, ev.id, req.organiser!.email, 'reminder_photo_uploaded', `Uploaded your own photo for Reminder ${wave}.`);
      }
      res.json({ ok: true, photos: reminderPhotoList(ev.slug) });
    },
  );

  app.delete('/api/organiser/reminder-photos/:slug/:wave', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const wave = Number(req.params.wave);
    const ev = db.prepare('SELECT id, slug FROM events WHERE slug = ?').get(slug) as { id: number; slug: string } | undefined;
    if (!ev || ![1, 2, 3].includes(wave)) {
      res.status(404).json({ error: 'Event or reminder not found.' });
      return;
    }
    deleteReminderPhoto(db, ev.slug, wave);
    logActivity(db, ev.id, req.organiser!.email, 'reminder_photo_removed', `Removed your own photo for Reminder ${wave}; it now has no photo.`);
    res.json({ ok: true, photos: reminderPhotoList(ev.slug) });
  });
  app.get('/api/organiser/events/:id/extras', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id)) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    res.json({
      ...getEventExtras(db, ev.slug),
      reminder4Pending: (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND invite_status IN ('sent', 'delivered', 'read', 'practice') AND reminder_4_at IS NULL`,
          )
          .get(ev.id) as { cnt: number }
      ).cnt,
      reminder4Sent: (
        db.prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND reminder_4_at IS NOT NULL').get(ev.id) as { cnt: number }
      ).cnt,
      // How many guests each choice in the "Send Reminder + QR" list would reach right now
      reminder4Counts: Object.fromEntries(
        ['all_guests', 'all', 'yes_only', 'not_checked_in'].map((a) => [
          a,
          (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ? AND ${reminder4AudienceWhere(a)} AND reminder_4_at IS NULL`,
              )
              .get(ev.id) as { cnt: number }
          ).cnt,
        ]),
      ),
      registerUrl: `${baseUrl}/register/${encodeURIComponent(ev.slug)}`,
      registerQrUrl: `${baseUrl}/api/public/events/${encodeURIComponent(ev.slug)}/register-qr.png`,
      thankyouTemplateSet: Boolean((ev.template_thankyou || '').trim()),
      checkinMessageOn: ev.send_on_checkin === 1 && Boolean((ev.template_checkin || '').trim()),
      // The last few registrations and what really went out to each, so the organiser can see it at a glance
      recentWalkins: (
        db
          .prepare(
            `SELECT g.name, g.phone_last10, g.created_at, g.last_error,
                    (SELECT m.status || '|' || m.template_name || '|' || m.error_detail || '|' || m.kind
                       FROM message_logs m
                      WHERE m.guest_id = g.id AND m.kind IN ('pass', 'walkin_msg')
                      ORDER BY m.id DESC LIMIT 1) AS last_msg
               FROM guests g
              WHERE g.event_id = ? AND g.remarks LIKE 'Walk-in%'
              ORDER BY g.id DESC LIMIT 5`,
          )
          .all(ev.id) as Array<{ name: string; phone_last10: string; created_at: string; last_error: string; last_msg: string | null }>
      ).map((w) => {
        const [status = '', template = '', errorDetail = '', kind = ''] = String(w.last_msg ?? '').split('|');
        const what = kind === 'pass' ? 'QR pass' : 'Message';
        return {
          name: w.name,
          phoneTail: String(w.phone_last10 || '').slice(-4),
          whenIst: formatIst(w.created_at),
          ok: ['sent', 'delivered', 'read', 'practice'].includes(status),
          result: !w.last_msg
            ? 'Nothing was sent'
            : status === 'failed'
              ? `${what} FAILED (${template || 'no template name'}): ${errorDetail || w.last_error || 'reason not stated'}`
              : status === 'practice'
                ? `${what} not really sent - the event is in PRACTICE MODE`
                : `${what} sent (${template})`,
        };
      }),
    });
  });

  app.post('/api/organiser/events/:id/extras', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id)) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    const next = saveEventExtras(db, ev.slug, {
      walkinOpen: typeof req.body?.walkinOpen === 'boolean' ? req.body.walkinOpen : undefined,
      thankyouAutoHours: typeof req.body?.thankyouAutoHours === 'number' ? req.body.thankyouAutoHours : undefined,
      reminder4Template: typeof req.body?.reminder4Template === 'string' ? req.body.reminder4Template : undefined,
      reminder4WithQr: typeof req.body?.reminder4WithQr === 'boolean' ? req.body.reminder4WithQr : undefined,
      walkinReplyMode:
        req.body?.walkinReplyMode === 'qr' || req.body?.walkinReplyMode === 'message' || req.body?.walkinReplyMode === 'none'
          ? req.body.walkinReplyMode
          : undefined,
      walkinReplyTemplate: typeof req.body?.walkinReplyTemplate === 'string' ? req.body.walkinReplyTemplate : undefined,
    });
    logActivity(
      db,
      ev.id,
      req.organiser!.email,
      'settings_updated',
      `Walk-in registration ${next.walkinOpen ? 'ON' : 'OFF'} (after registering: ${next.walkinReplyMode === 'qr' ? 'QR pass' : next.walkinReplyMode === 'message' ? `message ${next.walkinReplyTemplate || 'Thank-you template'}, no QR` : 'nothing sent'}); automatic Thank-you ${next.thankyouAutoHours > 0 ? `${next.thankyouAutoHours} hours after check-in` : 'OFF'}; Reminder + QR template ${next.reminder4Template || 'not set'}.`,
    );
    notifyCloudDirty(db);
    res.json(next);
  });

  app.post('/api/scan/:slug/login', scannerLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT id, name, staff_pin, status FROM events WHERE slug = ?').get(slug) as
      | { id: number; name: string; staff_pin: string; status: string }
      | undefined;

    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const deviceKey = getClientDeviceKey(req);
    const rate = checkPinRateLimit(db, deviceKey, ev.id);
    if (!rate.allowed) {
      res.status(429).json({
        error: 'Too many wrong PIN attempts. Please wait 10 minutes before trying again.',
      });
      return;
    }

    const pin = String(req.body?.pin ?? '').trim();
    const staffName = String(req.body?.staffName ?? '').trim().replace(/\s+/g, ' ');

    if (!staffName || staffName.length < 2 || staffName.length > 60) {
      res.status(400).json({ error: 'Please enter your name (2 to 60 characters).' });
      return;
    }

    if (!/^\d{6}$/.test(pin) || !timingSafeMatch(pin, ev.staff_pin)) {
      recordFailedPinAttempt(db, deviceKey, ev.id);
      const after = checkPinRateLimit(db, deviceKey, ev.id);
      res.status(401).json({
        error:
          after.remainingAttempts > 0
            ? `Incorrect 6-digit PIN. ${after.remainingAttempts} attempt(s) remaining.`
            : 'Too many wrong PIN attempts. Please wait 10 minutes before trying again.',
      });
      return;
    }

    clearPinAttempts(db, deviceKey, ev.id);
    const session = createStaffSession(db, ev.id, staffName);
    logActivity(db, ev.id, staffName, 'staff_signin', `${staffName} signed in to the door scanner.`);
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      staffName,
      eventStatus: ev.status,
    });
  });

  app.get('/api/scan/:slug/stats', scannerLimiter, requireStaff, (req: StaffRequest, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT id, status FROM events WHERE slug = ?').get(slug) as
      | { id: number; status: string }
      | undefined;
    if (!ev || ev.id !== req.staff?.eventId) {
      res.status(403).json({ error: 'Staff session does not match this event.' });
      return;
    }

    const counts = db
      .prepare(
        `SELECT
           COUNT(*) AS totalGuests,
           SUM(CASE WHEN checked_in_at IS NOT NULL THEN 1 ELSE 0 END) AS checkedIn
         FROM guests
         WHERE event_id = ?`,
      )
      .get(ev.id) as { totalGuests: number; checkedIn: number | null };

    const recentRows = db
      .prepare(
        `SELECT name, pass_id, checked_in_at, checked_in_by
         FROM guests
         WHERE event_id = ? AND checked_in_at IS NOT NULL
         ORDER BY checked_in_at DESC
         LIMIT 8`,
      )
      .all(ev.id) as Array<{
      name: string;
      pass_id: string;
      checked_in_at: string;
      checked_in_by: string | null;
    }>;

    res.json({
      totalGuests: counts.totalGuests ?? 0,
      checkedIn: counts.checkedIn ?? 0,
      eventStatus: ev.status,
      recentCheckins: recentRows.map((r) => ({
        name: r.name,
        passId: r.pass_id,
        checkedInIst: formatIst(r.checked_in_at),
        checkedInBy: r.checked_in_by || 'Door staff',
      })),
    });
  });

  app.get('/api/scan/:slug/search', scannerLimiter, requireStaff, (req: StaffRequest, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT id FROM events WHERE slug = ?').get(slug) as { id: number } | undefined;
    if (!ev || ev.id !== req.staff?.eventId) {
      res.status(403).json({ error: 'Staff session does not match this event.' });
      return;
    }

    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) {
      res.json({ guests: [] });
      return;
    }

    const digitsOnly = q.replace(/\D/g, '');
    let rows: GuestRow[] = [];

    if (digitsOnly.length >= 4 && /^\d+$/.test(q.replace(/[\s+\-()]/g, ''))) {
      rows = db
        .prepare(
          `SELECT * FROM guests
           WHERE event_id = ? AND phone LIKE ?
           ORDER BY name ASC
           LIMIT 25`,
        )
        .all(ev.id, `%${digitsOnly}%`) as GuestRow[];
    } else {
      rows = db
        .prepare(
          `SELECT * FROM guests
           WHERE event_id = ? AND (LOWER(name) LIKE LOWER(?) OR LOWER(pass_id) LIKE LOWER(?) OR (? != '' AND LENGTH(?) >= 4 AND phone LIKE ?))
           ORDER BY name ASC
           LIMIT 25`,
        )
        .all(ev.id, `%${q}%`, `%${q}%`, digitsOnly, digitsOnly, `%${digitsOnly}%`) as GuestRow[];
    }

    res.json({
      guests: rows.map((g) => ({
        id: g.id,
        name: g.name,
        phoneTail: g.phone.slice(-4),
        passId: g.pass_id,
        checkedInAt: g.checked_in_at,
        checkedInIst: formatIst(g.checked_in_at),
        checkedInBy: g.checked_in_by ?? '',
      })),
    });
  });

  // Automatic WhatsApp message when a guest is checked in. Never delays the scanner screen,
  // and always writes one line in the activity list saying what happened and why.
  let lastCheckinOffNoteMs = 0;
  const autoCheckinMessage = (ev: EventRow, guestId: number, guestName: string, baseUrl: string): void => {
    const template = (ev.template_checkin || '').trim();
    const quietNote = (text: string) => {
      // the same "switched off" note at most once in 10 minutes, so a busy door does not flood the list
      if (Date.now() - lastCheckinOffNoteMs < 10 * 60 * 1000) return;
      lastCheckinOffNoteMs = Date.now();
      logActivity(db, ev.id, 'system', 'checkin_msg_skipped', text);
    };
    if (ev.send_on_checkin !== 1) {
      quietNote(`Check-in message not sent to "${guestName}": the automatic check-in message is switched OFF for this event.`);
      return;
    }
    if (!template) {
      quietNote(`Check-in message not sent to "${guestName}": no check-in template name is saved for this event.`);
      return;
    }
    if (!claimCheckinMsgForGuest(db, guestId)) {
      const st = db.prepare('SELECT checkin_msg_status FROM guests WHERE id = ?').get(guestId) as
        | { checkin_msg_status: string }
        | undefined;
      logActivity(
        db,
        ev.id,
        'system',
        'checkin_msg_skipped',
        `Check-in message not sent again to "${guestName}": this guest already has it (status: ${st?.checkin_msg_status || 'unknown'}).`,
      );
      return;
    }
    const guestRow = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow | undefined;
    if (!guestRow) return;
    setImmediate(() => {
      sendCheckinMessageToGuest(db, ev, guestRow, baseUrl)
        .then((r) => {
          logActivity(
            db,
            ev.id,
            'system',
            r.ok ? 'checkin_msg_sent' : 'checkin_msg_failed',
            r.ok
              ? `Automatic check-in message (${template}) sent to "${guestName}" (${guestRow.phone})${ev.practice_mode === 1 ? ' - PRACTICE MODE, nothing really went out' : ''}.`
              : `Automatic check-in message (${template}) to "${guestName}" (${guestRow.phone}) FAILED. Reason: ${r.error || 'not stated'}`,
          );
        })
        .catch((err) => {
          // never leave the guest stuck half-way: mark it failed so it can be sent again
          const reason = String(err instanceof Error ? err.message : err).slice(0, 300);
          db.prepare(
            "UPDATE guests SET checkin_msg_status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND checkin_msg_status = 'claiming'",
          ).run(reason, nowUtcIso(), guestRow.id);
          logActivity(db, ev.id, 'system', 'checkin_msg_failed', `Automatic check-in message (${template}) to "${guestName}" FAILED. Reason: ${reason}`);
        });
    });
  };
  app.post('/api/scan/:slug/checkin', scannerLimiter, requireStaff, (req: StaffRequest, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as EventRow | undefined;
    if (!ev || ev.id !== req.staff?.eventId) {
      res.status(403).json({ error: 'Staff session does not match this event.' });
      return;
    }

    const passId = typeof req.body?.passId === 'string' ? req.body.passId.trim() : undefined;
    const guestId = typeof req.body?.guestId === 'number' ? req.body.guestId : undefined;

    if (!passId && guestId == null) {
      res.status(400).json({ error: 'Pass ID or guest ID is required.' });
      return;
    }

    const outcome = performAtomicCheckIn(db, ev.id, { passId, guestId }, req.staff!.staffName);
    if (outcome.outcome === 'welcome') {
      const checkedInIst = formatIst(outcome.checkedInAt);
      const checkinNote = ev.bridge_token
        ? signCheckinNote(ev.bridge_token, {
            eventSlug: ev.slug,
            passId: outcome.passId,
            name: outcome.name,
            checkedInAt: outcome.checkedInAt,
            checkedInIst,
            checkedInBy: outcome.checkedInBy,
          })
        : null;

      // Asynchronous Check-in WhatsApp message (never delays the scanner screen)
      autoCheckinMessage(ev, outcome.guestId, outcome.name, getPublicBaseUrl(`${req.protocol}://${req.get('host')}`));


      scheduleImmediateSheetSync(db, ev.id, secrets.passIdSecret, outcome.guestId, 'scanner_checkin');

      res.json({
        outcome: 'welcome',
        name: outcome.name,
        passId: outcome.passId,
        checkedInAt: outcome.checkedInAt,
        checkedInIst,
        checkedInBy: outcome.checkedInBy,
        checkinNote,
        appsScriptUrl: ev.apps_script_url || '',
      });
      return;
    }
    if (outcome.outcome === 'already_checked_in') {
      res.json({
        outcome: 'already_checked_in',
        name: outcome.name,
        passId: outcome.passId,
        checkedInAt: outcome.checkedInAt,
        checkedInIst: formatIst(outcome.checkedInAt),
        checkedInBy: outcome.checkedInBy,
      });
      return;
    }
    if (outcome.outcome === 'event_closed') {
      res.status(409).json({
        outcome: 'event_closed',
        error: 'This event is closed. The door scanner is read-only.',
      });
      return;
    }
    res.json({ outcome: 'invalid' });
  });

  // --------------------------------------------------------------------------
  // 3B. GOOGLE APPS SCRIPT BRIDGE (/api/bridge/:slug/sync) — Flows 1, 2, 3
  // --------------------------------------------------------------------------
  app.post('/api/bridge/:slug/sync', webhookLimiter, (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? '').trim();
    const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as EventRow | undefined;
    if (!ev || !ev.bridge_token) {
      res.status(404).json({ error: 'Event bridge not found.' });
      return;
    }
    const provided = String(req.headers['x-bridge-token'] ?? req.body?.bridgeToken ?? '').trim();
    if (!provided || !timingSafeMatch(provided, ev.bridge_token)) {
      res.status(403).json({ error: 'Invalid bridge token.' });
      return;
    }
    try {
      const result = processBridgeSync(db, ev, secrets.passIdSecret, req.body ?? {});
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Bridge sync failed.' });
    }
  });

  // --------------------------------------------------------------------------
  // 4. ORGANISER API (/api/organiser/*)
  // --------------------------------------------------------------------------
  app.get('/api/organiser/me', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const reqOrigin = `${req.protocol}://${req.get('host')}`;
    const baseUrl = getPublicBaseUrl(reqOrigin);
    const creds = getTubelightCredentials(db);
    const eventCount = (db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt: number }).cnt;
    const totalGuests = (db.prepare('SELECT COUNT(*) AS cnt FROM guests').get() as { cnt: number }).cnt;
    let isPristineDefault = false;
    if (eventCount === 1 && totalGuests === 0) {
      const onlyEv = db
        .prepare('SELECT slug, sheet_id, apps_script_url, created_at, updated_at FROM events LIMIT 1')
        .get() as
        | { slug: string; sheet_id: string; apps_script_url: string; created_at: string; updated_at: string }
        | undefined;
      const logCount = (db.prepare('SELECT COUNT(*) AS cnt FROM message_logs').get() as { cnt: number }).cnt;
      if (
        onlyEv &&
        onlyEv.slug === 'sso-andheri' &&
        onlyEv.created_at === onlyEv.updated_at &&
        (!onlyEv.sheet_id || isDefaultAndheriSheetId(onlyEv.sheet_id)) &&
        !onlyEv.apps_script_url &&
        logCount === 0
      ) {
        isPristineDefault = true;
      }
    }

    res.json({
      email: req.organiser!.email,
      role: req.organiser!.role,
      webhookUrl: secrets.webhookToken ? `${baseUrl}/webhook/tubelight/${secrets.webhookToken}` : '',
      publicBaseUrl: baseUrl,
      appUrlWarning: assessAppUrlForWhatsApp(),
      tubelightConfigured: Boolean(creds.username && creds.password),
      tubelightSource: creds.source,
      tubelightUsername: creds.username,
      hasEvents: eventCount > 0,
      totalGuests,
      isPristineDefault,
      needsCloudRestore: isCloudRestorePending(db),
      missingSecrets,
      cloudBackupStatus: getCloudSyncStatus(db),
      secretsConfiguredInEnv: {
        tubelight: Boolean(process.env['TUBELIGHT_USERNAME'] && process.env['TUBELIGHT_PASSWORD']),
        passIdSecret: Boolean(secrets.passIdSecret),
        webhookToken: Boolean(secrets.webhookToken),
      },
    });
  });

  app.post('/api/organiser/settings/tubelight', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const username = String(req.body?.username ?? '').trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username) {
      res.status(400).json({ error: 'Tubelight username is required.' });
      return;
    }
    saveTubelightCredentials(db, username, password);
    logActivity(db, null, req.organiser!.email, 'tubelight_credentials_updated', 'Saved Tubelight sign-in credentials.');
    res.json({ ok: true });
  });

  app.post('/api/organiser/settings/tubelight/test', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const result = await loginTubelight(db, true);
    logActivity(
      db,
      null,
      req.organiser!.email,
      'tubelight_connection_test',
      result.ok ? 'Tubelight connection succeeded.' : `Tubelight connection failed: ${result.error}`,
    );
    res.json({
      ok: result.ok,
      message: result.ok ? 'Connected to Tubelight portal.' : result.error || 'Connection failed.',
    });
  });

  app.get('/api/organiser/settings/tubelight/templates', requireOrganiser, async (_req: OrganiserRequest, res: Response) => {
    const result = await fetchTubelightTemplates(db);
    if (!result.ok) {
      res.status(502).json({ ok: false, error: result.error, templates: [] });
      return;
    }
    res.json({ ok: true, templates: result.templates });
  });

  // Organiser Allowlist Management (Owner only)
  app.get('/api/organiser/allowlist', requireOrganiser, requireOwnerRole, (_req: OrganiserRequest, res: Response) => {
    const members = db
      .prepare('SELECT email, role, added_by, created_at FROM allowlist ORDER BY created_at ASC')
      .all() as Array<{ email: string; role: string; added_by: string; created_at: string }>;
    res.json({
      members: members.map((m) => ({
        email: m.email,
        role: m.role,
        addedBy: m.added_by,
        createdAt: m.created_at,
        createdIst: formatIst(m.created_at),
      })),
    });
  });

  app.post('/api/organiser/allowlist', requireOrganiser, requireOwnerRole, (req: OrganiserRequest, res: Response) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const rawRole = String(req.body?.role ?? 'organiser').trim().toLowerCase();
    const role = rawRole === 'owner' || rawRole === 'viewer' ? rawRole : 'organiser';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const now = nowUtcIso();
    db.prepare(
      `INSERT INTO allowlist (email, role, added_by, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET role = excluded.role`,
    ).run(email, role, req.organiser!.email, now);

    logActivity(
      db,
      null,
      req.organiser!.email,
      'allowlist_added',
      `Set allowlist access for ${email} as "${role}".`,
    );
    res.status(201).json({ ok: true, email, role });
  });

  app.patch('/api/organiser/allowlist/:email', requireOrganiser, requireOwnerRole, (req: OrganiserRequest, res: Response) => {
    const email = decodeURIComponent(String(req.params.email ?? '')).trim().toLowerCase();
    const rawRole = String(req.body?.role ?? '').trim().toLowerCase();
    if (!email || !['owner', 'organiser', 'viewer'].includes(rawRole)) {
      res.status(400).json({ error: 'Invalid email or role.' });
      return;
    }

    const existing = db.prepare('SELECT email, role FROM allowlist WHERE email = ?').get(email) as
      | { email: string; role: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Allowlist member not found.' });
      return;
    }

    if (existing.role === 'owner' && rawRole !== 'owner') {
      const ownerCount = (db.prepare("SELECT COUNT(*) AS cnt FROM allowlist WHERE role = 'owner'").get() as { cnt: number }).cnt;
      if (ownerCount <= 1) {
        res.status(400).json({ error: 'Cannot remove the last owner from the allowlist.' });
        return;
      }
    }

    db.prepare('UPDATE allowlist SET role = ? WHERE email = ?').run(rawRole, email);
    logActivity(db, null, req.organiser!.email, 'allowlist_updated', `Updated role for ${email} to "${rawRole}".`);
    notifyCloudDirty(db);
    res.json({ ok: true, email, role: rawRole });
  });

  app.delete('/api/organiser/allowlist/:email', requireOrganiser, requireOwnerRole, (req: OrganiserRequest, res: Response) => {
    const email = decodeURIComponent(String(req.params.email ?? '')).trim().toLowerCase();
    const existing = db.prepare('SELECT email, role FROM allowlist WHERE email = ?').get(email) as
      | { email: string; role: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Allowlist member not found.' });
      return;
    }
    if (email === req.organiser!.email.toLowerCase()) {
      res.status(400).json({ error: 'You cannot remove your own account from the allowlist.' });
      return;
    }
    if (existing.role === 'owner') {
      const ownerCount = (db.prepare("SELECT COUNT(*) AS cnt FROM allowlist WHERE role = 'owner'").get() as { cnt: number }).cnt;
      if (ownerCount <= 1) {
        res.status(400).json({ error: 'Cannot remove the last owner from the allowlist.' });
        return;
      }
    }

    db.prepare('DELETE FROM allowlist WHERE email = ?').run(email);
    logActivity(db, null, req.organiser!.email, 'allowlist_removed', `Removed ${email} from the allowlist.`);
    notifyCloudDirty(db);
    res.json({ ok: true });
  });

  // Events CRUD & duplication
  app.get('/api/organiser/events', requireOrganiser, (_req: OrganiserRequest, res: Response) => {
    const rows = db.prepare('SELECT * FROM events ORDER BY created_at DESC').all() as EventRow[];
    res.json({ events: rows.map((e) => serializeEvent(e, db)) });
  });

  app.post('/api/organiser/events', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const defaults = getDefaultEventPayload(String(req.body?.name ?? '').trim() || 'SSO Hospital Event');
    const copyFromEventId = Number(req.body?.copyFromEventId ?? 0);
    const sourceEv = copyFromEventId > 0
      ? (db.prepare('SELECT * FROM events WHERE id = ?').get(copyFromEventId) as EventRow | undefined)
      : undefined;
    const copyArtwork = req.body?.copyArtwork !== false;

    const name = String(req.body?.name ?? defaults.name).trim();
    const eventDate = String(req.body?.eventDate ?? sourceEv?.event_date ?? defaults.event_date).trim();
    const startTime = String(req.body?.startTime ?? sourceEv?.start_time ?? defaults.start_time).trim();
    const endTime = String(req.body?.endTime ?? sourceEv?.end_time ?? defaults.end_time).trim();
    const venueName = String(req.body?.venueName ?? sourceEv?.venue_name ?? defaults.venue_name).trim();
    const venueAddress = String(req.body?.venueAddress ?? sourceEv?.venue_address ?? defaults.venue_address).trim();
    const passPrefix = req.body?.passPrefix
      ? sanitizePassPrefix(req.body.passPrefix)
      : sourceEv?.pass_prefix
        ? sanitizePassPrefix(sourceEv.pass_prefix)
        : defaults.pass_prefix;
    const staffPin = /^\d{6}$/.test(String(req.body?.staffPin ?? ''))
      ? String(req.body.staffPin)
      : DEFAULT_SCANNER_PIN;
    const status =
      req.body?.status === 'draft' || req.body?.status === 'live' || req.body?.status === 'closed'
        ? req.body.status
        : 'live';
    const sheetId = extractSpreadsheetId(String(req.body?.sheetId ?? '').trim());
    const sheetTab = String(req.body?.sheetTab ?? sourceEv?.sheet_tab ?? defaults.sheet_tab).trim() || 'qr_invite';
    const sheetAutoSync = req.body?.sheetAutoSync !== undefined ? (req.body.sheetAutoSync ? 1 : 0) : sheetId ? 1 : 0;

    const slug = makeUniqueEventSlug(db, name);
    const now = nowUtcIso();

    const info = db
      .prepare(
        `INSERT INTO events
         (slug, name, event_date, start_time, end_time, venue_name, venue_address, status, staff_pin, pass_prefix,
          invite_image_url, invite_image_blob, invite_image_mime, pass_artwork_blob, pass_artwork_mime, pass_layout_json,
          template_invite, template_invite_body_vars, template_invite_personal, template_invite_personal_body_vars,
          template_pass, template_pass_body_vars, template_reminder, template_reminder_body_vars,
          template_reminder_2, template_reminder_2_body_vars, template_reminder_3, template_reminder_3_body_vars,
          template_checkin, template_checkin_body_vars, send_on_checkin, template_thankyou, template_thankyou_body_vars,
          template_language, daily_cap, send_rate_ms, send_concurrency, qr_on_yes, practice_mode,
          sheet_id, sheet_tab, sheet_auto_sync, apps_script_url, bridge_token,
          yes_phrases_json, no_phrases_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        name,
        eventDate,
        startTime,
        endTime,
        venueName,
        venueAddress,
        status,
        staffPin,
        passPrefix,
        copyArtwork ? (sourceEv?.invite_image_url ?? '') : '',
        copyArtwork ? (sourceEv?.invite_image_blob ?? null) : null,
        copyArtwork ? (sourceEv?.invite_image_mime ?? 'image/png') : 'image/png',
        copyArtwork ? (sourceEv?.pass_artwork_blob ?? null) : null,
        copyArtwork ? (sourceEv?.pass_artwork_mime ?? 'image/png') : 'image/png',
        copyArtwork && sourceEv?.pass_layout_json ? sourceEv.pass_layout_json : defaults.pass_layout_json,
        String(req.body?.templateInvite ?? sourceEv?.template_invite ?? defaults.template_invite),
        normalizeBodyVars(req.body?.templateInviteBodyVars ?? sourceEv?.template_invite_body_vars, defaults.template_invite_body_vars),
        String(req.body?.templateInvitePersonal ?? sourceEv?.template_invite_personal ?? defaults.template_invite_personal),
        normalizeBodyVars(
          req.body?.templateInvitePersonalBodyVars ?? sourceEv?.template_invite_personal_body_vars,
          defaults.template_invite_personal_body_vars,
        ),
        String(req.body?.templatePass ?? sourceEv?.template_pass ?? defaults.template_pass),
        normalizeBodyVars(req.body?.templatePassBodyVars ?? sourceEv?.template_pass_body_vars, defaults.template_pass_body_vars),
        String(req.body?.templateReminder ?? sourceEv?.template_reminder ?? defaults.template_reminder),
        normalizeBodyVars(req.body?.templateReminderBodyVars ?? sourceEv?.template_reminder_body_vars, defaults.template_reminder_body_vars),
        String(req.body?.templateReminder2 ?? sourceEv?.template_reminder_2 ?? defaults.template_reminder_2),
        normalizeBodyVars(req.body?.templateReminder2BodyVars ?? sourceEv?.template_reminder_2_body_vars, defaults.template_reminder_2_body_vars),
        String(req.body?.templateReminder3 ?? sourceEv?.template_reminder_3 ?? defaults.template_reminder_3),
        normalizeBodyVars(req.body?.templateReminder3BodyVars ?? sourceEv?.template_reminder_3_body_vars, defaults.template_reminder_3_body_vars),
        String(req.body?.templateCheckin ?? sourceEv?.template_checkin ?? defaults.template_checkin),
        normalizeBodyVars(req.body?.templateCheckinBodyVars ?? sourceEv?.template_checkin_body_vars, defaults.template_checkin_body_vars),
        req.body?.sendOnCheckin !== undefined ? (req.body.sendOnCheckin ? 1 : 0) : (sourceEv?.send_on_checkin ?? defaults.send_on_checkin),
        String(req.body?.templateThankyou ?? sourceEv?.template_thankyou ?? defaults.template_thankyou),
        normalizeBodyVars(req.body?.templateThankyouBodyVars ?? sourceEv?.template_thankyou_body_vars, defaults.template_thankyou_body_vars),
        String(req.body?.templateLanguage ?? sourceEv?.template_language ?? 'en'),
        sourceEv?.daily_cap ?? null,
        sourceEv?.send_rate_ms ?? defaults.send_rate_ms,
        sourceEv?.send_concurrency ?? defaults.send_concurrency,
        sourceEv?.qr_on_yes ?? 1,
        sourceEv?.practice_mode ?? 0,
        sheetId,
        sheetTab,
        sheetAutoSync,
        String(req.body?.appsScriptUrl ?? '').trim(),
        generateBridgeToken(),
        sourceEv?.yes_phrases_json ?? defaults.yes_phrases_json,
        sourceEv?.no_phrases_json ?? defaults.no_phrases_json,
        now,
        now,
      );

    const created = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(info.lastInsertRowid)) as EventRow;
    logActivity(
      db,
      created.id,
      req.organiser!.email,
      'event_created',
      sourceEv
        ? `Created event "${created.name}" reusing templates & layout from "${sourceEv.name}".`
        : `Created event "${created.name}".`,
    );
    res.status(201).json({ event: serializeEvent(created, db) });
  });

  app.patch('/api/organiser/events/:id', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    if (isCloudRestorePending(db)) {
      // Saving now could hide the saved copy. Ask the page to load the saved copy first.
      res.status(409).json({
        error: 'Your saved data is still loading. Refresh this page, wait a few seconds, then save again.',
        needsCloudRestore: true,
      });
      return;
    }
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const b = req.body ?? {};
    const nextName = b.name != null ? String(b.name).trim() : ev.name;
    const nextDate = b.eventDate != null ? String(b.eventDate).trim() : ev.event_date;
    const nextStart = b.startTime != null ? String(b.startTime).trim() : ev.start_time;
    const nextEnd = b.endTime != null ? String(b.endTime).trim() : ev.end_time;
    const nextVenue = b.venueName != null ? String(b.venueName).trim() : ev.venue_name;
    const nextAddr = b.venueAddress != null ? String(b.venueAddress).trim() : ev.venue_address;
    const nextStatus =
      b.status === 'draft' || b.status === 'live' || b.status === 'closed' ? b.status : ev.status;
    const nextPin =
      typeof b.staffPin === 'string' && /^\d{6}$/.test(b.staffPin.trim()) ? b.staffPin.trim() : ev.staff_pin;
    const nextPrefix = b.passPrefix != null ? sanitizePassPrefix(b.passPrefix) : ev.pass_prefix;
    const nextInviteImgUrl = b.inviteImageUrl != null ? String(b.inviteImageUrl).trim() : ev.invite_image_url;
    const nextLayout = b.passLayout != null ? JSON.stringify(b.passLayout as PassLayout) : ev.pass_layout_json;
    const nextTplInvite = b.templateInvite != null ? String(b.templateInvite).trim() : ev.template_invite;
    const nextTplInviteBodyVars =
      b.templateInviteBodyVars != null
        ? normalizeBodyVars(b.templateInviteBodyVars, 'none')
        : normalizeBodyVars(ev.template_invite_body_vars, 'none');
    const nextTplInvitePersonal =
      b.templateInvitePersonal != null ? String(b.templateInvitePersonal).trim() : (ev.template_invite_personal ?? '');
    const nextTplInvitePersonalBodyVars =
      b.templateInvitePersonalBodyVars != null
        ? normalizeBodyVars(b.templateInvitePersonalBodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_invite_personal_body_vars, 'guest_name');
    const nextTplPass = b.templatePass != null ? String(b.templatePass).trim() : ev.template_pass;
    const nextTplPassBodyVars =
      b.templatePassBodyVars != null
        ? normalizeBodyVars(b.templatePassBodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_pass_body_vars, 'guest_name');
    const nextTplReminder = b.templateReminder != null ? String(b.templateReminder).trim() : ev.template_reminder;
    const nextTplReminderBodyVars =
      b.templateReminderBodyVars != null
        ? normalizeBodyVars(b.templateReminderBodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_reminder_body_vars, 'guest_name');
    const nextTplReminder2 = b.templateReminder2 != null ? String(b.templateReminder2).trim() : (ev.template_reminder_2 ?? '');
    const nextTplReminder2BodyVars =
      b.templateReminder2BodyVars != null
        ? normalizeBodyVars(b.templateReminder2BodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_reminder_2_body_vars, 'guest_name');
    const nextTplReminder3 = b.templateReminder3 != null ? String(b.templateReminder3).trim() : (ev.template_reminder_3 ?? '');
    const nextTplReminder3BodyVars =
      b.templateReminder3BodyVars != null
        ? normalizeBodyVars(b.templateReminder3BodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_reminder_3_body_vars, 'guest_name');
    const nextTplCheckin = b.templateCheckin != null ? String(b.templateCheckin).trim() : (ev.template_checkin ?? '');
    const nextTplCheckinBodyVars =
      b.templateCheckinBodyVars != null
        ? normalizeBodyVars(b.templateCheckinBodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_checkin_body_vars, 'guest_name');
    const nextSendOnCheckin = b.sendOnCheckin !== undefined ? (b.sendOnCheckin ? 1 : 0) : (ev.send_on_checkin ?? 0);
    if (nextSendOnCheckin !== (ev.send_on_checkin ?? 0)) markSendOnCheckinChosen(db, ev.slug);
    markEventEditedLocally(db, ev.id);
    const nextTplThankyou = b.templateThankyou != null ? String(b.templateThankyou).trim() : (ev.template_thankyou ?? '');
    const nextTplThankyouBodyVars =
      b.templateThankyouBodyVars != null
        ? normalizeBodyVars(b.templateThankyouBodyVars, 'guest_name')
        : normalizeBodyVars(ev.template_thankyou_body_vars, 'guest_name');
    const nextTplLang = b.templateLanguage != null ? String(b.templateLanguage).trim() || 'en' : ev.template_language;
    const nextDailyCap =
      b.dailyCap === null || b.dailyCap === ''
        ? null
        : b.dailyCap !== undefined
          ? Math.max(1, Number(b.dailyCap))
          : ev.daily_cap;
    const nextRateMs =
      b.sendRateMs !== undefined ? Math.max(50, Math.min(10000, Number(b.sendRateMs))) : ev.send_rate_ms;
    const nextConcurrency =
      b.sendConcurrency !== undefined ? Math.max(1, Math.min(8, Number(b.sendConcurrency))) : (ev.send_concurrency || 2);
    const nextQrOnYes = b.qrOnYes !== undefined ? (b.qrOnYes ? 1 : 0) : ev.qr_on_yes;
    const nextPractice = b.practiceMode !== undefined ? (b.practiceMode ? 1 : 0) : ev.practice_mode;
    const nextYesPhrases = Array.isArray(b.yesPhrases) ? JSON.stringify(b.yesPhrases) : ev.yes_phrases_json;
    const nextNoPhrases = Array.isArray(b.noPhrases) ? JSON.stringify(b.noPhrases) : ev.no_phrases_json;
    const nextSheetId = b.sheetId != null ? extractSpreadsheetId(String(b.sheetId).trim()) : ev.sheet_id;
    const nextSheetTab = b.sheetTab != null ? String(b.sheetTab).trim() || 'qr_invite' : ev.sheet_tab;
    const nextSheetName = b.sheetName != null ? String(b.sheetName).trim() : ev.sheet_name;
    const nextSheetAuto = b.sheetAutoSync !== undefined ? (b.sheetAutoSync ? 1 : 0) : ev.sheet_auto_sync;
    const nextAppsScriptUrl = b.appsScriptUrl != null ? String(b.appsScriptUrl).trim() : (ev.apps_script_url ?? '');

    db.prepare(
      `UPDATE events
       SET name = ?, event_date = ?, start_time = ?, end_time = ?,
           venue_name = ?, venue_address = ?, status = ?, staff_pin = ?,
           pass_prefix = ?, invite_image_url = ?, pass_layout_json = ?,
           template_invite = ?, template_invite_body_vars = ?,
           template_invite_personal = ?, template_invite_personal_body_vars = ?,
           template_pass = ?, template_pass_body_vars = ?,
           template_reminder = ?, template_reminder_body_vars = ?,
           template_reminder_2 = ?, template_reminder_2_body_vars = ?,
           template_reminder_3 = ?, template_reminder_3_body_vars = ?,
           template_checkin = ?, template_checkin_body_vars = ?, send_on_checkin = ?,
           template_thankyou = ?, template_thankyou_body_vars = ?,
           template_language = ?,
           daily_cap = ?, send_rate_ms = ?, send_concurrency = ?, qr_on_yes = ?, practice_mode = ?,
           yes_phrases_json = ?, no_phrases_json = ?,
           sheet_id = ?, sheet_tab = ?, sheet_name = ?, sheet_auto_sync = ?, apps_script_url = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextName,
      nextDate,
      nextStart,
      nextEnd,
      nextVenue,
      nextAddr,
      nextStatus,
      nextPin,
      nextPrefix,
      nextInviteImgUrl,
      nextLayout,
      nextTplInvite,
      nextTplInviteBodyVars,
      nextTplInvitePersonal,
      nextTplInvitePersonalBodyVars,
      nextTplPass,
      nextTplPassBodyVars,
      nextTplReminder,
      nextTplReminderBodyVars,
      nextTplReminder2,
      nextTplReminder2BodyVars,
      nextTplReminder3,
      nextTplReminder3BodyVars,
      nextTplCheckin,
      nextTplCheckinBodyVars,
      nextSendOnCheckin,
      nextTplThankyou,
      nextTplThankyouBodyVars,
      nextTplLang,
      nextDailyCap,
      nextRateMs,
      nextConcurrency,
      nextQrOnYes,
      nextPractice,
      nextYesPhrases,
      nextNoPhrases,
      nextSheetId,
      nextSheetTab,
      nextSheetName,
      nextSheetAuto,
      nextAppsScriptUrl,
      nowUtcIso(),
      id,
    );

    const sheetChanged = nextSheetId !== ev.sheet_id || nextSheetTab !== ev.sheet_tab;
    if (sheetChanged) {
      db.prepare('UPDATE events SET sheet_last_sync_at = NULL, sheet_permission_lost = 0, sheet_last_error = ? WHERE id = ?').run('', id);
      db.prepare('UPDATE guests SET sheet_row_index = NULL, sheet_excluded = 0 WHERE event_id = ?').run(id);
      if (nextSheetId || nextAppsScriptUrl) {
        enqueueAllGuestsForSheet(db, id, 'sheet_connected');
      }
    }

    const updated = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow;
    logActivity(db, id, req.organiser!.email, 'event_updated', `Updated settings for "${updated.name}".`);
    res.json({ event: serializeEvent(updated, db) });
  });

  app.post('/api/organiser/events/:id/duplicate', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const newName = `${ev.name} (Copy)`;
    const slug = makeUniqueEventSlug(db, newName);
    const now = nowUtcIso();
    const info = db
      .prepare(
         `INSERT INTO events
         (slug, name, event_date, start_time, end_time, venue_name, venue_address, status, staff_pin, pass_prefix,
          invite_image_url, invite_image_blob, invite_image_mime, personal_invite_image_blob, personal_invite_image_mime,
          pass_artwork_blob, pass_artwork_mime, pass_layout_json,
          template_invite, template_invite_body_vars, template_invite_personal, template_invite_personal_body_vars,
          template_pass, template_pass_body_vars, template_reminder, template_reminder_body_vars,
          template_reminder_2, template_reminder_2_body_vars, template_reminder_3, template_reminder_3_body_vars,
          template_checkin, template_checkin_body_vars, send_on_checkin, template_thankyou, template_thankyou_body_vars,
          template_language, daily_cap, send_rate_ms, send_concurrency, qr_on_yes,
          practice_mode, bridge_token, yes_phrases_json, no_phrases_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        newName,
        ev.event_date,
        ev.start_time,
        ev.end_time,
        ev.venue_name,
        ev.venue_address,
        DEFAULT_SCANNER_PIN,
        ev.pass_prefix,
        ev.invite_image_url,
        ev.invite_image_blob,
        ev.invite_image_mime,
        ev.personal_invite_image_blob,
        ev.personal_invite_image_mime,
        ev.pass_artwork_blob,
        ev.pass_artwork_mime,
        ev.pass_layout_json,
        ev.template_invite,
        normalizeBodyVars(ev.template_invite_body_vars, 'none'),
        ev.template_invite_personal ?? '',
        normalizeBodyVars(ev.template_invite_personal_body_vars, 'guest_name'),
        ev.template_pass,
        normalizeBodyVars(ev.template_pass_body_vars, 'guest_name'),
        ev.template_reminder,
        normalizeBodyVars(ev.template_reminder_body_vars, 'guest_name'),
        ev.template_reminder_2 ?? '',
        normalizeBodyVars(ev.template_reminder_2_body_vars, 'guest_name'),
        ev.template_reminder_3 ?? '',
        normalizeBodyVars(ev.template_reminder_3_body_vars, 'guest_name'),
        ev.template_checkin ?? '',
        normalizeBodyVars(ev.template_checkin_body_vars, 'guest_name'),
        ev.send_on_checkin ?? 0,
        ev.template_thankyou ?? '',
        normalizeBodyVars(ev.template_thankyou_body_vars, 'guest_name'),
        ev.template_language,
        ev.daily_cap,
        ev.send_rate_ms,
        ev.send_concurrency || 2,
        ev.qr_on_yes,
        ev.practice_mode,
        generateBridgeToken(),
        ev.yes_phrases_json,
        ev.no_phrases_json,
        now,
        now,
      );

    const created = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(info.lastInsertRowid)) as EventRow;
    logActivity(db, created.id, req.organiser!.email, 'event_duplicated', `Duplicated "${ev.name}" into "${created.name}".`);
    res.status(201).json({ event: serializeEvent(created, db) });
  });

  app.post('/api/organiser/events/:id/copy-setup', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const targetId = Number(req.params.id);
    const sourceEventId = Number(req.body?.sourceEventId ?? 0);
    const includeArtwork = req.body?.includeArtwork !== false;

    const target = db.prepare('SELECT * FROM events WHERE id = ?').get(targetId) as EventRow | undefined;
    const source = db.prepare('SELECT * FROM events WHERE id = ?').get(sourceEventId) as EventRow | undefined;
    if (!target || !source) {
      res.status(404).json({ error: 'Source or target event not found.' });
      return;
    }

    db.prepare(
       `UPDATE events
       SET template_invite = ?, template_invite_body_vars = ?,
           template_invite_personal = ?, template_invite_personal_body_vars = ?,
           template_pass = ?, template_pass_body_vars = ?,
           template_reminder = ?, template_reminder_body_vars = ?,
           template_reminder_2 = ?, template_reminder_2_body_vars = ?,
           template_reminder_3 = ?, template_reminder_3_body_vars = ?,
           template_checkin = ?, template_checkin_body_vars = ?, send_on_checkin = ?,
           template_thankyou = ?, template_thankyou_body_vars = ?,
           template_language = ?, qr_on_yes = ?,
           daily_cap = ?, send_rate_ms = ?, send_concurrency = ?,
           yes_phrases_json = ?, no_phrases_json = ?,
           invite_image_url = CASE WHEN ? = 1 THEN ? ELSE invite_image_url END,
           invite_image_blob = CASE WHEN ? = 1 THEN ? ELSE invite_image_blob END,
           invite_image_mime = CASE WHEN ? = 1 THEN ? ELSE invite_image_mime END,
           pass_artwork_blob = CASE WHEN ? = 1 THEN ? ELSE pass_artwork_blob END,
           pass_artwork_mime = CASE WHEN ? = 1 THEN ? ELSE pass_artwork_mime END,
           pass_layout_json = CASE WHEN ? = 1 THEN ? ELSE pass_layout_json END,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      source.template_invite,
      normalizeBodyVars(source.template_invite_body_vars, 'none'),
      source.template_invite_personal ?? '',
      normalizeBodyVars(source.template_invite_personal_body_vars, 'guest_name'),
      source.template_pass,
      normalizeBodyVars(source.template_pass_body_vars, 'guest_name'),
      source.template_reminder,
      normalizeBodyVars(source.template_reminder_body_vars, 'guest_name'),
      source.template_reminder_2 ?? '',
      normalizeBodyVars(source.template_reminder_2_body_vars, 'guest_name'),
      source.template_reminder_3 ?? '',
      normalizeBodyVars(source.template_reminder_3_body_vars, 'guest_name'),
      source.template_checkin ?? '',
      normalizeBodyVars(source.template_checkin_body_vars, 'guest_name'),
      source.send_on_checkin ?? 0,
      source.template_thankyou ?? '',
      normalizeBodyVars(source.template_thankyou_body_vars, 'guest_name'),
      source.template_language,
      source.qr_on_yes,
      source.daily_cap,
      source.send_rate_ms,
      source.send_concurrency || 2,
      source.yes_phrases_json,
      source.no_phrases_json,
      includeArtwork ? 1 : 0,
      source.invite_image_url,
      includeArtwork ? 1 : 0,
      source.invite_image_blob,
      includeArtwork ? 1 : 0,
      source.invite_image_mime,
      includeArtwork ? 1 : 0,
      source.pass_artwork_blob,
      includeArtwork ? 1 : 0,
      source.pass_artwork_mime,
      includeArtwork ? 1 : 0,
      source.pass_layout_json,
      nowUtcIso(),
      targetId,
    );

    const updated = db.prepare('SELECT * FROM events WHERE id = ?').get(targetId) as EventRow;
    logActivity(
      db,
      targetId,
      req.organiser!.email,
      'event_setup_reused',
      `Copied Tubelight templates${includeArtwork ? ' and pass design' : ''} from "${source.name}" into "${updated.name}".`,
    );
    res.json({ ok: true, event: serializeEvent(updated, db) });
  });

  app.delete('/api/organiser/events/:id', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }
    const ev = db.prepare('SELECT id, slug, name FROM events WHERE id = ?').get(id) as
      | { id: number; slug: string; name: string }
      | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const guestCount = (db.prepare('SELECT COUNT(*) AS cnt FROM guests WHERE event_id = ?').get(id) as { cnt: number }).cnt;
    clearInMemorySheetsToken(id);
    evictCachedPassesForEvent(id);

    db.transaction(() => {
      db.prepare("UPDATE send_batches SET status = 'stopped', updated_at = ? WHERE event_id = ? AND status = 'running'").run(
        nowUtcIso(),
        id,
      );
      db.prepare('DELETE FROM activity_logs WHERE event_id = ?').run(id);
      db.prepare('DELETE FROM webhook_events WHERE event_id = ?').run(id);
      db.prepare('DELETE FROM events WHERE id = ?').run(id);
    })();

    logActivity(
      db,
      null,
      req.organiser!.email,
      'event_deleted',
      `Deleted event "${ev.name}" (${guestCount} guest(s) removed).`,
    );
    const remainingCount = (db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt: number }).cnt;
    res.json({ ok: true, deletedId: id, deletedSlug: ev.slug, deletedName: ev.name, remainingCount });
  });

  // Artwork & Invite Image Upload + Preview
  app.post(
    '/api/organiser/events/:id/artwork',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT id FROM events WHERE id = ?').get(id) as { id: number } | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'No image file received.' });
        return;
      }
      const mime = isValidImageBuffer(req.file.buffer);
      if (!mime) {
        res.status(400).json({ error: 'Artwork must be a valid PNG or JPEG image.' });
        return;
      }
      db.prepare('UPDATE events SET pass_artwork_blob = ?, pass_artwork_mime = ?, updated_at = ? WHERE id = ?').run(
        req.file.buffer,
        mime,
        nowUtcIso(),
        id,
      );
      logActivity(db, id, req.organiser!.email, 'artwork_uploaded', 'Uploaded new pass artwork.');
      res.json({ ok: true });
    },
  );

  app.post(
    '/api/organiser/events/:id/invite-image',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT id FROM events WHERE id = ?').get(id) as { id: number } | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'No image file received.' });
        return;
      }
      const mime = isValidImageBuffer(req.file.buffer);
      if (!mime) {
        res.status(400).json({ error: 'Invitation image must be a valid PNG or JPEG image.' });
        return;
      }
      db.prepare('UPDATE events SET invite_image_blob = ?, invite_image_mime = ?, updated_at = ? WHERE id = ?').run(
        req.file.buffer,
        mime,
        nowUtcIso(),
        id,
      );
      logActivity(db, id, req.organiser!.email, 'invite_image_uploaded', 'Uploaded invitation header picture.');
      res.json({ ok: true });
    },
  );

  app.post(
    '/api/organiser/events/:id/personal-invite-image',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT id FROM events WHERE id = ?').get(id) as { id: number } | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (!req.file?.buffer) {
        res.status(400).json({ error: 'No image file received.' });
        return;
      }
      const mime = isValidImageBuffer(req.file.buffer);
      if (!mime) {
        res.status(400).json({ error: 'Personalised invite image must be a valid PNG or JPEG image.' });
        return;
      }
      const now = nowUtcIso();
      db.prepare(
        'UPDATE events SET personal_invite_image_blob = ?, personal_invite_image_mime = ?, updated_at = ? WHERE id = ?',
      ).run(req.file.buffer, mime, now, id);
      const updated = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow;
      logActivity(db, id, req.organiser!.email, 'personal_invite_image_uploaded', 'Uploaded personalised invite header image.');
      res.json({ ok: true, event: serializeEvent(updated, db) });
    },
  );

  app.delete('/api/organiser/events/:id/personal-invite-image', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT id FROM events WHERE id = ?').get(id) as { id: number } | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    db.prepare(
      'UPDATE events SET personal_invite_image_blob = NULL, personal_invite_image_mime = NULL, updated_at = ? WHERE id = ?',
    ).run(nowUtcIso(), id);
    const updated = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow;
    logActivity(db, id, req.organiser!.email, 'personal_invite_image_cleared', 'Removed personalised invite header image.');
    res.json({ ok: true, event: serializeEvent(updated, db) });
  });

  app.get('/api/organiser/events/:id/artwork.png', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).send('Not found');
      return;
    }
    if (ev.pass_artwork_blob && ev.pass_artwork_blob.length > 0) {
      res.setHeader('Content-Type', ev.pass_artwork_mime || 'image/png');
      res.send(ev.pass_artwork_blob);
      return;
    }
    const def = renderDefaultPassArtwork(ev.name, ev.venue_name, ev.event_date);
    res.setHeader('Content-Type', 'image/png');
    res.send(def);
  });

  app.post('/api/organiser/events/:id/preview-pass', requireOrganiser, async (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const sampleName = cleanGuestName(req.body?.sampleName || 'Dr. Ananya Deshmukh');
    const layout = (req.body?.layout as PassLayout) || parseEventPassLayout(ev.pass_layout_json);
    const samplePassId = `${sanitizePassPrefix(ev.pass_prefix)}0798ksb`;

    const png = await renderPassPngBuffer({
      eventId: ev.id,
      eventName: ev.name,
      venueName: ev.venue_name,
      eventDateLabel: ev.event_date,
      passId: samplePassId,
      guestName: sampleName,
      artworkBuffer: ev.pass_artwork_blob,
      layout,
    });

    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  });

  function computeEventGuestCounts(eventId: number) {
    const cutoff15m = new Date(Date.now() - 15 * 60_000).toISOString();
    const cutoff60m = new Date(Date.now() - 60 * 60_000).toISOString();
    const row = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN invite_status IN ('sent', 'delivered', 'read', 'practice') THEN 1 ELSE 0 END) AS inviteSent,
           SUM(CASE WHEN invite_status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS inviteDelivered,
           SUM(CASE WHEN invite_status = 'failed' THEN 1 ELSE 0 END) AS inviteFailed,
           SUM(CASE WHEN invite_status IN ('not_invited', 'failed') THEN 1 ELSE 0 END) AS inviteUnreceived,
           SUM(CASE WHEN rsvp = 'yes' THEN 1 ELSE 0 END) AS saidYes,
           SUM(CASE WHEN rsvp = 'no' THEN 1 ELSE 0 END) AS saidNo,
           SUM(CASE WHEN rsvp = '' OR rsvp IS NULL THEN 1 ELSE 0 END) AS noAnswer,
           SUM(CASE WHEN pass_status IN ('sent', 'delivered', 'read', 'practice') THEN 1 ELSE 0 END) AS qrSent,
           SUM(CASE WHEN pass_status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS qrDelivered,
           SUM(CASE WHEN pass_status = 'failed' THEN 1 ELSE 0 END) AS qrFailed,
           SUM(CASE WHEN rsvp = 'yes' AND pass_status IN ('not_sent', 'failed', 'retry_wait', 'claiming') THEN 1 ELSE 0 END) AS qrUnreceived,
           SUM(CASE WHEN reminder_1_at IS NOT NULL OR (reminder_count >= 1) OR reminder_status IN ('sent', 'delivered', 'read', 'practice') THEN 1 ELSE 0 END) AS reminder1Sent,
           SUM(CASE WHEN reminder_2_at IS NOT NULL OR reminder_count >= 2 THEN 1 ELSE 0 END) AS reminder2Sent,
           SUM(CASE WHEN reminder_3_at IS NOT NULL OR reminder_count >= 3 THEN 1 ELSE 0 END) AS reminder3Sent,
           SUM(CASE WHEN invite_status IN ('sent', 'delivered', 'read', 'practice') AND reminder_1_at IS NULL THEN 1 ELSE 0 END) AS reminder1Unreceived,
           SUM(CASE WHEN invite_status IN ('sent', 'delivered', 'read', 'practice') AND reminder_2_at IS NULL THEN 1 ELSE 0 END) AS reminder2Unreceived,
           SUM(CASE WHEN invite_status IN ('sent', 'delivered', 'read', 'practice') AND reminder_3_at IS NULL THEN 1 ELSE 0 END) AS reminder3Unreceived,
           SUM(CASE WHEN checked_in_at IS NOT NULL THEN 1 ELSE 0 END) AS checkedIn,
           SUM(CASE WHEN checkin_msg_status IN ('sent', 'delivered', 'read', 'practice') THEN 1 ELSE 0 END) AS checkinMsgSent,
           SUM(CASE WHEN thankyou_status IN ('sent', 'delivered', 'read', 'practice') THEN 1 ELSE 0 END) AS thankyouSent,
           SUM(CASE WHEN checked_in_at IS NOT NULL AND checked_in_at >= ? THEN 1 ELSE 0 END) AS checkedInLast15m,
           SUM(CASE WHEN checked_in_at IS NOT NULL AND checked_in_at >= ? THEN 1 ELSE 0 END) AS checkedInLast60m
         FROM guests
         WHERE event_id = ?`,
      )
      .get(cutoff15m, cutoff60m, eventId) as Record<string, number | null>;

    return {
      total: row.total ?? 0,
      inviteSent: row.inviteSent ?? 0,
      inviteDelivered: row.inviteDelivered ?? 0,
      inviteFailed: row.inviteFailed ?? 0,
      inviteUnreceived: row.inviteUnreceived ?? 0,
      saidYes: row.saidYes ?? 0,
      saidNo: row.saidNo ?? 0,
      noAnswer: row.noAnswer ?? 0,
      qrSent: row.qrSent ?? 0,
      qrDelivered: row.qrDelivered ?? 0,
      qrFailed: row.qrFailed ?? 0,
      qrUnreceived: row.qrUnreceived ?? 0,
      reminder1Sent: row.reminder1Sent ?? 0,
      reminder2Sent: row.reminder2Sent ?? 0,
      reminder3Sent: row.reminder3Sent ?? 0,
      reminder1Unreceived: row.reminder1Unreceived ?? 0,
      reminder2Unreceived: row.reminder2Unreceived ?? 0,
      reminder3Unreceived: row.reminder3Unreceived ?? 0,
      checkedIn: row.checkedIn ?? 0,
      checkinMsgSent: row.checkinMsgSent ?? 0,
      thankyouSent: row.thankyouSent ?? 0,
      checkedInLast15m: row.checkedInLast15m ?? 0,
      checkedInLast60m: row.checkedInLast60m ?? 0,
    };
  }

  // Guests list, SQL-aggregated counts, pagination (20,000+ ready), needs attention, batches
  app.get('/api/organiser/events/:id/guests', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const search = String(req.query.search ?? '').trim();
    const filter = String(req.query.filter ?? 'all').trim();
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    const pageSize = Math.max(10, Math.min(200, Number.parseInt(String(req.query.pageSize ?? '50'), 10) || 50));

    const whereParts: string[] = ['event_id = ?'];
    const whereParams: unknown[] = [id];

    if (filter === 'not_invited') whereParts.push("invite_status = 'not_invited'");
    else if (filter === 'invite_unreceived') whereParts.push("invite_status IN ('not_invited', 'failed')");
    else if (filter === 'invited') whereParts.push("invite_status IN ('sent', 'delivered', 'read', 'practice')");
    else if (filter === 'yes') whereParts.push("rsvp = 'yes'");
    else if (filter === 'no') whereParts.push("rsvp = 'no'");
    else if (filter === 'no_answer') whereParts.push("(rsvp = '' OR rsvp IS NULL)");
    else if (filter === 'qr_sent') whereParts.push("pass_status IN ('sent', 'delivered', 'read', 'practice')");
    else if (filter === 'qr_failed') whereParts.push("pass_status = 'failed'");
    else if (filter === 'qr_unreceived') whereParts.push("rsvp = 'yes' AND pass_status IN ('not_sent', 'failed', 'retry_wait', 'claiming')");
    else if (filter === 'checked_in') whereParts.push('checked_in_at IS NOT NULL');
    else if (filter === 'not_checked_in') whereParts.push('checked_in_at IS NULL');
    else if (filter === 'reminder_sent') whereParts.push("(reminder_count >= 1 OR reminder_status IN ('sent', 'delivered', 'read', 'practice'))");
    else if (filter === 'reminder_unreceived') whereParts.push("invite_status IN ('sent', 'delivered', 'read', 'practice') AND reminder_1_at IS NULL");
    else if (filter === 'thankyou_sent') whereParts.push("thankyou_status IN ('sent', 'delivered', 'read', 'practice')");

    if (search) {
      const digits = search.replace(/\D/g, '');
      if (digits) {
        whereParts.push('(LOWER(name) LIKE LOWER(?) OR LOWER(pass_id) LIKE LOWER(?) OR phone LIKE ?)');
        whereParams.push(`%${search}%`, `%${search}%`, `%${digits}%`);
      } else {
        whereParts.push('(LOWER(name) LIKE LOWER(?) OR LOWER(pass_id) LIKE LOWER(?))');
        whereParams.push(`%${search}%`, `%${search}%`);
      }
    }

    const whereSql = whereParts.join(' AND ');
    const totalFiltered = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM guests WHERE ${whereSql}`).get(...whereParams) as { cnt: number }
    ).cnt;
    const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const pagedGuests = db
      .prepare(`SELECT * FROM guests WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...whereParams, pageSize, offset) as GuestRow[];

    const counts = computeEventGuestCounts(id);

    const failedInvitesRows = db
      .prepare("SELECT * FROM guests WHERE event_id = ? AND invite_status = 'failed' ORDER BY id DESC LIMIT 50")
      .all(id) as GuestRow[];
    const failedPassesRows = db
      .prepare("SELECT * FROM guests WHERE event_id = ? AND pass_status = 'failed' ORDER BY id DESC LIMIT 50")
      .all(id) as GuestRow[];
    const failedRemindersRows = db
      .prepare("SELECT * FROM guests WHERE event_id = ? AND reminder_status = 'failed' ORDER BY id DESC LIMIT 50")
      .all(id) as GuestRow[];

    const metaGuestIdSet = new Set<number>();
    for (const g of pagedGuests) metaGuestIdSet.add(g.id);
    for (const g of failedInvitesRows) metaGuestIdSet.add(g.id);
    for (const g of failedPassesRows) metaGuestIdSet.add(g.id);
    for (const g of failedRemindersRows) metaGuestIdSet.add(g.id);
    const deliveryMetaMap = buildGuestDeliveryMetaMap(db, id, Array.from(metaGuestIdSet));

    const rejected = db
      .prepare('SELECT id, raw_name, raw_phone, reason, created_at FROM rejected_imports WHERE event_id = ? AND resolved = 0 ORDER BY id DESC LIMIT 200')
      .all(id) as Array<{ id: number; raw_name: string; raw_phone: string; reason: string; created_at: string }>;

    const activeBatches = db
      .prepare('SELECT * FROM send_batches WHERE event_id = ? ORDER BY id DESC LIMIT 5')
      .all(id) as Array<{
      id: number;
      kind: string;
      status: string;
      total_count: number;
      processed_count: number;
      sent_count: number;
      failed_count: number;
      deferred_count: number;
      created_at: string;
      updated_at: string;
    }>;

    const sentToday = getTodaySendCount(db, id);
    const remainingDailyCap = ev.daily_cap != null ? Math.max(0, ev.daily_cap - sentToday) : null;

    const openReplyRows = db
      .prepare('SELECT * FROM needs_attention_replies WHERE resolved = 0 ORDER BY id DESC LIMIT 100')
      .all() as Array<{
      id: number;
      phone: string;
      phone_last10: string;
      reply_text: string;
      intent: string;
      kind: string;
      candidate_event_ids_json: string;
      created_at: string;
    }>;

    const allEventNames = new Map<number, { id: number; name: string; slug: string }>();
    for (const rowEv of db.prepare('SELECT id, name, slug FROM events').all() as Array<{ id: number; name: string; slug: string }>) {
      allEventNames.set(rowEv.id, rowEv);
    }

    const relevantReplies = openReplyRows
      .map((r) => {
        let candidateIds: number[] = [];
        try {
          const parsed = JSON.parse(r.candidate_event_ids_json);
          if (Array.isArray(parsed)) candidateIds = parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        } catch {
          candidateIds = [];
        }
        const matchingEvents: Array<{
          eventId: number;
          eventName: string;
          guestId: number;
          guestName: string;
          passId: string;
        }> = [];
        for (const cid of candidateIds) {
          const evMeta = allEventNames.get(cid);
          if (!evMeta) continue;
          const matchedGuest = db
            .prepare('SELECT id, name, pass_id FROM guests WHERE event_id = ? AND phone_last10 = ? ORDER BY id ASC LIMIT 1')
            .get(cid, r.phone_last10) as { id: number; name: string; pass_id: string } | undefined;
          matchingEvents.push({
            eventId: cid,
            eventName: evMeta.name,
            guestId: matchedGuest?.id ?? 0,
            guestName: matchedGuest?.name ?? 'Guest',
            passId: matchedGuest?.pass_id ?? '',
          });
        }
        return {
          id: r.id,
          phone: r.phone,
          phoneLast10: r.phone_last10,
          replyText: r.reply_text,
          intent: r.intent,
          kind: r.kind,
          reason: r.kind,
          candidateEventIds: candidateIds,
          candidateEvents: candidateIds
            .map((cid) => allEventNames.get(cid))
            .filter((x): x is { id: number; name: string; slug: string } => Boolean(x)),
          matchingEvents,
          receivedAt: r.created_at,
          receivedIst: formatIst(r.created_at),
          createdAt: r.created_at,
          createdIst: formatIst(r.created_at),
        };
      })
      .filter((r) => r.kind === 'unmatched' || r.candidateEventIds.includes(id));

    const recentBatchFailuresStmt = db.prepare(
      `SELECT guest_name, phone, error_detail, error_code
       FROM message_logs
       WHERE event_id = ? AND created_at >= ? AND status = 'failed'
       ORDER BY id DESC
       LIMIT 15`,
    );

    res.json({
      counts,
      pagination: {
        page: safePage,
        pageSize,
        totalFiltered,
        totalPages,
      },
      sentToday,
      remainingDailyCap,
      sheetStatus: getEventSheetStatus(db, ev),
      cloudBackupStatus: getCloudSyncStatus(db),
      guests: pagedGuests.map((g) => serializeGuest(g, deliveryMetaMap.get(g.id))),
      needsAttention: {
        failedInvites: failedInvitesRows.map((g) => serializeGuest(g, deliveryMetaMap.get(g.id))),
        failedPasses: failedPassesRows.map((g) => serializeGuest(g, deliveryMetaMap.get(g.id))),
        failedReminders: failedRemindersRows.map((g) => serializeGuest(g, deliveryMetaMap.get(g.id))),
        rejectedNumbers: rejected.map((r) => ({
          id: r.id,
          rawName: r.raw_name,
          rawPhone: r.raw_phone,
          reason: r.reason,
          createdIst: formatIst(r.created_at),
        })),
        replies: relevantReplies,
      },
      batches: activeBatches.map((b) => {
        const failRows =
          b.failed_count > 0
            ? (recentBatchFailuresStmt.all(id, b.created_at) as Array<{
                guest_name: string;
                phone: string;
                error_detail: string;
                error_code: string;
              }>)
            : [];
        return {
          id: b.id,
          kind: b.kind,
          status: b.status,
          totalCount: b.total_count,
          processedCount: b.processed_count,
          sentCount: b.sent_count,
          failedCount: b.failed_count,
          deferredCount: b.deferred_count,
          createdAt: b.created_at,
          createdIst: formatIst(b.created_at),
          recentFailures: failRows.map((f) => ({
            guestName: f.guest_name,
            phone: f.phone,
            error: f.error_detail || (f.error_code ? `Error ${f.error_code}` : 'Send failed'),
          })),
        };
      }),
    });
  });

  app.get('/api/organiser/events/:id/batches/:batchId', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const batchId = Number(req.params.batchId);
    const b = db
      .prepare('SELECT * FROM send_batches WHERE id = ? AND event_id = ?')
      .get(batchId, id) as
      | {
          id: number;
          kind: string;
          status: string;
          total_count: number;
          processed_count: number;
          sent_count: number;
          failed_count: number;
          deferred_count: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!b) {
      res.status(404).json({ error: 'Send batch not found.' });
      return;
    }
    const failRows = db
      .prepare(
        `SELECT guest_name, phone, error_detail, error_code
         FROM message_logs
         WHERE event_id = ? AND created_at >= ? AND status = 'failed'
         ORDER BY id DESC
         LIMIT 25`,
      )
      .all(id, b.created_at) as Array<{
      guest_name: string;
      phone: string;
      error_detail: string;
      error_code: string;
    }>;

    res.json({
      batch: {
        id: b.id,
        kind: b.kind,
        status: b.status,
        totalCount: b.total_count,
        processedCount: b.processed_count,
        sentCount: b.sent_count,
        failedCount: b.failed_count,
        deferredCount: b.deferred_count,
        createdAt: b.created_at,
        createdIst: formatIst(b.created_at),
        recentFailures: failRows.map((f) => ({
          guestName: f.guest_name,
          phone: f.phone,
          error: f.error_detail || (f.error_code ? `Error ${f.error_code}` : 'Send failed'),
        })),
      },
    });
  });

  // Replies that arrived while the event was not Live (or before the guest was added) matched nobody.
  // This reads those replies again for the chosen event. dryRun only counts; otherwise Yes guests get their QR pass.
  app.post(
    '/api/organiser/events/:id/recheck-replies',
    requireOrganiser,
    requireEditorRole,
    async (req: OrganiserRequest, res: Response) => {
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id)) as EventRow | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (ev.status !== 'live') {
        res.status(400).json({ error: 'Set this event to Live first.' });
        return;
      }
      let yesPhrases = DEFAULT_YES_PHRASES;
      let noPhrases = DEFAULT_NO_PHRASES;
      try {
        yesPhrases = JSON.parse(ev.yes_phrases_json) as string[];
        noPhrases = JSON.parse(ev.no_phrases_json) as string[];
      } catch {
        // keep defaults
      }
      const rows = db
        .prepare(
          `SELECT id, raw_payload, created_at, processed_at FROM webhook_events
           WHERE action_taken LIKE '%Needs attention (unmatched)%' OR note LIKE 'No live-event guest matched%'
           ORDER BY id ASC`,
        )
        .all() as Array<{ id: number; raw_payload: string; created_at: string; processed_at: string | null }>;

      // The latest reply of each guest wins
      const byGuest = new Map<
        number,
        { intent: 'yes' | 'no'; rowId: number; phones: string[]; createdAt: string; processedAt: string | null }
      >();
      for (const row of rows) {
        let signals;
        try {
          signals = readReplySignals(JSON.parse(row.raw_payload));
        } catch {
          continue;
        }
        const intent = readReplyIntent(signals.replyTexts, yesPhrases, noPhrases);
        if (!intent) continue;
        for (const last10 of signals.senderPhonesLast10) {
          const g = db.prepare('SELECT id FROM guests WHERE event_id = ? AND phone_last10 = ? ORDER BY id ASC LIMIT 1').get(ev.id, last10) as
            | { id: number }
            | undefined;
          if (g) {
            byGuest.set(g.id, {
              intent,
              rowId: row.id,
              phones: signals.senderPhonesLast10,
              createdAt: row.created_at,
              processedAt: row.processed_at,
            });
            break;
          }
        }
      }

      const sentStates = new Set(['claiming', 'sent', 'delivered', 'read', 'practice', 'retry_wait']);
      const plan = [...byGuest.entries()].map(([guestId, info]) => {
        const guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
        return { guest, info, willSendQr: info.intent === 'yes' && !sentStates.has(guest.pass_status) };
      });
      const summary = {
        yes: plan.filter((p) => p.info.intent === 'yes').length,
        no: plan.filter((p) => p.info.intent === 'no').length,
        qrToSend: plan.filter((p) => p.willSendQr).length,
        names: plan.filter((p) => p.willSendQr).slice(0, 15).map((p) => p.guest.name),
      };
      if (req.body?.dryRun !== false) {
        res.json({ ok: true, dryRun: true, ...summary });
        return;
      }

      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      let qrSent = 0;
      let qrFailed = 0;
      for (const p of plan) {
        const fresh = db.prepare('SELECT * FROM guests WHERE id = ?').get(p.guest.id) as GuestRow;
        const outcome = await applyGuestRsvpDecision(db, ev, fresh, p.info.intent, baseUrl, {
          actor: req.organiser!.email,
          sourceLabel: 'Re-read earlier reply',
        });
        if (outcome.passClaimed) {
          if (outcome.passOk) qrSent++;
          else qrFailed++;
        }
        const now = nowUtcIso();
        db.prepare(
          `UPDATE webhook_events SET event_id = ?, matched_guest = ?, action_taken = ?, note = ?, processed_at = ? WHERE id = ?`,
        ).run(ev.id, fresh.name, outcome.actionSummary.slice(0, 300), `Re-read: ${outcome.actionSummary}`.slice(0, 500), now, p.info.rowId);
        for (const last10 of p.info.phones) {
          db.prepare(
            `UPDATE needs_attention_replies
             SET resolved = 1, resolved_event_id = ?, resolved_by = ?, resolved_at = ?
             WHERE resolved = 0 AND kind = 'unmatched' AND phone_last10 = ?
               AND created_at >= ? AND created_at <= ?`,
          ).run(ev.id, req.organiser!.email, now, last10, p.info.createdAt, p.info.processedAt ?? now);
        }
        if (plan.length > 1) await new Promise((r) => setTimeout(r, 250));
      }
      logActivity(
        db,
        ev.id,
        req.organiser!.email,
        'recheck_replies',
        `Re-read earlier replies: ${summary.yes} Yes, ${summary.no} No; QR passes sent ${qrSent}, failed ${qrFailed}.`,
      );
      notifyCloudDirty(db);
      res.json({ ok: true, dryRun: false, ...summary, qrSent, qrFailed });
    },
  );

  // Resolve or dismiss Needs Attention replies
  app.post(
    '/api/organiser/needs-attention/:replyId/send-qr',
    requireOrganiser,
    requireEditorRole,
    async (req: OrganiserRequest, res: Response) => {
      const replyId = Number(req.params.replyId);
      const eventId = Number(req.body?.eventId ?? 0);
      const replyRow = db.prepare('SELECT * FROM needs_attention_replies WHERE id = ?').get(replyId) as
        | {
            id: number;
            phone: string;
            phone_last10: string;
            reply_text: string;
            intent: string;
            kind: string;
            candidate_event_ids_json: string;
            resolved: number;
          }
        | undefined;
      if (!replyRow) {
        res.status(404).json({ error: 'Reply item not found.' });
        return;
      }

      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Target event not found.' });
        return;
      }

      const matchingGuests = db
        .prepare('SELECT * FROM guests WHERE event_id = ? AND phone_last10 = ? ORDER BY id ASC')
        .all(ev.id, replyRow.phone_last10) as GuestRow[];
      if (matchingGuests.length === 0) {
        res.status(404).json({ error: `No guest with phone ending ${replyRow.phone_last10} found in "${ev.name}".` });
        return;
      }

      const guest = matchingGuests[0];
      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      const outcome = await applyGuestRsvpDecision(db, ev, guest, 'yes', baseUrl, {
        actor: req.organiser!.email,
        sourceLabel: 'Needs attention manual Send QR',
        ignoreQrOnYesSetting: true,
      });

      const now = nowUtcIso();
      db.prepare(
        `UPDATE needs_attention_replies
         SET resolved = 1, resolved_event_id = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ?`,
      ).run(ev.id, req.organiser!.email, now, replyId);
      notifyCloudDirty(db);

      const updatedGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guest.id) as GuestRow;
      res.json({
        ok: outcome.passOk || !outcome.passClaimed,
        outcome,
        guest: serializeGuest(updatedGuest, getSingleGuestDeliveryMeta(db, guest.id)),
      });
    },
  );

  app.post(
    '/api/organiser/needs-attention/:replyId/dismiss',
    requireOrganiser,
    requireEditorRole,
    (req: OrganiserRequest, res: Response) => {
      const replyId = Number(req.params.replyId);
      db.prepare(
        `UPDATE needs_attention_replies
         SET resolved = 1, resolved_by = ?, resolved_at = ?
         WHERE id = ?`,
      ).run(req.organiser!.email, nowUtcIso(), replyId);
      notifyCloudDirty(db);
      res.json({ ok: true });
    },
  );

  // Live Funnel & Arrival Analytics endpoint (designed for 20,000+ scale)
  app.get('/api/organiser/events/:id/analytics', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT id FROM events WHERE id = ?').get(id) as { id: number } | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const counts = computeEventGuestCounts(id);
    const hourlyCheckins = db
      .prepare(
        `SELECT strftime('%H:00', datetime(checked_in_at, '+330 minutes')) AS hourIst, COUNT(*) AS count
         FROM guests
         WHERE event_id = ? AND checked_in_at IS NOT NULL
         GROUP BY hourIst
         ORDER BY hourIst ASC`,
      )
      .all(id) as Array<{ hourIst: string; count: number }>;

    const gateBreakdown = db
      .prepare(
        `SELECT COALESCE(NULLIF(checked_in_by, ''), 'Staff') AS staffName, COUNT(*) AS count
         FROM guests
         WHERE event_id = ? AND checked_in_at IS NOT NULL
         GROUP BY staffName
         ORDER BY count DESC
         LIMIT 20`,
      )
      .all(id) as Array<{ staffName: string; count: number }>;

    const recentRows = db
      .prepare(
        `SELECT id, name, pass_id, checked_in_at, checked_in_by
         FROM guests
         WHERE event_id = ? AND checked_in_at IS NOT NULL
         ORDER BY checked_in_at DESC
         LIMIT 12`,
      )
      .all(id) as Array<{
      id: number;
      name: string;
      pass_id: string;
      checked_in_at: string;
      checked_in_by: string | null;
    }>;

    const runningBatches = (
      db.prepare("SELECT COUNT(*) AS cnt FROM send_batches WHERE event_id = ? AND status = 'running'").get(id) as {
        cnt: number;
      }
    ).cnt;

    res.json({
      counts,
      hourlyCheckins,
      gateBreakdown,
      recentCheckins: recentRows.map((r) => ({
        id: r.id,
        name: r.name,
        passId: r.pass_id,
        checkedInIst: formatIst(r.checked_in_at),
        checkedInBy: r.checked_in_by || 'Staff',
      })),
      batchActivity: {
        runningBatches,
        sentToday: getTodaySendCount(db, id),
      },
    });
  });

  // Google Apps Script 4-Flow Bridge Generator & Token Rotation
  app.get('/api/organiser/events/:id/bridge-script', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    const code = generateAppsScriptCode(ev, baseUrl);
    res.json({
      code,
      syncUrl: `${baseUrl}/api/bridge/${encodeURIComponent(ev.slug)}/sync`,
      bridgeToken: ev.bridge_token,
      sheetTab: 'qr_invite',
    });
  });

  app.post('/api/organiser/events/:id/bridge/rotate-token', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }
    const nextToken = generateBridgeToken();
    db.prepare('UPDATE events SET bridge_token = ?, updated_at = ? WHERE id = ?').run(nextToken, nowUtcIso(), id);
    logActivity(db, id, req.organiser!.email, 'bridge_token_rotated', 'Rotated Google Apps Script bridge secret token.');
    const updated = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow;
    res.json({ ok: true, bridgeToken: nextToken, event: serializeEvent(updated, db) });
  });

  app.post('/api/organiser/events/:id/rejected/:rejectedId/dismiss', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const rejectedId = Number(req.params.rejectedId);
    db.prepare('UPDATE rejected_imports SET resolved = 1 WHERE id = ? AND event_id = ?').run(rejectedId, id);
    notifyCloudDirty(db);
    res.json({ ok: true });
  });

  // Add single guest
  app.post('/api/organiser/events/:id/guests', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    if (!secrets.passIdSecret) {
      res.status(503).json({ error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.' });
      return;
    }
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const name = cleanGuestName(req.body?.name ?? '');
    const rawPhone = String(req.body?.phone ?? '');
    const remarks = String(req.body?.remarks ?? '').trim();

    if (!name) {
      res.status(400).json({ error: 'Guest name is required.' });
      return;
    }

    const cleaned = cleanPhoneNumber(rawPhone);
    if (!cleaned.ok) {
      res.status(400).json({ error: cleaned.reason });
      return;
    }

    const dup = db
      .prepare('SELECT id FROM guests WHERE event_id = ? AND phone = ? AND LOWER(name) = LOWER(?)')
      .get(id, cleaned.phone, name);
    if (dup) {
      res.status(409).json({ error: `"${name}" (${cleaned.phone}) is already on this guest list.` });
      return;
    }

    const { passId, attempt } = generateUniquePassIdForEvent(
      db,
      secrets.passIdSecret,
      id,
      ev.pass_prefix,
      name,
      cleaned.phone,
    );
    const now = nowUtcIso();

    const info = db
      .prepare(
        `INSERT INTO guests
         (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, needs_sheet_sync, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, name, cleaned.phone, cleaned.last10, passId, attempt, remarks, now, now);

    const created = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(info.lastInsertRowid)) as GuestRow;
    logActivity(db, id, req.organiser!.email, 'guest_added', `Added guest "${name}" (${cleaned.phone}).`);
    scheduleImmediateSheetSync(db, id, secrets.passIdSecret, created.id, 'guest_added');
    res.status(201).json({ guest: serializeGuest(created) });
  });

  interface ExtractedRawGuestPair extends Partial<ParsedHistoryRowFields> {
    rawName: string;
    rawPhone: string;
    remarks: string;
    rowNum: number;
  }

  function extractGuestPairsFromMatrix(rows: string[][]): {
    pairs: ExtractedRawGuestPair[];
    hasHistoryColumns: boolean;
  } {
    const pairs: ExtractedRawGuestPair[] = [];
    if (rows.length === 0) {
      return { pairs, hasHistoryColumns: false };
    }

    const isPhoneHeader = (h: string) =>
      h.includes('phone') ||
      h.includes('mobile') ||
      h.includes('whatsapp') ||
      h.includes('contact') ||
      h.includes('number') ||
      h.includes('telephone');

    const detected = findBestGuestHeaderRow(rows);
    let headerRowIndex = detected.headerRowIndex;
    let headers = detected.headers;
    let nameIdx = detected.nameIdx;
    let phoneIdx = detected.phoneIdx;
    let remarksIdx = detected.remarksIdx;
    let startRow = headerRowIndex !== -1 ? headerRowIndex + 1 : 1;

    if (headerRowIndex === -1) {
      headers = rows[0].map((h) => String(h ?? '').trim().toLowerCase());
      nameIdx = headers.findIndex((h) => h.includes('name'));
      phoneIdx = headers.findIndex(isPhoneHeader);
      remarksIdx = headers.findIndex((h) => h.includes('remark') || h.includes('note'));
      if (nameIdx === -1 || phoneIdx === -1) {
        nameIdx = 0;
        phoneIdx = 1;
        startRow = 0;
        headers = [];
      } else {
        headerRowIndex = 0;
        startRow = 1;
      }
    }

    const colMap = headers.length > 0 ? buildHistoryColumnMap(headers) : null;
    for (let i = startRow; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.every((c) => !String(c ?? '').trim())) continue;
      const strRow = r.map((cell) => String(cell ?? ''));
      const history = colMap && colMap.hasAnyHistoryColumns ? parseRowHistoryWithMap(colMap, strRow) : null;
      pairs.push({
        rawName: strRow[nameIdx] ?? '',
        rawPhone: strRow[phoneIdx] ?? '',
        remarks:
          history && history.remarks
            ? history.remarks
            : remarksIdx !== -1
              ? (strRow[remarksIdx] ?? '')
              : '',
        rowNum: i + 1,
        ...(history ?? {}),
      });
    }

    return {
      pairs,
      hasHistoryColumns: Boolean(colMap?.hasAnyHistoryColumns),
    };
  }

  async function extractRawGuestPairsFromRequest(req: Request): Promise<{
    rawPairs: ExtractedRawGuestPair[];
    sheetName?: string;
    availableSheets?: string[];
    hasHistoryColumns?: boolean;
    error?: string;
  }> {
    const preferredSheetName = typeof req.body?.sheetName === 'string' ? req.body.sheetName.trim() : '';

    if (req.file?.buffer) {
      const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
      if (ext === 'xlsx' || ext === 'xls') {
        try {
          const workbook = new ExcelJS.Workbook();
          await workbook.xlsx.load(req.file.buffer as unknown as ArrayBuffer);
          const extracted = extractBestWorksheetFromWorkbook(workbook, preferredSheetName || undefined);
          const parsed = extractGuestPairsFromMatrix(extracted.rows);
          return {
            rawPairs: parsed.pairs,
            sheetName: extracted.sheetName,
            availableSheets: extracted.availableSheets,
            hasHistoryColumns: parsed.hasHistoryColumns,
          };
        } catch (err) {
          return {
            rawPairs: [],
            error: err instanceof Error ? err.message : 'Unable to read Excel file.',
          };
        }
      }

      const text = req.file.buffer.toString('utf8').replace(/^\uFEFF/, '');
      const parsedCsv = Papa.parse<string[]>(text, { skipEmptyLines: true });
      const parsed = extractGuestPairsFromMatrix(parsedCsv.data);
      return {
        rawPairs: parsed.pairs,
        hasHistoryColumns: parsed.hasHistoryColumns,
      };
    }

    const csvText = String(req.body?.csvText ?? '').replace(/^\uFEFF/, '').trim();
    if (csvText) {
      const parsedCsv = Papa.parse<string[]>(csvText, { skipEmptyLines: true });
      const parsed = extractGuestPairsFromMatrix(parsedCsv.data);
      return {
        rawPairs: parsed.pairs,
        hasHistoryColumns: parsed.hasHistoryColumns,
      };
    }

    const rawPairs: ExtractedRawGuestPair[] = [];
    const pastedText = String(req.body?.text ?? '');
    const lines = pastedText.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parts = trimmed.split('\t');
      if (parts.length < 2) {
        parts = trimmed.split(',');
      }
      if (parts.length >= 2) {
        rawPairs.push({
          rawName: parts[0] ?? '',
          rawPhone: parts[1] ?? '',
          remarks: parts.slice(2).join(', '),
          rowNum: idx + 1,
        });
      } else {
        const match = trimmed.match(/^(.*?)[\s,;:-]+(\+?\d[\d\s\-()]{6,})$/);
        if (match) {
          rawPairs.push({ rawName: match[1], rawPhone: match[2], remarks: '', rowNum: idx + 1 });
        } else {
          rawPairs.push({ rawName: trimmed, rawPhone: '', remarks: '', rowNum: idx + 1 });
        }
      }
    });
    return { rawPairs, hasHistoryColumns: false };
  }

  // Preview bulk import (pasted text, CSV, or Excel)
  app.post(
    '/api/organiser/events/:id/guests/preview-import',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    async (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }

      const extracted = await extractRawGuestPairsFromRequest(req);
      if (extracted.error) {
        res.status(400).json({ error: extracted.error });
        return;
      }
      const rawPairs = extracted.rawPairs;

      const existingRows = db
        .prepare('SELECT id, name, phone, phone_last10 FROM guests WHERE event_id = ?')
        .all(id) as Array<{
        id: number;
        name: string;
        phone: string;
        phone_last10: string;
      }>;
      const seenKeys = new Map<string, number>();
      const seenLast10Keys = new Map<string, number>();
      for (const g of existingRows) {
        const nameLower = cleanGuestName(g.name).toLowerCase();
        seenKeys.set(`${nameLower}|${g.phone}`, g.id);
        seenLast10Keys.set(`${nameLower}|${g.phone_last10}`, g.id);
      }

      interface PreviewRowItem extends Partial<ParsedHistoryRowFields> {
        rowNum: number;
        name: string;
        phone: string;
        remarks: string;
      }
      interface PreviewDupItem extends PreviewRowItem {
        reason: string;
        existingGuestId?: number;
        hasUpdatableStatuses?: boolean;
      }

      const newRows: PreviewRowItem[] = [];
      const duplicateRows: PreviewDupItem[] = [];
      const invalidRows: Array<{ rowNum: number; rawName: string; rawPhone: string; reason: string }> = [];

      const detectedHistory = {
        hasHistoryColumns: Boolean(extracted.hasHistoryColumns),
        passIdsFound: 0,
        invitesSent: 0,
        saidYes: 0,
        saidNo: 0,
        qrPassesSent: 0,
        remindersSent: 0,
        checkedIn: 0,
      };

      const tallyHistory = (item: ExtractedRawGuestPair) => {
        if (item.passId) detectedHistory.passIdsFound++;
        if (item.inviteSent) detectedHistory.invitesSent++;
        if (item.rsvp === 'yes') detectedHistory.saidYes++;
        if (item.rsvp === 'no') detectedHistory.saidNo++;
        if (item.passSent) detectedHistory.qrPassesSent++;
        if (item.reminderSent) detectedHistory.remindersSent++;
        if (item.checkedIn) detectedHistory.checkedIn++;
      };

      const fileSeenKeys = new Set<string>();
      for (const item of rawPairs) {
        const name = cleanGuestName(item.rawName);
        if (!name) {
          invalidRows.push({
            rowNum: item.rowNum,
            rawName: item.rawName,
            rawPhone: item.rawPhone,
            reason: 'Missing guest name',
          });
          continue;
        }
        const cleaned = cleanPhoneNumber(item.rawPhone);
        if (!cleaned.ok) {
          invalidRows.push({
            rowNum: item.rowNum,
            rawName: name,
            rawPhone: item.rawPhone,
            reason: cleaned.reason || 'Invalid phone number',
          });
          continue;
        }

        const key = `${name.toLowerCase()}|${cleaned.phone}`;
        const last10Key = `${name.toLowerCase()}|${cleaned.last10}`;
        const historyFields: Partial<ParsedHistoryRowFields> = extracted.hasHistoryColumns
          ? {
              hasAnyHistoryColumns: item.hasAnyHistoryColumns,
              passId: item.passId,
              inviteSent: item.inviteSent,
              inviteStatus: item.inviteStatus,
              inviteAt: item.inviteAt,
              rsvp: item.rsvp,
              rsvpAt: item.rsvpAt,
              passSent: item.passSent,
              passStatus: item.passStatus,
              passAt: item.passAt,
              reminderSent: item.reminderSent,
              reminderStatus: item.reminderStatus,
              reminderAt: item.reminderAt,
              checkedIn: item.checkedIn,
              checkedInAt: item.checkedInAt,
              checkedInBy: item.checkedInBy,
            }
          : {};

        const existingGuestId = seenKeys.get(key) ?? seenLast10Keys.get(last10Key);
        if (existingGuestId !== undefined || fileSeenKeys.has(key)) {
          const hasUpdatableStatuses = Boolean(
            existingGuestId !== undefined &&
              (item.passId || item.inviteSent || item.rsvp || item.passSent || item.reminderSent || item.checkedIn),
          );
          if (existingGuestId !== undefined) {
            tallyHistory(item);
          }
          duplicateRows.push({
            rowNum: item.rowNum,
            name,
            phone: cleaned.phone,
            remarks: item.remarks.trim(),
            reason:
              existingGuestId !== undefined
                ? 'Already in event (statuses can be synced)'
                : 'Duplicate row in uploaded file',
            existingGuestId,
            hasUpdatableStatuses,
            ...historyFields,
          });
          continue;
        }

        fileSeenKeys.add(key);
        tallyHistory(item);
        newRows.push({
          rowNum: item.rowNum,
          name,
          phone: cleaned.phone,
          remarks: item.remarks.trim(),
          ...historyFields,
        });
      }

      res.json({
        newRows,
        duplicateRows,
        invalidRows,
        sheetName: extracted.sheetName,
        availableSheets: extracted.availableSheets,
        detectedHistory,
      });
    },
  );

  app.post('/api/organiser/events/:id/guests/commit-import', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const duplicateRows = Array.isArray(req.body?.duplicateRows) ? req.body.duplicateRows : [];
    const invalidRows = Array.isArray(req.body?.invalidRows) ? req.body.invalidRows : [];
    const markAsInvited = req.body?.markAsInvited === true || req.body?.markAsInvited === 'true';
    const applyImportedStatuses = req.body?.applyImportedStatuses !== false && req.body?.applyImportedStatuses !== 'false';
    const updateExisting = req.body?.updateExisting === true || req.body?.updateExisting === 'true';
    const now = nowUtcIso();
    let added = 0;
    let updated = 0;
    const touchedGuestIds: number[] = [];

    if (!secrets.passIdSecret) {
      const needsGeneratedPassId = [...rows, ...(updateExisting ? duplicateRows : [])].some((r: Record<string, unknown>) => {
        const rawPassId = typeof r?.passId === 'string' ? r.passId.trim() : '';
        return !(applyImportedStatuses && rawPassId && /^[A-Za-z0-9_-]{4,32}$/.test(rawPassId));
      });
      if (needsGeneratedPassId) {
        res.status(503).json({
          error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.',
        });
        return;
      }
    }

    const tx = db.transaction(() => {
      const existingRows = db.prepare('SELECT * FROM guests WHERE event_id = ?').all(id) as GuestRow[];
      const existingByKey = new Map<string, GuestRow>();
      const existingByLast10 = new Map<string, GuestRow>();
      const existingPassIds = new Set<string>();
      for (const existing of existingRows) {
        const nameLower = cleanGuestName(existing.name).toLowerCase();
        existingByKey.set(`${nameLower}|${existing.phone}`, existing);
        existingByLast10.set(`${nameLower}|${existing.phone_last10}`, existing);
        existingPassIds.add(existing.pass_id.toLowerCase());
      }

      const insertGuestStmt = db.prepare(
        `INSERT INTO guests
         (event_id, name, phone, phone_last10, pass_id, pass_attempt,
          rsvp, rsvp_at,
          invite_status, invite_at,
          pass_status, pass_at, pass_claimed_for_rsvp_at,
          reminder_status, reminder_at, reminder_count, reminder_1_at,
          checked_in_at, checked_in_by,
          last_result, remarks, needs_sheet_sync, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      );

      const updateGuestStmt = db.prepare(
        `UPDATE guests
         SET pass_id = ?,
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
             remarks = CASE WHEN ? <> '' THEN ? ELSE remarks END,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ? AND event_id = ?`,
      );

      const getByIdStmt = db.prepare('SELECT * FROM guests WHERE id = ?');

      const insertRejectedStmt = db.prepare(
        'INSERT INTO rejected_imports (event_id, raw_name, raw_phone, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      );

      const applyExistingSync = (existing: GuestRow, row: Record<string, unknown>) => {
        if (!applyImportedStatuses) return false;
        const rawPassId = typeof row?.passId === 'string' ? row.passId.trim() : '';
        let nextPassId = existing.pass_id;
        if (
          rawPassId &&
          /^[A-Za-z0-9_-]{4,32}$/.test(rawPassId) &&
          rawPassId.toLowerCase() !== existing.pass_id.toLowerCase() &&
          !existingPassIds.has(rawPassId.toLowerCase())
        ) {
          existingPassIds.delete(existing.pass_id.toLowerCase());
          existingPassIds.add(rawPassId.toLowerCase());
          nextPassId = rawPassId;
        }

        const rsvp = row?.rsvp === 'yes' || row?.rsvp === 'no' ? row.rsvp : '';
        const rsvpAt = typeof row?.rsvpAt === 'string' && row.rsvpAt ? row.rsvpAt : null;
        const passSent = Boolean(row?.passSent);
        const passStatusRaw = typeof row?.passStatus === 'string' ? row.passStatus : 'not_sent';
        const passAt = typeof row?.passAt === 'string' && row.passAt ? row.passAt : null;
        const reminderSent = Boolean(row?.reminderSent);
        const reminderStatusRaw = typeof row?.reminderStatus === 'string' ? row.reminderStatus : 'not_sent';
        const reminderAt = typeof row?.reminderAt === 'string' && row.reminderAt ? row.reminderAt : null;
        const checkedIn = Boolean(row?.checkedIn);
        const checkedInAt = typeof row?.checkedInAt === 'string' && row.checkedInAt ? row.checkedInAt : null;
        const checkedInBy = typeof row?.checkedInBy === 'string' && row.checkedInBy ? row.checkedInBy : null;
        const inviteSent = Boolean(
          row?.inviteSent || markAsInvited || rsvp || passSent || reminderSent || checkedIn,
        );
        const inviteStatusRaw =
          typeof row?.inviteStatus === 'string' && statusRank(row.inviteStatus) >= 2
            ? row.inviteStatus
            : inviteSent
              ? 'sent'
              : 'not_invited';
        const inviteAt = typeof row?.inviteAt === 'string' && row.inviteAt ? row.inviteAt : null;

        let nextInviteStatus = existing.invite_status;
        let nextInviteAt = existing.invite_at;
        if (inviteSent) {
          const incomingAt = inviteAt ?? existing.invite_at ?? now;
          nextInviteStatus =
            statusRank(inviteStatusRaw) > statusRank(existing.invite_status)
              ? inviteStatusRaw
              : statusRank(existing.invite_status) >= 2
                ? existing.invite_status
                : inviteStatusRaw;
          nextInviteAt = pickNewerIso(existing.invite_at, incomingAt);
        }

        let nextRsvp = existing.rsvp;
        let nextRsvpAt = existing.rsvp_at;
        if (rsvp) {
          if (!existing.rsvp) {
            nextRsvp = rsvp;
            nextRsvpAt = rsvpAt ?? existing.rsvp_at;
          } else if (isStrictlyNewerIso(rsvpAt, existing.rsvp_at)) {
            nextRsvp = rsvp;
            nextRsvpAt = rsvpAt;
          } else if (!existing.rsvp_at && rsvpAt && existing.rsvp === rsvp) {
            nextRsvpAt = rsvpAt;
          }
        }

        let nextPassStatus = existing.pass_status;
        let nextPassAt = existing.pass_at;
        let nextPassClaimedAt = existing.pass_claimed_for_rsvp_at;
        if (passSent) {
          const incomingAt = passAt ?? existing.pass_at ?? now;
          nextPassStatus =
            statusRank(passStatusRaw) > statusRank(existing.pass_status)
              ? passStatusRaw
              : statusRank(existing.pass_status) >= 2
                ? existing.pass_status
                : passStatusRaw;
          nextPassAt = pickNewerIso(existing.pass_at, incomingAt);
        }
        if (nextRsvp === 'yes' && statusRank(nextPassStatus) >= 2 && !nextPassClaimedAt) {
          nextPassClaimedAt = nextRsvpAt ?? nextPassAt ?? now;
        }

        let nextReminderStatus = existing.reminder_status;
        let nextReminderAt = existing.reminder_at;
        let nextReminderCount = existing.reminder_count || 0;
        let nextReminder1At = existing.reminder_1_at;
        if (reminderSent) {
          const incomingAt = reminderAt ?? existing.reminder_at ?? now;
          nextReminderStatus =
            statusRank(reminderStatusRaw) > statusRank(existing.reminder_status)
              ? reminderStatusRaw
              : statusRank(existing.reminder_status) >= 2
                ? existing.reminder_status
                : reminderStatusRaw;
          nextReminderAt = pickNewerIso(existing.reminder_at, incomingAt);
          nextReminderCount = Math.max(nextReminderCount, 1);
          nextReminder1At = existing.reminder_1_at
            ? pickNewerIso(existing.reminder_1_at, reminderAt)
            : (reminderAt ?? nextReminderAt ?? now);
        }

        let nextCheckedInAt = existing.checked_in_at;
        let nextCheckedInBy = existing.checked_in_by;
        if (checkedIn) {
          if (!existing.checked_in_at) {
            nextCheckedInAt = checkedInAt ?? now;
            nextCheckedInBy = checkedInBy;
          } else if (isStrictlyNewerIso(checkedInAt, existing.checked_in_at)) {
            nextCheckedInAt = checkedInAt;
            nextCheckedInBy = checkedInBy || existing.checked_in_by;
          } else if (!existing.checked_in_by && checkedInBy) {
            nextCheckedInBy = checkedInBy;
          }
        }

        const remarks = String(row?.remarks ?? '').trim();
        const changed =
          nextPassId !== existing.pass_id ||
          nextRsvp !== existing.rsvp ||
          nextRsvpAt !== existing.rsvp_at ||
          nextInviteStatus !== existing.invite_status ||
          nextInviteAt !== existing.invite_at ||
          nextPassStatus !== existing.pass_status ||
          nextPassAt !== existing.pass_at ||
          nextPassClaimedAt !== existing.pass_claimed_for_rsvp_at ||
          nextReminderStatus !== existing.reminder_status ||
          nextReminderAt !== existing.reminder_at ||
          nextReminderCount !== (existing.reminder_count || 0) ||
          nextCheckedInAt !== existing.checked_in_at ||
          (remarks && remarks !== existing.remarks);

        if (!changed) return false;

        updateGuestStmt.run(
          nextPassId,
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
          remarks,
          remarks,
          now,
          existing.id,
          id,
        );

        const refreshed = getByIdStmt.get(existing.id) as GuestRow;
        const nameLower = cleanGuestName(refreshed.name).toLowerCase();
        existingByKey.set(`${nameLower}|${refreshed.phone}`, refreshed);
        existingByLast10.set(`${nameLower}|${refreshed.phone_last10}`, refreshed);
        touchedGuestIds.push(refreshed.id);
        updated++;
        return true;
      };

      const processRow = (rawRow: unknown) => {
        const row = (rawRow && typeof rawRow === 'object' ? rawRow : {}) as Record<string, unknown>;
        const name = cleanGuestName(String(row?.name ?? ''));
        const cleaned = cleanPhoneNumber(String(row?.phone ?? ''));
        if (!name || !cleaned.ok) return;

        const key = `${name.toLowerCase()}|${cleaned.phone}`;
        const last10Key = `${name.toLowerCase()}|${cleaned.last10}`;
        const existing = existingByKey.get(key) ?? existingByLast10.get(last10Key);
        if (existing) {
          if (updateExisting) {
            applyExistingSync(existing, row);
          }
          return;
        }

        const rawPassId = typeof row?.passId === 'string' ? row.passId.trim() : '';
        let passId = '';
        let attempt = 0;
        if (
          applyImportedStatuses &&
          rawPassId &&
          /^[A-Za-z0-9_-]{4,32}$/.test(rawPassId) &&
          !existingPassIds.has(rawPassId.toLowerCase())
        ) {
          passId = rawPassId;
        } else {
          for (let a = 0; a < 50; a++) {
            const candidate = computePassId(secrets.passIdSecret, ev.pass_prefix, name, cleaned.phone, a);
            if (!existingPassIds.has(candidate.toLowerCase())) {
              passId = candidate;
              attempt = a;
              break;
            }
          }
        }
        if (!passId) {
          throw new Error('Could not allocate unique Pass ID after 50 attempts.');
        }

        const rsvp = applyImportedStatuses && (row?.rsvp === 'yes' || row?.rsvp === 'no') ? row.rsvp : '';
        const rsvpAt =
          applyImportedStatuses && rsvp && typeof row?.rsvpAt === 'string' && row.rsvpAt ? row.rsvpAt : null;
        const passSent = applyImportedStatuses && Boolean(row?.passSent);
        const passStatus =
          passSent && typeof row?.passStatus === 'string' && statusRank(row.passStatus) >= 2
            ? row.passStatus
            : passSent
              ? 'sent'
              : 'not_sent';
        const passAt = passSent ? (typeof row?.passAt === 'string' && row.passAt ? row.passAt : now) : null;
        const passClaimedForRsvpAt = rsvp === 'yes' && passSent ? (rsvpAt ?? passAt ?? now) : null;
        const reminderSent = applyImportedStatuses && Boolean(row?.reminderSent);
        const reminderStatus =
          reminderSent && typeof row?.reminderStatus === 'string' && statusRank(row.reminderStatus) >= 2
            ? row.reminderStatus
            : reminderSent
              ? 'sent'
              : 'not_sent';
        const reminderAt = reminderSent
          ? typeof row?.reminderAt === 'string' && row.reminderAt
            ? row.reminderAt
            : now
          : null;
        const reminderCount = reminderSent ? 1 : 0;
        const reminder1At = reminderAt;
        const checkedIn = applyImportedStatuses && Boolean(row?.checkedIn);
        const checkedInAt = checkedIn
          ? typeof row?.checkedInAt === 'string' && row.checkedInAt
            ? row.checkedInAt
            : now
          : null;
        const checkedInBy =
          checkedIn && typeof row?.checkedInBy === 'string' && row.checkedInBy ? row.checkedInBy : null;

        const inviteSent = Boolean(
          markAsInvited ||
            (applyImportedStatuses && (row?.inviteSent || rsvp || passSent || reminderSent || checkedIn)),
        );
        const inviteStatus =
          inviteSent &&
          applyImportedStatuses &&
          typeof row?.inviteStatus === 'string' &&
          statusRank(row.inviteStatus) >= 2
            ? row.inviteStatus
            : inviteSent
              ? 'sent'
              : 'not_invited';
        const inviteAt = inviteSent
          ? applyImportedStatuses && typeof row?.inviteAt === 'string' && row.inviteAt
            ? row.inviteAt
            : now
          : null;

        const lastResult = passSent
          ? 'Imported with QR pass history'
          : markAsInvited
            ? 'Marked as already invited on import (history only)'
            : inviteSent
              ? 'Imported with invite history'
              : '';

        existingPassIds.add(passId.toLowerCase());
        const info = insertGuestStmt.run(
          id,
          name,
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
          reminderCount,
          reminder1At,
          checkedInAt,
          checkedInBy,
          lastResult,
          String(row?.remarks ?? '').trim(),
          now,
          now,
        );
        const created = getByIdStmt.get(Number(info.lastInsertRowid)) as GuestRow;
        existingByKey.set(key, created);
        existingByLast10.set(last10Key, created);
        touchedGuestIds.push(created.id);
        added++;
      };

      for (const row of rows) {
        processRow(row);
      }
      if (updateExisting) {
        for (const dup of duplicateRows) {
          processRow(dup);
        }
      }

      for (const inv of invalidRows) {
        insertRejectedStmt.run(
          id,
          String(inv?.rawName ?? '(blank)').slice(0, 120),
          String(inv?.rawPhone ?? '(blank)').slice(0, 40),
          String(inv?.reason ?? 'Invalid row').slice(0, 200),
          now,
        );
      }
    });

    tx();
    for (const gid of touchedGuestIds) {
      enqueueSheetWrite(db, id, gid, 'guest_imported');
    }
    logActivity(
      db,
      id,
      req.organiser!.email,
      'guests_imported',
      `Imported ${added} guest(s)${updated > 0 ? `, updated ${updated} existing guest(s)` : ''}${markAsInvited ? ' (marked already invited; history only)' : ''}; ${invalidRows.length} rejected row(s) recorded.`,
    );
    scheduleImmediateSheetSync(db, id, secrets.passIdSecret);
    res.json({
      added,
      updated,
      rejectedRecorded: invalidRows.length,
      markAsInvited,
      counts: computeEventGuestCounts(id),
    });
  });

  // One-time (and idempotent re-runnable) history-only import from previous tool CSV or Excel
  app.post(
    '/api/organiser/events/:id/guests/import-previous',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    async (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }

      let csvText = '';
      let sheetName: string | undefined;
      let availableSheets: string[] | undefined;
      const preferredSheetName = typeof req.body?.sheetName === 'string' ? req.body.sheetName.trim() : '';

      if (req.file?.buffer) {
        const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
        if (ext === 'xlsx' || ext === 'xls') {
          try {
            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(req.file.buffer as unknown as ArrayBuffer);
            const extracted = extractBestWorksheetFromWorkbook(workbook, preferredSheetName || undefined);
            csvText = extracted.csvText;
            sheetName = extracted.sheetName;
            availableSheets = extracted.availableSheets;
          } catch (err) {
            res.status(400).json({
              error: err instanceof Error ? `Unable to read Excel file: ${err.message}` : 'Unable to read Excel file.',
            });
            return;
          }
        } else {
          csvText = req.file.buffer.toString('utf8');
        }
      } else {
        csvText = String(req.body?.csvText ?? req.body?.text ?? '');
      }

      if (!csvText.trim()) {
        res.status(400).json({ error: 'Please upload a CSV / Excel file or paste the CSV contents.' });
        return;
      }

      const secretOverride = typeof req.body?.passIdSecret === 'string' ? req.body.passIdSecret.trim() : '';
      const effectivePassIdSecret = secretOverride || secrets.passIdSecret;
      if (!effectivePassIdSecret) {
        res.status(503).json({
          error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.',
        });
        return;
      }
      const assumeAllInvited = req.body?.assumeAllInvited === true || req.body?.assumeAllInvited === 'true';

      try {
        const summary = importPreviousToolCsv(db, ev, csvText, {
          passIdSecret: effectivePassIdSecret,
          actor: req.organiser!.email,
          assumeAllInvited,
        });
        const eventCounts = computeEventGuestCounts(id);
        scheduleImmediateSheetSync(db, id, secrets.passIdSecret);
        res.json({
          ok: true,
          eventName: ev.name,
          eventSlug: ev.slug,
          sheetName,
          availableSheets,
          passIdSecretSource: secretOverride ? 'custom' : 'env',
          summary,
          eventCounts,
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to import file from previous tool.',
        });
      }
    },
  );

  // History-only: mark guests as already invited (never sends WhatsApp messages)
  app.post('/api/organiser/events/:id/guests/mark-invited', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const id = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const scope = req.body?.scope === 'selected' ? 'selected' : 'all_unreceived';
    const guestIds: number[] = Array.isArray(req.body?.guestIds)
      ? Array.from(new Set(req.body.guestIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)))
      : [];

    if (scope === 'selected' && guestIds.length === 0) {
      res.status(400).json({ error: 'Please select at least one guest to mark as invited.' });
      return;
    }

    const now = nowUtcIso();
    let updatedCount = 0;

    const tx = db.transaction(() => {
      if (scope === 'selected') {
        const placeholders = guestIds.map(() => '?').join(',');
        const info = db
          .prepare(
            `UPDATE guests
             SET invite_status = 'sent',
                 invite_at = COALESCE(invite_at, ?),
                 last_error = CASE WHEN invite_status = 'failed' THEN '' ELSE last_error END,
                 last_result = 'Marked as already invited from previous tool / history',
                 needs_sheet_sync = 1,
                 updated_at = ?
             WHERE event_id = ?
               AND id IN (${placeholders})
               AND invite_status IN ('not_invited', 'failed')`,
          )
          .run(now, now, id, ...guestIds);
        updatedCount = info.changes;
      } else {
        const info = db
          .prepare(
            `UPDATE guests
             SET invite_status = 'sent',
                 invite_at = COALESCE(invite_at, ?),
                 last_error = CASE WHEN invite_status = 'failed' THEN '' ELSE last_error END,
                 last_result = 'Marked as already invited from previous tool / history',
                 needs_sheet_sync = 1,
                 updated_at = ?
             WHERE event_id = ?
               AND invite_status IN ('not_invited', 'failed')`,
          )
          .run(now, now, id);
        updatedCount = info.changes;
      }
    });
    tx();

    logActivity(
      db,
      id,
      req.organiser!.email,
      'marked_invited_history',
      `Marked ${updatedCount} guest(s) as already invited (history only; zero WhatsApp messages sent).`,
    );
    scheduleImmediateSheetSync(db, id, secrets.passIdSecret);

    res.json({
      ok: true,
      updatedCount,
      counts: computeEventGuestCounts(id),
    });
  });

  // Edit guest (recomputes Pass ID if name or phone changes; optional immediate re-send)
  app.patch('/api/organiser/events/:id/guests/:guestId', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.params.guestId);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
      | GuestRow
      | undefined;

    if (!ev || !guest) {
      res.status(404).json({ error: 'Guest not found.' });
      return;
    }

    const nextName = req.body?.name != null ? cleanGuestName(req.body.name) : guest.name;
    const rawPhone = req.body?.phone != null ? String(req.body.phone) : guest.phone;
    const nextRemarks = req.body?.remarks != null ? String(req.body.remarks).trim() : guest.remarks;
    const sendNewPassNow = Boolean(req.body?.sendNewPassNow);

    if (!nextName) {
      res.status(400).json({ error: 'Guest name cannot be blank.' });
      return;
    }

    const cleaned = cleanPhoneNumber(rawPhone);
    if (!cleaned.ok) {
      res.status(400).json({ error: cleaned.reason });
      return;
    }

    const dup = db
      .prepare('SELECT id FROM guests WHERE event_id = ? AND phone = ? AND LOWER(name) = LOWER(?) AND id != ?')
      .get(eventId, cleaned.phone, nextName, guestId);
    if (dup) {
      res.status(409).json({ error: 'Another guest with this exact name and phone already exists in this event.' });
      return;
    }

    const identityChanged = nextName.toLowerCase() !== guest.name.toLowerCase() || cleaned.phone !== guest.phone;
    let nextPassId = guest.pass_id;
    let nextAttempt = guest.pass_attempt;

    // A guest who already holds a pass keeps the same Pass ID, so the pass in their phone still opens the door
    const passAlreadyOut = Boolean(guest.pass_at) || ['sent', 'delivered', 'read'].includes(String(guest.pass_status || ''));
    if (identityChanged && !passAlreadyOut) {
      if (!secrets.passIdSecret) {
        res.status(503).json({
          error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.',
        });
        return;
      }
      const alloc = generateUniquePassIdForEvent(
        db,
        secrets.passIdSecret,
        eventId,
        ev.pass_prefix,
        nextName,
        cleaned.phone,
        guestId,
      );
      nextPassId = alloc.passId;
      nextAttempt = alloc.attempt;
    }

    const now = nowUtcIso();
    db.prepare(
      `UPDATE guests
       SET name = ?, phone = ?, phone_last10 = ?, pass_id = ?, pass_attempt = ?, remarks = ?, needs_sheet_sync = 1, updated_at = ?
       WHERE id = ?`,
    ).run(nextName, cleaned.phone, cleaned.last10, nextPassId, nextAttempt, nextRemarks, now, guestId);

    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'guest_edited',
      identityChanged
        ? `Edited "${guest.name}" -> "${nextName}" (${cleaned.phone}); ${nextPassId !== guest.pass_id ? `Pass ID updated to ${nextPassId}` : `Pass ID kept as ${nextPassId} because the pass was already sent`}.`
        : `Updated details for "${nextName}".`,
    );

    let passResendResult: { ok: boolean; error?: string } | null = null;
    if (sendNewPassNow) {
      const updatedGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      passResendResult = await sendPassToGuest(db, ev, updatedGuest, baseUrl, {
        isAutomaticYes: false,
        actor: req.organiser!.email,
      });
    }

    const finalGuest = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
    scheduleImmediateSheetSync(db, eventId, secrets.passIdSecret, guestId, 'guest_edited');
    res.json({
      guest: serializeGuest(finalGuest),
      passIdChanged: nextPassId !== guest.pass_id,
      passResendResult,
    });
  });

  app.delete('/api/organiser/events/:id/guests', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const ev = db.prepare('SELECT id, name FROM events WHERE id = ?').get(eventId) as
      | { id: number; name: string }
      | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const now = nowUtcIso();
    let deletedCount = 0;
    let stoppedBatches = 0;

    db.transaction(() => {
      db.prepare(
        `INSERT INTO deleted_guests (event_id, name_lower, phone_last10, pass_id, deleted_at)
         SELECT event_id, LOWER(TRIM(name)), phone_last10, pass_id, ?
         FROM guests
         WHERE event_id = ?
         ON CONFLICT(event_id, name_lower, phone_last10) DO UPDATE SET
           pass_id = excluded.pass_id,
           deleted_at = excluded.deleted_at`,
      ).run(now, eventId);

      const delInfo = db.prepare('DELETE FROM guests WHERE event_id = ?').run(eventId);
      deletedCount = delInfo.changes;

      const batchInfo = db
        .prepare(
          "UPDATE send_batches SET status = 'stopped', updated_at = ? WHERE event_id = ? AND status IN ('running', 'paused_cap')",
        )
        .run(now, eventId);
      stoppedBatches = batchInfo.changes;

      db.prepare('UPDATE events SET updated_at = ? WHERE id = ?').run(now, eventId);
    })();

    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'all_guests_deleted',
      `Deleted all ${deletedCount} guest(s) from "${ev.name}"${stoppedBatches > 0 ? ` and stopped ${stoppedBatches} active batch(es)` : ''}.`,
    );

    res.json({
      ok: true,
      deletedCount,
      stoppedBatches,
      counts: computeEventGuestCounts(eventId),
    });
  });

  app.delete('/api/organiser/events/:id/guests/:guestId', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.params.guestId);
    const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
      | GuestRow
      | undefined;
    if (!guest) {
      res.status(404).json({ error: 'Guest not found.' });
      return;
    }

    db.transaction(() => {
      rememberDeletedGuest(db, eventId, guest);
      db.prepare('DELETE FROM guests WHERE id = ? AND event_id = ?').run(guestId, eventId);
    })();
    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'guest_deleted',
      `Deleted guest "${guest.name}" (${guest.phone}, Pass ID ${guest.pass_id}).`,
    );
    res.json({ ok: true });
  });

  app.post('/api/organiser/events/:id/guests/:guestId/undo-checkin', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.params.guestId);
    const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
      | GuestRow
      | undefined;
    if (!guest) {
      res.status(404).json({ error: 'Guest not found.' });
      return;
    }

    db.prepare(
      "UPDATE guests SET checked_in_at = NULL, checked_in_by = NULL, checkin_msg_status = 'not_sent', needs_sheet_sync = 1, updated_at = ? WHERE id = ?",
    ).run(nowUtcIso(), guestId);
    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'checkin_undone',
      `Undid check-in for "${guest.name}" (was checked in by ${guest.checked_in_by || 'staff'}).`,
    );
    const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
    scheduleImmediateSheetSync(db, eventId, secrets.passIdSecret, guestId, 'checkin_undone');
    res.json({ guest: serializeGuest(updated) });
  });

  app.post('/api/organiser/events/:id/guests/:guestId/checkin', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.params.guestId);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const staffName = String(req.body?.checkedInBy ?? '').trim() || `Organiser (${req.organiser!.email})`;
    const outcome = performAtomicCheckIn(db, eventId, { guestId }, staffName);
    if (outcome.outcome === 'invalid') {
      res.status(404).json({ error: 'Guest not found.' });
      return;
    }
    if (outcome.outcome === 'event_closed') {
      res.status(409).json({ error: 'This event is closed. Check-in is locked.' });
      return;
    }

    if (outcome.outcome === 'welcome') {
      logActivity(
        db,
        eventId,
        req.organiser!.email,
        'manual_checkin',
        `Manually checked in "${outcome.name}" (${outcome.passId}).`,
      );
      autoCheckinMessage(ev, outcome.guestId, outcome.name, getPublicBaseUrl(`${req.protocol}://${req.get('host')}`));

      scheduleImmediateSheetSync(db, eventId, secrets.passIdSecret, outcome.guestId, 'manual_checkin');
    }

    const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
    res.json({
      outcome: outcome.outcome,
      guest: serializeGuest(updated),
    });
  });

  // Manual single guest send (invite / pass / reminder_1..3 / checkin_msg / thankyou)
  app.post('/api/organiser/events/:id/guests/:guestId/send', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.params.guestId);
    const kind = String(req.body?.kind ?? '');
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
      | GuestRow
      | undefined;

    if (!ev || !guest) {
      res.status(404).json({ error: 'Guest or event not found.' });
      return;
    }

    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    let result: { ok: boolean; error?: string };
    if (kind === 'invite') {
      result = await sendInviteToGuest(db, ev, guest, baseUrl, { actor: req.organiser!.email });
    } else if (kind === 'pass') {
      result = await sendPassToGuest(db, ev, guest, baseUrl, {
        isAutomaticYes: false,
        actor: req.organiser!.email,
      });
    } else if (kind === 'reminder' || kind === 'reminder_1') {
      result = await sendReminderToGuest(db, ev, guest, baseUrl, 1);
    } else if (kind === 'reminder_2') {
      result = await sendReminderToGuest(db, ev, guest, baseUrl, 2);
    } else if (kind === 'reminder_3') {
      result = await sendReminderToGuest(db, ev, guest, baseUrl, 3);
    } else if (kind === 'reminder_4') {
      // Reminder + QR to this one guest. Pressed by hand, so it may be sent again to a guest who already has it.
      if (!getEventExtras(db, ev.slug).reminder4Template) {
        res.status(400).json({ error: 'Reminder + QR template name is empty. Type it and press Save first.' });
        return;
      }
      result = await sendReminderToGuest(db, ev, guest, baseUrl, 4);
    } else if (kind === 'checkin_msg') {
      result = await sendCheckinMessageToGuest(db, ev, guest, baseUrl);
    } else if (kind === 'thankyou') {
      result = await sendThankyouToGuest(db, ev, guest, baseUrl);
    } else {
      res.status(400).json({ error: 'Invalid send kind.' });
      return;
    }

    logActivity(
      db,
      eventId,
      req.organiser!.email,
      `manual_send_${kind}`,
      `Manual ${kind} for "${guest.name}": ${result.ok ? 'succeeded' : result.error}`,
    );
    const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
    res.json({
      ok: result.ok,
      error: result.error,
      guest: serializeGuest(updated, getSingleGuestDeliveryMeta(db, guestId)),
    });
  });

  // Manual "Mark as Yes and send QR" on guest row (uses shared RSVP -> Pass code path)
  app.post(
    '/api/organiser/events/:id/guests/:guestId/mark-yes-send-qr',
    requireOrganiser,
    requireEditorRole,
    async (req: OrganiserRequest, res: Response) => {
      const eventId = Number(req.params.id);
      const guestId = Number(req.params.guestId);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
      const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
        | GuestRow
        | undefined;

      if (!ev || !guest) {
        res.status(404).json({ error: 'Guest or event not found.' });
        return;
      }

      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      const outcome = await applyGuestRsvpDecision(db, ev, guest, 'yes', baseUrl, {
        actor: req.organiser!.email,
        sourceLabel: 'Manual "Mark as Yes & send QR"',
        ignoreQrOnYesSetting: true,
      });

      const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
      res.json({
        ok: outcome.passOk || !outcome.passClaimed,
        outcome,
        guest: serializeGuest(updated, getSingleGuestDeliveryMeta(db, guestId)),
      });
    },
  );

  // Webhook Status Panel (never exposes raw webhook token)
  app.get('/api/organiser/events/:id/webhook-status', requireOrganiser, (_req: OrganiserRequest, res: Response) => {
    const { startIso, endIso } = getIstDayUtcBounds();
    const totalCalls = (db.prepare('SELECT COUNT(*) AS cnt FROM webhook_events').get() as { cnt: number }).cnt;
    const countToday = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM webhook_events WHERE created_at >= ? AND created_at < ?')
        .get(startIso, endIso) as { cnt: number }
    ).cnt;
    const latest = db
      .prepare('SELECT created_at FROM webhook_events ORDER BY id DESC LIMIT 1')
      .get() as { created_at: string } | undefined;

    const rows = db
      .prepare(
        `SELECT id, created_at, sender_last4, reply_text, matched_guest, action_taken, note, status
         FROM webhook_events
         ORDER BY id DESC
         LIMIT 20`,
      )
      .all() as Array<{
      id: number;
      created_at: string;
      sender_last4: string;
      reply_text: string;
      matched_guest: string;
      action_taken: string;
      note: string;
      status: string;
    }>;

    res.json({
      lastCallIst: latest?.created_at ? formatIst(latest.created_at) : '',
      countToday,
      totalCalls,
      calls: rows.map((r) => ({
        id: r.id,
        createdIst: formatIst(r.created_at),
        senderLast4: r.sender_last4 || '—',
        replyText: r.reply_text || '—',
        matchedGuest: r.matched_guest || 'no match',
        actionTaken: r.action_taken || r.note || r.status,
        status: r.status,
      })),
    });
  });

  // Organiser "Simulate a reply" tool (uses the exact same RSVP -> Pass handler as webhook)
  app.post('/api/organiser/events/:id/simulate-reply', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guestId = Number(req.body?.guestId ?? 0);
    const intent = req.body?.intent === 'no' ? 'no' : req.body?.intent === 'yes' ? 'yes' : null;

    if (!intent || !guestId) {
      res.status(400).json({ error: 'Please select a guest and Yes or No.' });
      return;
    }

    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
      | GuestRow
      | undefined;

    if (!ev || !guest) {
      res.status(404).json({ error: 'Guest or event not found.' });
      return;
    }

    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    const outcome = await applyGuestRsvpDecision(db, ev, guest, intent, baseUrl, {
      actor: req.organiser!.email,
      sourceLabel: 'Simulate reply',
      ignoreQrOnYesSetting: true,
    });

    const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
    res.json({
      ok: intent === 'no' || outcome.passOk || !outcome.passClaimed,
      outcome,
      guest: serializeGuest(updated, getSingleGuestDeliveryMeta(db, guestId)),
    });
  });

  // Organiser "Send a test call to my own webhook" tool
  app.post(
    '/api/organiser/events/:id/test-webhook-call',
    requireOrganiser,
    requireEditorRole,
    async (req: OrganiserRequest, res: Response) => {
      if (!secrets.webhookToken) {
        res.status(503).json({
          error: 'Configuration error: WEBHOOK_TOKEN is missing from server environment settings.',
        });
        return;
      }
      const eventId = Number(req.params.id);
      const guestId = Number(req.body?.guestId ?? 0);
      const intent = req.body?.intent === 'no' ? 'no' : req.body?.intent === 'yes' ? 'yes' : null;

      if (!intent || !guestId) {
        res.status(400).json({ error: 'Please select a guest and Yes or No.' });
        return;
      }

      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
      const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND event_id = ?').get(guestId, eventId) as
        | GuestRow
        | undefined;

      if (!ev || !guest) {
        res.status(404).json({ error: 'Guest or event not found.' });
        return;
      }

      let phrase = intent === 'yes' ? 'Yes' : 'No';
      try {
        const list = JSON.parse(intent === 'yes' ? ev.yes_phrases_json : ev.no_phrases_json) as string[];
        if (Array.isArray(list) && list[0]) phrase = String(list[0]);
      } catch {
        // default phrase
      }

      const samplePayload = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: `sim_${Date.now()}`,
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  contacts: [{ wa_id: guest.phone, profile: { name: guest.name } }],
                  messages: [
                    {
                      id: `wamid.sim_${crypto.randomUUID()}`,
                      from: guest.phone,
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: 'button',
                      button: {
                        text: phrase,
                        payload: phrase,
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };

      const expectedHash = computeWebhookEventHash(samplePayload);
      const localPort = secrets.localPort ?? Number(process.env['PORT'] || 3000);
      const loopbackUrl = `http://127.0.0.1:${localPort}/webhook/tubelight/${secrets.webhookToken}`;

      try {
        const postRes = await fetch(loopbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(samplePayload),
          signal: AbortSignal.timeout(8000),
        });
        if (!postRes.ok) {
          res.status(502).json({ error: `Own webhook returned HTTP ${postRes.status}.` });
          return;
        }
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : 'Unable to call own webhook';
        const safeErr = rawErr.split(secrets.webhookToken).join('[redacted]');
        res.status(502).json({ error: safeErr });
        return;
      }

      // Wait briefly for setImmediate(processWebhookEvent) to finish so UI gets fresh status
      let whRow:
        | { status: string; note: string; action_taken: string }
        | undefined;
      for (let i = 0; i < 25; i++) {
        whRow = db
          .prepare('SELECT status, note, action_taken FROM webhook_events WHERE event_hash = ?')
          .get(expectedHash) as { status: string; note: string; action_taken: string } | undefined;
        if (whRow && whRow.status !== 'received') break;
        await new Promise((r) => setTimeout(r, 120));
      }

      const updated = db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as GuestRow;
      const statusWarning =
        ev.status !== 'live'
          ? ` (Note: event status is "${ev.status}", so real webhooks ignore it until set to "live".)`
          : '';

      res.json({
        ok: true,
        message: `${whRow?.action_taken || whRow?.note || 'Webhook test call processed.'}${statusWarning}`,
        guest: serializeGuest(updated, getSingleGuestDeliveryMeta(db, guestId)),
      });
    },
  );

  // Send a test template to a test phone number
  app.post('/api/organiser/events/:id/test-template', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const kind = String(req.body?.kind ?? '');
    const cleaned = cleanPhoneNumber(String(req.body?.phone ?? ''));
    const sampleName = cleanGuestName(req.body?.sampleName || 'Dr. Ananya Deshmukh');

    if (!cleaned.ok) {
      res.status(400).json({ error: cleaned.reason });
      return;
    }

    const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
    let templateName = ev.template_invite;
    let templateLanguage = String(req.body?.templateLanguage ?? ev.template_language ?? 'en').trim() || 'en';
    let bodyVarsMode = normalizeBodyVars(ev.template_invite_body_vars, 'none');
    let headerUrl: string | undefined = buildEventInviteImageUrl(baseUrl, ev);
    const personalNote = typeof req.body?.personalNote === 'string' ? req.body.personalNote.trim() : undefined;

    const anyGuest = db.prepare('SELECT * FROM guests WHERE event_id = ? LIMIT 1').get(eventId) as GuestRow | undefined;
    const samplePassUrl = anyGuest
      ? buildGuestPassImageUrl(baseUrl, anyGuest.pass_id, ev.id)
      : `${baseUrl}/api/public/events/${encodeURIComponent(ev.slug)}/invite-image.png`;

    if (kind === 'invite_personal') {
      const regularInviteLower = (ev.template_invite || '').trim().toLowerCase();
      const savedPersonal = (ev.template_invite_personal || '').trim();
      const safeSavedPersonal =
        savedPersonal && savedPersonal.toLowerCase() !== regularInviteLower ? savedPersonal : '';
      templateName =
        req.body?.templateName !== undefined ? String(req.body.templateName ?? '').trim() : safeSavedPersonal;
      if (regularInviteLower && templateName.toLowerCase() === regularInviteLower && req.body?.confirmRegularTemplate === false) {
        res.status(400).json({
          error: `Template "${templateName}" is your regular common Event Invite template. Choose your personalised Tubelight template instead (or tick the confirmation box if you intentionally want to test the common template).`,
        });
        return;
      }
      const personalFallbackVars =
        templateName.toLowerCase() === regularInviteLower
          ? normalizeBodyVars(ev.template_invite_body_vars, 'none')
          : normalizeBodyVars(ev.template_invite_personal_body_vars, 'guest_name');
      bodyVarsMode = normalizeBodyVars(req.body?.bodyVarsMode, personalFallbackVars);
      const headerMode = normalizePersonalHeaderMode(req.body?.headerMode);
      if (headerMode === 'no_image') {
        if (ev.practice_mode !== 1 && (await templateNeedsHeaderImage(db, templateName, templateLanguage))) {
          res.status(400).json({ error: HEADER_IMAGE_REQUIRED_MESSAGE });
          return;
        }
        headerUrl = undefined;
      } else if (headerMode === 'custom_upload') {
        if (!ev.personal_invite_image_blob || ev.personal_invite_image_blob.length === 0) {
          res.status(400).json({ error: 'Upload a personalised image first, or switch header image mode.' });
          return;
        }
        headerUrl = buildPersonalInviteImageUrl(baseUrl, ev);
      } else if (headerMode === 'guest_qr_pass') {
        headerUrl = samplePassUrl;
      } else if (headerMode === 'custom_url') {
        const rawUrl = typeof req.body?.customHeaderImageUrl === 'string' ? req.body.customHeaderImageUrl.trim() : '';
        if (!/^https?:\/\//i.test(rawUrl)) {
          res.status(400).json({ error: 'Custom header image link must start with http:// or https://.' });
          return;
        }
        headerUrl = rawUrl;
      } else {
        headerUrl = buildEventInviteImageUrl(baseUrl, ev);
      }
    } else if (kind === 'pass') {
      templateName = ev.template_pass;
      bodyVarsMode = normalizeBodyVars(ev.template_pass_body_vars, 'guest_name');
      headerUrl = samplePassUrl;
    } else if (kind === 'reminder' || kind === 'reminder_1') {
      templateName = ev.template_reminder;
      bodyVarsMode = normalizeBodyVars(ev.template_reminder_body_vars, 'guest_name');
      headerUrl = buildReminderPhotoUrl(db, baseUrl, ev, 1) || undefined;
    } else if (kind === 'reminder_2') {
      templateName = (ev.template_reminder_2 || '').trim() || ev.template_reminder;
      bodyVarsMode = normalizeBodyVars(
        (ev.template_reminder_2 || '').trim() ? ev.template_reminder_2_body_vars : ev.template_reminder_body_vars,
        'guest_name',
      );
      headerUrl = buildReminderPhotoUrl(db, baseUrl, ev, 2) || undefined;
    } else if (kind === 'reminder_3') {
      templateName = (ev.template_reminder_3 || '').trim() || ev.template_reminder;
      bodyVarsMode = normalizeBodyVars(
        (ev.template_reminder_3 || '').trim() ? ev.template_reminder_3_body_vars : ev.template_reminder_body_vars,
        'guest_name',
      );
      headerUrl = buildReminderPhotoUrl(db, baseUrl, ev, 3) || undefined;
    } else if (kind === 'checkin_msg') {
      templateName = (ev.template_checkin || '').trim();
      bodyVarsMode = normalizeBodyVars(ev.template_checkin_body_vars, 'guest_name');
      headerUrl = buildEventInviteImageUrl(baseUrl, ev);
    } else if (kind === 'thankyou') {
      templateName = (ev.template_thankyou || '').trim();
      bodyVarsMode = normalizeBodyVars(ev.template_thankyou_body_vars, 'guest_name');
      headerUrl = buildEventInviteImageUrl(baseUrl, ev);
    } else if (kind === 'reminder_4') {
      const r4 = getEventExtras(db, ev.slug);
      templateName = (r4.reminder4Template || '').trim();
      bodyVarsMode = normalizeBodyVars(ev.template_reminder_body_vars, 'guest_name');
      headerUrl = samplePassUrl;
    } else if (kind !== 'invite') {
      res.status(400).json({ error: 'This kind of test message is not known.' });
      return;
    }
    // The organiser may be testing a name they have typed but not saved yet
    const typedName = typeof req.body?.templateName === 'string' ? req.body.templateName.trim() : '';
    if (typedName && kind !== 'invite_personal') templateName = typedName;

    if (!templateName) {
      res.status(400).json({ error: `Template name for "${kind}" is empty. Set it first.` });
      return;
    }
    const testReminderWave = kind === 'reminder' || kind === 'reminder_1' ? 1 : kind === 'reminder_2' ? 2 : kind === 'reminder_3' ? 3 : 0;
    if (testReminderWave && !headerUrl && ev.practice_mode !== 1 && (await templateNeedsHeaderImage(db, templateName, templateLanguage))) {
      res.status(400).json({ error: reminderPhotoMissingMessage(testReminderWave) });
      return;
    }

    const sendRes = await sendWhatsAppTemplate(db, {
      toPhone: cleaned.phone,
      guestName: sampleName,
      templateName,
      language: templateLanguage,
      headerImageUrl: headerUrl,
      headerOptional: kind === 'checkin_msg' || kind === 'thankyou',
      practiceMode: ev.practice_mode === 1,
      bodyVarsMode,
      personalNote,
    });

    const now = nowUtcIso();
    db.prepare(
      `INSERT INTO message_logs
       (event_id, guest_id, guest_name, phone, kind, template_name, provider_message_id, status, error_code, error_detail, raw_response, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 'test', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      sampleName,
      cleaned.phone,
      templateName,
      sendRes.providerMessageId ?? '',
      sendRes.ok ? (sendRes.practice ? 'practice' : 'sent') : 'failed',
      sendRes.errorCode ?? '',
      sendRes.friendlyError ?? '',
      sendRes.rawSnippet,
      now,
      now,
    );

    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'template_test_sent',
      `Test ${kind} template (${templateName}) to ${cleaned.phone}: ${sendRes.ok ? 'accepted' : sendRes.friendlyError}`,
    );

    res.json({
      ok: sendRes.ok,
      practice: sendRes.practice,
      errorCode: sendRes.errorCode ?? '',
      rawSnippet: sendRes.rawSnippet,
      message: sendRes.ok
        ? sendRes.practice
          ? `Practice mode: recorded test ${kind} send to ${cleaned.phone}.`
          : `Test ${kind} accepted by Tubelight for ${cleaned.phone}. Check Delivery report for WhatsApp delivery status.`
        : sendRes.friendlyError || 'Test send failed.',
    });
  });

  // Import Name + Contact CSV/Excel directly for Personalised Invite (creates new guests + matches existing + queues GSheet sync)
  app.post(
    '/api/organiser/events/:id/personalised-invite/import-csv',
    requireOrganiser,
    requireEditorRole,
    upload.single('file'),
    async (req: OrganiserRequest, res: Response) => {
      const id = Number(req.params.id);
      const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }

      const extracted = await extractRawGuestPairsFromRequest(req);
      if (extracted.error) {
        res.status(400).json({ error: extracted.error });
        return;
      }
      if (extracted.rawPairs.length === 0) {
        res.status(400).json({ error: 'The uploaded file has no guest rows. Include Name and Contact columns.' });
        return;
      }

      const invalidRows: Array<{ rowNum: number; rawName: string; rawPhone: string; reason: string }> = [];
      const validEntries: Array<{ name: string; phone: string; last10: string; remarks: string }> = [];
      const seenInFile = new Set<string>();

      for (const item of extracted.rawPairs) {
        const name = cleanGuestName(item.rawName);
        if (!name) {
          invalidRows.push({
            rowNum: item.rowNum,
            rawName: item.rawName,
            rawPhone: item.rawPhone,
            reason: 'Missing guest name',
          });
          continue;
        }
        const cleaned = cleanPhoneNumber(item.rawPhone);
        if (!cleaned.ok) {
          invalidRows.push({
            rowNum: item.rowNum,
            rawName: name,
            rawPhone: item.rawPhone,
            reason: cleaned.reason || 'Invalid contact number',
          });
          continue;
        }
        const key = `${name.toLowerCase()}|${cleaned.phone}`;
        if (seenInFile.has(key)) continue;
        seenInFile.add(key);
        validEntries.push({
          name,
          phone: cleaned.phone,
          last10: cleaned.last10,
          remarks: item.remarks.trim(),
        });
      }

      if (validEntries.length === 0) {
        res.status(400).json({
          error: invalidRows[0]?.reason
            ? `No valid Name & Contact rows found (${invalidRows[0].reason}).`
            : 'No valid Name & Contact rows found in the uploaded file.',
          invalidRows,
        });
        return;
      }

      if (!secrets.passIdSecret) {
        const hasMissingExisting = validEntries.some((entry) => {
          const row = db
            .prepare('SELECT id FROM guests WHERE event_id = ? AND phone = ? AND LOWER(name) = LOWER(?)')
            .get(id, entry.phone, entry.name);
          return !row;
        });
        if (hasMissingExisting) {
          res.status(503).json({
            error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.',
          });
          return;
        }
      }

      const now = nowUtcIso();
      let addedCount = 0;
      let matchedExistingCount = 0;
      const selectedIds: number[] = [];

      const tx = db.transaction(() => {
        const existingRows = db
          .prepare('SELECT id, name, phone, pass_id, remarks, sheet_excluded FROM guests WHERE event_id = ?')
          .all(id) as Array<{
          id: number;
          name: string;
          phone: string;
          pass_id: string;
          remarks: string;
          sheet_excluded: number;
        }>;

        const existingByKey = new Map<
          string,
          { id: number; remarks: string; sheet_excluded: number }
        >();
        const existingPassIds = new Set<string>();
        for (const existing of existingRows) {
          existingByKey.set(`${existing.name.trim().toLowerCase()}|${existing.phone}`, {
            id: existing.id,
            remarks: existing.remarks || '',
            sheet_excluded: existing.sheet_excluded || 0,
          });
          existingPassIds.add(existing.pass_id);
        }

        const insertGuestStmt = db.prepare(
          `INSERT INTO guests
           (event_id, name, phone, phone_last10, pass_id, pass_attempt, remarks, sheet_excluded, needs_sheet_sync, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        );
        const unexcludeStmt = db.prepare(
          `UPDATE guests
           SET sheet_excluded = 0,
               needs_sheet_sync = 1,
               remarks = CASE WHEN COALESCE(remarks, '') = '' AND ? <> '' THEN ? ELSE remarks END,
               updated_at = ?
           WHERE id = ?`,
        );

        for (const entry of validEntries) {
          const key = `${entry.name.toLowerCase()}|${entry.phone}`;
          const existing = existingByKey.get(key);
          if (existing) {
            if (existing.sheet_excluded === 1 || (entry.remarks && !existing.remarks)) {
              unexcludeStmt.run(entry.remarks, entry.remarks, now, existing.id);
            }
            selectedIds.push(existing.id);
            matchedExistingCount++;
            continue;
          }

          let passId = '';
          let attempt = 0;
          for (let a = 0; a < 50; a++) {
            const candidate = computePassId(secrets.passIdSecret, ev.pass_prefix, entry.name, entry.phone, a);
            if (!existingPassIds.has(candidate)) {
              passId = candidate;
              attempt = a;
              break;
            }
          }
          if (!passId) {
            throw new Error('Could not allocate unique Pass ID after 50 attempts.');
          }

          existingPassIds.add(passId);
          const info = insertGuestStmt.run(
            id,
            entry.name,
            entry.phone,
            entry.last10,
            passId,
            attempt,
            entry.remarks,
            now,
            now,
          );
          const newId = Number(info.lastInsertRowid);
          existingByKey.set(key, { id: newId, remarks: entry.remarks, sheet_excluded: 0 });
          selectedIds.push(newId);
          addedCount++;
        }
      });

      tx();
      for (const gid of selectedIds) {
        enqueueSheetWrite(db, id, gid, 'personalised_csv_imported');
      }

      const placeholders = selectedIds.map(() => '?').join(',');
      const loadedGuests = db
        .prepare(`SELECT * FROM guests WHERE event_id = ? AND id IN (${placeholders}) ORDER BY id ASC`)
        .all(id, ...selectedIds) as GuestRow[];

      logActivity(
        db,
        id,
        req.organiser!.email,
        'personalised_csv_imported',
        `Loaded ${loadedGuests.length} guest(s) from CSV for personalised invite (${addedCount} new, ${matchedExistingCount} existing, ${invalidRows.length} invalid).`,
      );
      scheduleImmediateSheetSync(db, id, secrets.passIdSecret);

      res.json({
        ok: true,
        guests: loadedGuests.map((g) => serializeGuest(g)),
        addedCount,
        matchedExistingCount,
        invalidRows,
        counts: computeEventGuestCounts(id),
      });
    },
  );

  // Send a personalised invite template to a few selected guests (keeps/allocates same Pass ID for shared QR scanner)
  app.post('/api/organiser/events/:id/send-personalised-invite', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const actor = req.organiser!.email;
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const refusePersonalisedInvite = (status: number, reason: string) => {
      logActivity(
        db,
        eventId,
        actor,
        'personalised_invite_refused',
        `Refused personalised invite send: ${reason}`,
      );
      res.status(status).json({ error: reason, refused: true });
    };

    const rawGuestIds: number[] = Array.isArray(req.body?.guestIds)
      ? Array.from(new Set(req.body.guestIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)))
      : [];
    if (rawGuestIds.length === 0) {
      refusePersonalisedInvite(400, 'No recipient selected. Select at least one guest first.');
      return;
    }

    const placeholders = rawGuestIds.map(() => '?').join(',');
    const targetGuests = db
      .prepare(`SELECT * FROM guests WHERE event_id = ? AND id IN (${placeholders}) ORDER BY id ASC`)
      .all(eventId, ...rawGuestIds) as GuestRow[];
    if (targetGuests.length === 0) {
      refusePersonalisedInvite(404, 'None of the selected guests were found in this event.');
      return;
    }

    const regularInviteLower = (ev.template_invite || '').trim().toLowerCase();
    const savedPersonal = (ev.template_invite_personal || '').trim();
    const safeSavedPersonal =
      savedPersonal && savedPersonal.toLowerCase() !== regularInviteLower ? savedPersonal : '';
    const templateName =
      req.body?.templateName !== undefined ? String(req.body.templateName ?? '').trim() : safeSavedPersonal;
    if (!templateName) {
      refusePersonalisedInvite(
        400,
        savedPersonal && savedPersonal.toLowerCase() === regularInviteLower && req.body?.templateName === undefined
          ? `Personalised invite template is unset because the saved template (${savedPersonal}) matched your regular common invite. Choose your personalised Tubelight template first.`
          : 'Personalised invite template name is empty. Choose your personalised Tubelight template first.',
      );
      return;
    }

    if (regularInviteLower && templateName.toLowerCase() === regularInviteLower && req.body?.confirmRegularTemplate === false) {
      refusePersonalisedInvite(
        400,
        `Template "${templateName}" is your regular common Event Invite template. Select your personalised Tubelight template instead (or tick the confirmation box if you intentionally want to send the common invite here).`,
      );
      return;
    }

    const approvedList: string[] = Array.isArray(req.body?.approvedTemplateNames)
      ? req.body.approvedTemplateNames.map((n: unknown) => String(n || '').trim().toLowerCase()).filter(Boolean)
      : [];
    if (approvedList.length > 0 && !approvedList.includes(templateName.toLowerCase())) {
      refusePersonalisedInvite(
        400,
        `Template "${templateName}" was not found among approved templates loaded from Tubelight.`,
      );
      return;
    }

    const templateLanguage = String(req.body?.templateLanguage ?? ev.template_language ?? 'en').trim() || 'en';
    const personalFallbackVars =
      templateName.toLowerCase() === regularInviteLower
        ? normalizeBodyVars(ev.template_invite_body_vars, 'none')
        : normalizeBodyVars(ev.template_invite_personal_body_vars, 'guest_name');
    const bodyVarsMode = normalizeBodyVars(req.body?.bodyVarsMode, personalFallbackVars);
    const personalNote = String(req.body?.personalNote ?? '').trim();
    if (bodyVarsMode === 'guest_name_and_note' && !personalNote) {
      refusePersonalisedInvite(
        400,
        'Personal note is missing for {{2}}. Enter a note or switch body variables to "Guest name ({{1}})" or "None".',
      );
      return;
    }

    const headerMode = normalizePersonalHeaderMode(req.body?.headerMode);
    if (headerMode === 'custom_upload' && (!ev.personal_invite_image_blob || ev.personal_invite_image_blob.length === 0)) {
      refusePersonalisedInvite(400, 'No picture uploaded for custom personalised header. Upload an image first or choose another header mode.');
      return;
    }
    const customHeaderImageUrl = String(req.body?.customHeaderImageUrl ?? '').trim();
    if (headerMode === 'custom_url' && !/^https?:\/\//i.test(customHeaderImageUrl)) {
      refusePersonalisedInvite(400, 'Custom header image link is invalid (must start with http:// or https://).');
      return;
    }

    // A template with a picture at the top cannot be sent without a picture: WhatsApp drops it.
    if (
      headerMode === 'no_image' &&
      ev.practice_mode !== 1 &&
      (await templateNeedsHeaderImage(db, templateName, templateLanguage))
    ) {
      refusePersonalisedInvite(400, HEADER_IMAGE_REQUIRED_MESSAGE);
      return;
    }

    const autoTriggerQr = Boolean(req.body?.autoTriggerQr) && headerMode !== 'guest_qr_pass';
    if (autoTriggerQr && !(ev.template_pass || '').trim()) {
      refusePersonalisedInvite(
        400,
        'QR pass template name is empty. Configure the Regular QR Pass template in Settings before enabling Auto-trigger QR Pass.',
      );
      return;
    }

    if (
      targetGuests.length <= 15 &&
      ev.practice_mode !== 1 &&
      ev.daily_cap != null &&
      ev.daily_cap > 0 &&
      getTodaySendCount(db, eventId) >= ev.daily_cap
    ) {
      refusePersonalisedInvite(
        429,
        `Daily send limit reached (${ev.daily_cap}/${ev.daily_cap} sent today). Raise the daily cap or wait until tomorrow.`,
      );
      return;
    }

    if (req.body?.saveAsEventDefault && (!regularInviteLower || templateName.toLowerCase() !== regularInviteLower)) {
      db.prepare(
        `UPDATE events
         SET template_invite_personal = ?,
             template_invite_personal_body_vars = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(templateName, bodyVarsMode, nowUtcIso(), eventId);
    }

    const refreshedEv = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
    const sendOptions = {
      templateNameOverride: templateName,
      templateLanguageOverride: templateLanguage,
      bodyVarsModeOverride: bodyVarsMode,
      headerMode,
      customHeaderImageUrl: headerMode === 'custom_url' ? customHeaderImageUrl : undefined,
      personalNote: personalNote || undefined,
      autoTriggerQr,
      actor,
    };

    if (targetGuests.length <= 15) {
      const baseUrl = getPublicBaseUrl(`${req.protocol}://${req.get('host')}`);
      let sentCount = 0;
      let failedCount = 0;
      let qrSentCount = 0;
      let qrFailedCount = 0;
      const errors: Array<{ guestId: number; name: string; error: string }> = [];

      for (const guest of targetGuests) {
        if (refreshedEv.daily_cap != null && refreshedEv.daily_cap > 0 && refreshedEv.practice_mode !== 1) {
          const sentToday = getTodaySendCount(db, eventId);
          if (sentToday >= refreshedEv.daily_cap) {
            failedCount++;
            errors.push({
              guestId: guest.id,
              name: guest.name,
              error: `Daily limit (${refreshedEv.daily_cap}) reached.`,
            });
            continue;
          }
        }

        const sendRes = await sendPersonalisedInviteForGuest(db, refreshedEv, guest, baseUrl, sendOptions);
        if (sendRes.ok) {
          sentCount++;
          if (sendRes.qrTriggered) {
            qrSentCount++;
          } else if (sendRes.qrError) {
            qrFailedCount++;
            errors.push({
              guestId: guest.id,
              name: guest.name,
              error: `Invite sent, QR pass error: ${sendRes.qrError}`,
            });
          }
        } else {
          failedCount++;
          errors.push({
            guestId: guest.id,
            name: guest.name,
            error: sendRes.error || 'Send failed',
          });
        }
      }

      const firstError = errors[0]?.error || '';
      logActivity(
        db,
        eventId,
        actor,
        failedCount > 0 || qrFailedCount > 0 ? 'personalised_invite_partial_or_failed' : 'personalised_invite_sent',
        `Personalised invite (${templateName}, header: ${headerMode}${autoTriggerQr ? `, auto-QR: ${qrSentCount}` : ''}): ${sentCount}/${targetGuests.length} sent, ${failedCount} failed${qrFailedCount > 0 ? `, ${qrFailedCount} QR failed` : ''}${refreshedEv.practice_mode ? ' [PRACTICE MODE: no real messages sent]' : ''}${firstError ? `. First error: ${firstError}` : ''}`,
      );

      res.json({
        ok: failedCount === 0 && qrFailedCount === 0,
        mode: 'immediate',
        practiceMode: refreshedEv.practice_mode === 1,
        warning:
          refreshedEv.practice_mode === 1
            ? 'PRACTICE MODE: no real WhatsApp messages were sent.'
            : '',
        summaryError: firstError,
        totalCount: targetGuests.length,
        sentCount,
        failedCount,
        qrSentCount,
        qrFailedCount,
        errors,
        counts: computeEventGuestCounts(eventId),
        event: serializeEvent(refreshedEv, db),
      });
      return;
    }

    const running = db
      .prepare("SELECT id FROM send_batches WHERE event_id = ? AND status = 'running'")
      .get(eventId) as { id: number } | undefined;
    if (running) {
      refusePersonalisedInvite(
        409,
        'A background send is already running for this event. Stop it before starting another.',
      );
      return;
    }

    const now = nowUtcIso();
    const info = db
      .prepare(
        `INSERT INTO send_batches
         (event_id, kind, status, guest_ids_json, total_count, started_by, meta_json, created_at, updated_at)
         VALUES (?, 'invite_personal', 'running', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        JSON.stringify(targetGuests.map((g) => g.id)),
        targetGuests.length,
        actor,
        JSON.stringify(sendOptions),
        now,
        now,
      );

    logActivity(
      db,
      eventId,
      actor,
      'batch_invite_personal_started',
      `Started personalised invite (${templateName}${autoTriggerQr ? ' + auto-QR' : ''}) for ${targetGuests.length} guest(s)${refreshedEv.practice_mode ? ' [PRACTICE MODE: no real messages sent]' : ''}.`,
    );

    res.status(201).json({
      ok: true,
      mode: 'batch',
      practiceMode: refreshedEv.practice_mode === 1,
      warning:
        refreshedEv.practice_mode === 1
          ? 'PRACTICE MODE: no real WhatsApp messages are being sent.'
          : '',
      batchId: Number(info.lastInsertRowid),
      totalCount: targetGuests.length,
      autoTriggerQr,
      event: serializeEvent(refreshedEv, db),
    });
  });

  // Bulk Invite, Reminder 1/2/3, Check-in & Thank-you Batches
  app.post('/api/organiser/events/:id/batches', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const actor = req.organiser!.email;
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const rawKind = String(req.body?.kind ?? 'invite');
    const allowedKinds = new Set(['invite', 'pass', 'reminder', 'reminder_1', 'reminder_2', 'reminder_3', 'reminder_4', 'checkin_msg', 'thankyou']);
    const kind = allowedKinds.has(rawKind) ? rawKind : 'invite';

    const refuseBatch = (status: number, reason: string) => {
      logActivity(db, eventId, actor, `batch_${kind}_refused`, `Refused ${kind} batch: ${reason}`);
      res.status(status).json({ error: reason, refused: true });
    };

    const running = db
      .prepare("SELECT id FROM send_batches WHERE event_id = ? AND status = 'running'")
      .get(eventId) as { id: number } | undefined;
    if (running) {
      refuseBatch(409, 'A background send is already running for this event. Stop it before starting another.');
      return;
    }

    const scope = req.body?.scope === 'selected' ? 'selected' : 'pending';
    const audience = String(req.body?.audience ?? '');
    const selectedIds = Array.isArray(req.body?.guestIds) ? req.body.guestIds.map(Number).filter(Boolean) : [];

    if (kind === 'checkin_msg' && !(ev.template_checkin || '').trim()) {
      refuseBatch(400, 'Check-in welcome template name is empty. Configure it in Settings first.');
      return;
    }
    if (kind === 'thankyou' && !(ev.template_thankyou || '').trim()) {
      refuseBatch(400, 'Thank-you template name is empty. Configure it in Settings first.');
      return;
    }
    if (kind === 'reminder_4' && !getEventExtras(db, ev.slug).reminder4Template) {
      refuseBatch(400, 'Reminder + QR template name is empty. Type it and press Save first.');
      return;
    }

    {
      // Reminder 1, 2, 3 never carry the QR pass. If the template wants a picture and no photo is uploaded, stop here
      // (before anything is sent) and say so.
      const rw = kind === 'reminder' || kind === 'reminder_1' ? 1 : kind === 'reminder_2' ? 2 : kind === 'reminder_3' ? 3 : 0;
      if (rw && ev.practice_mode !== 1 && !buildReminderPhotoUrl(db, 'x', ev, rw)) {
        const rTemplate =
          rw === 3
            ? ev.template_reminder_3?.trim() || ev.template_reminder
            : rw === 2
              ? ev.template_reminder_2?.trim() || ev.template_reminder
              : ev.template_reminder;
        let needsPicture = false;
        try {
          needsPicture = await templateNeedsHeaderImage(db, rTemplate, ev.template_language);
        } catch {
          needsPicture = false; // could not ask just now: each message is checked again as it goes out
        }
        if (needsPicture) {
          refuseBatch(400, reminderPhotoMissingMessage(rw));
          return;
        }
      }
    }
    let guestIds: number[] = [];
    if (scope === 'selected' && selectedIds.length > 0) {
      guestIds = selectedIds;
    } else if (kind === 'invite') {
      const rows = db
        .prepare("SELECT id FROM guests WHERE event_id = ? AND invite_status IN ('not_invited', 'failed') ORDER BY id ASC")
        .all(eventId) as Array<{ id: number }>;
      guestIds = rows.map((r) => r.id);
    } else if (kind === 'pass') {
      const rows = db
        .prepare(
          "SELECT id FROM guests WHERE event_id = ? AND rsvp = 'yes' AND pass_status IN ('not_sent', 'failed', 'retry_wait', 'claiming') ORDER BY id ASC",
        )
        .all(eventId) as Array<{ id: number }>;
      guestIds = rows.map((r) => r.id);
    } else if (kind === 'checkin_msg') {
      const rows = db
        .prepare(
          "SELECT id FROM guests WHERE event_id = ? AND checked_in_at IS NOT NULL AND checkin_msg_status IN ('not_sent', 'failed') ORDER BY id ASC",
        )
        .all(eventId) as Array<{ id: number }>;
      guestIds = rows.map((r) => r.id);
    } else if (kind === 'thankyou') {
      const whereAudience =
        audience === 'all_invited'
          ? "invite_status IN ('sent', 'delivered', 'read', 'practice')"
          : audience === 'yes_only'
            ? "rsvp = 'yes'"
            : 'checked_in_at IS NOT NULL';
      const rows = db
        .prepare(
          `SELECT id FROM guests WHERE event_id = ? AND ${whereAudience} AND thankyou_status IN ('not_sent', 'failed') ORDER BY id ASC`,
        )
        .all(eventId) as Array<{ id: number }>;
      guestIds = rows.map((r) => r.id);
    } else {
      // Reminder waves 1, 2, 3 — strictly sends ONLY to eligible guests who have NOT received that wave yet
      const baseInvited =
        kind === 'reminder_4'
          ? reminder4AudienceWhere(audience)
          : audience === 'yes_only'
          ? "rsvp = 'yes'"
          : audience === 'not_checked_in'
            ? "invite_status IN ('sent', 'delivered', 'read', 'practice') AND checked_in_at IS NULL"
            : "invite_status IN ('sent', 'delivered', 'read', 'practice')";
      const waveFilter =
        kind === 'reminder_2'
          ? ' AND reminder_2_at IS NULL'
          : kind === 'reminder_4'
            ? ' AND reminder_4_at IS NULL'
            : kind === 'reminder_3'
            ? ' AND reminder_3_at IS NULL'
            : ' AND reminder_1_at IS NULL';
      const rows = db
        .prepare(`SELECT id FROM guests WHERE event_id = ? AND ${baseInvited}${waveFilter} ORDER BY id ASC`)
        .all(eventId) as Array<{ id: number }>;
      guestIds = rows.map((r) => r.id);
    }

    if (guestIds.length === 0) {
      refuseBatch(400, 'All eligible guests have already received this message.');
      return;
    }

    // Clear any older paused/stopped batch of the same kind so UI shows this active catch-up batch cleanly
    db.prepare(
      "UPDATE send_batches SET status = 'stopped', updated_at = ? WHERE event_id = ? AND kind = ? AND status = 'paused_cap'",
    ).run(nowUtcIso(), eventId, kind);

    const now = nowUtcIso();
    const info = db
      .prepare(
        `INSERT INTO send_batches
         (event_id, kind, status, guest_ids_json, total_count, started_by, created_at, updated_at)
         VALUES (?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(eventId, kind, JSON.stringify(guestIds), guestIds.length, actor, now, now);

    logActivity(
      db,
      eventId,
      actor,
      `batch_${kind}_started`,
      `Started bulk ${kind} send for ${guestIds.length} guest(s)${ev.practice_mode ? ' [PRACTICE MODE: no real messages sent]' : ''}.`,
    );

    res.status(201).json({
      batchId: Number(info.lastInsertRowid),
      totalCount: guestIds.length,
      practiceMode: ev.practice_mode === 1,
    });
  });

  app.post('/api/organiser/events/:id/batches/:batchId/stop', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const batchId = Number(req.params.batchId);
    db.prepare("UPDATE send_batches SET status = 'stopped', updated_at = ? WHERE id = ? AND event_id = ?").run(
      nowUtcIso(),
      batchId,
      eventId,
    );
    logActivity(db, eventId, req.organiser!.email, 'batch_stopped', `Stopped send batch #${batchId}.`);
    res.json({ ok: true });
  });

  app.post('/api/organiser/events/:id/batches/:batchId/resume', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const batchId = Number(req.params.batchId);
    db.prepare("UPDATE send_batches SET status = 'running', deferred_count = 0, updated_at = ? WHERE id = ? AND event_id = ?").run(
      nowUtcIso(),
      batchId,
      eventId,
    );
    logActivity(db, eventId, req.organiser!.email, 'batch_resumed', `Resumed send batch #${batchId}.`);
    res.json({ ok: true });
  });

  // Delivery report & CSV export
  app.get('/api/organiser/events/:id/delivery-report', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const kind = String(req.query.kind ?? 'all');
    const status = String(req.query.status ?? 'all');

    let sql = 'SELECT * FROM message_logs WHERE event_id = ?';
    const params: unknown[] = [eventId];
    if (kind === 'reminder') {
      sql += " AND kind IN ('reminder', 'reminder_1', 'reminder_2', 'reminder_3', 'reminder_4')";
    } else if (kind !== 'all') {
      sql += ' AND kind = ?';
      params.push(kind);
    }
    if (status !== 'all') {
      sql += ' AND status = ?';
      params.push(status);
    }
    sql += ' ORDER BY id DESC LIMIT 1000';

    const rows = db.prepare(sql).all(...params) as Array<{
      id: number;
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

    res.json({
      logs: rows.map((r) => ({
        id: r.id,
        guestName: r.guest_name,
        phone: r.phone,
        kind: r.kind,
        templateName: r.template_name,
        providerMessageId: r.provider_message_id,
        status: r.status,
        errorCode: r.error_code,
        errorDetail: r.error_detail,
        rawResponse: r.raw_response,
        createdIst: formatIst(r.created_at),
        updatedIst: formatIst(r.updated_at),
      })),
    });
  });

  app.get('/api/organiser/events/:id/delivery-report.csv', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const rows = db.prepare('SELECT * FROM message_logs WHERE event_id = ? ORDER BY id DESC').all(eventId) as Array<{
      guest_name: string;
      phone: string;
      kind: string;
      template_name: string;
      provider_message_id: string;
      status: string;
      error_code: string;
      error_detail: string;
      created_at: string;
    }>;

    const header = ['Time (IST)', 'Guest Name', 'Phone', 'Type', 'Template', 'Status', 'Error Code', 'Error Detail', 'Message ID'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          formatIst(r.created_at),
          r.guest_name,
          r.phone,
          r.kind,
          r.template_name,
          r.status,
          r.error_code,
          r.error_detail,
          r.provider_message_id,
        ]
          .map(csvEscape)
          .join(','),
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="delivery-report-event-${eventId}.csv"`);
    res.send(lines.join('\n'));
  });

  // Guest list CSV and Excel exports
  app.get('/api/organiser/events/:id/export.csv', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guests = db.prepare('SELECT * FROM guests WHERE event_id = ? ORDER BY id ASC').all(eventId) as GuestRow[];

    const header = [
      'Name',
      'Phone',
      'Pass ID',
      'Invite Status',
      'Invite Time (IST)',
      'RSVP',
      'RSVP Time (IST)',
      'QR Pass Status',
      'QR Pass Time (IST)',
      'Reminder Status',
      'Reminder Time (IST)',
      'Checked In Time (IST)',
      'Checked In By',
      'Check-in Welcome Status',
      'Check-in Welcome Time (IST)',
      'Thank-you Status',
      'Thank-you Time (IST)',
      'Remarks',
      'Last Error',
    ];
    const lines = [header.join(',')];
    for (const g of guests) {
      lines.push(
        [
          g.name,
          g.phone,
          g.pass_id,
          g.invite_status,
          formatIst(g.invite_at),
          g.rsvp,
          formatIst(g.rsvp_at),
          g.pass_status,
          formatIst(g.pass_at),
          g.reminder_status,
          formatIst(g.reminder_at),
          formatIst(g.checked_in_at),
          g.checked_in_by ?? '',
          g.checkin_msg_status,
          formatIst(g.checkin_msg_at),
          g.thankyou_status,
          formatIst(g.thankyou_at),
          g.remarks,
          g.last_error,
        ]
          .map(csvEscape)
          .join(','),
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="guests-event-${eventId}.csv"`);
    res.send(lines.join('\n'));
  });

  app.get('/api/organiser/events/:id/export.xlsx', requireOrganiser, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const guests = db.prepare('SELECT * FROM guests WHERE event_id = ? ORDER BY id ASC').all(eventId) as GuestRow[];
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Guest List');

    sheet.addRow([
      'Name',
      'Phone',
      'Pass ID',
      'Invite Status',
      'Invite Time (IST)',
      'RSVP',
      'RSVP Time (IST)',
      'QR Pass Status',
      'QR Pass Time (IST)',
      'Reminder Status',
      'Reminder Time (IST)',
      'Checked In Time (IST)',
      'Checked In By',
      'Remarks',
      'Last Error',
    ]);

    for (const g of guests) {
      sheet.addRow([
        g.name,
        g.phone,
        g.pass_id,
        g.invite_status,
        formatIst(g.invite_at),
        g.rsvp,
        formatIst(g.rsvp_at),
        g.pass_status,
        formatIst(g.pass_at),
        g.reminder_status,
        formatIst(g.reminder_at),
        formatIst(g.checked_in_at),
        g.checked_in_by ?? '',
        g.remarks,
        g.last_error,
      ]);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="guests-event-${eventId}.xlsx"`);
    res.send(Buffer.from(buffer));
  });

  // Activity Log
  app.get('/api/organiser/events/:id/activity', requireOrganiser, (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const rows = db
      .prepare('SELECT * FROM activity_logs WHERE event_id = ? OR event_id IS NULL ORDER BY id DESC LIMIT 200')
      .all(eventId) as Array<{
      id: number;
      event_id: number | null;
      actor: string;
      action: string;
      details: string;
      created_at: string;
    }>;

    res.json({
      logs: rows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        actor: r.actor,
        action: r.action,
        details: r.details,
        createdIst: formatIst(r.created_at),
      })),
    });
  });

  // Google Sheets Sync (Import & Mirror Out)
  app.post('/api/organiser/events/:id/sheets/sync', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    if (!secrets.passIdSecret) {
      res.status(503).json({ error: 'Configuration error: PASS_ID_SECRET is missing from server environment settings.' });
      return;
    }
    const eventId = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const normalizedSheetId = extractSpreadsheetId(ev.sheet_id);
    if (normalizedSheetId !== ev.sheet_id) {
      db.prepare('UPDATE events SET sheet_id = ? WHERE id = ?').run(normalizedSheetId, eventId);
      ev.sheet_id = normalizedSheetId;
    }

    const browserSheetsToken =
      String(req.body?.googleAccessToken ?? '').trim() || String(req.headers['x-google-access-token'] ?? '').trim();
    let googleAccessToken = browserSheetsToken || getInMemorySheetsToken(eventId) || '';
    if (!googleAccessToken) {
      // The sheet may have just been shared with the tool's own Google account: check now instead of waiting
      await refreshServerSheetsAccess(db).catch(() => {});
      googleAccessToken = getInMemorySheetsToken(eventId) || '';
    }
    if (!googleAccessToken) {
      if ((ev.apps_script_url ?? '').trim() && (ev.bridge_token ?? '').trim()) {
        try {
          const pushed = await pushUpdatesToAppsScript(db, ev, { pushAll: true });
          db.prepare('UPDATE events SET sheet_permission_lost = 0, sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
            '',
            nowUtcIso(),
            eventId,
          );
          const refreshed = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
          res.json({
            ok: true,
            imported: 0,
            mirrored: pushed,
            appendedToSheet: 0,
            removedUntouched: 0,
            tab: ev.sheet_tab || 'qr_invite',
            via: 'apps_script',
            sheetStatus: getEventSheetStatus(db, refreshed),
          });
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Apps Script push failed.';
          res.status(502).json({ error: msg });
          return;
        }
      }
      const ownAccount = getServerSheetsAccess(eventId);
      res.status(401).json({
        error: ownAccount.accountEmail
          ? `The Google permission for this sheet has run out. To fix it for everyone, one time only: open the Google Sheet, press Share, add ${ownAccount.accountEmail} as Editor and press Send, then press Sync Sheet again. (Or press "Connect Google Sheet" to sign in with your own Google account for now.)${ownAccount.lastError ? ` Note: ${ownAccount.lastError}` : ''}`
          : 'The Google permission for this sheet has run out. Press "Connect Google Sheet", choose the Google account that can edit the sheet, and tick the Google Sheets box.',
      });
      return;
    }

    // Only a fresh token from the browser is remembered; the server's own token looks after itself
    if (browserSheetsToken) setInMemorySheetsToken(eventId, browserSheetsToken);
    if (req.body?.autoEnableSync && ev.sheet_auto_sync !== 1) {
      db.prepare('UPDATE events SET sheet_auto_sync = 1, updated_at = ? WHERE id = ?').run(nowUtcIso(), eventId);
      ev.sheet_auto_sync = 1;
    }

    const assumeAllInvited = req.body?.assumeAllInvited === true || req.body?.assumeAllInvited === 'true';

    try {
      const outcome = await syncGoogleSheetForEvent(
        db,
        ev,
        googleAccessToken,
        secrets.passIdSecret,
        req.organiser!.email,
        { assumeAllInvited },
      );
      const refreshed = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
      res.json({ ok: true, ...outcome, sheetStatus: getEventSheetStatus(db, refreshed) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Sheets sync failed.';
      console.error(`[sheets/sync] event=${eventId} error=${msg}`);
      const isAuthFailure =
        msg.includes('(401)') ||
        msg.includes('(403)') ||
        msg.includes('UNAUTHENTICATED') ||
        msg.toLowerCase().includes('invalid authentication');
      if (isAuthFailure) {
        clearInMemorySheetsToken(eventId);
      }
      db.prepare('UPDATE events SET sheet_permission_lost = ?, sheet_last_error = ?, updated_at = ? WHERE id = ?').run(
        isAuthFailure ? 1 : ev.sheet_permission_lost,
        msg.slice(0, 300),
        nowUtcIso(),
        eventId,
      );
      res.status(isAuthFailure ? 401 : 502).json({ error: msg });
    }
  });

  // Queue every guest in the event and drain immediately to Google Sheet
  app.post('/api/organiser/events/:id/sheets/write-all', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const eventId = Number(req.params.id);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow | undefined;
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const googleAccessToken =
      String(req.body?.googleAccessToken ?? '').trim() ||
      String(req.headers['x-google-access-token'] ?? '').trim() ||
      '';
    if (googleAccessToken) {
      setInMemorySheetsToken(eventId, googleAccessToken);
    }

    const queued = enqueueAllGuestsForSheet(db, eventId, 'manual_write_all');
    const result = await processSheetWriteQueueForEvent(db, ev, secrets.passIdSecret, {
      forceRetry: true,
      actor: req.organiser!.email,
    });
    const refreshed = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as EventRow;
    const sheetStatus = getEventSheetStatus(db, refreshed);

    logActivity(
      db,
      eventId,
      req.organiser!.email,
      'sheet_write_all',
      result.ok
        ? `Queued ${queued} guest(s) and wrote to Google Sheet (${sheetStatus.pendingCount} remaining).`
        : `Queued ${queued} guest(s) for sheet write; will retry automatically: ${result.error || 'Waiting on Google Sheet'}`,
    );

    res.status(result.ok ? 200 : 202).json({
      ok: result.ok,
      queued,
      flushed: result.written,
      error: result.error || '',
      sheetStatus,
    });
  });

  // Acknowledge browser-driven Firestore cloud backup completion/failure
  app.post('/api/organiser/cloud-sync-ack', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    const ok = req.body?.ok !== false;
    if (ok) {
      const savedAt = typeof req.body?.savedAt === 'string' && req.body.savedAt ? req.body.savedAt : nowUtcIso();
      markCloudSaved(db, savedAt);
    } else {
      const err = String(req.body?.error ?? 'Cloud backup failed.');
      markCloudSaveFailed(db, err);
    }
    res.json({ cloudBackupStatus: getCloudSyncStatus(db) });
  });

  // The browser reports that it has looked for the saved cloud copy after a restart
  app.post('/api/organiser/cloud-restore-checked', requireOrganiser, requireEditorRole, (req: OrganiserRequest, res: Response) => {
    if (req.body?.outcome === 'error') noteCloudRestoreError(db);
    else markCloudRestoreChecked(db);
    if (!isCloudRestorePending(db)) {
      // replies that were waiting for the saved guest list can be handled now
      void processHeldWebhooks(getPublicBaseUrl(`${req.protocol}://${req.get('host')}`)).catch(() => {});
    }
    res.json({ ok: true, needsCloudRestore: isCloudRestorePending(db) });
  });

  // Organiser Backup Snapshot & Idempotent Restore (full workspace backup including logs, webhook events & queue)
  app.get('/api/organiser/backup-snapshot', requireOrganiser, (_req: OrganiserRequest, res: Response) => {
    if (isCloudRestorePending(db)) {
      // Freshly restarted: never save the empty state over the good cloud copy before it has been brought back
      res.status(409).json({ error: 'The saved copy has not been brought back yet.' });
      return;
    }
    res.json(buildWorkspaceBackupSnapshot(db));
  });

  app.post('/api/organiser/restore-backup', requireOrganiser, requireEditorRole, async (req: OrganiserRequest, res: Response) => {
    const result = restoreWorkspaceBackupSnapshot(db, req.body, {
      replacePristineDefault:
        typeof req.body?.replacePristineDefault === 'boolean' ? req.body.replacePristineDefault : undefined,
    });
    // A restored Andheri event with no sheet saved gets its default sheet back.
    applyDefaultAndheriSheet(db);
    applyDefaultSendOnCheckin(db);
    markCloudRestoreChecked(db);
    if (secrets.passIdSecret && result.restoredEvents > 0) {
      await reconcileSheetsAfterStartup(db, secrets.passIdSecret);
    }
    void processHeldWebhooks(getPublicBaseUrl(`${req.protocol}://${req.get('host')}`)).catch(() => {});
    res.json({
      ok: true,
      restoredEvents: result.restoredEvents,
      restoredGuests: result.restoredGuests,
      cloudBackupStatus: getCloudSyncStatus(db),
    });
  });
}

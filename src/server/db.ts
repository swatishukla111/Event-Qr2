import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_NO_PHRASES,
  DEFAULT_PASS_LAYOUT,
  DEFAULT_YES_PHRASES,
  cleanGuestName,
  computePassId,
  normalizeScannedPassId,
  sanitizePassPrefix,
  type PassLayout,
} from './domain.ts';
import { nowUtcIso } from './time.ts';

export interface EventRow {
  id: number;
  slug: string;
  name: string;
  event_date: string;
  start_time: string;
  end_time: string;
  venue_name: string;
  venue_address: string;
  status: 'draft' | 'live' | 'closed';
  staff_pin: string;
  pass_prefix: string;
  invite_image_url: string;
  invite_image_blob: Buffer | null;
  invite_image_mime: string | null;
  personal_invite_image_blob: Buffer | null;
  personal_invite_image_mime: string | null;
  pass_artwork_blob: Buffer | null;
  pass_artwork_mime: string | null;
  pass_layout_json: string;
  template_invite: string;
  template_invite_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_invite_personal: string;
  template_invite_personal_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_pass: string;
  template_pass_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_reminder: string;
  template_reminder_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_reminder_2: string;
  template_reminder_2_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_reminder_3: string;
  template_reminder_3_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_checkin: string;
  template_checkin_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  send_on_checkin: number;
  template_thankyou: string;
  template_thankyou_body_vars: 'none' | 'guest_name' | 'guest_name_and_note';
  template_language: string;
  daily_cap: number | null;
  send_rate_ms: number;
  send_concurrency: number;
  qr_on_yes: number;
  practice_mode: number;
  yes_phrases_json: string;
  no_phrases_json: string;
  sheet_id: string;
  sheet_tab: string;
  sheet_name: string;
  sheet_auto_sync: number;
  sheet_last_sync_at: string | null;
  sheet_last_error: string;
  sheet_permission_lost: number;
  apps_script_url: string;
  bridge_token: string;
  created_at: string;
  updated_at: string;
}

export interface GuestRow {
  id: number;
  event_id: number;
  name: string;
  phone: string;
  phone_last10: string;
  pass_id: string;
  pass_attempt: number;
  rsvp: '' | 'yes' | 'no';
  rsvp_at: string | null;
  invite_status: string;
  invite_at: string | null;
  pass_status: string;
  pass_at: string | null;
  pass_retry_count: number;
  pass_next_retry_at: string | null;
  pass_claimed_for_rsvp_at: string | null;
  reminder_status: string;
  reminder_at: string | null;
  reminder_count: number;
  reminder_1_at: string | null;
  reminder_2_at: string | null;
  reminder_3_at: string | null;
  reminder_4_at?: string | null;
  checkin_msg_status: string;
  checkin_msg_at: string | null;
  thankyou_status: string;
  thankyou_at: string | null;
  checked_in_at: string | null;
  checked_in_by: string | null;
  remarks: string;
  last_error: string;
  last_result: string;
  sheet_row_index: number | null;
  needs_sheet_sync: number;
  sheet_excluded: number;
  created_at: string;
  updated_at: string;
}

export function createDatabase(dbFilePath?: string): Database.Database {
  const targetPath = dbFilePath ?? path.resolve(process.cwd(), 'data', 'sso-events.db');
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS allowlist (
      email TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'organiser',
      added_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      event_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      venue_address TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      staff_pin TEXT NOT NULL,
      pass_prefix TEXT NOT NULL DEFAULT 'SSO',
      invite_image_url TEXT NOT NULL DEFAULT 'https://portal.tubelightcommunications.com/dfiles/51652e1b-858e-4baa-9ebe-007636b2f2d0Gemini_Generated_Image_9xt4rs9xt4rs9xt4.png',
      invite_image_blob BLOB,
      invite_image_mime TEXT,
      personal_invite_image_blob BLOB,
      personal_invite_image_mime TEXT,
      pass_artwork_blob BLOB,
      pass_artwork_mime TEXT,
      pass_layout_json TEXT NOT NULL,
      template_invite TEXT NOT NULL DEFAULT 'sso_andheri_invite_ver4',
      template_invite_body_vars TEXT NOT NULL DEFAULT 'none',
      template_invite_personal TEXT NOT NULL DEFAULT '',
      template_invite_personal_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_pass TEXT NOT NULL DEFAULT 'sso_andheri_pass_attendance_confirm_v3',
      template_pass_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_reminder TEXT NOT NULL DEFAULT '',
      template_reminder_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_reminder_2 TEXT NOT NULL DEFAULT '',
      template_reminder_2_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_reminder_3 TEXT NOT NULL DEFAULT '',
      template_reminder_3_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_checkin TEXT NOT NULL DEFAULT '',
      template_checkin_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      send_on_checkin INTEGER NOT NULL DEFAULT 0,
      template_thankyou TEXT NOT NULL DEFAULT '',
      template_thankyou_body_vars TEXT NOT NULL DEFAULT 'guest_name',
      template_language TEXT NOT NULL DEFAULT 'en',
      daily_cap INTEGER,
      send_rate_ms INTEGER NOT NULL DEFAULT 500,
      send_concurrency INTEGER NOT NULL DEFAULT 2,
      qr_on_yes INTEGER NOT NULL DEFAULT 1,
      practice_mode INTEGER NOT NULL DEFAULT 0,
      yes_phrases_json TEXT NOT NULL,
      no_phrases_json TEXT NOT NULL,
      sheet_id TEXT NOT NULL DEFAULT '',
      sheet_tab TEXT NOT NULL DEFAULT 'qr_invite',
      sheet_name TEXT NOT NULL DEFAULT '',
      sheet_auto_sync INTEGER NOT NULL DEFAULT 0,
      sheet_last_sync_at TEXT,
      sheet_last_error TEXT NOT NULL DEFAULT '',
      sheet_permission_lost INTEGER NOT NULL DEFAULT 0,
      apps_script_url TEXT NOT NULL DEFAULT '',
      bridge_token TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS guests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      phone_last10 TEXT NOT NULL,
      pass_id TEXT NOT NULL,
      pass_attempt INTEGER NOT NULL DEFAULT 0,
      rsvp TEXT NOT NULL DEFAULT '',
      rsvp_at TEXT,
      invite_status TEXT NOT NULL DEFAULT 'not_invited',
      invite_at TEXT,
      pass_status TEXT NOT NULL DEFAULT 'not_sent',
      pass_at TEXT,
      pass_retry_count INTEGER NOT NULL DEFAULT 0,
      pass_next_retry_at TEXT,
      pass_claimed_for_rsvp_at TEXT,
      reminder_status TEXT NOT NULL DEFAULT 'not_sent',
      reminder_at TEXT,
      reminder_count INTEGER NOT NULL DEFAULT 0,
      reminder_1_at TEXT,
      reminder_2_at TEXT,
      reminder_3_at TEXT,
      reminder_4_at TEXT,
      checkin_msg_status TEXT NOT NULL DEFAULT 'not_sent',
      checkin_msg_at TEXT,
      thankyou_status TEXT NOT NULL DEFAULT 'not_sent',
      thankyou_at TEXT,
      checked_in_at TEXT,
      checked_in_by TEXT,
      remarks TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      last_result TEXT NOT NULL DEFAULT '',
      sheet_row_index INTEGER,
      needs_sheet_sync INTEGER NOT NULL DEFAULT 0,
      sheet_excluded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(event_id, pass_id)
    );

    CREATE INDEX IF NOT EXISTS idx_guests_event_phone10 ON guests(event_id, phone_last10);
    CREATE INDEX IF NOT EXISTS idx_guests_pass_id ON guests(pass_id);
    CREATE INDEX IF NOT EXISTS idx_guests_event_status ON guests(event_id, invite_status, pass_status, rsvp);
    CREATE INDEX IF NOT EXISTS idx_guests_event_name ON guests(event_id, name);
    CREATE INDEX IF NOT EXISTS idx_guests_event_checkin ON guests(event_id, checked_in_at);
    CREATE INDEX IF NOT EXISTS idx_guests_event_sync ON guests(event_id, needs_sheet_sync);
    CREATE INDEX IF NOT EXISTS idx_guests_pass_retry ON guests(pass_status, pass_next_retry_at) WHERE pass_status = 'retry_wait';
    CREATE INDEX IF NOT EXISTS idx_guests_failed_invite ON guests(event_id, id DESC) WHERE invite_status = 'failed';
    CREATE INDEX IF NOT EXISTS idx_guests_failed_pass ON guests(event_id, id DESC) WHERE pass_status = 'failed';
    CREATE INDEX IF NOT EXISTS idx_guests_failed_reminder ON guests(event_id, id DESC) WHERE reminder_status = 'failed';

    CREATE TABLE IF NOT EXISTS deleted_guests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name_lower TEXT NOT NULL,
      phone_last10 TEXT NOT NULL,
      pass_id TEXT NOT NULL DEFAULT '',
      deleted_at TEXT NOT NULL,
      UNIQUE(event_id, name_lower, phone_last10)
    );

    CREATE INDEX IF NOT EXISTS idx_deleted_guests_lookup ON deleted_guests(event_id, phone_last10);

    CREATE TABLE IF NOT EXISTS rejected_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      raw_name TEXT NOT NULL,
      raw_phone TEXT NOT NULL,
      reason TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_hash TEXT NOT NULL UNIQUE,
      event_id INTEGER,
      raw_payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received',
      note TEXT NOT NULL DEFAULT '',
      sender_last4 TEXT NOT NULL DEFAULT '',
      reply_text TEXT NOT NULL DEFAULT '',
      matched_guest TEXT NOT NULL DEFAULT 'no match',
      action_taken TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      processed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      guest_id INTEGER REFERENCES guests(id) ON DELETE SET NULL,
      guest_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      kind TEXT NOT NULL,
      template_name TEXT NOT NULL,
      provider_message_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      error_code TEXT NOT NULL DEFAULT '',
      error_detail TEXT NOT NULL DEFAULT '',
      raw_response TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_msglogs_event ON message_logs(event_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_msglogs_provider ON message_logs(provider_message_id);
    CREATE INDEX IF NOT EXISTS idx_msglogs_guest ON message_logs(guest_id, id DESC);

    CREATE TABLE IF NOT EXISTS send_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      guest_ids_json TEXT NOT NULL,
      total_count INTEGER NOT NULL,
      processed_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      deferred_count INTEGER NOT NULL DEFAULT 0,
      started_by TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS staff_sessions (
      token_hash TEXT PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      staff_name TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS organiser_sessions (
      token_hash TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'owner',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pin_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_key TEXT NOT NULL,
      event_id INTEGER NOT NULL,
      failed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pin_attempts_lookup ON pin_attempts(device_key, event_id, failed_at);

    CREATE TABLE IF NOT EXISTS needs_attention_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL,
      phone_last10 TEXT NOT NULL,
      intent TEXT NOT NULL DEFAULT '',
      reply_text TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      candidate_event_ids_json TEXT NOT NULL DEFAULT '[]',
      resolved INTEGER NOT NULL DEFAULT 0,
      resolved_event_id INTEGER,
      resolved_by TEXT NOT NULL DEFAULT '',
      resolved_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_needs_attn_open ON needs_attention_replies(resolved, id DESC);

    CREATE TABLE IF NOT EXISTS sheet_write_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      guest_id INTEGER REFERENCES guests(id) ON DELETE CASCADE,
      reason TEXT NOT NULL DEFAULT 'update',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      next_retry_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(event_id, guest_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sheet_queue_due ON sheet_write_queue(event_id, next_retry_at);
  `);

  // Idempotent column migrations for existing databases
  const eventCols = new Set(
    (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!eventCols.has('template_invite_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_invite_body_vars TEXT NOT NULL DEFAULT 'none'");
  }
  if (!eventCols.has('template_pass_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_pass_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('template_reminder_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_reminder_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('template_reminder_2')) {
    db.exec("ALTER TABLE events ADD COLUMN template_reminder_2 TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_reminder_2_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_reminder_2_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('template_reminder_3')) {
    db.exec("ALTER TABLE events ADD COLUMN template_reminder_3 TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_reminder_3_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_reminder_3_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('template_checkin')) {
    db.exec("ALTER TABLE events ADD COLUMN template_checkin TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_checkin_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_checkin_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('send_on_checkin')) {
    db.exec('ALTER TABLE events ADD COLUMN send_on_checkin INTEGER NOT NULL DEFAULT 0');
  }
  if (!eventCols.has('template_thankyou')) {
    db.exec("ALTER TABLE events ADD COLUMN template_thankyou TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_thankyou_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_thankyou_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('send_concurrency')) {
    db.exec('ALTER TABLE events ADD COLUMN send_concurrency INTEGER NOT NULL DEFAULT 2');
  }
  if (!eventCols.has('apps_script_url')) {
    db.exec("ALTER TABLE events ADD COLUMN apps_script_url TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('bridge_token')) {
    db.exec("ALTER TABLE events ADD COLUMN bridge_token TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_invite_personal')) {
    db.exec("ALTER TABLE events ADD COLUMN template_invite_personal TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('template_invite_personal_body_vars')) {
    db.exec("ALTER TABLE events ADD COLUMN template_invite_personal_body_vars TEXT NOT NULL DEFAULT 'guest_name'");
  }
  if (!eventCols.has('personal_invite_image_blob')) {
    db.exec('ALTER TABLE events ADD COLUMN personal_invite_image_blob BLOB');
  }
  if (!eventCols.has('personal_invite_image_mime')) {
    db.exec('ALTER TABLE events ADD COLUMN personal_invite_image_mime TEXT');
  }
  if (!eventCols.has('sheet_name')) {
    db.exec("ALTER TABLE events ADD COLUMN sheet_name TEXT NOT NULL DEFAULT ''");
  }
  if (!eventCols.has('sheet_permission_lost')) {
    db.exec('ALTER TABLE events ADD COLUMN sheet_permission_lost INTEGER NOT NULL DEFAULT 0');
  }

  const batchCols = new Set(
    (db.prepare('PRAGMA table_info(send_batches)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!batchCols.has('meta_json')) {
    db.exec("ALTER TABLE send_batches ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'");
  }

  const guestCols = new Set(
    (db.prepare('PRAGMA table_info(guests)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!guestCols.has('reminder_count')) {
    db.exec('ALTER TABLE guests ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!guestCols.has('reminder_1_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN reminder_1_at TEXT');
  }
  if (!guestCols.has('reminder_2_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN reminder_2_at TEXT');
  }
  if (!guestCols.has('reminder_3_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN reminder_3_at TEXT');
  }
  if (!guestCols.has('reminder_4_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN reminder_4_at TEXT');
  }
  if (!guestCols.has('checkin_msg_status')) {
    db.exec("ALTER TABLE guests ADD COLUMN checkin_msg_status TEXT NOT NULL DEFAULT 'not_sent'");
  }
  if (!guestCols.has('checkin_msg_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN checkin_msg_at TEXT');
  }
  if (!guestCols.has('thankyou_status')) {
    db.exec("ALTER TABLE guests ADD COLUMN thankyou_status TEXT NOT NULL DEFAULT 'not_sent'");
  }
  if (!guestCols.has('thankyou_at')) {
    db.exec('ALTER TABLE guests ADD COLUMN thankyou_at TEXT');
  }
  if (!guestCols.has('sheet_excluded')) {
    db.exec('ALTER TABLE guests ADD COLUMN sheet_excluded INTEGER NOT NULL DEFAULT 0');
  }

  // Ensure every existing event has a bridge_token and default qr_invite tab if still default legacy 'qr+invite' with empty sheet_id
  const eventsWithoutBridge = db
    .prepare("SELECT id, sheet_id, sheet_tab FROM events WHERE bridge_token = '' OR bridge_token IS NULL")
    .all() as Array<{ id: number; sheet_id: string; sheet_tab: string }>;
  for (const row of eventsWithoutBridge) {
    db.prepare('UPDATE events SET bridge_token = ? WHERE id = ?').run(crypto.randomBytes(20).toString('hex'), row.id);
    if (!row.sheet_id && row.sheet_tab === 'qr+invite') {
      db.prepare("UPDATE events SET sheet_tab = 'qr_invite' WHERE id = ?").run(row.id);
    }
  }

  const webhookCols = new Set(
    (db.prepare('PRAGMA table_info(webhook_events)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!webhookCols.has('event_id')) {
    db.exec('ALTER TABLE webhook_events ADD COLUMN event_id INTEGER');
  }
  if (!webhookCols.has('sender_last4')) {
    db.exec("ALTER TABLE webhook_events ADD COLUMN sender_last4 TEXT NOT NULL DEFAULT ''");
  }
  if (!webhookCols.has('reply_text')) {
    db.exec("ALTER TABLE webhook_events ADD COLUMN reply_text TEXT NOT NULL DEFAULT ''");
  }
  if (!webhookCols.has('matched_guest')) {
    db.exec("ALTER TABLE webhook_events ADD COLUMN matched_guest TEXT NOT NULL DEFAULT 'no match'");
  }
  if (!webhookCols.has('action_taken')) {
    db.exec("ALTER TABLE webhook_events ADD COLUMN action_taken TEXT NOT NULL DEFAULT ''");
  }

  // Upgrade events still using the previous procedural default layout (without custom artwork)
  const legacyRows = db
    .prepare('SELECT id, pass_layout_json FROM events WHERE pass_artwork_blob IS NULL')
    .all() as Array<{ id: number; pass_layout_json: string }>;
  const newLayoutJson = JSON.stringify(DEFAULT_PASS_LAYOUT);
  for (const row of legacyRows) {
    try {
      const parsed = JSON.parse(row.pass_layout_json) as { qrBox?: { x?: number; y?: number; width?: number } };
      if (parsed?.qrBox?.x === 520 && parsed?.qrBox?.y === 540 && parsed?.qrBox?.width === 560) {
        db.prepare('UPDATE events SET pass_layout_json = ? WHERE id = ?').run(newLayoutJson, row.id);
      }
    } catch {
      // ignore malformed json
    }
  }

  return db;
}

let _singletonDb: Database.Database | null = null;
export function getDb(): Database.Database {
  if (!_singletonDb) {
    _singletonDb = createDatabase();
  }
  return _singletonDb;
}

export function getEnvSecretStrict(envName: string): string {
  return process.env[envName]?.trim() || '';
}

export function getOrCreateSecret(db: Database.Database, key: string, envName: string, bytes = 32): string {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;

  const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (existing?.value) return existing.value;

  const generated = crypto.randomBytes(bytes).toString('hex');
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, generated, nowUtcIso());
  return generated;
}

const cloudDirtyHooks = new WeakMap<Database.Database, () => void>();

export function registerCloudDirtyHook(db: Database.Database, hook: () => void): void {
  cloudDirtyHooks.set(db, hook);
}

export function notifyCloudDirty(db: Database.Database): void {
  const now = nowUtcIso();
  try {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('cloud_last_dirty_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now, now);
    const curRow = db.prepare("SELECT value FROM settings WHERE key = 'cloud_unsaved_count'").get() as
      | { value: string }
      | undefined;
    const nextCount = (Number.parseInt(curRow?.value ?? '0', 10) || 0) + 1;
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('cloud_unsaved_count', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(nextCount), now);
  } catch {
    // ignore if db closed
  }
  cloudDirtyHooks.get(db)?.();
}

function deriveCipherKey(db: Database.Database): Buffer {
  const master = getOrCreateSecret(db, 'encryption_master_key', 'SESSION_SECRET', 32);
  return crypto.createHash('sha256').update(master).digest();
}

export function encryptSettingValue(db: Database.Database, plaintext: string): string {
  const key = deriveCipherKey(db);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSettingValue(db: Database.Database, payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) return '';
  const [ivHex, tagHex, encHex] = parts;
  const key = deriveCipherKey(db);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const dec = Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]);
  return dec.toString('utf8');
}

export function logActivity(
  db: Database.Database,
  eventId: number | null,
  actor: string,
  action: string,
  details: string,
): void {
  db.prepare(
    'INSERT INTO activity_logs (event_id, actor, action, details, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(eventId, actor, action, details, nowUtcIso());
  notifyCloudDirty(db);
}

export function generateUniquePassIdForEvent(
  db: Database.Database,
  secret: string,
  eventId: number,
  prefix: string,
  name: string,
  phone: string,
  excludeGuestId?: number,
): { passId: string; attempt: number } {
  const stmt = excludeGuestId
    ? db.prepare('SELECT id FROM guests WHERE event_id = ? AND pass_id = ? AND id != ?')
    : db.prepare('SELECT id FROM guests WHERE event_id = ? AND pass_id = ?');

  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = computePassId(secret, prefix, name, phone, attempt);
    const hit = excludeGuestId
      ? stmt.get(eventId, candidate, excludeGuestId)
      : stmt.get(eventId, candidate);
    if (!hit) {
      return { passId: candidate, attempt };
    }
  }
  throw new Error('Could not allocate unique Pass ID after 50 attempts.');
}

/**
 * Atomically claims a Yes RSVP for automatic QR pass sending.
 * Guarantees at most ONE pass send per guest per Yes even under concurrent webhook deliveries.
 */
export function claimPassForYes(db: Database.Database, guestId: number, rsvpTimestamp: string): boolean {
  const tx = db.transaction(() => {
    const guest = db
      .prepare('SELECT id, rsvp, rsvp_at, pass_status, pass_claimed_for_rsvp_at FROM guests WHERE id = ?')
      .get(guestId) as
      | {
          id: number;
          rsvp: string;
          rsvp_at: string | null;
          pass_status: string;
          pass_claimed_for_rsvp_at: string | null;
        }
      | undefined;

    if (!guest || guest.rsvp !== 'yes') return false;
    if (guest.pass_claimed_for_rsvp_at === rsvpTimestamp) return false;
    if (
      guest.pass_status === 'claiming' ||
      guest.pass_status === 'sent' ||
      guest.pass_status === 'delivered' ||
      guest.pass_status === 'read' ||
      guest.pass_status === 'practice' ||
      guest.pass_status === 'retry_wait'
    ) {
      return false;
    }

    const res = db
      .prepare(
        `UPDATE guests
         SET pass_status = 'claiming',
             pass_claimed_for_rsvp_at = ?,
             pass_retry_count = 0,
             pass_next_retry_at = NULL,
             updated_at = ?
         WHERE id = ?
           AND (pass_claimed_for_rsvp_at IS NULL OR pass_claimed_for_rsvp_at != ?)
           AND pass_status NOT IN ('claiming', 'sent', 'delivered', 'read', 'practice', 'retry_wait')`,
      )
      .run(rsvpTimestamp, nowUtcIso(), guestId, rsvpTimestamp);

    return res.changes === 1;
  });

  return tx();
}

export type AtomicCheckInResult =
  | { outcome: 'welcome'; guestId: number; name: string; passId: string; checkedInAt: string; checkedInBy: string }
  | { outcome: 'already_checked_in'; guestId: number; name: string; passId: string; checkedInAt: string; checkedInBy: string }
  | { outcome: 'invalid' }
  | { outcome: 'event_closed' };

/**
 * Performs a single atomic SQLite transaction for door check-in.
 * Touches ONLY the database; never waits on any external service.
 */
export function performAtomicCheckIn(
  db: Database.Database,
  eventId: number,
  passIdOrGuestId: { passId?: string; guestId?: number },
  staffName: string,
): AtomicCheckInResult {
  const tx = db.transaction((): AtomicCheckInResult => {
    const ev = db.prepare('SELECT id, status FROM events WHERE id = ?').get(eventId) as
      | { id: number; status: string }
      | undefined;
    if (!ev) return { outcome: 'invalid' };
    if (ev.status === 'closed') return { outcome: 'event_closed' };

    const normalizedPassId =
      passIdOrGuestId.guestId == null ? normalizeScannedPassId(String(passIdOrGuestId.passId ?? '')) : '';

    const guest = passIdOrGuestId.guestId != null
      ? (db
          .prepare('SELECT id, name, pass_id, checked_in_at, checked_in_by FROM guests WHERE event_id = ? AND id = ?')
          .get(eventId, passIdOrGuestId.guestId) as Pick<GuestRow, 'id' | 'name' | 'pass_id' | 'checked_in_at' | 'checked_in_by'> | undefined)
      : normalizedPassId
        ? ((db
            .prepare('SELECT id, name, pass_id, checked_in_at, checked_in_by FROM guests WHERE event_id = ? AND pass_id = ?')
            .get(eventId, normalizedPassId) as Pick<GuestRow, 'id' | 'name' | 'pass_id' | 'checked_in_at' | 'checked_in_by'> | undefined) ??
          (db
            .prepare('SELECT id, name, pass_id, checked_in_at, checked_in_by FROM guests WHERE event_id = ? AND LOWER(pass_id) = LOWER(?)')
            .get(eventId, normalizedPassId) as Pick<GuestRow, 'id' | 'name' | 'pass_id' | 'checked_in_at' | 'checked_in_by'> | undefined))
        : undefined;

    if (!guest) return { outcome: 'invalid' };
    if (guest.checked_in_at) {
      return {
        outcome: 'already_checked_in',
        guestId: guest.id,
        name: guest.name,
        passId: guest.pass_id,
        checkedInAt: guest.checked_in_at,
        checkedInBy: guest.checked_in_by || 'Door staff',
      };
    }

    const now = nowUtcIso();
    const res = db
      .prepare(
        `UPDATE guests
         SET checked_in_at = ?,
             checked_in_by = ?,
             needs_sheet_sync = 1,
             updated_at = ?
         WHERE id = ? AND event_id = ? AND checked_in_at IS NULL`,
      )
      .run(now, staffName, now, guest.id, eventId);

    if (res.changes !== 1) {
      const latest = db
        .prepare('SELECT checked_in_at, checked_in_by FROM guests WHERE id = ?')
        .get(guest.id) as { checked_in_at: string; checked_in_by: string | null };
      return {
        outcome: 'already_checked_in',
        guestId: guest.id,
        name: guest.name,
        passId: guest.pass_id,
        checkedInAt: latest.checked_in_at,
        checkedInBy: latest.checked_in_by || 'Door staff',
      };
    }

    return {
      outcome: 'welcome',
      guestId: guest.id,
      name: guest.name,
      passId: guest.pass_id,
      checkedInAt: now,
      checkedInBy: staffName,
    };
  });

  const result = tx.immediate();
  if (result.outcome === 'welcome') {
    notifyCloudDirty(db);
  }
  return result;
}

export function makeUniqueEventSlug(db: Database.Database, rawName: string): string {
  const base = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'sso-event';

  let candidate = base;
  let counter = 2;
  while (db.prepare('SELECT id FROM events WHERE slug = ?').get(candidate)) {
    candidate = `${base}-${counter}`;
    counter++;
  }
  return candidate;
}

export const DEFAULT_SCANNER_PIN = '344004';

export function generateRandomPin(): string {
  return DEFAULT_SCANNER_PIN;
}

export function parseEventPassLayout(rawJson: string | null | undefined): PassLayout {
  if (!rawJson) return DEFAULT_PASS_LAYOUT;
  try {
    const parsed = JSON.parse(rawJson) as Partial<PassLayout>;
    return {
      qrBox: { ...DEFAULT_PASS_LAYOUT.qrBox, ...parsed.qrBox },
      nameBox: { ...DEFAULT_PASS_LAYOUT.nameBox, ...parsed.nameBox },
      passIdBox: { ...DEFAULT_PASS_LAYOUT.passIdBox, ...parsed.passIdBox },
    };
  } catch {
    return DEFAULT_PASS_LAYOUT;
  }
}

export function generateBridgeToken(): string {
  return crypto.randomBytes(20).toString('hex');
}

export function rememberDeletedGuest(
  db: Database.Database,
  eventId: number,
  guest: { name: string; phone_last10: string; pass_id?: string },
): void {
  db.prepare(
    `INSERT INTO deleted_guests (event_id, name_lower, phone_last10, pass_id, deleted_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(event_id, name_lower, phone_last10) DO UPDATE SET
       pass_id = excluded.pass_id,
       deleted_at = excluded.deleted_at`,
  ).run(eventId, guest.name.trim().toLowerCase(), guest.phone_last10, guest.pass_id ?? '', nowUtcIso());
}

export function isGuestDeletedTombstone(
  db: Database.Database,
  eventId: number,
  name: string,
  phoneLast10: string,
): boolean {
  const row = db
    .prepare('SELECT id FROM deleted_guests WHERE event_id = ? AND name_lower = ? AND phone_last10 = ?')
    .get(eventId, name.trim().toLowerCase(), phoneLast10);
  return Boolean(row);
}

export function claimCheckinMsgForGuest(db: Database.Database, guestId: number): boolean {
  const res = db
    .prepare(
      `UPDATE guests
       SET checkin_msg_status = 'claiming',
           updated_at = ?
       WHERE id = ?
         AND checked_in_at IS NOT NULL
         AND checkin_msg_status IN ('not_sent', 'failed')`,
    )
    .run(nowUtcIso(), guestId);
  return res.changes === 1;
}

export function getDefaultEventPayload(name = 'SSO Andheri Centre Inauguration') {
  return {
    name,
    event_date: '2026-12-20',
    start_time: '11:00',
    end_time: '17:00',
    venue_name: 'SSO Cancer Hospital',
    venue_address: 'The Link, 1st Floor, Opp. D.N. Nagar Metro, Andheri West, Mumbai.',
    status: 'live' as const,
    staff_pin: DEFAULT_SCANNER_PIN,
    pass_prefix: sanitizePassPrefix('SSO'),
    pass_layout_json: JSON.stringify(DEFAULT_PASS_LAYOUT),
    template_invite: 'sso_andheri_invite_ver4',
    template_invite_body_vars: 'none' as const,
    template_invite_personal: '',
    template_invite_personal_body_vars: 'guest_name' as const,
    template_pass: 'sso_andheri_pass_attendance_confirm_v3',
    template_pass_body_vars: 'guest_name' as const,
    template_reminder: '',
    template_reminder_body_vars: 'guest_name' as const,
    template_reminder_2: '',
    template_reminder_2_body_vars: 'guest_name' as const,
    template_reminder_3: '',
    template_reminder_3_body_vars: 'guest_name' as const,
    template_checkin: '',
    template_checkin_body_vars: 'guest_name' as const,
    send_on_checkin: 1,
    template_thankyou: '',
    template_thankyou_body_vars: 'guest_name' as const,
    sheet_tab: 'qr_invite',
    send_rate_ms: 500,
    send_concurrency: 2,
    yes_phrases_json: JSON.stringify(DEFAULT_YES_PHRASES),
    no_phrases_json: JSON.stringify(DEFAULT_NO_PHRASES),
  };
}

/** Google Sheet the Andheri event uses when no sheet has been chosen for it. */
export const DEFAULT_ANDHERI_SHEET_ID = '10F7e5vSKGvNKgHgP1TmmSi_8dA_WrjwOx7j0dIPDgNY';
export const DEFAULT_ANDHERI_SHEET_TAB = 'Sheet1';

/**
 * Connects the Andheri event (slug sso-andheri) to its default Google Sheet when it has no sheet,
 * so the sheet stays connected after a restart, a new publish or a cloud restore.
 * A sheet the organiser chose is never replaced, and other events are never touched.
 * updated_at is left alone so a brand-new event still counts as untouched for cloud restore.
 * DEFAULT_SHEET_ID / DEFAULT_SHEET_TAB environment values override the built-in ones.
 */
export function applyDefaultAndheriSheet(db: Database.Database): void {
  const sheetId = (process.env['DEFAULT_SHEET_ID'] ?? DEFAULT_ANDHERI_SHEET_ID).trim();
  const sheetTab = (process.env['DEFAULT_SHEET_TAB'] ?? DEFAULT_ANDHERI_SHEET_TAB).trim() || DEFAULT_ANDHERI_SHEET_TAB;
  if (!sheetId) return;
  db.prepare(
    `UPDATE events
     SET sheet_id = ?, sheet_tab = ?
     WHERE (sheet_id IS NULL OR TRIM(sheet_id) = '')
       AND (slug LIKE 'sso-andheri%' OR (SELECT COUNT(*) FROM events) = 1)`,
  ).run(sheetId, sheetTab);
}

/**
 * The Check-in message switch is ON unless an organiser has switched it off themselves.
 * (The message still only goes out when a Check-in template name is filled in.)
 */
export function applyDefaultSendOnCheckin(db: Database.Database): void {
  const events = db.prepare('SELECT id, slug FROM events WHERE send_on_checkin != 1').all() as Array<{ id: number; slug: string }>;
  for (const ev of events) {
    if (readSettingValue(db, `send_on_checkin_user_set:${ev.slug}`) === '1') continue;
    db.prepare('UPDATE events SET send_on_checkin = 1 WHERE id = ?').run(ev.id);
  }
}

/** Remember that an organiser chose the Check-in message switch themselves, so the default never overrides it. */
export function markSendOnCheckinChosen(db: Database.Database, eventSlug: string): void {
  writeSettingValue(db, `send_on_checkin_user_set:${eventSlug}`, '1');
}

/** True when the sheet id is the built-in default (so a brand-new, untouched event still counts as untouched). */
export function isDefaultAndheriSheetId(sheetId: string | null | undefined): boolean {
  const current = (sheetId ?? '').trim();
  const def = (process.env['DEFAULT_SHEET_ID'] ?? DEFAULT_ANDHERI_SHEET_ID).trim();
  return Boolean(current) && current === def;
}

export function ensureDefaultEvent(db: Database.Database): EventRow {
  const existing = db.prepare('SELECT * FROM events ORDER BY id ASC LIMIT 1').get() as EventRow | undefined;
  if (existing) {
    applyDefaultAndheriSheet(db);
    applyDefaultSendOnCheckin(db);
    return db.prepare('SELECT * FROM events WHERE id = ?').get(existing.id) as EventRow;
  }

  const def = getDefaultEventPayload('SSO Andheri Centre Inauguration');
  const slug = makeUniqueEventSlug(db, 'sso-andheri');
  const now = nowUtcIso();
  const info = db
    .prepare(
      `INSERT INTO events
       (slug, name, event_date, start_time, end_time, venue_name, venue_address, status, staff_pin, pass_prefix, pass_layout_json,
        template_invite, template_invite_body_vars, template_pass, template_pass_body_vars,
        template_reminder, template_reminder_body_vars, template_reminder_2, template_reminder_2_body_vars, template_reminder_3, template_reminder_3_body_vars,
        template_checkin, template_checkin_body_vars, send_on_checkin, template_thankyou, template_thankyou_body_vars,
        sheet_tab, send_rate_ms, send_concurrency, bridge_token,
        qr_on_yes, practice_mode, yes_phrases_json, no_phrases_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`,
    )
    .run(
      slug,
      def.name,
      def.event_date,
      def.start_time,
      def.end_time,
      def.venue_name,
      def.venue_address,
      def.status,
      def.staff_pin,
      def.pass_prefix,
      def.pass_layout_json,
      def.template_invite,
      def.template_invite_body_vars,
      def.template_pass,
      def.template_pass_body_vars,
      def.template_reminder,
      def.template_reminder_body_vars,
      def.template_reminder_2,
      def.template_reminder_2_body_vars,
      def.template_reminder_3,
      def.template_reminder_3_body_vars,
      def.template_checkin,
      def.template_checkin_body_vars,
      def.send_on_checkin,
      def.template_thankyou,
      def.template_thankyou_body_vars,
      def.sheet_tab,
      def.send_rate_ms,
      def.send_concurrency,
      generateBridgeToken(),
      def.yes_phrases_json,
      def.no_phrases_json,
      now,
      now,
    );

  applyDefaultAndheriSheet(db);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(Number(info.lastInsertRowid)) as EventRow;
}

export function ensureGuestNameExact(name: string): string {
  return cleanGuestName(name);
}

// ---------------------------------------------------------------------------
// Per-event extras kept in the settings table (so they are part of the cloud copy)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The organiser's own photo for Reminder 1, 2 and 3 (sent at the top of that reminder in place of the QR pass)
// ---------------------------------------------------------------------------
const reminderPhotoTableReady = new WeakSet<Database.Database>();

function ensureReminderPhotoTable(db: Database.Database): void {
  if (reminderPhotoTableReady.has(db)) return;
  db.exec(
    `CREATE TABLE IF NOT EXISTS reminder_photos (
       event_slug TEXT NOT NULL,
       wave INTEGER NOT NULL,
       mime TEXT NOT NULL,
       data BLOB NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (event_slug, wave)
     )`,
  );
  reminderPhotoTableReady.add(db);
}

export function getReminderPhoto(
  db: Database.Database,
  eventSlug: string,
  wave: number,
): { mime: string; data: Buffer; updatedAt: string } | undefined {
  ensureReminderPhotoTable(db);
  const row = db
    .prepare('SELECT mime, data, updated_at FROM reminder_photos WHERE event_slug = ? AND wave = ?')
    .get(eventSlug, wave) as { mime: string; data: Buffer; updated_at: string } | undefined;
  if (!row || !row.data || row.data.length === 0) return undefined;
  return { mime: row.mime, data: row.data, updatedAt: row.updated_at };
}

export function saveReminderPhoto(db: Database.Database, eventSlug: string, wave: number, mime: string, data: Buffer): void {
  ensureReminderPhotoTable(db);
  db.prepare(
    `INSERT INTO reminder_photos (event_slug, wave, mime, data, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(event_slug, wave) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`,
  ).run(eventSlug, wave, mime, data, nowUtcIso());
}

export function deleteReminderPhoto(db: Database.Database, eventSlug: string, wave: number): void {
  ensureReminderPhotoTable(db);
  db.prepare('DELETE FROM reminder_photos WHERE event_slug = ? AND wave = ?').run(eventSlug, wave);
}

export function listReminderPhotos(db: Database.Database, eventSlug: string): Array<{ wave: number; updatedAt: string }> {
  ensureReminderPhotoTable(db);
  const rows = db
    .prepare('SELECT wave, updated_at FROM reminder_photos WHERE event_slug = ? ORDER BY wave ASC')
    .all(eventSlug) as Array<{ wave: number; updated_at: string }>;
  return rows.map((x) => ({ wave: x.wave, updatedAt: x.updated_at }));
}
export const DEFAULT_THANKYOU_AUTO_HOURS = 8;

export interface EventExtras {
  /** Public walk-in registration form is open */
  walkinOpen: boolean;
  /** Send the Thank-you message this many hours after check-in (0 = never automatically) */
  thankyouAutoHours: number;
  /** Reminder 4: WhatsApp template name (blank = not set up) */
  reminder4Template: string;
  /** Reminder 4: attach each guest's own QR pass picture */
  reminder4WithQr: boolean;
  /** What a person gets on WhatsApp after filling the registration form: their QR pass, a message, or nothing */
  walkinReplyMode: 'qr' | 'message' | 'none';
  /** Template for the 'message' choice (blank = the event's Thank-you template) */
  walkinReplyTemplate: string;
}

function readSettingValue(db: Database.Database, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

function writeSettingValue(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowUtcIso());
}

export function getEventExtras(db: Database.Database, eventSlug: string): EventExtras {
  const hoursRaw = readSettingValue(db, `thankyou_auto_hours:${eventSlug}`);
  const hours = hoursRaw === undefined ? DEFAULT_THANKYOU_AUTO_HOURS : Number(hoursRaw);
  return {
    walkinOpen: readSettingValue(db, `walkin_open:${eventSlug}`) === '1',
    thankyouAutoHours: Number.isFinite(hours) && hours >= 0 ? Math.min(72, Math.floor(hours)) : DEFAULT_THANKYOU_AUTO_HOURS,
    reminder4Template: (readSettingValue(db, `reminder4_template:${eventSlug}`) ?? '').trim(),
    reminder4WithQr: readSettingValue(db, `reminder4_with_qr:${eventSlug}`) === '1',
    walkinReplyMode: ((): 'qr' | 'message' | 'none' => {
      const m = readSettingValue(db, `walkin_reply_mode:${eventSlug}`);
      return m === 'message' || m === 'none' ? m : 'qr';
    })(),
    walkinReplyTemplate: (readSettingValue(db, `walkin_reply_template:${eventSlug}`) ?? '').trim(),
  };
}

export function saveEventExtras(db: Database.Database, eventSlug: string, next: Partial<EventExtras>): EventExtras {
  if (typeof next.walkinOpen === 'boolean') {
    writeSettingValue(db, `walkin_open:${eventSlug}`, next.walkinOpen ? '1' : '0');
  }
  if (typeof next.thankyouAutoHours === 'number' && Number.isFinite(next.thankyouAutoHours)) {
    writeSettingValue(
      db,
      `thankyou_auto_hours:${eventSlug}`,
      String(Math.max(0, Math.min(72, Math.floor(next.thankyouAutoHours)))),
    );
  }
  if (typeof next.reminder4Template === 'string') {
    writeSettingValue(db, `reminder4_template:${eventSlug}`, next.reminder4Template.trim().slice(0, 200));
  }
  if (typeof next.reminder4WithQr === 'boolean') {
    writeSettingValue(db, `reminder4_with_qr:${eventSlug}`, next.reminder4WithQr ? '1' : '0');
  }
  if (next.walkinReplyMode === 'qr' || next.walkinReplyMode === 'message' || next.walkinReplyMode === 'none') {
    writeSettingValue(db, `walkin_reply_mode:${eventSlug}`, next.walkinReplyMode);
  }
  if (typeof next.walkinReplyTemplate === 'string') {
    writeSettingValue(db, `walkin_reply_template:${eventSlug}`, next.walkinReplyTemplate.trim().slice(0, 200));
  }
  return getEventExtras(db, eventSlug);
}

// ---------------------------------------------------------------------------
// After a restart the live tool starts empty. Until the saved cloud copy has been
// looked for, the tool must (a) bring it back and (b) never save its empty state
// over the good copy.
// ---------------------------------------------------------------------------
/** An organiser changed this event's settings since the tool last started: the older saved copy must not undo it. */
export function markEventEditedLocally(db: Database.Database, eventId: number): void {
  writeSettingValue(db, `local_edit:event:${eventId}`, '1');
}

export function isCloudRestorePending(db: Database.Database): boolean {
  if (!process.env['K_SERVICE']) return false;
  return readSettingValue(db, 'cloud_restore_checked') !== '1';
}

export function markCloudRestoreChecked(db: Database.Database): void {
  writeSettingValue(db, 'cloud_restore_checked', '1');
}

/** A failed look-up is retried on the next page load; after 3 failures saving is allowed again. */
export function noteCloudRestoreError(db: Database.Database): void {
  const count = (Number.parseInt(readSettingValue(db, 'cloud_restore_error_count') ?? '0', 10) || 0) + 1;
  writeSettingValue(db, 'cloud_restore_error_count', String(count));
  // Give up waiting only after repeated failures spread over at least 5 minutes, so a short network
  // hiccup can never let an empty copy overwrite the saved one.
  const firstAt = Number.parseInt(readSettingValue(db, 'cloud_restore_first_error_ms') ?? '0', 10) || 0;
  if (!firstAt) {
    writeSettingValue(db, 'cloud_restore_first_error_ms', String(Date.now()));
    return;
  }
  if (count >= 3 && Date.now() - firstAt >= 5 * 60 * 1000) markCloudRestoreChecked(db);
}
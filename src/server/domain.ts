import crypto from 'node:crypto';

export const PASS_ALPHABET = 'abcdefghjkmnpqrstuvwxyz'; // 23 chars, excludes i, l, o

export const DEFAULT_YES_PHRASES = [
  'yes',
  'yes - i will attend',
  "yes, i'll attend",
  'yes, i will attend',
  'yes i will attend',
  'i will attend',
];

export const DEFAULT_NO_PHRASES = [
  'no',
  'no - i will not attend',
  'no, i will not attend',
  'no i will not attend',
  'no, i cannot attend',
  'unable to attend',
];

export interface PassLayout {
  qrBox: { x: number; y: number; width: number; height: number };
  nameBox: { x: number; y: number; width: number; height: number; fontSize: number; color: string; align: 'left' | 'center' | 'right' };
  passIdBox: { x: number; y: number; width: number; height: number; fontSize: number; color: string; align: 'left' | 'center' | 'right' };
}

export const DEFAULT_PASS_LAYOUT: PassLayout = {
  qrBox: { x: 868, y: 618, width: 576, height: 576 },
  nameBox: { x: 68, y: 825, width: 656, height: 155, fontSize: 56, color: '#2e2145', align: 'center' },
  passIdBox: { x: 830, y: 1306, width: 652, height: 84, fontSize: 54, color: '#ffffff', align: 'center' },
};

export function cleanGuestName(raw: string): string {
  // Never add, remove or change "Dr." or any title. Only trim extra spaces.
  return String(raw ?? '').trim().replace(/\s+/g, ' ');
}

export interface CleanedPhoneResult {
  ok: boolean;
  phone: string;
  last10: string;
  reason?: string;
}

export function cleanPhoneNumber(raw: string): CleanedPhoneResult {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) {
    return { ok: false, phone: '', last10: '', reason: 'Missing phone number' };
  }
  let normalized = digits;
  if (digits.length === 10) {
    normalized = `91${digits}`;
  }
  if (normalized.length < 11) {
    return { ok: false, phone: '', last10: '', reason: `Too short (${digits.length} digits; need 10 or 11-15 with country code)` };
  }
  if (normalized.length > 15) {
    return { ok: false, phone: '', last10: '', reason: `Too long (${normalized.length} digits; maximum 15)` };
  }
  return {
    ok: true,
    phone: normalized,
    last10: normalized.slice(-10),
  };
}

export function sanitizePassPrefix(prefix: string | null | undefined): string {
  const cleaned = String(prefix ?? 'SSO')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (cleaned.length < 2) return 'SSO';
  return cleaned.slice(0, 4);
}

/**
 * Deterministic Pass ID:
 * HMAC-SHA256(secret, lowercase(name) + "|" + phone [+ "|" + attempt])
 * First 4 bytes % 10000 -> 4 digits
 * Next 3 bytes % 23 -> 3 lowercase letters from alphabet without i, l, o
 */
export function computePassId(
  secret: string,
  prefix: string,
  name: string,
  phone: string,
  attempt = 0,
): string {
  const safePrefix = sanitizePassPrefix(prefix);
  const canonicalName = cleanGuestName(name).toLowerCase();
  const base = `${canonicalName}|${phone}`;
  const message = attempt > 0 ? `${base}|${attempt}` : base;
  const hmac = crypto.createHmac('sha256', secret).update(message, 'utf8').digest();

  const numericPart = (hmac.readUInt32BE(0) % 10000).toString().padStart(4, '0');
  const l1 = PASS_ALPHABET[hmac[4] % PASS_ALPHABET.length];
  const l2 = PASS_ALPHABET[hmac[5] % PASS_ALPHABET.length];
  const l3 = PASS_ALPHABET[hmac[6] % PASS_ALPHABET.length];

  return `${safePrefix}${numericPart}${l1}${l2}${l3}`;
}

/**
 * Normalizes a scanned Pass ID coming from camera QR or a USB HID keyboard-wedge scanner:
 * - strips whitespace / CR / LF / control chars
 * - extracts Pass ID if a full /pass/<PassID>.png URL is scanned
 * - restores exact PREFIX + 4 digits + lowercase suffix casing even if Caps Lock was ON
 */
export function normalizeScannedPassId(raw: string): string {
  // Passes sent by the previous tool may carry an old "SSOEVT:" start before the Pass ID
  const cleaned = String(raw ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim().replace(/^SSOEVT:\s*/i, '');
  if (!cleaned) return '';

  const passPathMatch = cleaned.match(/\/pass\/([A-Za-z]{2,4}\d{4}[A-Za-z]{3})(?:\.png)?/i);
  const token = passPathMatch ? passPathMatch[1] : cleaned;

  const exactShape = token.match(/^([A-Za-z]{2,4})(\d{4})([A-Za-z]{3})$/);
  if (exactShape) {
    return `${exactShape[1].toUpperCase()}${exactShape[2]}${exactShape[3].toLowerCase()}`;
  }
  return token;
}

export function normalizeReplyPhrase(text: string): string {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Letters and digits only, so "Yes, I will attend!" and "✅ Yes I will attend" read the same. */
function looseReplyPhrase(text: string): string {
  return normalizeReplyPhrase(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function matchReplyIntent(
  candidates: string[],
  yesPhrases: string[],
  noPhrases: string[],
): 'yes' | 'no' | null {
  const yesSet = new Set(yesPhrases.map(normalizeReplyPhrase).filter(Boolean));
  const noSet = new Set(noPhrases.map(normalizeReplyPhrase).filter(Boolean));

  for (const raw of candidates) {
    const normalized = normalizeReplyPhrase(raw);
    if (!normalized) continue;
    if (yesSet.has(normalized)) return 'yes';
    if (noSet.has(normalized)) return 'no';
  }

  // Second pass: the same button text with different commas, full stops, dashes or an emoji still counts.
  const yesLoose = new Set(yesPhrases.map(looseReplyPhrase).filter(Boolean));
  const noLoose = new Set(noPhrases.map(looseReplyPhrase).filter(Boolean));
  for (const raw of candidates) {
    const loose = looseReplyPhrase(raw);
    if (!loose) continue;
    if (yesLoose.has(loose)) return 'yes';
    if (noLoose.has(loose)) return 'no';
  }
  return null;
}

export interface ExtractedWebhookSignals {
  senderPhonesLast10: string[];
  replyTexts: string[];
  statuses: Array<{
    status: 'sent' | 'delivered' | 'read' | 'failed';
    messageId?: string;
    recipientLast10?: string;
    errorCode?: string;
    errorDetail?: string;
  }>;
  eventIds: string[];
}

const TEXT_KEYS = new Set([
  'text',
  'body',
  'button_text',
  'buttontext',
  'payload',
  'title',
  'reply',
  'answer',
  'caption',
  'message_text',
  'interactive_reply',
]);

const PHONE_KEYS = new Set([
  'from',
  'sender',
  'phone',
  'mobile',
  'wa_id',
  'msisdn',
  'recipient',
  'recipient_id',
  'to',
  'contact_number',
  'user_phone',
]);

const ID_KEYS = new Set([
  'event_id',
  'webhook_id',
  'id',
  'message_id',
  'messageid',
  'msg_id',
  'msgid',
  'wamid',
  'request_id',
  'requestid',
]);

/**
 * Recursively searches any incoming Tubelight webhook JSON shape for
 * reply text candidates, sender phone numbers (last 10 digits), and delivery reports.
 */
export function extractWebhookSignals(payload: unknown): ExtractedWebhookSignals {
  const phones = new Set<string>();
  const texts: string[] = [];
  const statuses: ExtractedWebhookSignals['statuses'] = [];
  const eventIds = new Set<string>();

  // The person who replied (from / sender) is listed before the number the reply was sent to (our own
  // WhatsApp line), so screens show the guest's number and not ours.
  const recipientPhones = new Set<string>();
  const RECIPIENT_KEYS = new Set(['to', 'recipient', 'recipient_id']);
  const pushPhoneCandidate = (val: string, key = '') => {
    const digits = val.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 15) {
      if (RECIPIENT_KEYS.has(key)) recipientPhones.add(digits.slice(-10));
      else phones.add(digits.slice(-10));
    }
  };

  const walk = (node: unknown, parentKey = '', depth = 0) => {
    if (node == null || depth > 14) return;

    if (typeof node === 'string') {
      const k = parentKey.toLowerCase();
      if (PHONE_KEYS.has(k)) {
        pushPhoneCandidate(node, k);
      }
      if (TEXT_KEYS.has(k)) {
        const trimmed = node.trim();
        if (trimmed && trimmed.length <= 300) {
          texts.push(trimmed);
        }
      }
      if (ID_KEYS.has(k) && node.trim()) {
        eventIds.add(node.trim());
      }
      return;
    }

    if (typeof node === 'number') {
      const k = parentKey.toLowerCase();
      if (PHONE_KEYS.has(k)) {
        pushPhoneCandidate(String(node), k);
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, parentKey, depth + 1);
      }
      return;
    }

    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;

      // Detect delivery status object
      const statusCandidate =
        (typeof obj.status === 'string' && obj.status) ||
        (typeof obj.delivery_status === 'string' && obj.delivery_status) ||
        (typeof obj.deliveryStatus === 'string' && obj.deliveryStatus) ||
        (typeof obj.message_status === 'string' && obj.message_status) ||
        (typeof obj.messageStatus === 'string' && obj.messageStatus) ||
        (typeof obj.dlr_status === 'string' && obj.dlr_status) ||
        (typeof obj.dlrStatus === 'string' && obj.dlrStatus) ||
        (typeof obj.state === 'string' && obj.state) ||
        '';
      const rawStatusLower = statusCandidate.toLowerCase().trim();
      const normalizedStatus: 'sent' | 'delivered' | 'read' | 'failed' | null =
        rawStatusLower === 'sent' || rawStatusLower === 'delivered' || rawStatusLower === 'read' || rawStatusLower === 'failed'
          ? rawStatusLower
          : rawStatusLower === 'undelivered' ||
              rawStatusLower === 'not_delivered' ||
              rawStatusLower === 'rejected' ||
              rawStatusLower === 'bounced' ||
              rawStatusLower === 'fail' ||
              rawStatusLower === 'failure' ||
              rawStatusLower === 'error'
            ? 'failed'
            : null;
      if (normalizedStatus) {
        const msgId =
          (typeof obj.message_id === 'string' && obj.message_id) ||
          (typeof obj.messageId === 'string' && obj.messageId) ||
          (typeof obj.msg_id === 'string' && obj.msg_id) ||
          (typeof obj.msgId === 'string' && obj.msgId) ||
          (typeof obj.wamid === 'string' && obj.wamid) ||
          (typeof obj.id === 'string' && obj.id) ||
          (typeof obj.request_id === 'string' && obj.request_id) ||
          (typeof obj.requestId === 'string' && obj.requestId) ||
          undefined;
        const recipientRaw =
          (typeof obj.recipient_id === 'string' && obj.recipient_id) ||
          (typeof obj.recipientId === 'string' && obj.recipientId) ||
          (typeof obj.to === 'string' && obj.to) ||
          (typeof obj.phone === 'string' && obj.phone) ||
          (typeof obj.mobile === 'string' && obj.mobile) ||
          (typeof obj.msisdn === 'string' && obj.msisdn) ||
          (typeof obj.recipient === 'string' && obj.recipient) ||
          '';
        const recipientDigits = recipientRaw.replace(/\D/g, '');

        const firstErrItem = Array.isArray(obj.errors) && obj.errors.length > 0 ? obj.errors[0] : undefined;
        const firstErrObj =
          firstErrItem && typeof firstErrItem === 'object' ? (firstErrItem as Record<string, unknown>) : undefined;
        const singleErrObj =
          obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : undefined;

        const errorCodeRaw =
          obj.error_code ??
          obj.errorCode ??
          obj.err_code ??
          obj.code ??
          singleErrObj?.code ??
          singleErrObj?.error_code ??
          firstErrObj?.code ??
          firstErrObj?.error_code;

        const firstErrDetails =
          firstErrObj?.error_data && typeof firstErrObj.error_data === 'object'
            ? (firstErrObj.error_data as Record<string, unknown>).details
            : undefined;
        const singleErrDetails =
          singleErrObj?.error_data && typeof singleErrObj.error_data === 'object'
            ? (singleErrObj.error_data as Record<string, unknown>).details
            : undefined;

        const errorMsgRaw =
          obj.error_message ??
          obj.errorMessage ??
          obj.error_detail ??
          obj.errorDetail ??
          obj.error_reason ??
          obj.errorReason ??
          obj.error_description ??
          obj.reason ??
          obj.description ??
          obj.details ??
          obj.message ??
          singleErrDetails ??
          singleErrObj?.message ??
          singleErrObj?.title ??
          firstErrDetails ??
          firstErrObj?.message ??
          firstErrObj?.title ??
          (typeof firstErrItem === 'string' ? firstErrItem : undefined) ??
          (typeof obj.error === 'string' ? obj.error : undefined);

        statuses.push({
          status: normalizedStatus,
          messageId: msgId,
          recipientLast10: recipientDigits.length >= 10 ? recipientDigits.slice(-10) : undefined,
          errorCode: errorCodeRaw != null && String(errorCodeRaw).trim() !== '' ? String(errorCodeRaw).trim() : undefined,
          errorDetail: errorMsgRaw != null && String(errorMsgRaw).trim() !== '' ? String(errorMsgRaw).trim().slice(0, 300) : undefined,
        });
      }

      for (const [k, v] of Object.entries(obj)) {
        walk(v, k, depth + 1);
      }
    }
  };

  walk(payload);

  return {
    senderPhonesLast10: [...phones, ...[...recipientPhones].filter((p) => !phones.has(p))],
    replyTexts: texts,
    statuses,
    eventIds: Array.from(eventIds),
  };
}

export function explainWhatsAppError(rawText: string, errorCode?: string | null): string {
  const codeTrimmed = String(errorCode ?? '').trim();
  const combined = `${codeTrimmed} ${rawText ?? ''}`;
  if (combined.includes('132000')) {
    if (/header|image|media/i.test(combined)) {
      return 'Error 132000: The number of fill-in values does not match the template. If the template has a picture at the top, choose "Upload personalised image" and upload the picture; if it has no picture, choose "No image".';
    }
    return 'Error 132000: The number of fill-in values does not match the template.';
  }
  if (combined.includes('132001')) {
    return 'Error 132001: This template name or language does not exist at WhatsApp, usually because the template was just edited and is under review again.';
  }
  if (combined.includes('132012')) {
    return 'Error 132012: The picture at the top of the template does not match what was sent. If the template has a picture at the top, choose "Upload personalised image" and upload the picture, and make sure the picture link opens publicly; if it has no picture, choose "No image".';
  }
  if (combined.includes('131049')) {
    return 'Error 131049: WhatsApp skipped this Marketing message due to Meta per-user frequency capping. Try another number or wait before resending.';
  }
  if (combined.includes('131026')) {
    return 'Error 131026: Message undeliverable. The number may not be registered on WhatsApp or could not receive template messages.';
  }
  if (combined.includes('131047')) {
    return 'Error 131047: Re-engagement window closed; send an approved template instead.';
  }
  if (combined.includes('131008') || combined.includes('131009')) {
    return 'Error 131008/131009: A required template parameter is missing or invalid.';
  }
  if (combined.includes('130472')) {
    return 'Error 130472: This WhatsApp number is temporarily blocked from receiving marketing templates unless they message your WhatsApp number first.';
  }
  if (combined.includes('131056') || combined.includes('130429')) {
    return 'Rate limit reached at WhatsApp. Slow down the sending speed or wait a moment before retrying.';
  }
  if (combined.includes('401') || combined.toLowerCase().includes('unauthorized')) {
    return 'Tubelight sign-in failed or expired. Check your Tubelight username and password in Settings.';
  }
  const base = (rawText || 'Delivery failed.').slice(0, 300);
  if (codeTrimmed && !base.includes(codeTrimmed)) {
    return `Error ${codeTrimmed}: ${base}`.slice(0, 300);
  }
  return base;
}

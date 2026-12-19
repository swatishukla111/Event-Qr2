import type Database from 'better-sqlite3';
import { decryptSettingValue, encryptSettingValue } from './db.ts';
import { explainWhatsAppError } from './domain.ts';
import { nowUtcIso } from './time.ts';

const TUBELIGHT_LOGIN_URL = 'https://portal.tubelightcommunications.com/api/authentication/login';
const TUBELIGHT_SEND_URL = 'https://portal.tubelightcommunications.com/whatsapp/api/v1/bulk/send';
const TUBELIGHT_TEMPLATES_URL = 'https://portal.tubelightcommunications.com/whatsapp/api/v1/retreive/template';

export interface TubelightCredentials {
  username: string;
  password: string;
  source: 'env' | 'settings' | 'none';
}

export function getTubelightCredentials(db: Database.Database): TubelightCredentials {
  const envUser = process.env['TUBELIGHT_USERNAME']?.trim() ?? '';
  const envPass = process.env['TUBELIGHT_PASSWORD'] ?? '';
  if (envUser && envPass) {
    return { username: envUser, password: envPass, source: 'env' };
  }

  const userRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('tubelight_username') as
    | { value: string }
    | undefined;
  const passRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('tubelight_password_enc') as
    | { value: string }
    | undefined;

  if (userRow?.value && passRow?.value) {
    const decrypted = decryptSettingValue(db, passRow.value);
    if (decrypted) {
      return { username: userRow.value, password: decrypted, source: 'settings' };
    }
  }

  return { username: userRow?.value ?? '', password: '', source: 'none' };
}

export function saveTubelightCredentials(db: Database.Database, username: string, password?: string): void {
  const now = nowUtcIso();
  db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run('tubelight_username', username.trim(), now);

  if (password && password.trim()) {
    const enc = encryptSettingValue(db, password);
    db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run('tubelight_password_enc', enc, now);
  }

  // Clear cached token when credentials change
  db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run('tubelight_token', 'tubelight_token_expires_at');
}

export function clearTubelightTokenCache(db: Database.Database): void {
  db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run('tubelight_token', 'tubelight_token_expires_at');
}

function getCachedToken(db: Database.Database): string | null {
  const tokenRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('tubelight_token') as
    | { value: string }
    | undefined;
  const expRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('tubelight_token_expires_at') as
    | { value: string }
    | undefined;

  if (!tokenRow?.value || !expRow?.value) return null;
  const expiresAt = Date.parse(expRow.value);
  if (Number.isNaN(expiresAt) || Date.now() >= expiresAt - 60_000) {
    return null;
  }
  return tokenRow.value;
}

export async function loginTubelight(
  db: Database.Database,
  forceRefresh = false,
): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
  if (!forceRefresh) {
    const cached = getCachedToken(db);
    if (cached) return { ok: true, accessToken: cached };
  }

  const creds = getTubelightCredentials(db);
  if (!creds.username || !creds.password) {
    return {
      ok: false,
      error: 'Tubelight username and password are not configured yet.',
    };
  }

  try {
    const res = await fetch(TUBELIGHT_LOGIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: creds.username,
        password: creds.password,
        validityTime: 120,
      }),
      signal: AbortSignal.timeout(12000),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      // keep rawText
    }

    const token =
      (typeof parsed.accessToken === 'string' && parsed.accessToken) ||
      (typeof parsed.access_token === 'string' && parsed.access_token) ||
      (typeof parsed.token === 'string' && parsed.token) ||
      '';

    if (!res.ok || !token) {
      const msg =
        (typeof parsed.message === 'string' && parsed.message) ||
        (typeof parsed.error === 'string' && parsed.error) ||
        rawText ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        error: explainWhatsAppError(msg, String(res.status)),
      };
    }

    const now = nowUtcIso();
    const expiresAt = new Date(Date.now() + 110 * 60 * 1000).toISOString();
    db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run('tubelight_token', token, now);
    db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run('tubelight_token_expires_at', expiresAt, now);

    return { ok: true, accessToken: token };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach Tubelight login endpoint.',
    };
  }
}

export type TemplateBodyVarsMode = 'none' | 'guest_name' | 'guest_name_and_note';

export interface SendTemplateParams {
  toPhone: string;
  guestName: string;
  templateName: string;
  language: string;
  headerImageUrl?: string;
  practiceMode: boolean;
  bodyVarsMode?: TemplateBodyVarsMode;
  personalNote?: string;
  bodyParamsOverride?: string[];
  /** Check-in / Thank-you: attach the picture only when the template is known to have a picture at the top. */
  headerOptional?: boolean;
}

export interface SendTemplateResult {
  ok: boolean;
  practice?: boolean;
  limitReached?: boolean;
  providerMessageId?: string;
  errorCode?: string;
  rawSnippet: string;
  friendlyError?: string;
}

export function isLimitOrQuotaError(errorCode?: string | null, rawMessage?: string | null): boolean {
  const code = String(errorCode ?? '').trim();
  const msg = String(rawMessage ?? '').toLowerCase();
  if (code === '429' || code === '130429' || code === '131048' || code === '131056' || code === '131049') {
    return true;
  }
  return (
    msg.includes('daily limit') ||
    msg.includes('messaging limit') ||
    msg.includes('limit exceeded') ||
    msg.includes('limit reached') ||
    msg.includes('limit expired') ||
    msg.includes('quota') ||
    msg.includes('too many requests') ||
    msg.includes('rate limit') ||
    msg.includes('insufficient balance') ||
    msg.includes('insufficient credit')
  );
}

export function parseTubelightFailure(
  status: number,
  rawText: string,
  parsed: Record<string, unknown> | null,
): {
  failed: boolean;
  errorCode: string;
  message: string;
} {
  if (status < 200 || status >= 300) {
    const code = parsed?.error_code ?? parsed?.errorCode ?? parsed?.code ?? status;
    return {
      failed: true,
      errorCode: String(code),
      message: rawText.slice(0, 300) || `HTTP ${status}`,
    };
  }

  const FAIL_STATUS_STRINGS = new Set([
    'error',
    'failed',
    'fail',
    'failure',
    'rejected',
    'invalid',
    'undelivered',
    'not_sent',
    'denied',
  ]);

  const checkObj = (obj: Record<string, unknown>): { failed: boolean; errorCode: string; message: string } | null => {
    const rawStatus = obj.status ?? obj.delivery_status ?? obj.message_status ?? obj.dlr_status ?? obj.state;
    const pStatus = typeof rawStatus === 'string' ? rawStatus.toLowerCase().trim() : '';
    const httpLikeStatus = Number(obj.statusCode ?? obj.status_code ?? NaN);
    const statusFailed =
      rawStatus === false ||
      rawStatus === 0 ||
      (typeof rawStatus === 'number' && rawStatus >= 400) ||
      (Number.isFinite(httpLikeStatus) && httpLikeStatus >= 400) ||
      FAIL_STATUS_STRINGS.has(pStatus);

    const successFailed =
      obj.success === false ||
      (typeof obj.success === 'string' && obj.success.toLowerCase().trim() === 'false') ||
      obj.ok === false;

    const hasErrorsArray = Array.isArray(obj.errors) && obj.errors.length > 0;
    const hasErrorObj =
      Boolean(obj.error) ||
      (obj.errors != null && typeof obj.errors === 'object' && !Array.isArray(obj.errors) && Object.keys(obj.errors as object).length > 0);
    const errCodeCand = obj.error_code ?? obj.errorCode ?? obj.err_code;
    const numericCode = Number(obj.code ?? NaN);
    const hasErrorCode =
      (errCodeCand != null && String(errCodeCand).trim() !== '' && String(errCodeCand).trim() !== '0') ||
      (Number.isFinite(numericCode) && numericCode >= 400);

    if (statusFailed || successFailed || hasErrorsArray || hasErrorObj || hasErrorCode) {
      const firstErr = hasErrorsArray ? (obj.errors as unknown[])[0] : null;
      const firstErrObj = firstErr && typeof firstErr === 'object' ? (firstErr as Record<string, unknown>) : null;
      const singleErrObj = obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
      const firstErrDataDetails =
        firstErrObj?.error_data && typeof firstErrObj.error_data === 'object'
          ? (firstErrObj.error_data as Record<string, unknown>).details
          : undefined;
      const singleErrDataDetails =
        singleErrObj?.error_data && typeof singleErrObj.error_data === 'object'
          ? (singleErrObj.error_data as Record<string, unknown>).details
          : undefined;

      const errField =
        typeof obj.error === 'string'
          ? obj.error
          : singleErrObj
            ? singleErrDataDetails ?? singleErrObj.message ?? singleErrObj.title ?? JSON.stringify(obj.error)
            : firstErr
              ? typeof firstErr === 'string'
                ? firstErr
                : firstErrDataDetails ?? firstErrObj?.message ?? firstErrObj?.title ?? JSON.stringify(firstErr)
              : typeof obj.error_message === 'string'
                ? obj.error_message
                : typeof obj.errorMessage === 'string'
                  ? obj.errorMessage
                  : typeof obj.reason === 'string'
                    ? obj.reason
                    : typeof obj.details === 'string'
                      ? obj.details
                      : typeof obj.message === 'string'
                        ? obj.message
                        : rawText;
      const code =
        errCodeCand ??
        (Number.isFinite(numericCode) && numericCode >= 400 ? obj.code : undefined) ??
        singleErrObj?.code ??
        firstErrObj?.code ??
        (Number.isFinite(httpLikeStatus) && httpLikeStatus >= 400 ? httpLikeStatus : '');
      return {
        failed: true,
        errorCode: String(code ?? ''),
        message: String(errField || rawText).slice(0, 300),
      };
    }
    return null;
  };

  const inspectDeep = (node: unknown, depth = 0): { failed: boolean; errorCode: string; message: string } | null => {
    if (!node || depth > 5) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = inspectDeep(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      const direct = checkObj(obj);
      if (direct) return direct;
      for (const val of Object.values(obj)) {
        if (val && typeof val === 'object') {
          const hit = inspectDeep(val, depth + 1);
          if (hit) return hit;
        }
      }
    }
    return null;
  };

  if (parsed) {
    const hit = inspectDeep(parsed);
    if (hit) return hit;
  } else if (rawText.trim() && /132000|localizable_params|<html|unauthorized|rejected|failed/i.test(rawText)) {
    return {
      failed: true,
      errorCode: rawText.includes('132000') ? '132000' : '',
      message: rawText.slice(0, 300),
    };
  }

  return { failed: false, errorCode: '', message: '' };
}

export function extractMessageId(parsed: Record<string, unknown> | null): string {
  if (!parsed) return '';
  const pickId = (obj: Record<string, unknown>): string => {
    for (const k of ['wamid', 'message_id', 'messageId', 'msg_id', 'id', 'request_id', 'requestId']) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  const rootHit = pickId(parsed);
  if (rootHit) return rootHit;

  for (const listKey of ['messages', 'results', 'data'] as const) {
    const val = parsed[listKey];
    if (Array.isArray(val) && val[0] && typeof val[0] === 'object') {
      const hit = pickId(val[0] as Record<string, unknown>);
      if (hit) return hit;
    }
  }

  for (const nestedKey of ['data', 'response', 'result'] as const) {
    const nested = parsed[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const hit = pickId(nested as Record<string, unknown>);
      if (hit) return hit;
    }
  }
  return '';
}

export interface TubelightTemplateItem {
  name: string;
  language: string;
  status: string;
  category: string;
  bodyParamCount: number | null;
  headerFormat: string;
  /** True when Tubelight's list really stated the language (not our 'en' default). */
  languageExplicit?: boolean;
}

function parseComponentsValue(val: unknown): unknown[] | null {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function countTemplatePlaceholders(text: string): number {
  const matches = text.match(/\{\{\s*\d+\s*\}\}/g);
  if (!matches) return 0;
  const unique = new Set(matches.map((m) => m.replace(/\s+/g, '')));
  return unique.size;
}

export function inspectTemplateMetadata(obj: Record<string, unknown>): {
  bodyParamCount: number | null;
  headerFormat: string;
} {
  let bodyParamCount: number | null = null;
  let headerFormat = 'UNKNOWN';

  const nestedTemplate =
    obj.template && typeof obj.template === 'object' ? (obj.template as Record<string, unknown>) : undefined;
  const components =
    parseComponentsValue(obj.components) ??
    parseComponentsValue(nestedTemplate?.components) ??
    parseComponentsValue(obj.template_components);

  if (components) {
    let hasHeader = false;
    for (const rawComp of components) {
      if (!rawComp || typeof rawComp !== 'object') continue;
      const comp = rawComp as Record<string, unknown>;
      const type = String(comp.type ?? '').toUpperCase().trim();
      if (type === 'HEADER') {
        hasHeader = true;
        headerFormat = String(comp.format ?? 'TEXT').toUpperCase().trim() || 'TEXT';
      } else if (type === 'BODY') {
        const bodyStr =
          (typeof comp.text === 'string' && comp.text) ||
          (typeof comp.body === 'string' && comp.body) ||
          (typeof comp.content === 'string' && comp.content) ||
          null;
        if (bodyStr !== null) {
          bodyParamCount = countTemplatePlaceholders(bodyStr);
        }
      }
    }
    if (!hasHeader) {
      headerFormat = 'NONE';
    }
  }

  if (bodyParamCount === null) {
    const directCandidates = [
      obj.body,
      obj.template_body,
      obj.body_text,
      obj.bodyText,
      obj.templateBody,
      obj.text,
      obj.content,
      obj.message,
      nestedTemplate?.body,
      nestedTemplate?.body_text,
      nestedTemplate?.text,
    ];
    const directBody = directCandidates.find((c): c is string => typeof c === 'string');
    if (directBody !== undefined) {
      bodyParamCount = countTemplatePlaceholders(directBody);
    }
  }

  if (headerFormat === 'UNKNOWN' && typeof obj.header_type === 'string' && obj.header_type.trim()) {
    headerFormat = obj.header_type.toUpperCase().trim();
  }

  return { bodyParamCount, headerFormat };
}

let cachedTemplates: { fetchedAt: number; items: TubelightTemplateItem[] } | null = null;

async function getTemplateSpec(
  db: Database.Database,
  templateName: string,
  language: string,
): Promise<TubelightTemplateItem | null> {
  const now = Date.now();
  if (!cachedTemplates || now - cachedTemplates.fetchedAt > 5 * 60_000) {
    const res = await fetchTubelightTemplates(db);
    if (res.ok) {
      cachedTemplates = { fetchedAt: now, items: res.templates };
    }
  }
  const items = cachedTemplates?.items ?? [];
  const targetName = templateName.trim().toLowerCase();
  const targetLang = (language.trim() || 'en').toLowerCase();
  return (
    items.find((t) => t.name.toLowerCase() === targetName && t.language.toLowerCase() === targetLang) ??
    items.find((t) => t.name.toLowerCase() === targetName) ??
    null
  );
}

/**
 * True when the approved WhatsApp template has a picture at the top.
 * WhatsApp rejects such a template if no picture link is sent with it.
 * Returns false when the template details are not known.
 */
export async function templateNeedsHeaderImage(
  db: Database.Database,
  templateName: string,
  language: string,
): Promise<boolean> {
  try {
    let spec = await getTemplateSpec(db, templateName, language);
    if (!spec) {
      // Not in the remembered list (for example a template approved a minute ago): ask Tubelight once more.
      const fresh = await fetchTubelightTemplates(db);
      if (fresh.ok) {
        spec = await getTemplateSpec(db, templateName, language);
      }
    }
    return spec?.headerFormat === 'IMAGE';
  } catch {
    return false;
  }
}

export const HEADER_IMAGE_REQUIRED_MESSAGE =
  'This WhatsApp template has a picture at the top, so a picture must be sent with it. Under "Header image / QR attachment" choose "Upload personalised image" and upload the picture (or pick another picture option), then send again.';

/**
 * WhatsApp refuses a message whose blank holds a line break, a tab or more than four spaces in a row
 * (it is accepted first and dropped afterwards). Names pasted from Excel often carry these.
 */
export function cleanTemplateParam(value: string): string {
  return String(value ?? '')
    .replace(/[\r\n\t\u00a0\u200b-\u200d\ufeff]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function resolveTemplateBodyParams(
  bodyVarsMode: TemplateBodyVarsMode | undefined,
  guestName: string,
  detectedBodyParamCount?: number | null,
  personalNote?: string,
): string[] {
  if (bodyVarsMode === 'none') {
    return [];
  }
  if (bodyVarsMode === 'guest_name') {
    return guestName ? [guestName] : [];
  }
  if (bodyVarsMode === 'guest_name_and_note') {
    const note = (personalNote ?? '').trim();
    if (detectedBodyParamCount === 0) {
      return [];
    }
    if (detectedBodyParamCount === 1) {
      return guestName ? [guestName] : [];
    }
    const first = guestName || 'Guest';
    return note ? [first, note] : [first];
  }
  if (detectedBodyParamCount === 0) {
    return [];
  }
  if (detectedBodyParamCount && detectedBodyParamCount > 1) {
    return guestName ? [guestName, ...Array(detectedBodyParamCount - 1).fill(guestName)] : [];
  }
  return guestName ? [guestName] : [];
}

export async function sendWhatsAppTemplate(
  db: Database.Database,
  params: SendTemplateParams,
): Promise<SendTemplateResult> {
  if (params.practiceMode) {
    return {
      ok: true,
      practice: true,
      providerMessageId: `practice_${Date.now()}`,
      rawSnippet: `Practice mode: would send template "${params.templateName}" (${params.language}) to ${params.toPhone}`,
    };
  }

  if (!params.templateName.trim()) {
    return {
      ok: false,
      errorCode: 'MISSING_TEMPLATE',
      rawSnippet: 'Template name is blank in Event Settings.',
      friendlyError: 'Template name is blank in Event Settings.',
    };
  }

  // Inspect template metadata if available (used for header detection and fallback param count)
  let spec: TubelightTemplateItem | null = null;
  try {
    spec = await getTemplateSpec(db, params.templateName, params.language);
  } catch {
    spec = null;
  }

  let bodyParams: string[] = Array.isArray(params.bodyParamsOverride)
    ? params.bodyParamsOverride
    : resolveTemplateBodyParams(params.bodyVarsMode, params.guestName, spec?.bodyParamCount, params.personalNote);

  if (!Array.isArray(params.bodyParamsOverride) && spec?.bodyParamCount != null) {
    if (spec.bodyParamCount === 0) {
      bodyParams = [];
    } else if (spec.bodyParamCount === 1 && bodyParams.length !== 1) {
      bodyParams = [params.guestName || 'Guest'];
    } else if (spec.bodyParamCount > 1 && bodyParams.length !== spec.bodyParamCount) {
      // The template needs more (or fewer) blanks filled than we have: fill every blank with the guest name
      const wanted = spec.bodyParamCount;
      const have = bodyParams;
      bodyParams = Array.from({ length: wanted }, (_, i) => have[i] ?? (params.guestName || 'Guest'));
    }
  }

  bodyParams = bodyParams.map((p) => cleanTemplateParam(p) || 'Guest');

  const headerDisabled = spec?.headerFormat === 'NONE' || spec?.headerFormat === 'TEXT';
  let headerParams: string[] = !headerDisabled && params.headerImageUrl ? [params.headerImageUrl] : [];
  // Check-in and Thank-you templates are usually plain text: send them without a picture unless the
  // template is known to have a picture at the top.
  if (params.headerOptional && spec?.headerFormat !== 'IMAGE') headerParams = [];
  // A template saved in Tubelight under another language code (for example en_US) is sent with that code,
  // otherwise WhatsApp says the template does not exist.
  const wantedLanguage = params.language.trim() || 'en';
  const sendLanguage =
    spec?.languageExplicit && spec.language.trim() && spec.language.trim().toLowerCase() !== wantedLanguage.toLowerCase()
      ? spec.language.trim()
      : wantedLanguage;

  const doPost = async (accessToken: string) => {
    const payload = {
      to: [params.toPhone],
      message: {
        template_name: params.templateName.trim(),
        language: sendLanguage,
        type: 'template',
        body_params: bodyParams,
        header_params: headerParams,
      },
    };

    const res = await fetch(TUBELIGHT_SEND_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    return { status: res.status, rawText, parsed };
  };

  let auth = await loginTubelight(db, false);
  if (!auth.ok || !auth.accessToken) {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      rawSnippet: (auth.error ?? 'Tubelight sign-in failed').slice(0, 400),
      friendlyError: auth.error ?? 'Tubelight sign-in failed',
    };
  }

  try {
    let attempt = await doPost(auth.accessToken);

    // Retry once on 401 or 403 by signing in again
    if (attempt.status === 401 || attempt.status === 403) {
      auth = await loginTubelight(db, true);
      if (!auth.ok || !auth.accessToken) {
        return {
          ok: false,
          errorCode: String(attempt.status),
          rawSnippet: (auth.error ?? 'Re-authentication failed').slice(0, 400),
          friendlyError: auth.error ?? 'Re-authentication failed',
        };
      }
      attempt = await doPost(auth.accessToken);
    }

    let check = parseTubelightFailure(attempt.status, attempt.rawText, attempt.parsed);

    // When the template's details are not known for sure, a refusal is usually a mismatch in the picture or
    // in the number of blanks. Try the other sensible combinations once each before giving up.
    if (check.failed && !isLimitOrQuotaError(check.errorCode, `${check.message} ${attempt.rawText.slice(0, 400)}`)) {
      const firstHeader = headerParams;
      const firstBody = bodyParams;
      const headerAlt: string[] | null =
        firstHeader.length > 0
          ? spec?.headerFormat !== 'IMAGE'
            ? []
            : null
          : params.headerImageUrl && !headerDisabled
            ? [params.headerImageUrl]
            : null;
      const bodyAlt: string[] | null =
        !Array.isArray(params.bodyParamsOverride) && spec?.bodyParamCount == null
          ? firstBody.length > 0
            ? []
            : [params.guestName || 'Guest']
          : null;
      const combos: Array<[string[], string[]]> = [];
      if (headerAlt) combos.push([headerAlt, firstBody]);
      if (bodyAlt) combos.push([firstHeader, bodyAlt]);
      if (headerAlt && bodyAlt) combos.push([headerAlt, bodyAlt]);
      for (const [h, b] of combos) {
        headerParams = h;
        bodyParams = b;
        const retry = await doPost(auth.accessToken);
        const retryCheck = parseTubelightFailure(retry.status, retry.rawText, retry.parsed);
        if (!retryCheck.failed) {
          attempt = retry;
          check = retryCheck;
          break;
        }
      }
    }
    const snippet = attempt.rawText.slice(0, 400);

    if (check.failed) {
      const limitReached = isLimitOrQuotaError(check.errorCode, `${check.message} ${snippet}`);
      return {
        ok: false,
        limitReached,
        errorCode: check.errorCode,
        rawSnippet: snippet,
        friendlyError: explainWhatsAppError(check.message, check.errorCode),
      };
    }

    return {
      ok: true,
      providerMessageId: extractMessageId(attempt.parsed),
      rawSnippet: snippet || 'Accepted (HTTP 200, empty body)',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error calling Tubelight';
    return {
      ok: false,
      errorCode: 'NETWORK_ERROR',
      rawSnippet: msg.slice(0, 400),
      friendlyError: msg.slice(0, 300),
    };
  }
}

export async function fetchTubelightTemplates(
  db: Database.Database,
): Promise<{ ok: boolean; templates: TubelightTemplateItem[]; error?: string }> {
  let auth = await loginTubelight(db, false);
  if (!auth.ok || !auth.accessToken) {
    return { ok: false, templates: [], error: auth.error || 'Tubelight sign-in failed' };
  }

  const doFetch = async (token: string) => {
    const res = await fetch(TUBELIGHT_TEMPLATES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: res.status, text, parsed };
  };

  try {
    let attempt = await doFetch(auth.accessToken);
    if (attempt.status === 401 || attempt.status === 403) {
      auth = await loginTubelight(db, true);
      if (!auth.ok || !auth.accessToken) {
        return { ok: false, templates: [], error: auth.error || 'Tubelight re-authentication failed' };
      }
      attempt = await doFetch(auth.accessToken);
    }

    if (attempt.status < 200 || attempt.status >= 300) {
      return {
        ok: false,
        templates: [],
        error: explainWhatsAppError(attempt.text, String(attempt.status)),
      };
    }

    const rawList: unknown[] = [];
    const collectArrays = (node: unknown, depth = 0) => {
      if (!node || depth > 5) return;
      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && typeof item === 'object') rawList.push(item);
        }
        return;
      }
      if (typeof node === 'object') {
        for (const val of Object.values(node as Record<string, unknown>)) {
          if (Array.isArray(val) || (val && typeof val === 'object')) {
            collectArrays(val, depth + 1);
          }
        }
      }
    };
    collectArrays(attempt.parsed);

    const seen = new Set<string>();
    const templates: TubelightTemplateItem[] = [];
    for (const item of rawList) {
      const obj = item as Record<string, unknown>;
      const name = String(obj.template_name ?? obj.name ?? obj.templateName ?? '').trim();
      if (!name) continue;
      const language = String(obj.language ?? obj.lang ?? 'en').trim() || 'en';
      const status = String(obj.status ?? obj.state ?? '').trim();
      const category = String(obj.category ?? '').trim();
      const meta = inspectTemplateMetadata(obj);
      const key = `${name}:${language}`;
      if (seen.has(key)) continue;
      seen.add(key);
      templates.push({
        name,
        language,
        languageExplicit: obj.language != null || obj.lang != null,
        status,
        category,
        bodyParamCount: meta.bodyParamCount,
        headerFormat: meta.headerFormat,
      });
    }

    cachedTemplates = { fetchedAt: Date.now(), items: templates };
    return { ok: true, templates };
  } catch (err) {
    return {
      ok: false,
      templates: [],
      error: err instanceof Error ? err.message : 'Unable to fetch templates from Tubelight.',
    };
  }
}

export async function fetchTubelightDeliveryStatus(
  db: Database.Database,
  query: { providerMessageId?: string; phone?: string; templateName?: string },
): Promise<{
  found: boolean;
  status?: 'sent' | 'delivered' | 'read' | 'failed';
  errorCode?: string;
  errorDetail?: string;
  rawSnippet?: string;
}> {
  const creds = getTubelightCredentials(db);
  if (!creds.username || !creds.password) {
    return { found: false };
  }

  const reportUrl =
    process.env['TUBELIGHT_DLR_URL']?.trim() ||
    'https://portal.tubelightcommunications.com/whatsapp/api/v1/report';

  const auth = await loginTubelight(db, false);
  if (!auth.ok || !auth.accessToken) {
    return { found: false };
  }

  try {
    const today = new Date().toISOString().slice(0, 10);
    const res = await fetch(reportUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
      body: JSON.stringify({
        page: 0,
        size: 20,
        fromDate: today,
        toDate: today,
        mobileNumber: query.phone || undefined,
        messageId: query.providerMessageId || undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      return { found: false };
    }

    const rawText = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { found: false };
    }

    const { extractWebhookSignals } = await import('./domain.ts');
    const signals = extractWebhookSignals(parsed);
    const last10 = (query.phone || '').replace(/\D/g, '').slice(-10);
    const match =
      (query.providerMessageId
        ? signals.statuses.find((s) => s.messageId === query.providerMessageId)
        : undefined) ??
      (last10 ? signals.statuses.find((s) => s.recipientLast10 === last10) : undefined);

    if (!match) {
      return { found: false };
    }

    return {
      found: true,
      status: match.status,
      errorCode: match.errorCode,
      errorDetail: match.errorDetail,
      rawSnippet: rawText.slice(0, 400),
    };
  } catch {
    return { found: false };
  }
}

import type Database from 'better-sqlite3';
import type ExcelJS from 'exceljs';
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

export interface DetectedGuestHeaderInfo {
  headerRowIndex: number;
  score: number;
  headers: string[];
  nameIdx: number;
  phoneIdx: number;
  remarksIdx: number;
  hasQrOrHistoryColumns: boolean;
}

export interface ExtractedWorksheetData {
  sheetName: string;
  availableSheets: string[];
  rows: string[][];
  csvText: string;
  headerInfo: DetectedGuestHeaderInfo;
}

export interface ParsedHistoryRowFields {
  hasAnyHistoryColumns: boolean;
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

export function normalizeHeaderKey(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
}

export function formatExcelCellForCsv(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return '';
    const yyyy = val.getUTCFullYear();
    const mm = String(val.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(val.getUTCDate()).padStart(2, '0');
    const hh = String(val.getUTCHours()).padStart(2, '0');
    const min = String(val.getUTCMinutes()).padStart(2, '0');
    const sec = String(val.getUTCSeconds()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('error' in obj && obj.error !== undefined) {
      return '';
    }
    if (Array.isArray(obj.richText)) {
      return obj.richText.map((part) => String((part as Record<string, unknown>)?.text ?? '')).join('');
    }
    if ('result' in obj && obj.result !== undefined) {
      return formatExcelCellForCsv(obj.result);
    }
    if ('text' in obj && obj.text !== undefined) {
      return String(obj.text);
    }
    if ('formula' in obj) {
      return '';
    }
  }
  return String(val);
}

const NAME_ALIASES = [
  'name',
  'guest name',
  'doctor name',
  'full name',
  'attendee name',
  'invitee name',
  'patient name',
  'delegate name',
];

const PHONE_ALIASES = [
  'phone',
  'phone number',
  'mobile',
  'mobile number',
  'whatsapp',
  'whatsapp number',
  'contact',
  'contact number',
  'telephone',
  'cell',
];

const PASS_ID_ALIASES = ['pass id', 'passid', 'qr id', 'qr pass id', 'ticket id'];

const INVITE_AT_ALIASES = [
  'invite sent at',
  'invite at',
  'invited at',
  'invite time',
  'invite time ist',
  'invite time (ist)',
  'invitation sent at',
];

const INVITE_STATUS_ALIASES = [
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
  'whatsapp invitation',
  'whatsapp invite',
  'wa invite',
];

const INVITE_SENT_ONLY_ALIASES = [
  'invite sent',
  'invite send or not',
  'invite sent or not',
  'invited',
  'whatsapp invitation',
  'whatsapp invite',
  'wa invite',
];

const RSVP_ALIASES = [
  'rsvp',
  'rsvp status',
  'pro outcome',
  'invitation outcome',
  'telecaller status',
  'telecaller outcome',
  'rsvp reply',
  'attending',
  'confirmation',
  'response',
];

const RSVP_AT_ALIASES = ['rsvp at', 'rsvp time', 'rsvp time ist', 'rsvp time (ist)'];

const PASS_AT_ALIASES = [
  'qr pass sent at',
  'qr sent at',
  'pass sent at',
  'qr pass time',
  'qr pass time (ist)',
  'qr pass time ist',
  'pass at',
  'qr sent',
  'qr sent time',
  'main event qr',
  'main event qr status',
  'event qr',
  'qr pass',
  'qr pass sent',
  'pass sent',
  'qr status',
  'qr code sent',
  'qr code',
  'qr',
];

const PASS_STATUS_ALIASES = [
  'qr pass status',
  'pass status',
  'main event qr status',
  'main event qr',
  'event qr',
  'qr status',
  'qr pass',
  'qr pass sent',
  'pass sent',
  'qr sent',
  'qr code sent',
  'qr code',
  'qr',
];

const REMINDER_AT_ALIASES = [
  'reminder sent at',
  'reminder at',
  'reminder time',
  'reminder time ist',
  'reminder time (ist)',
  'reminder sent',
  'reminder 1 sent',
  'reminder 1 at',
];

const REMINDER_STATUS_ALIASES = ['reminder status', 'reminder 1 status'];

const CHECKED_IN_FLAG_ALIASES = [
  'checked in',
  'checked in status',
  'checkin',
  'check in',
  'check in status',
  'checked-in',
  'door checkin',
  'attended',
];

const CHECKED_IN_AT_ALIASES = [
  'checked in at',
  'checked in time',
  'checked in time (ist)',
  'check in time',
  'checked in time ist',
  'checkin time',
  'check in at',
  'checked in',
];

const CHECKED_IN_BY_ALIASES = ['checked in by', 'check in by', 'scanned by', 'staff', 'gate', 'desk'];
const REMARKS_ALIASES = ['remarks', 'remark', 'notes', 'note', 'comments', 'comment'];

function findColumnIndex(headers: string[], aliases: string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function findAllColumnIndices(headers: string[], aliases: string[]): number[] {
  const result: number[] = [];
  for (const alias of aliases) {
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] === alias && !result.includes(i)) {
        result.push(i);
      }
    }
  }
  return result;
}

function findNameColumnIndex(headers: string[]): number {
  const exact = findColumnIndex(headers, NAME_ALIASES);
  if (exact !== -1) return exact;
  return headers.findIndex(
    (h) =>
      h.includes('name') &&
      !h.includes('sheet') &&
      !h.includes('tab') &&
      !h.includes('event') &&
      !h.includes('file') &&
      !h.includes('template') &&
      !h.includes('group'),
  );
}

function findPhoneColumnIndex(headers: string[]): number {
  const exact = findColumnIndex(headers, PHONE_ALIASES);
  if (exact !== -1) return exact;
  return headers.findIndex(
    (h) =>
      h.includes('phone') ||
      h.includes('mobile') ||
      h.includes('whatsapp') ||
      h.includes('contact') ||
      h.includes('telephone'),
  );
}

export function findBestGuestHeaderRow(rows: string[][]): DetectedGuestHeaderInfo {
  const scanLimit = Math.min(rows.length, 15);
  let best: DetectedGuestHeaderInfo = {
    headerRowIndex: -1,
    score: -1,
    headers: [],
    nameIdx: -1,
    phoneIdx: -1,
    remarksIdx: -1,
    hasQrOrHistoryColumns: false,
  };

  for (let i = 0; i < scanLimit; i++) {
    const rawRow = rows[i];
    if (!rawRow || rawRow.every((c) => !String(c ?? '').trim())) continue;
    const headers = rawRow.map(normalizeHeaderKey);
    const nameIdx = findNameColumnIndex(headers);
    const phoneIdx = findPhoneColumnIndex(headers);
    if (nameIdx === -1 || phoneIdx === -1 || nameIdx === phoneIdx) continue;

    let score = 0;
    score += NAME_ALIASES.includes(headers[nameIdx]) ? 50 : 25;
    score += PHONE_ALIASES.includes(headers[phoneIdx]) ? 50 : 25;

    const hasPassId = findColumnIndex(headers, PASS_ID_ALIASES) !== -1;
    const hasPassCol =
      findColumnIndex(headers, PASS_AT_ALIASES) !== -1 || findColumnIndex(headers, PASS_STATUS_ALIASES) !== -1;
    const hasRsvp = findColumnIndex(headers, RSVP_ALIASES) !== -1;
    const hasInvite =
      findColumnIndex(headers, INVITE_AT_ALIASES) !== -1 || findColumnIndex(headers, INVITE_STATUS_ALIASES) !== -1;
    const hasCheckedIn =
      findColumnIndex(headers, CHECKED_IN_FLAG_ALIASES) !== -1 || findColumnIndex(headers, CHECKED_IN_AT_ALIASES) !== -1;
    const hasReminder =
      findColumnIndex(headers, REMINDER_AT_ALIASES) !== -1 || findColumnIndex(headers, REMINDER_STATUS_ALIASES) !== -1;

    if (hasPassId) score += 20;
    if (hasPassCol) score += 20;
    if (hasRsvp) score += 15;
    if (hasInvite) score += 15;
    if (hasCheckedIn) score += 15;
    if (hasReminder) score += 10;

    // Require at least one non-empty row below if available
    const remainingRows = rows.slice(i + 1).filter((r) => r && r.some((c) => String(c ?? '').trim()));
    if (remainingRows.length > 0) score += 10;

    const remarksIdx = findColumnIndex(headers, REMARKS_ALIASES);
    if (score > best.score) {
      best = {
        headerRowIndex: i,
        score,
        headers,
        nameIdx,
        phoneIdx,
        remarksIdx,
        hasQrOrHistoryColumns: hasPassId || hasPassCol || hasRsvp || hasInvite || hasCheckedIn || hasReminder,
      };
    }
  }

  return best;
}

export function extractBestWorksheetFromWorkbook(
  workbook: ExcelJS.Workbook,
  preferredSheetName?: string,
): ExtractedWorksheetData {
  const sheets = workbook.worksheets;
  const availableSheets = sheets.map((ws) => ws.name);
  if (sheets.length === 0) {
    throw new Error('The uploaded Excel file has no worksheets.');
  }

  const readMatrix = (ws: ExcelJS.Worksheet): string[][] => {
    const colCount = Math.max(ws.columnCount || 0, 1);
    const matrix: string[][] = [];
    ws.eachRow((row) => {
      const width = Math.max(colCount, row.cellCount || 0);
      const vals: string[] = [];
      for (let c = 1; c <= width; c++) {
        vals.push(formatExcelCellForCsv(row.getCell(c).value));
      }
      if (vals.some((v) => v.trim())) {
        matrix.push(vals);
      }
    });
    return matrix;
  };

  if (preferredSheetName && preferredSheetName.trim()) {
    const targetNorm = preferredSheetName.trim().toLowerCase();
    const matched = sheets.find((ws) => ws.name.trim().toLowerCase() === targetNorm);
    if (matched) {
      const rows = readMatrix(matched);
      return {
        sheetName: matched.name,
        availableSheets,
        rows,
        csvText: Papa.unparse(rows),
        headerInfo: findBestGuestHeaderRow(rows),
      };
    }
  }

  let bestScore = -Infinity;
  let bestResult: ExtractedWorksheetData | null = null;

  for (const ws of sheets) {
    const rows = readMatrix(ws);
    const headerInfo = findBestGuestHeaderRow(rows);
    const sheetLower = normalizeHeaderKey(ws.name);

    let score = headerInfo.headerRowIndex !== -1 ? headerInfo.score : -50;
    if (sheetLower === 'qr invite') score += 85;
    else if (sheetLower.includes('main event qr') || sheetLower.includes('main qr')) score += 80;
    else if (sheetLower.includes('event qr') || sheetLower.includes('qr pass')) score += 70;
    else if (sheetLower.includes('guest list') || sheetLower === 'guests' || sheetLower.includes('guest')) score += 60;
    else if (sheetLower.includes('rsvp') || sheetLower.includes('invite') || sheetLower.includes('checkin')) score += 30;

    if (
      sheetLower.includes('index') ||
      sheetLower.includes('summary') ||
      sheetLower.includes('funnel') ||
      sheetLower.includes('flow') ||
      sheetLower.includes('template') ||
      sheetLower.includes('task') ||
      sheetLower.includes('instruction') ||
      sheetLower.includes('guide') ||
      sheetLower.includes('readme') ||
      sheetLower.includes('dashboard') ||
      sheetLower.includes('chart')
    ) {
      score -= 150;
    }

    if (headerInfo.headerRowIndex !== -1) {
      const dataRowCount = Math.max(0, rows.length - headerInfo.headerRowIndex - 1);
      score += Math.min(40, dataRowCount);
    }

    if (score > bestScore || !bestResult) {
      bestScore = score;
      bestResult = {
        sheetName: ws.name,
        availableSheets,
        rows,
        csvText: Papa.unparse(rows),
        headerInfo,
      };
    }
  }

  return bestResult!;
}

export function isTruthyHistoryMarker(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (s.startsWith('no ') || s.startsWith('no(') || s.startsWith('not ') || s.startsWith('failed') || s.startsWith('unsent')) {
    return false;
  }
  return !new Set([
    '-',
    '--',
    '—',
    '–',
    'null',
    'nil',
    'na',
    'n/a',
    'no',
    'false',
    '0',
    'not sent',
    'not_sent',
    'not invited',
    'not_invited',
    'not generated',
    'not issued',
    'not checked in',
    'not_checked_in',
    'not applicable',
    'unsent',
    'uninvited',
    'none',
    'waiting',
    'pending',
    'failed',
    'tbd',
    'skipped',
    'maybe',
    'hold',
    'draft',
  ]).has(s);
}

export function extractWrappedHistoryIso(raw: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const direct = parseIstTimestampToUtcIso(trimmed);
  if (direct) return direct;

  // Strip common status prefixes/suffixes like "Sent 2026-12-13 12:01:13 (auto)" or "QR Sent (13 Dec 2026, 12:01)"
  const stripped = trimmed
    .replace(
      /^(?:qr\s*(?:pass\s*)?sent|pass\s*sent|invite\s*sent|reminder\s*sent|sent|yes|delivered|read|practice|auto|checked[\s\-]*in|rsvp|#\d+)\b[\s:\-]*/i,
      '',
    )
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

export function parseExplicitMessageStatus(raw: string): 'read' | 'delivered' | 'sent' | 'practice' | 'failed' | '' {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s === 'read' || s.startsWith('read ') || s.startsWith('read(')) return 'read';
  if (s === 'delivered' || s.startsWith('delivered ') || s.startsWith('delivered(')) return 'delivered';
  if (s === 'practice' || s.startsWith('practice ') || s.startsWith('practice(')) return 'practice';
  if (s === 'failed' || s.startsWith('failed ') || s.startsWith('failed(')) return 'failed';
  if (
    s === 'sent' ||
    s.startsWith('sent ') ||
    s.startsWith('sent(') ||
    s === 'qr sent' ||
    s.startsWith('qr sent ') ||
    s.startsWith('qr sent(') ||
    s === 'pass sent' ||
    s.startsWith('pass sent ') ||
    s === 'accepted' ||
    s === 'invited' ||
    s === 'issued' ||
    s === 'generated' ||
    s === 'done' ||
    s === 'checked in' ||
    s === 'checked-in' ||
    s === '✓' ||
    s === '✔' ||
    s === 'yes' ||
    s === 'true' ||
    s === '1' ||
    s.startsWith('yes ') ||
    s.startsWith('yes(')
  ) {
    return 'sent';
  }
  return '';
}

export function parseRsvpValue(raw: string): '' | 'yes' | 'no' {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s === 'maybe' || s === 'pending' || s === 'no answer' || s === 'no response' || s === 'not answered') return '';
  if (
    s === 'yes' ||
    s === 'y' ||
    s === 'attending' ||
    s === 'confirmed' ||
    s === 'going' ||
    s === 'accepted' ||
    s === 'rsvp yes' ||
    s.startsWith('yes ') ||
    s.startsWith('yes(') ||
    s.startsWith('confirmed ') ||
    s.startsWith('attending ')
  ) {
    return 'yes';
  }
  if (
    s === 'no' ||
    s === 'n' ||
    s === 'not attending' ||
    s === 'declined' ||
    s === 'not going' ||
    s === 'cannot attend' ||
    s === 'rsvp no' ||
    s.startsWith('no ') ||
    s.startsWith('no(') ||
    s.startsWith('declined ') ||
    s.startsWith('not attending ')
  ) {
    return 'no';
  }
  return '';
}

export function statusRank(status: string | null | undefined): number {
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

export function isStrictlyNewerIso(candidateIso: string | null, baselineIso: string | null): boolean {
  if (!candidateIso) return false;
  const candMs = Date.parse(candidateIso);
  if (Number.isNaN(candMs)) return false;
  if (!baselineIso) return true;
  const baseMs = Date.parse(baselineIso);
  if (Number.isNaN(baseMs)) return true;
  return candMs > baseMs;
}

export function pickNewerIso(existingIso: string | null, incomingIso: string | null): string | null {
  if (!incomingIso) return existingIso;
  if (!existingIso) return incomingIso;
  return isStrictlyNewerIso(incomingIso, existingIso) ? incomingIso : existingIso;
}

function firstNonEmptyCellValue(rawRow: string[], cols: number[]): string {
  for (const idx of cols) {
    const val = String(rawRow[idx] ?? '').trim();
    if (val) return val;
  }
  return '';
}

function firstExtractedIso(rawRow: string[], cols: number[]): string | null {
  for (const idx of cols) {
    const val = String(rawRow[idx] ?? '').trim();
    if (!val) continue;
    const iso = extractWrappedHistoryIso(val);
    if (iso) return iso;
  }
  return null;
}

function bestExplicitStatus(rawRow: string[], cols: number[]): 'read' | 'delivered' | 'sent' | 'practice' | 'failed' | '' {
  let best: 'read' | 'delivered' | 'sent' | 'practice' | 'failed' | '' = '';
  for (const idx of cols) {
    const val = String(rawRow[idx] ?? '').trim();
    if (!val) continue;
    const parsed = parseExplicitMessageStatus(val);
    if (parsed && statusRank(parsed) > statusRank(best)) {
      best = parsed;
    }
  }
  return best;
}

function anyTruthyMarker(rawRow: string[], cols: number[]): boolean {
  return cols.some((idx) => isTruthyHistoryMarker(String(rawRow[idx] ?? '')));
}

export function buildHistoryColumnMap(headers: string[]) {
  const idxPassId = findColumnIndex(headers, PASS_ID_ALIASES);
  const inviteAtCols = findAllColumnIndices(headers, INVITE_AT_ALIASES);
  const inviteStatusCols = findAllColumnIndices(headers, INVITE_STATUS_ALIASES);
  const inviteSentOnlyCols = findAllColumnIndices(headers, INVITE_SENT_ONLY_ALIASES);
  const rsvpCols = findAllColumnIndices(headers, RSVP_ALIASES);
  const rsvpAtCols = findAllColumnIndices(headers, RSVP_AT_ALIASES);
  const passAtCols = findAllColumnIndices(headers, PASS_AT_ALIASES);
  const passStatusCols = findAllColumnIndices(headers, PASS_STATUS_ALIASES);
  const reminderAtCols = findAllColumnIndices(headers, REMINDER_AT_ALIASES);
  const reminderStatusCols = findAllColumnIndices(headers, REMINDER_STATUS_ALIASES);
  const checkedInFlagCols = findAllColumnIndices(headers, CHECKED_IN_FLAG_ALIASES);
  const checkedInAtCols = findAllColumnIndices(headers, CHECKED_IN_AT_ALIASES);
  const idxCheckedInBy = findColumnIndex(headers, CHECKED_IN_BY_ALIASES);
  const idxRemarks = findColumnIndex(headers, REMARKS_ALIASES);

  const hasAnyHistoryColumns =
    idxPassId !== -1 ||
    inviteAtCols.length > 0 ||
    inviteStatusCols.length > 0 ||
    rsvpCols.length > 0 ||
    rsvpAtCols.length > 0 ||
    passAtCols.length > 0 ||
    passStatusCols.length > 0 ||
    reminderAtCols.length > 0 ||
    reminderStatusCols.length > 0 ||
    checkedInFlagCols.length > 0 ||
    checkedInAtCols.length > 0;

  return {
    idxPassId,
    inviteAtCols,
    inviteStatusCols,
    inviteSentOnlyCols,
    rsvpCols,
    rsvpAtCols,
    passAtCols,
    passStatusCols,
    reminderAtCols,
    reminderStatusCols,
    checkedInFlagCols,
    checkedInAtCols,
    idxCheckedInBy,
    idxRemarks,
    hasAnyHistoryColumns,
  };
}

export function parseRowHistoryWithMap(
  colMap: ReturnType<typeof buildHistoryColumnMap>,
  rawRow: string[],
  options: { assumeAllInvited?: boolean } = {},
): ParsedHistoryRowFields {
  const rawPassId = colMap.idxPassId !== -1 ? String(rawRow[colMap.idxPassId] ?? '').trim() : '';

  const allInviteCols = Array.from(
    new Set([...colMap.inviteAtCols, ...colMap.inviteSentOnlyCols, ...colMap.inviteStatusCols]),
  );
  const inviteAt = firstExtractedIso(rawRow, allInviteCols);
  const parsedInviteExplicit = bestExplicitStatus(rawRow, [...colMap.inviteSentOnlyCols, ...colMap.inviteStatusCols]);

  let rsvp: '' | 'yes' | 'no' = '';
  for (const idx of colMap.rsvpCols) {
    const val = parseRsvpValue(String(rawRow[idx] ?? ''));
    if (val) {
      rsvp = val;
      break;
    }
  }
  if (!rsvp && colMap.rsvpCols.length === 0 && colMap.inviteStatusCols.length > 0) {
    for (const idx of colMap.inviteStatusCols) {
      const val = parseRsvpValue(String(rawRow[idx] ?? ''));
      if (val) {
        rsvp = val;
        break;
      }
    }
  }
  const rsvpAt = firstExtractedIso(rawRow, colMap.rsvpAtCols);

  const allPassCols = Array.from(new Set([...colMap.passAtCols, ...colMap.passStatusCols]));
  const passAt = firstExtractedIso(rawRow, allPassCols);
  const parsedPassExplicit = bestExplicitStatus(rawRow, allPassCols);
  const passSent = Boolean(
    passAt || (parsedPassExplicit && parsedPassExplicit !== 'failed') || anyTruthyMarker(rawRow, allPassCols),
  );
  const passStatus: ParsedHistoryRowFields['passStatus'] = passSent
    ? parsedPassExplicit === 'read' || parsedPassExplicit === 'delivered' || parsedPassExplicit === 'practice'
      ? parsedPassExplicit
      : 'sent'
    : 'not_sent';

  const allReminderCols = Array.from(new Set([...colMap.reminderAtCols, ...colMap.reminderStatusCols]));
  const reminderAt = firstExtractedIso(rawRow, allReminderCols);
  const parsedReminderExplicit = bestExplicitStatus(rawRow, allReminderCols);
  const reminderSent = Boolean(
    reminderAt ||
      (parsedReminderExplicit && parsedReminderExplicit !== 'failed') ||
      anyTruthyMarker(rawRow, allReminderCols),
  );
  const reminderStatus: ParsedHistoryRowFields['reminderStatus'] = reminderSent
    ? parsedReminderExplicit === 'read' ||
      parsedReminderExplicit === 'delivered' ||
      parsedReminderExplicit === 'practice'
      ? parsedReminderExplicit
      : 'sent'
    : 'not_sent';

  const allCheckinCols = Array.from(new Set([...colMap.checkedInAtCols, ...colMap.checkedInFlagCols]));
  const checkedInAt = firstExtractedIso(rawRow, allCheckinCols);
  const checkedIn = Boolean(checkedInAt || anyTruthyMarker(rawRow, allCheckinCols));
  const checkedInBy =
    colMap.idxCheckedInBy !== -1 ? cleanGuestName(firstNonEmptyCellValue(rawRow, [colMap.idxCheckedInBy])) || null : null;
  const remarks = colMap.idxRemarks !== -1 ? String(rawRow[colMap.idxRemarks] ?? '').trim() : '';

  const inviteMarkerTrue =
    Boolean(inviteAt) ||
    (Boolean(parsedInviteExplicit) && parsedInviteExplicit !== 'failed') ||
    anyTruthyMarker(rawRow, allInviteCols);
  const hasDownstreamActivity = Boolean(rsvp || passSent || reminderSent || checkedIn);
  const inviteSent = Boolean(inviteMarkerTrue || hasDownstreamActivity || options.assumeAllInvited);
  const inviteStatus: ParsedHistoryRowFields['inviteStatus'] = inviteSent
    ? parsedInviteExplicit === 'read' ||
      parsedInviteExplicit === 'delivered' ||
      parsedInviteExplicit === 'practice'
      ? parsedInviteExplicit
      : 'sent'
    : 'not_invited';

  return {
    hasAnyHistoryColumns: colMap.hasAnyHistoryColumns,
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
    remarks,
  };
}

interface ParsedLegacyRow extends ParsedHistoryRowFields {
  rowNum: number;
  name: string;
  phone: string;
  phoneLast10: string;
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

  const detected = findBestGuestHeaderRow(rows);
  const headerRowIndex = detected.headerRowIndex !== -1 ? detected.headerRowIndex : 0;
  const headers = detected.headerRowIndex !== -1 ? detected.headers : rows[0].map(normalizeHeaderKey);
  const idxName = detected.headerRowIndex !== -1 ? detected.nameIdx : findNameColumnIndex(headers);
  const idxPhone = detected.headerRowIndex !== -1 ? detected.phoneIdx : findPhoneColumnIndex(headers);

  if (idxName === -1 || idxPhone === -1) {
    throw new Error('File header must contain at least "Name" and "Phone" (or "Mobile"/"WhatsApp") columns.');
  }

  const colMap = buildHistoryColumnMap(headers);

  const validRows: ParsedLegacyRow[] = [];
  const rejectedRows: LegacyImportRejectedRow[] = [];
  let totalDataRows = 0;

  for (let i = headerRowIndex + 1; i < rows.length; i++) {
    const rawRow = rows[i];
    if (!rawRow || rawRow.every((c) => !String(c ?? '').trim())) continue;
    totalDataRows++;

    const rowNum = i + 1;
    const rawName = String(rawRow[idxName] ?? '');
    const rawPhone = String(rawRow[idxPhone] ?? '');
    const history = parseRowHistoryWithMap(colMap, rawRow, { assumeAllInvited: options.assumeAllInvited });

    const name = cleanGuestName(rawName);
    if (!name) {
      rejectedRows.push({
        rowNum,
        rawName: rawName.trim() || '(blank)',
        rawPhone: rawPhone.trim() || '(blank)',
        rawPassId: history.passId,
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
        rawPassId: history.passId,
        reason: cleanedPhone.reason || 'Invalid phone number',
      });
      continue;
    }

    validRows.push({
      rowNum,
      name,
      phone: cleanedPhone.phone,
      phoneLast10: cleanedPhone.last10,
      ...history,
    });
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const processedGuests: Array<{ rowNum: number; name: string; phone: string; passId: string; guest: GuestRow }> = [];
  const now = nowUtcIso();
  const prefix = event.pass_prefix || 'SSO';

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

    const allocateFreshPassId = (guestName: string, phone: string): { passId: string; attempt: number } => {
      for (let a = 0; a < 50; a++) {
        const candidate = computePassId(options.passIdSecret, prefix, guestName, phone, a);
        if (!byPassIdLower.has(candidate.toLowerCase())) {
          return { passId: candidate, attempt: a };
        }
      }
      throw new Error('Could not allocate unique Pass ID after 50 attempts.');
    };

    const insertStmt = db.prepare(
      `INSERT INTO guests
       (event_id, name, phone, phone_last10, pass_id, pass_attempt,
        rsvp, rsvp_at,
        invite_status, invite_at,
        pass_status, pass_at, pass_claimed_for_rsvp_at,
        reminder_status, reminder_at, reminder_count, reminder_1_at,
        checked_in_at, checked_in_by,
        remarks, needs_sheet_sync, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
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
           remarks = CASE WHEN ? <> '' THEN ? ELSE remarks END,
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

      if (row.passId) {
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
      }

      if (!existing) {
        const allocated = row.passId
          ? { passId: row.passId, attempt: 0 }
          : allocateFreshPassId(row.name, row.phone);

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
          allocated.passId,
          allocated.attempt,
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
          row.remarks,
          now,
          now,
        );

        const created = getByIdStmt.get(Number(info.lastInsertRowid)) as GuestRow;
        indexGuest(created);
        processedGuests.push({
          rowNum: row.rowNum,
          name: created.name,
          phone: created.phone,
          passId: created.pass_id,
          guest: created,
        });
        imported++;
        continue;
      }

      // Existing guest matched by (name, phone): merge chronologically without overwriting newer status with older status
      const keptPassId = row.passId || existing.pass_id;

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
        if (statusRank(row.passStatus) > statusRank(existing.pass_status)) {
          nextPassStatus = row.passStatus;
        } else if (statusRank(existing.pass_status) >= 2) {
          nextPassStatus = existing.pass_status;
        } else {
          nextPassStatus = row.passStatus;
        }
        nextPassAt = pickNewerIso(existing.pass_at, incomingAt);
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
        if (statusRank(row.reminderStatus) > statusRank(existing.reminder_status)) {
          nextReminderStatus = row.reminderStatus;
        } else if (statusRank(existing.reminder_status) >= 2) {
          nextReminderStatus = existing.reminder_status;
        } else {
          nextReminderStatus = row.reminderStatus;
        }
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
        row.remarks,
        row.remarks,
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

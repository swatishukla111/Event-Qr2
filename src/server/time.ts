const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function nowUtcIso(): string {
  return new Date().toISOString();
}

/**
 * Formats a UTC ISO timestamp in Indian Standard Time (Asia/Kolkata)
 * strictly as "DD Mon YYYY, HH:mm".
 */
export function formatIst(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  // Shift UTC ms by +05:30 (19800000 ms) to compute exact IST calendar components
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);

  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[ist.getUTCMonth()];
  const yyyy = ist.getUTCFullYear();
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');

  return `${dd} ${mon} ${yyyy}, ${hh}:${mm}`;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const MONTH_NAME_TO_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function buildUtcIsoFromIstComponents(
  year: number,
  monthIdx: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): string | null {
  if (
    !Number.isInteger(year) ||
    year < 1970 ||
    year > 2100 ||
    !Number.isInteger(monthIdx) ||
    monthIdx < 0 ||
    monthIdx > 11 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > 31 ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const probe = new Date(Date.UTC(year, monthIdx, day, hour, minute, second, 0));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== monthIdx ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  return new Date(probe.getTime() - IST_OFFSET_MS).toISOString();
}

function applyAmPm(hour: number, ampm?: string): number | null {
  if (!ampm) return hour;
  const tag = ampm.toLowerCase();
  if (hour < 1 || hour > 12) return null;
  if (tag === 'am') return hour === 12 ? 0 : hour;
  if (tag === 'pm') return hour === 12 ? 12 : hour + 12;
  return null;
}

/**
 * Parses a timestamp written in Indian Standard Time (IST, UTC+05:30)
 * — or an explicit-offset ISO string — and returns a canonical UTC ISO string.
 * Returns null for blank/non-date strings.
 */
export function parseIstTimestampToUtcIso(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return null;

  const lower = s.toLowerCase();
  if (
    lower === '-' ||
    lower === 'null' ||
    lower === 'na' ||
    lower === 'n/a' ||
    lower === 'no' ||
    lower === 'false' ||
    lower === 'not sent' ||
    lower === 'not_sent' ||
    lower === 'not invited' ||
    lower === 'not_invited' ||
    lower === 'none'
  ) {
    return null;
  }

  // Strip trailing "IST" / "(IST)" label if present
  const noIstTag = s.replace(/\s*\(?\bIST\b\)?$/i, '').trim();

  // 1. Explicit timezone suffix (Z, +05:30, +0530, -08:00, GMT+0530) -> honor exact offset
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(noIstTag)) {
    const parsed = new Date(noIstTag);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }

  // 2. ISO-like date/time without offset: YYYY-MM-DD([T ]HH:mm(:ss(.sss)?)?)?( AM|PM)?
  const isoLike = noIstTag.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(AM|PM)?)?$/i,
  );
  if (isoLike) {
    const year = Number(isoLike[1]);
    const month = Number(isoLike[2]) - 1;
    const day = Number(isoLike[3]);
    const rawHour = isoLike[4] != null ? Number(isoLike[4]) : 0;
    const hour = applyAmPm(rawHour, isoLike[7]);
    const minute = isoLike[5] != null ? Number(isoLike[5]) : 0;
    const second = isoLike[6] != null ? Number(isoLike[6]) : 0;
    if (hour == null) return null;
    return buildUtcIsoFromIstComponents(year, month, day, hour, minute, second);
  }

  // 3. "DD Mon YYYY(, ) HH:mm(:ss)? (AM|PM)?" (matches formatIst & common Sheets exports)
  const dMonY = noIstTag.match(
    /^(\d{1,2})[\s\-/]([A-Za-z]+)[\s\-/](\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i,
  );
  if (dMonY) {
    const day = Number(dMonY[1]);
    const monthIdx = MONTH_NAME_TO_INDEX[dMonY[2].toLowerCase()];
    let year = Number(dMonY[3]);
    if (year < 100) year += 2000;
    if (monthIdx == null) return null;
    const rawHour = dMonY[4] != null ? Number(dMonY[4]) : 0;
    const hour = applyAmPm(rawHour, dMonY[7]);
    const minute = dMonY[5] != null ? Number(dMonY[5]) : 0;
    const second = dMonY[6] != null ? Number(dMonY[6]) : 0;
    if (hour == null) return null;
    return buildUtcIsoFromIstComponents(year, monthIdx, day, hour, minute, second);
  }

  // 4. "Mon DD, YYYY(, ) HH:mm(:ss)? (AM|PM)?"
  const monDY = noIstTag.match(
    /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i,
  );
  if (monDY) {
    const monthIdx = MONTH_NAME_TO_INDEX[monDY[1].toLowerCase()];
    const day = Number(monDY[2]);
    let year = Number(monDY[3]);
    if (year < 100) year += 2000;
    if (monthIdx == null) return null;
    const rawHour = monDY[4] != null ? Number(monDY[4]) : 0;
    const hour = applyAmPm(rawHour, monDY[7]);
    const minute = monDY[5] != null ? Number(monDY[5]) : 0;
    const second = monDY[6] != null ? Number(monDY[6]) : 0;
    if (hour == null) return null;
    return buildUtcIsoFromIstComponents(year, monthIdx, day, hour, minute, second);
  }

  // 5. Numeric slash/dash DMY (Indian standard DD/MM/YYYY or DD-MM-YYYY, with MDY fallback if middle > 12)
  const numericDmy = noIstTag.match(
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i,
  );
  if (numericDmy) {
    const p1 = Number(numericDmy[1]);
    const p2 = Number(numericDmy[2]);
    let year = Number(numericDmy[3]);
    if (year < 100) year += 2000;
    const day = p2 > 12 && p1 <= 12 ? p2 : p1;
    const month = (p2 > 12 && p1 <= 12 ? p1 : p2) - 1;
    const rawHour = numericDmy[4] != null ? Number(numericDmy[4]) : 0;
    const hour = applyAmPm(rawHour, numericDmy[7]);
    const minute = numericDmy[5] != null ? Number(numericDmy[5]) : 0;
    const second = numericDmy[6] != null ? Number(numericDmy[6]) : 0;
    if (hour == null) return null;
    return buildUtcIsoFromIstComponents(year, month, day, hour, minute, second);
  }

  return null;
}

/**
 * Returns the UTC ISO start and end bounds of the current IST calendar day.
 */
export function getIstDayUtcBounds(refDate = new Date()): { startIso: string; endIso: string } {
  const offsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(refDate.getTime() + offsetMs);
  const startUtcMs =
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) - offsetMs;
  const endUtcMs = startUtcMs + 24 * 60 * 60 * 1000;
  return {
    startIso: new Date(startUtcMs).toISOString(),
    endIso: new Date(endUtcMs).toISOString(),
  };
}

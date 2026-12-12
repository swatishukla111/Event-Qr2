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

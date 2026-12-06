// Pacific-time helpers shared by every ingest path and public feed. Edge
// functions run in UTC, so a bare `new Date()` or an offset-less timestamp is
// 7-8 hours off for a neighborhood that lives in America/Los_Angeles.

/** Today's date in the neighborhood, as YYYY-MM-DD. */
export function pacificToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/** YYYY-MM-DD plus n days. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "-07:00" during PDT, "-08:00" during PST, for the given YYYY-MM-DD. */
export function pacificOffset(dateStr: string): string {
  const probe = new Date(`${dateStr}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'shortOffset',
  }).formatToParts(probe);
  const tz = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-8';
  const m = tz.match(/GMT([+-]?\d+)/);
  const hours = m ? parseInt(m[1], 10) : -8;
  const sign = hours < 0 ? '-' : '+';
  return `${sign}${String(Math.abs(hours)).padStart(2, '0')}:00`;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function isValidDate(date: unknown): date is string {
  return typeof date === 'string' && DATE_RE.test(date) && !isNaN(new Date(`${date}T12:00:00Z`).getTime());
}

/** Accepts "9:30" or "09:30"; returns zero-padded "09:30", or null if not a clock time. */
export function normalizeClock(time: unknown): string | null {
  if (typeof time !== 'string') return null;
  const m = TIME_RE.exec(time.trim().slice(0, 5).replace(/:$/, ''));
  if (!m) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

/** A Pacific wall-clock date + "HH:MM" as a timestamp with the right offset. */
export function pacificTimestamp(date: string, hhmm: string): string {
  return `${date}T${hhmm}:00${pacificOffset(date)}`;
}

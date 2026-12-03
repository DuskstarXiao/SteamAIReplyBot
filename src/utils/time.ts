/**
 * Unified timezone-aware date/time helpers driven by config.TIMEZONE.
 * Eliminates UTC vs OS-local mismatches across stats, holidays, logs, and time greetings.
 */

export function normalizeTimezone(tz?: string): string {
  const candidate = (tz || '').trim() || 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

export interface ZonedDateParts {
  year: number;
  month: number; // 1..12
  day: number;   // 1..31
  hour: number;  // 0..23
  minute: number;// 0..59
  second: number;// 0..59
  dateKey: string; // YYYY-MM-DD
}

export function getZonedDateParts(date: Date = new Date(), timezone?: string): ZonedDateParts {
  const tz = normalizeTimezone(timezone);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = fmt.formatToParts(date);
  const getNum = (type: string, fallback: number): number => {
    const val = parts.find((p) => p.type === type)?.value;
    const n = val ? parseInt(val, 10) : NaN;
    return Number.isFinite(n) ? n : fallback;
  };
  const year = getNum('year', date.getUTCFullYear());
  const month = getNum('month', date.getUTCMonth() + 1);
  const day = getNum('day', date.getUTCDate());
  const hour = getNum('hour', date.getUTCHours()) % 24;
  const minute = getNum('minute', date.getUTCMinutes());
  const second = getNum('second', date.getUTCSeconds());
  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, hour, minute, second, dateKey };
}

/**
 * Computes the exact UTC ISO-8601 timestamp corresponding to 00:00:00 of the given date
 * in the target IANA timezone (DST-safe).
 */
export function getStartOfDayIso(timezone?: string, referenceDate: Date = new Date()): string {
  const tz = normalizeTimezone(timezone);
  const target = getZonedDateParts(referenceDate, tz);
  // Start from UTC midnight of the zoned calendar date, then shift by the timezone's offset at that instant
  const approxUtcMs = Date.UTC(target.year, target.month - 1, target.day, 0, 0, 0, 0);
  const atApprox = getZonedDateParts(new Date(approxUtcMs), tz);
  const asUtcMs = Date.UTC(atApprox.year, atApprox.month - 1, atApprox.day, atApprox.hour, atApprox.minute, atApprox.second, 0);
  const offsetMs = asUtcMs - approxUtcMs;
  const midnightMs = approxUtcMs - offsetMs;
  // Re-check once for DST boundary precision
  const check = getZonedDateParts(new Date(midnightMs), tz);
  const checkUtcMs = Date.UTC(check.year, check.month - 1, check.day, check.hour, check.minute, check.second, 0);
  const delta = Date.UTC(target.year, target.month - 1, target.day, 0, 0, 0, 0) - checkUtcMs;
  return new Date(midnightMs + delta).toISOString();
}

export function getZonedDateKey(timezone?: string, referenceDate: Date = new Date()): string {
  return getZonedDateParts(referenceDate, timezone).dateKey;
}

/**
 * Deterministic Birth Date, Time, and Timezone Utilities for Vedic Kundali Calculations.
 * Prevents silent 12:00 defaults and UTC date-shift bugs across server timezones.
 */

export function formatPgDateIso(val: unknown): string {
  if (!val) return '';
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return '';
    // Read calendar fields directly in local server timezone when PG DATE is parsed into midnight Date
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return isoMatch ? isoMatch[1] : '';
}

/**
 * Parses 24h (HH:mm / HH:mm:ss) or 12h (h:mm AM/PM) time string strictly into normalized 24h HH:mm[:ss].
 * Returns null if empty or invalid (NEVER substitutes 12:00).
 */
export function normalizeBirthTime24h(rawTime: unknown, includeSeconds = false): string | null {
  if (rawTime === null || rawTime === undefined) return null;
  const raw = String(rawTime).trim();
  if (!raw) return null;

  const amPmMatch = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (amPmMatch) {
    let hh = Number(amPmMatch[1]);
    const mm = Number(amPmMatch[2]);
    const ss = amPmMatch[3] ? Number(amPmMatch[3]) : 0;
    const period = amPmMatch[4].toUpperCase();
    if (hh < 1 || hh > 12 || mm > 59 || ss > 59) return null;
    if (period === 'PM' && hh < 12) hh += 12;
    if (period === 'AM' && hh === 12) hh = 0;
    const base = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    return includeSeconds ? `${base}:${String(ss).padStart(2, '0')}` : base;
  }

  const m24 = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
  if (m24) {
    const hh = String(Number(m24[1])).padStart(2, '0');
    const mm = m24[2];
    const ss = m24[3] || '00';
    return includeSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
  }

  return null;
}

export function formatBirthTime12hStrict(rawTime: unknown): string | null {
  const normalized = normalizeBirthTime24h(rawTime, false);
  if (!normalized) return null;
  const [hStr, mStr] = normalized.split(':');
  const h = Number(hStr);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${mStr} ${period}`;
}

/**
 * Computes exact timezone offset in hours (e.g., +5.5 for Asia/Kolkata, -4 for America/New_York during EDT)
 * for a given IANA timezone or explicit UTC offset string (+HH:MM / -HH:MM) at a specific calendar date/time.
 */
export function resolveTimezoneOffsetHours(
  timezone: string | undefined | null,
  birthDate: string,
  birthTime24: string
): number {
  const tz = (timezone || 'Asia/Kolkata').trim();
  if (!tz || tz.toUpperCase() === 'IST' || tz === 'Asia/Calcutta') return 5.5;
  if (tz.toUpperCase() === 'UTC' || tz.toUpperCase() === 'GMT' || tz.toUpperCase() === 'Z') return 0;

  const fixedMatch = tz.match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (fixedMatch) {
    const sign = fixedMatch[1] === '-' ? -1 : 1;
    const hrs = Number(fixedMatch[2]);
    const mins = Number(fixedMatch[3] || 0);
    return sign * (hrs + mins / 60);
  }

  try {
    const [y, m, d] = birthDate.split('-').map(Number);
    const [hh, mm, ss = 0] = birthTime24.split(':').map(Number);
    const utcGuessMs = Date.UTC(y, m - 1, d, hh, mm, ss);

    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = dtf.formatToParts(new Date(utcGuessMs));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const tzWallAsUtcMs = Date.UTC(
      map.year,
      map.month - 1,
      map.day,
      map.hour === 24 ? 0 : map.hour,
      map.minute,
      map.second
    );
    const offsetHours = (tzWallAsUtcMs - utcGuessMs) / 3600000;
    if (Number.isFinite(offsetHours) && Math.abs(offsetHours) <= 14) {
      return offsetHours;
    }
  } catch {
    // Unknown timezone name -> fallback cleanly to IST if India-centric default
  }
  return 5.5;
}

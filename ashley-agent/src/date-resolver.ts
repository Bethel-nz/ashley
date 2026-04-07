//
// Converts relative or absolute date expressions to UTC ISO 8601 date ranges.
// Accepts an optional `now` Date for deterministic testing.

export interface DateRange {
  /** Inclusive start, UTC ISO 8601: "2026-04-06T00:00:00Z" */
  start_iso: string;
  /** Inclusive end, UTC ISO 8601: "2026-04-06T23:59:59Z" */
  end_iso: string;
}

/**
 * Convert a date expression to a UTC date range.
 *
 * Supported:
 *   "today", "yesterday"
 *   "last [dayname]"  — most recent occurrence of that weekday strictly before today
 *                        (same weekday as today counts as 7 days back)
 *   "N days ago" / "N day ago"
 *   "last week"       — Monday through Sunday of the previous calendar week
 *   "last month"      — full calendar month of the previous month
 *   "YYYY-MM-DD"      — exact day
 *   anything else     — fallback: last 7 days inclusive
 */
export function resolveRelativeDate(expression: string, now: Date = new Date()): DateRange {
  // Snaps to midnight UTC to ensure deterministic day arithmetic regardless of the local timezone.
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const expr  = expression.toLowerCase().trim();

  if (expr === "today") {
    return dayRange(today);
  }

  if (expr === "yesterday") {
    return dayRange(addDays(today, -1));
  }

  // "N days ago" / "N day ago"
  const daysAgoMatch = expr.match(/^(\d+) days? ago$/);
  if (daysAgoMatch) {
    const n = parseInt(daysAgoMatch[1]!, 10);
    return dayRange(addDays(today, -n));
  }

  // "last week" — ISO-week style: Monday through Sunday
  if (expr === "last week") {
    const dayOfWeek = today.getUTCDay(); // 0=Sun, 1=Mon, …, 6=Sat
    // Steps back to reach the Monday of the current week
    const toMonday   = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const thisMonday = addDays(today, -toMonday);
    const lastMonday = addDays(thisMonday, -7);
    const lastSunday = addDays(thisMonday, -1);
    return {
      start_iso: `${isoDay(lastMonday)}T00:00:00Z`,
      end_iso:   `${isoDay(lastSunday)}T23:59:59Z`,
    };
  }

  // "last month" — full previous calendar month
  if (expr === "last month") {
    const year  = today.getUTCMonth() === 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
    const month = today.getUTCMonth() === 0 ? 11 : today.getUTCMonth() - 1;
    const start = new Date(Date.UTC(year, month, 1));
    // Day 0 of the following month === last day of this month
    const end   = new Date(Date.UTC(year, month + 1, 0));
    return {
      start_iso: `${isoDay(start)}T00:00:00Z`,
      end_iso:   `${isoDay(end)}T23:59:59Z`,
    };
  }

  // "last [dayname]"
  const dayNames = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"];
  const lastDayMatch = expr.match(/^last (\w+)$/);
  if (lastDayMatch) {
    const targetIdx = dayNames.indexOf(lastDayMatch[1]!);
    if (targetIdx !== -1) {
      const currentDay = today.getUTCDay();
      let daysBack = currentDay - targetIdx;
      // Same weekday or target is "ahead" in the week cycle → go back a full week
      if (daysBack <= 0) daysBack += 7;
      return dayRange(addDays(today, -daysBack));
    }
  }

  // Exact ISO date "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(expr)) {
    return dayRange(new Date(expr + "T00:00:00Z"));
  }

  // Fallback: last 7 days inclusive of today
  return {
    start_iso: `${isoDay(addDays(today, -7))}T00:00:00Z`,
    end_iso:   `${isoDay(today)}T23:59:59Z`,
  };
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setUTCDate(r.getUTCDate() + n);
  return r;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dayRange(d: Date): DateRange {
  const day = isoDay(d);
  return { start_iso: `${day}T00:00:00Z`, end_iso: `${day}T23:59:59Z` };
}
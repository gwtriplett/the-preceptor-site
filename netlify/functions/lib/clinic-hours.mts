// Clinic hours + session-hours math. The scheduler page (index.html) has a
// copy of these same rules — keep the two in sync.
//
// Settings "Clinic Hours" field, one per line:
//   "Mon | 08:00-17:00"      weekly hours
//   "Sat | closed"
//   "2026-12-24 | 08:00-12:00"   one date (wins over its weekday)
//   "2026-12-25 | closed"
// A weekday with no line uses DEFAULT_WEEK.
//
// Hours for a session = time on site, minus a 30-min lunch when the time on
// site is more than 5 hours. A student may ask to work through lunch; that
// +0.5 hr only counts once staff approve it.

export type Window = { open: string; close: string } | null;
export type ClinicHours = { weekdays: Record<number, Window>; dates: Record<string, Window> };

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const DEFAULT_WEEK: Record<number, Window> = {
  0: null,
  1: { open: "08:00", close: "17:00" },
  2: { open: "08:00", close: "17:00" },
  3: { open: "08:00", close: "17:00" },
  4: { open: "08:00", close: "17:00" },
  5: { open: "10:00", close: "15:00" },
  6: null,
};
export const LUNCH_MINUTES = 30;
export const LUNCH_THRESHOLD_MINUTES = 5 * 60;

export function toMinutes(t: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec((t || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

function parseWindow(v: string): Window | undefined {
  const s = (v || "").trim().toLowerCase();
  if (s === "closed") return null;
  const m = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(s);
  if (!m) return undefined;
  const pad = (x: string) => x.padStart(5, "0");
  if (toMinutes(m[2]) <= toMinutes(m[1])) return undefined;
  return { open: pad(m[1]), close: pad(m[2]) };
}

export function parseClinicHours(text: string): ClinicHours {
  const out: ClinicHours = { weekdays: { ...DEFAULT_WEEK }, dates: {} };
  (text || "").split("\n").forEach((line) => {
    const [k, v] = line.split("|").map((x) => (x || "").trim());
    if (!k) return;
    const w = parseWindow(v);
    if (w === undefined) return;
    if (/^\d{4}-\d{2}-\d{2}$/.test(k)) out.dates[k] = w;
    else {
      const i = WEEKDAYS.findIndex((d) => d.toLowerCase() === k.slice(0, 3).toLowerCase());
      if (i >= 0) out.weekdays[i] = w;
    }
  });
  return out;
}

export function windowFor(ch: ClinicHours, date: string): Window {
  if (date in ch.dates) return ch.dates[date];
  return ch.weekdays[new Date(date + "T12:00:00Z").getUTCDay()] ?? null;
}

export type SessionCalc =
  | { ok: true; hours: number; fullHours: number; lunchApplies: boolean }
  | { ok: false; reason: "closed" | "outside" | "invalid"; window: Window };

// fullHours = hours if the lunch override is approved.
export function calcSessionHours(ch: ClinicHours, date: string, start: string, end: string): SessionCalc {
  const win = windowFor(ch, date);
  if (!win) return { ok: false, reason: "closed", window: null };
  const s = toMinutes(start), e = toMinutes(end);
  if (isNaN(s) || isNaN(e) || e <= s) return { ok: false, reason: "invalid", window: win };
  if (s < toMinutes(win.open) || e > toMinutes(win.close)) return { ok: false, reason: "outside", window: win };
  const span = e - s;
  const lunchApplies = span > LUNCH_THRESHOLD_MINUTES;
  const round = (m: number) => Math.round((m / 60) * 100) / 100;
  return { ok: true, hours: round(lunchApplies ? span - LUNCH_MINUTES : span), fullHours: round(span), lunchApplies };
}

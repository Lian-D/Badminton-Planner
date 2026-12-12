// Date helpers on plain YYYY-MM-DD strings (UTC math, so no timezone drift).

export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** Every 2-hour slot, in time order. Which ones a day offers is in `slotsFor`. */
export const SLOTS = [
  { id: "10-12", label: "10 am–12 pm", start: "10 am", end: "12 pm" },
  { id: "12-2", label: "12–2 pm", start: "12 pm", end: "2 pm" },
  { id: "2-4", label: "2–4 pm", start: "2 pm", end: "4 pm" },
  { id: "4-6", label: "4–6 pm", start: "4 pm", end: "6 pm" },
  { id: "7-9", label: "7–9 pm", start: "7 pm", end: "9 pm" },
  { id: "8-10", label: "8–10 pm", start: "8 pm", end: "10 pm" },
] as const;
export type Slot = (typeof SLOTS)[number];
export type SlotId = Slot["id"];

const pick = (...ids: SlotId[]) => SLOTS.filter((s) => ids.includes(s.id));
export const WEEKDAY_SLOTS = pick("7-9", "8-10");
export const WEEKEND_SLOTS = pick("10-12", "12-2", "2-4", "4-6", "7-9");

/** Slots on offer for a day (0 = Monday … 6 = Sunday). */
export const slotsFor = (day: number): readonly Slot[] => (day >= 5 ? WEEKEND_SLOTS : WEEKDAY_SLOTS);

export const slotLabel = (id: string) => SLOTS.find((s) => s.id === id)?.label ?? id;

/** "Dec 14 – Dec 20" for the week starting on `week` (a Monday). */
export const weekRange = (week: string) => `${shortDate(week)} – ${shortDate(addDays(week, DAYS.length - 1))}`;

export const isIsoDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));

/** Today in the server's local timezone. */
export function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday */
const weekday = (iso: string) => (new Date(iso + "T00:00:00Z").getUTCDay() + 6) % 7;

export const mondayOf = (iso: string) => addDays(iso, -weekday(iso));

/** The week people are voting on: this week on weekdays, next week at the weekend. */
export function votingWeek(today: string): string {
  return weekday(today) >= 5 ? addDays(mondayOf(today), 7) : mondayOf(today);
}

export function shortDate(iso: string): string {
  return new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

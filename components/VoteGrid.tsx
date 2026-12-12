"use client";

import { useOptimistic, useTransition, type ReactNode } from "react";
import { toggleVote } from "@/app/vote/actions";
import { addDays, DAYS, slotsFor, WEEKDAY_SLOTS, WEEKEND_SLOTS, type Slot, type SlotId } from "@/lib/dates";
import type { Vote, Voter } from "@/lib/voters";
import { Avatar, Card } from "./ui";

type Toggle = { day: number; slot: SlotId; on: boolean };

// Heat scale: blue (few votes) → teal → lime (everyone).
const STOPS: [number, [number, number, number]][] = [
  [0, [47, 140, 255]],
  [0.5, [32, 201, 151]],
  [1, [200, 243, 29]],
];

/** Fill for a slot where `ratio` = share of this week's voters who picked it. */
export function heat(ratio: number): { background: string; dark: boolean } {
  if (ratio <= 0) return { background: "rgb(255 255 255 / 0.025)", dark: false };
  const r = Math.min(1, ratio);
  const i = r <= STOPS[1][0] ? 0 : 1;
  const [a, ca] = STOPS[i];
  const [b, cb] = STOPS[i + 1];
  const t = (r - a) / (b - a);
  const [red, green, blue] = ca.map((c, k) => Math.round(c + (cb[k] - c) * t));
  const alpha = 0.2 + 0.8 * r;
  return { background: `rgb(${red} ${green} ${blue} / ${alpha.toFixed(2)})`, dark: r >= 0.7 };
}

const LEGEND = `linear-gradient(90deg, ${[0.15, 0.5, 1].map((r) => heat(r).background).join(", ")})`;

export function VoteLegend({ signedIn }: { signedIn: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-white/55">
      <span className="flex items-center gap-2">
        Fewer
        <span aria-hidden className="h-2.5 w-28 rounded-full" style={{ background: LEGEND }} />
        More votes
      </span>
      <span className="flex items-center gap-1.5">
        <span aria-hidden className="h-3 w-3 rounded-[4px] shadow-[0_0_0_1.5px_rgb(200_243_29/0.7),0_0_10px_rgb(200_243_29/0.6)]" /> Most votes
      </span>
      {signedIn && (
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-3 w-3 rounded-[4px] border-2 border-volt" /> Your picks
        </span>
      )}
    </div>
  );
}

const WEEKNIGHTS = [0, 1, 2, 3, 4];
const WEEKEND = [5, 6];

/**
 * The vote board. Desktop: weeknights (Mon–Fri × 2 evening slots) with `side`
 * underneath, and the weekend (Sat–Sun × 5 slots) beside them. Smaller screens:
 * `side` first, then a card per day listing its slots.
 */
export function VoteGrid({
  week,
  today,
  votes,
  me,
  side,
}: {
  week: string;
  today: string;
  votes: Vote[];
  me: Voter | null;
  side: ReactNode;
}) {
  const [pending, startTransition] = useTransition();
  const [optimistic, apply] = useOptimistic(votes, (current: Vote[], t: Toggle) =>
    t.on
      ? [...current, { voterId: me!.id, name: me!.name, day: t.day, slot: t.slot }]
      : current.filter((v) => !(v.voterId === me!.id && v.day === t.day && v.slot === t.slot)),
  );

  const voterCount = new Set(optimistic.map((v) => v.voterId)).size;
  const cell = (day: number, slot: SlotId) => optimistic.filter((v) => v.day === day && v.slot === slot);
  const best = Math.max(0, ...DAYS.flatMap((_, d) => slotsFor(d).map((s) => cell(d, s.id).length)));

  function onToggle(day: number, slot: SlotId, on: boolean) {
    if (!me) return;
    startTransition(async () => {
      apply({ day, slot, on });
      await toggleVote(week, day, slot, on);
    });
  }

  const slotCell = (d: number, s: Slot, wide = false) => {
    const people = cell(d, s.id);
    return (
      <SlotCell
        key={`${d}-${s.id}`}
        label={`${DAYS[d]} ${s.label}`}
        people={people}
        me={me}
        ratio={voterCount ? people.length / voterCount : 0}
        top={people.length > 0 && people.length === best}
        wide={wide}
        onToggle={(on) => onToggle(d, s.id, on)}
      />
    );
  };
  const dateOf = (d: number) => addDays(week, d);

  /** Days across, times down. */
  const table = (days: number[], slots: readonly Slot[]) => {
    const cols = { gridTemplateColumns: `56px repeat(${days.length}, minmax(0, 1fr))` };
    return (
      <div className="space-y-2.5">
        <div className="grid gap-2.5" style={cols}>
          <span />
          {days.map((d) => (
            <DayHeader key={d} name={DAYS[d]} date={dateOf(d)} today={today} />
          ))}
        </div>
        {slots.map((s) => (
          <div key={s.id} className="grid gap-2.5" style={cols}>
            <TimeLabel slot={s} />
            {days.map((d) => slotCell(d, s))}
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className={`grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,2.3fr)] lg:items-start ${pending ? "cursor-progress" : ""}`}>
      <div className="space-y-6">
        <Card title="Weeknights" subtitle="Monday to Friday evenings" className="hidden lg:block">
          {table(WEEKNIGHTS, WEEKDAY_SLOTS)}
        </Card>
        <div className="grid gap-6 md:grid-cols-2">{side}</div>
      </div>

      <Card title="Weekend" subtitle="Saturday and Sunday" className="hidden lg:block">
        {table(WEEKEND, WEEKEND_SLOTS)}
      </Card>

      {/* Phones and tablets: one card per day, its slots stacked. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:hidden">
        {DAYS.map((dayName, d) => {
          const isToday = dateOf(d) === today;
          return (
            <section key={dayName} className="glass rounded-[28px] p-4">
              <header className="mb-3 flex items-center gap-3 px-1">
                <span
                  className={`grid h-10 w-10 place-items-center rounded-full font-rounded text-lg font-semibold ${
                    isToday ? "bg-cobalt text-white" : "border border-white/10"
                  }`}
                >
                  {Number(dateOf(d).slice(8))}
                </span>
                <span className="font-display text-[19px] font-bold tracking-[-0.02em]">{dayName}</span>
                {isToday && <span className="rounded-full bg-volt px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-ink">Today</span>}
              </header>
              <div className="space-y-2">
                {slotsFor(d).map((s) => (
                  <div key={s.id} className="grid grid-cols-[56px_minmax(0,1fr)] gap-2.5">
                    <TimeLabel slot={s} />
                    {slotCell(d, s, true)}
                  </div>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function DayHeader({ name, date, today }: { name: string; date: string; today: string }) {
  const isToday = date === today;
  return (
    <div className="ring-pill flex items-center justify-center gap-2 py-1.5 pl-3 pr-1.5">
      <span className={`text-[13px] font-medium ${isToday ? "text-white" : "text-white/60"}`}>{name.slice(0, 3)}</span>
      <span
        className={`relative grid h-8 w-8 place-items-center rounded-full font-rounded text-base font-semibold ${
          isToday ? "bg-cobalt text-white" : "border border-white/10"
        }`}
      >
        {Number(date.slice(8))}
        {isToday && <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-[rgb(21_24_31)] bg-volt" />}
      </span>
    </div>
  );
}

function TimeLabel({ slot }: { slot: Slot }) {
  return (
    <div className="flex flex-col items-end justify-center pr-1 text-right">
      <span className="font-rounded text-[15px] font-semibold leading-tight">{slot.start}</span>
      <span className="text-[11px] text-white/45">to {slot.end}</span>
    </div>
  );
}

const MAX_FACES = 4;

function SlotCell({
  label,
  people,
  me,
  ratio,
  top,
  wide,
  onToggle,
}: {
  label: string;
  people: Vote[];
  me: Voter | null;
  ratio: number;
  top: boolean;
  /** Full-width row (day list): names fit beside the faces. */
  wide: boolean;
  onToggle: (on: boolean) => void;
}) {
  const mine = !!me && people.some((p) => p.voterId === me.id);
  const fill = heat(ratio);
  const names = people.map((p) => p.name).join(", ");
  const extra = people.length - MAX_FACES;

  const ring = mine
    ? "border-volt ring-2 ring-volt/60 ring-offset-2 ring-offset-[rgb(21_24_31)]"
    : "border-white/8 enabled:hover:border-white/25";
  const glow = top ? "shadow-[0_0_0_1.5px_rgb(200_243_29/0.55),0_14px_40px_-8px_rgb(200_243_29/0.55)]" : "";

  return (
    <button
      type="button"
      disabled={!me}
      onClick={() => onToggle(!mine)}
      aria-pressed={mine}
      aria-label={`${label}: ${people.length} available${people.length ? ` (${names})` : ""}${mine ? ", including you" : ""}`}
      title={names || undefined}
      style={{ background: fill.background }}
      className={`flex min-w-0 rounded-[22px] border p-3 text-left transition disabled:cursor-default ${
        wide ? "min-h-[64px] items-center gap-3" : "min-h-[96px] flex-col justify-between gap-2"
      } ${fill.dark ? "text-ink" : "text-white"} ${ring} ${glow}`}
    >
      <span className={`flex items-start justify-between gap-2 ${wide ? "shrink-0" : "w-full"}`}>
        <span className="font-rounded text-3xl font-semibold leading-none tracking-[-0.02em] tabular-nums">{people.length}</span>
        {!wide && <Badges mine={mine} top={top} dark={fill.dark} />}
      </span>

      {people.length > 0 && (
        <span className={`flex min-w-0 items-center gap-2 ${wide ? "flex-1" : ""}`}>
          <span className="flex shrink-0 -space-x-1.5">
            {people.slice(0, MAX_FACES).map((p) => (
              <Avatar key={p.voterId} name={p.name} size="stack" />
            ))}
            {extra > 0 && (
              <span className="z-10 grid h-6 min-w-6 place-items-center rounded-full bg-ink px-1 text-[10px] font-bold text-white ring-2 ring-[rgb(21_24_31)]">
                +{extra}
              </span>
            )}
          </span>
          <span className={`min-w-0 truncate text-[12px] font-medium ${fill.dark ? "text-ink/80" : "text-white/75"}`}>{names}</span>
        </span>
      )}

      {wide && (
        <span className="ml-auto shrink-0">
          <Badges mine={mine} top={top} dark={fill.dark} />
        </span>
      )}
    </button>
  );
}

function Badges({ mine, top, dark }: { mine: boolean; top: boolean; dark: boolean }) {
  if (!mine && !top) return null;
  return (
    <span className="flex flex-wrap justify-end gap-1">
      {mine && (
        <span className={`rounded-full px-2 py-1 text-[10px] font-bold uppercase tracking-wider ${dark ? "bg-ink text-volt" : "bg-volt text-ink"}`}>
          ✓ You
        </span>
      )}
      {top && (
        <span className="flex items-center gap-1 rounded-full bg-ink/85 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-volt">
          <span className="h-1.5 w-1.5 rounded-full bg-volt" />
          Top
        </span>
      )}
    </span>
  );
}

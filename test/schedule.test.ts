// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See the schedule tests in the README.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeSchedule, isDue, nextRun, parseSchedule, Schedule } from "../src/agents/schedule";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Parse text that must be valid; fails the test otherwise. */
function sched(text: string): Schedule {
	const r = parseSchedule(text);
	if (!("schedule" in r)) throw new Error(`expected "${text}" to parse, got error: ${r.error}`);
	return r.schedule;
}

function errorOf(text: string): string {
	const r = parseSchedule(text);
	if (!("error" in r)) throw new Error(`expected "${text}" to fail, got ${JSON.stringify(r.schedule)}`);
	return r.error;
}

function cal(s: Schedule): Extract<Schedule, { kind: "calendar" }> {
	assert.equal(s.kind, "calendar");
	return s as Extract<Schedule, { kind: "calendar" }>;
}

// ---------- parsing: manual and intervals ----------

test("manual forms parse to manual", () => {
	for (const t of ["", "manual", "off", "never", "  MANUAL  ", "Off"]) {
		assert.deepEqual(sched(t), { kind: "manual" }, `input "${t}"`);
	}
});

test("interval forms parse to milliseconds", () => {
	const cases: [string, number][] = [
		["every 30m", 30 * MIN],
		["every 6h", 6 * HOUR],
		["every 2d", 2 * DAY],
		["every 1w", 7 * DAY],
		["every 45 minutes", 45 * MIN],
		["every 2 hours", 2 * HOUR],
		["hourly", HOUR],
		["EVERY   6H", 6 * HOUR],
		["every 1 minute", MIN],
		["every 3 days", 3 * DAY],
		["every 2 weeks", 14 * DAY],
	];
	for (const [text, everyMs] of cases) {
		assert.deepEqual(sched(text), { kind: "interval", everyMs }, `input "${text}"`);
	}
});

test("'every day' without a time is an error asking for a time", () => {
	assert.match(errorOf("every day"), /needs a time/);
});

test("intervals below one minute are rejected", () => {
	assert.match(errorOf("every 0m"), /shortest interval is 1 minute/);
	assert.match(errorOf("every 0 hours"), /shortest interval is 1 minute/);
});

// ---------- parsing: friendly calendar forms ----------

test("daily forms", () => {
	const expected = { kind: "calendar", minutes: [0], hours: [18], daysOfMonth: null, months: null, daysOfWeek: null };
	assert.deepEqual(sched("daily 18:00"), expected);
	assert.deepEqual(sched("every day at 18:00"), expected);
	assert.deepEqual(sched("every day 18:00"), expected);
	assert.deepEqual(sched("Daily 6pm"), { ...expected, hours: [18] });
	assert.deepEqual(sched("daily 6:30pm"), { ...expected, hours: [18], minutes: [30] });
	assert.deepEqual(sched("daily 9:00"), { ...expected, hours: [9] });
	assert.deepEqual(sched("daily 00:05"), { ...expected, hours: [0], minutes: [5] });
});

test("12-hour times map correctly", () => {
	assert.equal(cal(sched("daily 12am")).hours[0], 0);
	assert.equal(cal(sched("daily 12pm")).hours[0], 12);
	assert.equal(cal(sched("daily 11:45 am")).hours[0], 11);
	assert.equal(cal(sched("daily 11:45 am")).minutes[0], 45);
});

test("weekdays and weekends", () => {
	assert.deepEqual(sched("weekdays 09:00"), { kind: "calendar", minutes: [0], hours: [9], daysOfMonth: null, months: null, daysOfWeek: [1, 2, 3, 4, 5] });
	assert.deepEqual(sched("weekends 10:00"), { kind: "calendar", minutes: [0], hours: [10], daysOfMonth: null, months: null, daysOfWeek: [0, 6] });
});

test("single weekday, plural, and 'at' forms", () => {
	assert.deepEqual(cal(sched("mondays 09:00")).daysOfWeek, [1]);
	assert.deepEqual(cal(sched("monday at 09:00")).daysOfWeek, [1]);
	assert.deepEqual(cal(sched("Monday 9:00")).daysOfWeek, [1]);
	assert.deepEqual(cal(sched("mon 09:00")).daysOfWeek, [1]);
});

test("comma lists of weekdays, with optional spaces", () => {
	assert.deepEqual(cal(sched("mon,wed,fri 09:00")).daysOfWeek, [1, 3, 5]);
	assert.deepEqual(cal(sched("fri, mon , wed 09:00")).daysOfWeek, [1, 3, 5]);
	assert.deepEqual(cal(sched("sunday and saturday 08:00")).daysOfWeek, [0, 6]);
});

test("monthly on a day of the month", () => {
	const s = cal(sched("monthly 1 09:00"));
	assert.deepEqual(s.daysOfMonth, [1]);
	assert.deepEqual(s.hours, [9]);
	assert.deepEqual(s.minutes, [0]);
	assert.equal(s.daysOfWeek, null);
	assert.deepEqual(cal(sched("monthly 15th 09:00")).daysOfMonth, [15]);
});

// ---------- parsing: cron ----------

test("plain cron keeps its source text", () => {
	const s = cal(sched("0 18 * * *"));
	assert.deepEqual(s, {
		kind: "calendar",
		minutes: [0],
		hours: [18],
		daysOfMonth: null,
		months: null,
		daysOfWeek: null,
		source: "0 18 * * *",
	});
});

test("cron lists, ranges and steps", () => {
	assert.deepEqual(cal(sched("*/15 * * * *")).minutes, [0, 15, 30, 45]);
	assert.equal(cal(sched("*/15 * * * *")).hours.length, 24);
	assert.deepEqual(cal(sched("10-50/10 9 * * *")).minutes, [10, 20, 30, 40, 50]);
	assert.deepEqual(cal(sched("0 0 1,15 * *")).daysOfMonth, [1, 15]);
	assert.deepEqual(cal(sched("0 9 * * 1-5")).daysOfWeek, [1, 2, 3, 4, 5]);
	assert.deepEqual(cal(sched("0 9 * 1-3,12 *")).months, [1, 2, 3, 12]);
	assert.deepEqual(cal(sched("5/20 * * * *")).minutes, [5, 25, 45]);
});

test("cron day-of-week 7 means Sunday", () => {
	assert.deepEqual(cal(sched("0 9 * * 7")).daysOfWeek, [0]);
	assert.deepEqual(cal(sched("0 9 * * 0,7")).daysOfWeek, [0]);
});

// ---------- parsing: invalid input ----------

test("unknown text gives the helpful message", () => {
	assert.equal(errorOf("every banana"), `Can't read "every banana". Try "daily 18:00", "every 6h", "weekdays 09:00" or a cron like "0 18 * * *".`);
	assert.equal(typeof errorOf("tomorrow-ish"), "string");
});

test("invalid friendly times and days are errors", () => {
	for (const t of ["daily", "daily 25:00", "daily 13pm", "daily 6:60pm", "daily 18", "monthly 32 09:00", "monthly 0 09:00", "funday 09:00", "weekdays"]) {
		assert.equal(typeof errorOf(t), "string", `input "${t}"`);
	}
});

test("invalid cron is an error with a reason", () => {
	assert.match(errorOf("60 * * * *"), /minute "60" is out of range 0-59/);
	assert.match(errorOf("0 24 * * *"), /hour "24" is out of range 0-23/);
	assert.match(errorOf("* * * * 8"), /day-of-week "8" is out of range 0-7/);
	assert.match(errorOf("* * 0 * *"), /day-of-month "0" is out of range 1-31/);
	assert.match(errorOf("5-2 * * * *"), /goes backwards/);
	assert.match(errorOf("*/0 * * * *"), /must be at least 1/);
	assert.match(errorOf("0 18 * *"), /Can't read/);
	assert.match(errorOf("1-* * * * *"), /isn't valid/);
});

// ---------- nextRun ----------

test("manual never runs", () => {
	assert.equal(nextRun({ kind: "manual" }, new Date(2026, 0, 1)), null);
});

test("nextRun across midnight", () => {
	const next = nextRun(sched("daily 00:30"), new Date(2026, 0, 5, 23, 59));
	assert.ok(next);
	assert.equal(next.getFullYear(), 2026);
	assert.equal(next.getMonth(), 0);
	assert.equal(next.getDate(), 6);
	assert.equal(next.getHours(), 0);
	assert.equal(next.getMinutes(), 30);
});

test("nextRun is strictly after the given time", () => {
	const next = nextRun(sched("daily 18:00"), new Date(2026, 0, 5, 18, 0));
	assert.ok(next);
	assert.equal(next.getDate(), 6);
	assert.equal(next.getHours(), 18);
	assert.equal(next.getMinutes(), 0);
});

test("nextRun at month end", () => {
	const next = nextRun(sched("monthly 1 09:00"), new Date(2026, 0, 31, 10, 0));
	assert.ok(next);
	assert.equal(next.getMonth(), 1);
	assert.equal(next.getDate(), 1);
	assert.equal(next.getHours(), 9);

	const last = nextRun(sched("0 9 31 * *"), new Date(2026, 3, 15));
	assert.ok(last);
	assert.equal(last.getMonth(), 4);
	assert.equal(last.getDate(), 31);
});

test("nextRun finds the leap day", () => {
	const next = nextRun(sched("0 9 29 2 *"), new Date(2026, 0, 1));
	assert.ok(next);
	assert.equal(next.getFullYear(), 2028);
	assert.equal(next.getMonth(), 1);
	assert.equal(next.getDate(), 29);
	assert.equal(next.getHours(), 9);
	assert.equal(next.getMinutes(), 0);
});

test("nextRun returns null when nothing can match", () => {
	assert.equal(nextRun(sched("0 0 31 2 *"), new Date(2026, 0, 1)), null);
});

test("weekdays skip the weekend", () => {
	// 2026-12-05 is a Saturday.
	const sat = new Date(2026, 11, 5, 12, 0);
	assert.equal(sat.getDay(), 6);
	const next = nextRun(sched("weekdays 09:00"), sat);
	assert.ok(next);
	assert.equal(next.getDay(), 1, "next weekday run is a Monday");
	assert.equal(next.getDate(), 7);
	assert.equal(next.getHours(), 9);

	// Friday evening, after 09:00 -> Monday.
	const fri = nextRun(sched("weekdays 09:00"), new Date(2026, 11, 4, 20, 0));
	assert.ok(fri);
	assert.equal(fri.getDay(), 1);
	assert.equal(fri.getDate(), 7);
});

test("cron step and range", () => {
	const next = nextRun(sched("*/15 * * * *"), new Date(2026, 0, 5, 10, 7));
	assert.ok(next);
	assert.equal(next.getHours(), 10);
	assert.equal(next.getMinutes(), 15);

	const range = nextRun(sched("10-50/10 9 * * *"), new Date(2026, 0, 5, 9, 50));
	assert.ok(range);
	assert.equal(range.getDate(), 6);
	assert.equal(range.getHours(), 9);
	assert.equal(range.getMinutes(), 10);
});

test("day-of-month OR day-of-week when both are restricted", () => {
	// "0 9 13 * 5": the 13th, or any Friday.
	const s = sched("0 9 13 * 5");
	const first = nextRun(s, new Date(2026, 0, 1));
	assert.ok(first);
	assert.equal(first.getDate(), 2, "Friday 2 Jan 2026 comes before the 13th");
	assert.equal(first.getDay(), 5);

	const second = nextRun(s, first);
	assert.ok(second);
	assert.equal(second.getDate(), 9, "next Friday");

	const third = nextRun(s, second);
	assert.ok(third);
	assert.equal(third.getDate(), 13, "the 13th, a Tuesday, before the Friday 16th");
});

test("day-of-month AND day-of-week when only one is restricted", () => {
	// Mondays only: day-of-month is '*'.
	const next = nextRun(sched("0 9 * * 1"), new Date(2026, 0, 1));
	assert.ok(next);
	assert.equal(next.getDay(), 1);
	assert.equal(next.getDate(), 5);
});

test("interval: no last run means due now", () => {
	const after = new Date(2026, 0, 5, 10, 0);
	assert.deepEqual(nextRun(sched("every 30m"), after), after);
});

test("interval: next is last run plus interval, or now when overdue", () => {
	const after = new Date(2026, 0, 5, 10, 0);
	const recent = new Date(after.getTime() - 10 * MIN);
	assert.equal(nextRun(sched("every 30m"), after, recent)!.getTime(), recent.getTime() + 30 * MIN);

	const old = new Date(after.getTime() - 2 * HOUR);
	assert.equal(nextRun(sched("every 30m"), after, old)!.getTime(), after.getTime());
});

// ---------- isDue ----------

test("isDue: catch-up after a missed day runs once", () => {
	const s = sched("daily 18:00");
	const since = new Date(2026, 0, 1, 8, 0);
	const lastRun = new Date(2026, 0, 4, 17, 0); // yesterday 17:00
	const now = new Date(2026, 0, 5, 8, 0); // today 08:00
	assert.equal(isDue(s, now, lastRun, since), true, "yesterday's 18:00 run was missed");
});

test("isDue: no missed run yet", () => {
	const s = sched("daily 18:00");
	const since = new Date(2026, 0, 1, 8, 0);
	const lastRun = new Date(2026, 0, 4, 18, 5); // yesterday 18:05, after the 18:00 fire
	const now = new Date(2026, 0, 5, 17, 0); // today 17:00
	assert.equal(isDue(s, now, lastRun, since), false);
});

test("isDue: never run uses 'since' as the reference", () => {
	const s = sched("daily 18:00");
	const since = new Date(2026, 0, 5, 9, 0);
	assert.equal(isDue(s, new Date(2026, 0, 5, 17, 59), undefined, since), false);
	assert.equal(isDue(s, new Date(2026, 0, 5, 18, 0), undefined, since), true);
	assert.equal(isDue(s, new Date(2026, 0, 5, 18, 1), undefined, since), true);
});

test("isDue: interval and manual", () => {
	const s = sched("every 1h");
	const lastRun = new Date(2026, 0, 5, 10, 0);
	assert.equal(isDue(s, new Date(2026, 0, 5, 10, 59), lastRun, lastRun), false);
	assert.equal(isDue(s, new Date(2026, 0, 5, 11, 0), lastRun, lastRun), true);
	assert.equal(isDue(s, new Date(2026, 0, 5, 11, 0), undefined, lastRun), true);
	assert.equal(isDue({ kind: "manual" }, new Date(2026, 0, 5), undefined, new Date(2025, 0, 1)), false);
});

// ---------- DST ----------

test("a daily local-time schedule keeps its wall-clock time across a DST change", () => {
	// Find a DST transition in the machine's time zone (if there is one) by scanning the year's offsets.
	let transition: Date | null = null;
	let prevOffset = new Date(2026, 0, 1).getTimezoneOffset();
	for (let t = new Date(2026, 0, 1).getTime(); t < new Date(2027, 0, 1).getTime(); t += HOUR) {
		const off = new Date(t).getTimezoneOffset();
		if (off !== prevOffset) {
			transition = new Date(t);
			break;
		}
		prevOffset = off;
	}

	// Start from three days before the transition, or from a fixed date if the machine has no DST.
	const start = transition ? new Date(transition.getFullYear(), transition.getMonth(), transition.getDate() - 3, 12, 0) : new Date(2026, 2, 5, 12, 0);
	const s = sched("daily 09:30");

	let cursor = start;
	let previousDay = -1;
	for (let i = 0; i < 6; i++) {
		const next = nextRun(s, cursor);
		assert.ok(next);
		assert.equal(next.getHours(), 9, "local hour stays 9 across the change");
		assert.equal(next.getMinutes(), 30, "local minute stays 30");
		if (previousDay !== -1) {
			assert.notEqual(next.getDate(), previousDay, "each run lands on a new calendar day");
		}
		previousDay = next.getDate();
		cursor = next;
	}
});

// ---------- describeSchedule ----------

test("describeSchedule: friendly text", () => {
	assert.equal(describeSchedule({ kind: "manual" }), "Manual");
	assert.equal(describeSchedule({ kind: "interval", everyMs: 6 * HOUR }), "Every 6 hours");
	assert.equal(describeSchedule({ kind: "interval", everyMs: 30 * MIN }), "Every 30 minutes");
	assert.equal(describeSchedule({ kind: "interval", everyMs: HOUR }), "Every hour");
	assert.equal(describeSchedule({ kind: "interval", everyMs: DAY }), "Every day");
	assert.equal(describeSchedule({ kind: "interval", everyMs: 2 * DAY }), "Every 2 days");
	assert.equal(describeSchedule({ kind: "interval", everyMs: 7 * DAY }), "Every week");
	assert.equal(describeSchedule(sched("daily 18:00")), "Every day at 18:00");
	assert.equal(describeSchedule(sched("weekdays 09:00")), "Weekdays at 09:00");
	assert.equal(describeSchedule(sched("mondays 09:00")), "Mondays at 09:00");
	assert.equal(describeSchedule(sched("mon,wed,fri 09:00")), "Mon, Wed, Fri at 09:00");
	assert.equal(describeSchedule(sched("weekends 10:00")), "Weekends at 10:00");
	assert.equal(describeSchedule(sched("monthly 1 09:00")), "On the 1st of each month at 09:00");
	assert.equal(describeSchedule(sched("monthly 22 09:00")), "On the 22nd of each month at 09:00");
});

test("describeSchedule: cron keeps the original text", () => {
	assert.equal(describeSchedule(sched("0 18 * * *")), "Cron: 0 18 * * *");
	assert.equal(describeSchedule(sched("*/15 9-17 * * 1-5")), "Cron: */15 9-17 * * 1-5");
});

test("describeSchedule: calendar without source falls back to a cron-like text", () => {
	const s: Schedule = { kind: "calendar", minutes: [0, 30], hours: [9], daysOfMonth: null, months: null, daysOfWeek: [1] };
	assert.equal(describeSchedule(s), "Cron: 0,30 9 * * 1");
});

test("fall-back: nextRun is always strictly after `after`, including inside the repeated hour", () => {
	// Find the fall-back transition (clocks go back an hour) in the machine's time zone in 2026, if there is one.
	const from = new Date(2026, 0, 1).getTime();
	const to = new Date(2027, 0, 1).getTime();
	let transition: number | null = null;
	for (let t = from + HOUR; t < to && transition === null; t += HOUR) {
		if (new Date(t).getTimezoneOffset() > new Date(t - HOUR).getTimezoneOffset()) transition = t;
	}
	if (transition === null) return; // no DST in this time zone: nothing to check
	const T = transition;
	const hour = new Date(T - MIN).getHours(); // the repeated wall-clock hour
	for (const text of ["*/15 * * * *", `daily ${hour}:30`]) {
		const s = sched(text);
		for (let t = T - 2 * HOUR; t <= T + 2 * HOUR; t += 30_000) {
			const after = new Date(t);
			const next = nextRun(s, after);
			assert.ok(next, `${text} at ${after.toISOString()} has a next run`);
			assert.ok(next.getTime() > after.getTime(), `${text}: next ${next.toISOString()} must be after ${after.toISOString()}`);
		}
	}
});

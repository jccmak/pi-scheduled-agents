/**
 * Agent schedules: parse the `schedule:` text from agent frontmatter and work out when runs are due.
 *
 * Pure module (no Obsidian imports) so it can be unit-tested. All times are LOCAL time, computed with
 * plain `Date` arithmetic so daylight-saving shifts are handled by the Date object itself.
 */

export interface CalendarSchedule {
	kind: "calendar";
	/** Sorted minutes past the hour (0-59). */
	minutes: number[];
	/** Sorted hours of the day (0-23). */
	hours: number[];
	/** Sorted days of the month (1-31); null = any day. */
	daysOfMonth: number[] | null;
	/** Sorted months (1-12); null = any month. */
	months: number[] | null;
	/** Sorted days of the week (0 = Sunday .. 6 = Saturday); null = any day. */
	daysOfWeek: number[] | null;
	/** Original cron text, kept for display. Only set for cron schedules. */
	source?: string;
}

export type Schedule = { kind: "manual" } | { kind: "interval"; everyMs: number } | CalendarSchedule;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** How far ahead nextRun searches before giving up (about five years). */
const SEARCH_SPAN_MS = 5 * 366 * DAY_MS;

const UNIT_MS: Record<string, number> = {
	m: MINUTE_MS, min: MINUTE_MS, mins: MINUTE_MS, minute: MINUTE_MS, minutes: MINUTE_MS,
	h: HOUR_MS, hr: HOUR_MS, hrs: HOUR_MS, hour: HOUR_MS, hours: HOUR_MS,
	d: DAY_MS, day: DAY_MS, days: DAY_MS,
	w: WEEK_MS, wk: WEEK_MS, wks: WEEK_MS, week: WEEK_MS, weeks: WEEK_MS,
};

const DAY_WORDS: Record<string, number> = {};
["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].forEach((long, i) => {
	const short = long.slice(0, 3);
	DAY_WORDS[long] = i;
	DAY_WORDS[`${long}s`] = i;
	DAY_WORDS[short] = i;
});
DAY_WORDS["tues"] = 2;
DAY_WORDS["thur"] = 4;
DAY_WORDS["thurs"] = 4;

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_PLURALS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

const CRON_FIELD_NAMES = ["minute", "hour", "day-of-month", "month", "day-of-week"] as const;
const CRON_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** Lower-case, tidy spacing, and drop the filler word "at" so the friendly forms are easy to match. */
function normalize(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/\s*,\s*/g, ",")
		.replace(/(\d)\s+(am|pm)\b/g, "$1$2")
		.replace(/\bat\b/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function cantRead(original: string): string {
	return `Can't read "${original}". Try "daily 18:00", "every 6h", "weekdays 09:00" or a cron like "0 18 * * *".`;
}

function uniqSorted(values: number[]): number[] {
	return [...new Set(values)].sort((a, b) => a - b);
}

/** Parse "18:00", "9:00", "6pm", "6:30pm". Returns null if the text is not a time. */
function parseTime(text: string): { hour: number; minute: number } | null {
	const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(text);
	if (!m || (m[2] === undefined && m[3] === undefined)) return null;
	let hour = Number(m[1]);
	const minute = m[2] === undefined ? 0 : Number(m[2]);
	if (m[3] !== undefined) {
		if (hour < 1 || hour > 12) return null;
		hour = (hour % 12) + (m[3] === "pm" ? 12 : 0);
	} else if (hour > 23) {
		return null;
	}
	if (minute > 59) return null;
	return { hour, minute };
}

/** Friendly calendar forms such as "daily 18:00" or "mon,wed,fri 9am". Null if the text is not one. */
function parseFriendly(s: string): CalendarSchedule | null {
	const tokens = s.split(" ");
	if (tokens.length < 2) return null;
	const time = parseTime(tokens[tokens.length - 1]);
	if (!time) return null;
	const prefix = tokens.slice(0, -1).join(" ");
	const at = (daysOfWeek: number[] | null, daysOfMonth: number[] | null = null): CalendarSchedule => ({
		kind: "calendar",
		minutes: [time.minute],
		hours: [time.hour],
		daysOfMonth,
		months: null,
		daysOfWeek,
	});

	if (prefix === "daily" || prefix === "every day") return at(null);
	if (prefix === "weekdays") return at([1, 2, 3, 4, 5]);
	if (prefix === "weekends") return at([0, 6]);

	const monthly = /^monthly (\d{1,2})(?:st|nd|rd|th)?$/.exec(prefix);
	if (monthly) {
		const dom = Number(monthly[1]);
		return dom >= 1 && dom <= 31 ? at(null, [dom]) : null;
	}

	const names = prefix.split(/[,\s]+/).filter((w) => w !== "" && w !== "and");
	if (names.length === 0 || !names.every((w) => w in DAY_WORDS)) return null;
	return at(uniqSorted(names.map((w) => DAY_WORDS[w])));
}

/** Parse one cron field. Returns `any` for a bare "*" (used for the day-of-month / day-of-week OR rule). */
function parseCronField(field: string, index: number): { any: boolean; values: number[] } {
	const name = CRON_FIELD_NAMES[index];
	const [min, max] = CRON_RANGES[index];
	if (field === "*") {
		const all: number[] = [];
		for (let v = min; v <= max; v++) all.push(v);
		return { any: true, values: all };
	}
	const values: number[] = [];
	for (const part of field.split(",")) {
		const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
		if (!m || (m[1] === "*" && m[2] !== undefined)) {
			throw new Error(`Cron ${name} field "${part}" isn't valid. Use numbers, *, lists (1,15), ranges (1-5) or steps (*/15).`);
		}
		let lo: number;
		let hi: number;
		if (m[1] === "*") {
			lo = min;
			hi = max;
		} else {
			lo = Number(m[1]);
			hi = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? max : lo;
		}
		const step = m[3] !== undefined ? Number(m[3]) : 1;
		if (step < 1) throw new Error(`Cron step in "${part}" must be at least 1.`);
		if (lo < min || hi > max) throw new Error(`Cron ${name} "${part}" is out of range ${min}-${max}.`);
		if (lo > hi) throw new Error(`Cron ${name} range "${part}" goes backwards.`);
		for (let v = lo; v <= hi; v += step) values.push(v);
	}
	return { any: false, values: uniqSorted(values) };
}

/** Parse a 5-field cron expression (minute hour day-of-month month day-of-week). Throws with a readable message. */
function parseCron(fields: string[], source: string): CalendarSchedule {
	const minutes = parseCronField(fields[0], 0).values;
	const hours = parseCronField(fields[1], 1).values;
	const dom = parseCronField(fields[2], 2);
	const months = parseCronField(fields[3], 3);
	const dow = parseCronField(fields[4], 4);
	return {
		kind: "calendar",
		minutes,
		hours,
		daysOfMonth: dom.any ? null : dom.values,
		months: months.any ? null : months.values,
		daysOfWeek: dow.any ? null : uniqSorted(dow.values.map((d) => (d === 7 ? 0 : d))),
		source,
	};
}

/**
 * Parse the `schedule:` text of an agent. Accepts "manual", intervals ("every 6h", "hourly"),
 * friendly calendar forms ("daily 18:00", "weekdays 09:00") and 5-field cron.
 * @returns the parsed schedule, or an `error` message suitable for showing to the user.
 */
export function parseSchedule(text: string): { schedule: Schedule } | { error: string } {
	const original = text.trim();
	const s = normalize(text);

	if (s === "" || s === "manual" || s === "off" || s === "never") return { schedule: { kind: "manual" } };
	if (s === "hourly") return { schedule: { kind: "interval", everyMs: HOUR_MS } };
	if (s === "every day") return { error: `"every day" needs a time, e.g. "every day at 18:00" or "daily 18:00".` };

	const interval = /^every (\d+) ?([a-z]+)$/.exec(s);
	if (interval) {
		const unit = UNIT_MS[interval[2]];
		if (unit === undefined) return { error: cantRead(original) };
		const everyMs = Number(interval[1]) * unit;
		if (everyMs < MINUTE_MS) return { error: "The shortest interval is 1 minute." };
		return { schedule: { kind: "interval", everyMs } };
	}

	const friendly = parseFriendly(s);
	if (friendly) return { schedule: friendly };

	const fields = s.split(" ");
	if (fields.length === 5 && fields.every((f) => /^[\d*,/-]+$/.test(f))) {
		try {
			return { schedule: parseCron(fields, original.replace(/\s+/g, " ")) };
		} catch (e) {
			return { error: e instanceof Error ? e.message : cantRead(original) };
		}
	}

	return { error: cantRead(original) };
}

/**
 * Find the first matching calendar fire time strictly after `after` (local time), or null within ~5 years.
 * The search starts at an absolute minute boundary, not at a rebuilt local time: inside a repeated
 * (fall-back) hour, rebuilding `after` from its local fields lands an hour early. Candidates are
 * resolved from local fields and kept only if they are at or after that start, so the result is always
 * strictly after `after`. A wall-clock time in the repeated hour fires once, on its first pass.
 */
function nextCalendar(s: CalendarSchedule, after: Date): Date | null {
	// First whole minute strictly after `after`, in absolute time.
	const startMs = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
	const limitMs = startMs + SEARCH_SPAN_MS;
	const start = new Date(startMs);
	let day = new Date(start.getFullYear(), start.getMonth(), start.getDate());

	while (day.getTime() <= limitMs) {
		const monthOk = s.months === null || s.months.includes(day.getMonth() + 1);
		if (monthOk && dayMatches(s, day)) {
			let best: number | null = null;
			for (const h of s.hours) {
				for (const m of s.minutes) {
					const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0).getTime();
					if (t >= startMs && (best === null || t < best)) best = t;
				}
			}
			if (best !== null) return new Date(best);
		}
		day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
	}
	return null;
}

/** Cron day rule: when both day-of-month and day-of-week are restricted, either one matching is enough. */
function dayMatches(s: CalendarSchedule, day: Date): boolean {
	const domOk = s.daysOfMonth === null || s.daysOfMonth.includes(day.getDate());
	const dowOk = s.daysOfWeek === null || s.daysOfWeek.includes(day.getDay());
	if (s.daysOfMonth !== null && s.daysOfWeek !== null) return domOk || dowOk;
	return domOk && dowOk;
}

/**
 * The next time a schedule should fire.
 * - manual: null.
 * - interval: `lastRun + every`, or `after` if that is already past (overdue) or there is no last run (due now).
 * - calendar: the first matching local minute strictly after `after` (null if none within ~5 years).
 */
export function nextRun(schedule: Schedule, after: Date, lastRun?: Date): Date | null {
	switch (schedule.kind) {
		case "manual":
			return null;
		case "interval": {
			if (!lastRun) return new Date(after.getTime());
			const due = lastRun.getTime() + schedule.everyMs;
			return new Date(Math.max(due, after.getTime()));
		}
		case "calendar":
			return nextCalendar(schedule, after);
	}
}

/**
 * Whether a run is due now. Used by the scheduler on each tick and on startup to catch up missed runs.
 * Calendar: a fire time t exists with (lastRun ?? since) < t <= now.
 * Interval: due if never run, or now >= lastRun + every.
 * Manual: never due.
 * @param since when the agent was enabled or approved; the reference point when there is no last run.
 */
export function isDue(schedule: Schedule, now: Date, lastRun: Date | undefined, since: Date): boolean {
	switch (schedule.kind) {
		case "manual":
			return false;
		case "interval":
			return lastRun === undefined || now.getTime() >= lastRun.getTime() + schedule.everyMs;
		case "calendar": {
			const from = lastRun ?? since;
			const next = nextCalendar(schedule, from);
			return next !== null && next.getTime() <= now.getTime();
		}
	}
}

function pad2(n: number): string {
	return n < 10 ? `0${n}` : `${n}`;
}

function ordinal(n: number): string {
	const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
	return `${n}${suffix}`;
}

function sameDays(a: number[] | null, b: number[]): boolean {
	return a !== null && a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Short human-readable description, e.g. "Every 6 hours", "Weekdays at 09:00", "Cron: 0 18 * * *". */
export function describeSchedule(schedule: Schedule): string {
	if (schedule.kind === "manual") return "Manual";

	if (schedule.kind === "interval") {
		const ms = schedule.everyMs;
		const units: [number, string][] = [[WEEK_MS, "week"], [DAY_MS, "day"], [HOUR_MS, "hour"], [MINUTE_MS, "minute"]];
		for (const [size, label] of units) {
			if (ms % size === 0) {
				const n = ms / size;
				return n === 1 ? `Every ${label}` : `Every ${n} ${label}s`;
			}
		}
		return `Every ${ms} ms`;
	}

	if (schedule.source !== undefined) return `Cron: ${schedule.source}`;

	const cronText = (): string => {
		const list = (xs: number[] | null): string => (xs === null ? "*" : xs.join(","));
		return `Cron: ${schedule.minutes.join(",")} ${schedule.hours.join(",")} ${list(schedule.daysOfMonth)} ${list(schedule.months)} ${list(schedule.daysOfWeek)}`;
	};

	const single = schedule.minutes.length === 1 && schedule.hours.length === 1 && schedule.months === null;
	if (!single) return cronText();
	const at = `${pad2(schedule.hours[0])}:${pad2(schedule.minutes[0])}`;
	const dow = schedule.daysOfWeek;

	if (schedule.daysOfMonth === null) {
		if (dow === null) return `Every day at ${at}`;
		if (sameDays(dow, [1, 2, 3, 4, 5])) return `Weekdays at ${at}`;
		if (sameDays(dow, [0, 6])) return `Weekends at ${at}`;
		if (dow.length === 1) return `${DAY_PLURALS[dow[0]]} at ${at}`;
		return `${dow.map((d) => DAY_LABELS[d]).join(", ")} at ${at}`;
	}
	if (schedule.daysOfMonth.length === 1 && dow === null) {
		return `On the ${ordinal(schedule.daysOfMonth[0])} of each month at ${at}`;
	}
	return cronText();
}

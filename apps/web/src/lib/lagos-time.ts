/**
 * Dates and times as they are in Plateau State, whatever the laptop is set to.
 *
 * West Africa Time is UTC+1 all year, with no summer time, so an hour's shift is
 * the whole conversion.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The instant moved so that its UTC fields read as Lagos ones. */
const shifted = (iso: string | number | Date) => new Date(new Date(iso).getTime() + HOUR);

/** `2027-01-04`, the day in Lagos. Empty for a time that cannot be read. */
export const lagosDay = (iso: string | number | Date) => {
  const d = shifted(iso);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
};

/** The hour in Lagos, 0 to 23. */
export const lagosHour = (iso: string | number | Date) => shifted(iso).getUTCHours();

/** An ISO time as a `datetime-local` value: no zone, read as Lagos. */
export const toLagosInput = (iso: string) => {
  const d = shifted(iso);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16);
};

/** A `datetime-local` value, typed as Lagos time, as the ISO time the API wants. */
export const fromLagosInput = (value: string) => new Date(`${value}+01:00`).toISOString();

/** `day` (YYYY-MM-DD) moved by a number of days. */
export const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);

/** The Monday of the week `day` is in. */
export const mondayOf = (day: string) => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));

/** `4 Jan 2027` */
export const dayLabel = (day: string) =>
  new Date(day).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The three ways a time is shown to staff: always Nigeria's clock and Nigeria's order, whatever the laptop is set to. */
const shown = (options: Intl.DateTimeFormatOptions) => (iso: string | number | Date | null | undefined) => {
  const d = new Date(iso ?? NaN);
  return isNaN(d.getTime()) ? '—' : d.toLocaleString('en-GB', { ...options, timeZone: 'Africa/Lagos' });
};
/** `24 Dec 2026, 09:05` */
export const lagosDateTime = shown({ day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
/** `24 Dec 2026` */
export const lagosDate = shown({ day: 'numeric', month: 'short', year: 'numeric' });
/** `09:05` */
export const lagosTime = shown({ hour: '2-digit', minute: '2-digit' });
/** For a list: the time if it is today in Nigeria, else the date. */
export const lagosWhen = (iso: string | number | Date) => (lagosDay(iso) === lagosDay(Date.now()) ? lagosTime(iso) : lagosDate(iso));
/** `Thursday 24 December` */
export const lagosToday = shown({ weekday: 'long', day: 'numeric', month: 'long' });

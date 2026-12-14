import { describeDay, toDayKey } from './day.js';
import { formatTime } from './format.js';

/** Values for <input type="date"> and <input type="time">, in local time. */
export function toInputValues(date) {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return { date: toDayKey(date), time: `${hours}:${minutes}` };
}

/** The local moment the two inputs describe, or null while either is incomplete. */
export function fromInputValues(date, time) {
  if (!date || !time) return null;
  const result = new Date(`${date}T${time}`);
  return Number.isNaN(result.getTime()) ? null : result;
}

export function minutesFromNow(minutes) {
  // Rounded up to a whole minute, matching what the time input can show.
  return new Date(Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000);
}

export function tomorrowAt(hours, minutes = 0) {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hours, minutes, 0, 0);
  return date;
}

/** e.g. "Today, 05:30 PM" or "Monday, December 7, 2026, 09:00 AM" */
export function describeReminderTime(timestamp) {
  const { label, date } = describeDay(toDayKey(new Date(timestamp)), toDayKey());
  const near = label === 'Today' || label === 'Tomorrow' || label === 'Yesterday';
  return `${near ? label : `${label}, ${date}`}, ${formatTime(timestamp)}`;
}

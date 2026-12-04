'use strict';

// Game time as stored on snapshots ('1962-04-15T05:00', UTC calendar, no time zone).

function parseGameTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value || ''));
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4] || 0), Number(match[5] || 0));
  return Number.isFinite(ms) ? ms : null;
}

function formatGameTime(ms) {
  return new Date(ms).toISOString().slice(0, 16);
}

function floorGameTime(ms, interval) {
  const date = new Date(ms);
  if (interval === 'month') {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0);
  }
  if (interval === 'day') {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0);
  }
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0);
}

function addGameInterval(ms, interval, step) {
  const date = new Date(ms);
  if (interval === 'month') date.setUTCMonth(date.getUTCMonth() + step);
  else if (interval === 'day') date.setUTCDate(date.getUTCDate() + step);
  else date.setUTCHours(date.getUTCHours() + step);
  return date.getTime();
}

// The game's own calendar: every year has 365 days (February 28, no leap years).
// Game time as a count of hours in that calendar, for adding durations the game
// keeps (a delayed event's remaining months of 30 days, days and hours).
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.map((_, i) => MONTH_DAYS.slice(0, i).reduce((a, b) => a + b, 0));

function gameCalendarHours(value) {
  const match = /^(\d{1,4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value || ''));
  if (!match) return null;
  const [year, month, day, hour] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] || 0)];
  if (month < 1 || month > 12 || day < 1 || day > MONTH_DAYS[month - 1] || hour > 23) return null;
  return (year * 365 + MONTH_START[month - 1] + day - 1) * 24 + hour;
}

function formatGameCalendarHours(hours) {
  if (!Number.isSafeInteger(hours) || hours < 0) return null;
  const pad = (n) => String(n).padStart(2, '0');
  let days = Math.floor(hours / 24);
  const year = Math.floor(days / 365);
  days -= year * 365;
  let month = 0;
  while (month < 11 && days >= MONTH_START[month + 1]) month += 1;
  return `${String(year).padStart(4, '0')}-${pad(month + 1)}-${pad(days - MONTH_START[month] + 1)}T${pad(hours % 24)}:00`;
}

// The state at an instant is the last sample at or before it (snapshots in revision
// order, each with `ms`).
function lastSnapshotAtOrBefore(snapshots, ms) {
  let result = null;
  for (const snapshot of snapshots) {
    if (snapshot.ms <= ms) result = snapshot;
    else break;
  }
  return result;
}

module.exports = { parseGameTime, formatGameTime, floorGameTime, addGameInterval, lastSnapshotAtOrBefore, gameCalendarHours, formatGameCalendarHours };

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

module.exports = { parseGameTime, formatGameTime, floorGameTime, addGameInterval, lastSnapshotAtOrBefore };

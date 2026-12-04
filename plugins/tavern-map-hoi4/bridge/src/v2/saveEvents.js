'use strict';

// Game events from the records the game itself keeps in every save, worked out for
// each pair of consecutive saves of a stream (ingest.js diff()). Only the engine's
// save format is used — the same for every mod and game version; no mod's own keys.
//
//   record (text saves)              a change between two saves means
//   global.fired_event_names.id      new id: that one-time event fired in between (country not kept)
//   country.delayed_event.*          scheduled before, gone now, remaining time used up:
//                                    the event came due at (earlier save + remaining time)
//   global.pending_events.event*     new pending id: the event fired and waits for an answer
//                                    (AI countries answer after a while too)
//   country.focus.completed          new entry: the focus was completed
//   country.decision_status.*        a decision became active or went on cooldown (taken) /
//                                    left the active list (its time ended)
//
// A delayed event's remaining time is months of 30 days + days + hours: on two saves of
// one campaign every scheduled event dropped by exactly the time in between, across
// month ends too. Game time is counted in the game's calendar (gameTime.js).
//
// Records come from readings: the values that changed at the new revision (they start
// or end at it), plus the unchanged fields of a changed delayed event / cooldown entry
// (one record lookup each). A pair is compared only when both saves are text saves
// (binary saves do not publish these records; the text save header `global.date`
// marks them), they are consecutive and game time moved forward. What game.log already
// reported for the same span (same event / focus / decision and country) is not repeated.

const { hashId, recordIdFor } = require('./readingRows');
const { gameCalendarHours, formatGameCalendarHours } = require('./gameTime');

const FIRED = 'global.fired_event_names.id';
const FOCUS = 'country.focus.completed';
const DELAYED = 'country.delayed_event.';
const DECISION = 'country.decision_status.';
const TAKEN = `${DECISION}decisions_taken`;
const TO_REMOVE = `${DECISION}decision_to_remove.decision`;
const COOLDOWN = `${DECISION}decision_to_re_enable.`;
const PENDING_FROM = 'global.pending_events.event';
const PENDING_TO = 'global.pending_events.evenu';
const PENDING_RE = /^global\.pending_events\.event(@[^.]*)?\.(.+)$/;
const PENDING_FIELDS = ['id', 'pending_id', 'scope.country', 'timeout'];
const FAMILIES = `(field_id = '${FIRED}' OR field_id = '${FOCUS}'
  OR (field_id >= '${PENDING_FROM}' AND field_id < '${PENDING_TO}')
  OR (field_id >= '${DELAYED}' AND field_id < 'country.delayed_event/')
  OR (field_id >= '${DECISION}' AND field_id < 'country.decision_status/'))`;
const LOG_KINDS = ['mod_event', 'focus_completed', 'player_focus', 'decision_taken', 'decision_ended'];
const NO_CHOICE = { observed: false, status: 'not_observed', evidence: 'saves keep no record of the option chosen' };

const unquote = (v) => String(v).replace(/^"([\s\S]*)"$/, '$1');
const one = (row) => (row && row.value_text != null ? unquote(row.value_text) : null);
const tagOf = (subjectId) => (String(subjectId).startsWith('country:') ? String(subjectId).slice(8) : null);

function valuesOf(row) {
  if (row.value_type === 'list') {
    try {
      const list = JSON.parse(row.value_json);
      if (Array.isArray(list)) return list.map(unquote);
    } catch {
      // the text form below
    }
    return String(row.value_text || '').split(/\s+/).filter(Boolean).map(unquote);
  }
  return row.value_text == null ? [] : [unquote(row.value_text)];
}

// Values of `a` beyond their count in `b`, in a's order.
function minus(a, b) {
  const left = new Map();
  for (const v of b) left.set(v, (left.get(v) || 0) + 1);
  const out = [];
  for (const v of a) {
    const n = left.get(v) || 0;
    if (n) left.set(v, n - 1);
    else out.push(v);
  }
  return out;
}

// Record ids of the events below, also worked out by the game.log reader to mark a
// line that reports something a save pair already did.
function eventRecordId(streamId, fromRevision, toRevision, key, hour) {
  return `sev_${hashId([streamId, fromRevision, toRevision, 'event', key, hour == null ? 'span' : hour].join('|'), 32)}`;
}
function countryRecordId(streamId, fromRevision, toRevision, kind, key, tag) {
  return `sev_${hashId([streamId, fromRevision, toRevision, kind, key, tag].join('|'), 32)}`;
}

function statements(db) {
  const cols = 'subject_id, field_id, entry_ordinal, value_type, value_text, value_json';
  return {
    snapshot: db.prepare('SELECT revision, game_time, observed_at, player_tag FROM snapshots WHERE stream_id = ? AND revision = ?'),
    textHeader: db.prepare(`SELECT 1 AS ok FROM readings INDEXED BY readings_subject
      WHERE stream_id = ? AND subject_id = 'global' AND field_id = 'global.date'
        AND revision <= ? AND (until_revision IS NULL OR until_revision > ?) LIMIT 1`),
    // Rows that start at a revision were written by its import, close together in the
    // table; read them in table order (primary-key order is by record id, scattered).
    startedSpan: db.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM readings WHERE stream_id = ? AND revision = ?'),
    started: db.prepare(`SELECT ${cols} FROM readings NOT INDEXED
      WHERE rowid BETWEEN ? AND ? AND stream_id = ? AND revision = ? AND ${FAMILIES}`),
    ended: db.prepare(`SELECT ${cols} FROM readings INDEXED BY readings_ended WHERE stream_id = ? AND until_revision = ? AND ${FAMILIES}`),
    record: db.prepare(`SELECT value_type, value_text, value_json, until_revision FROM readings INDEXED BY readings_record
      WHERE stream_id = ? AND record_id = ? AND revision <= ? ORDER BY revision DESC LIMIT 1`),
    pending: db.prepare(`SELECT field_id, entry_ordinal, value_type, value_text, value_json, revision, until_revision
      FROM readings INDEXED BY readings_subject
      WHERE stream_id = ? AND subject_id = 'global' AND field_id >= ? AND field_id < ?
        AND revision <= ? AND (until_revision IS NULL OR until_revision > ?)`),
    logged: db.prepare(`SELECT payload_json FROM events INDEXED BY events_kind
      WHERE stream_id = ? AND kind = ? AND category = 'log' AND game_time > ? AND game_time <= ?`),
  };
}

// Titles and definition references of the current playset (definitions.js, loc.js).
function namer(definitions, loc) {
  const cache = new Map();
  return (kind, key) => {
    const id = `${kind}|${key}`;
    if (cache.has(id)) return cache.get(id);
    let def = null;
    try {
      def = definitions ? definitions.effective(kind, key) : null;
    } catch {
      def = null;
    }
    const payload = (def && def.payload) || {};
    // A title entry the localisation did not resolve shows its key; use the key instead.
    const shown = (list) => (Array.isArray(list) ? list : []).filter((t) => t && t.display && (t.status === 'resolved' || t.status === 'dynamic'));
    const first = shown(payload.title)[0];
    let title = first ? first.display : null;
    let titleStatus = first ? 'available' : def ? 'missing_loc' : 'missing_definition';
    if (!title && kind !== 'event' && loc) {
      const row = loc.lookup(key) || loc.lookup(`${key}_title`);
      if (row && row.display_text) {
        title = row.display_text;
        titleStatus = 'available';
      }
    }
    const desc = shown(payload.desc).map((d) => d.display);
    const hidden = Array.isArray(payload.fields) ? payload.fields.find((f) => f && f.key === 'hidden') : null;
    const info = {
      title: title || key,
      titleStatus,
      descriptionStatus: desc.length ? 'available' : 'missing_definition_or_loc',
      hidden: kind === 'event' && def ? Boolean(hidden && /=\s*yes\b/i.test(String(hidden.raw || ''))) : null,
      definitionRef: def
        ? {
            definitionId: def.definitionId,
            definitionVersion: def.sourceHash,
            rawContentId: def.rawContentId,
            optionsCount: Array.isArray(payload.options) ? payload.options.length : 0,
          }
        : null,
    };
    cache.set(id, info);
    return info;
  };
}

// The values in force at `revision` of the pending-event records, one entry per event:
// a field that is not in every entry (counted per id form) is not paired by position.
function pendingAt(rows, revision) {
  const groups = new Map();
  const counts = new Map();
  for (const r of rows) {
    if (!(Number(r.revision) <= revision && (r.until_revision == null || Number(r.until_revision) > revision))) continue;
    const m = PENDING_RE.exec(r.field_id);
    if (!m || !PENDING_FIELDS.includes(m[2])) continue;
    const at = m[1] || '';
    const k = `${at}#${r.entry_ordinal}`;
    if (!groups.has(k)) groups.set(k, { at, fields: {} });
    groups.get(k).fields[m[2]] = one(r);
    if (!counts.has(at)) counts.set(at, {});
    counts.get(at)[m[2]] = (counts.get(at)[m[2]] || 0) + 1;
  }
  const out = [];
  for (const g of groups.values()) {
    const c = counts.get(g.at);
    const paired = (name) => (c[name] === c.id ? g.fields[name] || null : null);
    if (!g.fields.id) continue;
    out.push({ key: g.fields.id, pendingId: paired('pending_id'), country: paired('scope.country'), timeout: paired('timeout'), countryPaired: c['scope.country'] === c.id });
  }
  return out;
}

function saveEvents({ db, definitions = null, loc = null, streamId, fromRevision, toRevision }) {
  const st = statements(db);
  const from = st.snapshot.get(streamId, fromRevision);
  const to = st.snapshot.get(streamId, toRevision);
  const counts = {
    oneTimeAdded: 0, delayedDue: 0, delayedGoneEarly: 0, delayedScheduled: 0, delayedUnpairedCountries: 0,
    pendingNew: 0, pendingCountryUnknown: 0, focusCompleted: 0, decisionsTaken: 0, decisionsEnded: 0, cooldownUnpaired: 0,
    alreadyInLog: { event: 0, focus: 0, decision: 0 }, written: {},
  };
  const timings = {};
  let mark = Date.now();
  const lap = (stage) => {
    const now = Date.now();
    timings[stage] = now - mark;
    mark = now;
  };
  const summary = {
    status: 'compared', fromRevision, toRevision,
    fromGameTime: from ? from.game_time : null, toGameTime: to ? to.game_time : null, counts, timingsMs: timings,
  };
  const skipped = (reason) => ({ events: [], summary: { ...summary, status: 'skipped', reason } });
  if (!from || !to) return skipped('snapshot_missing');
  if (Number(toRevision) !== Number(fromRevision) + 1) return skipped('not_consecutive');
  if (!st.textHeader.get(streamId, fromRevision, fromRevision) || !st.textHeader.get(streamId, toRevision, toRevision)) {
    return skipped('records_not_in_both_saves');
  }
  const fromH = gameCalendarHours(from.game_time);
  const toH = gameCalendarHours(to.game_time);
  if (fromH == null || toH == null) return skipped('game_time_unreadable');
  if (toH <= fromH) return skipped('game_time_not_forward');
  const delta = toH - fromH;
  const midnights = Math.floor(toH / 24) - Math.floor(fromH / 24);
  const span = { from: from.game_time, to: to.game_time };
  const name = namer(definitions, loc);

  // subject -> field -> ordinal -> { old, neu } (rows that ended / started at toRevision)
  const changed = new Map();
  const put = (row, side) => {
    if (!changed.has(row.subject_id)) changed.set(row.subject_id, new Map());
    const fields = changed.get(row.subject_id);
    if (!fields.has(row.field_id)) fields.set(row.field_id, new Map());
    const cells = fields.get(row.field_id);
    const ord = Number(row.entry_ordinal);
    if (!cells.has(ord)) cells.set(ord, { old: null, neu: null });
    cells.get(ord)[side] = row;
  };
  const spanRows = st.startedSpan.get(streamId, toRevision);
  if (spanRows && spanRows.lo != null) for (const row of st.started.iterate(spanRows.lo, spanRows.hi, streamId, toRevision)) put(row, 'neu');
  lap('started');
  for (const row of st.ended.iterate(streamId, toRevision)) put(row, 'old');
  lap('ended');

  const sideValues = (fields, fieldId) => {
    const out = { old: [], neu: [] };
    const cells = fields && fields.get(fieldId);
    if (!cells) return out;
    for (const ord of [...cells.keys()].sort((a, b) => a - b)) {
      const c = cells.get(ord);
      if (c.old) out.old.push(...valuesOf(c.old));
      if (c.neu) out.neu.push(...valuesOf(c.neu));
    }
    return out;
  };
  // One field of one entry on both sides; unchanged, it is the value in force now.
  const cell = (subjectId, fields, fieldId, ord) => {
    const c = fields.get(fieldId) && fields.get(fieldId).get(ord);
    if (c) return { from: one(c.old), to: one(c.neu) };
    const row = st.record.get(streamId, recordIdFor(streamId, subjectId, fieldId, ord), toRevision);
    const v = row && (row.until_revision == null || Number(row.until_revision) > toRevision) ? one(row) : null;
    return { from: v, to: v };
  };
  // Entries of a record list, by the fields every entry has (optional ones such as a
  // delayed event's scope.from.* count their own positions).
  const ordinalsOf = (fields, fieldIds) => {
    const set = new Set();
    for (const fieldId of fieldIds) for (const ord of (fields.get(fieldId) || new Map()).keys()) set.add(ord);
    return [...set].sort((a, b) => a - b);
  };

  // What game.log already reported for this span.
  const logged = { event: new Map(), focus: new Set(), decision: new Set(), decisionEnded: new Set() };
  for (const kind of LOG_KINDS) {
    for (const r of st.logged.iterate(streamId, kind, from.game_time, to.game_time)) {
      let p;
      try {
        p = JSON.parse(r.payload_json);
      } catch {
        continue;
      }
      const key = p && p.log && p.log.eventKey;
      if (!key) continue;
      const tag = p.log.countryTag || '*';
      if (kind === 'mod_event') {
        if (!logged.event.has(key)) logged.event.set(key, new Set());
        logged.event.get(key).add(tag);
      } else {
        const matching = { decision_taken: logged.decision, decision_ended: logged.decisionEnded }[kind] || logged.focus;
        matching.add(`${key}|${tag}`);
      }
    }
  }
  const inLog = (set, key, tag) => set.has(`${key}|${tag}`) || set.has(`${key}|*`);
  lap('log');

  // ---- events: delayed events that came due, new pending events, new one-time ids
  const occurrences = new Map(); // key|hour -> occurrence
  const byKey = new Map();
  const occurrence = (key, hour) => {
    const id = `${key}|${hour == null ? 'span' : hour}`;
    if (!occurrences.has(id)) {
      const o = { key, hour, tags: new Set(), pendingFor: new Set(), oneTime: false, evidence: [] };
      occurrences.set(id, o);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(o);
    }
    return occurrences.get(id);
  };

  for (const [subjectId, fields] of changed) {
    const tag = tagOf(subjectId);
    if (!tag) continue;
    const ords = ordinalsOf(fields, ['event', 'months', 'days', 'hours'].map((f) => DELAYED + f));
    if (!ords.length) continue;
    const before = [];
    const after = [];
    let unpaired = false;
    for (const ord of ords) {
      const [ev, mo, da, ho] = ['event', 'months', 'days', 'hours'].map((f) => cell(subjectId, fields, DELAYED + f, ord));
      for (const [side, list] of [['from', before], ['to', after]]) {
        const parts = [mo[side], da[side], ho[side]];
        if (ev[side] == null && parts.every((p) => p == null)) continue;
        if (ev[side] == null || parts.some((p) => p == null || !/^\d+$/.test(p))) {
          unpaired = true;
          continue;
        }
        list.push({ key: ev[side], ord, remaining: (Number(parts[0]) * 30 + Number(parts[1])) * 24 + Number(parts[2]) });
      }
    }
    if (unpaired) {
      counts.delayedUnpairedCountries += 1;
      continue;
    }
    const pool = new Map();
    for (const b of after) {
      if (!pool.has(b.key)) pool.set(b.key, []);
      pool.get(b.key).push(b.remaining);
    }
    const take = (key, remaining) => {
      const list = pool.get(key);
      const i = list ? list.indexOf(remaining) : -1;
      if (i < 0) return false;
      list.splice(i, 1);
      return true;
    };
    const ticking = before.filter((b) => !take(b.key, b.remaining - delta));
    const gone = ticking.filter((b) => !take(b.key, b.remaining)); // a paused one keeps its time
    for (const b of gone) {
      if (b.remaining > delta) {
        counts.delayedGoneEarly += 1;
        continue;
      }
      counts.delayedDue += 1;
      const o = occurrence(b.key, fromH + b.remaining);
      o.tags.add(tag);
      o.evidence.push({ record: 'delayed_event', countryTag: tag, remainingHours: b.remaining, originator: cell(subjectId, fields, `${DELAYED}originator`, b.ord).from });
    }
    for (const list of pool.values()) counts.delayedScheduled += list.length;
  }

  lap('delayed');
  const globalFields = changed.get('global');
  if (globalFields && [...globalFields.keys()].some((f) => PENDING_RE.test(f))) {
    const rows = st.pending.all(streamId, PENDING_FROM, PENDING_TO, toRevision, fromRevision);
    // A pending event is the same one while its pending_id is; without one, the same
    // event for the same country.
    const identity = (p) => (p.pendingId != null ? `#${p.pendingId}` : `${p.key}|${p.country}`);
    const after = pendingAt(rows, toRevision);
    const fresh = new Set(minus(after.map(identity), pendingAt(rows, fromRevision).map(identity)));
    for (const p of after) {
      if (!fresh.delete(identity(p))) continue;
      counts.pendingNew += 1;
      if (!p.country) counts.pendingCountryUnknown += 1;
      // The same country's delayed event of this span that came due: it is waiting now.
      const due = (byKey.get(p.key) || []).find((o) => o.hour != null && p.country && o.tags.has(p.country));
      const o = due || occurrence(p.key, null);
      if (p.country) {
        o.tags.add(p.country);
        o.pendingFor.add(p.country);
      }
      o.evidence.push({ record: 'pending_events', countryTag: p.country, pendingId: p.pendingId, timeout: p.timeout });
    }
  }

  lap('pending');
  if (globalFields && globalFields.has(FIRED)) {
    const v = sideValues(globalFields, FIRED);
    for (const key of new Set(minus(v.neu, v.old))) {
      counts.oneTimeAdded += 1;
      const same = byKey.get(key);
      for (const o of same && same.length ? same : [occurrence(key, null)]) {
        o.oneTime = true;
        o.evidence.push({ record: 'fired_event_names' });
      }
    }
  }

  const items = [];
  for (const o of occurrences.values()) {
    const logTags = logged.event.get(o.key);
    if (logTags) {
      if (!o.tags.size) {
        counts.alreadyInLog.event += 1;
        continue;
      }
      for (const t of [...o.tags]) {
        if (!logTags.has(t)) continue;
        o.tags.delete(t);
        o.pendingFor.delete(t);
        counts.alreadyInLog.event += 1;
      }
      if (!o.tags.size) continue;
      o.evidence = o.evidence.filter((e) => !e.countryTag || o.tags.has(e.countryTag));
    }
    const tags = [...o.tags].sort();
    const info = name('event', o.key);
    const timing = o.hour != null
      ? { status: 'computed', basis: 'delayed_event_remaining_time', gameTime: formatGameCalendarHours(o.hour), ...span }
      : { status: 'between_saves', ...span };
    items.push({
      recordId: eventRecordId(streamId, fromRevision, toRevision, o.key, o.hour),
      category: 'diff', kind: 'game_event', gameTime: timing.gameTime || to.game_time, observedAt: to.observed_at,
      title: info.title, source: 'save_record',
      payload: {
        subjectId: tags.length === 1 ? `country:${tags[0]}` : null, countryTags: tags,
        key: o.key, keyKind: 'event', oneTime: o.oneTime, pendingFor: [...o.pendingFor].sort(), hidden: info.hidden,
        timing, evidence: o.evidence, save: { fromRevision, toRevision },
        definitionRef: info.definitionRef, choice: NO_CHOICE, titleStatus: info.titleStatus, descriptionStatus: info.descriptionStatus,
      },
      countryTags: tags,
    });
  }

  lap('events');
  // ---- focuses and decisions, per country
  const countryItem = (kind, keyKind, key, tag, evidence) => {
    const info = name(keyKind, key);
    return {
      recordId: countryRecordId(streamId, fromRevision, toRevision, kind, key, tag),
      category: 'diff', kind, gameTime: to.game_time, observedAt: to.observed_at, title: info.title, source: 'save_record',
      payload: {
        subjectId: `country:${tag}`, countryTags: [tag], key, keyKind,
        timing: { status: 'between_saves', ...span }, evidence, save: { fromRevision, toRevision },
        definitionRef: info.definitionRef, titleStatus: info.titleStatus, descriptionStatus: info.descriptionStatus,
      },
      countryTags: [tag],
    };
  };
  for (const [subjectId, fields] of changed) {
    const tag = tagOf(subjectId);
    if (!tag) continue;
    const focus = sideValues(fields, FOCUS);
    for (const key of new Set(minus(focus.neu, focus.old))) {
      counts.focusCompleted += 1;
      if (inLog(logged.focus, key, tag)) {
        counts.alreadyInLog.focus += 1;
        continue;
      }
      items.push(countryItem(tag === to.player_tag ? 'player_focus' : 'focus_completed', 'focus', key, tag, [{ record: 'focus.completed' }]));
    }

    const active = [TAKEN, TO_REMOVE].map((f) => sideValues(fields, f));
    const added = new Set(active.flatMap((v) => minus(v.neu, v.old)));
    const removed = new Set(active.flatMap((v) => minus(v.old, v.neu)).filter((k) => !added.has(k)));
    const taken = new Map([...added].map((k) => [k, 'decision_status.decisions_taken']));
    const before = [];
    const after = [];
    for (const ord of ordinalsOf(fields, [`${COOLDOWN}decision`, `${COOLDOWN}days`])) {
      const key = cell(subjectId, fields, `${COOLDOWN}decision`, ord);
      const days = cell(subjectId, fields, `${COOLDOWN}days`, ord);
      for (const [side, list] of [['from', before], ['to', after]]) {
        if (key[side] == null) continue;
        if (days[side] == null || !/^\d+$/.test(days[side])) counts.cooldownUnpaired += 1;
        else list.push({ key: key[side], days: Number(days[side]) });
      }
    }
    for (const b of before) {
      const i = after.findIndex((a) => a.key === b.key && Math.abs(a.days - (b.days - midnights)) <= 1);
      if (i >= 0) after.splice(i, 1);
    }
    // A cooldown that is not the earlier one counting down: taken in this span — unless
    // the decision only left the active list for its cooldown.
    for (const a of after) if (!removed.has(a.key) && !taken.has(a.key)) taken.set(a.key, 'decision_status.decision_to_re_enable');
    for (const [key, record] of taken) {
      counts.decisionsTaken += 1;
      if (inLog(logged.decision, key, tag)) {
        counts.alreadyInLog.decision += 1;
        continue;
      }
      items.push(countryItem('decision_taken', 'decision', key, tag, [{ record }]));
    }
    for (const key of removed) {
      counts.decisionsEnded += 1;
      if (inLog(logged.decisionEnded, key, tag)) continue;
      items.push(countryItem('decision_ended', 'decision', key, tag, [{ record: 'decision_status.decisions_taken' }]));
    }
  }

  lap('countries');
  items.sort((a, b) => (a.gameTime < b.gameTime ? -1 : a.gameTime > b.gameTime ? 1 : a.kind.localeCompare(b.kind) || a.payload.key.localeCompare(b.payload.key)));
  for (const item of items) counts.written[item.kind] = (counts.written[item.kind] || 0) + 1;
  return { events: items, summary };
}

module.exports = { saveEvents, eventRecordId, countryRecordId, definitionNamer: namer };

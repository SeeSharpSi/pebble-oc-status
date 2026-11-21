'use strict';

var KEY = 'ocstatus.settings.v1';
var POLL_RATES = [0, 10, 30, 60];
var MARK_READ_AFTER = [0, 300, 900, 1800, 3600, 7200, 86400];
var SUBAGENT_MODES = ['show', 'number', 'hide'];
var DEFAULT_CANNED_REPLIES = ['Continue', 'Yes', 'No', 'Run tests'];
var CANNED_LIMIT = 8;
var CANNED_LENGTH = 80;
var FIELDS = ['poll_rate', 'only_action', 'subagents', 'mark_read_after', 'canned_replies'];

function defaults() {
  return {
    poll_rate: 0,
    only_action: 0,
    subagents: 'show',
    mark_read_after: 0,
    canned_replies: DEFAULT_CANNED_REPLIES.slice()
  };
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCannedReplies(value) {
  var items = Array.isArray(value) ? value :
    typeof value === 'string' ? value.split(/\r?\n/) : [];
  var out = [];
  var seen = {};
  items.forEach(function (item) {
    if (out.length >= CANNED_LIMIT) return;
    var text = item === undefined || item === null ? '' : String(item);
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (text.length > CANNED_LENGTH) text = text.slice(0, CANNED_LENGTH);
    if (seen[text]) return;
    seen[text] = true;
    out.push(text);
  });
  return out;
}

function normalize(value) {
  if (!isRecord(value)) throw new Error('Saved watch settings are invalid.');
  var result = defaults();
  var rate = Number(value.poll_rate);
  result.poll_rate = POLL_RATES.indexOf(rate) === -1 ? 0 : rate;
  result.only_action = value.only_action ? 1 : 0;
  result.subagents = SUBAGENT_MODES.indexOf(value.subagents) === -1 ? 'show' : value.subagents;
  var markReadAfter = Number(value.mark_read_after);
  result.mark_read_after = MARK_READ_AFTER.indexOf(markReadAfter) === -1 ? 0 : markReadAfter;
  if (Object.prototype.hasOwnProperty.call(value, 'canned_replies')) {
    result.canned_replies = normalizeCannedReplies(value.canned_replies);
  }
  return result;
}

function read(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    throw new Error('Watch settings storage is unavailable.');
  }
  var raw;
  try {
    raw = storage.getItem(KEY);
  } catch (error) {
    throw new Error('Watch settings storage is unavailable.');
  }
  if (raw === null || raw === undefined) return defaults();
  if (typeof raw !== 'string') throw new Error('Saved watch settings are invalid.');
  var value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error('Saved watch settings are invalid.');
  }
  return normalize(value);
}

function save(storage, updates) {
  if (!isRecord(updates)) throw new Error('Watch settings are invalid.');
  var hasSetting = FIELDS.some(function (key) {
    return Object.prototype.hasOwnProperty.call(updates, key);
  });
  if (!hasSetting) throw new Error('No valid watch settings supplied.');

  var current = read(storage);
  FIELDS.forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(updates, key)) current[key] = updates[key];
  });
  var result = normalize(current);
  try {
    storage.setItem(KEY, JSON.stringify(result));
  } catch (error) {
    throw new Error('Watch settings could not be saved.');
  }
  return result;
}

module.exports = {
  KEY: KEY,
  MAX_CANNED_REPLIES: CANNED_LIMIT,
  defaults: defaults,
  normalize: normalize,
  normalizeCannedReplies: normalizeCannedReplies,
  read: read,
  save: save
};

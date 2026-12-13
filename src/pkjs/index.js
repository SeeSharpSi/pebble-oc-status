// OC Status PKJS: the phone-side bridge between the OpenCode Pebble plugin and the watch UI.
//
// Everything here is read-only with respect to OpenCode until the user answers a question.
// Sessions come from the plugin's `agent/chats` and `opencode/active_session` sources. A
// question takes precedence when a session is opened; otherwise the app shows the latest reply
// the plugin exposes. That reply source follows the plugin's configured default session, so the
// UI says so plainly rather than pretending every session can be read back.

var LEGACY_OPENCODE_UUID = '4e2c758f-8a31-4bf2-a6d9-7c40ec9b5173';
var BUNDLED_OPENCODE_UUID = '67166e14-419d-42b3-9bb4-af34cc83b436';
var activePluginUuid = LEGACY_OPENCODE_UUID;
var MAX_SESSIONS = 20;
var MAX_CHOICES = 24;
var REPLY_CHUNK_SIZE = 380;
var REPLY_CHUNK_BYTES = 380;
var REPLY_CAP_DEFAULT = 1855;
var REPLY_CAP_MIN = 1855;
var REPLY_CAP_MAX = 4399;
var INBOX_SIZE_DEFAULT = 512;
var INBOX_SIZE_MIN = 512;
var INBOX_SIZE_MAX = 1024;
var REPLY_CHUNK_OVERHEAD_BYTES = 1 + (3 * 7) + 1 + 4 + 1;
var REPLY_MIN_PAYLOAD_BYTES = 1;
var MAX_REPLY_SESSION_ID_BYTES = 63;
var MAX_REPLY_MESSAGE_ID_BYTES = 95;
var POLL_FULL_RESYNC_MS = 5 * 60 * 1000;
var MAX_SEND_QUEUE = 120;
var KNOWN_LIMIT = 40;
var KNOWN_MAX_AGE_SEC = 12 * 60 * 60;
var SOURCE_READ_TIMEOUT_MS = 25000;
var SOURCE_READ_CACHE_MS = 10000;
var STARTUP_DETAIL_FALLBACK_MS = 1500;
var WatchSettings = require('../common/watch-settings');
var MAX_CANNED_REPLIES = WatchSettings.MAX_CANNED_REPLIES;

var FLAG_RUNNING = 0x01;
var FLAG_ATTENTION = 0x02;
var FLAG_QUESTION = 0x04;
var FLAG_UNVIEWED = 0x08;
var FLAG_SUBAGENT = 0x10;
var FLAG_PERMISSION = 0x20;
var FLAG_SUBAGENTS_RUNNING = 0x40;

var KEY_UNVIEWED = 'ocstatus.unviewed.v1';
var KEY_VIEWED_REPLY = 'ocstatus.viewedReply.v1';
var KEY_KNOWN = 'ocstatus.known.v1';
var KEY_REPLY_LAUNCH = 'ocstatus.replyLaunch.v1';
var KEY_REPLY_ALERTS_ENABLED = 'ocstatus.replyAlerts.enabled.v1';
var REPLY_ALERTS_MIN_INTERVAL_MS = 60 * 1000;
var CONFIG_PAGE = require('./config-page.json').html;

var SAVED_SETTINGS;
try {
  SAVED_SETTINGS = WatchSettings.read(localStorage);
} catch (settingsReadError) {
  SAVED_SETTINGS = WatchSettings.defaults();
}

var state = {
  installed: null,
  configured: null,
  chats: [],
  chatsById: Object.create(null),
  active: [],
  activeById: Object.create(null),
  questions: {},
  reply: null,
  replies: {},
  replyRevision: 0,
  replyUpdateRevisions: {},
  chatStatus: {},
  permissions: {},
  promptUpload: null,
  markReadInFlight: {},
  markReadDone: {},
  clearInFlight: {},
  permissionPending: Object.create(null),
  displayedPermission: '',
  permissionFrame: null,
  errors: {},
  known: readObject(KEY_KNOWN, {}),
  knownDirty: false,
  unviewedDirty: false,
  viewedDirty: false,
  unviewed: readObject(KEY_UNVIEWED, {}),
  viewedReply: readObject(KEY_VIEWED_REPLY, {}),
  previousActive: Object.create(null),
  suppressUnviewedUntil: {},
  subscriptions: [],
  subscribed: false,
  subscriptionGeneration: 0,
  activeSubscriptionGeneration: -1,
  activeSubscriptionValidUntil: null,
  activeSubscriptionRevision: 0,
  startupActiveGeneration: -1,
  startupActiveValidUntil: null,
  startupActiveSettler: null,
  launchActiveStarted: false,
  runtimeStarted: false,
  runtimeEpoch: 0,
  schedulingApplied: false,
  cancelSubscriptionStartup: null,
  cancelPollStartup: null,
  activeRead: null,
  activityTimer: null,
  retiredSources: Object.create(null),
  pollRateSec: SAVED_SETTINGS.poll_rate,
  onlyAction: !!SAVED_SETTINGS.only_action,
  subagentsMode: SAVED_SETTINGS.subagents,
  markReadAfterSec: SAVED_SETTINGS.mark_read_after,
  cannedReplies: SAVED_SETTINGS.canned_replies.slice(),
  autoReadChecked: false,
  pollTimer: null,
  polling: false,
  pollGeneration: 0,
  resubscribeTimer: null,
  resubscribeAttempts: 0,
  listSignature: '',
  lastListForceAt: null,
  replyCap: REPLY_CAP_DEFAULT,
  inboxSize: INBOX_SIZE_DEFAULT,
  listV2: false,
  listSnapshot: 0,
  listTransfer: null,
  listTransferSeq: 0,
  listRetryTimer: null,
  listRetrySignature: '',
  replyAlertsLastReadAt: 0,
  detailSession: '',
  detailKind: '',
  detailGeneration: 0,
  pendingReplyFailure: null,
  flow: null,
  lastReplyKey: '',
  lastReplyGroup: null,
  actionPending: false
};

var sendQueue = [];
var sending = false;
var listFrameMeta = [];
var replyFrameMeta = [];
var scopedReceiptMeta = [];
var sourceReadCache = {};
var sourceReadInFlight = {};
var sourceReadEpoch = 0;

// ---------------------------------------------------------------- small helpers

function log(message) {
  console.log('[OCStatus] ' + message);
}

function readObject(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    if (!raw) return fallback;
    var parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeObject(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    log('could not save ' + key + ': ' + e);
    return false;
  }
}

function propText(property) {
  if (!property) return '';
  if (property.longText && typeof property.longText.text === 'string') return property.longText.text;
  if (property.shortText && typeof property.shortText.text === 'string') return property.shortText.text;
  return '';
}

function propBool(property) {
  return !!(property && property.boolean && property.boolean.value === true);
}

function hasPropBool(property) {
  return !!(property && property.boolean &&
           typeof property.boolean.value === 'boolean');
}

function hasPropText(property) {
  return !!(property && ((property.longText && typeof property.longText.text === 'string') ||
                         (property.shortText && typeof property.shortText.text === 'string')));
}

function propNumber(property) {
  if (!property) return 0;
  var value;
  if (property.numericValue) value = property.numericValue.value;
  else if (property.timestamp) value = property.timestamp.value;
  else return 0;
  return typeof value === 'number' && isFinite(value) ? value : 0;
}

function cleanName(value) {
  var text = value ? String(value).replace(/[\r\n\t]+/g, ' ') : '';
  text = text.replace(/\s+/g, ' ');
  if (text.length > 54) text = text.slice(0, 54);
  return text || 'Untitled';
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unicodeChunks(text, maxBytes, maxChars) {
  var out = [];
  var start = 0;
  var bytes = 0;
  var chars = 0;
  var i = 0;
  while (i < text.length) {
    var code = text.codePointAt(i);
    var units = code > 0xffff ? 2 : 1;
    var width = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (chars > 0 && (bytes + width > maxBytes || chars + 1 > maxChars)) {
      out.push(text.slice(start, i));
      start = i;
      bytes = 0;
      chars = 0;
    }
    bytes += width;
    chars += 1;
    i += units;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function utf8Width(code) {
  return code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
}

function utf8ByteLength(text) {
  var bytes = 0;
  var value = typeof text === 'string' ? text : '';
  for (var i = 0; i < value.length;) {
    var code = value.codePointAt(i);
    bytes += utf8Width(code);
    i += code > 0xffff ? 2 : 1;
  }
  return bytes;
}

function truncateUtf8(text, maxBytes) {
  if (!text || maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  var bytes = 0;
  var end = 0;
  while (end < text.length) {
    var code = text.codePointAt(end);
    var width = utf8Width(code);
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += code > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
}

// Pebble AppMessage dictionary framing is a one-byte dictionary header, a seven-byte tuple
// header per key, a NUL-terminated UTF-8 string value, or a four-byte integer value. This
// deliberately counts every number as four bytes and every string with its NUL.
function dictionaryBytes(dict) {
  var bytes = 1;
  Object.keys(dict || {}).forEach(function (key) {
    bytes += 7;
    var value = dict[key];
    bytes += typeof value === 'string' ? utf8ByteLength(value) + 1 : 4;
  });
  return bytes;
}

function frameFitsInbox(dict) {
  return dictionaryBytes(dict) <= state.inboxSize;
}

function normalizeCapability(value, fallback, min, max) {
  var number = Number(value);
  if (!isFinite(number) || number <= 0) return fallback;
  number = Math.floor(number);
  if (number < min) number = min;
  return number > max ? max : number;
}

function applyCapabilities(payload) {
  if (!payload) return;
  var changed = false;
  if (payload.reply_cap !== undefined) {
    var replyCap = normalizeCapability(payload.reply_cap, state.replyCap,
      REPLY_CAP_MIN, REPLY_CAP_MAX);
    if (replyCap !== state.replyCap) {
      state.replyCap = replyCap;
      changed = true;
    }
  }
  if (payload.inbox_size !== undefined) {
    var inboxSize = normalizeCapability(payload.inbox_size, state.inboxSize,
      INBOX_SIZE_MIN, INBOX_SIZE_MAX);
    if (inboxSize !== state.inboxSize) {
      state.inboxSize = inboxSize;
      changed = true;
    }
  }
  if (Number(payload.list_v2) === 1 && !state.listV2) {
    state.listV2 = true;
  }
  // A new capability announcement can make a reply that was rejected or packed differently
  // deliverable again. Forget the last delivery marker so the next update can be attempted.
  if (changed) {
    state.lastReplyKey = '';
    state.lastReplyGroup = null;
  }
}

function pluginServesExpectedSources(plugin) {
  // Some hosts omit the source list. When it is present, reject a stale plugin that only
  // shares the combined UUID but no longer serves the sources this app needs.
  if (!plugin || !Array.isArray(plugin.sources)) return true;
  function hasSource(category, item) {
    return plugin.sources.some(function (source) {
      if (typeof source === 'string') return source === category + '/' + item;
      return source && source.category === category && Array.isArray(source.items) &&
             source.items.indexOf(item) !== -1;
    });
  }
  return hasSource('agent', 'chats') && hasSource('opencode', 'replies');
}

function selectPluginUuid() {
  try {
    var plugins = Pebble.enumeratePlugins();
    if (!Array.isArray(plugins)) return false;
    var bundled = null;
    var legacy = null;
    plugins.forEach(function (plugin) {
      if (!plugin || !plugin.uuid) return;
      if (plugin.uuid === BUNDLED_OPENCODE_UUID) bundled = plugin;
      else if (plugin.uuid === LEGACY_OPENCODE_UUID) legacy = plugin;
    });
    if (bundled) {
      if (!pluginServesExpectedSources(bundled)) return false;
      activePluginUuid = BUNDLED_OPENCODE_UUID;
      return true;
    }
    // Fallback is for tests and older separate-plugin builds only. A present but stale bundled
    // plugin must not silently route reads and actions at the old UUID.
    if (legacy) {
      activePluginUuid = LEGACY_OPENCODE_UUID;
      return true;
    }
    activePluginUuid = LEGACY_OPENCODE_UUID;
    return false;
  } catch (e) {
    activePluginUuid = LEGACY_OPENCODE_UUID;
    return false;
  }
}

function pluginInstalled() {
  return selectPluginUuid();
}

function isBundledContext() {
  return activePluginUuid === BUNDLED_OPENCODE_UUID;
}

function validReplySessionId(value) {
  if (typeof value !== 'string') return '';
  var id = value.trim();
  if (!id || id.length > MAX_REPLY_SESSION_ID_BYTES) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) return '';
  return id;
}

function resolveReplyLaunch(token) {
  if (!isBundledContext()) return '';
  var launches = readObject(KEY_REPLY_LAUNCH, {});
  var entry = launches[String(token)];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '';
  var expiresAt = entry.expiresAt;
  if (typeof expiresAt !== 'number' || !isFinite(expiresAt) || expiresAt <= Date.now()) return '';
  return validReplySessionId(entry.sessionId);
}

function respondOpenReply(token, sessionId) {
  var message = { open_reply: token };
  if (sessionId) message.session_id = sessionId;
  else message.status_text = 'Open link unavailable';
  enqueueOpenReply(message);
}

function enqueueOpenReply(message) {
  var token = message.open_reply;
  if (sendQueue.some(function (queued) {
    return queued.open_reply === token;
  })) return;
  var firstList = -1;
  for (var j = 0; j < sendQueue.length; j++) {
    if (isListMessage(sendQueue[j])) {
      firstList = j;
      break;
    }
  }
  if (firstList < 0) {
    sendQueue.push(message);
  } else {
    sendQueue.splice(firstList, 0, message);
  }
  trimSendQueue();
  pump();
}

function handleOpenReply(token) {
  var number = Number(token);
  if (!isFinite(number) || Math.floor(number) !== number || number <= 0 ||
      number > 0x7fffffff) return;
  ensurePlugin();
  respondOpenReply(number, resolveReplyLaunch(number));
}

function errorCode(error) {
  if (!error) return 'UNKNOWN';
  if (typeof error === 'string') return error;
  return typeof error.code === 'string' ? error.code : 'UNKNOWN';
}

function errorText(error) {
  var code = errorCode(error);
  if (code === 'AUTH_REQUIRED') return 'Configure the OpenCode plugin';
  if (code === 'PERMISSION_DENIED') return 'Permission denied in Pebble app';
  if (code === 'RATE_LIMITED') return 'OpenCode is rate limited';
  if (code === 'TIMEOUT') return 'OpenCode timed out';
  if (code === 'PLUGIN_UNAVAILABLE') return 'OpenCode plugin unavailable';
  if (error && typeof error.message === 'string' && error.message) return error.message;
  return 'OpenCode unavailable';
}

function shortErrorText(error) {
  var text = errorText(error);
  if (text.length > 64) text = text.slice(0, 64);
  return text;
}

// The native read API can return a promise that never settles when the phone's host is
// interrupted. Bound it so one lost request cannot pin the source's in-flight slot forever.
// A late answer after the watchdog rejects is ignored rather than cached.
function boundedSourceRead(request) {
  return new Promise(function (resolve, reject) {
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      timer = null;
      reject({ code: 'TIMEOUT', message: 'Source timed out' });
    }, SOURCE_READ_TIMEOUT_MS);
    function finish(error, envelope) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (error) reject(error);
      else resolve(envelope);
    }
    Promise.resolve(request).then(function (envelope) {
      finish(null, envelope);
    }, function (error) {
      finish(error);
    });
  });
}

function resetSourceReads(retirePinned) {
  sourceReadEpoch += 1;
  sourceReadCache = {};
  // Native reads cannot be cancelled. Keep their physical entries so a mode or cadence
  // change joins the outstanding request instead of stacking another one behind it.
  // Temporary subscriptions are cancellable. A runtime stop also retires pinned detail reads;
  // cadence changes preserve them for their direct consumer.
  Object.keys(sourceReadInFlight).forEach(function (key) {
    var entry = sourceReadInFlight[key];
    if (!entry || entry.native || (entry.preserve && !retirePinned) ||
        typeof entry.cancel !== 'function') {
      return;
    }
    delete sourceReadInFlight[key];
    try {
      entry.cancel();
    } catch (e) {
      log('one-shot cancel failed: ' + e);
    }
  });
  state.activeRead = null;
}

// PebbleKit JS apps can only subscribe to plugin sources; they cannot read one directly.
// A short-lived subscription is the read: take the first snapshot, then unsubscribe.
// Reads share an in-flight promise and a short cache so opening several chats, or reopening
// one, does not start a cold plugin request every time.
function readSourceOnce(category, item, options) {
  var runtimeEpoch = state.runtimeEpoch;
  var key = runtimeEpoch + '/' + activePluginUuid + '/' + category + '/' + item;
  var maxAgeMs = options && options.maxAgeMs !== undefined ?
    Number(options.maxAgeMs) : SOURCE_READ_CACHE_MS;
  var cancellable = !!(options && options.cancellable);
  var cached = sourceReadCache[key];
  if (maxAgeMs > 0 && cached && Date.now() - cached.at <= maxAgeMs) {
    return Promise.resolve(cached.envelope);
  }
  var existing = sourceReadInFlight[key];
  if (existing) {
    // A direct detail or action consumer pins a shared scheduling read so a cadence reset
    // cannot cancel the temporary subscription out from under it.
    if (!cancellable) existing.preserve = true;
    return existing.promise;
  }

  var entry = {
    native: typeof Pebble.readSource === 'function',
    cancel: null,
    preserve: !cancellable,
    promise: null
  };
  var request;
  if (entry.native) {
    try {
      request = boundedSourceRead(Pebble.readSource({
        plugin: activePluginUuid,
        category: category,
        item: item,
        maxStalenessMs: 0
      }));
    } catch (e) {
      request = Promise.reject(e);
    }
  } else {
    request = new Promise(function (resolve, reject) {
      var subscription = null;
      var timer = null;
      var settled = false;
      function finish(error, envelope) {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (subscription) {
          try {
            subscription.unsubscribe();
          } catch (e) {
            log('one-shot unsubscribe failed: ' + e);
          }
          subscription = null;
        }
        if (error) reject(error);
        else resolve(envelope);
      }
      entry.cancel = function () {
        finish({ code: 'SUPERSEDED', message: 'Source read superseded' });
      };
      // The phone gives a plugin request 20 seconds. Do not time out before the plugin can
      // answer a cold start.
      timer = setTimeout(function () {
        finish({ code: 'TIMEOUT', message: 'Source timed out' });
      }, SOURCE_READ_TIMEOUT_MS);
      try {
        var created = Pebble.subscribeToSource({
          plugin: activePluginUuid,
          category: category,
          item: item,
          maxStalenessMs: 0,
          onData: function (envelope) {
            finish(null, envelope);
          },
          onError: function (error) {
            finish(error || { code: 'PLUGIN_UNAVAILABLE' });
          }
        });
        if (settled) {
          try {
            created.unsubscribe();
          } catch (e2) {
            log('one-shot cleanup failed: ' + e2);
          }
        } else {
          subscription = created;
        }
      } catch (e) {
        finish(e);
      }
    });
  }

  var epoch = sourceReadEpoch;
  var tracked = Promise.resolve(request).then(function (envelope) {
    // A native physical request always releases its slot when it settles, even if a mode
    // change already advanced the cache epoch. A cancelled temporary subscription was
    // removed from the table by resetSourceReads.
    if (sourceReadInFlight[key] === entry) delete sourceReadInFlight[key];
    // A cadence change invalidates this request's cached result, but its original caller still
    // receives it and applies its own generation checks. A runtime stop is stronger: the old
    // consumer must not publish or report anything into the new runtime.
    if (epoch === sourceReadEpoch && runtimeEpoch === state.runtimeEpoch) {
      sourceReadCache[key] = { at: Date.now(), envelope: envelope };
    }
    if (runtimeEpoch !== state.runtimeEpoch) {
      throw { code: 'STALE_RUNTIME', message: 'Runtime stopped' };
    }
    return envelope;
  }, function (error) {
    if (sourceReadInFlight[key] === entry) delete sourceReadInFlight[key];
    if (runtimeEpoch !== state.runtimeEpoch) {
      throw { code: 'STALE_RUNTIME', message: 'Runtime stopped' };
    }
    throw error;
  });
  entry.promise = tracked;
  sourceReadInFlight[key] = entry;
  return tracked;
}

function sourceValidUntilMs(envelope) {
  var value = envelope && envelope.validUntilMs;
  return typeof value === 'number' && isFinite(value) ? value : null;
}

// ---------------------------------------------------------------- outgoing messages

function isListMessage(dict) {
  return !!(dict.list_snapshot !== undefined || dict.list_begin || dict.list_end ||
            (dict.index !== undefined && dict.session_id !== undefined));
}

function isDetailMessage(dict) {
  return !!(dict.detail_kind !== undefined || dict.reply_chunk !== undefined ||
            dict.reply_end !== undefined || dict.choice_label !== undefined ||
            dict.question_description_chunk !== undefined || dict.choice_detail !== undefined ||
            dict.question_end !== undefined);
}

function isReplyFrame(dict) {
  return !!(dict && (dict.detail_kind === 1 || dict.reply_chunk !== undefined ||
                     dict.reply_end !== undefined));
}

function noteSendFailure(message) {
  // A dropped reply frame must not leave the content dedupe marker suppressing the same
  // reply forever. Forget the marker so a later source update or reopen can retransmit.
  if (isReplyFrame(message)) {
    state.lastReplyKey = '';
    state.lastReplyGroup = null;
  }
}

// Async action receipts are not detail frames, so they need their own non-wire identity table.
// Only receipts captured from an open detail are tagged; unscoped receipts are left alone.
function rememberScopedReceipt(message, sessionId, generation) {
  scopedReceiptMeta.push({ message: message, sessionId: sessionId, generation: generation });
}

function scopedReceiptFor(message) {
  for (var i = 0; i < scopedReceiptMeta.length; i++) {
    if (scopedReceiptMeta[i].message === message) return scopedReceiptMeta[i];
  }
  return null;
}

function takeScopedReceipt(message) {
  for (var i = 0; i < scopedReceiptMeta.length; i++) {
    if (scopedReceiptMeta[i].message === message) {
      var meta = scopedReceiptMeta[i];
      scopedReceiptMeta.splice(i, 1);
      return meta;
    }
  }
  return null;
}

function scopedReceiptIsLive(meta) {
  return !!(meta && state.detailSession === meta.sessionId &&
            state.detailGeneration === meta.generation);
}

function dropQueuedScopedReceipts(sessionId) {
  sendQueue = sendQueue.filter(function (message) {
    var meta = scopedReceiptFor(message);
    if (!meta) return true;
    if (sessionId !== undefined && meta.sessionId !== sessionId) return true;
    takeScopedReceipt(message);
    return false;
  });
}

function dropStaleQueuedReceipts() {
  if (scopedReceiptMeta.length === 0) return;
  sendQueue = sendQueue.filter(function (message) {
    var meta = scopedReceiptFor(message);
    if (!meta || scopedReceiptIsLive(meta)) return true;
    takeScopedReceipt(message);
    return false;
  });
}

function enqueueScopedReceipt(message, sessionId, generation) {
  if (generation === null || generation === undefined) {
    enqueue(message);
    return;
  }
  rememberScopedReceipt(message, sessionId, generation);
  enqueue(message);
}

function dropQueuedDetail() {
  if (state.pendingReplyFailure) state.pendingReplyFailure = null;
  dropQueuedScopedReceipts();
  closeReplyGroups();
  sendQueue = sendQueue.filter(function (message) { return !isDetailMessage(message); });
}

function dropQueuedDetailFor(sessionId) {
  if (state.pendingReplyFailure && state.pendingReplyFailure.sessionId === sessionId) {
    state.pendingReplyFailure = null;
  }
  dropQueuedScopedReceipts(sessionId);
  closeReplyGroups(sessionId);
  sendQueue = sendQueue.filter(function (message) {
    return !(isDetailMessage(message) && message.session_id === sessionId);
  });
}

// List frames carry no internal protocol keys. Keep their transfer beside the queue so a
// retried frame, a superseded snapshot, and a completed transfer all stay distinguishable.
function rememberListFrame(message, transfer) {
  listFrameMeta.push({ message: message, transfer: transfer });
}

function listTransferFor(message) {
  for (var i = 0; i < listFrameMeta.length; i++) {
    if (listFrameMeta[i].message === message) return listFrameMeta[i].transfer;
  }
  return null;
}

function takeListTransfer(message) {
  for (var i = 0; i < listFrameMeta.length; i++) {
    if (listFrameMeta[i].message === message) {
      var transfer = listFrameMeta[i].transfer;
      listFrameMeta.splice(i, 1);
      return transfer;
    }
  }
  return null;
}

// Replies are a header, ordered chunks, and an end. Track each display group separately so a
// failed or evicted frame drops only that group's unsent tail, never a newer same-session reply
// or an unrelated action result.
function rememberReplyFrame(message, group) {
  replyFrameMeta.push({ message: message, group: group });
}

function replyGroupFor(message) {
  for (var i = 0; i < replyFrameMeta.length; i++) {
    if (replyFrameMeta[i].message === message) return replyFrameMeta[i].group;
  }
  return null;
}

function takeReplyGroup(message) {
  for (var i = 0; i < replyFrameMeta.length; i++) {
    if (replyFrameMeta[i].message === message) {
      var group = replyFrameMeta[i].group;
      replyFrameMeta.splice(i, 1);
      return group;
    }
  }
  return null;
}

function removeQueuedReplyGroup(group) {
  sendQueue = sendQueue.filter(function (message) {
    if (replyGroupFor(message) !== group) return true;
    takeReplyGroup(message);
    return false;
  });
}

function closeReplyGroups(sessionId) {
  var groups = [];
  for (var i = 0; i < replyFrameMeta.length; i++) {
    var group = replyFrameMeta[i].group;
    if (sessionId !== undefined && group.sessionId !== sessionId) continue;
    group.closed = true;
    if (groups.indexOf(group) === -1) groups.push(group);
  }
  groups.forEach(removeQueuedReplyGroup);
}

function replyGroupQueuedFor(sessionId, except) {
  for (var i = 0; i < replyFrameMeta.length; i++) {
    var group = replyFrameMeta[i].group;
    if (group !== except && !group.failed && !group.closed &&
        group.sessionId === sessionId) return true;
  }
  return false;
}

function sendReplyFailureNotice(group) {
  group.notified = true;
  if (group.question) {
    state.flow = null;
    sendMessageDetail(group.sessionId, group.title, 'Question',
      'Question interrupted. Reopen the session to retry.');
    return;
  }
  // A detail message clears any reply header still waiting for chunks, so the watch cannot
  // complete an old transfer with another message's tail and mark the wrong message read.
  sendMessageDetail(group.sessionId, group.title, group.status,
    'Reply interrupted. Reopen the session to retry.', 'reply');
}

function flushPendingReplyFailure() {
  var pending = state.pendingReplyFailure;
  if (!pending) return;
  var group = pending.group;
  if (group.closed || state.detailSession !== pending.sessionId ||
      state.detailKind !== (group.question ? 'question' : 'reply') ||
      state.detailGeneration !== pending.generation ||
      replyGroupQueuedFor(pending.sessionId, group)) {
    state.pendingReplyFailure = null;
    return;
  }
  if (sendQueue.length >= MAX_SEND_QUEUE) return;
  state.pendingReplyFailure = null;
  sendReplyFailureNotice(group);
}

function notifyReplyFailure(group) {
  if (!group || group.closed || group.notified) return;
  if (state.detailSession !== group.sessionId ||
      state.detailKind !== (group.question ? 'question' : 'reply')) return;
  // A newer group for this session is already queued and will replace any stranded header.
  if (replyGroupQueuedFor(group.sessionId, group)) return;
  if (sendQueue.length >= MAX_SEND_QUEUE) {
    // Keep one notice keyed to the current detail. The pump sends it when a slot frees, and
    // opening/closing a detail or enqueueing a newer group cancels it.
    state.pendingReplyFailure = {
      group: group,
      sessionId: group.sessionId,
      generation: state.detailGeneration
    };
    return;
  }
  sendReplyFailureNotice(group);
}

function failReplyGroup(group) {
  if (!group || group.failed) return;
  group.failed = true;
  var latest = state.lastReplyGroup === group;
  removeQueuedReplyGroup(group);
  if (group.closed) return;
  if (latest && state.lastReplyKey === group.key) state.lastReplyKey = '';
  // A newer group for this session is already queued and will replace any stranded header.
  if (replyGroupQueuedFor(group.sessionId, group)) return;
  notifyReplyFailure(group);
}

function enqueueReplyGroup(plan, reply) {
  var key = replyEntryKey(reply);
  var group = {
    sessionId: plan.header.session_id,
    title: plan.header.detail_title || nameFor(plan.header.session_id),
    status: plan.header.detail_status || '',
    key: key,
    failed: false,
    closed: false,
    notified: false
  };
  state.detailKind = 'reply';
  // A newer group owns this session's display; an older failure notice is obsolete.
  state.pendingReplyFailure = null;
  // Set the dedupe marker and register every frame before the header can be sent. A
  // synchronous header failure must find the whole group, not a half-enqueued transfer.
  state.lastReplyKey = key;
  state.lastReplyGroup = group;
  var messages = [plan.header];
  plan.chunks.forEach(function (chunk, index) {
    messages.push({ session_id: group.sessionId, reply_index: index, reply_chunk: chunk });
  });
  messages.push(plan.end);
  enqueueDetailFrames(messages, group);
}

function enqueueDetailFrames(messages, group) {
  messages.forEach(function (message) {
    sendQueue.push(message);
    rememberReplyFrame(message, group);
  });
  trimSendQueue();
  pump();
}

function abandonListTransfer(transfer, keepSignature) {
  if (!transfer) return;
  if (state.listTransfer === transfer) {
    state.listTransfer = null;
    if (!keepSignature && transfer.signature === state.listSignature) {
      state.listSignature = '';
    }
  }
  sendQueue = sendQueue.filter(function (message) {
    if (listTransferFor(message) !== transfer) return true;
    takeListTransfer(message);
    return false;
  });
}

function scheduleListRetry(signature) {
  // A dropped AppMessage may already have reached the watch before its acknowledgement was
  // lost. Resending one packed frame could repeat a nonzero sequence or a final commit, so the
  // only safe retry is a complete snapshot with a fresh identity. One retry per failure.
  if (state.listRetryTimer) return;
  if (!state.installed) {
    if (signature === state.listSignature) state.listSignature = '';
    return;
  }
  state.listRetrySignature = signature;
  state.listRetryTimer = setTimeout(function () {
    state.listRetryTimer = null;
    var retrySignature = state.listRetrySignature;
    state.listRetrySignature = '';
    // A newer snapshot, a completed one, or a new watch hello already owns the list.
    if (!state.installed || state.listTransfer || state.listSignature !== retrySignature) return;
    sendList(true, 2);
  }, 250);
}

function trimSendQueue() {
  while (sendQueue.length > MAX_SEND_QUEUE) {
    var dropped = sendQueue.shift();
    var transfer = takeListTransfer(dropped);
    var replyGroup = takeReplyGroup(dropped);
    takeScopedReceipt(dropped);
    // A list is only useful as a complete snapshot. If the bound forced out one of its
    // frames, drop the rest of that transfer and let the next real update start clean.
    if (transfer) abandonListTransfer(transfer);
    // A reply is only useful with its header, chunks, and end together. Evicting one frame
    // must not leave a tail that an older or newer header could consume.
    if (replyGroup) failReplyGroup(replyGroup);
  }
}

function enqueue(message) {
  if (!message) return;
  sendQueue.push(message);
  trimSendQueue();
  pump();
}

function enqueueList(messages, signature, snapshot, attempt) {
  if (!messages || messages.length === 0) return;
  // A new transfer takes ownership of the list; any pending retry for the old one is obsolete.
  if (state.listRetryTimer) {
    clearTimeout(state.listRetryTimer);
    state.listRetryTimer = null;
    state.listRetrySignature = '';
  }
  // A newer snapshot makes an older one obsolete. Remove only queued list frames; replies,
  // detail errors, and action results waiting in the same queue stay intact.
  sendQueue = sendQueue.filter(function (message) {
    if (!isListMessage(message)) return true;
    takeListTransfer(message);
    return false;
  });
  var transfer = {
    sequence: ++state.listTransferSeq,
    signature: signature,
    snapshot: snapshot || 0,
    attempt: attempt || 1,
    total: messages.length,
    acked: 0
  };
  state.listTransfer = transfer;
  messages.forEach(function (message) {
    sendQueue.push(message);
    rememberListFrame(message, transfer);
  });
  trimSendQueue();
  pump();
}

function retryFailedSend(message, error) {
  takeScopedReceipt(message);
  var transfer = listTransferFor(message);
  if (transfer) {
    takeListTransfer(message);
    if (transfer === state.listTransfer) {
      var retry = transfer.attempt < 2;
      // Drop every unsent frame from the failed snapshot. A frame whose acknowledgement was
      // lost may already have reached the watch, so resending that frame is not safe. The one
      // allowed recovery is a complete snapshot with a fresh transfer identity.
      abandonListTransfer(transfer, retry);
      if (retry) scheduleListRetry(transfer.signature);
    }
    // A newer snapshot already replaced this one; its queued frames and any unrelated commands
    // stay untouched.
    log('send failed: ' + JSON.stringify(error));
    setTimeout(pump, 250);
    return;
  }
  var group = takeReplyGroup(message);
  if (group) {
    failReplyGroup(group);
    log('send failed: ' + JSON.stringify(error));
    setTimeout(pump, 250);
    return;
  }
  noteSendFailure(message);
  log('send failed: ' + JSON.stringify(error));
  setTimeout(pump, 250);
}

function pump() {
  flushPendingReplyFailure();
  dropStaleQueuedReceipts();
  if (sending || sendQueue.length === 0) return;
  sending = true;
  var message = sendQueue.shift();
  try {
    Pebble.sendAppMessage(message, function () {
      sending = false;
      if (message === state.permissionFrame) {
        state.displayedPermission = message.permission_request_id;
        state.permissionFrame = null;
      }
      var transfer = takeListTransfer(message);
      if (transfer) {
        transfer.acked++;
        if (transfer === state.listTransfer && transfer.acked >= transfer.total) {
          state.listTransfer = null;
        }
      }
      takeReplyGroup(message);
      takeScopedReceipt(message);
      pump();
    }, function (error) {
      sending = false;
      retryFailedSend(message, error);
    });
  } catch (e) {
    sending = false;
    retryFailedSend(message, e);
  }
}

// ---------------------------------------------------------------- session names and memory

function activeFor(id) {
  return state.activeById[id] || null;
}

function chatFor(id) {
  return state.chatsById[id] || null;
}

function indexById(rows, key) {
  var indexed = Object.create(null);
  rows.forEach(function (row) {
    if (row && row[key] && !Object.prototype.hasOwnProperty.call(indexed, row[key])) {
      indexed[row[key]] = row;
    }
  });
  return indexed;
}

function nameFor(id) {
  var active = activeFor(id);
  if (active && active.name) return active.name;
  var chat = chatFor(id);
  if (chat && chat.name) return chat.name;
  if (state.known[id] && state.known[id].name) return state.known[id].name;
  return 'Session';
}

function rememberSession(id, name, updated, classification) {
  if (!id || id === 'new') return;
  classification = classification || classificationFor(id);
  var clean = cleanName(name || nameFor(id));
  var stamp = updated && updated > 0 ? Math.floor(updated) : Math.floor(Date.now() / 1000);
  var previous = state.known[id] || {};
  var entry = { name: clean, updated: stamp };
  ['isSubagent', 'rootSessionId', 'parentSessionId'].forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(previous, key)) entry[key] = previous[key];
    if (classification && Object.prototype.hasOwnProperty.call(classification, key)) {
      entry[key] = classification[key];
    }
  });
  var same = previous.name === entry.name && previous.updated === entry.updated &&
    previous.isSubagent === entry.isSubagent && previous.rootSessionId === entry.rootSessionId &&
    previous.parentSessionId === entry.parentSessionId;
  if (same) return;
  if (previous.name && clean.length < previous.name.length && clean.length <= 8) {
    entry.name = previous.name;
  }
  state.known[id] = entry;
  pruneKnown();
  state.knownDirty = true;
}

function persistKnown() {
  if (!state.knownDirty) return;
  if (writeObject(KEY_KNOWN, state.known)) state.knownDirty = false;
}

function classificationFor(id) {
  var active = activeFor(id);
  if (active && active.isSubagentClassified) {
    return {
      isSubagent: active.subagent,
      rootSessionId: active.rootSessionId,
      parentSessionId: active.parentSessionId
    };
  }
  var status = state.chatStatus[id];
  if (status && status.isSubagentClassified) {
    return {
      isSubagent: status.isSubagent,
      rootSessionId: status.rootSessionId,
      parentSessionId: status.parentSessionId
    };
  }
  return null;
}

function updateKnownClassification(id, classification) {
  var known = state.known[id];
  if (!known) return;
  var changed = false;
  ['isSubagent', 'rootSessionId', 'parentSessionId'].forEach(function (key) {
    if (!Object.prototype.hasOwnProperty.call(classification, key) ||
        known[key] === classification[key]) return;
    known[key] = classification[key];
    changed = true;
  });
  if (changed) state.knownDirty = true;
}

function pruneKnown() {
  var ids = Object.keys(state.known);
  if (ids.length <= KNOWN_LIMIT) return;
  ids.sort(function (a, b) {
    return (state.known[a].updated || 0) - (state.known[b].updated || 0);
  });
  while (ids.length > KNOWN_LIMIT) {
    delete state.known[ids.shift()];
  }
}

function persistAttention() {
  if (state.unviewedDirty) {
    var ids = Object.keys(state.unviewed);
    // Discard orphaned history before dropping any currently listed completion.
    var excess = ids.length - KNOWN_LIMIT;
    for (var i = 0; excess > 0 && i < ids.length; i++) {
      var id = ids[i];
      if (state.known[id] || chatFor(id) || state.chatStatus[id] || activeFor(id)) continue;
      delete state.unviewed[id];
      excess--;
    }
    if (writeObject(KEY_UNVIEWED, state.unviewed)) state.unviewedDirty = false;
  }
  if (state.viewedDirty && writeObject(KEY_VIEWED_REPLY, state.viewedReply)) state.viewedDirty = false;
}

function markUnviewed(id) {
  if (!id) return;
  if (state.unviewed[id]) return;
  state.unviewed[id] = true;
  state.unviewedDirty = true;
}

function clearUnviewed(id) {
  if (!id || !state.unviewed[id]) return;
  delete state.unviewed[id];
  state.unviewedDirty = true;
}

function clearAttentionFor(id) {
  clearUnviewed(id);
  state.suppressUnviewedUntil[id] = Date.now() + 15000;
}

function viewedReplyMatches(id, messageId) {
  return !!(messageId && state.viewedReply[id] === messageId);
}

function markReplyViewed(id, messageId) {
  if (!id || !messageId) return;
  if (state.viewedReply[id] === messageId) return;
  state.viewedReply[id] = messageId;
  var ids = Object.keys(state.viewedReply);
  if (ids.length > KNOWN_LIMIT) {
    ids.sort(function (a, b) { return state.viewedReply[a] < state.viewedReply[b] ? -1 : 1; });
    delete state.viewedReply[ids[0]];
  }
  state.viewedDirty = true;
}

function countAttention(sessions) {
  var count = 0;
  sessions.forEach(function (session) {
    if (session.flags & FLAG_ATTENTION) count++;
  });
  return count;
}

function isSubagentSession(id) {
  var active = activeFor(id);
  var status = state.chatStatus[id];
  var known = state.known[id];
  return !!((active && active.subagent) || (status && status.isSubagent) ||
            (known && known.isSubagent === true));
}

function isKnownRootSession(id) {
  var active = activeFor(id);
  var status = state.chatStatus[id];
  var known = state.known[id];
  return !!(chatFor(id) || (active && active.isSubagentClassified && !active.subagent) ||
            (status && status.isSubagentClassified && !status.isSubagent) ||
            (known && known.isSubagent === false));
}

function rootNameFor(id) {
  var active = activeFor(id);
  var status = state.chatStatus[id];
  var chat = chatFor(id);
  var known = state.known[id];
  if (active && !active.subagent && active.name) return cleanName(active.name);
  if (chat && chat.name) return cleanName(chat.name);
  if (status && !status.isSubagent && status.name) return cleanName(status.name);
  if (known && known.isSubagent !== true && known.name) return cleanName(known.name);
  return cleanName(id);
}

function activeSubagentGroups() {
  var childRoots = Object.create(null);
  var groups = Object.create(null);
  var unmapped = 0;
  state.active.forEach(function (active) {
    if (!active.subagent) return;
    var root = active.rootSessionId;
    var parent = active.parentSessionId;
    if (!isRelationshipId(active.id) || !isRelationshipId(root) ||
        !isRelationshipId(parent) || root === active.id || parent === active.id ||
        isSubagentSession(root)) root = '';
    if (!Object.prototype.hasOwnProperty.call(childRoots, active.id)) {
      childRoots[active.id] = root;
    } else if (childRoots[active.id] !== root) {
      // Conflicting duplicate records are ambiguous; never count the child under either root.
      childRoots[active.id] = '';
    }
  });
  Object.keys(childRoots).forEach(function (childId) {
    var root = childRoots[childId];
    if (!root) {
      unmapped++;
      return;
    }
    if (!groups[root]) groups[root] = Object.create(null);
    groups[root][childId] = true;
  });
  Object.keys(groups).forEach(function (root) {
    groups[root] = Object.keys(groups[root]).length;
  });
  return { counts: groups, unmapped: unmapped };
}

function isRelationshipId(id) {
  return typeof id === 'string' && /^ses[A-Za-z0-9_-]{1,160}$/.test(id) && id !== 'new';
}

function visibleActiveCount(sessions) {
  if (state.subagentsMode === 'show') return state.active.length;
  var count = 0;
  sessions.forEach(function (session) {
    if (session.activity) count++;
  });
  return count;
}

function statusText(sessions, grouped) {
  if (state.installed === false) return 'No OC plugin';
  if (state.errors.active === 'AUTH_REQUIRED' || state.errors.chats === 'AUTH_REQUIRED') {
    return 'Configure';
  }
  if (state.errors.active === 'PERMISSION_DENIED' || state.errors.chats === 'PERMISSION_DENIED') {
    return 'Denied';
  }
  if (state.errors.active || state.errors.chats) return 'Unavailable';
  if (state.configured === false) return 'Configure';
  var attention = countAttention(sessions);
  if (attention > 0) return attention + (attention === 1 ? ' needs you' : ' need you');
  if (grouped && grouped.unmapped > 0) return 'Update plugin for subagent counts';
  var active = visibleActiveCount(sessions);
  if (active > 0) return active + ' active';
  if (state.onlyAction && sessions.length === 0) return 'No action';
  if (sessions.length > 0) return 'No active';
  return state.installed ? 'No sessions' : 'Connecting...';
}

// ---------------------------------------------------------------- session list

function mergedSessions(groupCounts) {
  var now = Math.floor(Date.now() / 1000);
  var seen = Object.create(null);
  var chatIds = Object.create(null);
  var list = [];
  groupCounts = groupCounts || Object.create(null);

  state.chats.forEach(function (chat) { chatIds[chat.id] = true; });

  function add(id, fallbackName, updated) {
    if (!id || id === 'new' || seen[id]) return;
    seen[id] = true;
    var active = activeFor(id);
    var chat = chatFor(id);
    var known = state.known[id];
    var status = state.chatStatus[id];
    var name = active && active.name ? active.name :
               status && status.name ? status.name :
               chat && chat.name ? chat.name :
               known && known.name ? known.name : cleanName(fallbackName);
    var flags = 0;
    if (status) {
      if (status.needsAction) flags |= FLAG_ATTENTION;
      if (status.permissionCount > 0 || status.reason === 'Permission') {
        flags |= FLAG_PERMISSION | FLAG_ATTENTION;
      }
      if (status.questionCount > 0 || status.reason === 'Question') {
        flags |= FLAG_QUESTION | FLAG_ATTENTION;
      }
      if (status.unread) flags |= FLAG_UNVIEWED | FLAG_ATTENTION;
      if (status.isSubagent) flags |= FLAG_SUBAGENT;
    }
    if (active) {
      if (active.status === 'Running') {
        flags |= FLAG_RUNNING;
      } else {
        flags |= FLAG_ATTENTION;
        if (active.status.indexOf('approval') !== -1) flags |= FLAG_PERMISSION;
        else if (active.status.indexOf('input') !== -1) flags |= FLAG_QUESTION;
      }
      if (active.subagent) flags |= FLAG_SUBAGENT;
    }
    if (state.questions[id] && state.questions[id].length) {
      flags |= FLAG_QUESTION | FLAG_ATTENTION;
    }
    if (!status && state.unviewed[id]) {
      flags |= FLAG_UNVIEWED | FLAG_ATTENTION;
    }
    var subagentCount = groupCounts[id] || 0;
    if (subagentCount > 0) flags |= FLAG_SUBAGENTS_RUNNING;
    // A new run supersedes an earlier completion badge. Keep permission and question
    // attention, but running root or grouped subagents with only unread history show motion, not a dot.
    if (((active && active.status === 'Running') || subagentCount > 0) && (flags & FLAG_UNVIEWED) &&
        !(flags & (FLAG_PERMISSION | FLAG_QUESTION))) {
      flags &= ~(FLAG_UNVIEWED | FLAG_ATTENTION);
    }
    list.push({
      id: id,
      name: cleanName(name),
      flags: flags,
      updated: updated || 0,
      subagentCount: subagentCount > 255 ? 255 : subagentCount,
      activity: !!active || subagentCount > 0
    });
  }

  function knownOnly(unviewed) {
    return Object.keys(state.known).filter(function (id) {
      if (activeFor(id) || chatIds[id]) return false;
      var known = state.known[id];
      if (state.subagentsMode !== 'show' &&
          (!known || typeof known.isSubagent !== 'boolean' || known.isSubagent)) return false;
      if (unviewed) return !!state.unviewed[id] && !state.chatStatus[id];
      return !state.unviewed[id] &&
             ((state.questions[id] && state.questions[id].length) ||
              now - (known.updated || 0) < KNOWN_MAX_AGE_SEC);
    }).sort(function (a, b) {
      return (state.known[b].updated || 0) - (state.known[a].updated || 0);
    });
  }

  function attentionRank(status) {
    if (status.reason === 'Permission') return 0;
    if (status.reason === 'Question') return 1;
    if (status.reason === 'Unread') return 2;
    return 3;
  }

  // Running sessions first in the plugin's parent-before-child order, then chats that need
  // action, then completions that are not in the chat list, then the chat list in plugin order.
  state.active.forEach(function (active) { add(active.id, active.name, active.updated); });
  if (state.subagentsMode === 'number') {
    Object.keys(groupCounts).forEach(function (rootId) {
      add(rootId, rootNameFor(rootId), state.known[rootId] && state.known[rootId].updated);
    });
  }
  Object.keys(state.chatStatus)
    .filter(function (id) { return state.chatStatus[id].needsAction; })
    .sort(function (a, b) {
      var left = state.chatStatus[a];
      var right = state.chatStatus[b];
      var rank = attentionRank(left) - attentionRank(right);
      return rank !== 0 ? rank : (right.updated || 0) - (left.updated || 0);
    })
    .forEach(function (id) { add(id, state.chatStatus[id].name, state.chatStatus[id].updated); });
  knownOnly(true).forEach(function (id) { add(id, state.known[id].name, state.known[id].updated); });
  state.chats.forEach(function (chat) { add(chat.id, chat.name, 0); });
  Object.keys(state.chatStatus).forEach(function (id) {
    add(id, state.chatStatus[id].name, state.chatStatus[id].updated);
  });
  knownOnly(false).forEach(function (id) { add(id, state.known[id].name, state.known[id].updated); });
  Object.keys(state.questions).forEach(function (id) {
    if (state.subagentsMode === 'show' || isKnownRootSession(id)) add(id, 'Question', 0);
  });

  if (state.subagentsMode !== 'show') {
    list = list.filter(function (session) { return !isSubagentSession(session.id); });
  }

  if (state.onlyAction) {
    list = list.filter(function (session) {
      return (session.flags & (FLAG_RUNNING | FLAG_ATTENTION | FLAG_UNVIEWED |
                               FLAG_SUBAGENTS_RUNNING)) !== 0;
    });
  }
  return list.slice(0, MAX_SESSIONS);
}

function listSignature(sessions, footer) {
  var signature = [];
  sessions.forEach(function (session) {
    signature.push([session.id, session.name, session.flags, session.subagentCount || 0].join('\u0001'));
  });
  // Negotiated format and inbox size are part of the transfer identity. A legacy list already
  // in flight must not suppress the first packed or larger-inbox transfer for the same rows.
  return signature.join('\u0002') + '\u0003' + footer + '\u0004' +
    (state.listV2 ? 'packed' : 'legacy') + ':' + state.inboxSize;
}

function sendList(force, attempt) {
  var grouped = state.subagentsMode === 'number' ?
    activeSubagentGroups() : { counts: Object.create(null), unmapped: 0 };
  var sessions = mergedSessions(grouped.counts);
  var footer = statusText(sessions, grouped);
  var signature = listSignature(sessions, footer);
  if (!force && signature === state.listSignature) return;
  // A hello or heartbeat that finds the same list still being delivered must not replace the
  // frames already acknowledged. Keep the in-progress transfer until its final frame is acked.
  if (state.listTransfer && state.listTransfer.signature === signature) return;
  // A full-snapshot retry is already armed for this data; a hello during the host backoff
  // must wait for it instead of starting a second recovery.
  if (state.listRetryTimer && signature === state.listRetrySignature) return;
  state.listSignature = signature;
  if (force) state.lastListForceAt = Date.now();

  function enqueueLegacyList() {
    var legacy = [{ list_begin: 1, count: sessions.length }];
    sessions.forEach(function (session, index) {
      var row = { index: index, session_id: session.id, session_name: session.name,
        session_flags: session.flags };
      if (session.subagentCount > 0) row.subagent_count = session.subagentCount;
      legacy.push(row);
    });
    legacy.push({ list_end: 1, status_text: footer });
    enqueueList(legacy, signature, 0, attempt);
  }
  if (!state.listV2) {
    enqueueLegacyList();
    return;
  }

  state.listSnapshot = (state.listSnapshot + 1) >>> 0;
  if (state.listSnapshot > 0x7fffffff || !state.listSnapshot) state.listSnapshot = 1;
  function validPackedText(value) {
    if (typeof value !== 'string') return false;
    if (value.indexOf('\u0000') !== -1) return false;
    for (var i = 0; i < value.length; i++) {
      var code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 >= value.length) return false;
        var next = value.charCodeAt(++i);
        if (next < 0xdc00 || next > 0xdfff) return false;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return false;
      }
    }
    return true;
  }
  if (sessions.some(function (session) {
    return !validPackedText(session.id) || !validPackedText(session.name);
  })) {
    enqueueLegacyList();
    return;
  }
  var encodedRows = sessions.map(function (session) {
    var id = session.id;
    var name = session.name;
    return utf8ByteLength(id) + ',' + utf8ByteLength(name) + ',' +
      session.flags + ',' + (session.subagentCount || 0) + ':' + id + name;
  });
  var frames = [];
  var current = '';
  var maxFrames = sessions.length || 1;
  encodedRows.forEach(function (encoded) {
    var next = current + encoded;
    var probe = {
      list_snapshot: state.listSnapshot, list_sequence: frames.length,
      list_frames: maxFrames, list_count: sessions.length, list_rows: next,
      status_text: footer
    };
    if (current && !frameFitsInbox(probe)) {
      frames.push(current);
      current = encoded;
    } else {
      current = next;
    }
  });
  if (current || !frames.length) frames.push(current);
  var messages = frames.map(function (rows, sequence) {
    var frame = {
      list_snapshot: state.listSnapshot, list_sequence: sequence,
      list_frames: frames.length, list_count: sessions.length, list_rows: rows
    };
    if (sequence === frames.length - 1) frame.status_text = footer;
    return frame;
  });
  if (messages.some(function (message) { return !frameFitsInbox(message); })) {
    enqueueLegacyList();
    return;
  }
  enqueueList(messages, signature, state.listSnapshot, attempt);
}

function rebuild(force) {
  persistAttention();
  sendList(!!force);
}

// ---------------------------------------------------------------- source handlers

function onConfigured(envelope) {
  state.errors.configured = null;
  var instance = envelope && envelope.instances && envelope.instances[0];
  state.configured = instance ? propBool((instance.properties || {}).configured) : false;
  rebuild();
}

function onChats(envelope) {
  state.errors.chats = null;
  var chats = [];
  var seen = Object.create(null);
  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance || !instance.instanceId || instance.instanceId === 'new' || seen[instance.instanceId]) return;
    seen[instance.instanceId] = true;
    var properties = instance.properties || {};
    var name = cleanName(propText(properties.name) || propText(properties.title));
    chats.push({ id: instance.instanceId, name: name });
    rememberSession(instance.instanceId, name, 0, {
      isSubagent: false,
      rootSessionId: instance.instanceId,
      parentSessionId: ''
    });
  });
  state.chats = chats;
  state.chatsById = indexById(chats, 'id');
  persistKnown();
  rebuild();
}

function onActive(envelope) {
  state.errors.active = null;
  var previous = state.previousActive;
  var next = Object.create(null);
  var active = [];

  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance || !instance.instanceId) return;
    var properties = instance.properties || {};
    var id = instance.instanceId;
    var status = propText(properties.status) || 'Running';
    var name = cleanName(propText(properties.name) || propText(properties.title));
    var isSubagentClassified = hasPropBool(properties.is_subagent);
    var subagent = isSubagentClassified ? propBool(properties.is_subagent) :
      !!(state.known[id] && state.known[id].isSubagent === true);
    var rootSessionId = propText(properties.root_session_id);
    var parentSessionId = propText(properties.parent_session_id);
    var updated = propNumber(properties.updated);

    next[id] = {
      subagent: subagent,
      rootSessionId: rootSessionId,
      parentSessionId: parentSessionId
    };
    active.push({
      id: id,
      name: name,
      status: status,
      subagent: subagent,
      isSubagentClassified: isSubagentClassified,
      rootSessionId: rootSessionId,
      parentSessionId: parentSessionId,
      updated: updated
    });

    // A new run supersedes an old completion badge. Subagents are support activity, not
    // sessions the user chose, so they do not become their own remembered history entries.
    if (!previous[id] && state.unviewed[id]) clearUnviewed(id);
    if (isSubagentClassified) {
      var classification = {
        isSubagent: subagent,
        rootSessionId: subagent ? rootSessionId : (rootSessionId || id),
        parentSessionId: subagent ? parentSessionId : ''
      };
      if (subagent) {
        // Active support work is not history. Refresh classification only when a
        // legitimate history record already exists; preserve its name and timestamp.
        updateKnownClassification(id, classification);
      } else {
        rememberSession(id, name, updated, classification);
      }
    } else if (!subagent) {
      rememberSession(id, name, updated);
    }
  });

  Object.keys(previous).forEach(function (id) {
    if (next[id]) return;
    if (previous[id] && previous[id].subagent) return;
    if (state.detailSession === id) return;
    if (state.suppressUnviewedUntil[id] > Date.now()) return;
    rememberSession(id, nameFor(id), 0);
    markUnviewed(id);
  });

  state.previousActive = next;
  state.active = active;
  state.activeById = indexById(active, 'id');
  persistKnown();
  rebuild();
}

function chatStatusEntry(properties) {
  var sessionId = propText(properties.session_id);
  if (!sessionId) return null;
  var name = cleanName(propText(properties.name) || propText(properties.title) || nameFor(sessionId));
  return {
    sessionId: sessionId,
    name: name,
    title: propText(properties.title) || name,
    messageId: propText(properties.message_id),
    needsAction: propBool(properties.needs_action),
    reason: propText(properties.reason) || 'None',
    permissionCount: propNumber(properties.permission_count),
    questionCount: propNumber(properties.question_count),
    unread: propBool(properties.unread),
    updated: propNumber(properties.updated),
    isDefault: propBool(properties.is_default),
    isSubagent: propBool(properties.is_subagent),
    isSubagentClassified: hasPropBool(properties.is_subagent),
    rootSessionId: propText(properties.root_session_id),
    parentSessionId: propText(properties.parent_session_id)
  };
}

function recomputeChatStatus(entry) {
  if (!entry) return;
  entry.needsAction = entry.permissionCount > 0 || entry.questionCount > 0 || entry.unread;
  entry.reason = entry.permissionCount > 0 ? 'Permission' :
                 entry.questionCount > 0 ? 'Question' :
                 entry.unread ? 'Unread' : 'None';
}

function onChatStatus(envelope) {
  state.errors.chatStatus = null;
  var map = Object.create(null);
  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance) return;
    var entry = chatStatusEntry(instance.properties || {});
    if (!entry) return;
    if (entry.messageId && (state.markReadDone[entry.sessionId + '|' + entry.messageId] ||
        viewedReplyMatches(entry.sessionId, entry.messageId))) {
      entry.unread = false;
      recomputeChatStatus(entry);
    }
    map[entry.sessionId] = entry;
    var classification = null;
    if (entry.isSubagentClassified) {
      classification = { isSubagent: entry.isSubagent };
      if (hasPropText((instance.properties || {}).root_session_id)) {
        classification.rootSessionId = entry.isSubagent ? entry.rootSessionId :
          (entry.rootSessionId || entry.sessionId);
      } else if (!entry.isSubagent) {
        classification.rootSessionId = entry.sessionId;
      }
      if (hasPropText((instance.properties || {}).parent_session_id)) {
        classification.parentSessionId = entry.parentSessionId;
      } else if (!entry.isSubagent) {
        classification.parentSessionId = '';
      }
    }
    rememberSession(entry.sessionId, entry.name, entry.updated, classification);
  });
  state.chatStatus = map;
  persistKnown();
  maybeAutoMarkRead();
  rebuild();
}

function parseFields(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    var parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function onQuestions(envelope) {
  state.errors.question = null;
  var map = {};
  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance) return;
    var properties = instance.properties || {};
    var sessionId = propText(properties.session_id);
    var formId = propText(properties.form_id);
    if (!sessionId || !formId) return;
    var fields = parseFields(propText(properties.fields));
    if (!fields) return;
    var form = {
      sessionId: sessionId,
      formId: formId,
      title: propText(properties.question) || propText(properties.name) || 'Question',
      fields: fields,
      answerable: propBool(properties.answerable)
    };
    if (!map[sessionId]) map[sessionId] = [];
    map[sessionId].push(form);
  });
  state.questions = map;

  if (state.flow) {
    var live = map[state.flow.sessionId] || [];
    var stillThere = live.some(function (form) { return form.formId === state.flow.form.formId; });
    if (!stillThere) {
      var closedSession = state.flow.sessionId;
      state.flow = null;
      if (state.detailSession === closedSession && state.detailKind === 'question') {
        sendMessageDetail(closedSession, 'Question', 'Closed',
          'This question is no longer pending. It may have been answered elsewhere.');
      }
    }
  }
  rebuild();
}

function permissionEntry(properties) {
  var sessionId = propText(properties.session_id);
  var requestId = propText(properties.request_id);
  if (!sessionId || !requestId) return null;
  return {
    sessionId: sessionId,
    requestId: requestId,
    action: propText(properties.action) || 'permission',
    resources: propText(properties.resources) || '[]',
    message: propText(properties.message) || '',
    name: cleanName(propText(properties.name) || propText(properties.title) || nameFor(sessionId))
  };
}

function onPermissions(envelope) {
  state.errors.permission = null;
  var map = Object.create(null);
  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance) return;
    var entry = permissionEntry(instance.properties || {});
    if (!entry) return;
    if (!map[entry.sessionId]) map[entry.sessionId] = [];
    map[entry.sessionId].push(entry);
    rememberSession(entry.sessionId, entry.name, 0);
  });
  state.permissions = map;
  persistKnown();
}

function refreshPermissionsForDetail(sessionId, callback) {
  var runtimeEpoch = state.runtimeEpoch;
  readSourceOnce('opencode', 'permission').then(function (envelope) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    onPermissions(envelope);
    callback(null);
  }).catch(function (error) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    state.errors.permission = errorCode(error);
    callback(error);
  });
}

function startPermission(sessionId) {
  var list = state.permissions[sessionId] || [];
  if (!list.length) return false;
  var entry = list[0];
  var resources = entry.resources || '[]';
  var text = 'Action: ' + entry.action + '\n\nResources:\n' + resources;
  if (entry.message) text += '\n\n' + entry.message;
  var frame = {
    detail_kind: 4,
    session_id: sessionId,
    detail_title: nameFor(sessionId),
    detail_status: entry.action,
    detail_text: text,
    permission_request_id: entry.requestId
  };
  if (resources.length > 120 || text.length > 240 ||
      utf8ByteLength(entry.requestId) >= 128 || !frameFitsInbox(frame)) {
    sendMessageDetail(sessionId, nameFor(sessionId), 'Permission',
      'This permission request is too large to review on the watch. Open OpenCode on the phone or computer.');
    return true;
  }
  state.detailKind = 'permission';
  state.permissionFrame = frame;
  enqueue(frame);
  return true;
}

function replyEntryFromProperties(sessionId, properties, fallbackName) {
  var text = propText(properties.text);
  var title = cleanName(propText(properties.name) || propText(properties.title) ||
                        fallbackName || nameFor(sessionId));
  return {
    sessionId: sessionId,
    messageId: propText(properties.message_id),
    text: text,
    hasText: !!text,
    complete: propBool(properties.complete),
    status: propText(properties.status),
    title: title,
    updated: propNumber(properties.updated),
    isDefault: propBool(properties.is_default)
  };
}

function mergeReplyEntry(base, update) {
  var merged = {};
  var source = base || {};
  Object.keys(source).forEach(function (key) { merged[key] = source[key]; });
  Object.keys(update || {}).forEach(function (key) { merged[key] = update[key]; });
  merged.isDefault = !!((base && base.isDefault) || (update && update.isDefault));
  return merged;
}

function replyEntryFor(sessionId) {
  return knownCanonicalReply(sessionId);
}

function replyEntryKey(entry) {
  return JSON.stringify([
    entry.sessionId,
    entry.messageId,
    entry.complete ? '1' : '0',
    entry.status || '',
    cleanName(entry.title || nameFor(entry.sessionId)),
    truncateUtf8(entry.text || '', state.replyCap)
  ]);
}

function replySnapshotKey(entry) {
  if (!entry) return '';
  return JSON.stringify([
    entry.sessionId, entry.messageId, entry.complete ? 1 : 0, entry.status || '',
    entry.title || '', entry.text || '', entry.updated || 0, entry.hasText ? 1 : 0,
    entry.isDefault ? 1 : 0
  ]);
}

// Older source snapshots must not roll back a newer known entry. On equal timestamps the
// incoming snapshot wins unless caller has a revision proving it was already stale in flight.
function mergeReplySnapshot(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  var existingUpdated = existing.updated || 0;
  var incomingUpdated = incoming.updated || 0;
  if (incomingUpdated < existingUpdated) return mergeReplyEntry(incoming, existing);
  return mergeReplyEntry(existing, incoming);
}

function recordReplyCanonical(sessionId, previous, canonical) {
  if (replySnapshotKey(previous) === replySnapshotKey(canonical)) return;
  state.replyRevision += 1;
  state.replyUpdateRevisions[sessionId] = state.replyRevision;
}

function knownCanonicalReply(sessionId) {
  var mapped = state.replies[sessionId] || null;
  var focused = state.reply && state.reply.sessionId === sessionId ? state.reply : null;
  if (!focused) return mapped;
  if (!mapped) return focused;
  if (focused.updated > mapped.updated) return mergeReplyEntry(mapped, focused);
  if (focused.updated < mapped.updated) return mapped;
  if (!mapped.hasText && focused.hasText) return mergeReplyEntry(mapped, focused);
  return mergeReplyEntry(focused, mapped);
}

function markReplyEntryAttention(entry) {
  if (!entry || !entry.complete || !entry.messageId || !entry.hasText) return;
  if (state.detailSession === entry.sessionId) return;
  if (!state.unviewed[entry.sessionId] && !viewedReplyMatches(entry.sessionId, entry.messageId)) {
    markUnviewed(entry.sessionId);
  }
}

function maybeUpdateOpenReply(entry) {
  if (!entry || !entry.hasText) return;
  if (state.detailSession !== entry.sessionId || state.detailKind !== 'reply') return;
  var key = replyEntryKey(entry);
  if (key === state.lastReplyKey) return;
  state.lastReplyKey = key;
  sendReplyDetail(entry.sessionId);
}

function onReplies(envelope, readRevision) {
  state.errors.replies = null;
  var map = Object.create(null);
  // Keep cached entries when a refresh omits a session. The source can be empty while the plugin
  // is reconnecting; wiping the map made every open show the "not in recent replies" message.
  Object.keys(state.replies).forEach(function (id) {
    map[id] = state.replies[id];
  });
  (envelope && envelope.instances ? envelope.instances : []).forEach(function (instance) {
    if (!instance) return;
    var properties = instance.properties || {};
    var sessionId = propText(properties.session_id);
    if (!sessionId) return;
    var entry = replyEntryFromProperties(sessionId, properties, '');
    var previous = knownCanonicalReply(sessionId);
    // An intervening push makes a same/older forced-read snapshot stale. A strictly newer
    // source timestamp remains authoritative, regardless of message ID ordering.
    if (readRevision !== undefined &&
        (state.replyUpdateRevisions[sessionId] || 0) > readRevision && previous &&
        entry.updated <= (previous.updated || 0)) return;
    // Merge a still-newer focused snapshot, but do not let an old focused entry win a tie
    // against this fresh replies row.
    if (state.reply && state.reply.sessionId === sessionId &&
        (state.reply.updated > entry.updated ||
         (state.reply.updated === entry.updated && !entry.hasText && state.reply.hasText))) {
      entry = mergeReplyEntry(entry, state.reply);
    }
    var canonical = mergeReplySnapshot(previous, entry);
    map[sessionId] = canonical;
    if (state.reply && state.reply.sessionId === sessionId) state.reply = canonical;
    recordReplyCanonical(sessionId, previous, canonical);
    rememberSession(sessionId, canonical.title, canonical.updated);
  });
  if (state.reply && !map[state.reply.sessionId]) {
    map[state.reply.sessionId] = state.reply;
  }
  state.replies = map;
  persistKnown();
  var selected = map[state.detailSession];
  if (selected) maybeUpdateOpenReply(selected);
  rebuild();
}

function applyReply(envelope, fromDetail, readRevision, expectedSessionId) {
  state.errors.reply = null;
  var instance = envelope && envelope.instances && envelope.instances[0];
  if (!instance) {
    if (readRevision !== undefined && expectedSessionId &&
        (state.replyUpdateRevisions[expectedSessionId] || 0) > readRevision) return;
    state.reply = null;
    return;
  }
  var properties = instance.properties || {};
  var sessionId = propText(properties.session_id);
  var entry = replyEntryFromProperties(sessionId, properties, '');
  var previous = knownCanonicalReply(sessionId);
  // The focused reply source is secondary to the per-session replies snapshot. Its read may
  // finish after that snapshot yet return a different message from the same timestamp second.
  // Without a newer timestamp, keep canonical replies-source content; same-ID corrections
  // remain valid, and ordinary focused pushes can still advance on equal timestamps.
  if (fromDetail && previous && previous.hasText && entry.messageId !== previous.messageId &&
      entry.updated <= (previous.updated || 0)) {
    entry = previous;
  }
  if (readRevision !== undefined &&
      (state.replyUpdateRevisions[sessionId] || 0) > readRevision && previous &&
      entry.updated <= (previous.updated || 0)) {
    entry = previous;
  } else {
    entry.isDefault = !!(previous && previous.isDefault);
    entry = mergeReplySnapshot(previous, entry);
  }
  state.reply = entry;
  state.replies[sessionId] = entry;
  recordReplyCanonical(sessionId, previous, entry);
  rememberSession(sessionId, entry.title, entry.updated);
  persistKnown();
  markReplyEntryAttention(entry);
  persistAttention();
  if (!fromDetail) maybeUpdateOpenReply(entry);
}

// ---------------------------------------------------------------- detail replies

function noReplyMessage(sessionId) {
  if (state.replies[sessionId] && state.replies[sessionId].status === 'Reply unavailable') {
    return 'No text in the latest 20 assistant messages. Check earlier replies in OpenCode.';
  }
  if (state.replies[sessionId]) {
    return 'No latest reply is available yet.';
  }
  return 'This session is not in the plugin\'s recent replies. Increase Recent replies in the OpenCode plugin settings, or set this session as the default.';
}

function sendMessageDetail(sessionId, title, status, text, kind) {
  state.detailKind = kind || 'message';
  if (state.pendingReplyFailure && state.pendingReplyFailure.sessionId === sessionId) {
    state.pendingReplyFailure = null;
  }
  if (utf8ByteLength(sessionId) > MAX_REPLY_SESSION_ID_BYTES) {
    log('detail message cannot be routed: unsupported session ID length');
    return false;
  }
  var message = {
    detail_kind: 3,
    session_id: sessionId,
    detail_title: cleanName(title || nameFor(sessionId)),
    detail_status: status || '',
    detail_text: text
  };
  if (frameFitsInbox(message)) {
    enqueue(message);
    return true;
  }
  // An unusual session ID or a tiny advertised inbox can make the full text frame
  // impossible. Keep the routing ID intact and send only what fits, or send nothing.
  var minimal = { detail_kind: 3, session_id: sessionId };
  if (!frameFitsInbox(minimal)) {
    log('detail message did not fit the watch inbox for ' + sessionId);
    return false;
  }
  var textRoom = state.inboxSize - dictionaryBytes(minimal) - 7 - 1;
  if (textRoom > 0) {
    minimal.detail_text = truncateUtf8(text || '', textRoom);
    if (frameFitsInbox(minimal)) {
      enqueue(minimal);
      return true;
    }
  }
  enqueue(minimal);
  return true;
}

function replyChunkTextBudget(sessionId) {
  return state.inboxSize - REPLY_CHUNK_OVERHEAD_BYTES - utf8ByteLength(sessionId);
}

function buildReplyPlan(reply) {
  var sessionId = reply.sessionId || '';
  if (!sessionId) return { error: 'This reply has no session to route to.' };

  var sessionIdBytes = utf8ByteLength(sessionId);
  if (sessionIdBytes > MAX_REPLY_SESSION_ID_BYTES) {
    return { error: 'This session ID is too long for the watch.' };
  }
  var messageId = reply.messageId || '';
  if (utf8ByteLength(messageId) > MAX_REPLY_MESSAGE_ID_BYTES) {
    return { error: 'This reply message ID is too long for the watch.' };
  }

  var textBudget = replyChunkTextBudget(sessionId);
  if (textBudget < REPLY_MIN_PAYLOAD_BYTES) {
    return { error: 'This session ID leaves no room for a reply on the watch.' };
  }

  // The watch keeps reply_cap bytes in its reply buffer. Never send a tail it would discard.
  var cappedText = truncateUtf8(reply.text || '', state.replyCap);
  if (!cappedText) return { error: 'This reply is too long for the watch.' };

  var maxBytes = Math.min(REPLY_CHUNK_BYTES, textBudget);
  var chunks = unicodeChunks(cappedText, maxBytes, REPLY_CHUNK_SIZE);
  var header = {
    detail_kind: 1,
    session_id: sessionId,
    detail_title: cleanName(reply.title || nameFor(sessionId)),
    detail_status: reply.status || '',
    detail_message_id: messageId,
    reply_count: chunks.length
  };
  if (!frameFitsInbox(header)) {
    return { error: 'This reply is too large for the watch inbox.' };
  }
  var end = { session_id: sessionId, reply_end: 1 };
  if (!frameFitsInbox(end)) {
    return { error: 'This session ID leaves no room for the watch reply end.' };
  }
  for (var i = 0; i < chunks.length; i++) {
    var frame = { session_id: sessionId, reply_index: i, reply_chunk: chunks[i] };
    if (dictionaryBytes(frame) > state.inboxSize) {
      return { error: 'This reply chunk does not fit the watch inbox.' };
    }
  }
  return { header: header, chunks: chunks, end: end, text: cappedText };
}

function sendReplyUnavailable(sessionId, text) {
  if (utf8ByteLength(sessionId) > MAX_REPLY_SESSION_ID_BYTES) {
    log('reply error cannot be routed: unsupported session ID length');
    return false;
  }
  state.detailKind = 'reply';
  var notice = text || 'This reply cannot be shown on the watch.';
  var full = {
    detail_kind: 3,
    session_id: sessionId,
    detail_title: 'Reply unavailable',
    detail_status: 'Reply',
    detail_text: notice
  };
  if (frameFitsInbox(full)) {
    enqueue(full);
    return true;
  }
  var minimal = { detail_kind: 3, session_id: sessionId };
  var textRoom = state.inboxSize - dictionaryBytes(minimal) - 7 - 1;
  if (textRoom > 0) {
    minimal.detail_text = truncateUtf8(notice, textRoom);
    if (frameFitsInbox(minimal)) {
      enqueue(minimal);
      return true;
    }
  }
  if (frameFitsInbox(minimal)) {
    enqueue(minimal);
    return true;
  }
  log('reply error did not fit the watch inbox for ' + sessionId);
  return false;
}

function sendReplyDetail(sessionId) {
  var reply = replyEntryFor(sessionId);
  if (!reply || !reply.hasText) {
    state.lastReplyGroup = null;
    var status = reply && reply.status ? reply.status : 'No reply';
    sendMessageDetail(sessionId, nameFor(sessionId), status, noReplyMessage(sessionId));
    return;
  }
  state.detailKind = 'reply';
  var plan = buildReplyPlan(reply);
  if (plan.error) {
    state.lastReplyGroup = null;
    sendReplyUnavailable(sessionId, plan.error);
    return;
  }
  enqueueReplyGroup(plan, reply);
}

function waitingText(sessionId) {
  var active = activeFor(sessionId);
  if (!active || active.status === 'Running') return '';
  if (active.status === 'Waiting for approval') {
    return 'This session is waiting for approval. Approve it in OpenCode on the phone or computer.';
  }
  return 'This session is waiting for input. Open it in OpenCode on the phone or computer.';
}

function refreshFocusedReply(sessionId, sendFallback) {
  var readRevision = state.replyRevision;
  var runtimeEpoch = state.runtimeEpoch;
  readSourceOnce('opencode', 'reply', { maxAgeMs: 0 }).then(function (envelope) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    applyReply(envelope, true, readRevision, sessionId);
    if (state.detailSession !== sessionId || state.detailKind === 'question') return;
    var entry = replyEntryFor(sessionId);
    if (entry && entry.hasText) {
      // The replies read above may already have delivered this exact content. Only replace the
      // open detail when the visible reply actually changed.
      maybeUpdateOpenReply(entry);
    } else if (sendFallback) {
      sendMessageDetail(sessionId, nameFor(sessionId),
        entry && entry.status ? entry.status : 'No reply', noReplyMessage(sessionId), 'reply');
    }
  }).catch(function (error) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    state.errors.reply = errorCode(error);
    if (sendFallback && state.detailSession === sessionId && state.detailKind !== 'question') {
      sendMessageDetail(sessionId, nameFor(sessionId), 'Reply unavailable',
        shortErrorText(error), 'reply');
    }
  });
}

function refreshReplyForDetail(sessionId) {
  var waiting = waitingText(sessionId);
  if (waiting) {
    sendMessageDetail(sessionId, nameFor(sessionId), activeFor(sessionId).status, waiting);
    return;
  }

  var entry = replyEntryFor(sessionId);
  var focusedSession = !!(entry && (entry.isDefault ||
    (state.reply && state.reply.sessionId === sessionId)));
  if (entry && entry.hasText) {
    // Show the cached reply immediately, then replace it when a fresh source read arrives.
    sendReplyDetail(sessionId);
  } else {
    sendMessageDetail(sessionId, nameFor(sessionId), 'Loading', 'Fetching the latest reply...',
      'reply');
  }

  // The replies subscription only refreshes every 60 seconds. Never trust the cached entry alone:
  // a session that just finished a reply would otherwise keep showing the app-open snapshot.
  var replyRevision = state.replyRevision;
  var runtimeEpoch = state.runtimeEpoch;
  readSourceOnce('opencode', 'replies', { maxAgeMs: 0 }).then(function (envelope) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    onReplies(envelope, replyRevision);
    if (state.detailSession !== sessionId || state.detailKind !== 'reply') return;
    var fresh = replyEntryFor(sessionId);
    var focused = !!(fresh && (fresh.isDefault ||
      (state.reply && state.reply.sessionId === sessionId)));
    if (fresh && fresh.hasText) {
      maybeUpdateOpenReply(fresh);
      if (focused) refreshFocusedReply(sessionId, false);
    } else if (fresh && fresh.status === 'Reply unavailable') {
      sendMessageDetail(sessionId, nameFor(sessionId), fresh.status, noReplyMessage(sessionId), 'reply');
    } else if (focused) {
      refreshFocusedReply(sessionId, true);
    } else if (!entry || !entry.hasText) {
      if (fresh) {
        sendMessageDetail(sessionId, nameFor(sessionId), fresh.status || 'No reply',
          noReplyMessage(sessionId), 'reply');
      } else {
        sendMessageDetail(sessionId, nameFor(sessionId), 'No reply',
          noReplyMessage(sessionId), 'reply');
      }
    }
  }).catch(function (error) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    state.errors.replies = errorCode(error);
    // Keep a cached reply visible when only the refresh failed.
    if ((!entry || !entry.hasText) && state.detailSession === sessionId &&
        state.detailKind === 'reply') {
      sendMessageDetail(sessionId, nameFor(sessionId), 'Replies unavailable',
        shortErrorText(error), 'reply');
    }
  });
}

// ---------------------------------------------------------------- detail questions

function detailConditionsMet(when, answers) {
  if (!when) return true;
  if (!Array.isArray(when)) return false;
  for (var i = 0; i < when.length; i++) {
    var condition = when[i];
    if (!condition || typeof condition.key !== 'string') return false;
    if (!Object.prototype.hasOwnProperty.call(answers, condition.key)) return false;
    var value = answers[condition.key];
    if (condition.op === 'eq' ? value !== condition.value : value === condition.value) return false;
  }
  return true;
}

function answerableFieldKind(field) {
  if (!field || typeof field !== 'object' || field.hidden) return null;
  if (field.type === 'external') return null;
  if (field.type === 'boolean') return 'bool';
  if (field.type === 'multiselect') {
    return Array.isArray(field.options) ? 'multi' : null;
  }
  if (field.type === 'string' && Array.isArray(field.options) && field.options.length > 0) {
    return 'single';
  }
  return null;
}

function multiSelected(flow, key) {
  if (!flow.multi[key]) flow.multi[key] = {};
  return flow.multi[key];
}

function selectedValues(flow, key) {
  var selected = multiSelected(flow, key);
  return Object.keys(selected).filter(function (value) { return selected[value]; });
}

function promptChoices(flow) {
  var field = flow.field;
  var choices = [];
  if (!field) return choices;

  if (field.type === 'boolean') {
    choices.push({ label: 'Yes', value: true });
    choices.push({ label: 'No', value: false });
  } else if (field.type === 'multiselect') {
    var selected = multiSelected(flow, field.key);
    (field.options || []).forEach(function (option) {
      choices.push({
        label: typeof option.label === 'string' ? option.label : option.value,
        value: option.value,
        description: typeof option.description === 'string' ? option.description : '',
        selected: !!selected[option.value]
      });
    });
    choices.push({ label: 'Done', value: '__done__', done: true });
  } else {
    (field.options || []).forEach(function (option) {
      choices.push({
        label: typeof option.label === 'string' ? option.label : option.value,
        value: option.value,
        description: typeof option.description === 'string' ? option.description : ''
      });
    });
  }
  return choices;
}

function sendQuestionPrompt(notice) {
  var flow = state.flow;
  if (!flow || !flow.field) return;
  var field = flow.field;
  var choices = promptChoices(flow);
  flow.choices = choices;

  var fieldTitle = typeof field.title === 'string' && field.title ? field.title : field.key;
  var noticeText = notice || flow.overrideNotice || '';
  flow.overrideNotice = '';
  var description = typeof field.description === 'string' ? field.description : '';
  var descriptionChunks = unicodeChunks(description, 120, 120);

  state.detailKind = 'question';
  var messages = [{
    detail_kind: 2,
    session_id: flow.sessionId,
    question_title: String(flow.form.title).slice(0, 80),
    question_field: String(fieldTitle).slice(0, 48),
    question_notice: String(noticeText).slice(0, 32),
    question_description_count: descriptionChunks.length,
    question_count: choices.length,
    question_multi: field.type === 'multiselect' ? 1 : 0
  }];
  descriptionChunks.forEach(function (chunk, index) {
    messages.push({
      session_id: flow.sessionId,
      question_description_index: index,
      question_description_chunk: chunk
    });
  });
  choices.forEach(function (choice, index) {
    messages.push({
      session_id: flow.sessionId,
      choice_index: index,
      choice_label: String(choice.label).slice(0, 54),
      choice_flags: (choice.selected ? 1 : 0) | (choice.done ? 2 : 0)
    });
  });
  messages.push({ session_id: flow.sessionId, question_end: 1, question_count: choices.length });
  if (messages.length > MAX_SEND_QUEUE || !messages.every(frameFitsInbox)) {
    state.flow = null;
    sendMessageDetail(flow.sessionId, flow.form.title, 'Desktop only',
      'This question is too large for the watch. Answer it in OpenCode.');
    return;
  }
  state.pendingReplyFailure = null;
  enqueueDetailFrames(messages, { question: true, sessionId: flow.sessionId, title: flow.form.title });
}

function advanceFlow(userAnswered) {
  var flow = state.flow;
  if (!flow) return;

  while (flow.fieldIndex < flow.form.fields.length) {
    var field = flow.form.fields[flow.fieldIndex];
    if (!field || typeof field !== 'object') {
      flow.fieldIndex++;
      continue;
    }
    if (field.hidden) {
      flow.fieldIndex++;
      continue;
    }
    if (!detailConditionsMet(field.when, flow.answers)) {
      flow.fieldIndex++;
      continue;
    }
    var kind = answerableFieldKind(field);
    if (!kind) {
      if (field.required) {
        state.flow = null;
        sendMessageDetail(flow.sessionId, flow.form.title, 'Desktop only',
          'This question needs a free-form answer, so it can only be answered in OpenCode.');
        return;
      }
      flow.fieldIndex++;
      continue;
    }
    if ((kind === 'multi' && field.options.length >= MAX_CHOICES) ||
        (kind === 'single' && field.options.length > MAX_CHOICES)) {
      state.flow = null;
      sendMessageDetail(flow.sessionId, flow.form.title, 'Desktop only',
        'Too many choices for the watch. Answer this question in OpenCode.');
      return;
    }
    flow.field = field;
    sendQuestionPrompt();
    return;
  }

  if (userAnswered) {
    submitFlow();
  } else {
    state.flow = null;
    sendMessageDetail(flow.sessionId, flow.form.title, 'Desktop only',
      'This question has no watch choices. Answer it in OpenCode.');
  }
}

function submitFlow() {
  var flow = state.flow;
  if (!flow) return;
  state.flow = null;
  state.actionPending = true;
  var sessionId = flow.sessionId;
  // A close/reopen changes the detail generation; an old answer receipt must not reappear.
  var detailGeneration = state.detailGeneration;
  var formId = flow.form.formId;
  var answer = flow.answers;

  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'answer_question',
      args: { session_id: sessionId, form_id: formId, answer: answer }
    });
  }).then(function (result) {
    state.actionPending = false;
    clearAttentionFor(sessionId);
    if (state.questions[sessionId]) {
      state.questions[sessionId] = state.questions[sessionId].filter(function (form) {
        return form.formId !== formId;
      });
      if (state.questions[sessionId].length === 0) delete state.questions[sessionId];
    }
    var text = result && typeof result.text === 'string' && result.text ? result.text : 'OpenCode accepted the answer.';
    if (text.length > 220) text = text.slice(0, 220);
    if (state.detailSession === sessionId && state.detailGeneration === detailGeneration) {
      enqueueScopedReceipt({ result_ok: 1, result_text: text, session_id: sessionId },
        sessionId, detailGeneration);
    }
    rebuild(true);
  }).catch(function (error) {
    state.actionPending = false;
    if (state.detailSession === sessionId && state.detailGeneration === detailGeneration) {
      enqueueScopedReceipt({ result_ok: 0, result_text: shortErrorText(error), session_id: sessionId },
        sessionId, detailGeneration);
    }
    rebuild();
  });
}

function decidePermission(sessionId, requestId, choice) {
  if (state.detailSession !== sessionId) return;
  var detailGeneration = state.detailGeneration;
  var key = JSON.stringify([sessionId, requestId]);
  if (state.detailKind !== 'permission' || requestId !== state.displayedPermission ||
      (choice !== 0 && choice !== 1) || state.permissionPending[key]) {
    enqueueScopedReceipt({ result_ok: 0, result_text: state.permissionPending[key] ?
      'Decision already pending. Check OpenCode.' : 'Invalid permission decision. Reopen the request.',
      session_id: sessionId }, sessionId, detailGeneration);
    return;
  }
  var decision = choice === 1 ? 'reject' : 'once';
  state.displayedPermission = '';
  state.permissionPending[key] = true;
  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'approve_permission',
      args: {
        session_id: sessionId,
        request_id: requestId,
        decision: decision === 'reject' ? 'reject' : 'once'
      }
    });
  }).then(function (result) {
    delete state.permissionPending[key];
    if (state.permissions[sessionId]) {
      state.permissions[sessionId] = state.permissions[sessionId].filter(function (entry) {
        return entry.requestId !== requestId;
      });
      if (!state.permissions[sessionId].length) delete state.permissions[sessionId];
    }
    var status = state.chatStatus[sessionId];
    if (status) {
      status.permissionCount = Math.max(0, status.permissionCount - 1);
      recomputeChatStatus(status);
    }
    var text = result && typeof result.text === 'string' && result.text ? result.text :
      (decision === 'reject' ? 'Permission rejected.' : 'Permission approved.');
    if (text.length > 220) text = text.slice(0, 220);
    if (state.detailSession === sessionId && state.detailGeneration === detailGeneration) {
      enqueueScopedReceipt({ result_ok: 1, result_text: text, session_id: sessionId },
        sessionId, detailGeneration);
    }
    rebuild(true);
  }).catch(function (error) {
    delete state.permissionPending[key];
    if (state.detailSession === sessionId && state.detailGeneration === detailGeneration) {
      enqueueScopedReceipt({ result_ok: 0, result_text: sendErrorText(error), session_id: sessionId },
        sessionId, detailGeneration);
    }
    rebuild();
  });
}

function markSessionRead(sessionId, messageId) {
  if (messageId) markReplyViewed(sessionId, messageId);
  clearUnviewed(sessionId);
  var fresh = state.chatStatus[sessionId];
  if (fresh && (!messageId || fresh.messageId === messageId)) {
    fresh.unread = false;
    recomputeChatStatus(fresh);
  }
}

var autoPending = 0;
var autoFlushTimer = null;
var autoChanged = false;

function flushAutoReads() {
  if (autoFlushTimer !== null) clearTimeout(autoFlushTimer);
  autoFlushTimer = null;
  if (!autoChanged) return;
  autoChanged = false;
  rebuild();
}

function autoMarkRead(sessionId, messageId) {
  var key = 'auto|' + sessionId + '|' + (messageId || '');
  if (state.markReadInFlight[key] || state.markReadDone[key]) return;
  state.markReadInFlight[key] = true;
  autoPending++;
  var args = { session_id: sessionId };
  if (messageId) args.message_id = messageId;
  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'mark_chat_read',
      args: args
    });
  }).then(function () {
    state.markReadDone[key] = true;
    var doneKeys = Object.keys(state.markReadDone);
    if (doneKeys.length > 100) delete state.markReadDone[doneKeys[0]];
    markSessionRead(sessionId, messageId);
    autoChanged = true;
  }).catch(function (error) {
    log('auto mark read failed: ' + errorCode(error));
  }).then(function () {
    delete state.markReadInFlight[key];
    autoPending--;
    if (!autoPending) flushAutoReads();
    else if (autoChanged && autoFlushTimer === null) autoFlushTimer = setTimeout(flushAutoReads, 500);
  });
}

function maybeAutoMarkRead() {
  if (state.autoReadChecked) return;
  if (state.markReadAfterSec <= 0) {
    state.autoReadChecked = true;
    return;
  }
  if (!Object.keys(state.chatStatus).length && !Object.keys(state.unviewed).length) return;
  state.autoReadChecked = true;
  var now = Math.floor(Date.now() / 1000);
  var ids = {};
  Object.keys(state.chatStatus).forEach(function (id) { ids[id] = true; });
  Object.keys(state.unviewed).forEach(function (id) { ids[id] = true; });
  Object.keys(ids).forEach(function (sessionId) {
    var status = state.chatStatus[sessionId];
    var updated = 0;
    var messageId = '';
    var unread = false;
    if (status) {
      if (!status.unread) return;
      if (status.permissionCount > 0 || status.questionCount > 0) return;
      if (status.reason === 'Permission' || status.reason === 'Question') return;
      updated = status.updated;
      messageId = status.messageId || '';
      unread = true;
    } else {
      if (!state.unviewed[sessionId]) return;
      var known = state.known[sessionId];
      updated = known && known.updated ? known.updated : 0;
      unread = true;
    }
    if (!unread || !updated) return;
    if (state.questions[sessionId] && state.questions[sessionId].length) return;
    if (state.permissions[sessionId] && state.permissions[sessionId].length) return;
    if (now - updated < state.markReadAfterSec) return;
    autoMarkRead(sessionId, messageId);
  });
}

function markChatRead(sessionId, messageId) {
  if (!sessionId || !messageId) return;
  var entry = replyEntryFor(sessionId);
  if (!entry || entry.messageId !== messageId || !entry.complete) return;
  var key = sessionId + '|' + messageId;
  if (state.markReadInFlight[key] || state.markReadDone[key]) return;
  state.markReadInFlight[key] = true;

  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'mark_chat_read',
      args: { session_id: sessionId, message_id: messageId }
    });
  }).then(function () {
    state.markReadInFlight[key] = false;
    state.markReadDone[key] = true;
    var doneKeys = Object.keys(state.markReadDone);
    if (doneKeys.length > 100) delete state.markReadDone[doneKeys[0]];
    markSessionRead(sessionId, messageId);
    rebuild();
  }).catch(function (error) {
    state.markReadInFlight[key] = false;
    log('mark read failed: ' + errorCode(error));
  });
}

// Clear a completed session from the list without opening it. The phone passes the message ID
// from the plugin's chat status when it has one, so the plugin marks the completed reply the user
// saw rather than whichever reply happened to be latest at action time.
function clearChatRead(sessionId) {
  if (!sessionId) return;
  var status = state.chatStatus[sessionId];
  var messageId = status && status.messageId ? status.messageId : '';
  var key = 'list|' + sessionId;
  if (state.clearInFlight[key]) return;
  state.clearInFlight[key] = true;

  var args = { session_id: sessionId };
  if (messageId) args.message_id = messageId;

  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'mark_chat_read',
      args: args
    });
  }).then(function () {
    state.clearInFlight[key] = false;
    markSessionRead(sessionId, messageId);
    enqueue({ clear_ok: 1, clear_text: 'Cleared', session_id: sessionId });
    rebuild(true);
  }).catch(function (error) {
    state.clearInFlight[key] = false;
    enqueue({ clear_ok: 0, clear_text: shortErrorText(error), session_id: sessionId });
    rebuild(true);
  });
}

function startQuestion(sessionId) {
  var forms = state.questions[sessionId];
  if (!forms || forms.length === 0) return false;
  var form = forms[0];

  state.detailKind = 'question';
  if (!form.answerable) {
    sendMessageDetail(sessionId, form.title, 'Desktop only',
      'This question has to be answered in OpenCode on the phone or computer.');
    return true;
  }

  state.flow = {
    sessionId: sessionId,
    form: form,
    answers: {},
    fieldIndex: 0,
    field: null,
    multi: {},
    choices: [],
    overrideNotice: ''
  };
  state.lastReplyKey = '';
  advanceFlow();
  return true;
}

function sendChoiceDetail(sessionId, index) {
  var flow = state.flow;
  var choice = flow && flow.sessionId === sessionId && index >= 0 ? flow.choices[index] : null;
  var description = choice && typeof choice.description === 'string' ? choice.description : '';
  var label = choice && typeof choice.label === 'string' ? choice.label : '';
  var descriptionChunks = unicodeChunks(description, 200, 200);
  var labelChunks = unicodeChunks(label, 120, 120);
  enqueue({
    choice_detail: 1,
    session_id: sessionId,
    choice_index: index,
    choice_label: labelChunks.length ? labelChunks[0] : '',
    choice_description: descriptionChunks.length ? descriptionChunks[0] : ''
  });
}

function selectChoice(index) {
  var flow = state.flow;
  if (!flow || !flow.field || state.actionPending) {
    if (!state.actionPending) {
      enqueue({ result_ok: 0, result_text: 'This question is no longer available.', session_id: state.detailSession });
    }
    return;
  }
  if (index < 0 || index >= flow.choices.length) {
    enqueue({ result_ok: 0, result_text: 'That choice is no longer available.', session_id: flow.sessionId });
    return;
  }
  var choice = flow.choices[index];
  var field = flow.field;

  if (field.type === 'multiselect') {
    if (choice.done) {
      var selected = selectedValues(flow, field.key);
      if (field.minItems !== undefined && selected.length < field.minItems) {
        flow.overrideNotice = 'Select at least ' + field.minItems;
        sendQuestionPrompt();
        return;
      }
      if (field.maxItems !== undefined && selected.length > field.maxItems) {
        flow.overrideNotice = 'Select at most ' + field.maxItems;
        sendQuestionPrompt();
        return;
      }
      flow.answers[field.key] = selected;
      flow.fieldIndex++;
      flow.field = null;
      advanceFlow(true);
      return;
    }
    var selectedMap = multiSelected(flow, field.key);
    if (selectedMap[choice.value]) {
      delete selectedMap[choice.value];
    } else {
      if (field.maxItems !== undefined && selectedValues(flow, field.key).length >= field.maxItems) {
        flow.overrideNotice = 'Select at most ' + field.maxItems;
        sendQuestionPrompt();
        return;
      }
      selectedMap[choice.value] = true;
    }
    sendQuestionPrompt();
    return;
  }

  flow.answers[field.key] = choice.value;
  flow.fieldIndex++;
  flow.field = null;
  advanceFlow(true);
}

// ---------------------------------------------------------------- detail lifecycle

function openDetail(sessionId) {
  state.permissionFrame = null;
  state.displayedPermission = '';
  state.detailGeneration += 1;
  state.pendingReplyFailure = null;
  state.detailSession = sessionId;
  state.detailKind = '';
  state.lastReplyKey = '';
  state.lastReplyGroup = null;
  state.flow = null;
  state.actionPending = false;
  dropQueuedDetail();
  clearAttentionFor(sessionId);
  rebuild();
}

function continueQuestionOrReply(sessionId) {
  if (state.detailSession !== sessionId) return;
  if (startQuestion(sessionId)) return;

  var status = state.chatStatus[sessionId];
  var active = activeFor(sessionId);
  var questionLikely = (status && (status.questionCount > 0 || status.reason === 'Question')) ||
                       (active && active.status.indexOf('input') !== -1);
  if (!questionLikely) {
    refreshReplyForDetail(sessionId);
    return;
  }

  // Chat status or the active map can say "Waiting for input" before the question source
  // has polled. Read that source once before falling back to the reply view.
  var runtimeEpoch = state.runtimeEpoch;
  readSourceOnce('opencode', 'question').then(function (envelope) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    onQuestions(envelope);
    if (state.detailSession === sessionId && !state.flow && !startQuestion(sessionId)) {
      refreshReplyForDetail(sessionId);
    }
  }).catch(function (error) {
    if (runtimeEpoch !== state.runtimeEpoch) return;
    state.errors.question = errorCode(error);
    if (state.detailSession === sessionId && !state.flow) {
      refreshReplyForDetail(sessionId);
    }
  });
}

function handleDetailRequest(sessionId) {
  if (!sessionId) return;
  openDetail(sessionId);
  if (state.installed === false) {
    sendMessageDetail(sessionId, nameFor(sessionId), 'Plugin missing',
      'Install and configure the OpenCode Pebble plugin, then open this app again.');
    return;
  }

  var status = state.chatStatus[sessionId];
  var active = activeFor(sessionId);
  var permissionLikely = !!(
    (status && (status.permissionCount > 0 || status.reason === 'Permission')) ||
    (active && active.status.indexOf('approval') !== -1)
  );

  if (permissionLikely) {
    refreshPermissionsForDetail(sessionId, function (error) {
      if (state.detailSession !== sessionId) return;
      if (error) {
        sendMessageDetail(sessionId, nameFor(sessionId), 'Permission',
          'Could not load the permission request. Open OpenCode on the phone or computer.');
        return;
      }
      if (startPermission(sessionId)) return;
      continueQuestionOrReply(sessionId);
    });
    return;
  }

  continueQuestionOrReply(sessionId);
}

// ---------------------------------------------------------------- subscriptions

function isRetiredError(error) {
  var code = errorCode(error);
  if (code === 'PLUGIN_RETIRED') return true;
  var message = error && typeof error.message === 'string' ? error.message : '';
  return /updated or removed|subscribe again|retired/i.test(message);
}

function hasRetiredSources() {
  for (var key in state.retiredSources) {
    if (Object.prototype.hasOwnProperty.call(state.retiredSources, key)) return true;
  }
  return false;
}

function clearRetiredSource(key) {
  if (!state.retiredSources[key]) return;
  delete state.retiredSources[key];
  if (!hasRetiredSources()) cancelResubscribe();
}

function cancelResubscribe() {
  if (state.resubscribeTimer) {
    clearTimeout(state.resubscribeTimer);
    state.resubscribeTimer = null;
  }
  state.resubscribeAttempts = 0;
  state.retiredSources = Object.create(null);
}

function scheduleResubscribe() {
  if (!state.installed || state.pollRateSec > 0 || state.resubscribeTimer) return;
  var delay = Math.min(30000, 3000 * Math.pow(2, state.resubscribeAttempts));
  state.resubscribeAttempts += 1;
  log('plugin source retired; resubscribing in ' + delay + ' ms');
  state.resubscribeTimer = setTimeout(function () {
    state.resubscribeTimer = null;
    if (!state.installed || state.pollRateSec > 0) return;
    stopSubscriptions();
    startSubscriptions();
  }, delay);
}

function stopSubscriptions() {
  state.subscriptionGeneration += 1;
  if (state.cancelSubscriptionStartup) state.cancelSubscriptionStartup();
  state.subscriptions.forEach(function (subscription) {
    try {
      if (subscription && typeof subscription.unsubscribe === 'function') subscription.unsubscribe();
    } catch (e) {
      log('unsubscribe failed: ' + e);
    }
  });
  state.subscriptions = [];
  state.subscribed = false;
}

function stopPolling() {
  state.pollGeneration += 1;
  if (state.cancelPollStartup) state.cancelPollStartup();
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  cancelActivityTimer();
  state.polling = false;
}

// The launch read is optional. Older watchapp PKJS builds do not expose Pebble.readSource, so
// their first active_session subscription is the immediate launch request instead.
function startLaunchActiveRead() {
  if (state.launchActiveStarted || state.pollRateSec > 0 ||
      typeof Pebble.readSource !== 'function') return;
  state.launchActiveStarted = true;
  requestActiveSession({ startup: true });
}

function startRuntime() {
  if (state.runtimeStarted || !state.installed) return;
  state.runtimeStarted = true;
  if (state.pollRateSec <= 0) startLaunchActiveRead();
  applyPollingMode();
}

// A ready transition that loses the plugin, or switches to a different plugin UUID, must
// leave nothing from the old runtime able to publish or reschedule.
function stopRuntime() {
  // Only a runtime stop advances this epoch. Normal cadence changes keep it stable so native
  // reads can be reused without letting a stopped runtime leak into the next one.
  state.runtimeEpoch += 1;
  stopSubscriptions();
  stopPolling();
  cancelResubscribe();
  resetSourceReads(true);
  state.runtimeStarted = false;
  state.schedulingApplied = false;
  state.launchActiveStarted = false;
  state.startupActiveGeneration = -1;
  state.startupActiveValidUntil = null;
  state.startupActiveSettler = null;
  state.activeSubscriptionGeneration = -1;
  state.activeSubscriptionValidUntil = null;
  state.retiredSources = Object.create(null);
}

function activeReadIsCurrent(generation, manual, runtimeEpoch) {
  if (runtimeEpoch !== state.runtimeEpoch) return false;
  if (manual) {
    return state.pollRateSec > 0 && generation === state.pollGeneration &&
      !!state.installed;
  }
  return state.pollRateSec <= 0 && generation === state.subscriptionGeneration &&
    state.subscribed && !!state.installed;
}

// A startup read keeps its original strict arbitration. An explicit refresh is allowed to
// replace a subscription snapshot that arrived before it, but only when no newer live
// snapshot landed while the read was in flight. A comparable older timestamp always loses.
function activeSnapshotWins(envelope, generation, startup, startRevision) {
  var validUntil = sourceValidUntilMs(envelope);
  if (state.activeSubscriptionGeneration !== generation) return true;
  var subscriptionValidUntil = state.activeSubscriptionValidUntil;
  if (startup) {
    return validUntil !== null && subscriptionValidUntil !== null &&
      validUntil > subscriptionValidUntil;
  }
  if (validUntil === null || subscriptionValidUntil === null) {
    // With either side missing a timestamp, only an unchanged revision proves no live
    // update was accepted while the explicit read was in flight.
    return state.activeSubscriptionRevision === startRevision;
  }
  return validUntil > subscriptionValidUntil;
}

// One active physical read serves startup, explicit refreshes, and the manual activity timer.
// Callers join the same promise so repeated req 1 hellos cannot publish the same snapshot
// more than once.
function ensureActiveRead(options) {
  if (!state.installed) return Promise.resolve(null);
  var manual = state.pollRateSec > 0;
  var generation = manual ? state.pollGeneration : state.subscriptionGeneration;
  var runtimeEpoch = state.runtimeEpoch;
  var existing = state.activeRead;
  if (existing && existing.manual === manual && existing.generation === generation &&
      existing.runtimeEpoch === runtimeEpoch) {
    return existing.promise;
  }
  var startup = !!(options && options.startup);
  var explicit = !!(options && options.explicit);
  var entry = {
    manual: manual,
    generation: generation,
    runtimeEpoch: runtimeEpoch,
    startup: startup,
    explicit: explicit,
    subscriptionRevision: state.activeSubscriptionRevision,
    promise: null
  };
  state.activeRead = entry;
  var handled = readSourceOnce('opencode', 'active_session',
    { maxAgeMs: 0, cancellable: true }).then(function (envelope) {
    if (!activeReadIsCurrent(generation, manual, runtimeEpoch)) return;
    // A missing or malformed success is not a legitimate empty snapshot; keep the last known
    // running state instead of fabricating an empty list.
    if (!envelope || !Array.isArray(envelope.instances)) {
      if (manual && !explicit) {
        state.errors.active = 'INVALID_RESPONSE';
        log('active_session activity returned an invalid snapshot');
        rebuild();
      }
      return;
    }
    if (!manual && !activeSnapshotWins(envelope, generation, startup,
        entry.subscriptionRevision)) return;
    state.errors.active = null;
    if (!manual) {
      state.startupActiveGeneration = generation;
      state.startupActiveValidUntil = sourceValidUntilMs(envelope);
    }
    onActive(envelope);
    if (!manual && startup && state.startupActiveSettler &&
        state.startupActiveGeneration === generation) {
      state.startupActiveSettler();
    }
  }, function (error) {
    if (!activeReadIsCurrent(generation, manual, runtimeEpoch)) return;
    if (manual && !explicit) {
      state.errors.active = errorCode(error);
      log('active_session activity error: ' + errorCode(error));
      rebuild();
    }
  });
  entry.promise = handled.then(function () {
    if (state.activeRead === entry) state.activeRead = null;
  }, function () {
    if (state.activeRead === entry) state.activeRead = null;
  });
  return entry.promise;
}

// One refresh path serves both scheduling modes. Subscription mode arbitrates against the
// latest live snapshot; manual mode hands the read to the independent activity timer so a
// slow chat_status cycle cannot delay the next running-session refresh.
function requestActiveSession(options) {
  if (!state.installed) return Promise.resolve(null);
  if (state.pollRateSec > 0) return pollActivity(state.pollGeneration, options);
  return ensureActiveRead(options);
}

function cancelActivityTimer() {
  if (!state.activityTimer) return;
  clearTimeout(state.activityTimer);
  state.activityTimer = null;
}

function scheduleActivityPoll(generation) {
  if (state.pollGeneration !== generation || state.pollRateSec <= 0 || !state.installed) return;
  // Keep the first accepted plan. An explicit refresh must not move an already scheduled tick.
  if (state.activityTimer) return;
  state.activityTimer = setTimeout(function () {
    state.activityTimer = null;
    if (state.pollGeneration !== generation || state.pollRateSec <= 0 || !state.installed) {
      return;
    }
    // Arm the next fixed tick before any read work, so slow reads cannot shift the cadence.
    scheduleActivityPoll(generation);
    // A read already in flight publishes its own result. This tick skips rather than queueing
    // another request behind it.
    if (state.activeRead) return;
    pollActivity(generation);
  }, state.pollRateSec * 1000);
}

function startActivityPolling() {
  if (state.pollRateSec <= 0 || !state.installed) return;
  scheduleActivityPoll(state.pollGeneration);
}

// Manual active reads run on the fixed activity cadence. Explicit refreshes use the same
// single-read manager but leave the periodic timer alone.
function pollActivity(generation, options) {
  if (state.pollGeneration !== generation || state.pollRateSec <= 0 || !state.installed) {
    return Promise.resolve(null);
  }
  return ensureActiveRead(options);
}

function acceptActiveSubscription(envelope, generation) {
  var validUntil = sourceValidUntilMs(envelope);
  // A subscription snapshot produced before an already applied launch read is stale. Only a
  // comparable finite timestamp can prove that; otherwise preserve normal subscription behavior.
  if (state.startupActiveGeneration === generation &&
      state.startupActiveValidUntil !== null && validUntil !== null &&
      validUntil < state.startupActiveValidUntil) return false;
  // A live source must not move backward in time. Reject before advancing the revision so a
  // stale snapshot cannot invalidate an explicit read that is already in flight.
  if (state.activeSubscriptionGeneration === generation &&
      state.activeSubscriptionValidUntil !== null && validUntil !== null &&
      validUntil < state.activeSubscriptionValidUntil) return false;
  state.activeSubscriptionGeneration = generation;
  state.activeSubscriptionValidUntil = validUntil;
  // Explicit no-timestamp refreshes use this revision to detect a live update during the read.
  state.activeSubscriptionRevision += 1;
  if (state.startupActiveGeneration === generation) {
    state.startupActiveGeneration = -1;
    state.startupActiveValidUntil = null;
  }
  return true;
}

function pollRead(category, item, key, handler, generation) {
  return readSourceOnce(category, item, { maxAgeMs: 0, cancellable: true }).then(function (envelope) {
    if (state.pollGeneration !== generation) return;
    state.errors[key] = null;
    handler(envelope);
  }).catch(function (error) {
    if (state.pollGeneration !== generation) return;
    state.errors[key] = errorCode(error);
    log(key + ' poll error: ' + errorCode(error));
  });
}

function pollDetailReads(generation) {
  var reads = [
    pollRead('opencode', 'chat_status', 'chatStatus', onChatStatus, generation),
    pollRead('opencode', 'question', 'question', onQuestions, generation)
  ];
  var replyAlertsEnabled = false;
  try {
    replyAlertsEnabled = isBundledContext() &&
      localStorage.getItem(KEY_REPLY_ALERTS_ENABLED) === '1';
  } catch (e) {
    replyAlertsEnabled = false;
  }
  if (replyAlertsEnabled &&
      (state.replyAlertsLastReadAt === 0 ||
       Date.now() - state.replyAlertsLastReadAt >= REPLY_ALERTS_MIN_INTERVAL_MS)) {
    state.replyAlertsLastReadAt = Date.now();
    reads.push(pollRead('opencode', 'replies', 'replies', onReplies, generation));
  }
  return Promise.all(reads);
}

function pollStartupGate(generation, coreReads) {
  return new Promise(function (resolve) {
    var settled = false;
    var detailsStarted = false;
    var timer = null;
    function clearTimer() {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
    }
    function finish() {
      if (settled) return;
      settled = true;
      clearTimer();
      if (state.cancelPollStartup === cancel) state.cancelPollStartup = null;
      resolve();
    }
    function openDetails() {
      if (settled || detailsStarted) return;
      detailsStarted = true;
      clearTimer();
      if (state.pollGeneration !== generation) return finish();
      pollDetailReads(generation).then(finish);
    }
    function cancel() { finish(); }
    state.cancelPollStartup = cancel;
    timer = setTimeout(openDetails, STARTUP_DETAIL_FALLBACK_MS);
    Promise.all(coreReads).then(openDetails);
  });
}

function schedulePoll(generation) {
  if (state.pollGeneration !== generation || state.pollRateSec <= 0 || !state.installed) return;
  state.pollTimer = setTimeout(function () {
    state.pollTimer = null;
    pollSources(false);
  }, state.pollRateSec * 1000);
}

function pollSources(firstStage) {
  if (state.pollRateSec <= 0 || !state.installed || state.polling) return;
  var generation = state.pollGeneration;
  state.polling = true;
  var activeRead = firstStage ? ensureActiveRead({ startup: true }) : null;
  var coreReads = firstStage ? [
    activeRead,
    pollRead('agent', 'configured', 'configured', onConfigured, generation),
    pollRead('agent', 'chats', 'chats', onChats, generation)
  ] : [
    pollRead('agent', 'configured', 'configured', onConfigured, generation),
    pollRead('agent', 'chats', 'chats', onChats, generation)
  ];
  var detailReads = firstStage ?
    pollStartupGate(generation, [activeRead, coreReads[2]]) : pollDetailReads(generation);
  Promise.all(coreReads.concat([detailReads])).then(function () {
    if (state.pollGeneration !== generation) return;
    state.polling = false;
    // A regular poll that changes nothing stays silent. A bounded heartbeat still sends a full
    // list so a watch that dropped a frame recovers without waiting for the next real change.
    if (state.lastListForceAt === null ||
        Date.now() - state.lastListForceAt >= POLL_FULL_RESYNC_MS) {
      rebuild(true);
    } else {
      rebuild();
    }
    schedulePoll(generation);
  });
}

function applyPollingMode() {
  // The first application follows the startup launch read. Later mode or cadence changes
  // start a new read generation so an old in-flight snapshot cannot feed the new mode.
  if (state.runtimeStarted) {
    if (state.schedulingApplied) resetSourceReads(false);
    state.schedulingApplied = true;
  }
  if (state.pollRateSec > 0) {
    cancelResubscribe();
    stopSubscriptions();
    stopPolling();
    if (state.installed) {
      pollSources(true);
      startActivityPolling();
    }
  } else {
    stopPolling();
    cancelResubscribe();
    if (state.installed) startSubscriptions();
  }
  rebuild(true);
}

function settingsObject() {
  return {
    poll_rate: state.pollRateSec,
    only_action: state.onlyAction ? 1 : 0,
    subagents: state.subagentsMode,
    mark_read_after: state.markReadAfterSec,
    canned_replies: state.cannedReplies.slice()
  };
}

function hasWatchSettings(options) {
  return !!(options && typeof options === 'object' && !Array.isArray(options) &&
    (options.poll_rate !== undefined || options.only_action !== undefined ||
     options.mark_read_after !== undefined || options.canned_replies !== undefined ||
     options.subagents !== undefined));
}

function applySettingsRecord(saved) {
  var rateChanged = false;
  var filterChanged = false;
  var markChanged = false;
  rateChanged = saved.poll_rate !== state.pollRateSec;
  filterChanged = saved.only_action !== (state.onlyAction ? 1 : 0) ||
    saved.subagents !== state.subagentsMode;
  markChanged = saved.mark_read_after !== state.markReadAfterSec;
  state.pollRateSec = saved.poll_rate;
  state.onlyAction = !!saved.only_action;
  state.subagentsMode = saved.subagents;
  state.markReadAfterSec = saved.mark_read_after;
  state.cannedReplies = saved.canned_replies.slice();
  if (markChanged) state.autoReadChecked = false;
  if (rateChanged) applyPollingMode();
  if (filterChanged) rebuild(true);
  if (markChanged) maybeAutoMarkRead();
  return saved;
}

function applySettings(options) {
  if (!hasWatchSettings(options)) return null;
  var saved;
  try {
    saved = WatchSettings.save(localStorage, options);
  } catch (error) {
    log('watch settings save failed');
    return false;
  }
  return applySettingsRecord(saved);
}

function reloadWatchSettings() {
  var saved;
  try {
    saved = WatchSettings.read(localStorage);
  } catch (error) {
    return false;
  }
  return applySettingsRecord(saved);
}

function subscribeSource(category, item, key, onData, generation, settled, options) {
  try {
    var config = {
      plugin: activePluginUuid,
      category: category,
      item: item,
      onData: function (envelope) {
        if (state.subscriptionGeneration !== generation || !state.subscribed) return;
        state.errors[key] = null;
        // A healthy source clears its own retirement only. Data from an unrelated source
        // must not cancel the reconnect that a retired source still needs.
        clearRetiredSource(key);
        onData(envelope);
        if (settled) settled();
      },
      onError: function (error) {
        if (state.subscriptionGeneration !== generation || !state.subscribed) return;
        state.errors[key] = errorCode(error);
        log(key + ' error: ' + errorCode(error) + ' ' + (error && error.message ? error.message : ''));
        if (isRetiredError(error)) {
          state.retiredSources[key] = true;
          scheduleResubscribe();
        }
        rebuild();
        if (settled) settled();
      }
    };
    if (options && options.maxStalenessMs !== undefined) {
      config.maxStalenessMs = options.maxStalenessMs;
    }
    state.subscriptions.push(Pebble.subscribeToSource(config));
  } catch (e) {
    if (state.subscriptionGeneration !== generation) return;
    state.errors[key] = errorCode(e);
    log(key + ' subscribe threw: ' + e);
    if (settled) settled();
  }
}

function startSubscriptions() {
  if (state.subscribed) return;
  state.subscribed = true;
  state.retiredSources = Object.create(null);
  var generation = state.subscriptionGeneration;
  var opened = false;
  var coreSettled = {};
  var timer = null;
  function clearStartupTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (state.cancelSubscriptionStartup === cancel) state.cancelSubscriptionStartup = null;
  }
  function openDetails() {
    if (opened || state.subscriptionGeneration !== generation ||
        state.pollRateSec > 0 || !state.subscribed) return;
    opened = true;
    if (state.startupActiveSettler) state.startupActiveSettler = null;
    clearStartupTimer();
    subscribeSource('opencode', 'chat_status', 'chatStatus', onChatStatus, generation);
    subscribeSource('opencode', 'question', 'question', onQuestions, generation);
    subscribeSource('opencode', 'replies', 'replies', onReplies, generation);
    subscribeSource('opencode', 'reply', 'reply', function (envelope) {
      applyReply(envelope, false);
      rebuild();
    }, generation);
  }
  function cancel() { clearStartupTimer(); }
  function settleCore(key) {
    if (opened || state.subscriptionGeneration !== generation) return;
    coreSettled[key] = true;
    if (coreSettled.chats && coreSettled.active) openDetails();
  }
  state.startupActiveSettler = function () { settleCore('active'); };
  timer = setTimeout(function () {
    timer = null;
    if (state.cancelSubscriptionStartup === cancel) state.cancelSubscriptionStartup = null;
    openDetails();
  }, STARTUP_DETAIL_FALLBACK_MS);
  state.cancelSubscriptionStartup = cancel;
  subscribeSource('opencode', 'active_session', 'active', function (envelope) {
    if (!acceptActiveSubscription(envelope, generation)) return;
    onActive(envelope);
  }, generation, function () { settleCore('active'); }, { maxStalenessMs: 0 });
  subscribeSource('agent', 'configured', 'configured', onConfigured, generation);
  subscribeSource('agent', 'chats', 'chats', onChats, generation, function () { settleCore('chats'); });
}

function ensurePlugin() {
  if (state.installed) return;
  if (pluginInstalled()) {
    state.installed = true;
    startRuntime();
  }
}

function sendErrorText(error) {
  var text = error && typeof error.message === 'string' && error.message ? error.message : errorText(error);
  if (text.length > 220) text = text.slice(0, 220);
  return text;
}

function sendCannedReplies() {
  var list = state.cannedReplies.slice(0, MAX_CANNED_REPLIES);
  enqueue({ canned_begin: 1, canned_count: list.length });
  list.forEach(function (text, index) {
    enqueue({ canned_index: index, canned_text: text });
  });
  enqueue({ canned_end: 1, canned_count: list.length });
}

function sendPromptResult(ok, text, sessionId) {
  enqueue({
    send_ok: ok ? 1 : 0,
    send_result_text: text,
    session_id: sessionId
  });
}

function beginPromptUpload(payload) {
  var sessionId = payload && payload.session_id ? String(payload.session_id) : '';
  var count = Number(payload && payload.send_prompt_count);
  if (!sessionId || !isFinite(count) || count < 1 || count > 64) {
    sendPromptResult(false, 'Invalid reply upload.', sessionId);
    state.promptUpload = null;
    return;
  }
  state.promptUpload = {
    sessionId: sessionId,
    replyId: (replyEntryFor(sessionId) || {}).messageId || '',
    generation: state.detailSession === sessionId ? state.detailGeneration : null,
    delivery: Number(payload.send_delivery) === 1 ? 'steer' : 'queue',
    count: count,
    next: 0,
    text: '',
    sending: false
  };
}

function appendPromptChunk(payload) {
  var upload = state.promptUpload;
  if (!upload || upload.sending) return;
  var index = Number(payload.send_prompt_index);
  var chunk = payload.send_prompt_chunk;
  if (!isFinite(index) || typeof chunk !== 'string') return;
  if (index !== upload.next) {
    sendPromptResult(false, 'Reply upload was out of order.', upload.sessionId);
    state.promptUpload = null;
    return;
  }
  upload.text += chunk;
  upload.next += 1;
}

function finishPromptUpload() {
  var upload = state.promptUpload;
  if (!upload) return;
  if (upload.next !== upload.count || !upload.text.trim()) {
    sendPromptResult(false, 'Reply was empty or incomplete.', upload.sessionId);
    state.promptUpload = null;
    return;
  }
  if (upload.text.length > 16000) {
    sendPromptResult(false, 'Reply is too long to send.', upload.sessionId);
    state.promptUpload = null;
    return;
  }
  upload.sending = true;
  var delivery = upload.delivery;
  var sessionId = upload.sessionId;
  var generation = upload.generation;
  state.promptUpload = null;

  function resultIsLive() {
    // Preserve sends made without an open detail; only a detail that changed since the upload
    // began makes the receipt stale.
    return generation === null ||
      (state.detailSession === sessionId && state.detailGeneration === generation);
  }

  Promise.resolve().then(function () {
    return Pebble.invokeAction({
      plugin: activePluginUuid,
      action: 'send_to_agent',
      args: { message: upload.text, chat_id: sessionId, delivery: delivery }
    });
  }).then(function (result) {
    var text = result && typeof result.text === 'string' && result.text ? result.text :
      (delivery === 'steer' ? 'Message steered into OpenCode.' : 'Message queued for OpenCode.');
    if (text.length > 220) text = text.slice(0, 220);
    if (resultIsLive()) {
      enqueueScopedReceipt({ send_ok: 1, send_result_text: text, session_id: sessionId },
        sessionId, generation);
    }
    var entry = replyEntryFor(sessionId);
    var status = state.chatStatus[sessionId];
    if (((entry && entry.messageId) || '') === upload.replyId &&
        (!status || !status.messageId || status.messageId === upload.replyId)) {
      clearAttentionFor(sessionId);
      if (entry && entry.complete) markReplyViewed(sessionId, upload.replyId);
    }
    rebuild(true);
  }).catch(function (error) {
    if (resultIsLive()) {
      enqueueScopedReceipt({ send_ok: 0, send_result_text: sendErrorText(error), session_id: sessionId },
        sessionId, generation);
    }
    rebuild();
  });
}

function handleWatchMessage(payload) {
  if (!payload) return;
  // The watch advertises its reply buffer and inbox before any payload that depends on them.
  applyCapabilities(payload);
  if (payload.req) {
    var req = Number(payload.req);
    if (req === 2) {
      state.autoReadChecked = false;
      maybeAutoMarkRead();
    }
    ensurePlugin();
    // Explicit watch refresh (req 1) reads active sessions now instead of waiting for the
    // next poll. Repeated hellos (req 2) keep their startup read only.
    if (req === 1 && state.installed) requestActiveSession({ explicit: true });
    sendList(true);
  }
  if (payload.open_reply !== undefined) {
    handleOpenReply(payload.open_reply);
  }
  if (payload.canned_req) {
    sendCannedReplies();
  }
  if (payload.send_prompt_begin) {
    beginPromptUpload(payload);
  }
  if (payload.send_prompt_chunk !== undefined && payload.send_prompt_index !== undefined) {
    appendPromptChunk(payload);
  }
  if (payload.send_prompt_end) {
    finishPromptUpload();
  }
  if (payload.mark_read && payload.session_id && payload.detail_message_id) {
    markChatRead(String(payload.session_id), String(payload.detail_message_id));
  }
  if (payload.clear_completed && payload.session_id) {
    clearChatRead(String(payload.session_id));
  }
  if (payload.choice_detail_req && payload.session_id && payload.choice_index !== undefined) {
    sendChoiceDetail(String(payload.session_id), Number(payload.choice_index));
  }
  if (payload.permission_decision && payload.session_id && payload.permission_request_id) {
    decidePermission(String(payload.session_id), String(payload.permission_request_id),
      payload.permission_choice);
  }
  if (payload.detail_close && payload.session_id) {
    var closedSession = String(payload.session_id);
    // The watch is no longer on this detail. Drop frames that have not gone out yet so a
    // closed question or reply cannot arrive after the user has moved on.
    dropQueuedDetailFor(closedSession);
    if (closedSession === state.detailSession) {
      state.detailGeneration += 1;
      state.detailSession = '';
      state.detailKind = '';
      state.lastReplyKey = '';
      state.lastReplyGroup = null;
      state.flow = null;
      if (state.promptUpload &&
          state.promptUpload.sessionId === closedSession) {
        state.promptUpload = null;
      }
    }
  }
  if (payload.detail_req && payload.session_id) {
    handleDetailRequest(String(payload.session_id));
  }
  if (payload.answer_req && payload.session_id && payload.choice_index !== undefined) {
    if (String(payload.session_id) === state.detailSession) {
      selectChoice(Number(payload.choice_index));
    }
  }
}

// ---------------------------------------------------------------- start

Pebble.addEventListener('appmessage', function (event) {
  handleWatchMessage(event && event.payload);
});

Pebble.addEventListener('showConfiguration', function () {
  var html = CONFIG_PAGE
    .replace(/__OC_POLL_RATE__/g, String(state.pollRateSec))
    .replace(/__OC_ONLY_ACTION__/g, state.onlyAction ? '1' : '0')
    .replace(/__OC_SUBAGENTS__/g, state.subagentsMode)
    .replace(/__OC_MARK_READ_AFTER__/g, String(state.markReadAfterSec));
  html = html.split('__OC_CANNED_REPLIES__')
    .join(escapeHtml(state.cannedReplies.join('\n')));
  Pebble.openURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
});

Pebble.addEventListener('webviewclosed', function (event) {
  if (!event || !event.response) return;
  var options = null;
  try {
    options = JSON.parse(decodeURIComponent(event.response));
  } catch (e) {
    try {
      options = JSON.parse(event.response);
    } catch (e2) {
      log('invalid settings response');
      return;
    }
  }
  applySettings(options);
});

Pebble.addEventListener('configmessage', function (event) {
  var respond = event && typeof event.respond === 'function' ? event.respond : null;
  if (!respond) return;
  // The phone config bridge uses `event.data`; keep a payload alias for host variants.
  var data = event && event.data !== undefined ? event.data : event && event.payload;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    respond({ error: 'invalid settings message' });
    return;
  }
  if (data.type === 'ocstatus_settings') {
    respond(settingsObject());
    return;
  }
  if (data.type === 'ocstatus_save_settings') {
    var saved = applySettings(data.settings);
    if (!saved) {
      respond({ error: saved === false ? 'settings could not be saved' : 'no valid settings supplied' });
      return;
    }
    respond(saved);
    return;
  }
  if (data.type === 'ocstatus_reload_settings') {
    var reloaded = reloadWatchSettings();
    if (reloaded === false) {
      respond({ error: 'watch settings could not be reloaded' });
      return;
    }
    respond(reloaded);
    return;
  }
  respond({ error: 'unsupported settings message' });
});

Pebble.addEventListener('ready', function () {
  var previousUuid = activePluginUuid;
  state.installed = pluginInstalled();
  // Message-first startup can select the legacy UUID before the full plugin list is visible.
  // A UUID change is a different runtime, not an idempotent repeat of that startup.
  var uuidChanged = previousUuid !== activePluginUuid;
  if (!state.installed) {
    stopRuntime();
    rebuild(true);
  } else {
    if (uuidChanged) stopRuntime();
    startRuntime();
  }
});

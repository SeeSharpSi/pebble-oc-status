'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const OPENCODE_UUID = '4e2c758f-8a31-4bf2-a6d9-7c40ec9b5173';
const BUNDLED_OPENCODE_UUID = '67166e14-419d-42b3-9bb4-af34cc83b436';

function harness(options = {}) {
  const handlers = {};
  const subscriptions = [];
  const sent = [];
  const storage = new Map();
  Object.keys(options.storage || {}).forEach((key) => storage.set(key, options.storage[key]));
  let storageWrites = 0;
  const actions = [];
  const opened = [];
  const reads = [];
  const sourceEnvelopes = new Map();
  Object.keys(options.sources || {}).forEach((item) => sourceEnvelopes.set(item, options.sources[item]));
  const timers = new Map();
  const pendingAcks = [];
  const deferredReads = [];
  let nextTimer = 0;
  let now = options.now === undefined ? Date.now() : options.now;
  let replyEnvelope = options.reply || null;
  let repliesEnvelope = options.replies || null;
  let permissionEnvelope = options.permission || null;
  let installed = options.installed !== false;
  let plugins = options.plugins || [{ uuid: OPENCODE_UUID, name: 'OpenCode' }];

  const Pebble = {
    enumeratePlugins() {
      return installed ? plugins : [];
    },
    subscribeToSource(config) {
      subscriptions.push(config);
      return {
        unsubscribe() {
          const index = subscriptions.indexOf(config);
          if (index >= 0) subscriptions.splice(index, 1);
        }
      };
    },
    readSource(request) {
      reads.push(request);
      if (Array.isArray(options.deferReads) && options.deferReads.includes(request.item)) {
        return new Promise((resolve, reject) => deferredReads.push({
          item: request.item, request, resolve, reject
        }));
      }
      if (request.item === 'reply' && replyEnvelope) return Promise.resolve(replyEnvelope);
      if (request.item === 'replies' && repliesEnvelope) return Promise.resolve(repliesEnvelope);
      if (request.item === 'permission') {
        return Promise.resolve(permissionEnvelope || { instances: [] });
      }
      if (sourceEnvelopes.has(request.item)) return Promise.resolve(sourceEnvelopes.get(request.item));
      return Promise.reject(Object.assign(new Error('No reply'), { code: 'PLUGIN_UNAVAILABLE' }));
    },
    invokeAction(request) {
      actions.push(request);
      return Promise.resolve({ ok: true, text: 'Answer sent.' });
    },
    openURL(url) {
      opened.push(url);
    },
    sendAppMessage(message, success, failure) {
      sent.push(message);
      if (options.deferAcks) pendingAcks.push({ success, failure });
      else if (success) success();
    },
    addEventListener(name, callback) {
      handlers[name] = callback;
    }
  };
  if (options.noReadSource) delete Pebble.readSource;

  const sandbox = {
    Pebble,
    console: { log() {} },
    localStorage: {
      getItem(key) {
        if (options.failStorageReadKey === key) throw new Error('storage unavailable');
        return storage.has(key) ? storage.get(key) : null;
      },
      setItem(key, value) {
        if (options.failStorageWrites) throw new Error('storage unavailable');
        storageWrites++;
        storage.set(key, String(value));
      },
      removeItem(key) { storage.delete(key); }
    },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    require(name) {
      if (name === './config-page.json') {
        return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'pkjs', 'config-page.json'), 'utf8'));
      }
      if (name === '../common/watch-settings') return require('../src/common/watch-settings');
      throw new Error('Unexpected require: ' + name);
    },
    Promise,
    Date: { now() { return now; } },
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    isFinite
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'pkjs', 'index.js'), 'utf8'), sandbox);
  Pebble.addEventListener('ready', handlers.ready);
  if (!options.deferReady) handlers.ready({});
  function runTimerWithDelay(delay) {
    const entry = Array.from(timers.entries()).find(([, timer]) => timer.delay === delay);
    if (!entry) return false;
    timers.delete(entry[0]);
    entry[1].callback();
    return true;
  }
  let savedSettings = {};
  try {
    savedSettings = JSON.parse((options.storage || {})['ocstatus.settings.v1'] || '{}');
  } catch (error) {}
  if (!options.deferStartup && !options.deferReady && !savedSettings.poll_rate) {
    runTimerWithDelay(1500);
  }

  function fire(category, item, envelope) {
    const subscription = subscriptions.find((entry) => entry.category === category && entry.item === item);
    assert.ok(subscription, `no subscription for ${category}/${item}`);
    subscription.onData(envelope);
  }

  function watch(payload) {
    handlers.appmessage({ payload });
  }

  function takeSent() {
    return sent.splice(0, sent.length);
  }

  function runTimers() {
    const due = Array.from(timers.values()).map((timer) => timer.callback);
    timers.clear();
    due.forEach((callback) => callback());
  }

  function advanceTime(ms) { now += ms; }

  function ackNext(error) {
    const ack = pendingAcks.shift();
    assert.ok(ack, 'no pending AppMessage acknowledgement');
    if (error) ack.failure(error);
    else ack.success();
  }

  function ackAll() {
    while (pendingAcks.length) ackNext();
  }

  function resolveRead(item, envelope, index = 0) {
    const match = deferredReads.filter((read) => read.item === item)[index];
    assert.ok(match, `no deferred read for ${item}`);
    deferredReads.splice(deferredReads.indexOf(match), 1);
    match.resolve(envelope);
  }

  function rejectRead(item, error, index = 0) {
    const match = deferredReads.filter((read) => read.item === item)[index];
    assert.ok(match, `no deferred read for ${item}`);
    deferredReads.splice(deferredReads.indexOf(match), 1);
    match.reject(error);
  }

  function sessionMessages(messages) {
    const end = messages.map((message, index) => message.list_end ? index : -1).filter((index) => index >= 0).pop();
    const start = end === undefined ? 0 : messages.reduce((found, message, index) => {
      return message.list_begin && index < end ? index : found;
    }, 0);
    const snapshot = end === undefined ? messages : messages.slice(start, end + 1);
    return snapshot
      .filter((message) => message.index !== undefined && message.session_id !== undefined)
      .sort((a, b) => a.index - b.index)
      .map((message) => ({
        id: message.session_id,
        name: message.session_name,
        flags: message.session_flags
      }));
  }

  return {
    Pebble, handlers, subscriptions, actions, opened, fire, watch, takeSent, sessionMessages, runTimers,
    advanceTime, ackNext, ackAll, pendingAcks, deferredReads, resolveRead, rejectRead, runTimerWithDelay,
    setReply(envelope) { replyEnvelope = envelope; },
    setReplies(envelope) { repliesEnvelope = envelope; },
    setPermission(envelope) { permissionEnvelope = envelope; },
    setSource(item, envelope) { sourceEnvelopes.set(item, envelope); },
    setInstalled(value) { installed = value; },
    setPlugins(value) { plugins = value; },
    reads,
    storage,
    get writeCount() { return storageWrites; }
  };
}

function session(id, name, status = 'Running') {
  return {
    instanceId: id,
    properties: {
      name: { shortText: { text: name.slice(0, 7) }, longText: { text: name } },
      title: { longText: { text: name } },
      status: { shortText: { text: status.slice(0, 7) }, longText: { text: status } },
      is_subagent: { boolean: { value: false } },
      updated: { timestamp: { value: 1700000000 } }
    }
  };
}

function subagentSession(id, rootId, parentId, name = id, status = 'Running') {
  const instance = session(id, name, status);
  instance.properties.is_subagent.boolean.value = true;
  if (rootId !== undefined) instance.properties.root_session_id = { longText: { text: rootId } };
  if (parentId !== undefined) instance.properties.parent_session_id = { longText: { text: parentId } };
  return instance;
}

function setSubagentMode(h, mode) {
  h.handlers.webviewclosed({
    response: encodeURIComponent(JSON.stringify({ subagents: mode }))
  });
}

function unpackPackedFrames(frames) {
  const rows = [];
  const sorted = frames.slice().sort((a, b) => a.list_sequence - b.list_sequence);
  sorted.forEach((frame, frameIndex) => {
    assert.equal(frame.list_sequence, frameIndex);
    assert.equal(frame.list_frames, sorted.length);
    const bytes = Buffer.from(frame.list_rows, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const colon = bytes.indexOf(58, offset);
      assert.notEqual(colon, -1);
      const header = bytes.toString('ascii', offset, colon).split(',').map(Number);
      assert.equal(header.length, 4);
      offset = colon + 1;
      const id = bytes.toString('utf8', offset, offset + header[0]);
      offset += header[0];
      const name = bytes.toString('utf8', offset, offset + header[1]);
      offset += header[1];
      rows.push({ id, name, flags: header[2], subagent_count: header[3] });
    }
  });
  return rows;
}

function chat(id, name) {
  return {
    instanceId: id,
    properties: { name: { shortText: { text: name } }, title: { shortText: { text: name } } }
  };
}

function question(sessionId, formId, fields, answerable = true) {
  return {
    instanceId: `${sessionId}:${formId}`,
    properties: {
      session_id: { longText: { text: sessionId } },
      form_id: { longText: { text: formId } },
      question: { longText: { text: 'Pick one' } },
      fields: { longText: { text: JSON.stringify(fields) } },
      answerable: { boolean: { value: answerable } }
    }
  };
}

function reply(sessionId, messageId, text, complete = true) {
  return {
    instanceId: sessionId,
    properties: {
      session_id: { longText: { text: sessionId } },
      message_id: { longText: { text: messageId } },
      name: { shortText: { text: sessionId }, longText: { text: 'Krtni Project' } },
      text: { shortText: { text: text.slice(0, 7) }, longText: { text } },
      complete: { boolean: { value: complete } },
      status: { shortText: { text: complete ? 'Done' : 'Writing' }, longText: { text: complete ? 'Done' : 'Writing' } },
      updated: { timestamp: { value: 1700000000 } }
    }
  };
}

function replyRow(sessionId, title, messageId, text, isDefault = false) {
  return {
    instanceId: sessionId,
    properties: {
      name: { shortText: { text: title.slice(0, 7) }, longText: { text: title } },
      title: { longText: { text: title } },
      session_id: { longText: { text: sessionId } },
      message_id: { longText: { text: messageId } },
      text: { shortText: { text: text.slice(0, 7) }, longText: { text } },
      updated: { timestamp: { value: 1700000000 } },
      complete: { boolean: { value: true } },
      status: { shortText: { text: 'Done' }, longText: { text: 'Done' } },
      is_default: { boolean: { value: isDefault } }
    }
  };
}

function replyFrames(messages) {
  const start = messages.map((message, index) => message.detail_kind === 1 ? index : -1)
    .filter((index) => index >= 0).pop();
  if (start === undefined) return [];
  const end = messages.findIndex((message, index) => index > start && message.reply_end);
  return messages.slice(start, end < 0 ? undefined : end + 1);
}

function listRows(messages) {
  const end = messages.map((message, index) => message.list_end ? index : -1)
    .filter((index) => index >= 0).pop();
  if (end === undefined) return [];
  let start = 0;
  for (let index = 0; index < end; index++) {
    if (messages[index].list_begin) start = index;
  }
  return messages.slice(start + 1, end).filter((message) =>
    message.index !== undefined && message.session_id !== undefined);
}

function dictionaryBytes(message) {
  return 1 + Object.keys(message).reduce((total, key) => {
    const value = message[key];
    return total + 7 + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') + 1 : 4);
  }, 0);
}

function utf8Prefix(text, maxBytes) {
  let output = '';
  let bytes = 0;
  for (const point of text) {
    const width = Buffer.byteLength(point, 'utf8');
    if (bytes + width > maxBytes) break;
    output += point;
    bytes += width;
  }
  return output;
}

function chatStatusRow(sessionId, title, options = {}) {
  const reason = options.reason || 'None';
  return {
    instanceId: sessionId,
    properties: {
      name: { shortText: { text: title.slice(0, 7) }, longText: { text: title } },
      title: { longText: { text: title } },
      session_id: { longText: { text: sessionId } },
      message_id: { longText: { text: options.messageId || '' } },
      needs_action: { boolean: { value: reason !== 'None' } },
      reason: { shortText: { text: reason.slice(0, 7) }, longText: { text: reason } },
      permission_count: { numericValue: { value: options.permissionCount || 0 } },
      question_count: { numericValue: { value: options.questionCount || 0 } },
      unread: { boolean: { value: !!options.unread } },
      updated: { timestamp: { value: options.updated || 1700000000 } },
      is_default: { boolean: { value: !!options.isDefault } },
      is_subagent: { boolean: { value: false } },
      url: { longText: { text: '' } }
    }
  };
}

function permissionRow(sessionId, title, requestId, action, resources, message = '') {
  return {
    instanceId: sessionId + ':' + requestId,
    properties: {
      name: { shortText: { text: title.slice(0, 7) }, longText: { text: title } },
      title: { longText: { text: title } },
      session_id: { longText: { text: sessionId } },
      request_id: { longText: { text: requestId } },
      action: { shortText: { text: action.slice(0, 7) }, longText: { text: action } },
      resources: { longText: { text: JSON.stringify(resources) } },
      message: { longText: { text: message } },
      url: { longText: { text: '' } }
    }
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('opening optional and oversized questions never submits or presents partial options', async () => {
  const options = Array.from({ length: 25 }, (_, i) => ({ label: String(i), value: String(i) }));
  for (const field of [
    { type: 'string', required: false },
    { type: 'string', options },
    { type: 'multiselect', options: options.slice(1), minItems: 24 }
  ]) {
    const h = harness();
    h.fire('opencode', 'question', { instances: [question('ses_q', 'frm_q', [{ key: 'x', ...field }])] });
    h.watch({ detail_req: 1, session_id: 'ses_q' });
    await settle();
    const frames = h.takeSent();
    assert.ok(frames.some(m => m.detail_status === 'Desktop only'));
    assert.ok(!frames.some(m => m.choice_index !== undefined));
    assert.equal(h.actions.length, 0);
  }
});

test('a lost question choice discards the entire tail and a reopen sends a complete group', () => {
  const h = harness({ deferAcks: true });
  h.fire('opencode', 'question', { instances: [question('ses_q', 'frm_q', [{ key: 'x', type: 'boolean' }])] });
  h.ackAll();
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_q' });
  assert.equal(h.takeSent().at(-1).detail_kind, 2);
  h.ackNext();
  assert.equal(h.takeSent()[0].choice_index, 0);
  h.ackNext({ code: 'NACK' });
  h.runTimerWithDelay(250);
  h.ackAll();
  const failed = h.takeSent();
  assert.ok(failed.some(m => /interrupted/.test(m.detail_text)));
  assert.ok(!failed.some(m => m.question_end || m.choice_index !== undefined));
  h.watch({ detail_req: 1, session_id: 'ses_q' });
  h.ackAll();
  const frames = h.takeSent();
  assert.deepEqual(frames.filter(m => m.choice_label).map(m => m.choice_label), ['Yes', 'No']);
  assert.equal(frames.at(-1).question_count, 2);
});

function permissionHarness(ids, resources = ['file'], message = '') {
  const h = harness();
  h.setPermission({ instances: ids.map(id => permissionRow(id, 'Project', 'perm_' + id, 'read', resources, message)) });
  h.fire('opencode', 'chat_status', {
    instances: ids.map(id => chatStatusRow(id, 'Project', { reason: 'Permission', permissionCount: 1 }))
  });
  return h;
}

test('permission decisions require a displayed request and explicit numeric choice', async () => {
  const h = permissionHarness(['ses_a']);
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await settle();
  const decision = { permission_decision: 1, session_id: 'ses_a', permission_request_id: 'perm_ses_a' };
  h.watch(decision);
  for (const choice of [null, '0', 2, false]) h.watch({ ...decision, permission_choice: choice });
  h.watch({ ...decision, permission_choice: 0, permission_request_id: 'perm_stale' });
  await settle();
  assert.equal(h.actions.length, 0);
  assert.equal(h.takeSent().filter(m => m.result_ok === 0).length, 6);
});

test('permission frames respect UTF-8 inbox size and cannot authorize a fallback', async () => {
  const h = permissionHarness(['ses_a'], ['界'.repeat(106)], '界'.repeat(85));
  h.watch({ detail_req: 1, session_id: 'ses_a', inbox_size: 512 });
  await settle();
  const frame = h.takeSent().find(m => m.detail_kind);
  assert.equal(frame.detail_kind, 3);
  assert.ok(dictionaryBytes(frame) <= 512);
  h.watch({ permission_decision: 1, session_id: 'ses_a', permission_request_id: 'perm_ses_a', permission_choice: 0 });
  await settle();
  assert.equal(h.actions.length, 0);
});

test('pending permissions block duplicates but allow another session to decide', async () => {
  const h = permissionHarness(['ses_a', 'ses_b']);
  const releases = [];
  h.Pebble.invokeAction = request => {
    h.actions.push(request);
    return new Promise(resolve => releases.push(resolve));
  };
  for (const id of ['ses_a', 'ses_b']) {
    h.watch({ detail_req: 1, session_id: id });
    await settle();
    assert.ok(h.takeSent().some(m => m.permission_request_id === 'perm_' + id));
    const decision = { permission_decision: 1, session_id: id, permission_request_id: 'perm_' + id, permission_choice: 1 };
    h.watch(decision);
    if (id === 'ses_a') h.watch(decision);
    await settle();
  }
  assert.deepEqual(h.actions.map(a => a.args.session_id), ['ses_a', 'ses_b']);
  releases.forEach(resolve => resolve({}));
  await settle();
  assert.deepEqual(h.takeSent().filter(m => m.result_ok).map(m => m.session_id), ['ses_b']);
});

test('a delayed prompt receipt never marks a newer unseen reply viewed', async () => {
  const h = harness();
  let release;
  h.Pebble.invokeAction = () => new Promise(resolve => { release = resolve; });
  h.fire('opencode', 'replies', { instances: [replyRow('ses_a', 'Project', 'msg_old', 'Old')] });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.watch({ send_prompt_begin: 1, session_id: 'ses_a', send_prompt_count: 1 });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Hello' });
  h.watch({ send_prompt_end: 1 });
  await settle();
  h.watch({ detail_close: 1, session_id: 'ses_a' });
  h.fire('opencode', 'replies', { instances: [replyRow('ses_a', 'Project', 'msg_new', 'New')] });
  release({});
  await settle();
  h.fire('opencode', 'chat_status', { instances: [
    chatStatusRow('ses_a', 'Project', { reason: 'Unread', unread: true, messageId: 'msg_new' })
  ] });
  assert.ok(h.sessionMessages(h.takeSent())[0].flags & 8);
});

test('twenty simultaneous completions persist history in at most two writes', () => {
  const h = harness();
  h.fire('opencode', 'active_session', { instances: Array.from({ length: 20 }, (_, i) => session('ses_' + i, 'Project')) });
  const before = h.writeCount;
  h.fire('opencode', 'active_session', { instances: [] });
  assert.ok(h.writeCount - before <= 2);
  assert.equal(Object.keys(JSON.parse(h.storage.get('ocstatus.unviewed.v1'))).length, 20);
});

test('auto-read batches successful changes and flushes while another action stalls', async () => {
  const h = harness({ now: 1800000000000, storage: { 'ocstatus.settings.v1': '{"mark_read_after":900}' } });
  let release;
  h.Pebble.invokeAction = request => {
    h.actions.push(request);
    if (request.args.session_id === 'ses_0') return new Promise(resolve => { release = resolve; });
    if (request.args.session_id === 'ses_1') return Promise.reject(new Error('offline'));
    return Promise.resolve({});
  };
  h.takeSent();
  h.fire('opencode', 'chat_status', { instances: Array.from({ length: 20 }, (_, i) =>
    chatStatusRow('ses_' + i, 'Project', { reason: 'Unread', unread: true, messageId: 'msg_' + i })) });
  await settle();
  assert.equal(h.actions.length, 20);
  assert.ok(h.runTimerWithDelay(500));
  const frames = h.takeSent();
  assert.equal(frames.filter(m => m.list_begin).length, 2);
  assert.equal(h.sessionMessages(frames).filter(row => row.flags & 8).length, 2);
  release({});
  await settle();
  assert.deepEqual(h.sessionMessages(h.takeSent()).filter(row => row.flags & 8).map(row => row.id), ['ses_1']);
  assert.ok(h.writeCount <= 3);
});

test('sessions merge chats and active runs with the right status indicators', () => {
  const h = harness();
  h.takeSent();
  h.fire('agent', 'configured', { instances: [{ properties: { configured: { boolean: { value: true } } } }] });
  h.fire('agent', 'chats', { instances: [chat('ses_a', 'Krtni Project'), chat('ses_b', 'Website changes'), chat('ses_c', 'Todo list')] });
  h.fire('opencode', 'active_session', { instances: [session('ses_a', 'Krtni Project'), session('ses_b', 'Website changes')] });
  h.fire('opencode', 'question', {
    instances: [question('ses_c', 'frm_1', [{ key: 'choice', type: 'string', title: 'Choose', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] }])]
  });

  const messages = h.takeSent();
  const sessions = h.sessionMessages(messages);
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_a', 'ses_b', 'ses_c']);
  assert.equal(sessions[0].flags & 1, 1, 'running spinner');
  assert.equal(sessions[1].flags & 1, 1, 'running spinner');
  assert.equal(sessions[2].flags & 2, 2, 'attention dot');
  assert.equal(sessions[2].flags & 4, 4, 'question');
});

test('startup subscribes to lightweight sources first and publishes names and running sessions immediately', () => {
  const h = harness({ deferStartup: true });
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), ['active_session', 'configured', 'chats']);
  assert.equal(h.subscriptions[0].maxStalenessMs, 0, 'launch active request opts out of stale snapshots');
  assert.equal(h.reads[0].item, 'active_session', 'native launch read starts before subscriptions');
  h.fire('agent', 'chats', { instances: [chat('ses_fast', 'Fast named session')] });
  let messages = h.takeSent();
  assert.equal(listRows(messages)[0].session_name, 'Fast named session');
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), ['active_session', 'configured', 'chats']);

  h.fire('opencode', 'active_session', { instances: [session('ses_fast', 'Fast named session')] });
  messages = h.takeSent();
  assert.ok(listRows(messages)[0].session_flags & 0x01, 'running flag appears before detail subscriptions');
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), [
    'active_session', 'configured', 'chats', 'chat_status', 'question', 'replies', 'reply'
  ]);
});

test('launch active snapshot shows remembered rows immediately and dedupes repeated watch hello', async () => {
  const h = harness({
    deferStartup: true,
    deferReads: ['active_session'],
    now: 1700000000000,
    storage: { 'ocstatus.known.v1': JSON.stringify({
      ses_saved: { name: 'Saved session', updated: 1700000000 }
    }) }
  });
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_saved'));
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);
  assert.equal(h.reads[0].maxStalenessMs, 0, 'native launch read requests zero staleness');
  h.watch({ req: 2 });
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 1);
  h.resolveRead('active_session', { instances: [session('ses_fresh', 'Fresh run')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_fresh'));
  assert.equal(h.subscriptions.some((entry) => entry.item === 'chat_status'), false,
    'fresh active result does not wait for chats before publishing');
});

test('fallback launch active subscription is the single prioritized request on older watch SDKs', () => {
  const h = harness({ noReadSource: true, deferStartup: true });
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), ['active_session', 'configured', 'chats']);
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 1);
  assert.equal(h.subscriptions[0].maxStalenessMs, 0, 'fallback launch subscription requests zero staleness');
  assert.equal(h.reads.length, 0);
  h.fire('opencode', 'active_session', { instances: [session('ses_old_sdk', 'Prioritized run')] });
  assert.ok(h.sessionMessages(h.takeSent())[0].flags & 0x01);
  assert.equal(h.subscriptions.some((entry) => entry.item === 'chat_status'), false,
    'active result publishes before chat/detail results');
});

test('older late native launch result cannot replace a newer subscription snapshot', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.fire('opencode', 'active_session', {
    validUntilMs: 2000,
    instances: [session('ses_subscription', 'Subscription run')]
  });
  h.resolveRead('active_session', {
    validUntilMs: 1000,
    instances: [session('ses_old_read', 'Old read')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  const rows = listRows(h.takeSent()).map((row) => row.session_id);
  assert.ok(rows.includes('ses_subscription'));
  assert.equal(rows.includes('ses_old_read'), false);
});

test('late native launch result defers to delivered subscription when freshness is uncomparable', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.fire('opencode', 'active_session', {
    instances: [session('ses_subscription', 'Subscription run')]
  });
  h.resolveRead('active_session', {
    validUntilMs: 3000,
    instances: [session('ses_late', 'Late native run')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  const rows = listRows(h.takeSent()).map((row) => row.session_id);
  assert.ok(rows.includes('ses_subscription'));
  assert.equal(rows.includes('ses_late'), false);
});

test('older live subscription after native launch is ignored, then newer live data is accepted', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', {
    validUntilMs: 2000,
    instances: [session('ses_launch', 'Launch run')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  h.fire('opencode', 'active_session', {
    validUntilMs: 1000,
    instances: [session('ses_old_sub', 'Older subscription run')]
  });
  let rows = listRows(h.takeSent());
  assert.ok(rows.find((row) => row.session_id === 'ses_launch').session_flags & 0x01,
    'older subscription cannot replace launch running state');
  assert.equal(rows.some((row) => row.session_id === 'ses_old_sub'), false);

  h.fire('opencode', 'active_session', {
    validUntilMs: 3000,
    instances: [session('ses_new_sub', 'Newer subscription run')]
  });
  rows = listRows(h.takeSent());
  assert.ok(rows.find((row) => row.session_id === 'ses_new_sub').session_flags & 0x01,
    'newer live subscription is accepted');
});

test('fresh native launch result publishes before chat details while active subscription is pending', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.fire('agent', 'chats', { instances: [chat('ses_chat', 'Named chat')] });
  h.resolveRead('active_session', {
    validUntilMs: 2000,
    instances: [session('ses_launch', 'Fresh launch')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_launch'));
  assert.ok(h.subscriptions.some((entry) => entry.item === 'chat_status'),
    'fresh active snapshot releases the core gate after chats settle');
  assert.ok(h.subscriptions.some((entry) => entry.item === 'active_session'),
    'live active subscription remains in place');
});

test('native launch read failure leaves active subscription fallback and status intact', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.rejectRead('active_session', { code: 'PLUGIN_UNAVAILABLE' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 1);
  assert.equal(h.runTimerWithDelay(1500), true, 'normal startup fallback still runs');
  h.fire('opencode', 'active_session', { instances: [session('ses_fallback', 'Subscription fallback')] });
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_fallback'));
});

test('explicit refresh starts or reuses one active read and ignores repeated hellos', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);

  h.watch({ req: 1 });
  h.watch({ req: 1 });
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1,
    'explicit refresh reuses the in-flight launch read');

  h.resolveRead('active_session', { instances: [session('ses_refresh', 'Explicit run')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_refresh'));

  h.watch({ req: 1 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 2,
    'a settled launch read does not suppress a later explicit refresh');
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 2,
    'repeated hellos add no request');

  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  const refreshed = listRows(h.takeSent()).find((row) => row.session_id === 'ses_refresh');
  assert.ok(refreshed);
  assert.equal(refreshed.session_flags & 1, 0, 'valid empty snapshot clears the running state');
});

test('repeated explicit refreshes publish one snapshot from the shared read', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  let instanceReads = 0;
  const instances = [];
  Object.defineProperty(instances, '0', {
    enumerable: true,
    get() {
      instanceReads += 1;
      return session('ses_once', 'Once');
    }
  });
  instances.length = 1;

  h.watch({ req: 1 });
  h.watch({ req: 1 });
  h.watch({ req: 1 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);
  h.resolveRead('active_session', { instances });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(instanceReads, 1, 'one onActive pass for the shared physical request');
});

test('explicit refresh reads active immediately in manual polling mode', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 60 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] },
      chat_status: { instances: [] },
      question: { instances: [] }
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);
  h.takeSent();

  h.watch({ req: 1 });
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'explicit refresh does not wait for the sixty-second poll timer');
  assert.ok(h.takeSent().length > 0, 'cached list still resends immediately');
});

test('explicit active refresh failure leaves the running row intact', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', { instances: [session('ses_keep', 'Keep running')] });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.watch({ req: 1 });
  h.takeSent();
  h.rejectRead('active_session', { code: 'PLUGIN_UNAVAILABLE' });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });

  const kept = listRows(h.takeSent()).find((row) => row.session_id === 'ses_keep');
  assert.ok(kept);
  assert.ok(kept.session_flags & 1, 'failed refresh does not masquerade as an empty snapshot');
});

test('explicit refresh defers to a newer live active subscription', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.fire('opencode', 'active_session', {
    validUntilMs: 3000,
    instances: [session('ses_live', 'Live run')]
  });
  h.resolveRead('active_session', {
    validUntilMs: 1000,
    instances: [session('ses_launch_old', 'Old launch')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.watch({ req: 1 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 2);
  h.resolveRead('active_session', {
    validUntilMs: 2000,
    instances: [session('ses_refresh_old', 'Old refresh')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  const rows = listRows(h.takeSent()).map((row) => row.session_id);
  assert.ok(rows.includes('ses_live'));
  assert.equal(rows.includes('ses_refresh_old'), false);
});

test('explicit refresh applies a no-timestamp snapshot newer than a prior subscription', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  h.fire('opencode', 'active_session', {
    instances: [session('ses_live_before', 'Live before')]
  });
  h.takeSent();

  h.watch({ req: 1 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 2);
  h.resolveRead('active_session', {
    instances: [session('ses_refresh_after', 'Refresh after')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  const rows = listRows(h.takeSent());
  assert.ok(rows.some((row) => row.session_id === 'ses_refresh_after' &&
    row.session_flags & 1), 'explicit snapshot replaces the older subscription state');
});

test('explicit no-timestamp snapshot defers to a subscription updated during the read', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  h.fire('opencode', 'active_session', {
    instances: [session('ses_live_before', 'Live before')]
  });
  h.takeSent();

  h.watch({ req: 1 });
  h.fire('opencode', 'active_session', {
    instances: [session('ses_live_during', 'Live during')]
  });
  h.takeSent();
  h.resolveRead('active_session', {
    instances: [session('ses_refresh_stale', 'Refresh stale')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_refresh_stale'), false,
    'a no-timestamp refresh cannot overwrite a live update that landed during the read');
});

test('finite explicit refresh defers to a no-timestamp subscription updated during the read', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.watch({ req: 1 });
  h.fire('opencode', 'active_session', {
    instances: [session('ses_live_no_ts', 'Live no timestamp')]
  });
  h.takeSent();
  h.resolveRead('active_session', {
    validUntilMs: 5000,
    instances: [session('ses_finite_during', 'Finite during')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  h.watch({ req: 2 });
  const rows = listRows(h.takeSent());
  assert.ok(rows.some((row) => row.session_id === 'ses_live_no_ts' &&
    row.session_flags & 1), 'live no-timestamp snapshot stays current');
  assert.equal(rows.some((row) => row.session_id === 'ses_finite_during'), false,
    'finite response cannot jump ahead of a subscription that advanced during the read');
});

test('descending live timestamp is rejected without advancing the subscription revision', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  h.fire('opencode', 'active_session', {
    validUntilMs: 5000,
    instances: [session('ses_live_newest', 'Live newest')]
  });
  h.takeSent();

  h.watch({ req: 1 });
  h.fire('opencode', 'active_session', {
    validUntilMs: 4000,
    instances: [session('ses_live_descending', 'Live descending')]
  });
  h.takeSent();
  h.resolveRead('active_session', {
    instances: [session('ses_explicit_after_reject', 'Explicit after reject')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  h.watch({ req: 2 });
  const rows = listRows(h.takeSent());
  assert.equal(rows.some((row) => row.session_id === 'ses_live_descending'), false,
    'descending live snapshot is rejected');
  assert.ok(rows.some((row) => row.session_id === 'ses_explicit_after_reject' &&
    row.session_flags & 1),
    'rejected live snapshot did not advance the revision blocking the explicit read');
});

test('explicit refresh falls back to a one-shot subscription on older SDKs', async () => {
  const h = harness({ noReadSource: true, deferStartup: true });
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 1);
  h.takeSent();

  h.watch({ req: 1 });
  let reads = h.subscriptions.filter((entry) => entry.item === 'active_session');
  assert.equal(reads.length, 2, 'explicit refresh starts one temporary subscription');
  const refresh = reads[reads.length - 1];
  assert.equal(refresh.maxStalenessMs, 0);
  h.watch({ req: 2 });
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 2,
    'repeated hellos do not add fallback reads');

  refresh.onData({ instances: [session('ses_fallback_refresh', 'Fallback refresh')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_fallback_refresh'));

  h.watch({ req: 1 });
  reads = h.subscriptions.filter((entry) => entry.item === 'active_session');
  assert.equal(reads.length, 2, 'a settled one-shot does not suppress the next explicit refresh');
  reads[reads.length - 1].onError({ code: 'PLUGIN_UNAVAILABLE' });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  const kept = listRows(h.takeSent()).find((row) => row.session_id === 'ses_fallback_refresh');
  assert.ok(kept);
  assert.ok(kept.session_flags & 1, 'failed fallback read leaves the last snapshot intact');
});

test('native read watchdog releases an unanswered request and ignores its late result', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);

  assert.equal(h.runTimerWithDelay(25000), true, 'native read is bounded');
  await new Promise((resolve) => setImmediate(resolve));

  h.watch({ req: 1 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 2,
    'watchdog clears the in-flight slot for the next read');

  h.resolveRead('active_session', {
    instances: [session('ses_late_native', 'Late native')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_late_native'), false,
    'a result arriving after the watchdog is ignored');

  h.resolveRead('active_session', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  const rows = listRows(h.takeSent());
  assert.equal(rows.some((row) => row.session_id === 'ses_late_native'), false,
    'late native snapshot was never cached');
});

test('ready after message-first startup keeps one read and one subscription set', () => {
  const h = harness({ deferReady: true, deferStartup: true });
  assert.equal(h.subscriptions.length, 0);

  h.watch({ req: 2 });
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);
  const items = h.subscriptions.map((entry) => entry.item);

  h.handlers.ready({});
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1,
    'ready reuses the message-first launch read');
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), items,
    'ready does not resubscribe sources already started by the hello');

  const manual = harness({ deferReady: true, storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) } });
  manual.watch({ req: 2 });
  assert.equal(manual.reads.filter((request) => request.item === 'active_session').length, 1);
  manual.handlers.ready({});
  assert.equal(manual.reads.filter((request) => request.item === 'active_session').length, 1,
    'manual startup is not repeated when ready follows a hello');
});

test('ready false stops runtime readers and ready true restarts them', async () => {
  const h = harness({
    noReadSource: true,
    deferReady: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) }
  });
  h.watch({ req: 2 });
  const oldActive = h.subscriptions.find((entry) => entry.item === 'active_session');
  assert.ok(oldActive);
  assert.deepEqual(h.subscriptions.map((entry) => entry.item),
    ['active_session', 'configured', 'chats']);

  h.setInstalled(false);
  h.handlers.ready({});
  assert.equal(h.subscriptions.length, 0, 'runtime subscriptions and pending reads are gone');
  assert.equal(h.runTimerWithDelay(10000), false, 'activity timer is stopped');
  assert.equal(h.runTimerWithDelay(1500), false, 'startup gate timer is stopped');
  h.takeSent();
  oldActive.onData({ instances: [session('ses_ready_stale', 'Ready stale')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_ready_stale'), false,
    'cancelled scheduling read cannot publish after ready false');

  h.setInstalled(true);
  h.handlers.ready({});
  const newActive = h.subscriptions.find((entry) => entry.item === 'active_session');
  assert.ok(newActive);
  assert.notEqual(newActive, oldActive, 'ready true starts a fresh scheduling read');
  assert.deepEqual(h.subscriptions.map((entry) => entry.item),
    ['active_session', 'configured', 'chats']);
});

test('ready false stops reconnect and ready true restarts the launch read', async () => {
  const h = harness({ deferReady: true, deferStartup: true, deferReads: ['active_session'] });
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);
  const retired = h.subscriptions.find((entry) => entry.item === 'chats');
  assert.ok(retired);
  retired.onError({ code: 'UNKNOWN', message: 'OpenCode was updated or removed; subscribe again' });

  h.setInstalled(false);
  h.handlers.ready({});
  assert.equal(h.subscriptions.length, 0);
  assert.equal(h.runTimerWithDelay(3000), false, 'retired-source reconnect is stopped');
  h.takeSent();
  h.resolveRead('active_session', { instances: [session('ses_old_runtime', 'Old runtime')] });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_old_runtime'), false,
    'old runtime read cannot publish after ready false');

  h.setInstalled(true);
  h.handlers.ready({});
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'ready true resets the launch guard and starts a new read');
  h.resolveRead('active_session', { instances: [session('ses_new_runtime', 'New runtime')] });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_new_runtime'));
});

test('same-UUID ready recovery starts a new native read and ignores the old runtime result', async () => {
  const h = harness({ deferReady: true, deferStartup: true, deferReads: ['active_session'] });
  h.watch({ req: 2 });
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);

  h.setInstalled(false);
  h.handlers.ready({});
  h.setInstalled(true);
  h.handlers.ready({});
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'same-UUID recovery starts one new native read despite the pending old one');

  h.takeSent();
  h.resolveRead('active_session', {
    instances: [session('ses_old_probe', 'Old probe')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_old_probe'), false,
    'old runtime native result cannot publish into the recovered runtime');

  h.resolveRead('active_session', {
    instances: [session('ses_new_probe', 'New probe')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_new_probe'));

  const readCount = h.reads.length;
  h.handlers.ready({});
  assert.equal(h.reads.length, readCount,
    'same-UUID ready while running remains idempotent');
});

test('startup badge sources fill in after core session list publishes', () => {
  const h = harness({ deferStartup: true });
  h.fire('agent', 'chats', { instances: [chat('ses_badge', 'Badge session')] });
  h.fire('opencode', 'active_session', { instances: [] });
  assert.equal(listRows(h.takeSent()).length, 1, 'core list is available before badge source data');
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_badge', 'Badge session', { reason: 'Permission', permissionCount: 1 })]
  });
  assert.ok(listRows(h.takeSent())[0].session_flags & 0x20, 'permission badge fills after detail phase');
});

test('startup fallback opens details when core source never responds', () => {
  const h = harness({ deferStartup: true });
  assert.equal(h.runTimerWithDelay(1500), true);
  assert.deepEqual(h.subscriptions.map((entry) => entry.item), [
    'active_session', 'configured', 'chats', 'chat_status', 'question', 'replies', 'reply'
  ]);
  assert.equal(h.runTimerWithDelay(1500), false, 'fallback timer cleared after opening details');
});

test('startup core errors count as settled and do not wait for fallback', () => {
  const h = harness({ deferStartup: true });
  h.subscriptions.find((entry) => entry.item === 'chats').onError({ code: 'PLUGIN_UNAVAILABLE' });
  h.subscriptions.find((entry) => entry.item === 'active_session').onError({ code: 'PLUGIN_UNAVAILABLE' });
  assert.ok(h.subscriptions.some((entry) => entry.item === 'chat_status'), 'detail phase opens on core errors');
  assert.equal(h.runTimerWithDelay(1500), false, 'error completion clears fallback timer');
});

test('mode switch ignores stale startup callbacks and cancels delayed detail subscription', () => {
  const h = harness({ deferStartup: true });
  const oldChats = h.subscriptions.find((entry) => entry.item === 'chats');
  const oldActive = h.subscriptions.find((entry) => entry.item === 'active_session');
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  oldChats.onData({ instances: [chat('ses_stale', 'Stale session')] });
  oldActive.onData({ instances: [session('ses_stale', 'Stale session')] });
  assert.equal(h.subscriptions.some((entry) => entry.item === 'chat_status'), false);
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_stale'), false);
});

test('mode switch reuses one outstanding native read instead of stacking requests', async () => {
  const h = harness({ deferStartup: true, deferReads: ['active_session'] });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1);

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1,
    'manual startup joins the outstanding native read');
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 30 })) });
  assert.equal(h.reads.filter((request) => request.item === 'active_session').length, 1,
    'a rapid cadence change does not stack another native request');
  h.takeSent();

  h.resolveRead('active_session', {
    instances: [session('ses_mode_read', 'Mode read')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_mode_read'),
    'current manual generation owns the shared native result');
});

test('manual polling stages first detail reads after core and preserves later poll cadence', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    deferReads: ['chats', 'active_session']
  });
  assert.deepEqual(h.reads.map((read) => read.item), ['active_session', 'configured', 'chats']);
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);
  assert.equal(h.subscriptions.length, 0, 'manual mode uses reads, not subscriptions');
  h.resolveRead('chats', { instances: [chat('ses_manual', 'Manual session')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.reads.map((read) => read.item), ['active_session', 'configured', 'chats']);
  h.resolveRead('active_session', { instances: [session('ses_manual', 'Manual session')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.reads.map((read) => read.item), [
    'active_session', 'configured', 'chats', 'chat_status', 'question'
  ]);
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_manual'), 'core list publishes');
  assert.equal(h.runTimerWithDelay(1500), false, 'core completion clears startup fallback');
  h.advanceTime(10000);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.reads.slice(5).map((read) => read.item), [
    'active_session', 'configured', 'chats', 'chat_status', 'question'
  ], 'independent active refresh and the normal poll share one 10-second cadence');
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'the periodic poll does not repeat activity work');
});

test('manual startup active read is shared by the ten-second activity timer', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      chat_status: { instances: [] },
      question: { instances: [] }
    },
    deferReads: ['active_session']
  });
  let instanceReads = 0;
  const instances = [];
  Object.defineProperty(instances, '0', {
    enumerable: true,
    get() {
      instanceReads += 1;
      return session('ses_startup_pending', 'Startup pending');
    }
  });
  instances.length = 1;
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'activity timer is due while startup active is pending');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1,
    'the activity tick leaves the pending startup read single-flight');
  assert.equal(h.reads.filter((read) => read.item === 'chat_status').length, 0,
    'startup gate still waits for the shared active read');
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true,
    'fixed activity tick remains scheduled while the shared read is pending');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1,
    'the fixed tick skips the pending shared read');

  h.resolveRead('active_session', { instances });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instanceReads, 1, 'startup and activity consumers publish one snapshot');
  assert.equal(h.reads.filter((read) => read.item === 'chat_status').length, 1,
    'startup gate opens when the shared active read settles');
});

test('manual first cycle waits for staged detail reads before scheduling next poll', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.reads.map((read) => read.item), [
    'active_session', 'configured', 'chats', 'chat_status', 'question'
  ]);
  h.advanceTime(10000);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.reads.slice(5).map((read) => read.item), ['active_session'],
    'independent activity refresh is not blocked by pending detail reads');
  assert.equal(h.reads.filter((read) => read.item === 'configured').length, 1,
    'next full poll remains pending on detail reads');
  h.resolveRead('chat_status', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'configured').length, 1,
    'all staged detail reads must settle');
  h.resolveRead('question', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'configured').length, 1,
    'poll timer is armed after details settle');
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'configured').length, 2,
    'next full cycle starts at configured cadence after details');
});

test('manual activity refresh dispatches at ten seconds while details are slow', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] }
    },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'activity timer is due at ten seconds');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'activity read dispatched before the detail cycle can finish');
  assert.equal(h.reads.filter((read) => read.item === 'chat_status').length, 1,
    'injected twelve-second detail remains outstanding');

  h.advanceTime(2000);
  h.resolveRead('chat_status', { instances: [] });
  h.resolveRead('question', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'slow details do not add or duplicate activity work');
});

test('explicit manual refresh does not postpone the scheduled activity tick', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] },
      chat_status: { instances: [] },
      question: { instances: [] }
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 1);
  h.takeSent();

  h.advanceTime(5000);
  h.watch({ req: 1 });
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2);
  await new Promise((resolve) => setImmediate(resolve));

  h.advanceTime(5000);
  assert.equal(h.runTimerWithDelay(10000), true,
    'the original ten-second activity tick is still due');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 3,
    'the periodic tick starts on its original schedule after an explicit refresh');
});

test('rapid cadence change keeps the new activity plan with an outstanding read', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] },
      chat_status: { instances: [] },
      question: { instances: [] }
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  let releaseRead;
  const pendingRead = new Promise((resolve) => { releaseRead = resolve; });
  h.setSource('active_session', pendingRead);
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2);

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 30 })) });
  h.advanceTime(30000);
  assert.equal(h.runTimerWithDelay(30000), true, 'new cadence tick remains scheduled');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'the new tick skips the outstanding shared read');

  releaseRead({ instances: [session('ses_rapid_plan', 'Rapid plan')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_rapid_plan'));
  h.setSource('active_session', { instances: [] });
  h.advanceTime(30000);
  assert.equal(h.runTimerWithDelay(30000), true,
    'stale generation cleanup cannot tear down the new activity timer');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 3,
    'the new activity owner still starts the next periodic read');
});

test('manual activity refresh uses the fallback SDK subscription and stays single-flight', async () => {
  const h = harness({ noReadSource: true, storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) } });
  function lastSubscription(item) {
    const matches = h.subscriptions.filter((entry) => entry.item === item);
    assert.ok(matches.length, `no subscription for ${item}`);
    return matches[matches.length - 1];
  }

  lastSubscription('active_session').onData({ instances: [] });
  lastSubscription('configured').onData({ instances: [] });
  lastSubscription('chats').onData({ instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.subscriptions.some((entry) => entry.item === 'chat_status'));

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'fallback activity timer is due at ten seconds');
  const pendingActive = lastSubscription('active_session');
  assert.equal(pendingActive.maxStalenessMs, 0);
  const pendingCount = h.subscriptions.filter((entry) => entry.item === 'active_session').length;

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'next fixed tick remains scheduled');
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length,
    pendingCount, 'the fixed tick skips the outstanding fallback read');
  pendingActive.onData({ instances: [session('ses_fallback_activity', 'Fallback activity')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_fallback_activity'));
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'fixed cadence starts a new read after settling');
  assert.notEqual(lastSubscription('active_session'), pendingActive);
});

test('cadence change cancels obsolete fallback subscriptions', async () => {
  const h = harness({
    noReadSource: true,
    deferStartup: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) }
  });
  const oldActive = h.subscriptions.find((entry) => entry.item === 'active_session');
  assert.ok(oldActive);
  h.takeSent();

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 30 })) });
  assert.equal(h.subscriptions.includes(oldActive), false,
    'the superseded one-shot subscription is unsubscribed');
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'active_session').length, 1,
    'the new generation starts one replacement read');

  oldActive.onData({ instances: [session('ses_canceled', 'Canceled read')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_canceled'), false,
    'a cancelled temporary subscription cannot publish its late data');
});

test('cadence change preserves a fallback detail read sharing a poll subscription', async () => {
  const h = harness({
    noReadSource: true,
    deferStartup: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) }
  });
  function lastSubscription(item) {
    const matches = h.subscriptions.filter((entry) => entry.item === item);
    assert.ok(matches.length, `no subscription for ${item}`);
    return matches[matches.length - 1];
  }

  lastSubscription('active_session').onData({ instances: [] });
  lastSubscription('configured').onData({ instances: [] });
  lastSubscription('chats').onData({ instances: [] });
  await new Promise((resolve) => setImmediate(resolve));

  lastSubscription('chat_status').onData({
    instances: [chatStatusRow('ses_question_detail', 'Question detail', {
      reason: 'Question',
      questionCount: 1
    })]
  });
  await new Promise((resolve) => setImmediate(resolve));
  const pendingQuestion = lastSubscription('question');
  h.watch({ detail_req: 1, session_id: 'ses_question_detail' });
  assert.ok(h.subscriptions.includes(pendingQuestion), 'detail joins the poll read');

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 30 })) });
  assert.ok(h.subscriptions.includes(pendingQuestion),
    'cadence reset preserves the direct detail consumer');
  h.takeSent();
  pendingQuestion.onData({
    instances: [question('ses_question_detail', 'frm_1', [{
      key: 'choice', type: 'string', title: 'Choose',
      options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]
    }])]
  });
  await new Promise((resolve) => setImmediate(resolve));

  const messages = h.takeSent();
  const begin = messages.find((message) => message.detail_kind === 2);
  assert.ok(begin, 'detail still receives the shared fallback read after the cadence change');
  assert.deepEqual(
    messages.filter((message) => message.choice_label).map((message) => message.choice_label),
    ['Yes', 'No']
  );
});

test('ready loss retires a pinned fallback detail read and ignores its late result', async () => {
  const h = harness({
    noReadSource: true,
    deferStartup: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) }
  });
  function lastSubscription(item) {
    const matches = h.subscriptions.filter((entry) => entry.item === item);
    assert.ok(matches.length, `no subscription for ${item}`);
    return matches[matches.length - 1];
  }

  lastSubscription('active_session').onData({ instances: [] });
  lastSubscription('configured').onData({ instances: [] });
  lastSubscription('chats').onData({ instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  lastSubscription('chat_status').onData({
    instances: [chatStatusRow('ses_ready_detail', 'Ready detail', {
      reason: 'Question',
      questionCount: 1
    })]
  });
  await new Promise((resolve) => setImmediate(resolve));
  const pendingQuestion = lastSubscription('question');
  h.watch({ detail_req: 1, session_id: 'ses_ready_detail' });
  assert.ok(h.subscriptions.includes(pendingQuestion));

  h.setInstalled(false);
  h.handlers.ready({});
  h.setInstalled(true);
  h.handlers.ready({});
  assert.equal(h.subscriptions.includes(pendingQuestion), false,
    'runtime stop retires the pinned fallback detail read');
  h.takeSent();

  pendingQuestion.onData({
    instances: [question('ses_ready_detail', 'frm_old', [{
      key: 'choice', type: 'string', title: 'Old choice',
      options: [{ value: 'old', label: 'Old yes' }, { value: 'no', label: 'Old no' }]
    }])]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  const messages = h.takeSent();
  assert.equal(messages.some((message) => message.detail_kind !== undefined), false,
    'stopped-runtime detail callbacks cannot publish old text or errors');
  assert.equal(messages.some((message) => message.choice_label === 'Old yes'), false);
});

test('manual activity refresh keeps one outstanding native read and recovers after settling', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] }
    },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  let releaseRead;
  const pendingRead = new Promise((resolve) => { releaseRead = resolve; });
  h.setSource('active_session', pendingRead);
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2);

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true,
    'fixed tick remains scheduled while the serialized host read is outstanding');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'the fixed tick skips instead of queueing another activity read');
  h.watch({ req: 1 });
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 2,
    'explicit refresh reuses the outstanding activity read');
  releaseRead({ instances: [session('ses_activity_late', 'Late activity')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_activity_late'));
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true, 'fixed cadence starts the next read after settling');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((read) => read.item === 'active_session').length, 3,
    'stale generation cleanup cannot tear down the new activity owner');
});

test('invalid activity snapshot keeps the last running session', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [session('ses_keep_activity', 'Keep activity')] },
      chat_status: { instances: [] },
      question: { instances: [] }
    },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_keep_activity'));
  h.setSource('active_session', Promise.resolve({ unexpected: true }));

  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true);
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  const kept = listRows(h.takeSent()).find((row) => row.session_id === 'ses_keep_activity');
  assert.ok(kept);
  assert.ok(kept.session_flags & 1, 'malformed snapshot is not treated as a valid empty list');
});

test('late manual activity read cannot publish after switching to subscriptions', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [] },
      chats: { instances: [] },
      active_session: { instances: [] }
    },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));

  let releaseRead;
  const pendingRead = new Promise((resolve) => { releaseRead = resolve; });
  h.setSource('active_session', pendingRead);
  h.advanceTime(10000);
  assert.equal(h.runTimerWithDelay(10000), true);
  await new Promise((resolve) => setImmediate(resolve));

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 0 })) });
  assert.ok(h.subscriptions.some((entry) => entry.item === 'active_session'));
  h.takeSent();
  releaseRead({ instances: [session('ses_late_manual', 'Late manual')] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_late_manual'), false,
    'old manual generation cannot publish after the mode change');
});

test('stopped manual startup ignores late detail read results', async () => {
  const h = harness({
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    deferReads: ['chat_status', 'question']
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 0 })) });
  h.takeSent();
  h.resolveRead('chat_status', {
    instances: [chatStatusRow('ses_late', 'Late permission', { reason: 'Permission', permissionCount: 1 })]
  });
  h.resolveRead('question', { instances: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_late'), false,
    'old generation detail cannot publish after mode switch');
});

test('subagent setting defaults to Show, falls back on invalid values, persists, and injects', () => {
  const h = harness();
  h.fire('opencode', 'active_session', {
    instances: [session('ses_root', 'Root'), subagentSession('ses_child', 'ses_root', 'ses_root')]
  });
  let sessions = h.sessionMessages(h.takeSent());
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_root', 'ses_child']);
  assert.ok(sessions[1].flags & 0x10, 'default Show preserves child flag and row');

  h.handlers.showConfiguration();
  let html = decodeURIComponent(h.opened.pop().slice('data:text/html;charset=utf-8,'.length));
  assert.match(html, /var injectedSubagents = 'show';/);
  setSubagentMode(h, 'invalid');
  let settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.equal(settings.subagents, 'show');
  h.handlers.showConfiguration();
  html = decodeURIComponent(h.opened.pop().slice('data:text/html;charset=utf-8,'.length));
  assert.match(html, /var injectedSubagents = 'show';/);

  setSubagentMode(h, 'number');
  settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.equal(settings.subagents, 'number');
  h.handlers.showConfiguration();
  html = decodeURIComponent(h.opened.pop().slice('data:text/html;charset=utf-8,'.length));
  assert.match(html, /var injectedSubagents = 'number';/);
});

test('Show keeps fresh support activity out of history and preserves known roots across reload', () => {
  const now = Math.floor(Date.now() / 1000);
  const known = { ses_root: { name: 'Root history', updated: now } };
  for (let i = 0; i < 39; i++) {
    known['legacy_' + i] = { name: 'Legacy ' + i, updated: now - 100 - i };
  }
  const h = harness({ storage: { 'ocstatus.known.v1': JSON.stringify(known) } });
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_fresh_child', 'ses_root', 'ses_root')]
  });
  let sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions.some((entry) => entry.id === 'ses_fresh_child'), 'Show lists active child');
  let saved = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(saved.ses_fresh_child, undefined, 'fresh support child is not remembered');
  assert.ok(saved.ses_root, 'active support does not evict root history');

  h.fire('opencode', 'active_session', { instances: [] });
  sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions.some((entry) => entry.id === 'ses_fresh_child'), false,
    'finished support child disappears');
  saved = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(saved.ses_fresh_child, undefined);
  assert.ok(saved.ses_root);

  const reloaded = harness({ storage: Object.fromEntries(h.storage) });
  sessions = reloaded.sessionMessages(reloaded.takeSent());
  assert.equal(sessions.some((entry) => entry.id === 'ses_fresh_child'), false,
    'reload does not resurrect fresh support child');
  assert.ok(sessions.some((entry) => entry.id === 'ses_root'), 'root history survives reload');
});

test('legitimate reply history inherits active child classification', () => {
  const h = harness();
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_child', 'ses_root', 'ses_root')]
  });
  h.fire('opencode', 'reply', {
    instances: [reply('ses_child', 'msg_child', 'Remembered child reply')]
  });
  const known = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(known.ses_child.isSubagent, true);
  assert.equal(known.ses_child.rootSessionId, 'ses_root');
  assert.equal(known.ses_child.parentSessionId, 'ses_root');
  setSubagentMode(h, 'hide');
  assert.equal(h.sessionMessages(h.takeSent()).some((entry) => entry.id === 'ses_child'), false,
    'later hidden mode filters legitimate cached child history');
});

test('active child classification updates existing history without changing its identity or age', () => {
  const original = { name: 'Saved child title', updated: 1234567890 };
  const h = harness({ storage: {
    'ocstatus.known.v1': JSON.stringify({ ses_child: original })
  } });
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_child', 'ses_root', 'ses_root', 'Live tool name')]
  });
  const known = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(known.ses_child.name, original.name);
  assert.equal(known.ses_child.updated, original.updated);
  assert.equal(known.ses_child.isSubagent, true);
  assert.equal(known.ses_child.rootSessionId, 'ses_root');
  assert.equal(known.ses_child.parentSessionId, 'ses_root');
});

test('Hide removes active, completed, unread, question, permission, and cached child rows', () => {
  const h = harness();
  h.fire('agent', 'chats', { instances: [chat('ses_root', 'Root chat')] });
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_child', 'ses_root', 'ses_root')]
  });
  setSubagentMode(h, 'hide');
  assert.equal(h.sessionMessages(h.takeSent()).some((entry) => entry.id === 'ses_child'), false,
    'active child hidden immediately');
  h.fire('opencode', 'active_session', { instances: [] });
  const childStatus = chatStatusRow('ses_child', 'Child', {
    reason: 'Permission', permissionCount: 1, questionCount: 1,
    unread: true, messageId: 'msg_child'
  });
  childStatus.properties.is_subagent = { boolean: { value: true } };
  h.fire('opencode', 'chat_status', { instances: [childStatus] });
  h.fire('opencode', 'question', {
    instances: [question('ses_child', 'frm_child', [
      { key: 'choice', type: 'string', options: [{ value: 'yes', label: 'Yes' }] }
    ])]
  });
  h.fire('opencode', 'reply', { instances: [reply('ses_child', 'msg_child', 'Cached child reply')] });
  h.takeSent();
  h.watch({ req: 1 });
  let sessions = h.sessionMessages(h.takeSent());
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_root']);
  assert.equal(h.actions.length, 0, 'hiding did not dismiss child state');

  setSubagentMode(h, 'show');
  sessions = h.sessionMessages(h.takeSent());
  const child = sessions.find((entry) => entry.id === 'ses_child');
  assert.ok(child);
  assert.ok(child.flags & 0x20, 'child permission retained');
  assert.ok(child.flags & 0x04, 'child question retained');
  assert.ok(child.flags & 0x08, 'child unread/cache retained');
});

test('Number groups nested children, idle and absent roots, and deduplicates child IDs', () => {
  const h = harness();
  setSubagentMode(h, 'number');
  h.fire('agent', 'chats', { instances: [chat('ses_root2', 'Idle named root')] });
  h.fire('opencode', 'active_session', {
    instances: [
      session('ses_root1', 'Running root'),
      subagentSession('ses_child1', 'ses_root1', 'ses_root1'),
      subagentSession('ses_child2', 'ses_root1', 'ses_child1', 'Nested child', 'Waiting for input'),
      subagentSession('ses_child2', 'ses_root1', 'ses_child1', 'Duplicate child', 'Running'),
      subagentSession('ses_child3', 'ses_root2', 'ses_root2'),
      subagentSession('ses_child4', 'ses_absent', 'ses_absent')
    ]
  });
  const messages = h.takeSent();
  const sessions = h.sessionMessages(messages);
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_root1', 'ses_root2', 'ses_absent']);
  assert.equal(sessions[0].flags & 0x01, 0x01, 'root own run remains actual-running flag');
  assert.ok(sessions[0].flags & 0x40);
  assert.equal(messages.find((message) => message.session_id === 'ses_root1' && message.subagent_count).subagent_count, 2);
  assert.equal(sessions[1].name, 'Idle named root', 'idle root uses its own chat name');
  assert.equal(messages.find((message) => message.session_id === 'ses_root2' && message.subagent_count).subagent_count, 1);
  assert.equal(sessions[1].flags & 0x01, 0, 'child activity does not alter activeFor(root)');
  assert.ok(sessions[1].flags & 0x40, 'idle parent gets group display flag');
  assert.equal(sessions[2].name, 'ses_absent', 'unlisted root falls back to root ID');
  assert.equal(messages.find((message) => message.session_id === 'ses_absent' && message.subagent_count).subagent_count, 1);
  assert.equal(sessions.some((entry) => entry.id.indexOf('ses_child') === 0), false);
});

test('Number rejects malformed relationships and conflicting duplicate children safely', () => {
  const h = harness();
  setSubagentMode(h, 'number');
  const instances = [
    subagentSession('ses_proto', '__proto__', 'ses_root'),
    subagentSession('ses_constructor', 'constructor', 'ses_root'),
    subagentSession('ses_bad_space', 'bad id', 'ses_root'),
    subagentSession('ses_self', 'ses_self', 'ses_self'),
    subagentSession('ses_missing_root', undefined, 'ses_root'),
    subagentSession('ses_missing_parent', 'ses_root', undefined),
    subagentSession('ses_bad_parent', 'ses_root', 'bad parent'),
    subagentSession('ses_new_root', 'new', 'ses_root'),
    subagentSession('ses_conflict', 'ses_root1', 'ses_root1'),
    subagentSession('ses_conflict', 'ses_root2', 'ses_root2')
  ];
  h.fire('opencode', 'active_session', { instances });
  const messages = h.takeSent();
  assert.deepEqual(listRows(messages), [], 'invalid or ambiguous relationships create no root rows');
  assert.match(messages.slice().reverse().find((message) => message.list_end).status_text,
    /Update plugin for subagent counts/);
  assert.equal(Object.prototype.ses_proto, undefined, 'relationship data cannot mutate Object.prototype');
  assert.equal(Object.prototype.polluted, undefined);
});

test('Number counts before row cap, clamps wire count, changes signature, and clears zero count', () => {
  const h = harness();
  setSubagentMode(h, 'number');
  h.fire('agent', 'chats', { instances: [chat('ses_root', 'Root')] });
  const many = Array.from({ length: 260 }, (_, index) =>
    subagentSession('ses_child_' + index, 'ses_root', 'ses_root'));
  many.push(many[0]);
  h.fire('opencode', 'active_session', { instances: many });
  let messages = h.takeSent();
  let rootRow = listRows(messages).find((message) => message.session_id === 'ses_root');
  assert.ok(rootRow, 'group root survives the 20-row cap');
  assert.equal(rootRow.subagent_count, 255, '260 unique children clamp to uint8');
  assert.equal(listRows(messages).length, 1);
  assert.equal(messages.slice().reverse().find((message) => message.list_end).status_text, '1 active',
    'footer reports one grouped visible root, not 260 hidden children');

  h.fire('opencode', 'active_session', {
    instances: [many[0], subagentSession('ses_extra', 'ses_root', 'ses_root')]
  });
  messages = h.takeSent();
  rootRow = listRows(messages).find((message) => message.session_id === 'ses_root');
  assert.equal(rootRow.subagent_count, 2, 'count changes despite unchanged group flag');
  assert.ok(messages.some((message) => message.list_begin), 'count signature change sends a list');

  h.fire('opencode', 'active_session', { instances: [many[0]] });
  messages = h.takeSent();
  rootRow = listRows(messages).find((message) => message.session_id === 'ses_root');
  assert.equal(rootRow.subagent_count, 1, 'finished child decrements count');

  h.fire('opencode', 'active_session', { instances: [session('ses_root', 'Root')] });
  messages = h.takeSent();
  rootRow = listRows(messages).find((message) => message.session_id === 'ses_root');
  assert.equal(rootRow.subagent_count, undefined, 'zero count is implicit');
  assert.equal(rootRow.session_flags & 0x40, 0, 'group flag clears at zero');
});

test('Only-action promotes grouped root; unmapped legacy children warn only in Number', () => {
  const h = harness();
  setSubagentMode(h, 'number');
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ only_action: 1 })) });
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_child', 'ses_root', 'ses_root')]
  });
  let messages = h.takeSent();
  let sessions = h.sessionMessages(messages);
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_root']);
  assert.ok(sessions[0].flags & 0x40);

  h.fire('opencode', 'active_session', {
    instances: [
      subagentSession('ses_old_child'),
      subagentSession('ses_self_root', 'ses_self_root', 'ses_self_root')
    ]
  });
  messages = h.takeSent();
  assert.equal(h.sessionMessages(messages).length, 0, 'unmapped child is not promoted');
  assert.match(messages.find((message) => message.list_end).status_text, /Update plugin for subagent counts/);
  setSubagentMode(h, 'hide');
  messages = h.takeSent();
  assert.doesNotMatch(messages.find((message) => message.list_end).status_text, /Update plugin/);
  setSubagentMode(h, 'show');
  sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions.some((entry) => entry.id === 'ses_old_child'), 'Show remains compatible with older plugin');
});

test('unclassified legacy known-only rows stay hidden outside Show without losing metadata', () => {
  const now = Math.floor(Date.now() / 1000);
  const h = harness({ storage: {
    'ocstatus.known.v1': JSON.stringify({
      legacy: { name: 'Legacy cached row', updated: now },
      cachedChild: {
        name: 'Cached child', updated: now, isSubagent: true,
        rootSessionId: 'ses_root', parentSessionId: 'ses_root'
      },
      rememberedRoot: {
        name: 'Remembered root', updated: now, isSubagent: false,
        rootSessionId: 'rememberedRoot', parentSessionId: ''
      }
    }),
    'ocstatus.settings.v1': JSON.stringify({ subagents: 'number' })
  } });
  let sessions = h.sessionMessages(h.takeSent());
  assert.deepEqual(sessions.map((entry) => entry.id), ['rememberedRoot']);

  h.fire('agent', 'chats', { instances: [chat('ses_root', 'Root chat')] });
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_newChild', 'ses_root', 'ses_root')]
  });
  let known = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(known.ses_newChild, undefined, 'active support alone creates no history entry');
  const childStatus = chatStatusRow('ses_newChild', 'Cached child', {});
  childStatus.properties.is_subagent = { boolean: { value: true } };
  childStatus.properties.root_session_id = { longText: { text: 'ses_root' } };
  childStatus.properties.parent_session_id = { longText: { text: 'ses_root' } };
  h.fire('opencode', 'chat_status', { instances: [childStatus] });
  known = JSON.parse(h.storage.get('ocstatus.known.v1'));
  assert.equal(known.ses_root.isSubagent, false, 'authoritative chat root stays classified');
  assert.equal(known.ses_root.rootSessionId, 'ses_root');
  assert.equal(known.ses_newChild.isSubagent, true);
  assert.equal(known.ses_newChild.rootSessionId, 'ses_root');
  assert.equal(known.ses_newChild.parentSessionId, 'ses_root');

  setSubagentMode(h, 'hide');
  sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions.some((entry) => entry.id === 'cachedChild' || entry.id === 'legacy'), false);
  setSubagentMode(h, 'show');
  sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions.some((entry) => entry.id === 'legacy'), 'Show preserves legacy cache behavior');
});

test('grouped child activity does not make idle root steer dictated messages', async () => {
  const h = harness();
  setSubagentMode(h, 'number');
  h.fire('opencode', 'active_session', {
    instances: [subagentSession('ses_child', 'ses_root', 'ses_root')]
  });
  const root = h.sessionMessages(h.takeSent()).find((entry) => entry.id === 'ses_root');
  assert.ok(root.flags & 0x40);
  assert.equal(root.flags & 0x01, 0, 'aggregated flag is not root FLAG_RUNNING');

  h.watch({ send_prompt_begin: 1, session_id: 'ses_root', send_delivery: 0, send_prompt_count: 1 });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Queue this to the root.' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions[0].args.delivery, 'queue');
  assert.equal(h.actions[0].args.chat_id, 'ses_root');
});

test('root permission keeps priority; child permission and question never route to parent', async () => {
  const h = harness();
  setSubagentMode(h, 'number');
  h.fire('agent', 'chats', { instances: [chat('ses_root', 'Root')] });
  h.fire('opencode', 'active_session', {
    instances: [
      subagentSession('ses_child', 'ses_root', 'ses_root', 'Child', 'Waiting for input'),
      subagentSession('ses_old_child')
    ]
  });
  const rootStatus = chatStatusRow('ses_root', 'Root', {
    reason: 'Permission', permissionCount: 1
  });
  const childStatus = chatStatusRow('ses_child', 'Child', {
    reason: 'Permission', permissionCount: 1, questionCount: 1
  });
  childStatus.properties.is_subagent = { boolean: { value: true } };
  h.fire('opencode', 'chat_status', { instances: [rootStatus, childStatus] });
  h.fire('opencode', 'question', {
    instances: [question('ses_child', 'frm_child', [
      { key: 'choice', type: 'string', options: [{ value: 'yes', label: 'Yes' }] }
    ])]
  });
  h.setPermission({
    instances: [
      permissionRow('ses_child', 'Child', 'child_perm', 'shell', ['echo child']),
      permissionRow('ses_root', 'Root', 'root_perm', 'shell', ['echo root'])
    ]
  });
  const listMessages = h.takeSent();
  let sessions = h.sessionMessages(listMessages);
  const root = sessions.find((entry) => entry.id === 'ses_root');
  assert.ok(root.flags & 0x20, 'root permission priority retained');
  assert.ok(root.flags & 0x40, 'child activity grouped on root');
  assert.equal(root.flags & 0x04, 0, 'child question not bubbled to root');
  assert.equal(listMessages.slice().reverse().find((message) => message.list_end).status_text, '1 needs you',
    'root permission attention outranks unmapped-child warning');

  h.watch({ detail_req: 1, session_id: 'ses_root' });
  await new Promise((resolve) => setImmediate(resolve));
  let detail = h.takeSent().find((message) => message.detail_kind === 4);
  assert.ok(detail);
  assert.equal(detail.permission_request_id, 'root_perm');

  setSubagentMode(h, 'show');
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_child' });
  await new Promise((resolve) => setImmediate(resolve));
  detail = h.takeSent().find((message) => message.detail_kind === 4);
  assert.ok(detail, 'child permission remains stored');
  assert.equal(detail.permission_request_id, 'child_perm');
  h.setPermission({ instances: [permissionRow('ses_root', 'Root', 'root_perm', 'shell', ['echo root'])] });
  h.advanceTime(11000);
  h.watch({ detail_req: 1, session_id: 'ses_child' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.takeSent().some((message) => message.detail_kind === 2), 'child question remains stored');
  assert.equal(h.actions.length, 0, 'no question/permission was auto-dismissed');
});

test('opening a question shows its choices and submits the selected value', async () => {
  const h = harness();
  h.fire('opencode', 'question', {
    instances: [question('ses_q', 'frm_1', [{ key: 'choice', type: 'string', title: 'Choose', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] }])]
  });
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_q' });
  const messages = h.takeSent();
  const begin = messages.find((message) => message.detail_kind === 2);
  assert.ok(begin);
  assert.equal(begin.question_count, 2);
  assert.deepEqual(messages.filter((message) => message.choice_label).map((message) => message.choice_label), ['Yes', 'No']);

  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args)), {
    session_id: 'ses_q',
    form_id: 'frm_1',
    answer: { choice: 'no' }
  });
  assert.ok(h.takeSent().some((message) => message.result_ok === 1));
});

test('conditional fields are asked in order and free-form required fields stay on desktop', async () => {
  const h = harness();
  h.fire('opencode', 'question', {
    instances: [question('ses_q', 'frm_1', [
      { key: 'choice', type: 'string', title: 'Choose', options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] },
      { key: 'note', type: 'string', title: 'Note', required: true, when: [{ key: 'choice', op: 'eq', value: 'red' }] }
    ])]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_q' });
  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 1 });
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.detail_kind === 3), false, 'no desktop fallback');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args.answer)), { choice: 'blue' });
});

test('completed replies become attention dots until the session is opened', () => {
  const h = harness();
  h.fire('agent', 'chats', { instances: [chat('ses_a', 'Krtni Project')] });
  h.fire('agent', 'configured', { instances: [{ properties: { configured: { boolean: { value: true } } } }] });
  h.fire('opencode', 'active_session', { instances: [session('ses_a', 'Krtni Project')] });
  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_1', 'Done with the first pass.')] });
  h.fire('opencode', 'active_session', { instances: [] });

  let sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions[0].flags & 8, 'unviewed flag');
  assert.ok(sessions[0].flags & 2, 'attention flag');

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.detail_kind === 1));
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'Done with the first pass.'
  );
  const unviewed = JSON.parse(h.storage.get('ocstatus.unviewed.v1') || '{}');
  assert.equal(unviewed.ses_a, undefined);
});

test('multiselect choices toggle and only submit once Done is chosen', async () => {
  const h = harness();
  h.fire('opencode', 'question', {
    instances: [question('ses_q', 'frm_multi', [
      {
        key: 'tags',
        type: 'multiselect',
        title: 'Tags',
        required: true,
        minItems: 1,
        options: [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }]
      }
    ])]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_q' });
  let begin = h.takeSent().find((message) => message.detail_kind === 2);
  assert.equal(begin.question_multi, 1);
  assert.equal(begin.question_count, 3);

  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 0 });
  let messages = h.takeSent();
  begin = messages.find((message) => message.detail_kind === 2);
  assert.equal(begin.question_count, 3);
  assert.equal(messages.find((message) => message.choice_index === 0).choice_flags, 1);

  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 1 });
  h.takeSent();
  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 1 });
  h.takeSent();
  h.watch({ answer_req: 1, session_id: 'ses_q', choice_index: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args.answer)), { tags: ['alpha'] });
});

test('a session that leaves the active map gets an unviewed dot and keeps its name', () => {
  const h = harness();
  h.fire('agent', 'chats', { instances: [chat('ses_a', 'Krtni Project')] });
  h.fire('opencode', 'active_session', { instances: [session('ses_a', 'Krtni Project')] });
  h.takeSent();
  h.fire('opencode', 'active_session', { instances: [] });
  const sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'ses_a');
  assert.equal(sessions[0].name, 'Krtni Project');
  assert.ok(sessions[0].flags & 8);
});

test('replies source supplies latest replies for non-default sessions', async () => {
  const h = harness();
  h.setReplies({
    instances: [
      replyRow('ses_a', 'Krtni Project', 'msg_a', 'First session reply'),
      replyRow('ses_b', 'Website changes', 'msg_b', 'Second session reply', true)
    ]
  });

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.detail_kind === 1));
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'First session reply'
  );
  assert.equal(
    messages.some((message) => message.detail_kind === 3 && message.detail_status !== 'Loading'),
    false
  );
});

test('an uncached detail reads replies with a one-shot subscription', async () => {
  const h = harness();
  delete h.Pebble.readSource;

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  const loading = h.takeSent();
  assert.ok(loading.some((message) => message.detail_kind === 3 && message.detail_status === 'Loading'));
  assert.equal(loading.some((message) => /not in the plugin/.test(message.detail_text || '')), false);

  const oneShot = h.subscriptions.filter((entry) => entry.item === 'replies').pop();
  assert.ok(oneShot);
  oneShot.onData({
    instances: [replyRow('ses_a', 'Krtni Project', 'msg_a', 'Reply from one-shot read')]
  });
  await new Promise((resolve) => setImmediate(resolve));

  const messages = h.takeSent();
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'Reply from one-shot read'
  );
  assert.equal(h.subscriptions.filter((entry) => entry.item === 'replies').length, 1);
});

test('running sessions show the spinner instead of an unread dot', () => {
  const h = harness();
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Running chat', {
      reason: 'Unread', unread: true, messageId: 'msg_1'
    })]
  });
  h.fire('opencode', 'active_session', { instances: [session('ses_a', 'Running chat')] });
  const sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions.length, 1);
  assert.ok(sessions[0].flags & 1, 'running flag');
  assert.equal(sessions[0].flags & 8, 0, 'no unread dot while running');
  assert.equal(sessions[0].flags & 2, 0, 'no attention count while running');
});

test('chat status drives permission, question, and unread badge flags', () => {
  const h = harness();
  h.fire('opencode', 'chat_status', {
    instances: [
      chatStatusRow('ses_perm', 'Permission chat', { reason: 'Permission', permissionCount: 1 }),
      chatStatusRow('ses_ask', 'Question chat', { reason: 'Question', questionCount: 1 }),
      chatStatusRow('ses_unread', 'Unread chat', { reason: 'Unread', unread: true, messageId: 'msg_u' })
    ]
  });
  const sessions = h.sessionMessages(h.takeSent());
  const flags = Object.fromEntries(sessions.map((session) => [session.id, session.flags]));
  assert.ok(flags.ses_perm & 0x20, 'permission badge');
  assert.ok(flags.ses_ask & 0x04, 'question badge');
  assert.ok(flags.ses_unread & 0x08, 'unread badge');
  assert.ok(flags.ses_perm & 0x02, 'permission attention');
});

test('closing detail lets later chat status replies become unviewed', () => {
  const h = harness();
  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_1', 'First reply')] });
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Krtni Project', {
      reason: 'Unread', unread: true, messageId: 'msg_1'
    })]
  });
  let sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions[0].flags & 8, 'initial unread dot');

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.watch({ detail_close: 1, session_id: 'ses_a' });
  h.takeSent();
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Krtni Project', {
      reason: 'Unread', unread: true, messageId: 'msg_2'
    })]
  });
  h.watch({ req: 1 });
  sessions = h.sessionMessages(h.takeSent());
  assert.ok(sessions[0].flags & 8, 'new reply after closing detail is unviewed');
});

test('mark_read from the watch marks the displayed message read', async () => {
  const h = harness();
  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_1', 'First reply')] });
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Krtni Project', {
      reason: 'Unread', unread: true, messageId: 'msg_1'
    })]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.watch({ mark_read: 1, session_id: 'ses_a', detail_message_id: 'msg_1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0])), {
    plugin: OPENCODE_UUID,
    action: 'mark_chat_read',
    args: { session_id: 'ses_a', message_id: 'msg_1' }
  });
  const sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions[0].flags & 8, 0, 'unread dot cleared');
});

test('long-press clears a completed session without opening it', async () => {
  const h = harness();
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Krtni Project', {
      reason: 'Unread', unread: true, messageId: 'msg_1'
    })]
  });
  h.takeSent();

  h.watch({ clear_completed: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0])), {
    plugin: OPENCODE_UUID,
    action: 'mark_chat_read',
    args: { session_id: 'ses_a', message_id: 'msg_1' }
  });
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.clear_ok === 1));
  let sessions = h.sessionMessages(messages);
  assert.equal(sessions[0].flags & 8, 0, 'unread dot cleared');
  assert.equal(sessions[0].flags & 2, 0, 'attention cleared');

  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_a', 'Krtni Project', {
      reason: 'Unread', unread: true, messageId: 'msg_1'
    })]
  });
  h.watch({ req: 1 });
  sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions[0].flags & 8, 0, 'stale status does not restore the dot');
});

test('replies source is subscribed and cached replies survive an empty refresh', () => {
  const h = harness();
  assert.ok(h.subscriptions.some((entry) => entry.category === 'opencode' && entry.item === 'replies'));
  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_1', 'First reply')] });
  h.fire('opencode', 'replies', { instances: [replyRow('ses_a', 'Krtni Project', 'msg_1', 'First reply')] });
  h.takeSent();

  h.fire('opencode', 'replies', { instances: [] });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.detail_kind === 1));
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'First reply'
  );
});

test('an exhausted reply search explains the limit even for the default session', async () => {
  const h = harness();
  h.setReplies({ instances: [{
    instanceId: 'ses_a',
    properties: {
      session_id: { longText: { text: 'ses_a' } },
      is_default: { boolean: { value: true } },
      status: { longText: { text: 'Reply unavailable' } }
    }
  }] });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise(resolve => setImmediate(resolve));
  const messages = h.takeSent();
  assert.ok(messages.some(m => m.detail_status === 'Reply unavailable' && /latest 20/.test(m.detail_text)));
  assert.equal(messages.some(m => m.detail_status === 'No reply'), false);
});

test('a cached entry without text is refreshed before showing no reply', async () => {
  const h = harness();
  h.fire('opencode', 'replies', {
    instances: [{
      instanceId: 'ses_a',
      properties: {
        session_id: { longText: { text: 'ses_a' } },
        status: { shortText: { text: 'Idle' }, longText: { text: 'No reply' } }
      }
    }]
  });
  h.takeSent();
  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_1', 'Fresh reply')] });

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.detail_kind === 1));
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'Fresh reply'
  );
});

test('opening a cached reply refreshes it from the replies source', async () => {
  const h = harness();
  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_old', 'Old reply')] });
  h.fire('opencode', 'replies', {
    instances: [replyRow('ses_a', 'Krtni Project', 'msg_old', 'Old reply')]
  });
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.setReplies({ instances: [replyRow('ses_a', 'Krtni Project', 'msg_new', 'Newest reply')] });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));

  const messages = h.takeSent();
  const starts = messages.map((message, index) => message.detail_kind === 1 ? index : -1)
    .filter((index) => index >= 0);
  assert.equal(starts.length, 2, 'cached reply then fresh reply');
  const chunks = messages.slice(starts[starts.length - 1])
    .filter((message) => message.reply_chunk)
    .map((message) => message.reply_chunk).join('');
  assert.equal(chunks, 'Newest reply');
});

test('deferred replies read cannot replace intervening push at older or tied timestamp', async () => {
  for (const delayedTimestamp of [1700000000, 1800000000]) {
    const h = harness({ deferReads: ['replies'] });
    const old = replyRow('ses_a', 'Project', 'msg_z', 'Old snapshot');
    old.properties.updated.timestamp.value = 1700000000;
    h.fire('opencode', 'replies', { instances: [old] });
    h.takeSent();
    h.watch({ detail_req: 1, session_id: 'ses_a' });

    const pushed = replyRow('ses_a', 'Project', 'msg_a', 'Pushed canonical');
    pushed.properties.updated.timestamp.value = 1800000000;
    h.fire('opencode', 'replies', { instances: [pushed] });
    const delayed = replyRow('ses_a', 'Project', 'msg_z', 'Delayed stale read');
    delayed.properties.updated.timestamp.value = delayedTimestamp;
    h.resolveRead('replies', { instances: [delayed] });
    await new Promise((resolve) => setImmediate(resolve));

    const messages = h.takeSent();
    const starts = messages.filter((message) => message.detail_kind === 1);
    assert.equal(starts.length, 2, 'stale forced read did not trigger third transfer');
    const frames = replyFrames(messages);
    assert.equal(frames.filter((message) => message.reply_chunk)
      .map((message) => message.reply_chunk).join(''), 'Pushed canonical');
  }
});

test('deferred focused reply read preserves older/tied push and accepts newer timestamp', async () => {
  for (const delayedUpdated of [1700000000, 1800000000, 1900000000]) {
    const h = harness({ deferReads: ['replies', 'reply'] });
    const seed = reply('ses_a', 'msg_z', 'Seed content');
    seed.properties.updated.timestamp.value = 1700000000;
    h.fire('opencode', 'reply', { instances: [seed] });
    h.takeSent();
    h.watch({ detail_req: 1, session_id: 'ses_a' });

    const repliesRead = replyRow('ses_a', 'Krtni Project', 'msg_z', 'Seed content', true);
    repliesRead.properties.updated.timestamp.value = 1700000000;
    h.resolveRead('replies', { instances: [repliesRead] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(h.deferredReads.some((read) => read.item === 'reply'), 'focused forced read pending');

    const pushed = reply('ses_a', 'msg_a', 'Pushed content');
    pushed.properties.updated.timestamp.value = 1800000000;
    h.fire('opencode', 'reply', { instances: [pushed] });
    const acceptRead = delayedUpdated > 1800000000;
    const delayed = reply('ses_a', 'msg_z', acceptRead ? 'Read is newer' : 'Delayed stale reply');
    delayed.properties.updated.timestamp.value = delayedUpdated;
    h.resolveRead('reply', { instances: [delayed] });
    await new Promise((resolve) => setImmediate(resolve));

    const messages = h.takeSent();
    const frames = replyFrames(messages);
    const visible = frames.filter((message) => message.reply_chunk)
      .map((message) => message.reply_chunk).join('');
    assert.equal(visible, acceptRead ? 'Read is newer' : 'Pushed content');
    assert.equal(messages.filter((message) => message.detail_kind === 1).length,
      acceptRead ? 3 : 2,
      'only canonical visible updates trigger reply transfers');
  }
});

test('focused read does not replace equal-second canonical replies message ID', async () => {
  const h = harness();
  const canonical = replyRow('ses_a', 'Project', 'msg_new', 'Newest per-session reply', true);
  canonical.properties.updated.timestamp.value = 1800000000;
  h.setReplies({ instances: [canonical] });
  const focused = reply('ses_a', 'msg_old', 'Old focused-source reply');
  focused.properties.updated.timestamp.value = 1800000000;
  h.setReply({ instances: [focused] });
  h.fire('opencode', 'replies', { instances: [canonical] });
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  const messages = h.takeSent();
  const headers = messages.filter((message) => message.detail_kind === 1);
  assert.equal(headers.length, 1, 'stale secondary read emitted no extra reply transfer');
  assert.equal(headers[0].detail_message_id, 'msg_new');
  assert.equal(messages.some((message) => message.detail_message_id === 'msg_old'), false);
  assert.equal(messages.filter((message) => message.reply_chunk)
    .map((message) => message.reply_chunk).join(''), 'Newest per-session reply');
});

test('reply packing honors byte cap, inbox budget, and Unicode codepoint boundaries', async () => {
  for (const cap of [1855, 4399]) {
    for (const [label, text] of [
      ['ASCII', 'a'.repeat(4096)],
      ['CJK', '界'.repeat(4096)],
      ['emoji', '\u{1F642}'.repeat(4096)],
      ['surrogate boundary', 'a'.repeat(379) + '\u{1F642}' + 'b'.repeat(20)]
    ]) {
      const h = harness();
      const inboxSize = cap === 1855 ? 512 : 1024;
      h.watch({ req: 1, reply_cap: cap, inbox_size: inboxSize });
      h.setReplies({ instances: [replyRow('ses_a', 'Project', 'msg_a', text)] });
      h.watch({ detail_req: 1, session_id: 'ses_a' });
      await new Promise((resolve) => setImmediate(resolve));
      const frames = replyFrames(h.takeSent());
      assert.ok(frames.length > 0, `${label}/${cap}: reply header missing`);
      const chunks = frames.filter((message) => message.reply_chunk).map((message) => message.reply_chunk);
      const assembled = chunks.join('');
      const expected = utf8Prefix(text, cap);
      assert.equal(assembled, expected, `${label}/${cap}: assembled capped prefix`);
      assert.equal(assembled.indexOf('\uFFFD'), -1, `${label}/${cap}: no replacement character`);
      assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= 380), `${label}/${cap}: byte limit`);
      assert.ok(frames.every((message) => dictionaryBytes(message) <= inboxSize), `${label}/${cap}: inbox limit`);
    }
  }
});

test('reply fallback cap is 1855 bytes and non-Aplite 4096 ASCII uses 11 chunks', async () => {
  const h = harness();
  h.setReplies({ instances: [replyRow('ses_a', 'Project', 'msg_a', 'x'.repeat(4096))] });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  let frames = replyFrames(h.takeSent());
  assert.equal(frames.filter((message) => message.reply_chunk).length, 5);
  assert.equal(frames.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join('').length, 1855);

  h.watch({ req: 1, reply_cap: 4399, inbox_size: 1024 });
  h.setReplies({ instances: [replyRow('ses_a', 'Project', 'msg_b', 'x'.repeat(4096))] });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  await new Promise((resolve) => setImmediate(resolve));
  frames = replyFrames(h.takeSent());
  assert.equal(frames.filter((message) => message.reply_chunk).length, 11);
  assert.equal(frames.length, 13, 'header + 11 chunks + end');
  assert.equal(frames.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join('').length, 4096);
});

test('reopening detail forces cached identical reply delivery', () => {
  const h = harness();
  h.fire('opencode', 'replies', {
    instances: [replyRow('ses_a', 'Project', 'msg_a', 'Same visible reply')]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  assert.equal(replyFrames(h.takeSent()).filter((message) => message.detail_kind === 1).length, 1);
  h.watch({ detail_close: 1, session_id: 'ses_a' });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  assert.equal(replyFrames(h.takeSent()).filter((message) => message.detail_kind === 1).length, 1);
});

test('reply packing preserves maximum supported ID and rejects IDs without safe payload room', async () => {
  const id = 's'.repeat(63);
  const h = harness();
  h.watch({ req: 1, reply_cap: 4399, inbox_size: 512 });
  h.setReplies({ instances: [replyRow(id, 'Project', 'msg_a', 'x'.repeat(4096))] });
  h.watch({ detail_req: 1, session_id: id });
  await new Promise((resolve) => setImmediate(resolve));
  let frames = replyFrames(h.takeSent());
  assert.ok(frames.length > 0);
  assert.ok(frames.every((message) => dictionaryBytes(message) <= 512));
  assert.ok(frames.every((message) => message.session_id === id));
  const maxIdChunks = frames.filter((message) => message.reply_chunk);
  assert.equal(Buffer.byteLength(maxIdChunks[0].reply_chunk, 'utf8'), 380);
  assert.ok(maxIdChunks.every((message) => Buffer.byteLength(message.reply_chunk, 'utf8') <= 380));

  h.watch({ req: 1, reply_cap: 4399, inbox_size: 1 });
  const tooLongId = id + 'x';
  h.setReplies({ instances: [replyRow(tooLongId, 'Project', 'msg_b', 'reply text')] });
  h.watch({ detail_req: 1, session_id: tooLongId });
  await new Promise((resolve) => setImmediate(resolve));
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.reply_chunk !== undefined), false);
  assert.equal(sent.some((message) => message.detail_kind === 3), false,
    'unsupported ID is not used to route an error to the wrong session');
});

test('identical focused poll emits no list frames, with five-minute full resync', async () => {
  const h = harness({
    now: 1700000000000,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) },
    sources: {
      configured: { instances: [{ properties: { configured: { boolean: { value: true } } } }] },
      chats: { instances: [chat('ses_a', 'Polled chat')] },
      active_session: { instances: [session('ses_a', 'Polled chat')] },
      chat_status: { instances: [] },
      question: { instances: [] }
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.takeSent();

  h.advanceTime(10000);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.takeSent().length, 0, 'identical second poll emits zero frames');

  h.advanceTime(290000);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.takeSent().some((message) => message.list_begin), 'five-minute full list resync');
});

test('same-length reply corrections and visible metadata changes resend, duplicates do not', () => {
  const h = harness();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.takeSent();
  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_a', 'First text')] });
  assert.ok(h.takeSent().some((message) => message.detail_kind === 1));
  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_a', 'Other text')] });
  assert.ok(h.takeSent().some((message) => message.detail_kind === 1), 'same-length correction');
  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_a', 'Other text')] });
  assert.equal(h.takeSent().some((message) => message.detail_kind === 1), false, 'duplicate suppressed');
  const titleChange = reply('ses_a', 'msg_a', 'Other text');
  titleChange.properties.name.longText.text = 'Changed title';
  h.fire('opencode', 'reply', { instances: [titleChange] });
  assert.ok(h.takeSent().some((message) => message.detail_kind === 1), 'title change');
});

test('tail-only growth past reply capacity deduplicates; status and completion still update', () => {
  const h = harness();
  h.watch({ req: 1, reply_cap: 1855, inbox_size: 512 });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.takeSent();
  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_a', 'x'.repeat(1855) + 'A')] });
  assert.ok(h.takeSent().some((message) => message.detail_kind === 1));

  h.fire('opencode', 'reply', { instances: [reply('ses_a', 'msg_a', 'x'.repeat(1855) + 'B')] });
  assert.equal(h.takeSent().some((message) => message.detail_kind === 1), false,
    'unrendered tail growth does not retransmit');

  const changed = reply('ses_a', 'msg_a', 'x'.repeat(1855) + 'B', false);
  changed.properties.status.longText.text = 'Writing';
  changed.properties.status.shortText.text = 'Writing';
  h.fire('opencode', 'reply', { instances: [changed] });
  assert.ok(h.takeSent().some((message) => message.detail_kind === 1),
    'completion/status changes remain visible updates');
});

test('older focused reply push keeps newer canonical content and emits no duplicate frames', () => {
  const h = harness();
  const newer = replyRow('ses_a', 'Project', 'msg_z', 'Canonical newer reply');
  newer.properties.updated.timestamp.value = 1800000000;
  h.fire('opencode', 'replies', { instances: [newer] });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  assert.equal(replyFrames(h.takeSent()).filter((message) => message.detail_kind === 1).length, 1);

  const olderPush = reply('ses_a', 'msg_a', 'Old focused push');
  olderPush.properties.updated.timestamp.value = 1700000000;
  h.fire('opencode', 'reply', { instances: [olderPush] });
  const afterOldPush = h.takeSent();
  assert.equal(afterOldPush.some((message) => message.detail_kind === 1), false);
  assert.equal(h.sessionMessages(afterOldPush).length, 0,
    'older reply metadata does not force unrelated list changes');
});

test('older reply snapshots cannot replace newer timestamps or lexical message IDs', () => {
  const h = harness();
  const newer = replyRow('ses_a', 'Project', 'msg_z', 'Newer content');
  newer.properties.updated.timestamp.value = 1800000000;
  const older = replyRow('ses_a', 'Project', 'msg_a', 'Older content');
  older.properties.updated.timestamp.value = 1700000000;
  h.fire('opencode', 'replies', { instances: [newer] });
  h.fire('opencode', 'replies', { instances: [older] });
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  const cached = replyFrames(h.takeSent());
  assert.equal(cached.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''), 'Newer content');
});

test('failed reply frame clears dedupe marker for same-content retransmission', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_a', 'Project', 'msg_a', 'Retry this reply');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.takeSent();
  h.ackNext(new Error('injected send failure'));
  h.fire('opencode', 'reply', { instances: [value] });
  const retry = h.takeSent();
  h.ackAll();
  retry.push(...h.takeSent());
  assert.ok(retry.some((message) => message.detail_kind === 1), 'same content retransmitted');
});

test('slow AppMessage acknowledgements preserve cached then fresh reply transfer order', async () => {
  const h = harness({ deferAcks: true });
  h.setReplies({ instances: [replyRow('ses_a', 'Project', 'msg_old', 'Old cached reply')] });
  h.fire('opencode', 'replies', { instances: [replyRow('ses_a', 'Project', 'msg_old', 'Old cached reply')] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  const cachedHeader = h.pendingAcks[0];
  assert.ok(cachedHeader, 'cached transfer started');
  const cachedTransfer = h.takeSent();
  const sentBeforeFresh = cachedTransfer;
  assert.equal(sentBeforeFresh[0].detail_kind, 1);
  h.setReplies({ instances: [replyRow('ses_a', 'Project', 'msg_new', 'Fresh corrected reply')] });
  h.fire('opencode', 'replies', { instances: [replyRow('ses_a', 'Project', 'msg_new', 'Fresh corrected reply')] });
  await new Promise((resolve) => setImmediate(resolve));
  // Fresh transfer queues behind cached one while its first frame is still unacknowledged.
  h.ackAll();
  const delivered = cachedTransfer.concat(h.takeSent());
  const starts = delivered.map((message, index) => message.detail_kind === 1 ? index : -1)
    .filter((index) => index >= 0);
  assert.equal(starts.length, 2);
  const last = replyFrames(delivered.slice(starts[1]));
  assert.equal(last.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''), 'Fresh corrected reply');
});

test('question text and answer descriptions are sent to the watch', () => {
  const h = harness();
  const questionText = 'I found an uncommitted user edit in games/catan/info.json: the tagline is now "Trade, build, settle. But hexagons." Include it in this deploy or leave it uncommitted?';
  const field = {
    key: 'tagline',
    type: 'string',
    title: 'Uncommitted tagline',
    description: questionText,
    options: [
      { value: 'include', label: 'Include it', description: 'Commit the tagline change and deploy it with the new theme.' },
      { value: 'leave', label: 'Leave it uncommitted', description: 'Deploy only the theme and cache-busting changes; keep the tagline edit local.' }
    ]
  };
  h.fire('opencode', 'question', {
    instances: [question('ses_q', 'frm_1', [field])]
  });
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_q' });
  const messages = h.takeSent();
  const begin = messages.find((message) => message.detail_kind === 2);
  assert.ok(begin);
  assert.ok(begin.question_description_count > 1);
  assert.equal(
    messages.filter((message) => message.question_description_chunk)
      .sort((a, b) => a.question_description_index - b.question_description_index)
      .map((message) => message.question_description_chunk).join(''),
    questionText
  );

  h.watch({ choice_detail_req: 1, session_id: 'ses_q', choice_index: 0 });
  const detail = h.takeSent().find((message) => message.choice_detail === 1);
  assert.ok(detail);
  assert.equal(detail.choice_index, 0);
  assert.equal(detail.choice_label, 'Include it');
  assert.equal(detail.choice_description, 'Commit the tagline change and deploy it with the new theme.');
});

test('showConfiguration opens the on-device settings page', () => {
  const h = harness();
  h.handlers.showConfiguration();
  assert.equal(h.opened.length, 1);
  assert.ok(h.opened[0].indexOf('data:text/html;charset=utf-8,') === 0);
  const html = decodeURIComponent(h.opened[0].slice('data:text/html;charset=utf-8,'.length));
  assert.match(html, /var injectedRate = Number\('0'\);/);
  assert.match(html, /var injectedOnly = '0';/);
  assert.match(html, /var injectedMarkRead = Number\('0'\);/);
  assert.match(html, /<h1>OpenCode Status<\/h1>/);
  assert.ok(html.indexOf('>Continue\nYes\nNo\nRun tests</textarea>') !== -1);
});

test('canned replies are configurable, normalized, and sent on request', () => {
  const h = harness();
  h.handlers.webviewclosed({
    response: encodeURIComponent(JSON.stringify({
      canned_replies: [' Continue ', '', 'Run tests', 'Run tests', 'x'.repeat(100)]
    }))
  });
  const settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.deepEqual(settings.canned_replies, ['Continue', 'Run tests', 'x'.repeat(80)]);

  h.takeSent();
  h.watch({ canned_req: 1 });
  const messages = h.takeSent();
  assert.equal(messages.find((message) => message.canned_begin).canned_count, 3);
  assert.deepEqual(
    messages.filter((message) => message.canned_text).map((message) => message.canned_text),
    ['Continue', 'Run tests', 'x'.repeat(80)]
  );
  assert.equal(messages.find((message) => message.canned_end).canned_count, 3);
});

test('empty canned replies are sent as an empty table', () => {
  const h = harness();
  h.handlers.webviewclosed({
    response: encodeURIComponent(JSON.stringify({ canned_replies: [] }))
  });
  h.takeSent();
  h.watch({ canned_req: 1 });
  const messages = h.takeSent();
  assert.ok(messages.some((message) => message.canned_begin));
  assert.equal(messages.some((message) => message.canned_text), false);
  assert.equal(messages.find((message) => message.canned_end).canned_count, 0);
});

test('concurrent detail opens share one one-shot replies read', async () => {
  const h = harness();
  delete h.Pebble.readSource;
  const before = h.subscriptions.filter((entry) => entry.item === 'replies').length;

  h.watch({ detail_req: 1, session_id: 'ses_a' });
  h.watch({ detail_req: 1, session_id: 'ses_b' });
  const during = h.subscriptions.filter((entry) => entry.item === 'replies');
  assert.equal(during.length, before + 1);
  const oneShot = during[during.length - 1];

  oneShot.onData({
    instances: [
      replyRow('ses_a', 'Krtni Project', 'msg_a', 'First reply'),
      replyRow('ses_b', 'Website changes', 'msg_b', 'Second reply')
    ]
  });
  await new Promise((resolve) => setImmediate(resolve));

  const messages = h.takeSent();
  assert.equal(
    messages.filter((message) => message.reply_chunk).map((message) => message.reply_chunk).join(''),
    'Second reply'
  );
});

test('a retired plugin source resubscribes after a delay', () => {
  const h = harness();
  const replied = h.subscriptions.filter((entry) => entry.item === 'replies').pop();
  assert.ok(replied);
  replied.onError({
    code: 'UNKNOWN',
    message: 'OpenCode was updated or removed; subscribe again'
  });
  assert.ok(h.subscriptions.length > 0, 'no immediate restart');
  h.runTimers();
  h.runTimerWithDelay(1500);
  assert.ok(h.subscriptions.some((entry) => entry.item === 'replies'), 'subscriptions restored');
});

test('healthy unrelated source data does not cancel a retired source reconnect', () => {
  const h = harness();
  const retired = h.subscriptions.filter((entry) => entry.item === 'replies').pop();
  assert.ok(retired);
  retired.onError({
    code: 'UNKNOWN',
    message: 'OpenCode was updated or removed; subscribe again'
  });

  h.fire('agent', 'chats', { instances: [chat('ses_healthy', 'Healthy chat')] });
  h.runTimers();
  assert.equal(h.subscriptions.includes(retired), false,
    'healthy chats data leaves the reconnect timer armed');
  h.runTimerWithDelay(1500);
  assert.ok(h.subscriptions.some((entry) => entry.item === 'replies'), 'subscriptions restored');
});

test('only-action filter hides read sessions and persists', () => {
  const h = harness();
  h.fire('agent', 'chats', {
    instances: [chat('ses_a', 'Active chat'), chat('ses_b', 'Unread chat'), chat('ses_c', 'Read chat')]
  });
  h.fire('opencode', 'active_session', { instances: [session('ses_a', 'Active chat')] });
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_b', 'Unread chat', {
      reason: 'Unread', unread: true, messageId: 'msg_b'
    })]
  });
  h.takeSent();

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 0, only_action: 1 })) });
  let sessions = h.sessionMessages(h.takeSent());
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_a', 'ses_b']);
  let settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.equal(settings.only_action, 1);
  assert.equal(settings.poll_rate, 0);

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 0, only_action: 0 })) });
  sessions = h.sessionMessages(h.takeSent());
  assert.deepEqual(sessions.map((entry) => entry.id), ['ses_a', 'ses_b', 'ses_c']);
  settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.equal(settings.only_action, 0);
});

test('custom poll rate stops subscriptions and reads sources on its own', async () => {
  const h = harness();
  h.setSource('configured', { instances: [{
    properties: { configured: { boolean: { value: true } } }
  }] });
  h.setSource('chats', { instances: [chat('ses_a', 'Polled chat')] });
  h.setSource('active_session', { instances: [session('ses_a', 'Polled chat')] });
  h.setSource('chat_status', { instances: [chatStatusRow('ses_a', 'Polled chat')] });
  h.setSource('question', { instances: [] });
  h.takeSent();
  assert.ok(h.subscriptions.length > 0);

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10, only_action: 0 })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.subscriptions.length, 0, 'subscriptions stopped');
  const sessions = h.sessionMessages(h.takeSent());
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'ses_a');

  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 0, only_action: 0 })) });
  assert.ok(h.subscriptions.length > 0, 'subscriptions restored');
});

test('mark-read-after dismisses old unread replies on load', async () => {
  const h = harness();
  h.handlers.webviewclosed({
    response: encodeURIComponent(JSON.stringify({ mark_read_after: 900 }))
  });
  const now = Math.floor(Date.now() / 1000);
  h.fire('opencode', 'chat_status', {
    instances: [
      chatStatusRow('ses_old', 'Old unread', {
        reason: 'Unread', unread: true, messageId: 'msg_old', updated: 1700000000
      }),
      chatStatusRow('ses_new', 'Fresh unread', {
        reason: 'Unread', unread: true, messageId: 'msg_new', updated: now
      }),
      chatStatusRow('ses_perm', 'Permission unread', {
        reason: 'Permission', unread: true, permissionCount: 1,
        messageId: 'msg_perm', updated: 1700000000
      })
    ]
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].action, 'mark_chat_read');
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args)), {
    session_id: 'ses_old',
    message_id: 'msg_old'
  });
  const sessions = h.sessionMessages(h.takeSent());
  const flags = Object.fromEntries(sessions.map((session) => [session.id, session.flags]));
  assert.equal(flags.ses_old & 8, 0, 'old unread cleared');
  assert.ok(flags.ses_new & 8, 'fresh unread kept');
  assert.ok(flags.ses_perm & 0x20, 'permission kept');
  const settings = JSON.parse(h.storage.get('ocstatus.settings.v1'));
  assert.equal(settings.mark_read_after, 900);
});

test('permission detail routes before replies and approves once', async () => {
  const h = harness();
  h.setPermission({
    instances: [permissionRow('ses_p', 'Project', 'perm_1', 'shell', ['git push'])]
  });
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_p', 'Project', { reason: 'Permission', permissionCount: 1 })]
  });
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_p' });
  await new Promise((resolve) => setImmediate(resolve));
  const detail = h.takeSent().find((message) => message.detail_kind === 4);
  assert.ok(detail);
  assert.equal(detail.permission_request_id, 'perm_1');
  assert.match(detail.detail_text, /Action: shell/);
  assert.match(detail.detail_text, /git push/);

  h.watch({
    permission_decision: 1,
    session_id: 'ses_p',
    permission_request_id: 'perm_1',
    permission_choice: 0
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions[0].action, 'approve_permission');
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args)), {
    session_id: 'ses_p',
    request_id: 'perm_1',
    decision: 'once'
  });
  assert.ok(h.takeSent().some((message) => message.result_ok === 1));
});

test('dictated reply uploads and steers the selected session', async () => {
  const h = harness();
  h.takeSent();
  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_send',
    send_delivery: 1,
    send_prompt_count: 2
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Please ' });
  h.watch({ send_prompt_index: 1, send_prompt_chunk: 'continue.' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.actions.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].args)), {
    message: 'Please continue.',
    chat_id: 'ses_send',
    delivery: 'steer'
  });
  const result = h.takeSent().find((message) => message.send_ok !== undefined);
  assert.ok(result);
  assert.equal(result.send_ok, 1);
  assert.equal(result.session_id, 'ses_send');
});

test('incomplete dictated reply is rejected without invoking an action', async () => {
  const h = harness();
  h.takeSent();
  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_send',
    send_delivery: 0,
    send_prompt_count: 2
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'partial' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.actions.length, 0);
  const result = h.takeSent().find((message) => message.send_ok !== undefined);
  assert.ok(result);
  assert.equal(result.send_ok, 0);
});

test('missing plugin sends a clear status and no subscriptions', () => {
  const h = harness({ installed: false });
  assert.equal(h.subscriptions.length, 0);
  const messages = h.takeSent();
  const end = messages.find((message) => message.list_end);
  assert.equal(end.status_text, 'No OC plugin');
});

function bundledPlugin(sources = [
  { category: 'agent', items: ['chats'] },
  { category: 'opencode', items: ['replies', 'reply'] }
]) {
  return { uuid: BUNDLED_OPENCODE_UUID, name: 'OpenCode Status', sources };
}

function openReplyStorage(token, sessionId, expiresAt) {
  return {
    'ocstatus.replyLaunch.v1': JSON.stringify({
      [String(token)]: { sessionId, expiresAt }
    })
  };
}

test('bundled UUID is selected for sources, reads, and actions', async () => {
  const h = harness({ plugins: [bundledPlugin()] });
  assert.ok(h.subscriptions.length > 0);
  assert.ok(h.subscriptions.every((entry) => entry.plugin === BUNDLED_OPENCODE_UUID));

  h.setPermission({ instances: [permissionRow('ses_bundled', 'Test', 'perm_1', 'read', ['file'])] });
  h.fire('opencode', 'chat_status', {
    instances: [chatStatusRow('ses_bundled', 'Test', { permissionCount: 1 })]
  });
  h.watch({ detail_req: 1, session_id: 'ses_bundled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.takeSent().some(m => m.permission_request_id === 'perm_1'));
  assert.ok(h.reads.length > 0);
  assert.ok(h.reads.every((request) => request.plugin === BUNDLED_OPENCODE_UUID));

  h.watch({
    permission_decision: 1,
    session_id: 'ses_bundled',
    permission_request_id: 'perm_1',
    permission_choice: 0
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].plugin, BUNDLED_OPENCODE_UUID);
});

test('legacy UUID is the fallback when the bundled plugin is absent', () => {
  const h = harness();
  assert.ok(h.subscriptions.length > 0);
  assert.ok(h.subscriptions.every((entry) => entry.plugin === OPENCODE_UUID));
});

test('a bundled plugin with the wrong source list is not used', () => {
  const h = harness({ plugins: [bundledPlugin(['agent/chats'])] });
  assert.equal(h.subscriptions.length, 0);
  const end = h.takeSent().find((message) => message.list_end);
  assert.ok(end);
  assert.equal(end.status_text, 'No OC plugin');
});

test('ready restarts scheduling when the plugin UUID changes and keeps same-UUID ready idempotent', async () => {
  const h = harness({ deferReady: true, deferStartup: true, deferReads: ['active_session'] });
  h.watch({ req: 2 });
  const initialReads = h.reads.filter((request) => request.item === 'active_session');
  assert.equal(initialReads.length, 1);
  assert.equal(initialReads[0].plugin, OPENCODE_UUID);
  h.takeSent();

  h.setPlugins([bundledPlugin()]);
  h.handlers.ready({});
  const changedReads = h.reads.filter((request) => request.item === 'active_session');
  assert.equal(changedReads.length, 2, 'new UUID gets its own physical read');
  assert.equal(changedReads[1].plugin, BUNDLED_OPENCODE_UUID);
  assert.ok(h.subscriptions.length > 0);
  assert.ok(h.subscriptions.every((entry) => entry.plugin === BUNDLED_OPENCODE_UUID));

  const readCount = h.reads.length;
  const subscriptionKeys = h.subscriptions.map((entry) => entry.plugin + '/' + entry.item);
  h.handlers.ready({});
  assert.equal(h.reads.length, readCount, 'same-UUID ready does not start another read');
  assert.deepEqual(
    h.subscriptions.map((entry) => entry.plugin + '/' + entry.item),
    subscriptionKeys,
    'same-UUID ready does not resubscribe'
  );

  h.takeSent();
  h.resolveRead('active_session', {
    instances: [session('ses_legacy_late', 'Legacy late')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.equal(listRows(h.takeSent()).some((row) => row.session_id === 'ses_legacy_late'), false,
    'in-flight legacy read cannot satisfy the bundled runtime');

  h.resolveRead('active_session', {
    instances: [session('ses_bundled_live', 'Bundled live')]
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.watch({ req: 2 });
  assert.ok(listRows(h.takeSent()).some((row) => row.session_id === 'ses_bundled_live'));
});

test('ready does not fall back when the bundled plugin becomes stale', () => {
  const h = harness({ deferReady: true, deferStartup: true, deferReads: ['active_session'] });
  h.watch({ req: 2 });
  const readCount = h.reads.length;
  assert.ok(h.reads.every((request) => request.plugin === OPENCODE_UUID));
  h.takeSent();

  h.setPlugins([bundledPlugin(['agent/chats'])]);
  h.handlers.ready({});
  assert.equal(h.subscriptions.length, 0, 'stale bundled plugin stops the runtime');
  assert.equal(h.reads.length, readCount, 'no legacy fallback read starts');
  const end = h.takeSent().find((message) => message.list_end);
  assert.ok(end);
  assert.equal(end.status_text, 'No OC plugin');
});

test('open_reply routes a valid, unexpired token in the combined app', () => {
  const token = 123456;
  const h = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_launch', 1700000060000)
  });
  h.takeSent();
  h.watch({ open_reply: token });
  const response = h.takeSent().find((message) => message.open_reply !== undefined);
  assert.ok(response);
  assert.equal(response.open_reply, token);
  assert.equal(response.session_id, 'ses_launch');
  assert.equal(response.status_text, undefined);
});

test('open_reply response precedes queued list frames without interrupting in-flight send', () => {
  const token = 654321;
  const h = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_launch', 1700000060000),
    deferAcks: true
  });
  assert.equal(h.pendingAcks.length, 1, 'initial list frame is in flight');
  const first = h.takeSent()[0];
  assert.equal(first.list_begin, 1);

  h.watch({ open_reply: token });
  assert.equal(h.pendingAcks.length, 1, 'route does not interrupt in-flight BLE message');
  assert.deepEqual(h.takeSent(), [], 'priority waits for current acknowledgement');

  h.ackNext();
  let next = h.takeSent();
  assert.equal(next.length, 1);
  assert.equal(next[0].open_reply, token, 'route jumps ahead of unsent list frames');
  assert.equal(next[0].session_id, 'ses_launch');

  const drained = [];
  while (h.pendingAcks.length) {
    h.ackNext();
    drained.push(...h.takeSent());
  }
  assert.ok(drained.some((message) => message.list_end), 'queued list data remains intact');
});

test('valid open_reply route followed by detail_req reads reply for routed session', async () => {
  const token = 123457;
  const h = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_launch', 1700000060000)
  });
  h.takeSent();
  h.watch({ open_reply: token });
  const response = h.takeSent().find((message) => message.open_reply !== undefined);
  assert.equal(response.session_id, 'ses_launch');

  h.watch({ detail_req: 1, session_id: response.session_id });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.reads.some((request) => request.item === 'replies' &&
    request.plugin === BUNDLED_OPENCODE_UUID));
  assert.ok(h.takeSent().some((message) => message.session_id === 'ses_launch'));
});

test('open_reply rejects expired and malformed entries', () => {
  const token = 222;
  const missing = harness({ plugins: [bundledPlugin()] });
  missing.takeSent();
  missing.watch({ open_reply: token });
  let response = missing.takeSent().find((message) => message.open_reply !== undefined);
  assert.ok(response);
  assert.equal(response.session_id, undefined);
  assert.equal(response.status_text, 'Open link unavailable');

  const expired = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_expired', 1700000000000)
  });
  expired.takeSent();
  expired.watch({ open_reply: token });
  response = expired.takeSent().find((message) => message.open_reply !== undefined);
  assert.ok(response);
  assert.equal(response.open_reply, token);
  assert.equal(response.session_id, undefined);
  assert.equal(response.status_text, 'Open link unavailable');

  const nonNumericExpiry = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_numeric', '1700000060000')
  });
  nonNumericExpiry.takeSent();
  nonNumericExpiry.watch({ open_reply: token });
  response = nonNumericExpiry.takeSent().find((message) => message.open_reply !== undefined);
  assert.equal(response.session_id, undefined);
  assert.equal(response.status_text, 'Open link unavailable');

  const malformed = harness({
    plugins: [bundledPlugin()],
    now: 1700000000000,
    storage: {
      'ocstatus.replyLaunch.v1': JSON.stringify({
        [String(token)]: { sessionId: 'bad session!', expiresAt: 1700000060000 }
      })
    }
  });
  malformed.takeSent();
  malformed.watch({ open_reply: token });
  response = malformed.takeSent().find((message) => message.open_reply !== undefined);
  assert.ok(response);
  assert.equal(response.session_id, undefined);
  assert.equal(response.status_text, 'Open link unavailable');
});

test('open_reply does not resolve the shared token outside the combined app', () => {
  const token = 333;
  const h = harness({
    now: 1700000000000,
    storage: openReplyStorage(token, 'ses_legacy', 1700000060000)
  });
  h.takeSent();
  h.watch({ open_reply: token });
  const response = h.takeSent().find((message) => message.open_reply !== undefined);
  assert.ok(response);
  assert.equal(response.open_reply, token);
  assert.equal(response.session_id, undefined);
  assert.equal(response.status_text, 'Open link unavailable');
});

test('configmessage returns and saves sanitized settings without cross-setting changes', () => {
  const h = harness({
    storage: {
      'ocstatus.settings.v1': JSON.stringify({
        poll_rate: 0,
        subagents: 'number',
        mark_read_after: 900,
        canned_replies: ['Yes']
      })
    }
  });
  let replied = null;
  h.handlers.configmessage({
    data: { type: 'ocstatus_settings' },
    respond(value) { replied = value; }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(replied)), {
    poll_rate: 0,
    only_action: 0,
    subagents: 'number',
    mark_read_after: 900,
    canned_replies: ['Yes']
  });

  replied = null;
  h.handlers.configmessage({
    data: { type: 'ocstatus_save_settings', settings: { only_action: 1 } },
    respond(value) { replied = value; }
  });
  assert.equal(replied.only_action, 1);
  assert.equal(replied.poll_rate, 0);
  assert.equal(replied.subagents, 'number');
  assert.equal(replied.mark_read_after, 900);
  assert.deepEqual(JSON.parse(JSON.stringify(replied.canned_replies)), ['Yes']);

  replied = null;
  h.handlers.configmessage({
    payload: {
      type: 'ocstatus_save_settings',
      settings: { poll_rate: 999, canned_replies: [' Run ', 'Run', 'x'.repeat(100)] }
    },
    respond(value) { replied = value; }
  });
  assert.equal(replied.poll_rate, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(replied.canned_replies)), ['Run', 'x'.repeat(80)]);
});

test('configmessage reports failed settings persistence and restores in-memory settings', () => {
  const h = harness({ failStorageWrites: true });
  let replied = null;
  h.handlers.configmessage({
    data: { type: 'ocstatus_save_settings', settings: { only_action: 1 } },
    respond(value) { replied = value; }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(replied)), { error: 'settings could not be saved' });
  h.handlers.configmessage({
    data: { type: 'ocstatus_settings' },
    respond(value) { replied = value; }
  });
  assert.equal(replied.only_action, 0);
});

test('watch starts from stored preferences and reload message reads newest record without writing', () => {
  const h = harness({
    storage: {
      'ocstatus.settings.v1': JSON.stringify({
        poll_rate: 10, only_action: 1, subagents: 'hide', mark_read_after: 300,
        canned_replies: ['Keep me']
      })
    }
  });
  h.handlers.showConfiguration();
  let page = decodeURIComponent(h.opened[0].slice(h.opened[0].indexOf(',') + 1));
  assert.match(page, /var injectedRate = Number\('10'\)/);
  assert.match(page, /var injectedSubagents = 'hide'/);
  assert.match(page, /Keep me/);

  const latest = {
    poll_rate: 60, only_action: 0, subagents: 'number', mark_read_after: 900,
    canned_replies: ['New from plugin']
  };
  h.storage.set('ocstatus.settings.v1', JSON.stringify(latest));
  const writesBefore = h.writeCount;
  let response = null;
  h.handlers.configmessage({
    data: { type: 'ocstatus_reload_settings' },
    respond(value) { response = value; }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(response)), latest);
  assert.equal(h.writeCount, writesBefore, 'reload never repersists stale in-memory settings');
  h.handlers.showConfiguration();
  page = decodeURIComponent(h.opened[1].slice(h.opened[1].indexOf(',') + 1));
  assert.match(page, /var injectedRate = Number\('60'\)/);
  assert.match(page, /var injectedSubagents = 'number'/);
  assert.match(page, /New from plugin/);

  const reopenedApp = harness({ storage: Object.fromEntries(h.storage) });
  reopenedApp.handlers.showConfiguration();
  page = decodeURIComponent(reopenedApp.opened[0].slice(reopenedApp.opened[0].indexOf(',') + 1));
  assert.match(page, /var injectedRate = Number\('60'\)/);
  assert.match(page, /New from plugin/);
});

test('corrupt shared settings fail reload and save without overwriting the record', () => {
  const h = harness({ storage: { 'ocstatus.settings.v1': '{corrupt' } });
  let response = null;
  h.handlers.configmessage({
    data: { type: 'ocstatus_reload_settings' },
    respond(value) { response = value; }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(response)), {
    error: 'watch settings could not be reloaded'
  });
  h.handlers.configmessage({
    data: { type: 'ocstatus_save_settings', settings: { poll_rate: 60 } },
    respond(value) { response = value; }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(response)), { error: 'settings could not be saved' });
  assert.equal(h.storage.get('ocstatus.settings.v1'), '{corrupt');
});

test('manual polling reads recent replies at most once a minute only when opted in', async () => {
  const h = harness({
    plugins: [bundledPlugin()],
    storage: { 'ocstatus.replyAlerts.enabled.v1': '1' },
    replies: { instances: [] }
  });
  h.setSource('configured', { instances: [] });
  h.setSource('chats', { instances: [] });
  h.setSource('active_session', { instances: [] });
  h.setSource('chat_status', { instances: [] });
  h.setSource('question', { instances: [] });
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((request) => request.item === 'replies').length, 1);
  assert.equal(h.reads.find((request) => request.item === 'replies').plugin, BUNDLED_OPENCODE_UUID);

  h.reads.splice(0, h.reads.length);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((request) => request.item === 'replies').length, 0);

  h.advanceTime(61000);
  h.runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reads.filter((request) => request.item === 'replies').length, 1);
});

test('manual poll alert-setting read failure skips replies without blocking poll completion', async () => {
  const h = harness({
    plugins: [bundledPlugin()],
    storage: { 'ocstatus.replyAlerts.enabled.v1': '1' },
    failStorageReadKey: 'ocstatus.replyAlerts.enabled.v1'
  });
  h.setSource('configured', { instances: [] });
  h.setSource('chats', { instances: [] });
  h.setSource('active_session', { instances: [] });
  h.setSource('chat_status', { instances: [] });
  h.setSource('question', { instances: [] });
  h.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.reads.some((request) => request.item === 'chat_status'));
  assert.ok(h.reads.some((request) => request.item === 'question'));
  assert.equal(h.reads.some((request) => request.item === 'replies'), false);
  assert.equal(h.runTimerWithDelay(10000), true, 'poll completion schedules next cycle');
});

test('manual polling does not read recent replies by default or for the legacy UUID', async () => {
  const off = harness({ plugins: [bundledPlugin()], replies: { instances: [] } });
  off.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(off.reads.some((request) => request.item === 'replies'), false);

  const legacy = harness({
    storage: { 'ocstatus.replyAlerts.enabled.v1': '1' },
    replies: { instances: [] }
  });
  legacy.handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify({ poll_rate: 10 })) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(legacy.reads.some((request) => request.item === 'replies'), false);
});

test('negotiated packed lists fit both Pebble inbox sizes and preserve rows exactly', () => {
  [512, 1024].forEach((inboxSize) => {
    const h = harness({ plugins: [bundledPlugin()] });
    const names = Array.from({ length: 20 }, (_, i) =>
      i === 0 ? 'punctuation, : "quotes" / café 🐚' : `Session ${i} — build ${i}: ready`);
    const chats = names.map((name, i) => chat(`ses_${String(i).padStart(3, '0')}`, name));
    h.fire('agent', 'chats', { instances: chats });
    h.fire('opencode', 'active_session', {
      instances: chats.map((entry, i) => session(entry.instanceId, names[i]))
    });
    h.takeSent();
    h.watch({ list_v2: 1, inbox_size: inboxSize });
    assert.deepEqual(h.takeSent(), [], 'capability-only hello does not resend cached list');
    h.watch({ req: 1, list_v2: 1, inbox_size: inboxSize });
    const frames = h.takeSent().filter((message) => message.list_snapshot !== undefined);
    assert.ok(frames.length < 22, `inbox ${inboxSize}: ${frames.length} frames`);
    assert.equal(frames.length, inboxSize === 512 ? 3 : 1);
    assert.ok(frames.length > 0);
    frames.forEach((frame) => {
      const bytes = 1 + Object.entries(frame).reduce((sum, [key, value]) =>
        sum + 7 + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') + 1 : 4), 0);
      assert.ok(bytes <= inboxSize, `frame size ${bytes} exceeds ${inboxSize}`);
      assert.equal(frame.list_count, 20);
    });
    assert.equal(new Set(frames.map((frame) => frame.list_snapshot)).size, 1);
    assert.equal(frames.at(-1).status_text, '20 active');
    assert.deepEqual(unpackPackedFrames(frames), names.map((name, i) => ({
      id: `ses_${String(i).padStart(3, '0')}`,
      name,
      flags: 1,
      subagent_count: 0
    })));
  });
});

test('packed-list negotiation preserves legacy fallback and invalid UTF-16 names', () => {
  const h = harness({ plugins: [bundledPlugin()] });
  const invalidBoundaryName = `${'a'.repeat(53)}😀tail`;
  h.fire('agent', 'chats', { instances: [chat('ses_boundary', invalidBoundaryName)] });
  h.takeSent();
  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const messages = h.takeSent();
  assert.equal(messages.some((message) => message.list_snapshot !== undefined), false);
  const legacyRow = messages.find((message) => message.session_id === 'ses_boundary');
  assert.ok(legacyRow);
  assert.equal(legacyRow.session_name.length, 54);
  assert.ok(legacyRow.session_name.charCodeAt(53) >= 0xd800 &&
            legacyRow.session_name.charCodeAt(53) <= 0xdbff);

  const oldWatch = harness({ plugins: [bundledPlugin()] });
  oldWatch.fire('agent', 'chats', { instances: [chat('ses_legacy', 'Legacy, unchanged')] });
  assert.ok(oldWatch.takeSent().some((message) => message.list_begin));
  oldWatch.watch({ req: 1 });
  assert.ok(oldWatch.takeSent().some((message) => message.list_begin));
});

test('oversize packed row falls back once without clearing unchanged-list signature', () => {
  const h = harness({ plugins: [bundledPlugin()], now: 1700000000000 });
  const id = 's'.repeat(428);
  const rows = [chat(id, 'Large')];
  h.fire('agent', 'chats', { instances: rows });
  h.takeSent();
  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const fallback = h.takeSent();
  assert.equal(fallback.some((message) => message.list_snapshot !== undefined), false);
  assert.ok(fallback.some((message) => message.list_begin));
  assert.ok(fallback.some((message) => message.session_id === id));

  h.fire('agent', 'chats', { instances: rows });
  assert.deepEqual(h.takeSent(), [], 'unchanged fallback snapshot is deduplicated');
});

test('known-session persistence batches 20 changed rows and skips unchanged repeat', () => {
  const h = harness({ now: 1700000000000 });
  const rows = Array.from({ length: 20 }, (_, index) =>
    chat(`ses_batch_${index}`, `Batch session ${index}`));
  const before = h.writeCount;
  h.fire('agent', 'chats', { instances: rows });
  assert.equal(h.writeCount - before, 1, 'all changed sessions persist in one write');
  h.takeSent();

  const afterFirst = h.writeCount;
  h.fire('agent', 'chats', { instances: rows });
  assert.equal(h.writeCount, afterFirst, 'same timestamp and rows cause no storage write');
  assert.deepEqual(h.takeSent(), [], 'unchanged rows also keep list dedupe');
});

test('packed empty snapshots include one complete frame', () => {
  const h = harness({ plugins: [bundledPlugin()] });
  h.fire('agent', 'chats', { instances: [] });
  h.fire('opencode', 'active_session', { instances: [] });
  h.takeSent();
  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const frames = h.takeSent().filter((message) => message.list_snapshot !== undefined);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].list_sequence, 0);
  assert.equal(frames[0].list_frames, 1);
  assert.equal(frames[0].list_count, 0);
  assert.equal(frames[0].list_rows, '');
});

test('dropped and superseded packed snapshots never retry or mix queued rows', () => {
  const h = harness({ plugins: [bundledPlugin()], deferAcks: true });
  h.fire('agent', 'chats', { instances: [chat('ses_old', 'Old')] });
  h.ackAll();
  h.takeSent();
  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const oldFirst = h.takeSent()[0];
  assert.ok(oldFirst);
  const oldSnapshot = oldFirst.list_snapshot;
  // Replace snapshot while its first packet is awaiting ACK. Remaining old frames are discarded.
  const latest = Array.from({ length: 20 }, (_, i) => chat(`ses_new_${i}`, `New ${i}`));
  h.fire('agent', 'chats', { instances: latest });
  h.ackNext({ error: 'superseded packet rejected' });
  h.runTimers();
  const newSent = h.takeSent();
  const newFirst = newSent.find((message) => message.list_snapshot !== oldSnapshot);
  assert.ok(newFirst);
  assert.equal(newFirst.list_sequence, 0);
  const newSnapshot = newFirst.list_snapshot;
  while (h.pendingAcks.length) h.ackNext();
  const rest = h.takeSent();
  assert.ok(newSent.concat(rest).filter((message) => message.list_snapshot === newSnapshot)
    .every((message, index) => message.list_sequence === index));

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  assert.equal(h.pendingAcks.length, 1);
  h.ackNext({ error: 'dropped' });
  assert.equal(h.pendingAcks.length, 0, 'failed frame clears remaining queued snapshot');
});

test('legacy list keeps one begin through three-second hellos and 150 ms acknowledgements', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const chats = Array.from({ length: 20 }, (_, i) =>
    chat(`ses_legacy_${String(i).padStart(2, '0')}`, `Legacy session ${i}`));
  h.fire('agent', 'chats', { instances: chats });
  let delivered = h.takeSent();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].list_begin, 1);
  assert.equal(delivered[0].count, 20);

  let elapsed = 0;
  let hellos = 0;
  while (h.pendingAcks.length) {
    elapsed += 150;
    h.ackNext();
    delivered = delivered.concat(h.takeSent());
    if (elapsed % 3000 === 0) {
      h.watch({ req: 2 });
      hellos++;
      assert.deepEqual(h.takeSent(), [], 'hello during transfer adds no frames');
    }
  }

  assert.ok(hellos >= 1, 'a hello landed while the transfer was still in progress');
  assert.equal(delivered.length, 22, 'begin, twenty rows, and end exactly once');
  assert.equal(delivered.filter((message) => message.list_begin).length, 1);
  assert.equal(delivered.filter((message) => message.list_end).length, 1);
  assert.equal(delivered[0].list_begin, 1);
  delivered.slice(1, 21).forEach((row, index) => {
    assert.equal(row.index, index);
    assert.equal(row.session_id, `ses_legacy_${String(index).padStart(2, '0')}`);
  });
  assert.equal(delivered[21].list_end, 1);
});

test('packed fixture ignores a hello while its snapshot is still in flight', () => {
  const h = harness({ plugins: [bundledPlugin()], deferStartup: true, deferAcks: true });
  const names = Array.from({ length: 20 }, (_, i) => `Packed ${i} ${'z'.repeat(40)}`);
  h.fire('agent', 'chats', {
    instances: names.map((name, i) => chat(`ses_packed_${i}`, name))
  });
  h.ackAll();
  h.takeSent();

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const first = h.takeSent();
  assert.equal(first.length, 1);
  assert.ok(first[0].list_snapshot > 0);
  const snapshot = first[0].list_snapshot;

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  assert.deepEqual(h.takeSent(), [], 'hello does not restart an unfinished snapshot');

  let frames = first;
  while (h.pendingAcks.length) {
    h.ackNext();
    frames = frames.concat(h.takeSent());
  }
  assert.ok(frames.length > 1, 'the fixture spans multiple packed frames');
  assert.equal(frames.length, first[0].list_frames);
  assert.ok(frames.every((frame) => frame.list_snapshot === snapshot));
  assert.deepEqual(frames.map((frame) => frame.list_sequence),
    frames.map((_, index) => index));
  assert.equal(unpackPackedFrames(frames).length, 20);
});

test('packed send failure starts one fresh snapshot at sequence zero', () => {
  const h = harness({ plugins: [bundledPlugin()], deferAcks: true });
  const names = Array.from({ length: 20 }, (_, i) => `Packed retry ${i} ${'q'.repeat(40)}`);
  h.fire('agent', 'chats', {
    instances: names.map((name, i) => chat(`ses_packed_retry_${i}`, name))
  });
  h.ackAll();
  h.takeSent();

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  const first = h.takeSent();
  assert.equal(first.length, 1);
  assert.equal(first[0].list_sequence, 0);
  const firstSnapshot = first[0].list_snapshot;
  assert.ok(firstSnapshot > 0);

  h.ackNext(new Error('lost packed acknowledgement'));
  assert.deepEqual(h.takeSent(), [], 'the failed frame is not resent in place');
  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  assert.deepEqual(h.takeSent(), [], 'hello waits for the armed full retry');

  assert.equal(h.runTimerWithDelay(250), true);
  let frames = h.takeSent();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].list_sequence, 0, 'the retry restarts at the first frame');
  assert.notEqual(frames[0].list_snapshot, firstSnapshot, 'the retry uses a fresh identity');
  while (h.pendingAcks.length) {
    h.ackNext();
    frames = frames.concat(h.takeSent());
  }
  const snapshot = frames[0].list_snapshot;
  assert.ok(frames.every((frame) => frame.list_snapshot === snapshot));
  assert.deepEqual(frames.map((frame) => frame.list_sequence),
    frames.map((_, index) => index));
  assert.equal(unpackPackedFrames(frames).length, 20);
});

test('first capability hello upgrades an in-flight legacy list once', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const chats = Array.from({ length: 20 }, (_, i) =>
    chat(`ses_upgrade_${i}`, `Upgrade session ${i}`));
  h.fire('agent', 'chats', { instances: chats });
  const legacy = h.takeSent();
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].list_begin, 1);

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  assert.deepEqual(h.takeSent(), [], 'the upgrade waits for the in-flight legacy frame');
  h.ackNext();
  let frames = h.takeSent();
  assert.equal(frames.length, 1);
  assert.ok(frames[0].list_snapshot > 0);
  assert.equal(frames[0].list_sequence, 0);
  const snapshot = frames[0].list_snapshot;

  h.watch({ req: 1, list_v2: 1, inbox_size: 512 });
  assert.deepEqual(h.takeSent(), [], 'repeat hellos do not restart the upgrade');
  while (h.pendingAcks.length) {
    h.ackNext();
    frames = frames.concat(h.takeSent());
  }
  assert.ok(frames.every((frame) => frame.list_snapshot === snapshot));
  assert.deepEqual(frames.map((frame) => frame.list_sequence),
    frames.map((_, index) => index));
  assert.equal(unpackPackedFrames(frames).length, 20);
});

test('legacy send failure drops the remainder and retries one fresh complete list', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const chats = Array.from({ length: 4 }, (_, i) =>
    chat(`ses_retry_${i}`, `Retry session ${i}`));
  h.fire('agent', 'chats', { instances: chats });
  const initial = h.takeSent();
  assert.equal(initial.length, 1);
  assert.equal(initial[0].list_begin, 1);

  h.watch({ req: 2 });
  assert.deepEqual(h.takeSent(), [], 'hello during transfer adds no frames');

  h.ackNext(new Error('lost acknowledgement'));
  assert.equal(h.pendingAcks.length, 0);
  assert.deepEqual(h.takeSent(), [], 'failed snapshot remainder is discarded');

  h.watch({ req: 2 });
  assert.deepEqual(h.takeSent(), [], 'hello waits for the armed full retry');

  assert.equal(h.runTimerWithDelay(250), true);
  let retried = h.takeSent();
  assert.equal(retried.length, 1);
  assert.equal(retried[0].list_begin, 1, 'retry starts at the beginning');
  assert.equal(retried[0].count, 4);
  while (h.pendingAcks.length) {
    h.ackNext();
    retried = retried.concat(h.takeSent());
  }
  assert.equal(retried.length, 6, 'the retry is one complete list');
  assert.equal(retried.filter((message) => message.list_begin).length, 1);
  assert.equal(retried.filter((message) => message.list_end).length, 1);
  assert.deepEqual(retried.filter((message) => message.index !== undefined)
    .map((row) => row.index), [0, 1, 2, 3]);
});

test('detail_close drops only the closed session detail frames still queued', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_close', 'Project', 'msg_close', 'x'.repeat(1600));
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_close' });
  const header = h.takeSent();
  assert.equal(header.length, 1);
  assert.equal(header[0].detail_kind, 1);
  assert.ok(header[0].reply_count > 1);

  h.watch({ detail_close: 1, session_id: 'ses_close' });
  h.ackNext();
  assert.deepEqual(h.takeSent(), [], 'unsent chunks and end are dropped with the detail');

  h.fire('opencode', 'reply', { instances: [value] });
  const late = h.takeSent();
  assert.equal(late.some((message) => message.detail_kind !== undefined ||
    message.reply_chunk !== undefined || message.reply_end !== undefined), false,
    'a late source update cannot repopulate the closed detail');
});

test('failed reply chunk is not retried and repeats no source action', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_chunk', 'Project', 'msg_chunk', 'y'.repeat(1200));
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_chunk' });
  const header = h.takeSent();
  assert.equal(header.length, 1);
  assert.equal(header[0].detail_kind, 1);
  assert.ok(header[0].reply_count >= 3);

  h.ackNext();
  const firstChunk = h.takeSent();
  assert.equal(firstChunk.length, 1);
  assert.equal(firstChunk[0].reply_index, 0);
  const readsBefore = h.reads.length;
  const actionsBefore = h.actions.length;

  h.ackNext(new Error('chunk rejected'));
  assert.equal(h.actions.length, actionsBefore, 'no underlying action is repeated');
  assert.equal(h.reads.length, readsBefore, 'no source read is repeated');
  const failed = h.takeSent();
  assert.equal(failed.some((message) => message.reply_chunk !== undefined ||
    message.reply_end !== undefined || message.detail_kind === 1), false,
    'the failed group tail is not sent');
  assert.ok(failed.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_chunk'), 'a scoped failure notice clears Loading');

  assert.equal(h.runTimerWithDelay(250), true);
  assert.deepEqual(h.takeSent(), [], 'no retried chunk follows the failure notice');
});

test('old and fresh same-session reply groups cannot mix after a failed header', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const oldReply = replyRow('ses_mix', 'Project', 'msg_old', 'Old body');
  const freshReply = replyRow('ses_mix', 'Project', 'msg_new', 'New body');
  h.fire('opencode', 'replies', { instances: [oldReply] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_mix' });
  const oldHeader = h.takeSent();
  assert.equal(oldHeader.length, 1);
  assert.equal(oldHeader[0].detail_kind, 1);
  assert.equal(oldHeader[0].detail_message_id, 'msg_old');
  assert.equal(oldHeader[0].reply_count, 1);

  // The fresh reply queues behind the old header while the old transfer is still open.
  h.fire('opencode', 'replies', { instances: [freshReply] });
  assert.deepEqual(h.takeSent(), []);

  h.ackNext();
  const oldChunk = h.takeSent();
  assert.equal(oldChunk.length, 1);
  assert.equal(oldChunk[0].reply_index, 0);
  h.ackNext(new Error('old chunk lost'));
  assert.deepEqual(h.takeSent(), [], 'fresh group does not receive an old failure notice');

  assert.equal(h.runTimerWithDelay(250), true);
  const freshHeader = h.takeSent();
  assert.equal(freshHeader.length, 1);
  assert.equal(freshHeader[0].detail_kind, 1);
  assert.equal(freshHeader[0].detail_message_id, 'msg_new');

  h.ackNext(new Error('fresh header lost'));
  const after = h.takeSent();
  assert.equal(after.some((message) => message.reply_chunk !== undefined ||
    message.reply_end !== undefined), false, 'fresh group tail is dropped with its header');
  assert.ok(after.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_mix'), 'a scoped notice replaces the stranded header');
});

test('synchronous reply header failure discards the half-enqueued group', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_sync_header', 'Project', 'msg_sync', 'Sync failure body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  const original = h.Pebble.sendAppMessage;
  let first = true;
  h.Pebble.sendAppMessage = function (message, success, failure) {
    original(message, success, failure);
    if (first) {
      first = false;
      h.Pebble.sendAppMessage = original;
      h.ackNext(new Error('synchronous header failure'));
    }
  };

  h.watch({ detail_req: 1, session_id: 'ses_sync_header' });
  const sent = h.takeSent();
  assert.equal(sent[0].detail_kind, 1);
  assert.equal(sent.some((message) => message.reply_chunk !== undefined ||
    message.reply_end !== undefined), false, 'no chunk or end follows the failed header');
  assert.ok(sent.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_sync_header'), 'the group failure is visible');
});

test('failed reply end sends one scoped notice and clears reply dedupe', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_tail', 'Project', 'msg_tail', 'Tail body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_tail' });
  h.takeSent();
  h.ackNext();
  h.takeSent();
  h.ackNext();
  const end = h.takeSent();
  assert.equal(end.length, 1);
  assert.equal(end[0].reply_end, 1);

  h.ackNext(new Error('end lost'));
  const failed = h.takeSent();
  assert.equal(failed.some((message) => message.reply_end !== undefined), false,
    'the failed end is not resent');
  assert.ok(failed.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_tail'), 'Loading is replaced with a scoped notice');

  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  const resent = h.takeSent();
  assert.ok(resent.some((message) => message.detail_kind === 1 &&
    message.detail_message_id === 'msg_tail'), 'cleared dedupe allows the same reply again');
});

test('reply queue eviction drops the whole group instead of leaving a tail', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_evict', 'Project', 'msg_evict', 'z'.repeat(1200));
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_evict' });
  const header = h.takeSent();
  assert.equal(header.length, 1);
  assert.ok(header[0].reply_count >= 3);

  // Force the bounded queue to evict the reply chunks and end while the header is in flight.
  for (let token = 1; token <= 130; token++) h.watch({ open_reply: token });

  h.ackNext();
  const after = h.takeSent();
  assert.equal(after.some((message) => message.reply_chunk !== undefined ||
    message.reply_end !== undefined), false, 'evicted reply frames never send a tail');
});

test('detail_close cleans reply metadata without touching a reopened group', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_reopen', 'Project', 'msg_reopen', 'Reopened body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  h.watch({ detail_req: 1, session_id: 'ses_reopen' });
  const oldHeader = h.takeSent();
  assert.equal(oldHeader.length, 1);
  assert.equal(oldHeader[0].detail_kind, 1);

  h.watch({ detail_close: 1, session_id: 'ses_reopen' });
  h.watch({ detail_req: 1, session_id: 'ses_reopen' });
  assert.deepEqual(h.takeSent(), [], 'the reopened group waits behind the old in-flight header');

  h.ackNext(new Error('closed header failed late'));
  assert.equal(h.runTimerWithDelay(250), true);
  const reopened = h.takeSent();
  assert.ok(reopened.some((message) => message.detail_kind === 1),
    'the reopened header is not cancelled by the closed group failure');
  while (h.pendingAcks.length) {
    h.ackNext();
    reopened.push(...h.takeSent());
  }
  assert.ok(reopened.some((message) => message.reply_chunk === 'Reopened body'));
  assert.ok(reopened.some((message) => message.reply_end === 1));
  assert.equal(reopened.some((message) => message.detail_kind === 3), false,
    'a closed group failure sends no notice');
});

function parkReplyFailureWithFullQueue(h, sessionId, messageId, actionReceipt) {
  const value = replyRow(sessionId, 'Project', messageId, 'Tail body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();
  h.watch({ detail_req: 1, session_id: sessionId });
  h.takeSent();
  h.ackNext();
  h.takeSent();
  h.ackNext();
  const end = h.takeSent();
  assert.equal(end.length, 1);
  assert.equal(end[0].reply_end, 1);

  const tokens = actionReceipt ? 119 : 120;
  for (let token = 1; token <= tokens; token++) h.watch({ open_reply: token });
  if (actionReceipt) {
    h.watch({ answer_req: 1, session_id: sessionId, choice_index: 0 });
  }
  h.ackNext(new Error('end lost with a full queue'));
  assert.deepEqual(h.takeSent(), [], 'no notice while the queue is full');
  return value;
}

test('full reply queue parks one failure notice and sends it at the next slot', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  parkReplyFailureWithFullQueue(h, 'ses_parked', 'msg_parked');

  assert.equal(h.runTimerWithDelay(250), true);
  const first = h.takeSent();
  assert.equal(first.some((message) => message.detail_kind === 3), false,
    'the parked notice waits instead of evicting a queued message');
  h.ackAll();
  const rest = h.takeSent();
  assert.ok(rest.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_parked'), 'the parked notice sends once a slot frees');
});

test('parked reply notice never evicts a queued action receipt', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  parkReplyFailureWithFullQueue(h, 'ses_parked_action', 'msg_parked_action', true);

  assert.equal(h.runTimerWithDelay(250), true);
  h.ackAll();
  const sent = h.takeSent();
  assert.ok(sent.some((message) => message.result_ok !== undefined &&
    message.session_id === 'ses_parked_action'), 'the action receipt survives');
  assert.ok(sent.some((message) => message.detail_kind === 3 &&
    message.session_id === 'ses_parked_action'), 'the parked notice still sends');
});

test('detail_close cancels a parked reply failure notice', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  parkReplyFailureWithFullQueue(h, 'ses_parked_close', 'msg_parked_close');

  h.watch({ detail_close: 1, session_id: 'ses_parked_close' });
  assert.equal(h.runTimerWithDelay(250), true);
  h.ackAll();
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.detail_kind === 3), false,
    'closing the detail cancels the parked notice');
});

test('a newer same-session reply cancels a parked failure notice', () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  parkReplyFailureWithFullQueue(h, 'ses_parked_new', 'msg_parked_new');

  const newer = replyRow('ses_parked_new', 'Project', 'msg_newer', 'Newer body');
  h.fire('opencode', 'replies', { instances: [newer] });
  h.ackAll();
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.detail_kind === 3), false,
    'the newer group owns the display instead of an old failure notice');
  assert.ok(sent.some((message) => message.detail_kind === 1 &&
    message.detail_message_id === 'msg_newer'));
  assert.ok(sent.some((message) => message.reply_chunk === 'Newer body'));
  assert.ok(sent.some((message) => message.reply_end === 1));
});

test('stale question result does not survive close and reopen', async () => {
  const h = harness();
  h.fire('opencode', 'question', {
    instances: [question('ses_stale_q', 'frm_stale', [{
      key: 'choice', type: 'string', title: 'Choose',
      options: [{ value: 'yes', label: 'Yes' }]
    }])]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_stale_q' });
  h.takeSent();

  let release;
  h.Pebble.invokeAction = function (request) {
    h.actions.push(request);
    return new Promise((resolve) => { release = resolve; });
  };

  h.watch({ answer_req: 1, session_id: 'ses_stale_q', choice_index: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  h.watch({ detail_close: 1, session_id: 'ses_stale_q' });
  h.watch({ detail_req: 1, session_id: 'ses_stale_q' });
  h.takeSent();

  release({ text: 'Old answer accepted.' });
  await new Promise((resolve) => setImmediate(resolve));
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.result_ok !== undefined), false,
    'the old answer receipt is not shown in the reopened detail');
  assert.equal(h.actions.length, 1, 'the answer action is not retried');
});

test('stale prompt result does not survive close and reopen', async () => {
  const h = harness();
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_stale_send', 'Project', 'msg_stale_send', 'Body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_stale_send' });
  h.takeSent();

  let release;
  h.Pebble.invokeAction = function (request) {
    h.actions.push(request);
    return new Promise((resolve) => { release = resolve; });
  };

  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_stale_send',
    send_delivery: 0,
    send_prompt_count: 1
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Old prompt' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  h.watch({ detail_close: 1, session_id: 'ses_stale_send' });
  h.watch({ detail_req: 1, session_id: 'ses_stale_send' });
  h.ackAll();
  h.takeSent();

  release({ text: 'Old prompt sent.' });
  await new Promise((resolve) => setImmediate(resolve));
  const sent = h.takeSent();
  assert.equal(sent.some((message) => message.send_ok !== undefined), false,
    'the old prompt receipt is not shown in the reopened detail');
  assert.equal(h.actions.length, 1, 'the prompt action is not retried');
});

test('live prompt result still reaches the open detail', async () => {
  const h = harness();
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_live_send', 'Project', 'msg_live_send', 'Body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_live_send' });
  h.takeSent();

  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_live_send',
    send_delivery: 1,
    send_prompt_count: 1
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Live prompt' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  const sent = h.takeSent();
  assert.ok(sent.some((message) => message.send_ok === 1 &&
    message.session_id === 'ses_live_send'), 'live prompt receipt is preserved');
});

test('queued scoped receipt is dropped by close and reopen before its send slot', async () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  const value = replyRow('ses_queued_receipt', 'Project', 'msg_queued', 'Queued body');
  h.fire('opencode', 'replies', { instances: [value] });
  h.ackAll();
  h.takeSent();

  const chats = Array.from({ length: 20 }, (_, i) =>
    chat(`ses_queued_list_${i}`, `Queued list ${i}`));
  h.fire('agent', 'chats', { instances: chats });
  const first = h.takeSent();
  assert.equal(first.length, 1);
  assert.equal(first[0].list_begin, 1);

  h.watch({ detail_req: 1, session_id: 'ses_queued_receipt' });
  h.takeSent();
  let release;
  h.Pebble.invokeAction = function (request) {
    h.actions.push(request);
    return new Promise((resolve) => { release = resolve; });
  };

  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_queued_receipt',
    send_delivery: 0,
    send_prompt_count: 1
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Old queued prompt' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  release({ text: 'Old queued prompt sent.' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.takeSent(), [], 'the receipt is queued behind the in-flight list');

  h.watch({ detail_close: 1, session_id: 'ses_queued_receipt' });
  h.watch({ detail_req: 1, session_id: 'ses_queued_receipt' });
  h.ackAll();
  let sent = h.takeSent();
  assert.equal(sent.some((message) => message.send_ok !== undefined), false,
    'the stale queued receipt never reaches the reopened detail');

  h.watch({
    send_prompt_begin: 1,
    session_id: 'ses_queued_receipt',
    send_delivery: 0,
    send_prompt_count: 1
  });
  h.watch({ send_prompt_index: 0, send_prompt_chunk: 'Fresh queued prompt' });
  h.watch({ send_prompt_end: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 2);
  release({ text: 'Fresh queued prompt sent.' });
  await new Promise((resolve) => setImmediate(resolve));
  h.ackAll();
  sent = h.takeSent();
  assert.ok(sent.some((message) => message.send_ok === 1 &&
    message.session_id === 'ses_queued_receipt'), 'the live scoped receipt still sends');
});

test('queued scoped question result is dropped by close and reopen before its send slot', async () => {
  const h = harness({ deferAcks: true });
  h.ackAll();
  h.takeSent();
  h.fire('opencode', 'question', {
    instances: [question('ses_queued_q', 'frm_old', [{
      key: 'choice', type: 'string', title: 'Choose',
      options: [{ value: 'yes', label: 'Yes' }]
    }])]
  });
  h.takeSent();
  h.watch({ detail_req: 1, session_id: 'ses_queued_q' });
  h.takeSent();
  h.ackAll();
  h.takeSent();

  const chats = Array.from({ length: 20 }, (_, i) =>
    chat(`ses_queued_q_list_${i}`, `Queued question list ${i}`));
  h.fire('agent', 'chats', { instances: chats });
  const first = h.takeSent();
  assert.equal(first.length, 1);
  assert.equal(first[0].list_begin, 1);

  let release;
  h.Pebble.invokeAction = function (request) {
    h.actions.push(request);
    return new Promise((resolve) => { release = resolve; });
  };
  h.watch({ answer_req: 1, session_id: 'ses_queued_q', choice_index: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  release({ text: 'Old queued answer.' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.takeSent(), [], 'the result is queued behind the in-flight list');

  h.watch({ detail_close: 1, session_id: 'ses_queued_q' });
  h.watch({ detail_req: 1, session_id: 'ses_queued_q' });
  h.ackAll();
  let sent = h.takeSent();
  assert.equal(sent.some((message) => message.result_ok !== undefined), false,
    'the stale queued result never reaches the reopened detail');

  h.fire('opencode', 'question', {
    instances: [question('ses_queued_q', 'frm_new', [{
      key: 'choice', type: 'string', title: 'Choose',
      options: [{ value: 'yes', label: 'Yes' }]
    }])]
  });
  h.watch({ detail_req: 1, session_id: 'ses_queued_q' });
  h.takeSent();
  h.watch({ answer_req: 1, session_id: 'ses_queued_q', choice_index: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.actions.length, 2);
  release({ text: 'Fresh answer.' });
  await new Promise((resolve) => setImmediate(resolve));
  h.ackAll();
  sent = h.takeSent();
  assert.ok(sent.some((message) => message.result_ok === 1 &&
    message.session_id === 'ses_queued_q'), 'the live scoped result still sends');
});

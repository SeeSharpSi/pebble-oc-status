'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const packageJson = require('../package.json');

function combinedPageScript() {
  const html = fs.readFileSync(path.join(root, 'src/config.html'), 'utf8');
  const match = html.match(/<!-- ocstatus:settings-script -->\s*<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'combined config page includes OC Status settings script');
  return match[1];
}

function createSettingsPage(options = {}) {
  const listeners = {};
  const sent = [];
  const elements = new Map();
  const radios = {};
  const stored = new Map(Object.entries(options.storage || {}));
  const notifications = [];
  let configHandler;
  let failLoadCount = options.failLoadCount || 0;
  let credentialReads = 0;
  let resolveDeferredLoad = null;
  for (const [name, values] of Object.entries({
    ocstatus_poll_rate: ['0', '10', '30', '60'],
    ocstatus_mark_read_after: ['0', '300', '900', '1800', '3600', '7200', '86400'],
    ocstatus_subagents: ['show', 'number', 'hide']
  })) {
    radios[name] = values.map(value => ({ name, value, checked: false }));
  }
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value: '', textContent: '', disabled: false, checked: false,
        attributes: {}, listeners: {},
        classList: { toggle() {} },
        addEventListener(type, handler) { this.listeners[type] = handler; },
        setAttribute(name, value) { this.attributes[name] = value; }
      });
    }
    return elements.get(id);
  }
  const document = {
    getElementById: element,
    querySelectorAll(selector) {
      const match = selector.match(/^input\[name="([^"]+)"\]$/);
      return match ? radios[match[1]] || [] : [];
    },
    querySelector(selector) {
      const match = selector.match(/^input\[name="([^"]+)"\]:checked$/);
      return match ? (radios[match[1]] || []).find(radio => radio.checked) || null : null;
    }
  };
  const Pebble = {
    addEventListener(type, callback) { listeners[type] = callback; },
    readyTargets() { return options.readyTargets || []; },
    sendMessage(target, message) {
      sent.push({ target, message: structuredClone(message) });
      if (target === 'pkjs') {
        notifications.push(structuredClone(message));
        if (options.refreshError) return Promise.reject(new Error('PKJS unavailable'));
        if (typeof options.onReload === 'function') options.onReload(message);
        return Promise.resolve({ ok: true });
      }
      if (target !== 'plugin' || !configHandler) throw new Error('Unexpected target: ' + target);
      if (message.type === 'ocstatus_settings' && options.deferLoad) {
        return new Promise(resolve => {
          resolveDeferredLoad = () => configHandler(message, resolve);
        });
      }
      if (message.type === 'ocstatus_settings' && failLoadCount > 0) {
        failLoadCount--;
        return Promise.reject(new Error('temporary bridge failure'));
      }
      return new Promise(resolve => configHandler(message, resolve));
    }
  };
  Pebble.secureStorage = {
    getItem() { credentialReads++; throw new Error('credential access forbidden in settings handler'); },
    setItem() { credentialReads++; throw new Error('credential access forbidden in settings handler'); },
    removeItem() { credentialReads++; throw new Error('credential access forbidden in settings handler'); }
  };
  Pebble.registerSourceHandler = function () {};
  Pebble.registerActionHandler = function () {};
  Pebble.registerConfigHandler = function (handler) { configHandler = handler; };
  const localStorage = {
    getItem(key) {
      if (options.failStorageRead) throw new Error('local storage unavailable');
      return stored.has(key) ? stored.get(key) : null;
    },
    setItem(key, value) {
      if (options.failStorageWrite) throw new Error('local storage unavailable');
      stored.set(key, String(value));
    }
  };
  const pluginContext = vm.createContext({
    Pebble, localStorage, fetch() { throw new Error('unexpected network request'); },
    console: { log() {} }, Promise, Date, Math, JSON, Object, Array, String, Number, Error,
    setTimeout, clearTimeout
  });
  const pluginScript = fs.readFileSync(path.join(root, 'src/plugin/index.js'), 'utf8');
  vm.runInContext(pluginScript, pluginContext, { filename: 'src/plugin/index.js' });
  const context = vm.createContext({
    document, Pebble, Promise, Array, String, Number, Error, Object, console,
    structuredClone
  });
  vm.runInContext(combinedPageScript(), context, { filename: 'src/config.html:ocstatus-settings' });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return {
    document, radios, sent, listeners, flush, stored, notifications,
    get credentialReads() { return credentialReads; },
    invokePlugin(message) { return new Promise(resolve => configHandler(message, resolve)); },
    resolveLoad() {
      assert.equal(typeof resolveDeferredLoad, 'function', 'a deferred load is pending');
      const resolve = resolveDeferredLoad;
      resolveDeferredLoad = null;
      resolve();
    },
    async ready(target) { listeners.ready({ target }); await flush(); },
    async save() { element('ocstatusSave').listeners.click(); await flush(); },
    async retry() { element('ocstatusRetry').listeners.click(); await flush(); }
  };
}

test('combined manifest preserves watchapp identity and references generated plugin assets', () => {
  const pebble = packageJson.pebble;
  assert.equal(pebble.uuid, '67166e14-419d-42b3-9bb4-af34cc83b436');
  assert.deepEqual(pebble.targetPlatforms, ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint', 'gabbro']);
  assert.equal(pebble.projectType, undefined);
  assert.equal(pebble.configPage, 'src/config.html');
  assert.equal(pebble.plugin.script, 'src/plugin/index.js');
  assert.ok(Array.isArray(pebble.plugin.sources) && pebble.plugin.sources.length > 0);
  assert.ok(Array.isArray(pebble.plugin.actions) && pebble.plugin.actions.length > 0);
  assert.deepEqual(pebble.usesPermissions.map(permission =>
    typeof permission === 'string' ? permission : permission.name),
  ['Internet', 'LocalNetwork', 'ShowNotifications', 'InvokeAction']);
  assert.equal(pebble.usesPermissions.find(permission => permission.name === 'ShowNotifications').required, false);
  const legacyAction = pebble.usesPermissions.find(permission => permission.name === 'InvokeAction');
  assert.equal(legacyAction.plugin, '4e2c758f-8a31-4bf2-a6d9-7c40ec9b5173');
  assert.equal(legacyAction.required, false);
  assert.notEqual(legacyAction.plugin, pebble.uuid);
  assert.ok(pebble.messageKeys.includes('open_reply'));
  assert.ok(fs.existsSync(path.join(root, pebble.plugin.script)));
  assert.ok(fs.existsSync(path.join(root, pebble.configPage)));
  assert.match(fs.readFileSync(path.join(root, pebble.plugin.script), 'utf8'),
    /^globalThis\.__ocStatusBundled = true;\n/);
});

test('watch preferences load and save through bundled plugin without PKJS readiness or credentials', async () => {
  const page = createSettingsPage({ storage: {
    'ocstatus.settings.v1': JSON.stringify({
      poll_rate: 30, only_action: 1, subagents: 'number', mark_read_after: 900,
      canned_replies: ['Go', 'Run tests']
    })
  } });
  assert.deepEqual(page.sent, []);
  assert.equal(page.document.getElementById('ocstatusControls').disabled, true);
  await page.ready('pkjs');
  assert.deepEqual(page.sent, [], 'PKJS readiness alone must not load watch preferences');
  await page.ready('plugin');
  assert.equal(page.sent[0].target, 'plugin');
  assert.deepEqual(page.sent[0].message, { type: 'ocstatus_settings' });
  assert.equal(page.radios.ocstatus_poll_rate.find(radio => radio.checked).value, '30');
  assert.equal(page.radios.ocstatus_mark_read_after.find(radio => radio.checked).value, '900');
  assert.equal(page.radios.ocstatus_subagents.find(radio => radio.checked).value, 'number');
  assert.equal(page.document.getElementById('ocstatus_only_action').checked, true);
  assert.equal(page.document.getElementById('ocstatus_canned_replies').value, 'Go\nRun tests');

  page.radios.ocstatus_poll_rate.forEach(radio => { radio.checked = radio.value === '10'; });
  page.radios.ocstatus_mark_read_after.forEach(radio => { radio.checked = radio.value === '300'; });
  page.radios.ocstatus_subagents.forEach(radio => { radio.checked = radio.value === 'hide'; });
  page.document.getElementById('ocstatus_only_action').checked = false;
  page.document.getElementById('ocstatus_canned_replies').value = 'Continue\nRun tests';
  page.document.getElementById('ocstatusSave').listeners.click();
  page.document.getElementById('ocstatusSave').listeners.click();
  await page.flush();
  assert.equal(page.sent.filter(call => call.message.type === 'ocstatus_save_settings').length, 1,
    'duplicate clicks do not create duplicate saves');
  assert.equal(page.sent[1].target, 'plugin');
  assert.deepEqual(page.sent[1].message, {
    type: 'ocstatus_save_settings',
    settings: {
      poll_rate: 10,
      only_action: 0,
      subagents: 'hide',
      mark_read_after: 300,
      canned_replies: ['Continue', 'Run tests']
    }
  });
  assert.deepEqual(JSON.parse(page.stored.get('ocstatus.settings.v1')), page.sent[1].message.settings);
  assert.deepEqual(page.notifications, [{ type: 'ocstatus_reload_settings' }]);
  assert.equal(page.credentialReads, 0);
  assert.match(page.document.getElementById('ocstatusFeedback').textContent, /saved/i);

  const reopened = createSettingsPage({
    readyTargets: ['plugin'], storage: Object.fromEntries(page.stored)
  });
  await reopened.flush();
  assert.equal(reopened.radios.ocstatus_poll_rate.find(radio => radio.checked).value, '10');
  assert.equal(reopened.radios.ocstatus_subagents.find(radio => radio.checked).value, 'hide');
  assert.equal(reopened.document.getElementById('ocstatus_canned_replies').value, 'Continue\nRun tests');
});

test('late plugin-ready replay loads settings once; failed load retries without enabling Save', async () => {
  const late = createSettingsPage({ readyTargets: ['plugin'] });
  await late.flush();
  assert.deepEqual(late.sent.map(call => call.message.type), ['ocstatus_settings']);
  assert.equal(late.radios.ocstatus_subagents.find(radio => radio.checked).value, 'show');
  await late.ready('plugin');
  assert.equal(late.sent.length, 1, 'ready replay and event do not duplicate the load');

  const delayed = createSettingsPage();
  await delayed.ready('pkjs');
  assert.equal(delayed.sent.length, 0);
  await delayed.ready('plugin');
  await delayed.ready('plugin');
  assert.equal(delayed.sent.filter(call => call.message.type === 'ocstatus_settings').length, 1);

  const inFlight = createSettingsPage({ deferLoad: true });
  await inFlight.ready('plugin');
  await inFlight.ready('plugin');
  assert.equal(inFlight.sent.filter(call => call.message.type === 'ocstatus_settings').length, 1,
    'replayed ready does not duplicate an in-flight load');
  inFlight.resolveLoad();
  await inFlight.flush();
  assert.equal(inFlight.document.getElementById('ocstatusSave').disabled, false);

  const unavailable = createSettingsPage({ readyTargets: ['plugin'], failLoadCount: 1 });
  await unavailable.flush();
  assert.equal(unavailable.document.getElementById('ocstatusControls').disabled, true);
  assert.equal(unavailable.document.getElementById('ocstatusSave').disabled, true);
  assert.equal(unavailable.document.getElementById('ocstatusRetry').hidden, false);
  assert.match(unavailable.document.getElementById('ocstatusFeedback').textContent, /temporary/i);
  assert.equal(unavailable.sent.some(call => call.message.type === 'ocstatus_save_settings'), false);
  await unavailable.retry();
  assert.equal(unavailable.document.getElementById('ocstatusControls').disabled, false);
  assert.equal(unavailable.document.getElementById('ocstatusSave').disabled, false);
  assert.equal(unavailable.sent.filter(call => call.message.type === 'ocstatus_settings').length, 2);
});

test('missing settings use shared defaults; failed or corrupt reads never overwrite stored data', async () => {
  const missing = createSettingsPage({ readyTargets: ['plugin'] });
  await missing.flush();
  assert.equal(missing.radios.ocstatus_poll_rate.find(radio => radio.checked).value, '0');
  assert.equal(missing.document.getElementById('ocstatus_canned_replies').value, 'Continue\nYes\nNo\nRun tests');
  assert.equal(missing.stored.has('ocstatus.settings.v1'), false, 'load defaults do not persist');

  for (const options of [
    { storage: { 'ocstatus.settings.v1': '{broken' },
      original: '{broken' },
    { failStorageRead: true, original: null }
  ]) {
    const failed = createSettingsPage({ ...options, readyTargets: ['plugin'] });
    await failed.flush();
    assert.equal(failed.document.getElementById('ocstatusSave').disabled, true);
    assert.equal(failed.document.getElementById('ocstatusRetry').hidden, false);
    assert.equal(failed.sent.some(call => call.message.type === 'ocstatus_save_settings'), false);
    if (options.original !== null) assert.equal(failed.stored.get('ocstatus.settings.v1'), options.original);
    const response = await failed.invokePlugin({
      type: 'ocstatus_save_settings', settings: { poll_rate: 60 }
    });
    assert.ok(response.error, 'save refuses to replace unreadable/corrupt settings');
    if (options.original !== null) assert.equal(failed.stored.get('ocstatus.settings.v1'), options.original);
  }

  const writeFailure = createSettingsPage({
    failStorageWrite: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 10 }) }
  });
  const existing = writeFailure.stored.get('ocstatus.settings.v1');
  const response = await writeFailure.invokePlugin({
    type: 'ocstatus_save_settings', settings: { poll_rate: 60 }
  });
  assert.ok(response.error);
  assert.equal(writeFailure.stored.get('ocstatus.settings.v1'), existing);
});

test('PKJS reload notification failure does not turn a durable plugin save into failure', async () => {
  const page = createSettingsPage({
    readyTargets: ['plugin'],
    refreshError: true,
    storage: { 'ocstatus.settings.v1': JSON.stringify({ poll_rate: 30 }) }
  });
  await page.flush();
  await page.save();
  assert.match(page.document.getElementById('ocstatusFeedback').textContent, /saved/i);
  assert.equal(JSON.parse(page.stored.get('ocstatus.settings.v1')).poll_rate, 30);
  assert.equal(page.credentialReads, 0);
});

test('generated config and script are consumable and sync check passes', () => {
  const html = fs.readFileSync(path.join(root, 'src/config.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
  assert.equal(scripts.length, 2, 'plugin config runtime plus watch settings runtime');
  for (const script of scripts) new vm.Script(script);
  for (const id of ['ocstatusPreferences', 'ocstatusControls', 'ocstatusSave', 'ocstatusRetry', 'replyAlerts']) {
    assert.match(html, new RegExp('\\bid="' + id + '"'), `combined config page has #${id}`);
  }
  assert.match(html, /Pebble\.sendMessage\('plugin', message\)/);
  assert.match(html, /Pebble\.readyTargets\(\)/);
  const pluginScript = fs.readFileSync(path.join(root, 'src/plugin/index.js'), 'utf8');
  new vm.Script(pluginScript);
  assert.match(pluginScript, /globalThis\.__ocStatusBundled = true;/);
  assert.match(html, /ocstatus_reload_settings/);
});

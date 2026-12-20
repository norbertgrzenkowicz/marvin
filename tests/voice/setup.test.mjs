import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, byTestId, makeEvent, tick } from './dom.mjs';
import { installSpeech, uninstallSpeech } from './fakes.mjs';
import { startCall, dictate } from '../../web/voice/index.js';

const bot = { id: 'jaca', language: 'pl-PL' };

function browser(t) {
  const doc = installDom();
  const speech = installSpeech();
  const installs = [];
  const installed = new Set(['en-US']);
  const Ctor = globalThis.SpeechRecognition;
  Ctor.available = async ({ langs: [lang], processLocally }) =>
    !processLocally ? 'unavailable' : installed.has(lang) ? 'available' : 'downloadable';
  Ctor.install = ({ langs: [lang] }) => new Promise(resolve => {
    installs.push({ lang, finish(ok = true) {
      if (ok) installed.add(lang);
      resolve(ok);
    } });
  });
  const starts = () => speech.recognitions.filter(rec => rec.started);
  const call = () => {
    const c = startCall({ bot });
    t.after(() => c.end());
    return c;
  };
  t.after(() => {
    for (const setup of installs) setup.finish(false);
    uninstallSpeech();
  });
  return { doc, installed, installs, starts, call, Ctor };
}

test('one Polish install serves dictation and reopened calls; only the current call listens', async t => {
  const { call, installs, starts } = browser(t);
  const stop = dictate('pl-PL', assert.fail, assert.fail);
  await tick(0);
  stop();
  const first = call();
  await tick(0);
  first.end();
  const current = call();
  await tick(0);
  assert.equal(starts().length, 0);
  assert.deepEqual(installs.map(i => i.lang), ['pl-PL']);
  assert.match(current.element.querySelector('.vc-status-text').textContent, /Polish/);
  installs[0].finish();
  await tick(0);
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].processLocally, true);
  starts()[0].begin();
  assert.equal(current.element.querySelector('.vc-status-text').textContent, 'Listening');
  current.end();
  call();
  await tick(0);
  assert.equal(starts().length, 2);
  assert.equal(installs.length, 1);
});

for (const interrupt of ['mute', 'type', 'hide', 'hang up']) {
  test(`finishing setup cannot open the mic after ${interrupt}`, async t => {
    const { call, installs, starts, doc } = browser(t);
    const c = call();
    await tick(0);
    assert.equal(installs.length, 1);
    if (interrupt === 'mute') byTestId(c.element, 'mute').click();
    if (interrupt === 'type') byTestId(c.element, 'voice-input').focus();
    if (interrupt === 'hide') {
      doc.hidden = true;
      doc.dispatchEvent(makeEvent('visibilitychange'));
    }
    if (interrupt === 'hang up') c.end();
    installs[0].finish();
    await tick(0);
    assert.equal(starts().length, 0);
  });
}

test('declining a download leaves typing available and permits a retry in the same call', async t => {
  const { installs, starts, call } = browser(t);
  const c = call();
  await tick(0);
  assert.equal(installs.length, 1);
  installs[0].finish(false);
  await tick(0);
  assert.match(c.element.querySelector('.vc-alert').textContent, /setup|install/i);
  assert.equal(byTestId(c.element, 'voice-input').disabled, false);
  assert.equal(starts().length, 0);
  const retry = c.element.querySelectorAll('button').find(b => b.textContent === 'Retry setup');
  assert.equal(retry.hidden, false);
  retry.click();
  await tick(0);
  assert.equal(installs.length, 2);
  installs[1].finish();
  await tick(0);
  assert.equal(starts().length, 1);
  assert.equal(retry.hidden, true);
  assert.equal(c.element.querySelector('.vc-alert').hidden, true);
});

test('reloading during a browser install waits for the cached model instead of initiating another', async t => {
  const { installed, installs, starts, call } = browser(t);
  const saved = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  for (const ageMinutes of [0, 31]) {
    saved.set('marvin-speech-setup:pl-PL', String(Date.now() - ageMinutes * 60_000));
    const c = call();
    await tick(0);
    assert.equal(installs.length, 0, `restarted after ${ageMinutes} minutes`);
    assert.equal(starts().length, 0);
    assert.match(c.element.querySelector('.vc-status-text').textContent, /waiting/i);
    c.end();
  }
  installed.add('pl-PL');
  call();
  await tick(0);
  assert.equal(starts().length, 1);
  assert.equal(installs.length, 0);
  assert.equal(saved.size, 0);
});

test('a working default recognizer needs no access to the local model service', async t => {
  const { call, Ctor, starts, installs } = browser(t);
  Ctor.available = async opts => {
    if (opts.processLocally) throw new Error('No on-device recognition service');
    return 'available';
  };
  call();
  await tick(0);
  assert.equal(starts().length, 1);
  assert.equal(installs.length, 0);
  assert.notEqual(starts()[0].processLocally, true);
});

test('cancelled dictation never starts a download after a delayed availability check', async t => {
  const { Ctor, installs, starts } = browser(t);
  const gate = Promise.withResolvers();
  Ctor.available = () => gate.promise;
  const stop = dictate('pl-PL', assert.fail, assert.fail);
  stop();
  gate.resolve('downloadable');
  await tick(0);
  assert.equal(starts().length, 0);
  assert.equal(installs.length, 0);
});

test('ending a call while the browser is downloading releases its next model check', async t => {
  const { call, Ctor } = browser(t);
  Ctor.available = async opts => opts.processLocally ? 'downloading' : 'unavailable';
  const pending = new Set();
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    const timer = schedule(() => { pending.delete(timer); callback(); }, ms);
    pending.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => {
    pending.delete(timer);
    cancel(timer);
  });
  const c = call();
  await tick(0);
  assert.match(c.element.querySelector('.vc-status-text').textContent, /Waiting/);
  c.end();
  assert.equal(pending.size, 0);
});

test('a synchronous install denial does not poison future attempts in the same page', async t => {
  const { call, Ctor, installs } = browser(t);
  const install = Ctor.install;
  Ctor.install = () => { throw new DOMException('Gesture expired', 'NotAllowedError'); };
  const first = call();
  await tick(0);
  first.end();
  Ctor.install = install;
  call();
  await tick(0);
  assert.equal(installs.length, 1);
});

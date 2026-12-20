import test from 'node:test';
import assert from 'node:assert/strict';
import { tick } from './dom.mjs';
import { installSpeech, uninstallSpeech } from './fakes.mjs';
import { dictate } from '../../web/voice/index.js';

function setup(t, speechOptions = {}) {
  const speech = installSpeech(speechOptions);
  t.after(() => uninstallSpeech());
  return speech;
}

test('dictate streams the cumulative final transcript and stops on demand', (t) => {
  const speech = setup(t);
  const texts = [];
  const errors = [];
  const stop = dictate('pl-PL', (text) => texts.push(text), (error) => errors.push(error));
  assert.equal(typeof stop, 'function');
  assert.equal(speech.recognitions.length, 1);
  const rec = speech.recognitions[0];
  assert.equal(rec.lang, 'pl-PL');
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.started, true);

  rec.result([['dzie', false]]);
  assert.deepEqual(texts, []);

  rec.result([['dzień dobry', true]]);
  assert.deepEqual(texts, ['dzień dobry']);

  rec.result([
    ['dzień dobry', true],
    [' jak', false],
  ]);
  assert.deepEqual(texts, ['dzień dobry']);

  rec.result([
    ['dzień dobry', true],
    [' jak się masz', true],
  ]);
  assert.deepEqual(texts, ['dzień dobry', 'dzień dobry jak się masz']);

  stop();
  assert.equal(rec.aborted, true);
  assert.equal(rec.onresult, null);
  assert.equal(rec.onerror, null);
  assert.equal(rec.onend, null);
  assert.deepEqual(errors, []);

  // Stale callbacks after stop are impossible and a second stop is harmless.
  rec.result([['more', true]]);
  stop();
  assert.deepEqual(texts, ['dzień dobry', 'dzień dobry jak się masz']);
});

test('dictate defaults language, stops on natural end, and reports no speech once', (t) => {
  const speech = setup(t);
  const texts = [];
  const errors = [];
  dictate(undefined, (text) => texts.push(text), (error) => errors.push(error));
  const rec = speech.recognitions[0];
  assert.equal(rec.lang, 'en-US');
  rec.end();
  assert.deepEqual(texts, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'no-speech');
  assert.match(errors[0].message, /no speech/i);
  rec.end();
  assert.equal(errors.length, 1);
});

test('dictate natural end after a final result is silent', (t) => {
  const speech = setup(t);
  const texts = [];
  const errors = [];
  dictate('en-US', (text) => texts.push(text), (error) => errors.push(error));
  const rec = speech.recognitions[0];
  rec.result([['finished sentence', true]]);
  rec.end();
  assert.deepEqual(texts, ['finished sentence']);
  assert.deepEqual(errors, []);
});

test('dictate maps microphone errors to readable Error objects and ignores aborted', (t) => {
  for (const [code, pattern] of [
    ['not-allowed', /blocked/i],
    ['service-not-allowed', /blocked/i],
    ['audio-capture', /no microphone/i],
    ['network', /network/i],
    ['no-speech', /no speech/i],
    ['language-not-supported', /does not support this language/i],
    ['mystery', /stopped/i],
  ]) {
    const speech = setup(t);
    const errors = [];
    dictate('en-US', () => {}, (error) => errors.push(error));
    const rec = speech.recognitions[0];
    rec.error(code);
    assert.equal(errors.length, 1, code);
    assert.ok(errors[0] instanceof Error);
    assert.equal(errors[0].code, code === 'mystery' ? 'unknown' : code);
    assert.match(errors[0].message, pattern);
    assert.equal(rec.onerror, null);
    rec.end();
    rec.error(code);
    assert.equal(errors.length, 1);
  }

  const speech = setup(t);
  const errors = [];
  dictate('en-US', () => {}, (error) => errors.push(error));
  speech.recognitions[0].error('aborted');
  assert.equal(errors.length, 0);
  assert.equal(speech.recognitions[0].aborted, false);
});

test('dictate reports unsupported asynchronously and stop cancels a pending report', async (t) => {
  setup(t, { recognition: false });
  const errors = [];
  const stop = dictate('en-US', () => {}, (error) => errors.push(error));
  assert.equal(typeof stop, 'function');
  assert.equal(errors.length, 0);
  await tick(0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'unsupported');
  assert.match(errors[0].message, /not available/i);

  const errors2 = [];
  const stop2 = dictate('en-US', () => {}, (error) => errors2.push(error));
  stop2();
  await tick(0);
  assert.equal(errors2.length, 0);
});

test('dictate replaces an active dictation and still delivers callbacks only for the newest', (t) => {
  const speech = setup(t);
  const first = [];
  const second = [];
  const errors = [];
  dictate('en-US', (text) => first.push(text), () => {});
  const firstRec = speech.recognitions[0];
  const stopSecond = dictate('en-US', (text) => second.push(text), (error) => errors.push(error));
  assert.equal(firstRec.aborted, true);
  assert.equal(firstRec.onresult, null);
  assert.equal(speech.recognitions.length, 2);
  const secondRec = speech.recognitions[1];
  secondRec.result([['new', true]]);
  assert.deepEqual(first, []);
  assert.deepEqual(second, ['new']);
  assert.deepEqual(errors, []);
  stopSecond();
  assert.equal(secondRec.aborted, true);
});

test('dictate reports synchronous start failures asynchronously', async (t) => {
  const speech = setup(t);
  // Force the next Recognition to throw from start().
  const Original = globalThis.SpeechRecognition;
  globalThis.SpeechRecognition = class extends Original {
    start() {
      throw new Error('InvalidStateError');
    }
  };
  const errors = [];
  const stop = dictate('en-US', () => {}, (error) => errors.push(error));
  assert.equal(typeof stop, 'function');
  assert.equal(errors.length, 0);
  await tick(0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'start-failed');
  assert.equal(speech.recognitions.length, 1);
  assert.equal(speech.recognitions[0].aborted, false);
});

test('dictation trims Go whitespace boundaries', (t) => {
  const speech = setup(t);
  const texts = [];
  dictate('en-US', (text) => texts.push(text), () => {});
  speech.recognitions[0].result([['\u0085hello\uFEFF', true]]);
  assert.deepEqual(texts, ['hello\uFEFF']);
});

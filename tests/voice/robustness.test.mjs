import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, makeEvent, tick, byTestId } from './dom.mjs';
import { installSpeech, uninstallSpeech, installAudio, uninstallAudio } from './fakes.mjs';
import { startCall } from '../../web/voice/index.js';
import { createVoicePlayer } from '../../web/voice/player.js';
import { submitMessage, deliverReply } from '../../web/sync.js';

const MARVIN = {
  id: 'marvin',
  name: 'Marvin',
  color: '#ff8766',
  role: 'owner',
  language: 'en-US',
  voice: '',
  speed: 1,
  provider: 'local',
  notify: true,
};

function open(t, options = {}) {
  const {
    bot = MARVIN,
    speech = {},
    send = async () => 'job-1',
    initial,
    initialJobId,
    startMuted = false,
  } = options;
  const doc = installDom();
  const speechState = installSpeech(speech);
  const sent = [];
  let endCount = 0;
  let endedTurns = null;
  const call = startCall({
    allowOtherVoices: true,
    bot,
    initial,
    initialJobId,
    startMuted,
    send: (text, ...rest) => {
      sent.push(text);
      return send(text, ...rest);
    },
    onEnd: (turns) => {
      endCount += 1;
      endedTurns = turns;
    },
  });
  const dialog = doc.querySelector('dialog[data-testid="voice-call"]');
  t.after(() => {
    try {
      call.end();
    } catch {
      /* already gone */
    }
    uninstallSpeech();
  });
  return { doc, speechState, sent, call, dialog, endCount: () => endCount, endedTurns: () => endedTurns };
}

const statusOf = (dialog) => dialog.querySelector('.vc-status-text').textContent;
const rec = (speech, index = -1) => (index < 0 ? speech.recognitions.at(index) : speech.recognitions[index]);
const submitForm = (dialog, text) => {
  byTestId(dialog, 'voice-input').value = text;
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
};
async function until(predicate, label = 'condition') {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function installFetch(handler) {
  const state = { requests: [] };
  const previous = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    const request = {
      url,
      init,
      body: init.body ? JSON.parse(init.body) : null,
      aborted: false,
    };
    state.requests.push(request);
    init.signal?.addEventListener?.('abort', () => {
      request.aborted = true;
    });
    return Promise.resolve().then(() => handler(request, init.signal));
  };
  return {
    state,
    restore() {
      if (previous === undefined) delete globalThis.fetch;
      else globalThis.fetch = previous;
    },
  };
}

function installToken(token = '') {
  const previous = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem(key) {
      return key === 'marvin-token' ? token : null;
    },
    setItem() {},
    removeItem() {},
  };
  return () => {
    if (previous === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previous;
  };
}

const okAudio = () => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
});

test('serializes accepted turns, speaks each job once, and never listens over speech', async (t) => {
  const controls = [];
  const env = open(t, {
    send: (text) =>
      new Promise((resolve) => {
        controls.push({ text, resolve });
      }),
  });
  const { dialog, speechState, call, sent } = env;
  const recsBefore = speechState.recognitions.length;

  submitForm(dialog, 'first');
  submitForm(dialog, 'second');
  assert.deepEqual(sent, ['first']);
  assert.equal(controls.length, 1);
  controls[0].resolve('job-1');
  await tick(0);

  assert.equal(call.reply('First answer.', 'job-1'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.notEqual(statusOf(dialog), 'Speaking');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  assert.equal(speechState.recognitions.length, recsBefore);

  speechState.utterances[0].begin();
  assert.equal(statusOf(dialog), 'Speaking');
  assert.deepEqual(sent, ['first']);
  assert.equal(speechState.recognitions.length, recsBefore);

  speechState.utterances[0].finish();
  await tick(5);
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(speechState.recognitions.length, recsBefore);

  controls[1].resolve('job-2');
  await tick(0);
  assert.equal(call.reply('Second answer.', 'job-2'), true);
  assert.equal(call.reply('First answer.', 'job-1'), false);
  assert.equal(call.reply('Second answer.', 'job-2'), false);
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Second answer.');

  speechState.utterances[1].begin();
  assert.equal(statusOf(dialog), 'Speaking');
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('early duplicate replies speak once after send resolves', async (t) => {
  let resolveSend;
  const env = open(t, {
    send: () => new Promise((resolve) => {
      resolveSend = resolve;
    }),
  });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'slow');
  assert.equal(call.reply('Early answer.', 'job-9'), true);
  assert.equal(call.reply('Early answer.', 'job-9'), true);
  assert.equal(speechState.utterances.length, 0);
  resolveSend('job-9');
  await tick(0);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Early answer.');
  assert.equal(call.reply('Early answer.', 'job-9'), false);
  assert.equal(speechState.utterances.length, 1);
});

test('a reply arriving while listening stops recognition before speaking', async (t) => {
  const env = open(t, { initial: 'First answer.' });
  const { dialog, speechState, call } = env;
  const first = speechState.utterances[0];
  first.begin();
  first.finish();
  await tick(5);
  assert.equal(statusOf(dialog), 'Listening');
  const listening = rec(speechState);
  listening.begin();
  listening.result([['half', false]]);
  const recsBefore = speechState.recognitions.length;

  assert.equal(call.reply('New answer.'), true);
  assert.equal(listening.aborted, true);
  assert.equal(listening.onend, null);
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'New answer.');
  assert.notEqual(statusOf(dialog), 'Listening');
  assert.equal(speechState.recognitions.length, recsBefore);

  speechState.utterances[1].begin();
  assert.equal(statusOf(dialog), 'Speaking');
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(statusOf(dialog), 'Listening');
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('Speaking starts only on utterance start and a stalled start falls back to local audio', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, { initial: 'Stalled.', initialJobId: 'job-9' });
  const { dialog, speechState } = env;
  assert.equal(speechState.utterances.length, 1);
  assert.notEqual(statusOf(dialog), 'Speaking');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  assert.equal(audioState.contexts.length, 1);

  await tick(2150);
  assert.equal(fetchCtl.state.requests.length, 1);
  const request = fetchCtl.state.requests[0];
  assert.equal(request.url, '/api/speech');
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(request.body, { botId: 'marvin', jobId: 'job-9' });
  await tick(20);
  assert.equal(audioState.decoded.length, 1);
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(speechState.utterances[0].onend, null);

  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Listening');
  assert.equal(speechState.recognitions.length, 1);
});

test('external interrupted and canceled errors never leave Speaking stuck and Play again retries', (t) => {
  const env = open(t, { initial: 'Hello.', initialJobId: 'job-4' });
  const { dialog, speechState } = env;
  const again = byTestId(dialog, 'play-again');
  const first = speechState.utterances[0];
  first.begin();
  assert.equal(statusOf(dialog), 'Speaking');
  first.fail('interrupted');
  assert.notEqual(statusOf(dialog), 'Speaking');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(again.hidden, false);
  assert.match(dialog.querySelector('.vc-note').textContent, /play again/i);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Hello.');
  assert.equal(speechState.recognitions.length, 0);

  again.click();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Hello.');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Hello.');
  speechState.utterances[1].begin();
  speechState.utterances[1].fail('canceled');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(again.hidden, false);
});

test('a Web Speech failure before start uses local audio fallback', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('tok');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, { initial: 'Hello.', initialJobId: 'job-5' });
  const { dialog, speechState } = env;
  const utterance = speechState.utterances[0];
  assert.notEqual(statusOf(dialog), 'Speaking');
  utterance.fail('not-allowed');
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-5' });
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Listening');
});

test('missing TTS uses local audio fallback and Play again retries a busy 503 without mutation', async (t) => {
  let failSpeech = true;
  const fetchCtl = installFetch(() => (failSpeech ? { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) } : okAudio()));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, { speech: { synthesis: false }, send: async () => 'job-3' });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'question');
  await tick(0);
  assert.deepEqual(sent, ['question']);
  failSpeech = true;
  assert.equal(call.reply('Text answer', 'job-3'), true);
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.equal(fetchCtl.state.requests[0].url, '/api/speech');
  assert.equal(fetchCtl.state.requests[0].init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-3' });
  const again = byTestId(dialog, 'play-again');
  assert.equal(again.hidden, false);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Text answer');

  failSpeech = false;
  again.click();
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 2);
  assert.deepEqual(fetchCtl.state.requests[1].body, { botId: 'marvin', jobId: 'job-3' });
  assert.deepEqual(sent, ['question']);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Text answer');
  assert.equal(speechState.utterances.length, 0);
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Listening');
});

test('a report spoken through local audio stays muted after playback', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    speech: { synthesis: false },
    initial: 'Ready report.',
    initialJobId: 'job-report',
    startMuted: true,
  });
  const { dialog, speechState } = env;
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-report' });
  assert.equal('Authorization' in fetchCtl.state.requests[0].init.headers, false);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Muted');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(speechState.recognitions.length, 0);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
});

test('hang up and background abort local audio without stale callbacks', async (t) => {
  let pendingResolve;
  const fetchCtl = installFetch(
    (request, signal) => {
      if (fetchCtl.state.requests.length > 1) return okAudio();
      return new Promise((resolve, reject) => {
        signal?.addEventListener?.('abort', () => reject(new Error('aborted')));
        pendingResolve = () => resolve(okAudio());
      });
    },
  );
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    speech: { synthesis: false },
    initial: 'Report',
    initialJobId: 'job-r',
    startMuted: true,
  });
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.equal(fetchCtl.state.requests[0].body.jobId, 'job-r');
  env.call.end();
  assert.equal(fetchCtl.state.requests[0].aborted, true);
  assert.equal(audioState.contexts[0].closed, true);
  pendingResolve?.();
  await tick(20);
  assert.equal(audioState.sources.length, 0);
  assert.equal(env.speechState.recognitions.length, 0);

  const playing = open(t, {
    speech: { synthesis: false },
    initial: 'Playing',
    initialJobId: 'job-p',
  });
  await tick(20);
  assert.equal(audioState.sources.length, 1);
  const source = audioState.sources[0];
  assert.equal(source.started, true);
  assert.equal(statusOf(playing.dialog), 'Speaking');
  playing.doc.hidden = true;
  playing.doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(source.stopped, true);
  assert.notEqual(statusOf(playing.dialog), 'Speaking');
  const recsBefore = playing.speechState.recognitions.length;
  source.onended?.();
  await tick(5);
  assert.equal(playing.speechState.recognitions.length, recsBefore);
  assert.equal(byTestId(playing.dialog, 'play-again').hidden, false);
});

test('muting during local audio finishes quietly without listening', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    speech: { synthesis: false },
    initial: 'Playing',
    initialJobId: 'job-m',
    startMuted: false,
  });
  const { dialog, speechState } = env;
  await tick(20);
  assert.equal(audioState.sources.length, 1);
  byTestId(dialog, 'mute').click();
  audioState.sources[0].onended?.();
  await tick(5);
  assert.equal(statusOf(dialog), 'Muted');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(speechState.recognitions.length, 0);
});

test('long replies speak in bounded segments, resume paused synth, and prefer available language voice', (t) => {
  const long = Array.from({ length: 30 }, (_, i) => `Sentence ${i + 1} continues with enough words to stretch the reply.`).join(' ');
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'Jan', speed: 1 },
    initial: 'x',
  });
  const { dialog, speechState, call } = env;
  speechState.synth.paused = true;
  assert.equal(call.reply(long), true);
  assert.ok(speechState.resumeCount >= 1);
  const startIndex = speechState.utterances.length - 1;
  assert.ok(startIndex >= 1);
  const first = speechState.utterances[startIndex];
  assert.ok(first.text.length <= 220);
  assert.equal(first.voice.name, 'Jan');
  assert.equal(first.lang, 'pl-PL');

  first.begin();
  assert.equal(statusOf(dialog), 'Speaking');
  const recsBefore = speechState.recognitions.length;
  first.finish();
  let guard = 0;
  while (speechState.recognitions.length === recsBefore && guard++ < 60) {
    const next = speechState.utterances.at(-1);
    if (!next || next === first) break;
    next.begin();
    next.finish();
  }
  const segments = speechState.utterances.slice(startIndex);
  assert.ok(segments.length > 1);
  for (const utterance of segments) assert.ok(utterance.text.length <= 220);
  assert.equal(segments.map((utterance) => utterance.text).join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '));
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('an utterance that ends before start falls back before first start', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, { initial: 'Quick.', initialJobId: 'job-premature' });
  const { dialog, speechState } = env;
  assert.notEqual(statusOf(dialog), 'Speaking');
  speechState.utterances[0].finish();
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-premature' });
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Listening');
});

test('a later segment that ends before start offers replay instead of succeeding', async (t) => {
  const long = Array.from({ length: 12 }, (_, i) => `Sentence ${i + 1} continues with enough words to stretch the reply.`).join(' ');
  const env = open(t, {});
  const { dialog, speechState, call } = env;
  assert.equal(call.reply(long), true);
  const first = speechState.utterances.at(-1);
  first.begin();
  first.finish();
  const second = speechState.utterances.at(-1);
  assert.notEqual(second, first);
  second.finish();
  await tick(20);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.match(dialog.querySelector('.vc-note').textContent, /play again/i);
  const recsBefore = speechState.recognitions.length;
  await tick(10);
  assert.equal(speechState.recognitions.length, recsBefore);
});

test('background hides guards playback, recognition, focus timers, and retains replay', async (t) => {
  let resolveSend;
  const env = open(t, {
    send: () => new Promise((resolve) => {
      resolveSend = resolve;
    }),
  });
  const { doc, dialog, speechState, call } = env;
  const input = byTestId(dialog, 'voice-input');
  input.focus();
  input.blur();
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(250);
  const recsHidden = speechState.recognitions.length;
  assert.equal(recsHidden, 1);

  submitForm(dialog, 'question');
  resolveSend('job-bg');
  await tick(0);
  assert.equal(call.reply('Delayed answer.', 'job-bg'), true);
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(speechState.recognitions.length, recsHidden);
  assert.notEqual(statusOf(dialog), 'Speaking');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Delayed answer.');
  assert.equal(byTestId(dialog, 'play-again').hidden, false);

  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(speechState.recognitions.length, recsHidden);
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.length, 1);
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsHidden + 1);
});

test('interrupt is exposed during preparation and cancels pending playback', async (t) => {
  let releaseFetch;
  const fetchCtl = installFetch((request, signal) => new Promise((resolve, reject) => {
    signal?.addEventListener?.('abort', () => reject(new Error('aborted')));
    releaseFetch = () => resolve(okAudio());
  }));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, { speech: { synthesis: false }, initial: 'Waiting.', initialJobId: 'job-wait' });
  const { dialog, speechState } = env;
  assert.equal(speechState.utterances.length, 0);
  assert.equal(fetchCtl.state.requests.length, 1);
  const interrupt = dialog.querySelector('[data-testid="interrupt"]');
  assert.equal(interrupt.hidden, false);
  assert.equal(statusOf(dialog), 'Thinking');
  interrupt.click();
  assert.equal(fetchCtl.state.requests[0].aborted, true);
  assert.equal(audioState.sources.length, 0);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  assert.equal(statusOf(dialog), 'Listening');
  releaseFetch?.();
  await tick(20);
  assert.equal(audioState.sources.length, 0);
  assert.equal(statusOf(dialog), 'Listening');
});

test('fallback watchdog stays armed while audio resume is pending', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('secret');
  const audioState = installAudio({ resumePending: true });
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = open(t, { speech: { synthesis: false }, initial: 'Blocked.', initialJobId: 'job-block' });
  const { dialog, speechState } = env;
  assert.equal(audioState.sources.length, 0);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(audioState.decoded.length, 1);
  assert.equal(audioState.contexts[0].state, 'suspended');
  assert.equal(audioState.contexts[0].resumeCount > 0, true);
  t.mock.timers.tick(60000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.notEqual(statusOf(dialog), 'Thinking');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(speechState.recognitions.length, 0);
  assert.equal(audioState.sources.length, 0);
});

test('queued turns preserve FIFO order across playback', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => new Promise((resolve) => {
      controls.set(text, resolve);
    }),
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  assert.deepEqual(sent, ['A']);
  controls.get('A')('job-A');
  await tick(0);
  assert.equal(call.reply('Answer A.', 'job-A'), true);
  assert.equal(speechState.utterances.length, 1);
  speechState.utterances[0].begin();
  submitForm(dialog, 'C');
  assert.deepEqual(sent, ['A']);
  speechState.utterances[0].finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B']);
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  answerB.begin();
  answerB.finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B', 'C']);
  controls.get('C')('job-C');
  await tick(0);
  assert.equal(call.reply('Answer C.', 'job-C'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Answer C.');
});

test('cancelling the active turn resolves queued work before a new submit', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => new Promise((resolve) => {
      controls.set(text, resolve);
    }),
  });
  const { dialog, sent, call } = env;
  submitForm(dialog, 'A');
  controls.get('A')('job-A');
  await tick(0);
  submitForm(dialog, 'B');
  assert.deepEqual(sent, ['A']);
  call.cancel('job-A');
  assert.deepEqual(sent, ['A', 'B']);
  submitForm(dialog, 'C');
  assert.deepEqual(sent, ['A', 'B']);
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  const answerB = env.speechState.utterances[0];
  answerB.begin();
  answerB.finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B', 'C']);
  controls.get('C')('job-C');
});

test('a failed turn hands off to queued work without clearing a newer draft', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => {
      if (text === 'A') return Promise.reject(new Error('offline'));
      return new Promise((resolve) => {
        controls.set(text, resolve);
      });
    },
  });
  const { dialog, sent, call } = env;
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  await tick(0);
  assert.deepEqual(sent, ['A', 'B']);
  const input = byTestId(dialog, 'voice-input');
  assert.equal(input.value, 'A');
  input.value = 'newer draft';
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  assert.equal(input.value, 'newer draft');
});

test('a playback failure hands off queued turns in FIFO order instead of hanging them', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => new Promise((resolve) => {
      controls.set(text, resolve);
    }),
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  submitForm(dialog, 'C');
  controls.get('A')('job-A');
  await tick(0);
  assert.equal(call.reply('Answer A.', 'job-A'), true);
  const answerA = speechState.utterances[0];
  answerA.begin();
  answerA.fail('interrupted');
  await tick(0);
  assert.deepEqual(sent, ['A', 'B']);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  answerB.begin();
  answerB.finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B', 'C']);
  controls.get('C')('job-C');
  await tick(0);
  assert.equal(call.reply('Answer C.', 'job-C'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Answer C.');
});

test('a queued turn does not clear a newer unsent draft', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => new Promise((resolve) => {
      controls.set(text, resolve);
    }),
  });
  const { dialog, sent, call, speechState } = env;
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  const input = byTestId(dialog, 'voice-input');
  input.value = 'draft in progress';
  controls.get('A')('job-A');
  await tick(0);
  assert.equal(call.reply('Answer A.', 'job-A'), true);
  assert.equal(speechState.utterances[0].text, 'Answer A.');
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B']);
  assert.equal(input.value, 'draft in progress');
  controls.get('B')('job-B');
});

test('an ambiguous send failure reconciles a later snapshot reply', async (t) => {
  const env = open(t, {
    send: async () => {
      const error = new Error('lost response');
      error.submissionId = 'job-amb';
      throw error;
    },
  });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'remember fruit');
  await tick(0);
  assert.equal(dialog.querySelector('[role="alert"]').hidden, false);
  assert.equal(byTestId(dialog, 'voice-input').value, 'remember fruit');
  assert.equal(speechState.utterances.length, 0);

  assert.equal(call.reply('Saved: fruit', 'job-amb'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: fruit');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.equal(byTestId(dialog, 'voice-input').value, '');
  assert.equal(call.reply('Saved: fruit', 'job-amb'), false);
  assert.equal(speechState.utterances.length, 1);
});

test('an early deferred reply reconciles an ambiguous send failure', async (t) => {
  let rejectSend;
  const env = open(t, {
    send: () => new Promise((_, reject) => {
      rejectSend = reject;
    }),
  });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'remember fruit');
  assert.equal(call.reply('Saved: fruit', 'job-early'), true);
  assert.equal(speechState.utterances.length, 0);
  const error = new Error('lost response');
  error.submissionId = 'job-early';
  rejectSend(error);
  await tick(0);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: fruit');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
});

function openLostPair(t, first = 'alpha question', second = 'beta question', options = {}) {
  const ids = new Map([[first, 'job-alpha'], [second, 'job-beta']]);
  return open(t, {
    ...options,
    send: async (text) => {
      const error = new Error('lost response');
      error.submissionId = ids.get(text);
      throw error;
    },
  });
}

async function submitLostPair(env) {
  submitForm(env.dialog, 'alpha question');
  await tick(0);
  submitForm(env.dialog, 'beta question');
  await tick(0);
}

test('two stored answers arriving in one snapshot play once each in order without mic between', async (t) => {
  const env = openLostPair(t);
  const { dialog, speechState, call } = env;
  await submitLostPair(env);
  const input = byTestId(dialog, 'voice-input');
  input.value = 'my draft';
  const recsBefore = speechState.recognitions.length;

  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'alpha question');
  const first = speechState.utterances[0];
  first.begin();
  first.finish();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'beta question');
  assert.equal(speechState.recognitions.length, recsBefore);
  const second = speechState.utterances[1];
  second.begin();
  second.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: beta');
  assert.equal(input.value, 'my draft');
  assert.deepEqual(env.sent, ['alpha question', 'beta question']);
});

test('two recovered host audio answers play serially without overlapping or listening between', async (t) => {
  const fetchCtl = installFetch(() => okAudio());
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = openLostPair(t, 'alpha question', 'beta question', { speech: { synthesis: false } });
  const { dialog, speechState, call } = env;
  await submitLostPair(env);
  const recsBefore = speechState.recognitions.length;
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-alpha' });
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(audioState.sources[0].stopped, false);
  assert.equal(speechState.recognitions.length, recsBefore);
  audioState.sources[0].onended?.();
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 2);
  assert.deepEqual(fetchCtl.state.requests[1].body, { botId: 'marvin', jobId: 'job-beta' });
  assert.equal(audioState.sources.length, 2);
  assert.equal(audioState.sources[1].started, true);
  assert.equal(speechState.recognitions.length, recsBefore);
  audioState.sources[1].onended?.();
  await tick(5);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: beta');
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('interrupting a played answer advances the answer backlog without listening between', async (t) => {
  const env = openLostPair(t);
  const { dialog, speechState, call } = env;
  await submitLostPair(env);
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  const first = speechState.utterances[0];
  first.begin();
  const recsBefore = speechState.recognitions.length;
  dialog.querySelector('[data-testid="interrupt"]').click();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(first.onend, null);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.notEqual(statusOf(dialog), 'Listening');
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('a playback failure advances the answer backlog without replay surprise', async (t) => {
  const env = openLostPair(t);
  const { dialog, speechState, call } = env;
  await submitLostPair(env);
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  assert.equal(speechState.utterances.length, 1);
  const first = speechState.utterances[0];
  assert.notEqual(first.onend, null);
  first.begin();
  const recsBefore = speechState.recognitions.length;
  first.fail('interrupted');
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('hidden recovered answers replay in FIFO order on foreground Play again', async (t) => {
  const env = openLostPair(t);
  const { doc, dialog, speechState, call } = env;
  await submitLostPair(env);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  await tick(10);
  assert.equal(speechState.utterances.length, 0);
  const recsBefore = speechState.recognitions.length;
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(speechState.utterances.length, 0);
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: alpha');
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(speechState.recognitions.length, recsBefore);
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('hang-up releases queued recovered answers', async (t) => {
  const env = openLostPair(t);
  const { dialog, speechState, call } = env;
  await submitLostPair(env);
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  speechState.utterances[0].begin();
  byTestId(dialog, 'hang-up').click();
  await tick(20);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(call.element, null);
  assert.equal(speechState.recognitions.every((recognition) => recognition.aborted || !recognition.started), true);
});

test('recovered answers stay separate from queued unsent commands', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered turn') {
        const error = new Error('lost response');
        error.submissionId = 'job-recovered';
        return Promise.reject(error);
      }
      return new Promise((resolve) => {
        controls.set(text, resolve);
      });
    },
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'recovered turn');
  await tick(0);
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  controls.get('A')('job-A');
  await tick(0);
  assert.equal(call.reply('Answer A.', 'job-A'), true);
  assert.equal(call.reply('Recovered answer', 'job-recovered'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Answer A.');
  const answerA = speechState.utterances[0];
  answerA.begin();
  answerA.finish();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Recovered answer');
  const recovered = speechState.utterances[1];
  recovered.begin();
  recovered.finish();
  await tick(0);
  assert.deepEqual(sent, ['recovered turn', 'A', 'B']);
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Answer B.');
});

test('a deferred reply in another call does not clear pending storage or lose its ID', async (t) => {
  const storage = {};
  const body = { botId: 'marvin', channel: 'voice', text: '/remember A=one' };
  let firstId;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    firstId = message.id;
    throw Object.assign(Error('Bad gateway'), { status: 502 });
  }, body, async () => false), /Bad gateway/);
  const pending = {...storage};
  assert.ok(JSON.stringify(pending).includes(firstId));

  let resolveB;
  const env = open(t, { send: () => new Promise((resolve) => { resolveB = resolve; }) });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'B');
  await tick(0);
  assert.equal(deliverReply(storage, call, { text: 'Saved: A', jobId: firstId }), true);
  assert.deepEqual(storage, pending);
  assert.equal(speechState.utterances.length, 0);
  resolveB('job-B');
  await tick(0);
  assert.equal(speechState.utterances.length, 0);

  const lookups = [];
  let posts = 0;
  const id = await submitMessage(storage, async () => {
    posts++;
    throw Error('must not repost');
  }, body, async (candidate) => {
    lookups.push(candidate);
    return candidate === firstId;
  });
  assert.equal(id, firstId);
  assert.deepEqual(lookups, [firstId]);
  assert.equal(posts, 0);
  assert.equal(Object.keys(storage).length, 0);
});

test('an early deferred reply clears pending storage only when consumed by its send', async (t) => {
  const storage = {};
  const body = { botId: 'marvin', channel: 'voice', text: '/remember Early=one' };
  let firstId;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    firstId = message.id;
    throw Object.assign(Error('Bad gateway'), { status: 502 });
  }, body, async () => false), /Bad gateway/);
  let resolveSend;
  const env = open(t, { send: () => new Promise((resolve) => { resolveSend = resolve; }) });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'Early question');
  await tick(0);
  assert.equal(deliverReply(storage, call, { text: 'Saved: early', jobId: firstId }), true);
  assert.ok(JSON.stringify(storage).includes(firstId));
  assert.equal(speechState.utterances.length, 0);
  resolveSend(firstId);
  await tick(0);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: early');
  assert.equal(Object.keys(storage).length, 0);
});

test('a hidden answer keeps replay control and displays the queue head after foreground', async (t) => {
  const env = openLostPair(t);
  const { doc, dialog, speechState, call } = env;
  await submitLostPair(env);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  await tick(10);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'alpha question');
  const recsBefore = speechState.recognitions.length;
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'alpha question');
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: beta');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'beta question');
  assert.equal(speechState.recognitions.length, recsBefore);
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('a typed turn runs while hidden answers wait and their replay remains available', async (t) => {
  let resolveC;
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered alpha' || text === 'recovered beta') {
        const error = new Error('lost response');
        error.submissionId = text === 'recovered alpha' ? 'job-alpha' : 'job-beta';
        return Promise.reject(error);
      }
      return new Promise((resolve) => { resolveC = resolve; });
    },
  });
  const { doc, dialog, speechState, sent, call } = env;
  submitForm(dialog, 'recovered alpha');
  await tick(0);
  submitForm(dialog, 'recovered beta');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  const recsBefore = speechState.recognitions.length;
  submitForm(dialog, 'C');
  await tick(0);
  assert.deepEqual(sent, ['recovered alpha', 'recovered beta', 'C']);
  assert.equal(byTestId(dialog, 'voice-input').value, '');
  resolveC('job-C');
  await tick(0);
  assert.equal(call.reply('Saved: C', 'job-C'), true);
  const answerC = speechState.utterances.at(-1);
  assert.equal(answerC.text, 'Saved: C');
  answerC.begin();
  answerC.finish();
  await tick(5);
  assert.deepEqual(sent, ['recovered alpha', 'recovered beta', 'C']);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(speechState.recognitions.length, recsBefore);
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
  speechState.utterances.at(-1).begin();
  speechState.utterances.at(-1).finish();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: beta');
  speechState.utterances.at(-1).begin();
  speechState.utterances.at(-1).finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('submitting a new turn during playback preserves accepted answers before it', async (t) => {
  let resolveC;
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered alpha' || text === 'recovered beta') {
        const error = new Error('lost response');
        error.submissionId = text === 'recovered alpha' ? 'job-alpha' : 'job-beta';
        return Promise.reject(error);
      }
      return new Promise((resolve) => { resolveC = resolve; });
    },
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'recovered alpha');
  await tick(0);
  submitForm(dialog, 'recovered beta');
  await tick(0);
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  const first = speechState.utterances[0];
  assert.equal(first.text, 'Saved: alpha');
  submitForm(dialog, 'C');
  assert.deepEqual(sent, ['recovered alpha', 'recovered beta']);
  assert.equal(speechState.utterances.length, 1);
  assert.notEqual(first.onend, null);
  first.begin();
  first.finish();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.deepEqual(sent, ['recovered alpha', 'recovered beta']);
  const second = speechState.utterances[1];
  second.begin();
  second.finish();
  await tick(0);
  assert.deepEqual(sent, ['recovered alpha', 'recovered beta', 'C']);
  resolveC('job-C');
  await tick(0);
  assert.equal(call.reply('Saved: C', 'job-C'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Saved: C');
});

test('finishing a recovered answer does not open recognition while another turn is pending', async (t) => {
  let resolveB;
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered A') {
        const error = new Error('lost response');
        error.submissionId = 'job-A';
        return Promise.reject(error);
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'recovered A');
  await tick(0);
  submitForm(dialog, 'B');
  await tick(0);
  resolveB('job-B');
  await tick(0);
  assert.deepEqual(sent, ['recovered A', 'B']);
  const recsBefore = speechState.recognitions.length;
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  const answerA = speechState.utterances.at(-1);
  assert.equal(answerA.text, 'Saved: A');
  answerA.begin();
  answerA.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.notEqual(statusOf(dialog), 'Listening');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  assert.equal(call.reply('Saved: B', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  answerB.begin();
  answerB.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('a released retry with an already delivered ID drains queued work and restarts mic only at the end', async (t) => {
  let resolveRetry;
  let resolveB;
  let aAttempt = 0;
  const env = open(t, {
    send: (text) => {
      if (text === 'A') {
        if (++aAttempt === 1) {
          const error = new Error('lost response');
          error.submissionId = 'job-A';
          return Promise.reject(error);
        }
        return new Promise((resolve) => { resolveRetry = resolve; });
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'B');
  assert.deepEqual(sent, ['A', 'A']);
  const recsBefore = speechState.recognitions.length;
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  const answerA = speechState.utterances.at(-1);
  assert.equal(answerA.text, 'Saved: A');
  answerA.begin();
  answerA.finish();
  await tick(5);
  assert.deepEqual(sent, ['A', 'A']);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.notEqual(statusOf(dialog), 'Listening');

  resolveRetry('job-A');
  await tick(0);
  assert.deepEqual(sent, ['A', 'A', 'B']);
  assert.equal(speechState.recognitions.length, recsBefore);
  resolveB('job-B');
  await tick(0);
  assert.equal(call.reply('Saved: B', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  answerB.begin();
  answerB.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('a queued voice retry whose reply already arrived is skipped without a second write', async (t) => {
  const storage = {};
  const A = '/tool write {}';
  const B = '/help';
  const posts = [];
  let aId = null;
  let failA;
  const post = async (url, message) => {
    posts.push({ id: message.id, text: message.text });
    if (message.text === A) {
      if (aId == null) {
        aId = message.id;
        return new Promise((_, reject) => {
          failA = () => reject(Object.assign(Error('Bad gateway'), { status: 502 }));
        });
      }
      throw Object.assign(Error('Bad gateway'), { status: 502 });
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, jobId) => submitMessage(storage, post, { botId: 'marvin', channel: 'voice', text }, async () => false, jobId),
  });
  const { dialog, speechState, sent, call } = env;

  submitForm(dialog, A);
  await until(() => typeof failA === 'function', 'the first A post');
  submitForm(dialog, B);
  failA();
  await until(() => posts.some((p) => p.text === B), 'the B post');
  assert.deepEqual(sent, [A, B]);
  submitForm(dialog, A);
  await tick(0);

  const bId = posts.find((p) => p.text === B).id;
  assert.equal(deliverReply(storage, call, { text: 'Saved: A', jobId: aId }), true);
  const answerA = speechState.utterances.at(-1);
  assert.equal(answerA.text, 'Saved: A');
  assert.equal(deliverReply(storage, call, { text: 'Saved: B', jobId: bId }), true);
  answerA.begin();
  answerA.finish();
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  answerB.begin();
  answerB.finish();
  await until(() => statusOf(dialog) === 'Listening', 'listening after the skipped retry');

  assert.deepEqual(posts.filter((p) => p.text === A).map((p) => p.id), [aId]);
  assert.deepEqual(sent, [A, B]);
});

test('a queued voice retry that was never delivered posts under its original ID', async (t) => {
  const storage = {};
  const A = '/tool write {}';
  const B = '/help';
  const posts = [];
  let aId = null;
  let failA;
  const post = async (url, message) => {
    posts.push({ id: message.id, text: message.text });
    if (message.text === A) {
      if (aId == null) {
        aId = message.id;
        return new Promise((_, reject) => {
          failA = () => reject(Object.assign(Error('Bad gateway'), { status: 502 }));
        });
      }
      return { id: message.id };
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, jobId) => submitMessage(storage, post, { botId: 'marvin', channel: 'voice', text }, async () => false, jobId),
  });
  const { dialog, speechState, sent, call } = env;

  submitForm(dialog, A);
  await until(() => typeof failA === 'function', 'the first A post');
  submitForm(dialog, B);
  failA();
  await until(() => posts.some((p) => p.text === B), 'the B post');
  submitForm(dialog, A);
  await tick(0);

  const bId = posts.find((p) => p.text === B).id;
  assert.equal(deliverReply(storage, call, { text: 'Saved: B', jobId: bId }), true);
  const answerB = speechState.utterances.at(-1);
  answerB.begin();
  answerB.finish();
  await until(() => posts.filter((p) => p.text === A).length === 2, 'the retried A post');

  const aPosts = posts.filter((p) => p.text === A).map((p) => p.id);
  assert.equal(aPosts.length, 2);
  assert.equal(new Set(aPosts).size, 1);
  assert.equal(aPosts[0], aId);
  assert.deepEqual(sent, [A, B, A]);
});

test('a deliberate repeat after a confirmed answer receives a fresh ID', async (t) => {
  const storage = {};
  const A = '/tool write {}';
  const posts = [];
  let aId = null;
  let failA;
  const post = async (url, message) => {
    posts.push({ id: message.id, text: message.text });
    if (message.text === A) {
      if (aId == null) {
        aId = message.id;
        return new Promise((_, reject) => {
          failA = () => reject(Object.assign(Error('Bad gateway'), { status: 502 }));
        });
      }
      return { id: message.id };
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, jobId) => submitMessage(storage, post, { botId: 'marvin', channel: 'voice', text }, async () => false, jobId),
  });
  const { dialog, speechState, call } = env;

  submitForm(dialog, A);
  await until(() => typeof failA === 'function', 'the first A post');
  failA();
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'the send alert');
  assert.equal(deliverReply(storage, call, { text: 'Saved: A', jobId: aId }), true);
  const answer = speechState.utterances.at(-1);
  answer.begin();
  answer.finish();
  await tick(5);

  submitForm(dialog, A);
  await until(() => posts.filter((p) => p.text === A).length === 2, 'the repeated A post');
  const aPosts = posts.filter((p) => p.text === A).map((p) => p.id);
  assert.equal(aPosts.length, 2);
  assert.notEqual(aPosts[1], aId);
});

test('a late receipt retires the retry even if the request is still in flight at hang-up', async t=>{
  const retry=Promise.withResolvers();
  const {dialog,call,endedTurns}=open(t,{send:async(text,id)=>{
    if (!id) throw Object.assign(Error('no receipt'),{submissionId:'write'});
    return retry.promise;
  }});
  submitForm(dialog,'save changes');
  await tick();
  submitForm(dialog,'save changes');
  assert.equal(call.reply('Saved','write'),true);
  call.end();
  retry.resolve('write');
  assert.deepEqual(endedTurns(),[]);
});

test('a retry error without an ID cannot restore a turn already confirmed by its assigned ID', async t=>{
  const retry=Promise.withResolvers();
  const {dialog,call}=open(t,{send:async(text,id)=>{
    if (!id) throw Object.assign(Error('no receipt'),{submissionId:'write'});
    return retry.promise;
  }});
  submitForm(dialog,'save changes');
  await tick();
  submitForm(dialog,'save changes');
  assert.equal(call.reply('Saved','write'),true);
  retry.reject(Error('connection interrupted'));
  await tick();
  assert.deepEqual(call.unsent(),[]);
  assert.equal(byTestId(dialog,'voice-input').value,'');
});

test('a late ambiguous error for a consumed reply does not restore it as unsent', async (t) => {
  let rejectRetry;
  let resolveB;
  let aAttempt = 0;
  const env = open(t, {
    send: (text) => {
      if (text === 'A') {
        if (++aAttempt === 1) {
          const error = new Error('lost response');
          error.submissionId = 'job-A';
          return Promise.reject(error);
        }
        return new Promise((_, reject) => { rejectRetry = reject; });
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'B');
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  const answerA = speechState.utterances.at(-1);
  answerA.begin();
  answerA.finish();
  await tick(5);
  const late = new Error('Bad gateway');
  late.status = 502;
  late.submissionId = 'job-A';
  rejectRetry(late);
  await tick(0);
  assert.deepEqual(sent, ['A', 'A', 'B']);
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.equal(byTestId(dialog, 'voice-input').value, '');
  assert.equal(speechState.utterances.length, 1);
  assert.equal(call.reply('Saved: A', 'job-A'), false);
  resolveB('job-B');
  await tick(0);
  assert.equal(call.reply('Saved: B', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  const recsBefore = speechState.recognitions.length;
  answerB.begin();
  answerB.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
});

test('a typed turn after a failed playback is sent without replaying the failed audio', async (t) => {
  let speechOk = false;
  const fetchCtl = installFetch(() => (speechOk ? okAudio() : {
    ok: false,
    status: 503,
    arrayBuffer: async () => new ArrayBuffer(0),
  }));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    speech: { synthesis: false },
    send: async (text) => (text === 'alpha' ? 'job-alpha' : 'job-beta'),
  });
  const { dialog, speechState, sent, call } = env;
  submitForm(dialog, 'alpha');
  await tick(0);
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(audioState.sources.length, 0);

  speechOk = true;
  submitForm(dialog, 'beta');
  await tick(0);
  assert.deepEqual(sent, ['alpha', 'beta']);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 2);
  assert.deepEqual(fetchCtl.state.requests[1].body, { botId: 'marvin', jobId: 'job-beta' });
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(speechState.utterances.length, 0);
  audioState.sources[0].onended?.();
  await tick(5);
  assert.equal(statusOf(dialog), 'Listening');
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
});

test('a lost submission without snapshots does not block a later turn from resuming listening', async (t) => {
  const env = open(t, {
    send: async (text) => {
      if (text === 'A') {
        const error = new Error('lost request');
        error.submissionId = 'job-lost';
        throw error;
      }
      return 'job-B';
    },
  });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'B');
  await tick(0);
  const recsBefore = speechState.recognitions.length;
  assert.equal(call.reply('Saved: B', 'job-B'), true);
  const answer = speechState.utterances.at(-1);
  answer.begin();
  answer.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
  const mute = byTestId(dialog, 'mute');
  mute.click();
  assert.equal(statusOf(dialog), 'Muted');
  mute.click();
  await tick(0);
  assert.equal(speechState.recognitions.length, recsBefore + 2);
  assert.equal(statusOf(dialog), 'Listening');
});

test('only the local IVONA engine speaks even with a saved English or installed Jacek voice', async t => {
  const doc = installDom();
  const speech = installSpeech({ voices: [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'Samantha', default: true, localService: true },
    { name: 'Jacek', lang: 'pl-PL', voiceURI: 'device-jacek', localService: true },
  ] });
  let engine = 'polly:jacek';
  const requests = installFetch(() => ({ ...okAudio(), headers: new Headers({ 'X-Marvin-Voice': engine }) }));
  const audio = installAudio();
  const bot = { ...MARVIN, voice: 'Samantha', speed: 1.3 };
  const call = startCall({ bot, initial: 'Hello.', initialJobId: 'old' });
  t.after(() => { call.end(); uninstallSpeech(); uninstallAudio(); requests.restore(); });
  await tick(10);
  assert.equal(speech.utterances.length, 0);
  assert.equal(audio.sources.length, 0);
  assert.deepEqual(requests.state.requests[0].body, {botId: 'marvin', jobId: 'old'});
  const dialog = doc.querySelector('dialog[data-testid="voice-call"]');
  engine = 'ivona:jacek';
  byTestId(dialog, 'play-again').click();
  await tick(10);
  assert.equal(audio.sources[0].started, true);
  audio.sources[0].onended();
  assert.equal(speech.recognitions[0].lang, 'en-US');
  call.end();
  const player = createVoicePlayer(bot, {isHidden: () => false, onStart() {}, onError: assert.fail});
  player.preview();
  await tick(10);
  player.close();
  assert.equal(speech.utterances.length, 0);
  assert.deepEqual(requests.state.requests.at(-1).body, {language: 'pl-PL', voice: 'ivona:jacek', speed: 1.3});
});

test('a missing device voice cannot preview a different installed voice', t => {
  const speech = installSpeech();
  const requests = installFetch(okAudio);
  installAudio();
  t.after(() => { uninstallSpeech(); uninstallAudio(); requests.restore(); });
  for (const language of ['en-US', 'pl-PL']) {
    let error = '';
    const player = createVoicePlayer({ language, voice: 'device:other', speed: 1 }, {
      allowOtherVoices: true,
      isHidden: () => false, onError: message => { error = message; },
    });
    player.preview();
    player.close();
    assert.ok(error);
  }
  assert.equal(speech.utterances.length, 0);
  assert.equal(requests.state.requests.length, 0);
});

test('closing a draft cancels its authenticated preview and ignores late audio', async t => {
  const speech = installSpeech();
  const restore = installToken('secret');
  const pending = Promise.withResolvers();
  const requests = installFetch(() => pending.promise);
  const audio = installAudio();
  t.after(() => { uninstallSpeech(); uninstallAudio(); requests.restore(); restore(); });
  const draft = { language: 'pl-PL', voice: 'ivona:jacek', speed: 1.4 };
  const player = createVoicePlayer({ ...MARVIN, ...draft }, {
    isHidden: () => false, onError: assert.fail, onStart: assert.fail, onEnd: assert.fail,
  });
  player.preview();
  const [request] = requests.state.requests;
  assert.equal(request.url, '/api/speech/preview');
  assert.equal(request.init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(request.body, draft);
  player.close();
  assert.equal(request.aborted, true);
  pending.resolve({ ...okAudio(), headers: new Headers({ 'X-Marvin-Voice': 'ivona:jacek' }) });
  await tick(0);
  assert.equal(audio.sources.length, 0);
  assert.equal(speech.utterances.length, 0);
  assert.equal(speech.recognitions.length, 0);
});

test('Jacek prefers an installed local Polish voice in either list order', (t) => {
  const fetchCtl = installFetch(() => okAudio());
  t.after(fetchCtl.restore);
  const remote = { name: 'Jacek', lang: 'pl-PL', voiceURI: 'remote-jacek', localService: false };
  const local = { name: 'Jacek', lang: 'pl-PL', voiceURI: 'local-jacek', localService: true };
  for (const voices of [[remote, local], [local, remote]]) {
    const env = open(t, {
      bot: { ...MARVIN, language: 'pl-PL', voice: 'ivona:jacek' },
      speech: { voices },
      initial: 'Cześć.',
    });
    assert.equal(fetchCtl.state.requests.length, 0);
    assert.equal(env.speechState.utterances.length, 1);
    assert.equal(env.speechState.utterances[0].voice.voiceURI, 'local-jacek');
    assert.equal(env.speechState.utterances[0].voice.localService, true);
  }
});

test('remote-only Jacek uses host audio instead of remote browser speech', async (t) => {
  const fetchCtl = installFetch(() => ({ ...okAudio(), headers: new Headers({ 'X-Marvin-Voice': 'ivona:jacek' }) }));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'ivona:jacek' },
    speech: {
      voices: [
        { name: 'Jacek', lang: 'pl-PL', voiceURI: 'remote-jacek', localService: false },
        { name: 'Zosia', lang: 'pl-PL', voiceURI: 'Zosia', default: true, localService: true },
      ],
    },
    initial: 'Cześć.',
    initialJobId: 'job-remote-jacek',
  });
  const { dialog, speechState } = env;
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-remote-jacek' });
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
});

test('Jacek prefers an installed Polish native Jacek voice', (t) => {
  const fetchCtl = installFetch(() => okAudio());
  t.after(fetchCtl.restore);
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'ivona:jacek' },
    speech: {
      voices: [
        { name: 'Zosia', lang: 'pl-PL', voiceURI: 'Zosia', default: true, localService: true },
        { name: 'Jacek', lang: 'pl-PL', voiceURI: 'com.apple.Jacek', default: false, localService: true },
      ],
    },
    initial: 'Cześć.',
  });
  const { dialog, speechState } = env;
  assert.equal(fetchCtl.state.requests.length, 0);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].voice.name, 'Jacek');
  assert.equal(speechState.utterances[0].lang, 'pl-PL');
  assert.equal(byTestId(dialog, 'voice-source').hidden, true);
});

test('Jacek rejects substitute audio from older hosts and can retry the same stored reply', async (t) => {
  let engine = 'system';
  const fetchCtl = installFetch(() => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-Marvin-Voice': engine, 'X-Marvin-Voice-Name': 'Zosia' }),
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  }));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'ivona:jacek' },
    initial: 'Cześć.',
    initialJobId: 'job-jacek',
  });
  const { dialog, speechState } = env;
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-jacek' });
  assert.equal(fetchCtl.state.requests[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(audioState.sources.length, 0);
  assert.equal(speechState.recognitions.length, 0);
  assert.match(dialog.querySelector('.vc-note').textContent, /Jacek/);
  engine = 'ivona:jacek';
  byTestId(dialog, 'play-again').click();
  await tick(20);
  assert.deepEqual(fetchCtl.state.requests[1].body, { botId: 'marvin', jobId: 'job-jacek' });
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Listening');
});

test('English calls name the actual system voice only while its audio plays', async (t) => {
  const body = Promise.withResolvers();
  const fetchCtl = installFetch(() => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-Marvin-Voice': 'system', 'X-Marvin-Voice-Name': 'Samantha' }),
    arrayBuffer: () => body.promise,
  }));
  const audio = installAudio();
  t.after(() => {
    fetchCtl.restore();
    uninstallAudio();
  });
  const { dialog } = open(t, {
    speech: { synthesis: false },
    initial: 'Hello.',
    initialJobId: 'job-named-voice',
  });
  const note = byTestId(dialog, 'voice-source');
  await tick(0);
  assert.equal(note.hidden, true);
  body.resolve(new Uint8Array([1, 2, 3]).buffer);
  await tick(20);
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /Samantha/);
  audio.sources[0].onended();
  assert.equal(note.hidden, true);
});

test('Jacek report without native voice uses host audio with its job id and stays muted', async (t) => {
  const fetchCtl = installFetch(() => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'X-Marvin-Voice': 'ivona:jacek' }),
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  }));
  const restoreToken = installToken('');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'ivona:jacek' },
    initial: 'Raport gotowy.',
    initialJobId: 'job-report-jacek',
    startMuted: true,
  });
  const { dialog, speechState } = env;
  await tick(20);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.deepEqual(fetchCtl.state.requests[0].body, { botId: 'marvin', jobId: 'job-report-jacek' });
  assert.equal(audioState.sources[0].started, true);
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(byTestId(dialog, 'voice-source').hidden, true);
  audioState.sources[0].onended?.();
  assert.equal(statusOf(dialog), 'Muted');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(speechState.recognitions.length, 0);
});

test('non-Jacek Polish bots keep using available Web Speech voices', (t) => {
  const fetchCtl = installFetch(() => okAudio());
  t.after(fetchCtl.restore);
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'Jan' },
    initial: 'Cześć.',
  });
  assert.equal(fetchCtl.state.requests.length, 0);
  assert.equal(env.speechState.utterances.length, 1);
  assert.equal(env.speechState.utterances[0].voice.name, 'Jan');
});

for (const voice of ['', 'com.apple.voice.compact.pl-PL.Zosia']) {
  test(`Polish ${voice || 'default'} never plays Zosia or an unidentified host clip`, async t => {
    const fetchCtl = installFetch(okAudio);
    const audio = installAudio();
    t.after(() => { fetchCtl.restore(); uninstallAudio(); });
    const { speechState, dialog } = open(t, {
      bot: { ...MARVIN, language: 'pl-PL', voice },
      speech: { voices: [{ name: 'Zosia', lang: 'pl-PL', voiceURI: 'com.apple.voice.compact.pl-PL.Zosia', default: true, localService: true }] },
      initial: 'Cześć.', initialJobId: 'legacy',
    });
    await tick(10);
    assert.equal(speechState.utterances.length, 0);
    assert.equal(fetchCtl.state.requests.length, 1);
    assert.equal(audio.sources.length, 0);
    assert.equal(byTestId(dialog, 'play-again').hidden, false);
  });
}

test('a retry that resolves while hidden keeps replay controls after foreground', async (t) => {
  let resolveRetry;
  let aAttempt = 0;
  const env = open(t, {
    send: (text) => {
      if (text === 'A') {
        if (++aAttempt === 1) {
          const error = new Error('lost response');
          error.submissionId = 'job-A';
          return Promise.reject(error);
        }
        return new Promise((resolve) => { resolveRetry = resolve; });
      }
      return new Promise(() => {});
    },
  });
  const { doc, dialog, speechState, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'A');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  resolveRetry('job-A');
  await tick(0);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(5);
  const recsBefore = speechState.recognitions.length;
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: A');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'A');
  assert.equal(speechState.utterances.length, 0);
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: A');
  assert.equal(speechState.recognitions.length, recsBefore);
});

test('a retry that rejects while hidden keeps replay controls after foreground', async (t) => {
  let rejectRetry;
  let aAttempt = 0;
  const env = open(t, {
    send: (text) => {
      if (text === 'A') {
        if (++aAttempt === 1) {
          const error = new Error('lost response');
          error.submissionId = 'job-A';
          return Promise.reject(error);
        }
        return new Promise((_, reject) => { rejectRetry = reject; });
      }
      return new Promise(() => {});
    },
  });
  const { doc, dialog, speechState, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'A');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  const unauthorized = new Error('Unauthorized');
  unauthorized.status = 401;
  unauthorized.submissionId = 'job-A';
  rejectRetry(unauthorized);
  await tick(0);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(5);
  const recsBefore = speechState.recognitions.length;
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: A');
  assert.equal(speechState.utterances.length, 0);
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Saved: A');
  assert.equal(speechState.recognitions.length, recsBefore);
});

test('a queued turn is not stranded when the retry settles while hidden', async (t) => {
  let resolveRetry;
  let resolveB;
  let aAttempt = 0;
  const env = open(t, {
    send: (text) => {
      if (text === 'A') {
        if (++aAttempt === 1) {
          const error = new Error('lost response');
          error.submissionId = 'job-A';
          return Promise.reject(error);
        }
        return new Promise((resolve) => { resolveRetry = resolve; });
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { doc, dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'A');
  await tick(0);
  submitForm(dialog, 'B');
  assert.deepEqual(sent, ['A', 'A']);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: A', 'job-A'), true);
  resolveRetry('job-A');
  await tick(0);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(5);
  assert.deepEqual(sent, ['A', 'A', 'B']);
  resolveB('job-B');
  await tick(0);
  assert.equal(call.reply('Saved: B', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  answerB.begin();
  answerB.finish();
  await tick(5);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: A');
});

test('submitting a typed command drains queued turns independent of held replay', async (t) => {
  const controls = new Map();
  const env = open(t, {
    send: (text) => new Promise((resolve) => { controls.set(text, resolve); }),
  });
  const { doc, dialog, speechState, sent, call } = env;
  submitForm(dialog, 'A');
  submitForm(dialog, 'B');
  assert.deepEqual(sent, ['A']);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  controls.get('A')('job-A');
  await tick(0);
  assert.equal(call.reply('Answer A.', 'job-A'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  submitForm(dialog, 'C');
  assert.equal(byTestId(dialog, 'voice-input').value, '');
  assert.deepEqual(sent, ['A', 'B']);
  controls.get('B')('job-B');
  await tick(0);
  assert.equal(call.reply('Answer B.', 'job-B'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Answer B.');
  answerB.begin();
  answerB.finish();
  await tick(0);
  assert.deepEqual(sent, ['A', 'B', 'C']);
  controls.get('C')('job-C');
  await tick(0);
  assert.equal(call.reply('Answer C.', 'job-C'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Answer C.');
});

test('recovered answers preserve FIFO across held and newly recovered answers', async (t) => {
  const ids = new Map([
    ['alpha question', 'job-alpha'],
    ['beta question', 'job-beta'],
    ['gamma question', 'job-gamma'],
  ]);
  const env = open(t, {
    send: async (text) => {
      const error = new Error('lost response');
      error.submissionId = ids.get(text);
      throw error;
    },
  });
  const { doc, dialog, speechState, call } = env;
  submitForm(dialog, 'alpha question');
  await tick(0);
  submitForm(dialog, 'beta question');
  await tick(0);
  submitForm(dialog, 'gamma question');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
  const alpha = speechState.utterances.at(-1);
  alpha.begin();
  assert.equal(call.reply('Saved: gamma', 'job-gamma'), true);
  assert.equal(speechState.utterances.length, 1);
  alpha.finish();
  await tick(5);
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.utterances.length, 3);
  assert.equal(speechState.utterances[2].text, 'Saved: gamma');
});

test('interrupting a replayed held answer advances to the next held answer', async (t) => {
  const env = openLostPair(t);
  const { doc, dialog, speechState, call } = env;
  await submitLostPair(env);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
  const alpha = speechState.utterances.at(-1);
  alpha.begin();
  const recsBefore = speechState.recognitions.length;
  dialog.querySelector('[data-testid="interrupt"]').click();
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(speechState.recognitions.length, recsBefore);
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('a replayed held answer that fails advances to the next held answer', async (t) => {
  const env = openLostPair(t);
  const { doc, dialog, speechState, call } = env;
  await submitLostPair(env);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
  const alpha = speechState.utterances.at(-1);
  alpha.begin();
  const recsBefore = speechState.recognitions.length;
  alpha.fail('interrupted');
  assert.equal(speechState.utterances.length, 2);
  assert.equal(speechState.utterances[1].text, 'Saved: beta');
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('re-hiding during a current answer preserves held FIFO before it', async (t) => {
  let resolveB;
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered alpha') {
        const error = new Error('lost response');
        error.submissionId = 'job-alpha';
        return Promise.reject(error);
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { doc, dialog, speechState, sent, call } = env;
  submitForm(dialog, 'recovered alpha');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  submitForm(dialog, 'B');
  await tick(0);
  assert.deepEqual(sent, ['recovered alpha', 'B']);
  resolveB('job-B');
  await tick(0);
  assert.equal(call.reply('Saved: beta', 'job-B'), true);
  assert.equal(speechState.utterances.at(-1).text, 'Saved: beta');
  assert.equal(byTestId(dialog, 'play-again').hidden, true);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(5);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  const recsBefore = speechState.recognitions.length;
  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
  speechState.utterances.at(-1).begin();
  speechState.utterances.at(-1).finish();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: beta');
  speechState.utterances.at(-1).begin();
  speechState.utterances.at(-1).finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
});

test('a failed foreground answer and its held answer share one replay target across hide/foreground', async (t) => {
  let speechOk = false;
  const fetchCtl = installFetch(() => (speechOk ? okAudio() : {
    ok: false,
    status: 503,
    arrayBuffer: async () => new ArrayBuffer(0),
  }));
  const restoreToken = installToken('secret');
  const audioState = installAudio();
  t.after(() => {
    fetchCtl.restore();
    restoreToken();
    uninstallAudio();
  });
  const env = open(t, {
    speech: { synthesis: false },
    send: async (text) => {
      if (text === 'recovered alpha') {
        const error = new Error('lost response');
        error.submissionId = 'job-alpha';
        throw error;
      }
      return 'job-beta';
    },
  });
  const { doc, dialog, speechState, sent, call } = env;

  submitForm(dialog, 'recovered alpha');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');

  submitForm(dialog, 'beta');
  await tick(0);
  assert.deepEqual(sent, ['recovered alpha', 'beta']);
  assert.equal(call.reply('Saved: beta', 'job-beta'), true);
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 1);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);

  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(5);
  const recsBefore = speechState.recognitions.length;
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: beta');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'beta');

  speechOk = true;
  byTestId(dialog, 'play-again').click();
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 2);
  assert.deepEqual(fetchCtl.state.requests[1].body, { botId: 'marvin', jobId: 'job-beta' });
  assert.equal(audioState.sources.length, 1);
  assert.equal(audioState.sources[0].started, true);
  assert.equal(speechState.recognitions.length, recsBefore);
  audioState.sources[0].onended?.();
  await tick(5);

  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(speechState.recognitions.length, recsBefore);

  byTestId(dialog, 'play-again').click();
  await tick(20);
  assert.equal(fetchCtl.state.requests.length, 3);
  assert.deepEqual(fetchCtl.state.requests[2].body, { botId: 'marvin', jobId: 'job-alpha' });
  assert.equal(audioState.sources.length, 2);
  assert.equal(audioState.sources[1].started, true);
  assert.equal(speechState.recognitions.length, recsBefore);
  audioState.sources[1].onended?.();
  await tick(5);
  assert.equal(speechState.recognitions.length, recsBefore + 1);
  assert.equal(statusOf(dialog), 'Listening');
  assert.deepEqual(sent, ['recovered alpha', 'beta']);
});

test('a rejected foreground send restores the held replay target transcript', async (t) => {
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered alpha') {
        const error = new Error('lost response');
        error.submissionId = 'job-alpha';
        return Promise.reject(error);
      }
      const error = new Error('Invalid request');
      error.status = 400;
      return Promise.reject(error);
    },
  });
  const { doc, dialog, speechState, call } = env;

  submitForm(dialog, 'recovered alpha');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(0);

  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');

  submitForm(dialog, 'beta');
  await tick(0);

  assert.equal(byTestId(dialog, 'voice-input').value, 'beta');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, false);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');

  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
});

test('an ambiguous foreground send restores the held replay target transcript', async (t) => {
  const storage = {};
  const posts = [];
  const post = async (url, message) => {
    posts.push({ id: message.id, text: message.text });
    if (message.text === 'beta') {
      throw Object.assign(Error('Bad gateway'), { status: 502 });
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, jobId) => submitMessage(storage, post, { botId: 'marvin', channel: 'voice', text }, async () => false, jobId),
  });
  const { doc, dialog, speechState, call } = env;

  submitForm(dialog, 'recovered alpha');
  await until(() => posts.some((p) => p.text === 'recovered alpha'), 'the recovered alpha post');
  const aId = posts.find((p) => p.text === 'recovered alpha').id;
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(deliverReply(storage, call, { text: 'Saved: alpha', jobId: aId }), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(0);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');

  submitForm(dialog, 'beta');
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'the beta alert');

  assert.equal(byTestId(dialog, 'voice-input').value, 'beta');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, false);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');

  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
});

test('cancelling a foreground send with a held answer displays the held target', async (t) => {
  let resolveB;
  const env = open(t, {
    send: (text) => {
      if (text === 'recovered alpha') {
        const error = new Error('lost response');
        error.submissionId = 'job-alpha';
        return Promise.reject(error);
      }
      return new Promise((resolve) => { resolveB = resolve; });
    },
  });
  const { doc, dialog, speechState, call } = env;

  submitForm(dialog, 'recovered alpha');
  await tick(0);
  doc.hidden = true;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  assert.equal(call.reply('Saved: alpha', 'job-alpha'), true);
  doc.hidden = false;
  doc.dispatchEvent(makeEvent('visibilitychange', { bubbles: false }));
  await tick(0);

  submitForm(dialog, 'beta');
  await tick(0);
  resolveB('job-beta');
  await tick(0);
  call.cancel('job-beta');
  await tick(0);

  assert.equal(dialog.querySelector('.vc-note').hidden, false);
  assert.equal(dialog.querySelector('.vc-note').textContent, 'Task stopped.');
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'recovered alpha');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Saved: alpha');

  byTestId(dialog, 'play-again').click();
  assert.equal(speechState.utterances.at(-1).text, 'Saved: alpha');
});

test('a queued retry receipt resolving after its delivered answer still drains the queue', async (t) => {
  const A = '/tool save {"build":89}';
  const B = '/remember next=OK';
  const C = '/remember tail=OK';
  const calls = [];
  let failA;
  let resolveB;
  let resolveRetry;
  const send = (text, preferredId) => {
    calls.push({ text, preferredId });
    if (text === A && calls.filter((c) => c.text === A).length === 1) {
      return new Promise((_, reject) => {
        failA = () => reject(Object.assign(Error('Bad gateway'), { status: 502, submissionId: 'job-a' }));
      });
    }
    if (text === B) return new Promise((resolve) => { resolveB = () => resolve('job-b'); });
    if (text === A) return new Promise((resolve) => { resolveRetry = () => resolve('job-a'); });
    if (text === C) return Promise.resolve('job-c');
    return Promise.resolve('job-x');
  };
  const env = open(t, { send });
  const { dialog, speechState, call } = env;

  submitForm(dialog, A);
  await until(() => typeof failA === 'function', 'the first A send');
  submitForm(dialog, B);
  failA();
  await until(() => typeof resolveB === 'function', 'the B send');
  submitForm(dialog, A);
  submitForm(dialog, C);
  assert.deepEqual(calls.map((c) => c.text), [A, B]);

  resolveB();
  await tick(0);
  assert.equal(call.reply('Saved: B', 'job-b'), true);
  const answerB = speechState.utterances.at(-1);
  assert.equal(answerB.text, 'Saved: B');
  answerB.begin();
  answerB.finish();
  await until(() => typeof resolveRetry === 'function', 'the retried A send');
  assert.equal(calls.filter((c) => c.text === A).at(-1).preferredId, 'job-a');

  assert.equal(call.reply('Saved: A', 'job-a'), true);
  const answerA = speechState.utterances.at(-1);
  assert.equal(answerA.text, 'Saved: A');
  answerA.begin();
  answerA.finish();
  assert.equal(calls.some((c) => c.text === C), false);

  resolveRetry();
  await until(() => calls.some((c) => c.text === C), 'the tail C send');
  assert.equal(calls.find((c) => c.text === C).preferredId, null);

  assert.equal(call.reply('Saved: C', 'job-c'), true);
  const answerC = speechState.utterances.at(-1);
  assert.equal(answerC.text, 'Saved: C');
  answerC.begin();
  answerC.finish();
  await until(() => statusOf(dialog) === 'Listening', 'listening after the tail answer');
  assert.equal(statusOf(dialog), 'Listening');
  assert.deepEqual(calls.map((c) => c.text), [A, B, A, C]);
});

test('queuing an unrelated turn first cannot turn a cross-mode retry into a second write', async (t) => {
  const storage = {};
  const body = { botId:'marvin', channel:'computer', text:'/tool write {}' };
  const posted = [];
  const approvals = [];
  const post = async (_, message) => {
    posted.push(message);
    throw Error('lost receipt');
  };
  await assert.rejects(submitMessage(storage, post, body));
  const { dialog } = open(t, {
    send: (text, preferredId, assigned, fresh) => submitMessage(storage, post,
      { ...body, channel:'voice', text }, async () => false, preferredId, assigned,
      {fresh,confirmComputer:async id=>{approvals.push(id);return true;}}),
  });
  submitForm(dialog, '/help');
  submitForm(dialog, body.text);
  await until(() => posted.length === 3, 'queued cross-mode retry');
  assert.deepEqual(approvals,[posted[0].id]);
  assert.equal(posted[2].id, posted[0].id);
  assert.equal(posted[2].text, body.text);
});

test('two identical queued voice turns keep distinct submission IDs for recovery', async (t) => {
  const storage = {};
  const A = '/recall';
  const posts = [];
  let firstId;
  let stateChecks = 0;
  let secondPost;
  const post = async (url, message) => {
    posts.push({id: message.id, text: message.text});
    if (posts.length === 1) {
      firstId = message.id;
      throw Error('lost receipt');
    }
    return new Promise((resolve) => { secondPost = resolve; });
  };
  const env = open(t, {
    send: (text, preferredId, assigned, fresh) => submitMessage(
      storage,
      post,
      {botId: 'marvin', channel: 'voice', text},
      async () => {
        stateChecks++;
        throw Object.assign(Error('state check failed'), {status: stateChecks === 1 ? 503 : 401});
      },
      preferredId,
      assigned,
      {fresh},
    ),
  });
  const { dialog, sent, call } = env;

  submitForm(dialog, A);
  submitForm(dialog, A);
  await until(() => posts.length === 2, 'the second distinct submission');

  assert.deepEqual(sent, [A, A]);
  assert.notEqual(posts[1].id, firstId, 'the queued repeat must not adopt the first turn ID');
  const unsent = call.unsent();
  assert.deepEqual(
    unsent.map((turn) => [turn.text, turn.preferredId]),
    [[A, firstId], [A, posts[1].id]],
    'recovery keeps both turns with their own submission IDs',
  );
  secondPost?.(posts[1].id);
  await tick(0);
});

test('an immediate retry binds its preferred ID at the tap before async key lookup', async (t) => {
  const storage = {};
  const A = '/tool write {}';
  const body = { botId: 'marvin', channel: 'voice', text: A };
  const posts = [];
  const results = [];
  const calls = [];
  let firstId = null;
  let deliveredId = null;
  const post = async (url, message) => {
    posts.push(message.id);
    if (firstId == null) {
      firstId = message.id;
      throw Object.assign(Error('Bad gateway'), { status: 502 });
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: async (text, preferredId) => {
      calls.push({ text, preferredId });
      const id = await submitMessage(storage, post, { ...body }, async (candidate) => deliveredId === candidate, preferredId);
      results.push(id);
      return id;
    },
  });
  const { dialog, speechState, call } = env;

  submitForm(dialog, A);
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'the send alert');
  assert.equal(typeof firstId, 'string');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, '');

  deliveredId = firstId;
  submitForm(dialog, A);
  assert.equal(deliverReply(storage, call, { text: 'Saved: A', jobId: firstId }), true);
  await until(() => results.length === 1, 'the retry result');

  assert.equal(calls[1].preferredId, firstId);
  assert.equal(results[0], firstId);
  assert.deepEqual(posts, [firstId]);
  assert.equal(Object.keys(storage).length, 0);
  assert.equal(speechState.utterances.at(-1).text, 'Saved: A');
});

test('two identical queued voice writes keep the unconfirmed ID for a chat retry after hang-up', async (t) => {
  const storage = {};
  const A = '/tool write {"build":86}';
  const body = { botId: 'marvin', channel: 'voice', text: A };
  const posts = [];
  const jobs = new Map();
  const failures = [];
  const server = async (_, message) => {
    posts.push({ ...message });
    const existing = jobs.get(message.id);
    if (existing) {
      if (existing.botId !== message.botId || existing.text !== message.text ||
          existing.channel !== message.channel || (existing.flowId ?? '') !== (message.flowId ?? '')) {
        throw Object.assign(Error('This message ID already belongs to a different request'), { status: 409 });
      }
      return { id: message.id };
    }
    jobs.set(message.id, { ...message });
    if (posts.length <= 2) {
      return new Promise((_, reject) => {
        failures.push(() => reject(Object.assign(Error('Bad gateway'), { status: 502 })));
      });
    }
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, preferredId, assigned, fresh) => submitMessage(
      storage,
      server,
      { ...body, text },
      async () => false,
      preferredId,
      assigned,
      { fresh },
    ),
  });
  const { dialog, speechState, call } = env;

  submitForm(dialog, A);
  await until(() => posts.length === 1, 'the first voice post');
  submitForm(dialog, A);
  failures[0]();
  await until(() => posts.length === 2, 'the second queued voice post');
  const [firstId, secondId] = posts.map((message) => message.id);
  assert.notEqual(firstId, secondId);
  assert.deepEqual(posts.map((message) => message.channel), ['voice', 'voice']);
  failures[1]();
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'the send alert');

  assert.equal(deliverReply(storage, call, { text: 'Saved: first', jobId: firstId }), true);
  assert.equal(speechState.utterances.at(-1).text, 'Saved: first');
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [[A, secondId]]);
  call.end();
  assert.equal(Object.keys(storage).length, 1, 'the unconfirmed second ID survives hang-up');

  const retried = await submitMessage(
    storage,
    server,
    { ...body, channel: 'chat' },
    async () => false,
  );
  assert.equal(retried, secondId);
  assert.deepEqual(posts.map((message) => message.id), [firstId, secondId, secondId]);
  assert.equal(posts[2].channel, 'voice');
  assert.equal(jobs.size, 2);
  assert.equal(Object.keys(storage).length, 0);
});

test('resolving identical unresolved voice turns keeps the remaining work and count visible', async (t) => {
  const calls = [];
  const send = (text, preferredId) => {
    calls.push({ text, preferredId });
    const id = preferredId || `job-${calls.length}`;
    if (calls.length <= 3) {
      const error = new Error('lost response');
      error.submissionId = id;
      return Promise.reject(error);
    }
    return Promise.resolve(id);
  };
  const env = open(t, { send });
  const { dialog, speechState, call } = env;
  const A = '/recall';
  submitForm(dialog, A);
  submitForm(dialog, A);
  submitForm(dialog, A);
  const alert = dialog.querySelector('[role="alert"]');
  const input = byTestId(dialog, 'voice-input');
  await until(() => /3/.test(alert.textContent), 'the three-message alert');

  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /couldn't send 3 messages/i);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [
    [A, 'job-1'],
    [A, 'job-2'],
    [A, 'job-3'],
  ]);
  assert.equal(input.value, A);

  assert.equal(call.reply('First answer.', 'job-1'), true);
  assert.equal(alert.hidden, false, 'two unresolved turns remain visible');
  assert.match(alert.textContent, /couldn't send 2 messages/i);
  assert.equal(input.value, A);

  assert.equal(call.reply('Second answer.', 'job-2'), true);
  assert.equal(alert.hidden, false, 'one unresolved turn remains visible');
  assert.match(alert.textContent, /couldn't send/i);
  assert.equal(input.value, A);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [[A, 'job-3']]);

  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  speechState.utterances[1].begin();
  speechState.utterances[1].finish();
  assert.deepEqual(speechState.utterances.slice(0, 2).map((utterance) => utterance.text), ['First answer.', 'Second answer.']);
  await tick(5);
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await until(() => calls.length === 4, 'the explicit retry');
  assert.deepEqual(calls[3], { text: A, preferredId: 'job-3' });
});

test('resolved voice failures keep an unrelated draft and offer the next unresolved turn', async (t) => {
  const calls = [];
  const send = (text, preferredId) => {
    calls.push({ text, preferredId });
    const id = preferredId || `job-${calls.length}`;
    if (calls.length <= 2) {
      const error = new Error('lost response');
      error.submissionId = id;
      return Promise.reject(error);
    }
    return Promise.resolve(id);
  };
  const env = open(t, { send });
  const { dialog, call } = env;
  const alert = dialog.querySelector('[role="alert"]');
  const input = byTestId(dialog, 'voice-input');

  submitForm(dialog, 'alpha question');
  submitForm(dialog, 'beta question');
  await until(() => /2/.test(alert.textContent), 'the two-message alert');
  assert.match(alert.textContent, /couldn't send 2 messages/i);
  assert.equal(input.value, 'alpha question');

  assert.equal(call.reply('Saved: alpha', 'job-1'), true);
  assert.equal(alert.hidden, false);
  assert.equal(input.value, 'beta question');
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await until(() => calls.length === 3, 'the next unresolved retry');
  assert.deepEqual(calls[2], { text: 'beta question', preferredId: 'job-2' });
});

test('a reply resolving one unresolved turn does not overwrite an unrelated draft', async (t) => {
  const calls = [];
  const send = (text, preferredId) => {
    calls.push({ text, preferredId });
    const id = preferredId || `job-${calls.length}`;
    if (calls.length <= 2) {
      const error = new Error('lost response');
      error.submissionId = id;
      return Promise.reject(error);
    }
    return Promise.resolve(id);
  };
  const env = open(t, { send });
  const { dialog, call } = env;
  const alert = dialog.querySelector('[role="alert"]');
  const input = byTestId(dialog, 'voice-input');
  const A = '/recall';

  submitForm(dialog, A);
  submitForm(dialog, A);
  await until(() => /2/.test(alert.textContent), 'the two-message alert');
  input.value = 'newer unrelated draft';

  assert.equal(call.reply('First answer.', 'job-1'), true);
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /couldn't send/i);
  assert.equal(input.value, 'newer unrelated draft');

  assert.equal(call.reply('Second answer.', 'job-2'), true);
  assert.equal(alert.hidden, true);
  assert.equal(input.value, 'newer unrelated draft');
  assert.equal(calls.length, 2);
});

test('normal hang-up hands unresolved work to the host before clearing the call', async (t) => {
  const send = (text) => {
    const error = new Error('lost response');
    error.submissionId = `job-${send.count++}`;
    return Promise.reject(error);
  };
  send.count = 1;
  const env = open(t, { send });
  const { dialog } = env;
  const alert = dialog.querySelector('[role="alert"]');
  const A = '/recall';

  submitForm(dialog, A);
  submitForm(dialog, A);
  await until(() => /2/.test(alert.textContent), 'the two-message alert');
  byTestId(dialog, 'hang-up').click();

  assert.equal(env.endCount(), 1);
  assert.deepEqual(env.endedTurns().map((turn) => [turn.text, turn.preferredId]), [
    [A, 'job-1'],
    [A, 'job-2'],
  ]);
});

test('cancellation before a lost receipt lets the next queued turn run', async (t) => {
  const first = Promise.withResolvers();
  const { call, dialog, sent } = open(t, { send: text => text === 'first' ? first.promise : 'job-b' });
  submitForm(dialog, 'first');
  submitForm(dialog, 'second');
  call.cancel('job-a');
  first.reject(Object.assign(Error('lost receipt'), { submissionId: 'job-a' }));
  await tick(0);
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(call.reply('Done', 'job-b'), true);
  assert.deepEqual(call.unsent(), []);
});

test('hanging up before the submission gets its ID keeps the later receipt on the handed-off turn', async (t) => {
  const ready = Promise.withResolvers();
  const env = open(t, {
    send: async (text, preferredId, assigned) => {
      await ready.promise;
      assigned('late-id');
      return 'late-id';
    },
  });
  submitForm(env.dialog, 'save this once');
  env.call.end();
  ready.resolve();
  await tick(0);
  assert.deepEqual(env.endedTurns().map(turn => [turn.text, turn.preferredId]), [['save this once', 'late-id']]);
});

test('an ambiguous failure without a returned submission ID keeps its assigned ID for late receipts', async (t) => {
  const env = open(t, {
    send: async (text, preferredId, assigned) => {
      assigned('job-assigned');
      throw Object.freeze(new Error('lost receipt'));
    },
  });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'remember fruit');
  await tick(0);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [['remember fruit', 'job-assigned']]);
  assert.equal(call.reply('Saved: fruit', 'job-assigned'), true);
  await tick(0);
  assert.equal(speechState.utterances.at(-1).text, 'Saved: fruit');
  assert.deepEqual(call.unsent(), []);
});

test('two distinct queued turns rejected with 403 stay preserved through hang-up', async (t) => {
  const calls = [];
  const env = open(t, {
    send: async (text) => {
      calls.push(text);
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    },
  });
  const { dialog, call } = env;
  const alert = dialog.querySelector('[role="alert"]');
  submitForm(dialog, 'alpha');
  submitForm(dialog, 'beta');
  await until(() => calls.length === 2 && /2 messages/.test(alert.textContent), 'both rejections');
  await tick(0);

  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [
    ['alpha', null],
    ['beta', null],
  ]);
  byTestId(dialog, 'hang-up').click();
  assert.deepEqual(env.endedTurns().map((turn) => [turn.text, turn.preferredId]), [
    ['alpha', null],
    ['beta', null],
  ]);
});

test('hanging up immediately after the first queued rejection keeps both turns in order', async (t) => {
  const calls = [];
  const env = open(t, {
    send: (text) => {
      calls.push(text);
      if (text === 'alpha') return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
      return new Promise(() => {});
    },
  });
  const { dialog, call } = env;
  submitForm(dialog, 'alpha');
  submitForm(dialog, 'beta');
  await until(() => calls.length === 2, 'the queued beta attempt');
  call.end();

  assert.deepEqual(env.endedTurns().map((turn) => [turn.text, turn.preferredId]), [
    ['alpha', null],
    ['beta', null],
  ]);
});

test('rejected turns stay independent of ambiguous receipts and retry once from input', async (t) => {
  const calls = [];
  let fail = true;
  const env = open(t, {
    send: async (text) => {
      calls.push(text);
      if (text === 'alpha' && fail) throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (fail) {
        const error = new Error('lost response');
        error.submissionId = 'job-beta';
        throw error;
      }
      return 'job-ok';
    },
  });
  const { dialog, call } = env;
  const alert = dialog.querySelector('[role="alert"]');
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, 'alpha');
  submitForm(dialog, 'beta');
  await until(() => calls.length === 2 && /2 messages/.test(alert.textContent), 'both failures');
  await tick(0);

  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [
    ['alpha', null],
    ['beta', 'job-beta'],
  ]);
  assert.equal(input.value, 'alpha');

  fail = false;
  submitForm(dialog, 'alpha');
  await until(() => calls.length === 3, 'the explicit retry');
  await tick(0);
  assert.deepEqual(calls, ['alpha', 'beta', 'alpha']);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [['beta', 'job-beta']]);
  assert.equal(input.value, 'beta');
  byTestId(dialog, 'hang-up').click();
  assert.deepEqual(env.endedTurns().map((turn) => [turn.text, turn.preferredId]), [['beta', 'job-beta']]);
});

test('an auto-restored failure dedupes on hang-up but a same-text edit stays independent', async (t) => {
  const env = open(t, {
    send: async () => {
      const error = new Error('lost response');
      error.submissionId = 'job-help';
      throw error;
    },
  });
  const { dialog, call } = env;
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, '/help');
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'failure alert');
  assert.equal(input.value, '/help');
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId ?? null]), [['/help', 'job-help']]);

  input.dispatchEvent(makeEvent('input', { bubbles: true }));
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId ?? null]), [
    ['/help', 'job-help'],
    ['/help', null],
  ]);
  byTestId(dialog, 'hang-up').click();
  assert.deepEqual(env.endedTurns().map((turn) => [turn.text, turn.preferredId ?? null]), [
    ['/help', 'job-help'],
    ['/help', null],
  ]);
});

test('a late reply for a failed turn keeps genuinely retyped input', async (t) => {
  const env = open(t, {
    send: async () => {
      const error = new Error('lost response');
      error.submissionId = 'job-help';
      throw error;
    },
  });
  const { dialog, call } = env;
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, '/help');
  await until(() => dialog.querySelector('[role="alert"]').hidden === false, 'failure alert');
  assert.equal(input.value, '/help');
  input.value = '/help';
  input.dispatchEvent(makeEvent('input', { bubbles: true }));

  assert.equal(call.reply('Saved', 'job-help'), true);
  await tick(0);
  assert.equal(input.value, '/help', 'late acknowledgement does not clear retyped input');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId ?? null]), [['/help', null]]);
});

test('an explicit live resubmission of a restored rejected duplicate sends fresh and keeps the second turn recoverable', async (t) => {
  const storage = {};
  const A = '/tool write {}';
  const body = { botId: 'marvin', channel: 'voice', text: A };
  const posts = [];
  const jobs = new Map();
  let confirmable = false;
  const first = Promise.withResolvers();
  const calls = [];
  const post = async (_, message) => {
    posts.push(message);
    if (posts.length === 1) {
      await first.promise;
      throw Object.assign(Error('Forbidden'), { status: 403 });
    }
    jobs.set(message.id, message);
    if (posts.length === 2) throw Error('lost receipt');
    return { id: message.id };
  };
  const env = open(t, {
    send: (text, preferredId, assigned, fresh) => {
      calls.push({ text, preferredId, fresh });
      return submitMessage(
        storage,
        post,
        { ...body, text },
        async (id) => confirmable && jobs.has(id),
        preferredId,
        assigned,
        { fresh },
      );
    },
  });
  const { dialog, call } = env;
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, A);
  submitForm(dialog, A);
  first.resolve();
  await until(() => posts.length === 2, 'rejected and unconfirmed turns');
  await tick(0);
  confirmable = true;
  assert.equal(call.unsent().length, 2);
  assert.equal(input.value, A, 'the rejected turn is restored');
  const [firstId, secondId] = posts.map((message) => message.id);
  assert.notEqual(firstId, secondId);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId]), [[A, null], [A, secondId]]);

  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await until(() => posts.length === 3, 'fresh resubmission of the rejected turn');
  await tick(0);
  const freshId = posts[2].id;
  assert.notEqual(freshId, firstId);
  assert.notEqual(freshId, secondId);
  assert.equal(posts[2].channel, 'voice');
  assert.deepEqual(calls.map((call) => call.preferredId), [null, null, null]);
  assert.equal(calls[2].fresh, true);
  assert.deepEqual(call.unsent().map((turn) => [turn.text, turn.preferredId, turn.channel]), [
    [A, secondId, 'voice'],
  ]);

  assert.equal(call.reply('Fresh saved.', freshId), true);
  await tick(0);
  assert.equal(input.value, A, 'the unconfirmed turn is restored');
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await until(() => calls.length === 4, 'the second turn retry');
  await tick(0);
  assert.equal(calls[3].preferredId, secondId);
  assert.equal(calls[3].fresh, false);
  assert.deepEqual(call.unsent(), []);
});

test('an explicitly retyped pending voice turn retries its original ID while another turn is active', async (t) => {
  const calls = [];
  const first = Promise.withResolvers();
  const held = Promise.withResolvers();
  const env = open(t, {
    send: (text, preferredId, assigned, fresh) => {
      calls.push({ text, preferredId, fresh });
      if (calls.length === 1) return first.promise;
      if (text === '/hold') return held.promise;
      return Promise.reject(Object.assign(new Error('offline'), { submissionId: 'job-first' }));
    },
  });
  const { dialog } = env;
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, '/recall');
  submitForm(dialog, '/hold');
  first.reject(Object.assign(new Error('lost response'), { submissionId: 'job-first' }));
  await until(() => calls.length === 2, 'the held turn');
  assert.equal(input.value, '/recall');
  input.value = '\u0085/recall\u0085';
  input.dispatchEvent(makeEvent('input', { bubbles: true }));
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  assert.equal(calls.length, 2, 'the explicit retry waits for the held turn');
  held.reject(Object.assign(new Error('lost response'), { submissionId: 'job-hold' }));
  await until(() => calls.length === 3, 'the queued explicit retry');
  await tick(0);
  assert.deepEqual(calls[2], { text: '/recall', preferredId: 'job-first', fresh: false });
});

test('voice commands trim Go whitespace rather than JS whitespace', async (t) => {
  const calls = [];
  let fail = true;
  const env = open(t, {
    send: async (text, preferredId, assigned, fresh) => {
      calls.push({ text, preferredId, fresh });
      if (fail) {
        fail = false;
        const error = new Error('lost response');
        error.submissionId = 'job-nel';
        throw error;
      }
      return 'job-ok';
    },
  });
  const { dialog } = env;
  const input = byTestId(dialog, 'voice-input');
  submitForm(dialog, '\u0085\u3000/recall\u0085');
  await until(() => calls.length === 1, 'the normalized voice command');
  assert.equal(calls[0].text, '/recall');
  assert.equal(input.value, '/recall');
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await until(() => calls.length === 2, 'the normalized retry');
  assert.deepEqual(calls[1], { text: '/recall', preferredId: 'job-nel', fresh: false });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, makeEvent, tick, byTestId } from './dom.mjs';
import { installSpeech, uninstallSpeech, VOICES } from './fakes.mjs';
import { startCall } from '../../web/voice/index.js';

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
    avatar = true,
    initial,
    onEnd,
  } = options;
  const doc = installDom();
  const speechState = installSpeech(speech);
  const voiceBtn = doc.createElement('button');
  voiceBtn.setAttribute('data-testid', 'voice');
  voiceBtn.textContent = 'Voice';
  doc.body.append(voiceBtn);
  voiceBtn.focus();

  let avatarEl = null;
  if (avatar) {
    avatarEl = doc.createElement('div');
    avatarEl.setAttribute('class', 'bot-avatar');
    avatarEl.setAttribute('id', 'avatar-marvin');
    avatarEl.textContent = 'M';
    const inner = doc.createElement('button');
    inner.setAttribute('class', 'inner');
    avatarEl.append(inner);
    doc.body.append(avatarEl);
  }

  const sent = [];
  const control = { resolveSend: null };
  const sendImpl = (text) => {
    sent.push(text);
    return send(text, control);
  };
  let endCount = 0;
  const call = startCall({
    allowOtherVoices: true,
    bot,
    avatar: avatarEl ?? undefined,
    initial,
    startMuted: options.startMuted,
    send: sendImpl,
    onEnd: () => {
      endCount += 1;
      if (onEnd) onEnd();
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
  return { doc, speechState, voiceBtn, avatarEl, sent, control, call, dialog, endCount: () => endCount };
}

const statusOf = (dialog) => dialog.querySelector('.vc-status-text').textContent;
const muteOf = (dialog) => byTestId(dialog, 'mute');
const interruptOf = (dialog) => dialog.querySelector('[data-testid="interrupt"]');
const rec = (speech, index = -1) => (index < 0 ? speech.recognitions.at(index) : speech.recognitions[index]);
const submitForm = (dialog, text) => {
  byTestId(dialog, 'voice-input').value = text;
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
};

test('opens an accessible modal, clones the avatar, and starts listening', (t) => {
  const env = open(t, { initial: undefined });
  const { dialog, doc, avatarEl, speechState } = env;
  assert.ok(dialog);
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.open, true);
  assert.equal(doc._modal, dialog);
  assert.equal(doc.activeElement, dialog);
  assert.equal(dialog.getAttribute('class'), 'vc');
  assert.equal(dialog.style.getPropertyValue('--vc-accent'), '#ff8766');
  assert.equal(dialog.getAttribute('data-state'), 'listening');

  const titleId = dialog.getAttribute('aria-labelledby');
  const title = dialog.querySelector(`#${titleId}`);
  assert.equal(title.textContent, 'Marvin');

  const status = dialog.querySelector('[role="status"]');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.textContent, 'Listening');
  assert.equal(dialog.querySelector('.vc-hint').textContent, 'Say something, or type below.');

  // Avatar is cloned, not moved; ids are stripped and the clone is hidden from AT.
  assert.equal(avatarEl.parentNode, doc.body);
  assert.equal(avatarEl.getAttribute('class'), 'bot-avatar');
  assert.equal(avatarEl.getAttribute('id'), 'avatar-marvin');
  const clone = dialog.querySelector('.vc-avatar-clone');
  assert.ok(clone);
  assert.notEqual(clone, avatarEl);
  assert.equal(clone.getAttribute('id'), null);
  assert.equal(clone.getAttribute('inert'), '');
  assert.equal(clone.getAttribute('aria-hidden'), 'true');
  assert.equal(clone.querySelector('.inner').getAttribute('tabindex'), '-1');

  // Controls have names and test ids.
  const hang = byTestId(dialog, 'hang-up');
  assert.equal(hang.textContent, 'Hang up');
  assert.equal(muteOf(dialog).getAttribute('aria-label'), 'Mute microphone');
  assert.equal(muteOf(dialog).getAttribute('aria-pressed'), 'false');
  assert.equal(byTestId(dialog, 'voice-input').getAttribute('aria-label'), 'Message Marvin');

  // Recognition starts immediately with the bot language.
  assert.equal(speechState.recognitions.length, 1);
  const r = rec(speechState);
  assert.equal(r.started, true);
  assert.equal(r.lang, 'en-US');
  assert.equal(r.continuous, true);
  assert.equal(r.interimResults, true);
  assert.equal(r.maxAlternatives, 1);
  assert.equal(interruptOf(dialog).hidden, true);
});

test('uses a monogram when no avatar element is provided', (t) => {
  const env = open(t, { bot: { ...MARVIN, name: 'Scout', color: '#65cdb1' }, avatar: false });
  assert.equal(env.dialog.querySelector('.vc-monogram').textContent, 'S');
  assert.equal(env.dialog.style.getPropertyValue('--vc-accent'), '#65cdb1');
});

test('rejects unsafe accent colors and clamps speed', (t) => {
  const env = open(t, {
    bot: { ...MARVIN, color: 'url(javascript:alert(1))', speed: 9 },
    initial: 'Hi',
  });
  assert.equal(env.dialog.style.getPropertyValue('--vc-accent'), '#ff8766');
  assert.equal(env.speechState.utterances[0].rate, 1.6);
});

test('speaks the initial text with the bot voice and speed, then listens', (t) => {
  const env = open(t, {
    bot: { ...MARVIN, language: 'pl-PL', voice: 'Jan', speed: 1.25 },
    initial: '  All done.  ',
  });
  const { dialog, speechState } = env;
  assert.equal(speechState.recognitions.length, 0);
  assert.equal(speechState.utterances.length, 1);
  const u = speechState.utterances[0];
  assert.equal(u.text, 'All done.');
  assert.equal(u.lang, 'pl-PL');
  assert.equal(u.rate, 1.25);
  assert.equal(u.voice.name, 'Jan');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  assert.equal(statusOf(dialog), 'Thinking');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'All done.');
  assert.equal(dialog.querySelector('.vc-reply').hidden, false);
  assert.equal(dialog.querySelector('.vc-label-bot').textContent, 'Marvin');
  assert.equal(interruptOf(dialog).hidden, false);

  u.begin();
  assert.equal(dialog.getAttribute('data-state'), 'speaking');
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(interruptOf(dialog).hidden, false);
  u.finish();
  return tick(5).then(() => {
    assert.equal(speechState.recognitions.length, 1);
    assert.equal(rec(speechState).lang, 'pl-PL');
    assert.equal(dialog.getAttribute('data-state'), 'listening');
    assert.equal(statusOf(dialog), 'Listening');
    assert.equal(interruptOf(dialog).hidden, true);
  });
});

test('listening to a report keeps the microphone off until unmuted', (t) => {
  const {dialog,speechState} = open(t,{initial:'Report ready.',startMuted:true});
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  assert.equal(speechState.recognitions.length,0);
  assert.equal(statusOf(dialog),'Muted');
  muteOf(dialog).click();
  assert.equal(speechState.recognitions.length,1);
});

test('a remote stop before the receipt frees the matching voice turn without speaking', async (t) => {
  const {call,dialog,speechState,control} = open(t,{
    send: (_,ctl) => new Promise(resolve=>{ctl.resolveSend=resolve;}),
  });
  submitForm(dialog,'slow task');
  call.cancel('job-9');
  control.resolveSend('job-9');
  await tick(0);
  assert.notEqual(statusOf(dialog),'Thinking');
  assert.equal(call.reply('late answer','job-9'),false);
  assert.equal(speechState.utterances.length,0);
  submitForm(dialog,'try again');
  assert.equal(dialog.querySelector('.vc-note').hidden,true);
  control.resolveSend('job-10');
});

test('falls back to a matching language voice when the requested voice is missing', (t) => {
  const env = open(t, { bot: { ...MARVIN, voice: 'Missing Voice', speed: 0.1 }, initial: 'Hi' });
  const u = env.speechState.utterances[0];
  assert.equal(u.voice.name, 'Samantha');
  assert.equal(u.rate, 0.6);
});

test('partial transcript shows, final transcript sends, and the next turn listens', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, sent, call } = env;
  const first = rec(speechState);
  first.begin();
  first.result([['hel', false]]);
  assert.equal(dialog.querySelector('.vc-user').hidden, false);
  assert.equal(dialog.querySelector('.vc-user-interim').textContent, 'hel');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, '');
  assert.equal(dialog.querySelector('.vc-hint').hidden, true);
  assert.deepEqual(sent, []);

  first.result([['hello there', true]]);
  await tick(0);
  assert.deepEqual(sent, ['hello there']);
  assert.equal(first.aborted, true);
  assert.equal(first.onresult, null);
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  assert.equal(statusOf(dialog), 'Thinking');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'hello there');
  assert.equal(dialog.querySelector('.vc-user-interim').textContent, '');
  assert.equal(dialog.querySelector('.vc-reply').hidden, true);

  assert.equal(call.reply('Hi back.', 'job-1'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'Hi back.');
  assert.notEqual(statusOf(dialog), 'Speaking');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Hi back.');
  assert.equal(interruptOf(dialog).hidden, false);
  speechState.utterances[0].begin();
  assert.equal(statusOf(dialog), 'Speaking');
  assert.equal(interruptOf(dialog).hidden, false);

  speechState.utterances[0].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, 2);
  assert.equal(statusOf(dialog), 'Listening');

  // Second turn.
  const second = rec(speechState);
  second.begin();
  second.result([['next one', true]]);
  await tick(0);
  assert.deepEqual(sent, ['hello there', 'next one']);
  assert.equal(interruptOf(dialog).hidden, true);
});

test('ignores replies for other jobs, accepts replies without a job id, and normalizes object ids', async (t) => {
  const env = open(t, { send: async () => ({ id: 'job-7' }) });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'do the thing');
  await tick(0);

  assert.equal(call.reply('not ours', 'job-other'), false);
  assert.equal(speechState.utterances.length, 0);

  assert.equal(call.reply(''), false);
  assert.equal(call.reply('   '), false);
  assert.equal(speechState.utterances.length, 0);

  assert.equal(call.reply('unkeyed answer'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'unkeyed answer');
});

test('a matching reply with an object-returned job id plays', async (t) => {
  const env = open(t, { send: async () => ({ id: 'job-7' }) });
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'question');
  await tick(0);
  assert.equal(call.reply('answer', 'job-7'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'answer');
});

test('a reply that arrives before send resolves is delivered once the id is known', async (t) => {
  const env = open(t, {
    send: (_text, control) =>
      new Promise((resolve) => {
        control.resolveSend = resolve;
      }),
  });
  const { dialog, speechState, call, control } = env;
  submitForm(dialog, 'slow send');
  assert.equal(call.reply('early answer', 'job-9'), true);
  assert.equal(speechState.utterances.length, 0);
  control.resolveSend('job-9');
  await tick(0);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.utterances[0].text, 'early answer');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'early answer');
});

test('tapping the orb interrupts speech, keeps the text, and starts listening', async (t) => {
  const env = open(t, { initial: 'A long answer.' });
  const { dialog, speechState, call } = env;
  const u = speechState.utterances[0];
  u.begin();
  const cancelsBefore = speechState.cancelCount;

  dialog.querySelector('.vc-orb').click();
  assert.ok(speechState.cancelCount > cancelsBefore);
  assert.equal(u.onend, null);
  assert.equal(u.onerror, null);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  assert.equal(statusOf(dialog), 'Listening');
  assert.equal(interruptOf(dialog).hidden, true);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'A long answer.');
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(rec(speechState).started, true);

  // A stale completion of the interrupted utterance must not change state.
  u.finish();
  await tick(5);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  assert.equal(speechState.recognitions.length, 1);

  // A reply arriving while listening stops recognition before speaking.
  const r = rec(speechState);
  r.begin();
  r.result([['a follow', false]]);
  const before = speechState.utterances.length;
  assert.equal(call.reply('New answer'), true);
  assert.equal(speechState.utterances.length, before + 1);
  assert.equal(speechState.utterances.at(-1).text, 'New answer');
  assert.equal(r.aborted, true);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'New answer');
  assert.notEqual(dialog.getAttribute('data-state'), 'listening');
});

test('the interrupt button stops speech and returns to listening', (t) => {
  const env = open(t, { initial: 'Speaking now.' });
  const { dialog, speechState } = env;
  speechState.utterances[0].begin();
  assert.equal(interruptOf(dialog).hidden, false);
  const cancelsBefore = speechState.cancelCount;
  interruptOf(dialog).click();
  assert.equal(speechState.cancelCount, cancelsBefore + 1);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  assert.equal(speechState.recognitions.length, 1);
});

test('a newer reply replaces the current speech', (t) => {
  const env = open(t, { initial: 'First.' });
  const { speechState, call, dialog } = env;
  const first = speechState.utterances[0];
  first.begin();
  const cancelsBefore = speechState.cancelCount;
  assert.equal(call.reply('Second.'), true);
  assert.equal(speechState.utterances.length, 2);
  assert.equal(first.onend, null);
  assert.equal(speechState.cancelCount, cancelsBefore + 1);
  assert.equal(speechState.utterances[1].text, 'Second.');
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Second.');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
  speechState.utterances[1].begin();
  first.finish();
  assert.equal(dialog.getAttribute('data-state'), 'speaking');
});

test('mute stops recognition, survives a spoken reply, and unmute resumes listening', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, sent, call } = env;
  const first = rec(speechState);
  first.begin();

  muteOf(dialog).click();
  assert.equal(first.aborted, true);
  assert.equal(first.onend, null);
  assert.equal(muteOf(dialog).getAttribute('aria-pressed'), 'true');
  assert.equal(muteOf(dialog).getAttribute('aria-label'), 'Unmute microphone');
  assert.equal(statusOf(dialog), 'Muted');
  assert.equal(dialog.getAttribute('data-muted'), 'true');
  assert.equal(dialog.querySelector('.vc-hint').textContent, 'Microphone muted. Unmute or type below.');
  const muteIcons = muteOf(dialog).querySelectorAll('.vc-ico');
  assert.equal(muteIcons[0].hidden, true);
  assert.equal(muteIcons[1].hidden, false);

  submitForm(dialog, 'typed while muted');
  await tick(0);
  assert.deepEqual(sent, ['typed while muted']);
  assert.equal(call.reply('Spoken reply'), true);
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(statusOf(dialog), 'Muted');
  assert.equal(dialog.getAttribute('data-state'), 'idle');

  muteOf(dialog).click();
  assert.equal(muteOf(dialog).getAttribute('aria-pressed'), 'false');
  assert.equal(muteOf(dialog).getAttribute('aria-label'), 'Mute microphone');
  assert.equal(speechState.recognitions.length, 2);
  assert.equal(statusOf(dialog), 'Listening');
  assert.equal(dialog.getAttribute('data-state'), 'listening');
});

test('muting during speech finishes the reply, then stays quiet instead of listening', async (t) => {
  const env = open(t, { initial: 'Talking.' });
  const { dialog, speechState } = env;
  const u = speechState.utterances[0];
  u.begin();
  muteOf(dialog).click();
  assert.equal(dialog.getAttribute('data-state'), 'speaking');
  assert.equal(statusOf(dialog), 'Speaking');
  u.finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, 0);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(statusOf(dialog), 'Muted');
});

test('typing during speech interrupts it and sends; empty submits are ignored', async (t) => {
  const env = open(t, { initial: 'Talking.' });
  const { dialog, speechState, sent } = env;
  const u = speechState.utterances[0];
  u.begin();
  submitForm(dialog, '   ');
  assert.deepEqual(sent, []);
  assert.equal(dialog.getAttribute('data-state'), 'speaking');

  submitForm(dialog, '  stop, do this  ');
  await tick(0);
  assert.deepEqual(sent, ['stop, do this']);
  assert.equal(u.onend, null);
  assert.ok(speechState.cancelCount >= 1);
  assert.equal(byTestId(dialog, 'voice-input').value, '');
  assert.equal(dialog.querySelector('.vc-user-final').textContent, 'stop, do this');
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
});

test('voice commands ignore NEL-only input and keep a BOM', async (t) => {
  const env = open(t);
  const { dialog, sent } = env;
  submitForm(dialog, '\u0085\u3000');
  await tick(5);
  assert.deepEqual(sent, []);
  submitForm(dialog, '\uFEFF/recall\uFEFF');
  await tick(5);
  assert.deepEqual(sent, ['\uFEFF/recall\uFEFF']);
  assert.equal(byTestId(dialog, 'voice-input').value, '');
});

test('spoken commands trim Go whitespace boundaries', async (t) => {
  const env = open(t);
  const r = rec(env.speechState);
  r.begin();
  r.result([['\u0085  /recall\u3000', true]]);
  await tick(5);
  assert.deepEqual(env.sent, ['/recall']);
});

test('submitting a typed message releases the input so hands-free listening resumes after the reply', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, sent, doc } = env;
  const input = byTestId(dialog, 'voice-input');
  input.focus();
  await tick(0);
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(speechState.recognitions[0].aborted, true);
  assert.equal(doc.activeElement, input);
  assert.equal(statusOf(dialog), 'Type your message');

  input.value = 'typed turn';
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
  await tick(0);
  assert.deepEqual(sent, ['typed turn']);
  assert.notEqual(doc.activeElement, input);
  assert.equal(input.value, '');

  env.call.reply('Here is the answer.', 'job-1');
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, 2);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  assert.equal(statusOf(dialog), 'Listening');
});

test('send failure shows an alert, restores the draft, focuses the input, and allows retry', async (t) => {
  let fail = true;
  const env = open(t, {
    send: async () => {
      if (fail) throw new Error('offline');
      return 'job-2';
    },
  });
  const { dialog, speechState, sent } = env;
  submitForm(dialog, 'retry me');
  await tick(5);
  const alert = dialog.querySelector('[role="alert"]');
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /couldn't send/i);
  assert.equal(byTestId(dialog, 'voice-input').value, 'retry me');
  assert.equal(env.doc.activeElement, byTestId(dialog, 'voice-input'));
  assert.equal(statusOf(dialog), 'Type your message');
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(rec(speechState).aborted, true);

  fail = false;
  submitForm(dialog, 'retry me');
  await tick(0);
  assert.deepEqual(sent, ['retry me', 'retry me']);
  assert.equal(alert.hidden, true);
  assert.equal(dialog.getAttribute('data-state'), 'thinking');
});

test('microphone permission error falls back to typing, can retry via unmute, and never loops', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, sent, call } = env;
  const r = rec(speechState);
  r.begin();
  r.result([['half', false]]);
  r.error('not-allowed');

  const alert = dialog.querySelector('[role="alert"]');
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /microphone access is blocked/i);
  assert.match(alert.textContent, /type below/i);
  assert.equal(r.aborted, true);
  assert.equal(r.onerror, null);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(statusOf(dialog), 'Type your message');
  assert.equal(env.doc.activeElement, byTestId(dialog, 'voice-input'));
  assert.equal(dialog.querySelector('.vc-user').hidden, true);
  assert.match(dialog.querySelector('.vc-hint').textContent, /microphone unavailable/i);

  r.end();
  await tick(20);
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(dialog.getAttribute('data-state'), 'idle');

  // Typing still works and answers still speak.
  submitForm(dialog, 'typed instead');
  await tick(0);
  assert.deepEqual(sent, ['typed instead']);
  assert.equal(call.reply('Answer'), true);
  assert.equal(speechState.utterances.length, 1);
  speechState.utterances[0].begin();
  speechState.utterances[0].finish();
  await tick(5);
  assert.equal(speechState.recognitions.length, 1);

  // Unmuting retries the microphone after a permission error.
  muteOf(dialog).click();
  assert.equal(muteOf(dialog).getAttribute('aria-pressed'), 'true');
  muteOf(dialog).click();
  await tick(0);
  assert.equal(speechState.recognitions.length, 2);
  assert.equal(alert.hidden, true);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
});

test('audio-capture and network microphone errors show clear messages and stop listening', async (t) => {
  for (const [code, pattern] of [
    ['audio-capture', /no microphone/i],
    ['network', /network/i],
  ]) {
    const env = open(t, {});
    const r = rec(env.speechState);
    r.error(code);
    const alert = env.dialog.querySelector('[role="alert"]');
    assert.equal(alert.hidden, false);
    assert.match(alert.textContent, pattern);
    assert.match(alert.textContent, /type below/i);
    assert.equal(r.aborted, true);
    const count = env.speechState.recognitions.length;
    r.end();
    await tick(10);
    assert.equal(env.speechState.recognitions.length, count);
    env.call.end();
  }
});

test('no-speech keeps listening; browser-ended recognition restarts while listening', async (t) => {
  const env = open(t, {});
  const { dialog, speechState } = env;
  const first = rec(speechState);
  first.begin();
  first.error('no-speech');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.equal(first.aborted, false);
  first.end();
  await tick(10);
  assert.equal(speechState.recognitions.length, 2);
  const second = rec(speechState);
  assert.equal(second.started, true);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
});

test('repeated instant recognition failures stop with an error instead of spinning', async (t) => {
  const env = open(t, {});
  const { dialog, speechState } = env;
  for (let i = 0; i < 3; i++) {
    rec(speechState).end();
    await tick(270);
  }
  const alert = dialog.querySelector('[role="alert"]');
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /not responding/i);
  const count = speechState.recognitions.length;
  await tick(300);
  assert.equal(speechState.recognitions.length, count);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
});

test('unsupported speech recognition shows a clear typing fallback and typed replies still speak', async (t) => {
  const env = open(t, { speech: { recognition: false } });
  const { dialog, speechState, sent, call } = env;
  assert.equal(speechState.recognitions.length, 0);
  assert.equal(statusOf(dialog), 'Type your message');
  assert.equal(env.doc.activeElement, byTestId(dialog, 'voice-input'));
  assert.match(dialog.querySelector('.vc-hint').textContent, /voice input is not available/i);
  assert.equal(dialog.querySelector('.vc-hint').hidden, false);

  submitForm(dialog, 'typed message');
  await tick(0);
  assert.deepEqual(sent, ['typed message']);
  assert.equal(call.reply('Spoken answer'), true);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Spoken answer');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
});

test('unsupported speech synthesis offers Play again when local audio is unavailable', async (t) => {
  const env = open(t, { speech: { synthesis: false } });
  const { dialog, speechState, sent, call } = env;
  assert.equal(dialog.getAttribute('data-state'), 'listening');
  const first = rec(speechState);
  first.result([['hello', true]]);
  await tick(0);
  assert.deepEqual(sent, ['hello']);
  assert.equal(call.reply('Text only reply'), true);
  await tick(20);
  const note = dialog.querySelector('.vc-note');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /play again/i);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Text only reply');
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
});

test('with neither speech API the call still works by typing', async (t) => {
  const env = open(t, { speech: { recognition: false, synthesis: false } });
  const { dialog, speechState, sent, call } = env;
  assert.equal(statusOf(dialog), 'Type your message');
  submitForm(dialog, 'all typed');
  await tick(0);
  assert.deepEqual(sent, ['all typed']);
  assert.equal(call.reply('All shown.'), true);
  await tick(5);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'All shown.');
  assert.equal(dialog.querySelector('.vc-note').hidden, false);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
});

test('synthesis failure before start shows Play again instead of listening', async (t) => {
  const env = open(t, { initial: 'Hello.' });
  const { dialog, speechState } = env;
  speechState.utterances[0].fail('synthesis-failed');
  await tick(20);
  assert.equal(dialog.querySelector('.vc-note').hidden, false);
  assert.match(dialog.querySelector('.vc-note').textContent, /play again/i);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(speechState.recognitions.length, 0);
});

test('synthesis.speak throwing shows Play again cleanly', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, call } = env;
  submitForm(dialog, 'question');
  await tick(0);
  speechState.synthSpeakError = new Error('not allowed');
  assert.equal(call.reply('Text answer', 'job-1'), true);
  await tick(20);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, 'Text answer');
  assert.equal(dialog.querySelector('.vc-note').hidden, false);
  assert.equal(byTestId(dialog, 'play-again').hidden, false);
  assert.equal(dialog.getAttribute('data-state'), 'idle');
  assert.equal(speechState.recognitions.length, 1);
});

test('webkitSpeechRecognition prefix is detected', (t) => {
  const doc = installDom();
  const speechState = installSpeech({});
  globalThis.webkitSpeechRecognition = globalThis.SpeechRecognition;
  delete globalThis.SpeechRecognition;
  t.after(() => {
    call.end();
    uninstallSpeech();
  });
  const send = async () => 'j';
  const call = startCall({ bot: MARVIN, send });
  assert.equal(speechState.recognitions.length, 1);
  assert.equal(speechState.recognitions[0].started, true);
  assert.equal(doc.activeElement, doc.querySelector('dialog'));
});

test('focusing the input pauses listening without starting the mic and blur resumes it shortly after', async (t) => {
  const env = open(t, {});
  const { dialog, speechState } = env;
  const first = rec(speechState);
  first.begin();
  const input = byTestId(dialog, 'voice-input');
  input.focus();
  assert.equal(first.aborted, true);
  assert.equal(dialog.getAttribute('data-state'), 'idle');

  input.blur();
  await tick(40);
  assert.equal(speechState.recognitions.length, 1);
  await tick(180);
  assert.equal(speechState.recognitions.length, 2);
  assert.equal(dialog.getAttribute('data-state'), 'listening');
});

test('blur to another control inside the dialog does not resume listening', async (t) => {
  const env = open(t, {});
  const { dialog, speechState } = env;
  const input = byTestId(dialog, 'voice-input');
  input.focus();
  input.dispatchEvent(makeEvent('blur', { bubbles: false, relatedTarget: muteOf(dialog) }));
  await tick(200);
  assert.equal(speechState.recognitions.length, 1);
});

test('hang up closes, removes, restores focus, cleans up, and blocks all late playback', async (t) => {
  const env = open(t, { send: async () => 'job-42', onEnd: () => {} });
  const { dialog, speechState, call, doc, voiceBtn, sent, endCount } = env;
  submitForm(dialog, 'work');
  await tick(0);
  assert.deepEqual(sent, ['work']);
  assert.equal(call.reply('Answer', 'job-42'), true);
  const u = speechState.utterances[0];
  const cancelsBefore = speechState.cancelCount;

  byTestId(dialog, 'hang-up').click();
  assert.equal(endCount(), 1);
  assert.equal(call.element, null);
  assert.equal(dialog.open, false);
  assert.equal(dialog.parentNode, null);
  assert.equal(doc.querySelector('dialog'), null);
  assert.ok(speechState.cancelCount > cancelsBefore);
  assert.equal(u.onend, null);
  assert.equal(u.onerror, null);
  assert.equal(doc.activeElement, voiceBtn);

  // Late events and replies do nothing.
  const recsBefore = speechState.recognitions.length;
  const abortedBefore = speechState.recognitions.filter((r) => r.aborted).length;
  u.finish();
  u.fail('synthesis-failed');
  assert.equal(call.reply('Late answer', 'job-42'), false);
  assert.equal(call.reply('Late unkeyed'), false);
  assert.equal(speechState.utterances.length, 1);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.equal(speechState.recognitions.filter((r) => r.aborted).length, abortedBefore);

  // Detached controls no longer react.
  muteOf(dialog).click();
  byTestId(dialog, 'hang-up').click();
  interruptOf(dialog).click();
  assert.equal(endCount(), 1);
  call.end();
  assert.equal(endCount(), 1);
  await tick(200);
  assert.equal(speechState.recognitions.length, recsBefore);
  assert.equal(speechState.recognitions.filter((r) => r.aborted).length, abortedBefore);
});

test('hang up while listening detaches and aborts recognition, and pending timers do not restart it', async (t) => {
  const env = open(t, {});
  const { dialog, speechState, call, doc, voiceBtn } = env;
  const r = rec(speechState);
  r.begin();
  r.result([['unfinished', false]]);
  byTestId(dialog, 'hang-up').click();
  assert.equal(r.aborted, true);
  assert.equal(r.onresult, null);
  assert.equal(r.onend, null);
  assert.equal(r.onerror, null);
  assert.equal(doc.activeElement, voiceBtn);
  const count = speechState.recognitions.length;
  await tick(300);
  assert.equal(speechState.recognitions.length, count);
  r.result([['after', true]]);
  assert.equal(call.element, null);
  assert.equal(env.sent.length, 0);

  // A browser-ended recognition with a restart already queued must not restart after hang-up.
  const env2 = open(t, {});
  const r2 = rec(env2.speechState);
  r2.begin();
  r2.end();
  byTestId(env2.dialog, 'hang-up').click();
  await tick(300);
  assert.equal(env2.speechState.recognitions.length, 1);
});

test('hang up during thinking ignores a send that resolves later', async (t) => {
  const env = open(t, {
    send: (_text, control) =>
      new Promise((resolve) => {
        control.resolveSend = resolve;
      }),
  });
  const { dialog, speechState, call, control } = env;
  submitForm(dialog, 'slow');
  byTestId(dialog, 'hang-up').click();
  control.resolveSend('job-late');
  await tick(5);
  assert.equal(speechState.utterances.length, 0);
  assert.equal(call.reply('late', 'job-late'), false);
  assert.equal(call.element, null);
});

test('Escape (dialog cancel event) hangs up and is prevented from double closing', (t) => {
  const env = open(t, { initial: 'Hi' });
  const { dialog, speechState, doc, endCount } = env;
  const event = makeEvent('cancel', { cancelable: true });
  dialog.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(endCount(), 1);
  assert.equal(dialog.parentNode, null);
  assert.equal(doc.activeElement, env.voiceBtn);
  assert.equal(speechState.utterances[0].onend, null);
});

test('an external dialog close event also ends the call once', (t) => {
  const env = open(t, {});
  const { dialog, endCount } = env;
  dialog.close();
  assert.equal(endCount(), 1);
  dialog.dispatchEvent(makeEvent('close', { bubbles: false, cancelable: false }));
  assert.equal(endCount(), 1);
  assert.equal(dialog.parentNode, null);
});

test('starting a new call ends the previous one first', (t) => {
  const doc = installDom();
  const speechState = installSpeech({});
  t.after(() => uninstallSpeech());
  let ends = 0;
  const first = startCall({ bot: MARVIN, allowOtherVoices: true, send: async () => 'a', initial: 'One', onEnd: () => ends++ });
  const firstDialog = doc.querySelector('dialog');
  const second = startCall({ bot: { ...MARVIN, name: 'Scout', color: '#65cdb1' }, send: async () => 'b' });
  assert.equal(ends, 1);
  assert.equal(first.element, null);
  assert.equal(firstDialog.parentNode, null);
  assert.equal(doc.querySelectorAll('dialog').length, 1);
  assert.equal(doc.querySelector('.vc-name').textContent, 'Scout');
  assert.equal(second.element.open, true);
  assert.equal(speechState.utterances[0].onend, null);
  first.reply('late');
  assert.equal(speechState.utterances.length, 1);
  second.end();
  assert.equal(speechState.recognitions.at(-1).aborted, true);
});

test('replies are plain text; markup is not rendered', async (t) => {
  const env = open(t, { initial: '<img src=x onerror=alert(1)>' });
  const { dialog, call } = env;
  assert.equal(dialog.querySelector('img'), null);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, '<img src=x onerror=alert(1)>');
  call.reply('<b>bold</b>');
  assert.equal(dialog.querySelector('b'), null);
  assert.equal(dialog.querySelector('.vc-reply-text').textContent, '<b>bold</b>');
});

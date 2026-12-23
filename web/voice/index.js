// Voice call UI and single-message dictation for Marvin.
// Styles live in /voice/style.css and are linked by the parent page.
//
// startCall({ bot, send, avatar, initial, onEnd }) -> { end(), reply(text, jobId) }
//   bot      protocol bot: { id, name, color, language, voice, speed, ... }
//   send     async (text) => jobId (string, or an object with id / jobId)
//   avatar   HTMLElement cloned into the call; untouched on the page
//   initial  optional text spoken when the call opens
//   onEnd    called once after hang-up cleanup with the turns that were still unsent
//   reply    host passes each new answer. A reply whose jobId was not sent in this
//            call is ignored; replies without a jobId are always accepted. After
//            end() every reply is ignored, so a late answer never plays.
//
// dictate(language, onText, onError, onStatus, retry) -> stop()
//   Listens for one message. onText receives the cumulative final transcript
//   (replace the draft text with it). onError receives an Error with .code and a
//   plain-language .message. The returned function stops listening immediately.

import { cancelSetup, startRecognition } from './recognition.js';
import { startMeter } from './meter.js';
import { createVoicePlayer } from './player.js';
import { ambiguous, trimCommand } from '../sync.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_ACCENT = '#ff8766';
const DEFAULT_LANGUAGE = 'en-US';
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5];
const ICONS = {
  close: { paths: ['M6 6l12 12M18 6 6 18'] },
  phone: { paths: ['M3.3 3.5c1-.9 2.8-1.6 3.8-.9.8.6 2.7 4.2 2.7 5.2 0 .7-.7 1.4-1.9 2.8 1.2 2.5 3 4.3 5.5 5.5 1.4-1.2 2.1-1.9 2.8-1.9 1 0 4.6 1.9 5.2 2.7.7 1 0 2.8-.9 3.8-2.2 2.2-8.6-.6-13.2-5.2C3.2 11.4 1.1 5.7 3.3 3.5Z'] },
  mic: {
    paths: ['M12 2.5a3 3 0 0 0-3 3v6.5a3 3 0 0 0 6 0V5.5a3 3 0 0 0-3-3Z', 'M19 11v1.5a7 7 0 0 1-14 0V11', 'M12 19.5V22'],
  },
  micOff: {
    paths: ['M2.5 2.5l19 19', 'M9 9v3a3 3 0 0 0 5.1 2.14', 'M15 9.3V5.5a3 3 0 0 0-5.93-.64', 'M17 16.9A7 7 0 0 1 5 12.5V11', 'M12 19.5V22'],
  },
  send: { paths: ['M12 19V5.5', 'M6 11.5 12 5.5l6 6'] },
  hangup: {
    fill: true,
    paths: [
      'M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z',
    ],
  },
  stop: {
    fill: true,
    paths: ['M8.5 7h7A1.5 1.5 0 0 1 17 8.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 15.5v-7A1.5 1.5 0 0 1 8.5 7Z'],
  },
};

const MIC_MESSAGES = {
  'uncertain-language': 'I didn’t catch that. Try again or choose Polski or English.',
  transcription: 'Local transcription failed. Check the connection to Marvin and try again.',
  unsupported: 'Voice input is not available in this browser. Type your message instead.',
  'not-allowed': 'Microphone access is blocked. Allow the microphone in your browser settings, then unmute and try again, or type below.',
  'service-not-allowed': 'Microphone access is blocked. Allow the microphone in your browser settings, then unmute and try again, or type below.',
  'audio-capture': 'No microphone was found. Connect a microphone, then unmute and try again, or type below.',
  network: 'Voice input needs a network connection in this browser. Type below, or unmute to retry.',
  'language-not-supported': 'Voice input does not support this language. Type below.',
  'no-speech': 'No speech heard.',
  unavailable: 'The microphone is not responding. Type your message instead.',
  'start-failed': 'Voice input could not start. Type your message instead.',
  'setup-failed': 'Voice input setup didn’t finish. Try the microphone again or type below.',
  unknown: 'Voice input stopped. Type your message instead.',
};


let activeCall = null;
let activeDictateStop = null;
let callCounter = 0;

function micError(code) {
  const key = Object.prototype.hasOwnProperty.call(MIC_MESSAGES, code) ? code : 'unknown';
  const error = new Error(MIC_MESSAGES[key]);
  error.code = key;
  return error;
}

function micErrorMessage(code) {
  return micError(code).message;
}

function getRecognitionCtor() {
  const g = globalThis;
  if (typeof g.SpeechRecognition === 'function') return g.SpeechRecognition;
  if (typeof g.webkitSpeechRecognition === 'function') return g.webkitSpeechRecognition;
  return null;
}

function normalizeAccent(color) {
  if (typeof color !== 'string') return DEFAULT_ACCENT;
  const value = color.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value) ? value : DEFAULT_ACCENT;
}

function normalizeJobId(result) {
  if (result == null) return null;
  if (typeof result === 'object') {
    const raw = result.id ?? result.jobId;
    return raw == null || raw === '' ? null : String(raw);
  }
  const text = String(result);
  return text === '' ? null : text;
}

function formatPlaybackClock(seconds, precise) {
  if (precise) return `0:${seconds.toFixed(1).padStart(4, '0')}`;
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function playbackRateLabel(rate) {
  return `${Number(Number(rate).toFixed(2))}×`;
}

function makeIcon(doc, icon) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (icon.fill) {
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('stroke', 'none');
  } else {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  for (const d of icon.paths) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'text') node.textContent = String(value);
    else if (key === 'hidden') node.hidden = Boolean(value);
    else if (key === 'disabled') node.disabled = Boolean(value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === true) continue;
    node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

function scrubAvatar(clone) {
  try {
    clone.removeAttribute('id');
  } catch {
    /* non-element node */
  }
  try {
    clone.setAttribute('inert', '');
    clone.setAttribute('aria-hidden', 'true');
  } catch {
    /* non-element node */
  }
  let nodes = [];
  try {
    nodes = Array.from(clone.querySelectorAll('[id], a, button, input, select, textarea, [tabindex]'));
  } catch {
    nodes = [];
  }
  for (const node of nodes) {
    try {
      node.removeAttribute('id');
      node.setAttribute('tabindex', '-1');
      node.setAttribute('aria-hidden', 'true');
    } catch {
      /* ignore */
    }
  }
  const existing = typeof clone.getAttribute === 'function' ? clone.getAttribute('class') : '';
  const classes = [existing, 'vc-avatar-clone'].filter(Boolean).join(' ');
  try {
    clone.setAttribute('class', classes);
  } catch {
    /* ignore */
  }
  return clone;
}

export function startCall({ bot = {}, send, avatar, initial, initialJobId, jobId, startMuted = false, report = false, reportHost, hasChatDraft, onEnd, speech, recognition, micPicker, allowOtherVoices = false } = {}) {
  if (activeCall) activeCall.end();
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') throw new Error('startCall requires a document');

  const info = bot || {};
  const name = String(info.name ?? '').trim() || 'Assistant';
  const language = typeof info.language === 'string' && info.language.trim() ? info.language.trim() : DEFAULT_LANGUAGE;
  const accent = normalizeAccent(info.color);
  const initialId = normalizeJobId(initialJobId ?? jobId);
  const initialText = initial == null ? '' : String(initial).trim();
  const prevFocus = doc.activeElement;

  const controller = new AbortController();
  const signal = controller.signal;
  const uid = `vc-${++callCounter}`;
  const titleId = `${uid}-title`;

  let ended = false;
  let muted = startMuted;
  let docked = Boolean(report && startMuted && reportHost);
  let phase = 'idle';
  let typingMode = false;
  let recSupported = typeof (recognition || getRecognitionCtor()) === 'function';
  let micBlocked = false;
  let activeRec = null;
  let stopMeter;
  let micStatus = '';
  let restartTimer = null;
  let focusTimer = null;
  let sendsInFlight = 0;
  let pendingJobs = new Set();
  const unsettledDrafts = new Map();
  let restoredDraft = null;
  let deferredReplies = new Map();
  let deliveredJobs = new Set();
  let jobTexts = new Map();
  let activeTurn = null;
  let queuedTurns = [];
  let replyBacklog = [];
  let heldReplies = [];
  let failedReplay = null;
  let finalTranscript = '';
  let interimTranscript = '';
  let replyText = '';
  let playback = null;
  let reportReplay = null;
  let reportProgress = null;
  let reportSpeed = 1;
  let scrubSeeking = false;
  const player = createVoicePlayer({ ...info, language }, {
    speech, allowOtherVoices, isHidden, onHidden: holdCurrentPlayback, onEnd: finishPlayback, onError: failPlayback,
    onProgress: updatePlaybackProgress,
    onStart(notice) {
      player.monitor(activeRec);
      playback.sourceNotice = notice;
      if (playback.report) reportProgress = null;
      setPhase('speaking');
    },
  });
  let sendAlertVisible = false;
  let rapidEnds = 0;
  let dialog = null;

  // ---- DOM ----
  let avatarNode;
  if (avatar && avatar.nodeType === 1 && typeof avatar.cloneNode === 'function') {
    avatarNode = scrubAvatar(avatar.cloneNode(true));
  } else {
    avatarNode = el(doc, 'span', { class: 'vc-monogram', 'aria-hidden': 'true', text: (name[0] || '?').toUpperCase() });
  }

  const reportTitle = docked && initialText ? `${name} · ${initialText.split(/\r?\n/, 1)[0]}` : name;
  const statusTextEl = el(doc, 'span', { class: 'vc-status-text', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const sourceNoteEl = el(
    doc,
    'span',
    { class: 'vc-source', 'data-testid': 'voice-source', role: 'status', hidden: true },
  );
  const bars = el(doc, 'span', { class: 'vc-bars', 'aria-hidden': 'true' }, el(doc, 'i'), el(doc, 'i'), el(doc, 'i'), el(doc, 'i'));
  const meter = el(doc,'canvas',{class:'vc-meter',hidden:true,'aria-hidden':'true'});
  const head = el(
    doc,
    'header',
    { class: 'vc-head' },
    docked && el(doc, 'span', { class: 'vc-report-title', 'data-testid': 'playing-report', title: reportTitle, text: reportTitle }),
    el(doc, 'h2', { id: titleId, class: 'vc-name', text: name }),
    el(doc, 'p', { class: 'vc-status' }, el(doc, 'span', { class: 'vc-dot', 'aria-hidden': 'true' }), statusTextEl, sourceNoteEl, bars),
  );
  const micOffEl = el(doc, 'p', { class: 'vc-mic-off', 'data-testid': 'mic-off', hidden: true }, 'Stored report · Mic off');
  const pauseBtn = el(
    doc,
    'button',
    { type: 'button', class: 'vc-pause', 'data-testid': 'playback-pause', 'aria-label': 'Pause report playback', title: 'Pause', hidden: true },
    'Pause',
  );
  const progressBarEl = el(doc, 'input', {
    type: 'range',
    class: 'vc-progress-track',
    'data-testid': 'playback-bar',
    min: '0',
    max: '0',
    step: 'any',
    value: '0',
    'aria-label': 'Report playback progress',
    'aria-valuemin': '0',
    'aria-valuemax': '0',
    'aria-valuenow': '0',
    'aria-valuetext': '0:00 of 0:00',
    disabled: true,
  });
  const progressTimeEl = el(doc, 'span', { class: 'vc-progress-time', 'data-testid': 'playback-time' });
  const speedSelect = el(
    doc,
    'select',
    { class: 'vc-speed', 'data-testid': 'playback-speed', 'aria-label': 'Playback speed', title: 'Playback speed', hidden: true },
    PLAYBACK_RATES.map((rate) => el(doc, 'option', { value: String(rate), selected: rate === 1 ? true : null }, playbackRateLabel(rate))),
  );
  speedSelect.value = '1';
  const progressEl = el(
    doc,
    'div',
    { class: 'vc-progress', 'data-testid': 'playback-progress', hidden: true },
    pauseBtn,
    progressBarEl,
    progressTimeEl,
    speedSelect,
  );

  const slot = el(doc, 'div', { class: 'vc-avatar-slot', 'aria-hidden': 'true' });
  slot.setAttribute('inert', '');
  slot.append(avatarNode);
  const orb = el(doc, 'div', { class: 'vc-orb', 'data-testid': 'voice-orb' }, slot);
  const stage = el(doc, 'div', { class: 'vc-stage' }, orb);

  const hintEl = el(doc, 'p', { class: 'vc-hint' });
  const userFinalEl = el(doc, 'span', { class: 'vc-user-final' });
  const userInterimEl = el(doc, 'span', { class: 'vc-user-interim' });
  const userEl = el(
    doc,
    'div',
    { class: 'vc-user', hidden: true },
    el(doc, 'span', { class: 'vc-label', text: 'You' }),
    el(doc, 'p', { class: 'vc-user-text' }, userFinalEl, userInterimEl),
  );
  const replyTextEl = el(doc, 'p', { class: 'vc-reply-text' });
  const replyEl = el(
    doc,
    'div',
    { class: 'vc-reply', 'aria-live': 'polite', hidden: true },
    el(doc, 'span', { class: 'vc-label vc-label-bot', text: name }),
    replyTextEl,
  );
  const panel = el(doc, 'section', { class: 'vc-panel', 'aria-label': 'Transcript' }, hintEl, userEl, replyEl);

  const interruptLabel = el(doc, 'span', { text: report ? 'Stop' : 'Tap to interrupt' });
  const interruptBtn = el(
    doc,
    'button',
    { type: 'button', class: 'vc-interrupt', 'data-testid': 'interrupt', hidden: true },
    el(doc, 'span', { class: 'vc-ico' }, makeIcon(doc, ICONS.stop)),
    interruptLabel,
  );

  const alertEl = el(doc, 'p', { class: 'vc-alert', role: 'alert', hidden: true });
  const noteEl = el(doc, 'p', { class: 'vc-note', role: 'status', hidden: true });
  const retrySetup = el(doc, 'button', { type: 'button', class: 'vc-play-again', hidden: true }, 'Retry setup');
  const playAgainBtn = el(
    doc,
    'button',
    { type: 'button', class: 'vc-again vc-play-again', 'data-testid': 'play-again', hidden: true },
    'Play again',
  );

  const inputEl = el(doc, 'input', {
    class: 'vc-input',
    type: 'text',
    'data-testid': 'voice-input',
    placeholder: 'Type a message',
    'aria-label': `Message ${name}`,
    autocomplete: 'off',
    enterkeyhint: 'send',
  });
  inputEl.value = '';
  const sendBtn = el(
    doc,
    'button',
    { type: 'submit', class: 'vc-send', 'data-testid': 'voice-send', 'aria-label': 'Send message' },
    el(doc, 'span', { class: 'vc-ico' }, makeIcon(doc, ICONS.send)),
  );
  const compose = el(doc, 'form', { class: 'vc-compose', novalidate: true }, inputEl, sendBtn);

  const iconMic = el(doc, 'span', { class: 'vc-ico' }, makeIcon(doc, docked ? ICONS.phone : ICONS.mic));
  const iconMicOff = el(doc, 'span', { class: 'vc-ico', hidden: true }, makeIcon(doc, ICONS.micOff));
  const muteBtn = el(
    doc,
    'button',
    { type: 'button', class: 'vc-mute', 'data-testid': 'mute', 'aria-pressed': 'false', 'aria-label': 'Mute microphone', title: 'Mute microphone' },
    iconMic,
    iconMicOff,
  );
  const hangLabel = el(doc, 'span', { text: report ? 'Close' : 'Hang up' });
  const hangIcon = el(doc, 'span', { class: 'vc-ico' }, makeIcon(doc, report ? ICONS.close : ICONS.hangup));
  const talkLabel = el(doc, 'span');
  muteBtn.append(talkLabel);
  const hangBtn = el(
    doc,
    'button',
    { type: 'button', class: 'vc-hang', 'data-testid': 'hang-up' },
    hangIcon,
    hangLabel,
  );
  const controls = el(doc, 'footer', { class: 'vc-controls' }, muteBtn, hangBtn);

  dialog = el(
    doc,
    'dialog',
    {
      class: 'vc',
      'data-testid': 'voice-call',
      'aria-labelledby': titleId,
      tabindex: '-1',
      'data-state': 'idle',
      'data-muted': 'false',
      'data-report': report ? 'true' : null,
    },
    head,
    !report && micPicker?.(),
    micOffEl,
    stage,
    meter,
    progressEl,
    panel,
    interruptBtn,
    alertEl,
    noteEl,
    retrySetup,
    playAgainBtn,
    compose,
    controls,
  );
  dialog.style.setProperty('--vc-accent', accent);
  player.prepare();

  // ---- Rendering ----
  function statusLabel() {
    if (activeRec?.duplex && activeRec.busy) return micStatus || 'Listening';
    if (reportReplayReady()) return 'Report finished';
    if (report && failedReplay) return 'Playback failed';
    if (report && phase === 'idle' && !playback) return 'Playback stopped';
    if (phase === 'speaking') return reportProgress?.paused ? 'Paused' : 'Speaking';
    if (phase === 'thinking') return 'Thinking';
    if (phase === 'listening') return micStatus || 'Listening';
    if (muted) return 'Muted';
    if (typingMode || !recSupported || micBlocked) return 'Type your message';
    return 'Ready';
  }

  function emptyHint() {
    if (muted) return 'Microphone muted. Unmute or type below.';
    if (!recSupported) return 'Voice input is not available in this browser. Type below.';
    if (micBlocked) return 'Microphone unavailable. Type below.';
    if (!retrySetup.hidden) return 'Your browser may still be downloading the model. Retry only if the download stopped.';
    if (activeRec?.duplex) return 'Keep talking. You can interrupt me.';
    if (micStatus) return 'You can type while your browser prepares voice input.';
    return 'Say something, or type below.';
  }

  function renderProgress() {
    const progress = reportProgress;
    const active = report && muted && Boolean(playback?.report);
    const replayable = report && muted && replayableReport();
    const showSpeed = replayable || (active && Boolean(progress));
    progressEl.hidden = !progress && !replayable;
    speedSelect.hidden = !showSpeed;
    if (!progress) {
      pauseBtn.hidden = true;
      progressBarEl.hidden = true;
      progressBarEl.disabled = true;
      progressTimeEl.hidden = true;
      if (!progressEl.hidden) speedSelect.value = String(reportSpeed);
      return;
    }
    pauseBtn.hidden = !active;
    const paused = Boolean(progress.paused);
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    const pauseTitle = paused ? 'Resume' : 'Pause';
    pauseBtn.setAttribute('title', pauseTitle);
    pauseBtn.setAttribute('aria-label', paused ? 'Resume report playback' : 'Pause report playback');
    progressBarEl.hidden = false;
    progressBarEl.disabled = !active;
    progressTimeEl.hidden = false;
    const rate = Number(progress.speed) > 0 ? Number(progress.speed) : reportSpeed;
    speedSelect.value = String(rate);
    const elapsed = Number(progress.elapsed) || 0;
    const duration = Number(progress.duration) || 0;
    const ratio = duration > 0 ? Math.min(1, Math.max(0, elapsed / duration)) : 0;
    progressBarEl.setAttribute('aria-valuemin', '0');
    progressBarEl.setAttribute('aria-valuemax', String(duration));
    progressBarEl.setAttribute('aria-valuenow', String(Number(elapsed.toFixed(2))));
    const now = formatPlaybackClock(elapsed, duration < 10);
    const total = formatPlaybackClock(duration, duration < 10);
    progressBarEl.setAttribute('aria-valuetext', `${now} of ${total}`);
    progressBarEl.style.setProperty('--vc-progress', ratio.toFixed(4));
    progressBarEl.max = String(duration);
    if (!scrubSeeking || !active) progressBarEl.value = String(elapsed);
    progressTimeEl.textContent = `${now} / ${total}`;
  }

  function render() {
    if (!dialog) return;
    dialog.setAttribute('data-state', reportProgress?.paused ? 'paused' : phase === 'listening' && micStatus && !activeRec?.duplex ? 'preparing' : phase);
    dialog.setAttribute('data-muted', muted ? 'true' : 'false');
    statusTextEl.textContent = statusLabel();

    const hasUser = Boolean(finalTranscript || interimTranscript);
    userEl.hidden = !hasUser;
    userFinalEl.textContent = finalTranscript;
    userInterimEl.textContent = interimTranscript ? (finalTranscript ? ` ${interimTranscript}` : interimTranscript) : '';
    replyEl.hidden = !replyText;
    replyTextEl.textContent = docked ? replyText.replace(/\n+/, ' · ') : replyText;
    hintEl.hidden = hasUser || Boolean(replyText);
    hintEl.textContent = hintEl.hidden ? '' : emptyHint();

    interruptBtn.hidden = !(playback || phase === 'speaking');
    if (!report) interruptLabel.textContent = activeRec?.duplex ? 'Speak or tap to interrupt' : 'Tap to interrupt';
    sourceNoteEl.hidden = !playback?.sourceNotice;
    if (playback?.sourceNotice) sourceNoteEl.textContent = playback.sourceNotice;
    micOffEl.hidden = !report || !muted;
    renderProgress();
    playAgainBtn.hidden = !canReplay();
    playAgainBtn.textContent = replayableReport() ? 'Replay' : 'Play again';
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    talkLabel.textContent = docked ? 'Talk' : muted ? 'Unmute' : 'Mute';
    const muteLabel = docked ? 'Talk · Unmute microphone' : muted ? 'Unmute microphone' : 'Mute microphone';
    muteBtn.setAttribute('aria-label', muteLabel);
    muteBtn.setAttribute('title', muteLabel);
    iconMic.hidden = muted && !docked;
    iconMicOff.hidden = !muted || docked;
  }

  function reportIdle() {
    return report && muted && phase === 'idle'
      && !ended && !playback && !activeTurn && sendsInFlight === 0
      && !pendingJobs.size && !queuedTurns.length && !replyBacklog.length && !heldReplies.length && !failedReplay;
  }

  function reportReplayReady() {
    return reportReplay && reportIdle();
  }

  function replayableReport() {
    return reportReplayReady() || (docked && heldReplies[0]?.report && canReplay());
  }

  function clearReportReplay() {
    if (failedReplay?.report) {
      failedReplay = null;
      noteEl.hidden = true;
      noteEl.textContent = '';
    }
    heldReplies = heldReplies.filter(item => !item.report);
    if (report) {
      report = false;
      if (micPicker) dialog.insertBefore(micPicker(),stage);
      interruptLabel.textContent = 'Tap to interrupt';
      hangLabel.textContent = 'Hang up';
      hangIcon.replaceChildren(makeIcon(doc, ICONS.hangup));
      dialog.removeAttribute('data-report');
      if (docked) {
        docked = false;
        if (hasChatDraft?.()) {
          const hint = el(doc, 'p', { class: 'vc-note', id: `${uid}-draft` }, 'Your draft is still in chat.');
          dialog.insertBefore(hint, compose);
          inputEl.setAttribute('aria-describedby', hint.id);
        }
        iconMic.replaceChildren(makeIcon(doc, ICONS.mic));
        dialog.removeAttribute('open');
        doc.body.append(dialog);
        dialog.showModal();
      }
    }
    reportReplay = null;
    if (!playback) reportProgress = null;
  }

  function updatePlaybackProgress(progress) {
    if (!playback?.report) return;
    const pausedChanged = Boolean(reportProgress?.paused) !== Boolean(progress.paused);
    reportProgress = progress;
    if (Number(progress.speed) > 0) reportSpeed = Number(progress.speed);
    if (pausedChanged) render();
    else renderProgress();
  }

  function replayTarget() {
    if (failedReplay) return failedReplay;
    if (reportReplayReady()) return reportReplay;
    return heldReplies.length ? heldReplies[0] : null;
  }

  function showReplayTarget() {
    const target = replayTarget();
    if (!target) return false;
    displayAnswer(target);
    return true;
  }

  function canReplay() {
    return !ended && !playback && !activeTurn && sendsInFlight === 0 && Boolean(replayTarget());
  }

  function setPhase(next) {
    phase = next;
    render();
  }

  function showAlert(message) {
    alertEl.textContent = message;
    alertEl.hidden = false;
  }

  function clearAlert() {
    alertEl.textContent = '';
    alertEl.hidden = true;
    sendAlertVisible = false;
  }

  function isHidden() {
    return doc.hidden === true || doc.visibilityState === 'hidden';
  }

  function showNote(message) {
    noteEl.textContent = message;
    noteEl.hidden = false;
  }

  function clearFocusTimer() {
    if (focusTimer != null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  }

  function clearRestartTimer() {
    if (restartTimer != null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function focusInput() {
    clearFocusTimer();
    if (activeRec?.duplex) {
      setPhase('listening');
      return;
    }
    typingMode = true;
    try {
      if (typeof inputEl.focus === 'function') inputEl.focus();
    } catch {
      /* ignore */
    }
    render();
  }

  // ---- Speech output ----
  function hasWaitingTurn() {
    return Boolean(activeTurn || sendsInFlight > 0 || pendingJobs.size > 0);
  }

  function cancelSpeech() {
    playback = null;
    reportReplay = null;
    reportProgress = null;
    player.stop();
  }

  function displayAnswer(item) {
    if (item.userText != null && item.userText !== '') {
      finalTranscript = item.userText;
      interimTranscript = '';
    }
    replyText = item.text;
    replyEl.hidden = false;
  }

  function presentAnswer(item) {
    displayAnswer(item);
    startPlayback(item.text, item.jobId, item.userText, item.report === true);
  }

  function startNextAnswer() {
    if (ended || isHidden() || !replyBacklog.length) return false;
    const next = replyBacklog.shift();
    presentAnswer(next);
    return true;
  }

  function holdCurrentPlayback() {
    const p = playback;
    if (!p) return false;
    const progress = reportProgress;
    cancelSpeech();
    if (docked && p.report && progress) reportProgress = { ...progress, elapsed: 0, paused: false };
    heldReplies.push(p);
    if (replyBacklog.length) heldReplies.push(...replyBacklog);
    replyBacklog.length = 0;
    failedReplay = null;
    noteEl.hidden = true;
    noteEl.textContent = '';
    phase = 'idle';
    if (heldReplies.length) displayAnswer(heldReplies[0]);
    render();
    return true;
  }

  function drain(allowMic = true) {
    if (ended || playback) return;
    if (isHidden()) {
      if (phase === 'listening') setPhase('idle');
      return;
    }
    if (replyBacklog.length) {
      startNextAnswer();
      return;
    }
    if (queuedTurns.length && !hasWaitingTurn()) {
      if (startNextTurn()) return;
    }
    if (hasWaitingTurn()) {
      setPhase('thinking');
      return;
    }
    const target = replayTarget();
    if (target) {
      displayAnswer(target);
      if (phase !== 'idle') setPhase('idle');
      else render();
      return;
    }
    if (allowMic && !muted && !typingMode && recSupported && !micBlocked) startListening();
    else setPhase('idle');
  }

  function finishPlayback() {
    const finished = playback;
    playback = null;
    noteEl.hidden = true;
    noteEl.textContent = '';
    phase = 'idle';
    if (isHidden()) {
      reportReplay = null;
      reportProgress = null;
      if (replyBacklog.length) {
        heldReplies.push(...replyBacklog);
        replyBacklog.length = 0;
      }
      if (heldReplies.length) displayAnswer(heldReplies[0]);
      render();
      return;
    }
    if (finished?.report && reportIdle()) {
      reportReplay = finished;
      if (reportProgress && Number(reportProgress.duration) > 0) {
        reportProgress = { ...reportProgress, elapsed: reportProgress.duration };
      }
    } else {
      reportReplay = null;
      reportProgress = null;
    }
    drain();
  }

  function failPlayback(message) {
    const failed = playback;
    playback = null;
    reportReplay = null;
    reportProgress = null;
    phase = 'idle';
    if (isHidden()) {
      heldReplies.push(failed);
      failedReplay = null;
      displayAnswer(heldReplies[0]);
      render();
      return;
    }
    if (replyBacklog.length) {
      startNextAnswer();
      showNote('Voice playback failed. Continuing with the next queued answer.');
      return;
    }
    if (queuedTurns.length && !hasWaitingTurn()) {
      if (startNextTurn()) {
        showNote('Voice playback failed. Continuing with the next queued message.');
        return;
      }
    }
    failedReplay = failed;
    showNote(`${message} Tap Play again.`);
    render();
  }

  function startPlayback(text, jobId, userText, isReport = false) {
    if (ended) return;
    if (!activeRec?.duplex) stopRecognition();
    clearRestartTimer();
    reportReplay = null;
    reportProgress = null;
    noteEl.hidden = true;
    noteEl.textContent = '';
    if (isHidden()) {
      cancelSpeech();
      heldReplies.push({ text, jobId: jobId ?? null, userText: userText ?? null, report: Boolean(isReport) });
      failedReplay = null;
      phase = 'idle';
      if (heldReplies.length) displayAnswer(heldReplies[0]);
      render();
      return;
    }
    failedReplay = null;
    playback = { text, jobId: jobId ?? null, userText: userText ?? null, report: Boolean(isReport) };
    setPhase('thinking');
    player.play(text, jobId, false, isReport);
  }

  function replay() {
    if (ended || isHidden()) return false;
    player.prepare();
    const item = replayTarget();
    if (!item) return false;
    if (item === failedReplay || item === reportReplay) {
      presentAnswer(item);
      return true;
    }
    replyBacklog.push(...heldReplies);
    heldReplies.length = 0;
    return startNextAnswer();
  }

  // ---- Speech input ----
  function detachRec(rec) {
    cancelSetup(rec);
    rec.onstart = null;
    rec.onresult = null;
    rec.onspeechstart = null;
    rec.onstatus = null;
    rec.onwarning = null;
    rec.onerror = null;
    rec.onend = null;
    rec.onspeechend = null;
    rec.onaudiostart = null;
  }

  function stopRecognition() {
    stopMeter?.();
    clearRestartTimer();
    micStatus = '';
    retrySetup.hidden = true;
    const rec = activeRec;
    activeRec = null;
    if (!rec) return;
    detachRec(rec);
    try {
      rec.abort();
    } catch {
      /* ignore */
    }
  }

  function handleRecError(code) {
    if (ended) return;
    stopRecognition();
    micBlocked = true;
    interimTranscript = '';
    if (phase !== 'thinking' && phase !== 'speaking') {
      phase = 'idle';
    } else {
      render();
    }
    showAlert(micErrorMessage(code));
    retrySetup.hidden = code !== 'setup-failed';
    focusInput();
  }

  function restartListening() {
    restartTimer = null;
    if (ended || playback || isHidden() || phase !== 'listening' || activeRec || muted || typingMode) return;
    startListening();
  }

  function startListening(retry = false) {
    if (ended || muted || micBlocked || typingMode) return;
    const parallel = recognition && !report && !playback?.report && (playback || hasWaitingTurn());
    if (!parallel && (playback || phase === 'speaking')) return;
    if (isHidden()) {
      if (phase !== 'thinking') setPhase('idle');
      return;
    }
    if (!parallel && (replyBacklog.length || heldReplies.length || failedReplay || hasWaitingTurn())) {
      if (hasWaitingTurn()) setPhase('thinking');
      else if (phase !== 'idle') setPhase('idle');
      else render();
      return;
    }
    if (!recSupported) {
      if (phase !== 'speaking' && phase !== 'thinking') setPhase('idle');
      return;
    }
    if (activeRec) {
      if (!parallel) setPhase('listening');
      return;
    }
    const Ctor = recognition || getRecognitionCtor();
    if (!Ctor) {
      recSupported = false;
      setPhase('idle');
      focusInput();
      return;
    }
    clearRestartTimer();
    let rec;
    try {
      rec = new Ctor();
    } catch {
      handleRecError('start-failed');
      return;
    }
    rec.lang = language;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let startedAt = Date.now();
    let sawStart = false;
    let sawResult = false;

    rec.onstatus = label => {
      if (activeRec !== rec) return;
      if (!rec.duplex) stopMeter?.();
      micStatus = label;
      render();
    };
    rec.onwarning = code => {
      if (activeRec !== rec) return;
      showNote(micErrorMessage(code));
    };
    rec.onspeechstart = () => {
      if (activeRec !== rec || !rec.duplex || muted || ended || isHidden()) return;
      micStatus = '';
      noteEl.hidden = true;
      if (playback) cancelSpeech();
      replyBacklog.length = 0;
      if (activeTurn) activeTurn.interrupted = true;
      for (const turn of queuedTurns) turn.interrupted = true;
      setPhase('listening');
    };
    rec.onstart = () => {
      if (activeRec !== rec || ended) return;
      sawStart = true;
      player.monitor(rec);
      stopMeter?.();
      stopMeter = startMeter(meter,undefined,recognition && rec);
      rapidEnds = 0;
      micStatus = '';
      render();
    };
    rec.onresult = (event) => {
      if (activeRec !== rec || ended || muted || isHidden() || (!rec.duplex && phase !== 'listening')) return;
      sawResult = true;
      rapidEnds = 0;
      let finalText = '';
      let interimText = '';
      const results = event?.results;
      if (results) {
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          if (!result) continue;
          const alt = result[0] ?? result;
          const text = alt && typeof alt.transcript === 'string' ? alt.transcript : '';
          if (result.isFinal) finalText += text;
          else interimText += text;
        }
      }
      finalTranscript = finalText;
      interimTranscript = interimText;
      render();
      const spoken = trimCommand(finalText);
      if (spoken) {
        if (!rec.duplex) stopRecognition();
        submit(spoken, false);
      }
    };
    rec.onerror = (event) => {
      if (activeRec !== rec || ended) return;
      const code = event?.error || 'unknown';
      if (code === 'no-speech' || code === 'aborted') return;
      handleRecError(code);
    };
    rec.onend = () => {
      if (activeRec !== rec) return;
      stopMeter?.();
      activeRec = null;
      micStatus = '';
      if (ended || isHidden() || phase !== 'listening' || muted) return;
      if (!sawStart && !sawResult && Date.now() - startedAt < 200) {
        rapidEnds++;
        if (rapidEnds >= 3) {
          handleRecError('unavailable');
          return;
        }
        restartTimer = setTimeout(restartListening, 250);
      } else {
        restartTimer = setTimeout(restartListening, 0);
      }
    };
    activeRec = rec;
    if (!parallel) phase = 'listening';
    try {
      startRecognition(rec, () => activeRec === rec && !ended && !isHidden(), (label, canRetry) => {
        startedAt = Date.now();
        micStatus = label;
        retrySetup.hidden = !canRetry;
        render();
      }, handleRecError, retry);
      render();
    } catch {
      activeRec = null;
      detachRec(rec);
      handleRecError('start-failed');
      return;
    }
  }

  // ---- Turn taking ----
  function restoredDraftKey() {
    if (!restoredDraft) return null;
    if (inputEl.value !== restoredDraft.value) {
      restoredDraft = null;
      return null;
    }
    return restoredDraft.key;
  }

  function setRestoredInput(key, text) {
    inputEl.value = String(text);
    restoredDraft = { key, value: inputEl.value };
  }

  function releaseInput() {
    restoredDraft = null;
    inputEl.value = '';
    typingMode = false;
    try {
      if (typeof inputEl.blur === 'function') inputEl.blur();
    } catch {
      /* ignore */
    }
    clearFocusTimer();
  }

  function resolveDraft(key) {
    const draft = unsettledDrafts.get(key);
    if (!draft) return;
    unsettledDrafts.delete(key);
    syncUnsent(key);
  }

  function sendAlertMessage() {
    const count = unsettledDrafts.size;
    return count > 1
      ? `Couldn't send ${count} messages. Check the connection and try again.`
      : "Couldn't send your message. Check the connection and try again.";
  }

  function showSendAlert() {
    showAlert(sendAlertMessage());
    sendAlertVisible = true;
  }

  function syncUnsentInput(removedKey = null) {
    const removedRestored = removedKey != null && restoredDraftKey() === removedKey;
    if (!removedRestored && trimCommand(inputEl.value)) return;
    const next = unsettledDrafts.entries().next().value;
    if (next) setRestoredInput(next[0], next[1].text);
    else if (removedRestored) releaseInput();
  }

  function syncUnsent(removedKey = null) {
    syncUnsentInput(removedKey);
    if (unsettledDrafts.size > 0) showSendAlert();
    else if (sendAlertVisible) clearAlert();
  }

  function failedSend(turn, error) {
    const submissionId = normalizeJobId(error?.submissionId);
    const rejected = submissionId == null && !turn.resuming && !ambiguous(error);
    const preferredId = rejected ? null : submissionId ?? normalizeJobId(turn.preferredId);
    const key = preferredId ?? turn.retryKey ?? Symbol();
    if (key !== turn.retryKey) {
      unsettledDrafts.delete(turn.retryKey);
      if (restoredDraft && restoredDraft.key === turn.retryKey) restoredDraft.key = key;
    }
    unsettledDrafts.set(key, { text: turn.text, preferredId, channel: turn.channel, fresh: rejected });
    if (turn.interrupted) unsettledDrafts.get(key).interrupted = true;
    if (preferredId != null) {
      jobTexts.set(preferredId, turn.text);
      if (deferredReplies.has(preferredId)) {
        const early = deferredReplies.get(preferredId);
        deferredReplies.clear();
        if (early === null) cancel(preferredId);
        else handleReply(early.text, preferredId, early.onConsumed);
        return true;
      }
    }
    deferredReplies.clear();
    if (!inputEl.value) setRestoredInput(key, turn.text);
    if (queuedTurns.length && !playback && startNextTurn()) {
      showSendAlert();
      return false;
    }
    showSendAlert();
    if (playback) {
      render();
      return false;
    }
    if (queuedTurns.length) {
      setPhase('idle');
      return false;
    }
    setPhase('idle');
    showReplayTarget();
    focusInput();
    return false;
  }

  function submit(raw, fromInput) {
    const text = trimCommand(String(raw ?? ''));
    if (ended || !text) return;
    clearFocusTimer();
    const restoredKey = fromInput ? restoredDraftKey() : null;
    if (fromInput) releaseInput();
    const retryKey = restoredKey != null && unsettledDrafts.get(restoredKey)?.text === text
      ? restoredKey
      : retryFor(text);
    const draft = unsettledDrafts.get(retryKey);
    const preferredId = draft?.preferredId ?? null;
    const repeated = activeTurn?.text === text || queuedTurns.some(turn => turn.text === text);
    const turn = { text, preferredId, retryKey, fresh: preferredId == null && (repeated || Boolean(draft)), resuming: preferredId != null };
    if (activeTurn || sendsInFlight > 0 || queuedTurns.length > 0 || replyBacklog.length > 0) {
      queuedTurns.push(turn);
      return;
    }
    startTurn(turn);
  }

  function retryFor(text) {
    let rejected;
    for (const [key, draft] of unsettledDrafts) {
      if (draft.text !== text) continue;
      if (draft.preferredId != null) return key;
      if (activeTurn?.retryKey !== key && !queuedTurns.some(turn => turn.retryKey === key)) rejected ??= key;
    }
    return rejected;
  }

  function startNextTurn() {
    if (ended || activeTurn) return false;
    while (queuedTurns.length) {
      const next = queuedTurns.shift();
      if (next.preferredId != null && deliveredJobs.has(next.preferredId)) continue;
      startTurn(next);
      return true;
    }
    return false;
  }

  function startTurn(turn) {
    cancelSpeech();
    clearReportReplay();
    if (!activeRec?.duplex) stopRecognition();
    clearRestartTimer();
    clearAlert();
    noteEl.hidden = true;
    noteEl.textContent = '';
    failedReplay = null;
    finalTranscript = turn.text;
    interimTranscript = '';
    replyText = '';
    turn.sending = true;
    turn.jobId = null;
    activeTurn = turn;
    setPhase('thinking');
    if (recognition && !activeRec && !report) startListening();
    sendsInFlight++;
    runSend(turn);
  }

  async function runSend(turn) {
    let result;
    try {
      result = await send(turn.text, turn.preferredId, (id, channel) => {
        turn.preferredId = id;
        turn.channel = channel;
      }, turn.fresh);
    } catch (error) {
      sendsInFlight = Math.max(0, sendsInFlight - 1);
      if (activeTurn === turn) activeTurn = null;
      if (ended) return;
      const submissionId = normalizeJobId(error?.submissionId) ?? turn.preferredId;
      if (submissionId != null && deliveredJobs.has(submissionId)) {
        resolveDraft(turn.retryKey ?? submissionId);
        jobTexts.delete(submissionId);
        if (deferredReplies.has(submissionId)) deferredReplies.delete(submissionId);
        if (!sendsInFlight) deferredReplies.clear();
        drain();
        return;
      }
      failedSend(turn, error);
      return;
    }
    sendsInFlight = Math.max(0, sendsInFlight - 1);
    if (ended) return;
    const id = normalizeJobId(result);
    if (activeTurn !== turn) return;
    if (id == null) {
      activeTurn = null;
      failedSend(turn, null);
      return;
    }
    resolveDraft(turn.retryKey ?? id);
    if (deliveredJobs.has(id)) {
      activeTurn = null;
      if (deferredReplies.has(id)) deferredReplies.delete(id);
      if (!sendsInFlight) deferredReplies.clear();
      drain();
      return;
    }
    jobTexts.set(id, turn.text);
    turn.sending = false;
    turn.jobId = id;
    pendingJobs.add(id);
    if (deferredReplies.has(id)) {
      const early = deferredReplies.get(id);
      deferredReplies.delete(id);
      if (early === null) cancel(id);
      else handleReply(early.text, id, early.onConsumed);
    }
    if (!sendsInFlight) deferredReplies.clear();
  }

  function cancel(id) {
    if (ended) return;
    const key = id == null ? '' : String(id);
    if (!key) return;
    const wasUnsettled = unsettledDrafts.has(key);
    resolveDraft(key);
    jobTexts.delete(key);
    if (sendsInFlight) deferredReplies.set(key, null);
    if (!pendingJobs.delete(key) && !wasUnsettled) return;
    if (activeTurn && activeTurn.jobId === key) activeTurn = null;
    if (pendingJobs.size || sendsInFlight) return;
    if (queuedTurns.length) {
      if (!playback && !replyBacklog.length && startNextTurn()) return;
      drain();
      return;
    }
    if (phase !== 'thinking') return;
    showNote('Task stopped.');
    setPhase('idle');
    showReplayTarget();
    focusInput();
  }

  function handleReply(text, id, onConsumed) {
    if (ended) return false;
    const interrupted = unsettledDrafts.get(id)?.interrupted ||
      (activeTurn?.interrupted && (id == null || activeTurn.jobId === id));
    let userText = null;
    let currentReply = id == null;
    let unresolvedDraft = null;
    if (id != null) {
      if (deliveredJobs.has(id)) return false;
      pendingJobs.delete(id);
      unresolvedDraft = unsettledDrafts.get(id)?.text ?? null;
      unsettledDrafts.delete(id);
      if (activeTurn && activeTurn.jobId === id) {
        userText = activeTurn.text;
        activeTurn = null;
        currentReply = true;
      }
      if (userText == null) userText = unresolvedDraft ?? jobTexts.get(id) ?? null;
      jobTexts.delete(id);
    } else if (activeTurn) {
      userText = activeTurn.text;
      if (activeTurn.jobId != null) {
        pendingJobs.delete(activeTurn.jobId);
        jobTexts.delete(activeTurn.jobId);
      }
      activeTurn = null;
      currentReply = true;
    }
    if (unresolvedDraft != null || unsettledDrafts.size > 0) syncUnsent(id);
    else if (sendAlertVisible) clearAlert();
    const clean = text == null ? '' : String(text).trim();
    if (!clean) return false;
    if (id != null) deliveredJobs.add(id);
    if (id != null && typeof onConsumed === 'function') {
      try {
        onConsumed(id);
      } catch {
        /* ignore */
      }
    }
    clearReportReplay();
    if (interrupted || activeRec?.busy) {
      drain();
      return true;
    }
    const item = { text: clean, jobId: id ?? null, userText };
    if (id != null && playback) {
      replyBacklog.push(item);
      return true;
    }
    if (isHidden()) {
      heldReplies.push(item);
      failedReplay = null;
      noteEl.hidden = true;
      noteEl.textContent = '';
      phase = 'idle';
      displayAnswer(heldReplies[0]);
      render();
      return true;
    }
    if (heldReplies.length && !currentReply) {
      heldReplies.push(item);
      failedReplay = null;
      noteEl.hidden = true;
      noteEl.textContent = '';
      displayAnswer(heldReplies[0]);
      if (phase !== 'idle') phase = 'idle';
      render();
      return true;
    }
    presentAnswer(item);
    return true;
  }

  function reply(text, jobId, onConsumed) {
    if (ended) return false;
    const id = jobId == null || jobId === '' ? null : String(jobId);
    if (id != null) {
      if (deliveredJobs.has(id)) return false;
      if (!pendingJobs.has(id)) {
        if (unsettledDrafts.has(id)) {
          return handleReply(text, id, onConsumed);
        }
        if (sendsInFlight > 0) {
          const existing = deferredReplies.get(id);
          if (!(deferredReplies.has(id) && existing === null)) {
            let callback = typeof onConsumed === 'function' ? onConsumed : null;
            if (existing && typeof existing === 'object' && typeof existing.onConsumed === 'function') {
              callback = existing.onConsumed;
            }
            deferredReplies.set(id, { text, onConsumed: callback });
          }
          return true;
        }
        return false;
      }
    }
    return handleReply(text, id, onConsumed);
  }

  function interrupt() {
    if (ended) return false;
    if (!playback && phase !== 'speaking') return false;
    if (report && muted && playback?.report) return holdCurrentPlayback();
    cancelSpeech();
    failedReplay = null;
    noteEl.hidden = true;
    noteEl.textContent = '';
    phase = 'idle';
    drain();
    return true;
  }

  function toggleMute() {
    if (ended) return;
    muted = !muted;
    if (muted) {
      stopRecognition();
      interimTranscript = '';
      if (phase === 'listening') setPhase('idle');
      else render();
      return;
    }
    if (micBlocked && recSupported) {
      micBlocked = false;
      clearAlert();
    }
    clearReportReplay();
    if (playback?.report) player.resume();
    if ((phase === 'idle' && !playback) || (recognition && !playback?.report)) {
      clearFocusTimer();
      typingMode = false;
      startListening();
    } else {
      render();
    }
  }

  // ---- Events ----
  hangBtn.addEventListener('click', () => end(), { signal });
  muteBtn.addEventListener('click', () => toggleMute(), { signal });
  pauseBtn.addEventListener('click', () => {
    if (!report || !muted || !playback?.report || !reportProgress) return;
    if (reportProgress.paused) player.resume();
    else player.pause();
  }, { signal });
  progressBarEl.addEventListener('input', () => {
    if (progressBarEl.disabled || !player.seek(Number(progressBarEl.value))) renderProgress();
  }, { signal });
  progressBarEl.addEventListener('pointerdown', () => {
    scrubSeeking = true;
  }, { signal });
  const endScrub = () => {
    scrubSeeking = false;
  };
  progressBarEl.addEventListener('pointerup', endScrub, { signal });
  progressBarEl.addEventListener('pointercancel', endScrub, { signal });
  progressBarEl.addEventListener('blur', endScrub, { signal });
  speedSelect.addEventListener('change', () => {
    if (!report || !muted || (!playback?.report && !replayableReport())) return;
    if (playback?.report && !reportProgress) return;
    const speed = Number(speedSelect.value);
    if (!PLAYBACK_RATES.includes(speed) || !player.setSpeed(speed)) return;
    reportSpeed = speed;
    if (reportProgress) reportProgress.speed = speed;
    renderProgress();
  }, { signal });
  retrySetup.addEventListener('click', () => {
    if (retrySetup.hidden) return;
    stopRecognition();
    clearFocusTimer();
    if (micBlocked) clearAlert();
    micBlocked = false;
    typingMode = false;
    startListening(true);
  }, { signal });
  interruptBtn.addEventListener('click', () => interrupt(), { signal });
  playAgainBtn.addEventListener('click', () => replay(), { signal });
  stage.addEventListener(
    'click',
    () => {
      if (playback || phase === 'speaking') interrupt();
    },
    { signal },
  );
  compose.addEventListener(
    'submit',
    (event) => {
      event?.preventDefault?.();
      const text = inputEl.value;
      if (typeof text !== 'string' || trimCommand(text) === '') return;
      submit(text, true);
    },
    { signal },
  );
  inputEl.addEventListener('input', () => { restoredDraft = null; }, { signal });
  inputEl.addEventListener(
    'focus',
    () => {
      clearFocusTimer();
      typingMode = true;
      if (phase === 'listening' || activeRec?.duplex) {
        stopRecognition();
        interimTranscript = '';
        if (phase === 'listening') setPhase('idle');
      }
    },
    { signal },
  );
  inputEl.addEventListener(
    'blur',
    (event) => {
      typingMode = false;
      const next = event?.relatedTarget;
      if (!recognition && next && dialog && typeof dialog.contains === 'function' && dialog.contains(next)) return;
      clearFocusTimer();
      focusTimer = setTimeout(() => {
        focusTimer = null;
        if (!ended && !typingMode && !isHidden() && (phase === 'idle' || recognition) && !muted && !micBlocked && recSupported) startListening();
      }, 160);
    },
    { signal },
  );
  dialog.addEventListener(
    'cancel',
    (event) => {
      event?.preventDefault?.();
      end();
    },
    { signal },
  );
  dialog.addEventListener(
    'close',
    () => {
      if (!ended) end();
    },
    { signal },
  );
  let resumeMic = false;
  function handleVisibility() {
    if (ended) return;
    if (isHidden()) {
      resumeMic = phase === 'listening' || activeRec?.duplex;
      clearFocusTimer();
      if (playback) {
        holdCurrentPlayback();
      } else if (phase === 'speaking') {
        cancelSpeech();
        failedReplay = null;
        noteEl.hidden = true;
        noteEl.textContent = '';
        phase = 'idle';
        render();
      } else if (replyBacklog.length) {
        heldReplies.push(...replyBacklog);
        replyBacklog.length = 0;
        displayAnswer(heldReplies[0]);
        phase = 'idle';
        render();
      }
      stopRecognition();
      clearRestartTimer();
      interimTranscript = '';
      if (phase === 'listening') setPhase('idle');
      return;
    }
    drain(resumeMic);
    if (resumeMic && recognition && !activeRec && !replayTarget()) startListening();
    resumeMic = false;
  }
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', handleVisibility, { signal });
  }

  // ---- Lifecycle ----
  function unsent() {
    const turns = [];
    for (const [key, draft] of unsettledDrafts) {
      if (activeTurn?.retryKey !== key && !queuedTurns.some(turn => turn.retryKey === key)) turns.push(draft);
    }
    if (activeTurn?.sending && !deliveredJobs.has(activeTurn.preferredId)) turns.push(activeTurn);
    turns.push(...queuedTurns.filter(turn=>!deliveredJobs.has(turn.preferredId)));
    const text = trimCommand(inputEl.value);
    if (text && !unsettledDrafts.has(restoredDraftKey())) turns.push({ text });
    return turns;
  }

  function end() {
    if (ended) return;
    ended = true;
    if (activeCall === api) activeCall = null;
    const pendingUnsent = unsent();
    clearFocusTimer();
    cancelSpeech();
    stopRecognition();
    player.close();
    sendsInFlight = 0;
    activeTurn = null;
    queuedTurns.length = 0;
    replyBacklog.length = 0;
    heldReplies.length = 0;
    failedReplay = null;
    reportReplay = null;
    reportProgress = null;
    jobTexts.clear();
    pendingJobs.clear();
    unsettledDrafts.clear();
    deferredReplies.clear();
    deliveredJobs.clear();
    sendAlertVisible = false;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    const node = dialog;
    dialog = null;
    if (node) {
      try {
        if (node.open && typeof node.close === 'function') node.close();
      } catch {
        /* ignore */
      }
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus !== doc.body && prevFocus.isConnected !== false) {
      try {
        prevFocus.focus();
      } catch {
        /* ignore */
      }
    }
    if (typeof onEnd === 'function') {
      try {
        onEnd(pendingUnsent);
      } catch (error) {
        if (typeof console !== 'undefined' && console.error) console.error(error);
      }
    }
  }

  const api = {
    end,
    unsent,
    reply,
    cancel,
    playAgain: replay,
    get docked() { return docked; },
    get element() {
      return dialog;
    },
  };

  if (docked) {
    reportHost.append(dialog);
    micOffEl.replaceChildren(makeIcon(doc, ICONS.micOff), 'Mic off');
    head.append(micOffEl);
    dialog.addEventListener('keydown',event=>{
      if (docked && event.key === 'Escape' && event.target!==speedSelect) {
        event.preventDefault();
        end();
      }
    }, {signal});
  } else doc.body.append(dialog);
  let opened = false;
  try {
    if (!docked && typeof dialog.showModal === 'function') {
      dialog.showModal();
      opened = true;
    }
  } catch {
    opened = false;
  }
  if (!opened) dialog.setAttribute('open', '');
  try {
    dialog.focus();
  } catch {
    /* ignore */
  }

  activeCall = api;
  render();

  if (initialText) {
    replyText = initialText;
    render();
    startPlayback(initialText, initialId, undefined, report);
  } else if (!recSupported) {
    setPhase('idle');
    focusInput();
  } else {
    startListening();
  }

  return api;
}

export function dictate(language, onText, onError, onStatus = () => {}, retry = false, {meter,preview,recognition,onWarning} = {}) {
  if (activeDictateStop) activeDictateStop();
  const lang = typeof language === 'string' && language.trim() ? language.trim() : DEFAULT_LANGUAGE;
  const report = (error) => {
    if (typeof onError === 'function') onError(error);
  };
  const Ctor = recognition || getRecognitionCtor();
  if (!Ctor) {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) report(micError('unsupported'));
    });
    return function stopUnsupported() {
      cancelled = true;
    };
  }

  let rec;
  try {
    rec = new Ctor();
  } catch {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) report(micError('start-failed'));
    });
    return function stopFailed() {
      cancelled = true;
    };
  }

  let stopped = false;
  let finished = false;
  let delivered = false;
  let stopMeter;
  let lastText = '';
  if (rec.duplex) rec.dictating = true;
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  const detach = () => {
    stopMeter?.();
    cancelSetup(rec);
    rec.onstart = null;
    rec.onresult = null;
    rec.onstatus = null;
    rec.onwarning = null;
    rec.onerror = null;
    rec.onend = null;
  };
  const release = () => {
    if (activeDictateStop === stop) activeDictateStop = null;
  };
  const fail = (code) => {
    if (stopped || finished) return;
    finished = true;
    detach();
    release();
    report(micError(code));
  };

  rec.onwarning = code => onWarning?.(micErrorMessage(code));
  rec.onstatus = label => {
    if (finished || stopped) return;
    if (!rec.duplex) stopMeter?.();
    onStatus(rec.duplex && label && !rec.closing ? 'Still listening' : label || 'Listening');
  };
  rec.onstart = () => {
    if (finished || stopped) return;
    stopMeter = startMeter(meter,undefined,recognition && rec);
    onStatus('Listening');
  };
  rec.onresult = (event) => {
    if (stopped || finished) return;
    const results = event?.results;
    if (!results) return;
    let text = '';
    let gotFinal = false;
    let interim = '';
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (!result) continue;
      const alt = result[0] ?? result;
      if (alt && typeof alt.transcript === 'string') {
        if (!result.isFinal) {
          interim += alt.transcript;
          continue;
        }
        text += alt.transcript;
        gotFinal = true;
      }
    }
    const clean = trimCommand(text);
    if (interim) {
      preview?.(trimCommand(text + interim));
      if (preview) return;
    }
    if (gotFinal && clean && (rec.duplex || clean !== lastText)) {
      lastText = rec.duplex && lastText ? `${lastText} ${clean}` : clean;
      delivered = true;
      if (typeof onText === 'function') onText(lastText, clean);
    }
  };
  rec.onerror = (event) => {
    if (stopped || finished) return;
    const code = event?.error || 'unknown';
    if (code === 'aborted') return;
    fail(code === 'no-speech' ? 'no-speech' : code);
  };
  rec.onend = () => {
    if (stopped || finished) return;
    finished = true;
    detach();
    release();
    if (!delivered) report(micError('no-speech'));
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    detach();
    try {
      rec.abort();
    } catch {
      /* ignore */
    }
    release();
  }

  activeDictateStop = stop;
  if (rec.duplex) stop.finish = () => {
    stopMeter?.();
    return rec.finish();
  };
  try {
    startRecognition(rec, () => !stopped && !finished, onStatus, fail, retry);
  } catch {
    activeDictateStop = null;
    detach();
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) report(micError('start-failed'));
    });
    return function stopFailed() {
      cancelled = true;
    };
  }
  return stop;
}

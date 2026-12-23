const DEFAULT_LANGUAGE = 'en-US';
const SPEED_MIN = 0.6;
const SPEED_MAX = 1.6;
const SPEECH_START_TIMEOUT_MS = 2000;
const SPEECH_END_BASE_MS = 2500;
const FALLBACK_STALL_MS = 8000;
const LONG_SPEECH_TIMEOUT_MS = 32000;
const SPEECH_SEGMENT_LIMIT = 220;
const PROGRESS_INTERVAL_MS = 200;
const TRANSPORT_TIMEOUT_MS = 8000;
const PLAYBACK_RATE_MIN = 0.5;
const PLAYBACK_RATE_MAX = 2;

function getSynthesis() {
  const synth = globalThis.speechSynthesis;
  if (!synth || typeof synth.speak !== 'function') return null;
  if (typeof globalThis.SpeechSynthesisUtterance !== 'function') return null;
  return synth;
}

function getAudioContextCtor() {
  const g = globalThis;
  if (typeof g.AudioContext === 'function') return g.AudioContext;
  if (typeof g.webkitAudioContext === 'function') return g.webkitAudioContext;
  return null;
}

function readSpeechToken() {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage || typeof storage.getItem !== 'function') return '';
    return String(storage.getItem('marvin-token') || '');
  } catch {
    return '';
  }
}

function segmentText(text, limit = SPEECH_SEGMENT_LIMIT) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return value ? [value] : [];
  const out = [];
  let rest = value;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = -1;
    for (const mark of ['. ', '! ', '? ', '; ', '\n']) {
      const index = window.lastIndexOf(mark);
      if (index > cut) cut = index + (mark.length > 1 ? 1 : 0);
    }
    if (cut < limit * 0.4) cut = rest.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function decodeAudioData(ctx, data) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const bad = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    try {
      const result = ctx.decodeAudioData(data, ok, bad);
      if (result && typeof result.then === 'function') result.then(ok, bad);
    } catch (error) {
      bad(error);
    }
  });
}

function normalizeSpeed(speed) {
  const value = Number(speed);
  if (!Number.isFinite(value)) return 1;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, value));
}

function normalizePlaybackRate(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(PLAYBACK_RATE_MAX, Math.max(PLAYBACK_RATE_MIN, value));
}

function pickVoice(voices, wanted, language, requireMatch) {
  if (!Array.isArray(voices) || voices.length === 0) return undefined;
  const lang = String(language || DEFAULT_LANGUAGE).toLowerCase();
  const base = lang.split('-')[0];
  const matches = voices.filter((voice) => {
    if (!voice || typeof voice.lang !== 'string' || retiredVoice(voice)) return false;
    const own = voice.lang.toLowerCase();
    return own === lang || (base !== '' && own.split('-')[0] === base);
  });
  if (wanted) {
    const exact = matches.find(voice => voice.voiceURI === wanted) || matches.find(voice => voice.name === wanted);
    if (exact || requireMatch) return exact;
  }
  if (matches.length === 0) return undefined;
  return matches.find((voice) => voice.default) || matches.find((voice) => voice.localService) || matches[0];
}

function availableVoices(synth) {
  try {
    return typeof synth?.getVoices === 'function' ? synth.getVoices() || [] : [];
  } catch {
    return [];
  }
}

export function retiredVoice(voice) {
  return /zosia/i.test(`${voice?.name} ${voice?.voiceURI}`);
}

export function polishVoice(id) {
  return !id || /zosia/i.test(id) ? 'ivona:jacek' : id;
}

export function findJacekVoice(voices) {
  if (!Array.isArray(voices)) return undefined;
  return voices.find((voice) => {
    if (!voice || retiredVoice(voice) || voice.localService !== true || typeof voice.lang !== 'string') return false;
    const lang = voice.lang.toLowerCase();
    if (lang.split('-')[0] !== 'pl') return false;
    return /jacek/i.test(String(voice.name ?? ''));
  });
}

function voiceNotice(response, language, allowOtherVoices) {
  const headers = response.headers;
  const get = name => typeof headers?.get === 'function'
    ? headers.get(name) ?? headers.get(name.toLowerCase())
    : Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const engine = get('X-Marvin-Voice')?.trim().toLowerCase();
  if (language === 'pl-PL' && engine !== 'ivona:jacek' && !(allowOtherVoices && engine === 'polly:jacek')) {
    throw new Error('Unexpected Polish voice');
  }
  if (engine !== 'system') return '';
  const name = get('X-Marvin-Voice-Name')?.trim();
  if (retiredVoice({ name })) throw new Error('Retired voice');
  return name ? `System voice: ${name}` : 'Using the system voice';
}

export function createVoicePlayer(info, { speech, isHidden, onStart, onEnd, onError, onHidden, onProgress, allowOtherVoices = false }) {
  const language = allowOtherVoices ? info.language || DEFAULT_LANGUAGE : 'pl-PL';
  const speed = normalizeSpeed(info.speed);
  const id = allowOtherVoices && typeof info.voice === 'string' ? info.voice.trim() : '';
  const wantedVoice = language === 'pl-PL' ? polishVoice(id) : id;
  const jacekVoice = language === 'pl-PL' && wantedVoice === 'ivona:jacek';
  let ended = false;
  let playback = null;
  let reportRate = 1;
  let audioCtx = null;

  function ensureAudioContext() {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      if (!audioCtx || audioCtx.state === 'closed') audioCtx = new Ctor();
      if (typeof audioCtx.resume === 'function' && audioCtx.state !== 'running') {
        const resumed = audioCtx.resume();
        if (resumed && typeof resumed.catch === 'function') resumed.catch(() => {});
      }
      return audioCtx;
    } catch {
      return null;
    }
  }

  function closeAudioContext() {
    const ctx = audioCtx;
    audioCtx = null;
    if (ctx && typeof ctx.close === 'function') {
      try {
        const closed = ctx.close();
        if (closed && typeof closed.catch === 'function') closed.catch(() => {});
      } catch {
        /* ignore */
      }
    }
  }

  function cancelSynth() {
    const synth = globalThis.speechSynthesis;
    if (synth && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  function resumeSynth(synth) {
    if (!synth || typeof synth.resume !== 'function') return;
    if (!synth.paused && synth.state !== 'paused') return;
    try {
      const resumed = synth.resume();
      if (resumed && typeof resumed.catch === 'function') resumed.catch(() => {});
    } catch {
      /* ignore */
    }
  }

  function detachUtterance(utterance) {
    if (!utterance) return;
    utterance.onstart = null;
    utterance.onend = null;
    utterance.onerror = null;
  }

  function clearPlaybackTimer(p, name) {
    if (p.timers[name] == null) return;
    clearTimeout(p.timers[name]);
    p.timers[name] = null;
  }

  function clearPlaybackTimers(p) {
    for (const name of Object.keys(p.timers)) clearPlaybackTimer(p, name);
  }

  function setPlaybackTimer(p, name, fn, ms) {
    clearPlaybackTimer(p, name);
    p.timers[name] = setTimeout(() => {
      p.timers[name] = null;
      fn();
    }, ms);
  }

  function cleanupPlayback() {
    const p = playback;
    playback = null;
    if (!p) return;
    clearPlaybackTimers(p);
    if (p.utterance) {
      detachUtterance(p.utterance);
      p.utterance = null;
    }
    detachSource(p);
    if (p.controller) {
      const pending = p.controller;
      p.controller = null;
      try {
        pending.abort();
      } catch {
        /* ignore */
      }
    }
  }

  function detachSource(p) {
    const source = p.source;
    if (!source) return;
    p.source = null;
    source.onended = null;
    try { source.stop?.(); } catch {}
    try { source.disconnect?.(); } catch {}
  }

  function attachSource(p, ctx, buffer) {
    const source = ctx.createBufferSource();
    p.source = source;
    source.buffer = buffer;
    source.connect?.(ctx.destination);
    source.onended = () => {
      if (p.source === source) finishPlayback(p);
    };
    return source;
  }

  function cancelSpeech() {
    cleanupPlayback();
    cancelSynth();
  }

  function requestSpeech(p, abortSignal) {
    const body = p.preview
      ? { language, voice: wantedVoice, speed }
      : { botId: info.id, jobId: p.jobId ?? null };
    if (!p.preview && typeof speech === 'function') {
      return Promise.resolve(speech(body, { signal: abortSignal, botId: info.id, jobId: body.jobId }));
    }
    const fetchFn = globalThis.fetch;
    if (typeof fetchFn !== 'function') return Promise.reject(new Error('Speech audio is not available'));
    const headers = { 'Content-Type': 'application/json' };
    const token = readSpeechToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetchFn(p.preview ? '/api/speech/preview' : '/api/speech', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abortSignal,
    });
  }

  function finishPlayback(p) {
    if (playback !== p) return;
    cleanupPlayback();
    onEnd();
  }

  function failPlayback(p, allowFallback) {
    if (playback !== p) return;
    if (allowFallback && !p.started) {
      clearPlaybackTimers(p);
      detachUtterance(p.utterance);
      p.utterance = null;
      cancelSynth();
      startFallback(p);
      return;
    }
    cancelSpeech();
    onError(jacekVoice ? 'Jacek is unavailable.' : 'Voice playback failed.');
  }

  function playbackElapsed(p) {
    const delta = p.actualPaused ? 0 : Math.max(0, p.ctx.currentTime - p.clockAt) || 0;
    return Math.min(p.duration, p.position + delta * p.rate);
  }

  function reportProgress(p) {
    if (playback !== p || !p.started || !onProgress) return;
    const elapsed = playbackElapsed(p);
    onProgress({ elapsed, duration: p.duration, speed: p.rate, paused: p.actualPaused });
    if (playback === p && !p.actualPaused && elapsed < p.duration) {
      setPlaybackTimer(p, 'progress', () => reportProgress(p), PROGRESS_INTERVAL_MS);
    }
  }

  function armEndWatchdog(p) {
    if (playback !== p || !p.progress || p.actualPaused) return;
    let ms = SPEECH_END_BASE_MS * 3;
    if (p.duration > 0) {
      const remaining = p.duration - playbackElapsed(p);
      ms = Math.max(SPEECH_END_BASE_MS, (remaining * 1000) / p.rate + 1500);
    }
    setPlaybackTimer(p, 'end', () => {
      if (playback === p && !p.actualPaused) failPlayback(p, false);
    }, ms);
  }

  async function pumpTransport(p) {
    if (p.transportBusy || p.desiredPaused === p.actualPaused) return;
    const { ctx, desiredPaused: pause } = p;
    p.transportBusy = true;
    clearPlaybackTimer(p, 'end');
    setPlaybackTimer(p, 'transport', () => failPlayback(p, false), TRANSPORT_TIMEOUT_MS);
    try {
      if (pause) await ctx.suspend();
      else await ctx.resume();
      if (playback !== p) {
        // A late suspend also affects a replay using the same AudioContext.
        if (pause && ctx === audioCtx && !ended && !playback?.desiredPaused && ctx.state === 'suspended') await ctx.resume();
        return;
      }
      if (!pause && ctx.state === 'suspended') return failPlayback(p, false);
      p.position = playbackElapsed(p);
      p.clockAt = ctx.currentTime;
      p.actualPaused = pause;
    } catch {
      if (playback !== p) return;
      if (!pause) return failPlayback(p, false);
      p.desiredPaused = false;
    } finally {
      clearPlaybackTimer(p, 'transport');
      p.transportBusy = false;
    }
    if (p.desiredPaused !== p.actualPaused) return pumpTransport(p);
    if (p.actualPaused) clearPlaybackTimer(p, 'progress');
    else armEndWatchdog(p);
    reportProgress(p);
  }

  function setPaused(p, want) {
    if (playback !== p || !p.progress || !p.source || !p.ctx || !p.started) return false;
    if (p.desiredPaused === want) return false;
    p.desiredPaused = want;
    if (want) clearPlaybackTimer(p, 'end');
    pumpTransport(p);
    return true;
  }

  function setSpeed(rate) {
    const p = playback;
    const next = normalizePlaybackRate(rate);
    if (!p) {
      reportRate = next;
      return true;
    }
    if (!p.progress || !p.source || !p.ctx || !p.started) return false;
    if (next === p.rate) return false;
    p.position = playbackElapsed(p);
    p.clockAt = p.ctx.currentTime;
    p.rate = next;
    reportRate = next;
    p.source.playbackRate.value = next;
    if (!p.desiredPaused) armEndWatchdog(p);
    reportProgress(p);
    return true;
  }

  function seek(seconds) {
    const p = playback;
    if (!p?.progress || !p.source?.buffer || !p.started || !p.duration || !Number.isFinite(seconds)) return false;
    if (seconds >= p.duration) {
      finishPlayback(p);
      return true;
    }
    const buffer = p.source.buffer;
    detachSource(p);
    try {
      const source = attachSource(p, p.ctx, buffer);
      source.playbackRate.value = p.rate;
      p.position = Math.max(0, seconds);
      p.clockAt = p.ctx.currentTime;
      source.start(0, p.position);
    } catch {
      failPlayback(p, false);
      return false;
    }
    if (!p.desiredPaused) armEndWatchdog(p);
    reportProgress(p);
    return true;
  }

  function startFallback(p) {
    if (playback !== p) return;
    const ctx = audioCtx || ensureAudioContext();
    if (!ctx || (wantedVoice && !jacekVoice && (language === 'pl-PL' || p.preview))) {
      failPlayback(p, false);
      return;
    }
    const controller = new AbortController();
    p.controller = controller;
    const isStale = () => playback !== p;
    const stall = () => failPlayback(p, false);
    setPlaybackTimer(p, 'stall', stall, jacekVoice && !p.preview ? LONG_SPEECH_TIMEOUT_MS : FALLBACK_STALL_MS);
    (async () => {
      try {
        const response = await requestSpeech(p, controller.signal);
        if (isStale()) {
          try {
            response?.body?.cancel?.();
          } catch {
            /* ignore */
          }
          return;
        }
        if (!response || !response.ok) throw new Error('Speech request failed');
        const notice = voiceNotice(response, language, allowOtherVoices);
        setPlaybackTimer(p, 'stall', stall, FALLBACK_STALL_MS);
        const data = await response.arrayBuffer();
        if (isStale()) return;
        const decoded = await decodeAudioData(ctx, data);
        if (isStale()) return;
        if (isHidden()) {
          onHidden();
          return;
        }
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          try {
            await ctx.resume();
          } catch {
            /* checked below */
          }
          if (isStale()) return;
        }
        clearPlaybackTimer(p, 'stall');
        if (ctx.state === 'suspended') throw new Error('Audio playback is blocked');
        if (isHidden()) {
          onHidden();
          return;
        }
        const source = attachSource(p, ctx, decoded);
        const duration = Number(decoded?.duration);
        const validDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
        if (p.progress) {
          p.ctx = ctx;
          p.duration = validDuration;
          p.rate = reportRate;
          source.playbackRate.value = reportRate;
          p.position = 0;
          const clock = Number(ctx.currentTime);
          p.clockAt = Number.isFinite(clock) ? clock : 0;
          p.actualPaused = false;
          p.desiredPaused = false;
          p.transportBusy = false;
        } else {
          const endMs = validDuration > 0 ? Math.max(SPEECH_END_BASE_MS, validDuration * 1000 + 1500) : SPEECH_END_BASE_MS * 3;
          setPlaybackTimer(p, 'end', stall, endMs);
        }
        if (!p.progress) p.clockAt = ctx.currentTime;
        source.start(0);
        if (isStale()) return;
        p.started = true;
        onStart(notice);
        if (p.progress) {
          armEndWatchdog(p);
          if (validDuration > 0) reportProgress(p);
        }
      } catch {
        failPlayback(p, false);
      }
    })();
  }

  function startWebSpeech(p) {
    const synth = getSynthesis();
    const voices = availableVoices(synth);
    const requireMatch = language === 'pl-PL' || p.preview;
    const voice = jacekVoice ? findJacekVoice(voices) : pickVoice(voices, wantedVoice, language, requireMatch);
    if (!synth || (requireMatch && wantedVoice && !voice)) {
      startFallback(p);
      return;
    }
    p.segments = segmentText(p.text);
    const speakSegment = (index) => {
      if (playback !== p) return;
      if (isHidden()) {
        onHidden();
        return;
      }
      if (index >= p.segments.length) {
        finishPlayback(p);
        return;
      }
      p.segmentStarted = false;
      let utterance;
      try {
        utterance = new globalThis.SpeechSynthesisUtterance(p.segments[index]);
        utterance.lang = language;
        utterance.rate = speed;
        if (voice) utterance.voice = voice;
      } catch {
        failPlayback(p, true);
        return;
      }
      p.utterance = utterance;
      const isStale = () => playback !== p || p.utterance !== utterance;
      setPlaybackTimer(p, 'start', () => {
        if (!isStale()) failPlayback(p, true);
      }, SPEECH_START_TIMEOUT_MS);
      utterance.onstart = () => {
        if (isStale()) return;
        clearPlaybackTimer(p, 'start');
        p.segmentStarted = true;
        p.started = true;
        onStart('');
        const endMs = Math.max(
          SPEECH_END_BASE_MS,
          Math.round((p.segments[index].length * 80) / speed) + SPEECH_END_BASE_MS,
        );
        setPlaybackTimer(p, 'end', () => {
          if (!isStale()) failPlayback(p, false);
        }, endMs);
      };
      utterance.onend = () => {
        if (isStale()) return;
        clearPlaybackTimer(p, 'start');
        clearPlaybackTimer(p, 'end');
        detachUtterance(utterance);
        p.utterance = null;
        if (!p.segmentStarted) {
          failPlayback(p, true);
          return;
        }
        speakSegment(index + 1);
      };
      utterance.onerror = () => {
        if (!isStale()) failPlayback(p, true);
      };
      try {
        resumeSynth(synth);
        synth.speak(utterance);
      } catch {
        if (!isStale()) failPlayback(p, true);
      }
    };
    speakSegment(0);
  }

  function play(text, jobId, preview = false, progress = false) {
    if (ended) return;
    cancelSpeech();
    playback = { text, jobId, preview, timers: {}, started: false, progress };
    if (allowOtherVoices) startWebSpeech(playback);
    else startFallback(playback);
  }

  function preview() {
    ensureAudioContext();
    const text = language === 'pl-PL' ? 'Dobry wieczór. Chciałbym zamówić pizzę.' : 'Hello. This is how I sound at this speed.';
    play(text, null, true);
  }

  function pause() {
    const p = playback;
    return Boolean(p && setPaused(p, true));
  }

  function resume() {
    const p = playback;
    return Boolean(p && setPaused(p, false));
  }

  function close() {
    ended = true;
    if (playback) cancelSpeech();
    closeAudioContext();
  }

  function monitor(rec) {
    if (playback?.started && playback.source && !playback.progress) {
      rec?.monitorPlayback?.(playback.source.buffer, audioCtx, playback.clockAt);
    }
  }

  return { play, preview, prepare: ensureAudioContext, monitor, pause, resume, seek, setSpeed, stop: cancelSpeech, close };
}

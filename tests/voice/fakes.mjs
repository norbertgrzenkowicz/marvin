// Fake Web Speech API surfaces for tests. Install before importing/calling the module.
export const VOICES = [
  { name: 'Samantha', lang: 'en-US', voiceURI: 'Samantha', default: true, localService: true },
  { name: 'Daniel', lang: 'en-GB', voiceURI: 'Daniel', default: false, localService: true },
  { name: 'Jan', lang: 'pl-PL', voiceURI: 'Jan', default: false, localService: true },
];

export function installSpeech({ recognition = true, synthesis = true, voices = VOICES } = {}) {
  const state = {
    recognitions: [],
    utterances: [],
    cancelCount: 0,
    resumeCount: 0,
    synthListeners: 0,
    synthSpeakError: null,
  };

  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.rate = 1;
      this.voice = null;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
    begin() {
      this.onstart?.({ type: 'start' });
    }
    start() {
      this.begin();
    }
    finish() {
      this.onend?.({ type: 'end' });
    }
    fail(error = 'synthesis-failed') {
      this.onerror?.({ error });
    }
  }

  class FakeRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.started = false;
      this.aborted = false;
      this.stopped = false;
      this.onstart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      state.recognitions.push(this);
    }
    start() {
      if (this.started) throw new Error('InvalidStateError');
      this.started = true;
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.aborted = true;
    }
    begin() {
      this.onstart?.({});
    }
    result(items) {
      const results = items.map(([transcript, isFinal]) => {
        const alt = { transcript, confidence: 0.9 };
        const result = { 0: alt, isFinal: Boolean(isFinal), length: 1 };
        return result;
      });
      results.item = (index) => results[index];
      this.onresult?.({ resultIndex: 0, results });
    }
    error(code) {
      this.onerror?.({ error: code });
    }
    end() {
      this.onend?.({});
    }
  }

  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices() {
      return voices;
    },
    speak(utterance) {
      if (state.synthSpeakError) throw state.synthSpeakError;
      state.utterances.push(utterance);
      this.speaking = true;
      return undefined;
    },
    cancel() {
      state.cancelCount++;
      this.speaking = false;
    },
    pause() {},
    resume() {
      state.resumeCount++;
      this.paused = false;
    },
    addEventListener(type, fn, opts) {
      if (type === 'voiceschanged') state.synthListeners++;
      opts?.signal?.addEventListener('abort', () => {
        if (type === 'voiceschanged') state.synthListeners--;
      });
    },
    removeEventListener() {},
  };

  if (recognition) {
    globalThis.SpeechRecognition = FakeRecognition;
    delete globalThis.webkitSpeechRecognition;
  } else {
    delete globalThis.SpeechRecognition;
    delete globalThis.webkitSpeechRecognition;
  }
  if (synthesis) {
    globalThis.SpeechSynthesisUtterance = FakeUtterance;
    globalThis.speechSynthesis = synth;
  } else {
    delete globalThis.SpeechSynthesisUtterance;
    delete globalThis.speechSynthesis;
  }
  state.synth = synth;
  state.synthSupported = synthesis;

  return state;
}

export function uninstallSpeech() {
  delete globalThis.SpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  delete globalThis.SpeechSynthesisUtterance;
  delete globalThis.speechSynthesis;
}

export function installAudio({ blocked = false, resumePending = false, duration = 1 } = {}) {
  const state = { contexts: [], decoded: [], sources: [], blocked, resumePending };
  class FakeAudioContext {
    constructor() {
      this.currentTime = 0;
      this.state = blocked || resumePending ? 'suspended' : 'running';
      this.resumeCount = 0;
      this.closed = false;
      this.destination = { name: 'destination' };
      state.contexts.push(this);
    }
    resume() {
      this.resumeCount++;
      if (resumePending) return new Promise(() => {});
      if (!blocked) this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.closed = true;
      this.state = 'closed';
      return Promise.resolve();
    }
    decodeAudioData(data) {
      state.decoded.push(data);
      return Promise.resolve({ duration, data });
    }
    createBufferSource() {
      const source = {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        started: false,
        stopped: false,
        connected: null,
        connect(node) {
          this.connected = node;
        },
        disconnect() {},
        start(...args) {
          this.started = true;
          this.startArgs = args;
        },
        stop() {
          this.stopped = true;
        },
      };
      state.sources.push(source);
      return source;
    }
  }
  globalThis.AudioContext = FakeAudioContext;
  delete globalThis.webkitAudioContext;
  return state;
}

export function uninstallAudio() {
  delete globalThis.AudioContext;
  delete globalThis.webkitAudioContext;
}

export function installMatchMedia(reduced = false) {
  globalThis.matchMedia = (query) => ({
    matches: query.includes('prefers-reduced-motion') ? reduced : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
}

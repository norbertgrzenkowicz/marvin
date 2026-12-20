const installs = new Map();
const pendingChecks = new WeakMap();

function pending(key) {
  try { return globalThis.localStorage?.getItem(key) != null; }
  catch { return false; }
}

function remember(key, pending) {
  try {
    if (pending) globalThis.localStorage?.setItem(key, 'pending');
    else globalThis.localStorage?.removeItem(key);
  } catch {
    // Private windows can deny storage. In-flight installs are still shared.
  }
}

async function install(Ctor, options, key) {
  remember(key, true);
  try {
    const result = Ctor.install(options);
    installs.set(key, result);
    return await result;
  } finally {
    remember(key, false);
    installs.delete(key);
  }
}

export function cancelSetup(rec) {
  pendingChecks.get(rec)?.abort();
}

function waitForCheck(signal) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, 5000);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish);
  });
}

async function prepare(rec, current, status, retry, signal) {
  const Ctor = rec.constructor;
  const options = { langs: [rec.lang], processLocally: true };
  const key = `marvin-speech-setup:${rec.lang}`;
  const language = rec.lang === 'pl-PL' ? 'Polish' : 'English';
  // Some Chromium builds expose the local API without a service and crash on a local probe.
  if (await Ctor.available({ ...options, processLocally: false }) === 'available') return true;
  if (!current()) return false;
  const local = await Ctor.available(options);
  if (!current()) return false;
  if (local === 'available') {
    remember(key, false);
    rec.processLocally = true;
    return true;
  }
  if (local === 'unavailable') return false;
  if (local === 'downloading') remember(key, true);
  rec.processLocally = true;
  status(`Setting up ${language} input`);
  if (installs.has(key)) return installs.get(key);
  const setup = async () => {
    if (!current()) return false;
    const state = await Ctor.available(options);
    if (!current()) return false;
    if (state === 'available') {
      remember(key, false);
      return true;
    }
    if (installs.has(key)) return installs.get(key);
    // Firefox 161 reports "downloadable" even while another session is writing the same file.
    if (state === 'downloading' || (state === 'downloadable' && !retry && pending(key))) {
      remember(key, true);
      status(`Waiting for ${language} input`, state === 'downloadable');
      return state;
    }
    if (state !== 'downloadable') return false;
    return install(Ctor, options, key);
  };
  const locks = globalThis.navigator?.locks;
  let waiting = locks ? await locks.request(key, { signal }, setup) : await setup();
  if (typeof waiting !== 'string') return waiting;
  while (current()) {
    await waitForCheck(signal);
    if (!current()) return false;
    const state = await Ctor.available(options);
    if (!current()) return false;
    if (state === 'available') {
      remember(key, false);
      return true;
    }
    if (state !== 'downloading' && state !== 'downloadable') return false;
    if (state !== waiting) {
      waiting = state;
      status(`Waiting for ${language} input`, state === 'downloadable');
    }
  }
  return false;
}

export function startRecognition(rec, current, status, fail, retry = false) {
  const Ctor = rec.constructor;
  if (typeof Ctor.available !== 'function' || typeof Ctor.install !== 'function') {
    rec.start();
    return;
  }
  status('Preparing microphone');
  const check = new AbortController();
  pendingChecks.set(rec, check);
  prepare(rec, current, status, retry, check.signal).finally(() => pendingChecks.delete(rec)).then(ready => {
    if (!current()) return;
    if (!ready) return fail('setup-failed');
    status('Starting microphone');
    try { rec.start(); }
    catch { fail('start-failed'); }
  }, () => {
    if (current()) fail('setup-failed');
  });
}

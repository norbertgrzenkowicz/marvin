import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom, makeEvent } from '../graph/dom.mjs';
import { installAudio, uninstallAudio, installSpeech, uninstallSpeech } from './fakes.mjs';

const BOT = {
  id: 'marvin',
  name: 'Marvin',
  color: '#ff8766',
  role: 'owner',
  language: 'en-US',
  voice: '',
  speed: 1,
  provider: 'local',
  notify: false,
};

const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = () => ({
  bots:[BOT], tools:[{name:'screen_info', computer:true}], messages:[],
  jobs:[], flows:[], routines:[], memories:[], skills:[],
});

async function until(predicate, label = 'condition') {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let instance = 0;

function patchDialogs(doc) {
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = create(tag);
    node.hidePopover ??= () => {};
    node.showPopover ??= () => {};
    if (String(tag).toLowerCase() !== 'dialog') return node;
    Object.defineProperty(node, 'open', {
      configurable: true,
      get() { return this.hasAttribute('open'); },
      set(value) {
        if (value) this.setAttribute('open', '');
        else this.removeAttribute('open');
      },
    });
    node.showModal = function showModal() {
      this.setAttribute('open', '');
      doc._modal = this;
    };
    node.close = function close(value) {
      if (!this.hasAttribute('open')) return;
      this.returnValue = value ?? this.returnValue;
      this.removeAttribute('open');
      if (doc._modal === this) doc._modal = null;
      this.dispatchEvent(makeEvent('close', { bubbles: false, cancelable: false }));
    };
    return node;
  };
}

async function openApp(t, { state, storage = {}, onRequest }) {
  const errors = [];
  t.mock.method(console, 'error', err => errors.push(err.message));
  installSpeech({ recognition: false, synthesis: false });
  const doc = installDom();
  patchDialogs(doc);
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  doc.body.append(doc.createElement('main'));
  for (const match of html.matchAll(/<(\w+)\b([^>]*)>/g)) {
    const attrs = match[2];
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (!id) continue;
    const node = doc.createElement(match[1]);
    node.id = id;
    const testid = /\bdata-testid="([^"]+)"/.exec(attrs)?.[1];
    if (testid) node.setAttribute('data-testid', testid);
    doc.body.append(node);
  }
  doc.getElementById('chat-search').append(doc.createElement('button'));
  const connection = { online: true };
  const posts = [];
  let events;
  Object.defineProperty(storage, 'getItem', { value: () => null, configurable: true });
  Object.assign(globalThis, {
    window: globalThis,
    matchMedia: () => ({ matches: false }),
    sessionStorage: storage,
    EventSource: class { constructor() { events = this; } },
    fetch: async (path, init = {}) => {
      if (path === '/api/state') {
        if (!connection.online) throw Error('Disconnected');
        return Response.json(state);
      }
      if (path === '/api/speech') {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'Content-Type': 'audio/wav', 'X-Marvin-Voice': 'ivona:jacek' },
        });
      }
      if (path.startsWith('/api/history?')) return Response.json([]);
      const body = init.body ? JSON.parse(init.body) : null;
      posts.push({ path, body });
      if (onRequest) return onRequest(path, body, state);
      return Response.json({ id: body?.id });
    },
  });
  await import(`../../web/app.js?app=${++instance}`);
  await tick();
  const get = (id) => doc.querySelector(`[data-testid="${id}"]`);
  const app = {
    doc,
    get,
    state,
    posts,
    connection,
    storage,
    refresh: () => events.onmessage(),
  };
  t.after(async () => {
    app.get('hang-up')?.click();
    connection.online = true;
    await app.refresh();
    assert.deepEqual(errors.filter(message => message !== 'Disconnected'), []);
  });
  return app;
}

function buttonWithLabel(doc, label) {
  return [...doc.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === label);
}

function submitVoice(app, text) {
  const dialog = app.get('voice-call');
  app.get('voice-input').value = text;
  dialog.querySelector('form').dispatchEvent(makeEvent('submit'));
}

const audioFixture = (t) => {
  const audio = installAudio({ duration: 12 });
  t.after(() => {
    uninstallAudio();
    uninstallSpeech();
  });
  return audio;
};

test('leaving Computer mode while a stored report is docked binds Talk to the voice channel', async (t) => {
  audioFixture(t);
  const state = snapshot();
  state.messages.push({
    id: 'report-1', botId: 'marvin', jobId: 'job-report', channel: 'call',
    role: 'assistant', at: 1, text: 'Report ready.',
  });
  const app = await openApp(t, { state });
  app.doc.getElementById('actions').click();
  const computer = [...app.doc.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Computer mode');
  assert.ok(computer);
  computer.click();
  const play = [...app.doc.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Play report');
  assert.ok(play);
  play.click();
  await tick();
  assert.ok(app.get('voice-call'));
  const leave = buttonWithLabel(app.doc, 'Leave computer mode');
  assert.ok(leave);
  leave.click();
  const talk = buttonWithLabel(app.doc, 'Talk · Unmute microphone');
  assert.ok(talk, 'docked report remains available to enter the conversation');
  talk.click();
  submitVoice(app, 'voice after leaving computer mode');
  await until(() => app.posts.some((post) => post.path === '/api/message'), 'voice message');
  assert.equal(app.posts.find((post) => post.path === '/api/message').body.channel, 'voice');
  app.get('hang-up').click();
});

test('a stored computer voice retry asks for consent after leaving Computer mode', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const storage = {};
  let attempts = 0;
  const app = await openApp(t, {
    state,
    storage,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      attempts += 1;
      if (attempts === 1) {
        state.jobs.push({ id: body.id, botId: body.botId, text: body.text, channel: body.channel, status: 'running' });
        app.connection.online = false;
        throw Error('lost receipt');
      }
      return Response.json({ id: body.id });
    },
  });
  app.doc.getElementById('actions').click();
  [...app.doc.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Computer mode').click();
  app.get('voice').click();
  submitVoice(app, '/tool screen_info {}');
  await until(() => app.get('voice-call')?.querySelector('[role="alert"]')?.hidden === false, 'voice alert');
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  const leave = buttonWithLabel(app.doc, 'Leave computer mode');
  assert.ok(leave);
  leave.click();
  const retry = recovery.querySelector('button');
  assert.ok(retry);
  retry.click();
  await tick();
  assert.equal(attempts, 1, 'no computer request before approval');
  const confirm = app.doc.getElementById('retry-computer');
  assert.ok(confirm, 'consent dialog opens');
  confirm.querySelector('[class="pill"]').click();
  await tick();
  assert.equal(attempts, 1, 'cancel keeps the retry unsent');
  assert.equal(recovery.hidden, false);

  recovery.querySelector('button').click();
  await tick();
  const second = app.doc.getElementById('retry-computer');
  assert.ok(second);
  second.querySelector('[class="solid"]').click();
  await until(() => attempts === 2, 'approved retry');
  assert.equal(app.posts.filter((post) => post.path === '/api/message')[1].body.channel, 'computer');
  app.connection.online = true;
  await app.refresh();
});

test('a late successful send retires a voice draft handed off before ID assignment', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const app = await openApp(t, {state});
  app.get('voice').click();
  submitVoice(app, '/remember city=Oslo');
  app.get('hang-up').click();
  await until(() => app.posts.some(post => post.path === '/api/message'), 'message accepted');
  await app.refresh();
  assert.ok(app.get('voice-recovery').hidden, 'The same saved change must not be offered as a fresh send');
});

test('remote cancellation clears only its matching pending ID before the next chat send', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const storage = {};
  let cancelledId = null;
  let first = true;
  const app = await openApp(t, {
    state,
    storage,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      if (first) {
        first = false;
        cancelledId = body.id;
        state.jobs.push({ id: body.id, botId: body.botId, text: body.text, channel: body.channel, status: 'running' });
        app.connection.online = false;
        throw Error('lost receipt');
      }
      return Response.json({ id: body.id });
    },
  });
  app.get('voice').click();
  const text = '/recall';
  submitVoice(app, text);
  await until(() => app.get('voice-call')?.querySelector('[role="alert"]')?.hidden === false, 'voice alert');
  assert.ok(Object.keys(storage).some((key) => key.startsWith('marvin-pending-')));
  assert.equal(state.jobs.find((job) => job.id === cancelledId).status, 'running');

  state.jobs.find((job) => job.id === cancelledId).status = 'cancelled';
  app.connection.online = true;
  await app.refresh();
  await tick();
  assert.equal(Object.keys(storage).filter((key) => key.startsWith('marvin-pending-')).length, 0, 'cancellation clears its pending ID');
  app.get('hang-up').click();

  const draft = app.doc.getElementById('draft');
  draft.value = text;
  app.doc.getElementById('compose').dispatchEvent(makeEvent('submit'));
  await until(() => app.posts.filter((post) => post.path === '/api/message').length === 2, 'next chat send');
  const messages = app.posts.filter((post) => post.path === '/api/message');
  assert.notEqual(messages[1].body.id, cancelledId);
  assert.equal(messages[1].body.channel, 'chat');
});

test('two queued rejected voice turns survive hang-up independently and send only on request', async (t) => {
  audioFixture(t);
  const state = snapshot();
  let rejected = 2;
  const app = await openApp(t, {
    state,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      if (rejected > 0) {
        rejected -= 1;
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      return Response.json({ id: body.id });
    },
  });
  app.get('voice').click();
  submitVoice(app, 'alpha');
  submitVoice(app, 'beta');
  await until(() => app.posts.filter((post) => post.path === '/api/message').length === 2, 'both rejected');
  await tick();
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /2 left/);
  assert.match(recovery.textContent, /alpha/);
  assert.equal(app.posts.filter((post) => post.path === '/api/message').length, 2, 'hang-up does not resend');

  const clickSend = async (expected) => {
    const button = [...recovery.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Send');
    assert.ok(button, 'Send action is visible');
    button.click();
    button.click();
    await until(() => app.posts.filter((post) => post.path === '/api/message').length === expected, `send ${expected}`);
    await tick();
    assert.equal(app.posts.filter((post) => post.path === '/api/message').length, expected, 'a double tap sends once');
  };
  await clickSend(3);
  assert.equal(app.posts.filter((post) => post.path === '/api/message')[2].body.text, 'alpha');
  assert.match(recovery.textContent, /beta/);
  await clickSend(4);
  assert.equal(app.posts.filter((post) => post.path === '/api/message')[3].body.text, 'beta');
});

test('a rejected identical voice turn gets a fresh ID without taking a later unconfirmed turn ID', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const storage = {};
  const posts = [];
  const app = await openApp(t, {
    state,
    storage,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      posts.push({ ...body });
      if (posts.length === 1) return Response.json({ error: 'Forbidden' }, { status: 403 });
      if (posts.length === 2) {
        app.connection.online = false;
        throw Error('lost receipt');
      }
      state.jobs.push({ id: body.id, botId: body.botId, text: body.text, channel: body.channel, status: 'running' });
      return Response.json({ id: body.id });
    },
  });
  app.get('voice').click();
  submitVoice(app, '/recall');
  submitVoice(app, '/recall');
  await until(() => app.posts.length === 2, 'both queued attempts');
  await until(() => app.get('voice-call')?.querySelector('[role="alert"]')?.hidden === false, 'voice alert');
  const pendingId = app.posts[1].body.id;
  assert.notEqual(pendingId, app.posts[0].body.id);
  assert.ok(Object.values(storage).some((raw) => raw.includes(pendingId)), 'the unconfirmed second ID is stored');
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /2 left/);

  app.connection.online = true;
  const send = [...recovery.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Send');
  assert.ok(send, 'the rejected turn offers Send');
  send.click();
  await until(() => app.posts.length === 3, 'fresh resend');
  await until(() => /Not confirmed/.test(recovery.textContent), 'remaining unconfirmed turn');
  const resent = app.posts[2].body;
  assert.notEqual(resent.id, pendingId, 'rejected turn must not adopt the other pending ID');
  assert.equal(resent.text, '/recall');
  assert.equal(resent.channel, 'voice');
  assert.equal(recovery.hidden, false, 'the later unconfirmed draft stays visible');
  assert.match(recovery.textContent, /\/recall/);
  const storedIds = Object.values(storage).flatMap((raw) => JSON.parse(raw).map((entry) => entry.id));
  assert.ok(storedIds.includes(pendingId));
  assert.equal(storedIds.includes(resent.id), false);

  const retry = [...recovery.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Retry');
  assert.ok(retry, 'the original unconfirmed turn offers Retry');
  retry.click();
  await until(() => app.posts.length === 4, 'original pending ID retry');
  assert.equal(app.posts[3].body.id, pendingId);
  assert.equal(app.posts[3].body.channel, 'voice');
  await until(() => recovery.hidden, 'recovery clears after confirmation');
  assert.equal(Object.keys(storage).filter((key) => key.startsWith('marvin-pending-')).length, 0);
});

test('a rejected Computer mode turn keeps its channel and consent beside an identical unconfirmed turn', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const storage = {};
  const app = await openApp(t, {
    state,
    storage,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      if (app.posts.length === 1) return Response.json({ error: 'Forbidden' }, { status: 403 });
      if (app.posts.length === 2) {
        app.connection.online = false;
        throw Error('lost receipt');
      }
      state.jobs.push({ id: body.id, botId: body.botId, text: body.text, channel: body.channel, status: 'running' });
      return Response.json({ id: body.id });
    },
  });
  app.doc.getElementById('actions').click();
  [...app.doc.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Computer mode').click();
  app.get('voice').click();
  submitVoice(app, '/tool screen_info {}');
  submitVoice(app, '/tool screen_info {}');
  await until(() => app.posts.length === 2, 'both computer attempts');
  await until(() => app.get('voice-call')?.querySelector('[role="alert"]')?.hidden === false, 'voice alert');
  const pendingId = app.posts[1].body.id;
  assert.notEqual(pendingId, app.posts[0].body.id);
  assert.deepEqual(app.posts.slice(0, 2).map((post) => post.body.channel), ['computer', 'computer']);
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  const leave = buttonWithLabel(app.doc, 'Leave computer mode');
  assert.ok(leave);
  leave.click();
  app.connection.online = true;

  [...recovery.querySelectorAll('button')].find((button) => /Computer mode/.test(button.textContent)).click();
  await tick();
  assert.equal(app.posts.length, 2, 'no computer request before approval');
  const cancel = app.doc.getElementById('retry-computer');
  assert.ok(cancel);
  cancel.querySelector('[class="pill"]').click();
  await tick();
  assert.equal(app.posts.length, 2);
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /2 left/);

  [...recovery.querySelectorAll('button')].find((button) => /Computer mode/.test(button.textContent)).click();
  await tick();
  app.doc.getElementById('retry-computer').querySelector('[class="solid"]').click();
  await until(() => app.posts.length === 3, 'approved resend');
  await until(() => /Not confirmed/.test(recovery.textContent), 'remaining unconfirmed turn');
  assert.notEqual(app.posts[2].body.id, pendingId);
  assert.equal(app.posts[2].body.channel, 'computer');
  assert.equal(recovery.hidden, false);
  const storedIds = Object.values(storage).flatMap((raw) => JSON.parse(raw).map((entry) => entry.id));
  assert.ok(storedIds.includes(pendingId));
  assert.equal(storedIds.includes(app.posts[2].body.id), false);

  const retry = [...recovery.querySelectorAll('button')].find((button) => /Retry in Computer mode/.test(button.textContent));
  assert.ok(retry);
  retry.click();
  await tick();
  app.doc.getElementById('retry-computer').querySelector('[class="solid"]').click();
  await until(() => app.posts.length === 4, 'original computer retry');
  assert.equal(app.posts[3].body.id, pendingId);
  assert.equal(app.posts[3].body.channel, 'computer');
  await until(() => recovery.hidden, 'recovery clears after confirmation');
});

test('a typed duplicate in a live call survives a late success for the original turn', async (t) => {
  audioFixture(t);
  const state = snapshot();
  const receipt = Promise.withResolvers();
  const posts = [];
  const app = await openApp(t, {
    state,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      posts.push({ ...body });
      if (posts.length === 1) await receipt.promise;
      return Response.json({ id: body.id });
    },
  });
  app.get('voice').click();
  submitVoice(app, '/help');
  await until(() => posts.length === 1, 'original /help posted');
  const originalId = posts[0].id;
  const input = app.get('voice-input');
  input.value = '/help';
  input.dispatchEvent(makeEvent('input', { bubbles: true }));
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /2 left/);

  receipt.resolve();
  await until(() => !/2 left/.test(recovery.textContent) && /Not sent/.test(recovery.textContent), 'typed draft remains');
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /\/help/);
  assert.equal(posts.length, 1, 'late receipt does not resend the typed draft');
  const send = [...recovery.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Send');
  assert.ok(send, 'the independent typed turn is offered as Send');
  send.click();
  await until(() => posts.length === 2, 'typed /help sent explicitly');
  assert.equal(posts[1].text, '/help');
  assert.equal(posts[1].channel, 'voice');
  assert.notEqual(posts[1].id, originalId, 'the typed turn is a fresh send, not a retry');
  await until(() => recovery.hidden, 'recovery clears after the explicit send');
});

test('a rejected Computer mode voice turn asks for consent after leaving the mode', async (t) => {
  audioFixture(t);
  const state = snapshot();
  let reject = true;
  const app = await openApp(t, {
    state,
    onRequest: async (path, body) => {
      if (path !== '/api/message') return Response.json({ id: body?.id });
      if (reject) {
        reject = false;
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      return Response.json({ id: body.id });
    },
  });
  app.doc.getElementById('actions').click();
  [...app.doc.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Computer mode').click();
  app.get('voice').click();
  submitVoice(app, '/tool screen_info {}');
  await until(() => app.get('voice-call')?.querySelector('[role="alert"]')?.hidden === false, 'rejected computer turn');
  app.get('hang-up').click();
  const recovery = app.get('voice-recovery');
  assert.equal(recovery.hidden, false);
  const leave = buttonWithLabel(app.doc, 'Leave computer mode');
  assert.ok(leave);
  leave.click();
  const send = [...recovery.querySelectorAll('button')].find((button) => /Computer mode/.test(button.textContent));
  assert.ok(send, 'recovery keeps the computer channel');
  send.click();
  await tick();
  assert.equal(app.posts.filter((post) => post.path === '/api/message').length, 1, 'nothing posted before approval');
  const confirm = app.doc.getElementById('retry-computer');
  assert.ok(confirm);
  confirm.querySelector('[class="pill"]').click();
  await tick();
  assert.equal(app.posts.filter((post) => post.path === '/api/message').length, 1);
  assert.equal(recovery.hidden, false);

  [...recovery.querySelectorAll('button')].find((button) => /Computer mode/.test(button.textContent)).click();
  await tick();
  app.doc.getElementById('retry-computer').querySelector('[class="solid"]').click();
  await until(() => app.posts.filter((post) => post.path === '/api/message').length === 2, 'approved resend');
  assert.equal(app.posts.filter((post) => post.path === '/api/message')[1].body.channel, 'computer');
  await app.refresh();
});

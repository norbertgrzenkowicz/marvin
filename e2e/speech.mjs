import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
const EXPECTED = 'ready: Yes', RECOGNITION = '/recall';
const answers = state => state.messages.filter(m => m.botId === 'marvin' && m.channel === 'voice' && m.role === 'assistant');
const jobs = state => state.jobs.filter(j => j.botId === 'marvin' && j.channel === 'voice' && j.text === RECOGNITION);

function install(noSpeech) {
  const p = window.__p = { speaks: [], recs: [], starts: [], aborts: [], audio: [], errors: [] };
  if (noSpeech) {
    delete globalThis.speechSynthesis;
    if ('speechSynthesis' in globalThis) Object.defineProperty(globalThis, 'speechSynthesis', { value: undefined, configurable: true });
  } else {
    const proto = Object.getPrototypeOf(speechSynthesis), speak = proto.speak;
    p.native = /\[native code\]/.test(Function.prototype.toString.call(speak));
    proto.speak = function (utterance) {
      p.speaks.push(utterance.voice?.voiceURI ?? 'default');
      throw new Error('Attempted device speech');
    };
  }
  const audioStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    p.audioContext = this.context;
    let peak = 0;
    for (let c = 0; c < this.buffer.numberOfChannels; c++)
      for (const sample of this.buffer.getChannelData(c)) peak = Math.max(peak, Math.abs(sample));
    const entry = p.audio[p.audio.length] = {
      at: performance.now(), peak, duration: this.buffer.duration, rate: this.buffer.sampleRate,
      state: this.context.state, activeBefore: p.audio.filter(a => a.ended == null).length, ended: null,
    };
    this.addEventListener('ended', () => { entry.ended = performance.now(); });
    return audioStart.apply(this, args);
  };
  class Recognition {
    constructor() { this.i = p.recs.length + 1; p.recs.push(this); }
    start() { this.started = true; p.starts.push({ i: this.i, at: performance.now() }); queueMicrotask(() => { if (!this.aborted && this.onstart) this.onstart({}); }); }
    abort() { this.aborted = true; p.aborts.push({ i: this.i, at: performance.now() }); }
    stop() { this.stopped = true; }
  }
  globalThis.SpeechRecognition = globalThis.webkitSpeechRecognition = Recognition;
  p.emit = text => {
    const rec = [...p.recs].reverse().find(r => r.started && !r.aborted && !r.stopped && typeof r.onresult === 'function');
    if (!rec) return { ok: false };
    rec.result = text;
    rec.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    return { ok: true, i: rec.i };
  };
}
const read = page => page.evaluate(() => {
  const p = window.__p;
  return { speaks: p.speaks, starts: p.starts, aborts: p.aborts, audio: p.audio, errors: p.errors, native: p.native,
    recs: p.recs.map(r => ({ i: r.i, started: !!r.started, aborted: !!r.aborted, stopped: !!r.stopped, handler: typeof r.onresult === 'function', result: r.result })) };
});
async function open(browser, base, noSpeech, onResponse) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (onResponse) page.on('response', onResponse);
  await page.addInitScript(install, noSpeech);
  await page.goto(base);
  await page.getByTestId('voice').waitFor();
  if (noSpeech) return { page, errors };
  await page.waitForFunction(() => speechSynthesis.getVoices().length > 0, null, { timeout: 15000 });
  return { page, errors, voices: await page.evaluate(() => speechSynthesis.getVoices().length) };
}
async function inject(page, text, index) {
  const result = await page.evaluate(value => window.__p.emit(value), text);
  assert.equal(result.ok, true, `recognition ${index} did not receive final input`); assert.equal(result.i, index);
}
async function reopen(page, count) {
  await page.waitForFunction(n => window.__p.starts.length >= n, count, { timeout: 10000 }).catch(() => { throw new Error(`recognition did not reopen to ${count}`); });
  await delay(120);
  const state = await read(page), last = state.recs.at(-1);
  assert.equal(state.starts.length, count, `recognition opened ${state.starts.length} times, expected ${count}`);
  assert.ok(last.started && !last.aborted && !last.stopped && last.handler, `recognition ${count} is not listening`);
  assert.ok(state.recs.slice(0, -1).every(r => r.aborted || r.stopped), 'previous recognition stayed active');
  return state;
}
function captureSpeech(requests) {
  return response => {
    const path = new URL(response.url()).pathname;
    if (path === '/api/speech' || path === '/api/speech/preview') requests.push({
      path, ...response.request().postDataJSON(), status: response.status(),
      type: response.headers()['content-type'], engine: response.headers()['x-marvin-voice'],
    });
  };
}
async function ivonaClip(page, index) {
  await page.waitForFunction(i => window.__p.audio[i]?.ended != null, index, { timeout: 20000 });
  const { audio, speaks } = await read(page);
  assert.deepEqual(speaks, [], 'a device voice was used');
  const clip = audio[index];
  assert.ok(clip.peak > 0.01 && clip.duration > 0.05 && clip.state === 'running');
  assert.ok(clip.ended - clip.at >= clip.duration * 1000 - 100, 'clip cut short');
  assert.equal(clip.activeBefore, 0);
  return clip;
}
async function ivonaCall({ browser, base, api, waitFor, proof }) {
  await api('message', { id: 'speech-seed', botId: 'marvin', text: '/remember ready=Yes' });
  await waitFor(s => s.memories.some(m => m.botId === 'marvin' && m.key === 'ready' && m.text === 'Yes'));
  const requests = [];
  const { page, errors, voices } = await open(browser, base, false, captureSpeech(requests));
  assert.equal((await read(page)).native, true, 'native speechSynthesis.speak is available');
  const by = id => page.getByTestId(id);
  await by('voice').click();
  await by('voice-call').waitFor();
  await reopen(page, 1);
  await page.screenshot({ path: join(proof, 'speech-listening.png') });
  await inject(page, RECOGNITION, 1);
  let state = await waitFor(s => answers(s).length >= 1);
  assert.equal(answers(state)[0].text, EXPECTED);
  const first = await ivonaClip(page, 0);
  await reopen(page, 2);
  let hit;
  const intercepted = new Promise(resolve => { hit = resolve; });
  await page.route('**/api/message', async route => {
    const response = await route.fetch(); assert.equal(response.status(), 200);
    hit((await response.json()).id); await route.abort('failed');
  }, { times: 1 });
  await inject(page, RECOGNITION, 2);
  const droppedJob = await Promise.race([intercepted, delay(8000).then(() => { throw new Error('accepted POST was not intercepted'); })]);
  state = await waitFor(s => answers(s).length >= 2);
  const list = answers(state);
  assert.equal(list.length, 2, 'duplicate answer'); assert.equal(list[1].text, EXPECTED); assert.equal(list[1].jobId, droppedJob, 'lost receipt answer is from the accepted job'); assert.notEqual(list[0].jobId, list[1].jobId);
  const second = await ivonaClip(page, 1);
  const live = await reopen(page, 3);
  assert.equal(live.audio.length, 2, 'each turn speaks once');
  assert.deepEqual(requests.map(r => [r.engine, r.jobId]), list.map(m => ['ivona:jacek', m.jobId]));
  assert.ok(live.starts[1].at >= first.ended - 25 && live.starts[2].at >= second.ended - 25);
  const done = await waitFor(s => jobs(s).length >= 2);
  assert.equal(jobs(done).length, 2, 'accepted job is duplicated'); assert.equal(answers(done).length, 2, 'duplicate stored answer'); assert.deepEqual(jobs(done).map(j => j.id).sort(), list.slice(0, 2).map(m => m.jobId).sort());
  assert.ok(jobs(done).every(j => j.status === 'done' && !j.error));
  await page.screenshot({ path: join(proof, 'speech-turn2.png') });
  await by('hang-up').click();
  await by('voice-call').waitFor({ state: 'detached' });
  await delay(400);
  const end = await read(page);
  assert.equal(end.starts.length, 3, 'hang-up did not stop recognition'); assert.equal(end.aborts.length, 3, 'hang-up did not abort active recognition'); assert.equal(end.recs.at(-1).aborted, true);
  assert.equal(end.recs.filter(r => r.started && !r.aborted && !r.stopped).length, 0);
  assert.equal(end.speaks.length, 0); assert.equal(end.audio.length, 2, 'hang-up started speech');
  await by('composer').waitFor();
  await page.screenshot({ path: join(proof, 'speech-hangup.png') });
  assert.deepEqual(errors, []);
  await page.close();
  return { voices, deviceUtterances: end.speaks.length, requests, answers: list.slice(0, 2).map(m => ({ jobId: m.jobId, text: m.text })),
    droppedJob, jobs: jobs(done).map(j => ({ id: j.id, status: j.status })), speech: [first, second],
    recognitions: { starts: end.starts.length, aborts: end.aborts.length }, hangup: { active: 0, starts: end.starts.length, audio: end.audio.length } };
}
async function hostAudio({ browser, base, waitFor, proof, offset }) {
  const requests = [];
  const { page, errors } = await open(browser, base, true, captureSpeech(requests));
  assert.equal(await page.evaluate(() => typeof speechSynthesis), 'undefined', 'fresh page must lack speechSynthesis');
  const by = id => page.getByTestId(id);
  await by('voice').click();
  await by('voice-call').waitFor();
  await reopen(page, 1);
  await inject(page, RECOGNITION, 1);
  await waitFor(s => answers(s).length >= offset + 1);
  await page.waitForFunction(i => window.__p.audio[i]?.ended != null, 0, { timeout: 20000 }).catch(() => { throw new Error('host audio 1 did not play and end'); });
  await reopen(page, 2);
  const offline = route => route.abort('internetdisconnected');
  await page.route('**/api/state', offline);
  const submitted = [];
  await page.route('**/api/message', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    submitted.push((await response.json()).id);
    await route.abort('failed');
  });
  await inject(page, RECOGNITION, 2);
  await page.locator('#shell.offline').waitFor();
  await by('voice-input').fill('/remember color=blue');
  await by('voice-send').click();
  const state = await waitFor(s => answers(s).length >= offset + 3);
  await page.unroute('**/api/state', offline);
  const live = await reopen(page, 3);
  assert.equal(live.speaks.length, 0, 'native speech was used without speechSynthesis');
  assert.equal(live.audio.length, 3, 'both replies recovered together must play before listening resumes');
  for (const [i, clip] of live.audio.entries()) {
    assert.ok(clip.peak > 0.01 && clip.duration > 0.05 && clip.ended != null, `audio ${i + 1} peak ${clip.peak}, duration ${clip.duration}`);
    assert.ok(clip.ended - clip.at >= clip.duration * 1000 - 100, `audio ${i + 1} was cut short`);
    assert.equal(clip.state, 'running', `audio ${i + 1} context is ${clip.state}`); assert.equal(clip.activeBefore, 0, `audio ${i + 1} overlapped another audio source`);
  }
  assert.ok(live.starts[1].at >= live.audio[0].ended - 25, 'recognition opened before first audio ended');
  assert.ok(live.starts[2].at >= live.audio[2].ended - 25, 'recognition opened between recovered replies');
  assert.ok(requests.every(r => r.status === 200 && r.type === 'audio/wav' && r.engine === 'ivona:jacek'), `host speech responses: ${JSON.stringify(requests)}`);
  const list = answers(state).slice(offset);
  assert.deepEqual(list.map(m => m.text), [EXPECTED, EXPECTED, 'Saved: color']);
  const ids = list.map(m => m.jobId);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(submitted, ids.slice(1), 'recover each accepted turn once after reconnecting');
  assert.deepEqual(requests.map(r => r.jobId), ids, 'play the three stored replies in order');
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(k => k.startsWith('marvin-pending-'))), false);
  await page.screenshot({ path: join(proof, 'speech-audio.png') });
  await by('hang-up').click();
  await by('voice-call').waitFor({ state: 'detached' });
  await delay(400);
  const end = await read(page);
  assert.equal(end.audio.length, 3, 'audio started after hang-up'); assert.equal(end.starts.length, 3, 'recognition restarted after hang-up');
  assert.equal(end.aborts.length, 3, 'hang-up did not abort recognition'); assert.equal(end.recs.at(-1).aborted, true);
  assert.deepEqual(errors, []);
  await page.close();
  return { speechSynthesis: 'absent', answers: list.map(m => ({ jobId: m.jobId, text: m.text })),
    audio: live.audio.map(a => ({ peak: Number(a.peak.toFixed(4)), duration: Number(a.duration.toFixed(3)), rate: a.rate,
      state: a.state, activeBefore: a.activeBefore, startMs: Math.round(a.at), endMs: Math.round(a.ended), ended: a.ended != null })),
    overlap: { recognitionAfterAudio: true, audioSourcesOverlap: false },
    recognition: { starts: live.starts.length, startMs: live.starts.map(s => Math.round(s.at)) },
    speechResponses: requests, reconnectedJobs: submitted, hangup: { active: 0, starts: end.starts.length, audio: end.audio.length } };
}

async function checkPreview({ browser, base, proof, api }) {
  const before = await api('state');
  assert.equal(before.jacek, 'local', 'verify-voice needs the local IVONA Jacek adapter');
  const requests = [];
  const { page, errors } = await open(browser, base, false, captureSpeech(requests));
  const posts = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()); });
  await page.getByTestId('profile').click();
  await page.getByRole('button', { name: 'Edit bot' }).click();
  await page.getByTestId('voice-settings').click();
  assert.equal(await page.getByTestId('bot-voice').textContent(), 'Jacek · IVONA');
  assert.equal(await page.getByRole('combobox', {name:'Voice', exact:true}).count(), 0);
  const speed = page.getByRole('slider', { name: 'Speech speed' });
  await speed.press('ArrowRight');
  const test = page.getByRole('button', { name: 'Test voice' });
  await test.press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await page.screenshot({ path: join(proof, 'voice-preview.png') });
  await test.waitFor();
  const sample = await ivonaClip(page, 0);
  assert.deepEqual((await read(page)).recs, []);
  assert.deepEqual(posts, [`${base}/api/speech/preview`]);
  assert.deepEqual(requests, [{path:'/api/speech/preview', language:'pl-PL', voice:'ivona:jacek', speed:1.1,
    status:200, type:'audio/wav', engine:'ivona:jacek'}]);
  assert.deepEqual(errors, []);
  await page.close();
  const after = await api('state');
  for (const key of ['bots', 'jobs', 'messages']) assert.deepEqual(after[key], before[key]);
  return { ...sample, request: requests[0], recognitions: 0, posts, unchanged: ['bots', 'jobs', 'messages'] };
}

async function checkPreviewDismissal({ browser, base }) {
  const results = [];
  for (const phase of ['preparing', 'playing']) {
    const { page, errors } = await open(browser, base, false);
    await page.getByTestId('profile').click();
    await page.getByRole('button', { name: 'Edit bot' }).click();
    await page.getByTestId('voice-settings').click();
    await page.evaluate(() => {
      const request = window.fetch;
      window.fetch = (url, init) => {
        if (url === '/api/speech/preview') window.__p.previewSignal = init.signal;
        return request(url, init);
      };
    });
    if (phase === 'preparing') await page.route('**/api/speech/preview', () => {});
    await page.getByTestId('test-voice').click();
    await page.getByText(phase === 'playing' ? 'Playing…' : 'Preparing…', { exact: true }).waitFor();
    await page.route('**/api/state', route => route.fulfill({ status: 401 }));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByLabel('Marvin token').waitFor();
    results.push(await page.evaluate(phase => ({
      phase, aborted: window.__p.previewSignal.aborted, audio: window.__p.audioContext?.state ?? 'not started',
    }), phase));
    const { recs, speaks } = await read(page);
    assert.deepEqual(recs, []);
    assert.deepEqual(speaks, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  assert.deepEqual(results, [
    { phase: 'preparing', aborted: true, audio: 'not started' },
    { phase: 'playing', aborted: true, audio: 'closed' },
  ]);
  return results;
}

async function comparisonCall({browser, base, proof, api, waitFor},mode) {
  const plain=mode==='plain', retry=mode==='retry';
  const requests=[], playbacks=[];
  const {page,errors}=await open(browser,base,retry,captureSpeech(playbacks));
  const by = id => page.getByTestId(id);
  if(plain) await page.route('**/api/state',async route=>{
    const response=await route.fetch();
    const snapshot=await response.json();
    for(const message of snapshot.messages){
      delete message.answer;
      delete message.spoken;
    }
    await route.fulfill({response,json:snapshot});
  });
  if(retry) await page.route('**/api/speech',async route=>{
    if(!playbacks.length)return route.fulfill({status:503,json:{error:'Busy'}});
    const response=await route.fetch();
    assert.equal(response.status(),200);
    await writeFile(join(proof,'build-replay.wav'),await response.body());
    await route.fulfill({response});
  });
  page.on('request',req=>{
    if(['/api/message','/api/investigate'].includes(new URL(req.url()).pathname))requests.push(req.postDataJSON());
  });
  await by('voice').click();
  await reopen(page,1);
  const question='What changed with my builds?';
  const sent=await page.evaluate(text=>{
    const at=performance.now();
    if(!window.__p.emit(text).ok)throw new Error('Recognition was not listening');
    return at;
  },question);
  const state=await waitFor(s=>requests.length>0&&answers(s).some(m=>m.jobId===requests[0].id));
  const report=answers(state).find(m=>m.jobId===requests[0].id);
  assert.match(report.spoken,/Login.*fail.*83.*checkout.*recover/i);
  assert.ok(report.text.includes('716')&&!report.spoken.includes('716'));
  if(retry){
    await by('play-again').waitFor();
    await page.screenshot({path:join(proof,'report-retry.png')});
    await by('play-again').click();
  }
  const clip=await ivonaClip(page,0);
  assert.deepEqual(playbacks.map(p=>[p.botId,p.jobId,p.status]),
    (retry?[503,200]:[200]).map(status=>['marvin',report.jobId,status]));
  assert.equal(playbacks.at(-1).engine,'ivona:jacek');
  const finalRecognitionToStartMs=retry?null:Math.round(clip.at-sent);
  await by('hang-up').click();
  const bubble=page.locator(`[data-job="${report.jobId}"][data-testid="message-assistant"]`);
  await bubble.waitFor();
  assert.equal(await bubble.getByTestId('answer-comparison').count(),plain?0:1);
  await page.screenshot({path:join(proof,plain?'report-plain.png':retry?'report-replayed.png':'report-spoken.png')});
  assert.equal(requests.length,1);
  const final=await api('state');
  assert.equal(final.jobs.filter(j=>j.id===report.jobId).length,1);
  assert.equal(final.jobs.filter(j=>j.id.startsWith('act_')).length,0);
  assert.deepEqual(errors,[]);
  await page.close();
  return {report,requests,playbacks,clip,finalRecognitionToStartMs};
}

async function checkReadAloud({browser,base,api}, jobs) {
  const before=await api('state');
  const requests=[], clips=[];
  const {page,errors}=await open(browser,base,false,captureSpeech(requests));
  for(const [name,id] of jobs) {
    const article=page.locator('article').filter({has:page.locator(`[data-job="${id}"][data-testid="message-assistant"]`)});
    await article.getByRole('button',{name,exact:true}).click();
    assert.deepEqual((await read(page)).speaks,[],`${name} used a device voice`);
    const dialog=page.getByTestId('voice-call');
    await dialog.waitFor();
    assert.equal(await dialog.getAttribute('data-muted'),'true');
    clips.push(await ivonaClip(page,clips.length));
    await page.getByTestId('hang-up').click();
    await dialog.waitFor({state:'detached'});
  }
  assert.deepEqual(requests.map(r=>[r.path,r.engine,r.jobId]),jobs.map(([,id])=>['/api/speech','ivona:jacek',id]));
  const end=await read(page);
  assert.deepEqual(end.recs,[]);
  assert.equal(end.audio.length,jobs.length);
  assert.deepEqual(errors,[]);
  await page.close();
  const after=await api('state');
  for(const key of ['jobs','messages']) assert.deepEqual(after[key],before[key]);
  return {requests,clips,deviceUtterances:end.speaks.length,recognitions:end.recs.length};
}

export async function checkSpeech({ base, proof, api, waitFor }) {
  const evidence = { platform: process.platform, status: 'running', screenshots: [] };
  let browser;
  try {
    browser = await chromium.launch({ ignoreDefaultArgs: ['--mute-audio'] });
    evidence.browser = await browser.version();
    evidence.dismissal = await checkPreviewDismissal({ browser, base });
    evidence.preview = await checkPreview({ browser, base, proof, api });
    evidence.ivona = await ivonaCall({ browser, base, api, waitFor, proof });
    evidence.audio = await hostAudio({ browser, base, waitFor, proof, offset: evidence.ivona.answers.length });
    const context = { browser, base, proof, api, waitFor };
    evidence.buildCard = await comparisonCall(context, 'card');
    evidence.readAloud = await checkReadAloud(context, [
      ['Read aloud', evidence.ivona.answers[0].jobId], ['Play summary', evidence.buildCard.report.jobId],
    ]);
    evidence.buildPlain = await comparisonCall(context, 'plain');
    assert.equal(evidence.buildPlain.report.text, evidence.buildCard.report.text);
    evidence.buildRetry = await comparisonCall(context, 'retry');
    evidence.screenshots = ['voice-preview.png', 'speech-listening.png', 'speech-turn2.png', 'speech-hangup.png',
      'speech-audio.png', 'report-spoken.png', 'report-plain.png', 'report-retry.png', 'report-replayed.png'];
    evidence.status = 'passed';
    console.log('IVONA Jacek: two interruptions, one full preview, eight replies, two chat playbacks and no device speech. Recovery kept order. Retry used the same job.');
  } catch (error) {
    evidence.status = 'failed'; evidence.failure = { message: error?.message ?? String(error), stack: error?.stack ?? null };
    const page = browser?.contexts().flatMap(context => context.pages()).at(-1);
    if (page) {
      try { await page.screenshot({ path: join(proof, 'speech-failure.png') }); evidence.screenshots.push('speech-failure.png'); } catch {}
    }
    throw error;
  } finally {
    try { await writeFile(join(proof, 'speech.json'), JSON.stringify(evidence, null, 2)); } finally { await browser?.close(); }
  }
}

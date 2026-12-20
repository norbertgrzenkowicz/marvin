import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, makeEvent, tick, byTestId } from './dom.mjs';
import { installSpeech, uninstallSpeech, installAudio, uninstallAudio } from './fakes.mjs';
import { startCall } from '../../web/voice/index.js';

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

function controllable(audio, { deferSuspend = false, deferResume = false } = {}) {
  const ctx = audio.contexts[0];
  const state = { suspendCalls: 0, resumeCalls: 0, suspendGate: null, resumeGate: null };
  ctx.suspend = () => {
    state.suspendCalls += 1;
    if (!deferSuspend) {
      ctx.state = 'suspended';
      return Promise.resolve();
    }
    const gate = Promise.withResolvers();
    state.suspendGate = gate;
    return gate.promise.then(() => {
      ctx.state = 'suspended';
    });
  };
  ctx.resume = () => {
    state.resumeCalls += 1;
    if (!deferResume) {
      ctx.state = 'running';
      return Promise.resolve();
    }
    const gate = Promise.withResolvers();
    state.resumeGate = gate;
    return gate.promise.then(() => {
      ctx.state = 'running';
    });
  };
  return state;
}

async function open(t,{report = true, failFirst = false, timers = false, docked = false, duration = 12, replayGate = false} = {}) {
  const doc = installDom();
  const speech = installSpeech({synthesis:false});
  const audio = installAudio({duration});
  const requests = [], sent = [];
  const replay = replayGate ? Promise.withResolvers() : null;
  if (timers) t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    requests.push({url,body:JSON.parse(init.body)});
    if (failFirst && requests.length===1) return new Response(null,{status:503});
    if (replay && requests.length===2) await replay.promise;
    return new Response(new Uint8Array([1,2,3]),{headers:{'X-Marvin-Voice':'ivona:jacek','Content-Type':'audio/wav'}});
  });
  const host = docked ? doc.createElement('div') : null;
  if (host) doc.body.append(host);
  const call = startCall({
    reportHost:host,
    bot:{id:'marvin',name:'Marvin',language:'en-US',voice:'ivona:jacek',speed:1.25},
    initial:'Raport gotowy.',initialJobId:'job-report',startMuted:true,report,
    send:async text=>{sent.push(text);return 'job-new';}
  });
  t.after(()=>{
    call.end();
    uninstallAudio();
    uninstallSpeech();
    assert.deepEqual(sent,[]);
  });
  if (timers) await flush();
  else await tick();
  const get=id=>byTestId(doc,id);
  const dialog = get('voice-call');
  return {
    call,doc,dialog,get,speech,audio,requests,
    again:get('play-again'),progress:get('playback-progress'),mic:get('mic-off'),
    pause:get('playback-pause'),bar:get('playback-bar'),time:get('playback-time'),speed:get('playback-speed'),
    releaseReplay:()=>replay?.resolve(),
  };
}

test('report progress follows the audio clock and stops at the decoded duration',async t=>{
  const {audio,speech,progress,mic,time,speed,bar,get} = await open(t);
  assert.equal(mic.hidden,false);
  assert.equal(progress.hidden,false);
  assert.equal(progress.getAttribute('data-testid'),'playback-progress');
  assert.equal(time.textContent,'0:00 / 0:12');
  assert.equal(speed.value,'1');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:00 of 0:12');
  assert.equal(get('playback-pause').hidden,false);
  audio.contexts[0].currentTime=3.4;
  await tick(260);
  assert.equal(time.textContent,'0:03 / 0:12');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:03 of 0:12');
  assert.equal(bar.style.getPropertyValue('--vc-progress'),'0.2833');
  audio.contexts[0].currentTime=13.9;
  await tick(260);
  assert.equal(time.textContent,'0:12 / 0:12');
  assert.equal(bar.getAttribute('aria-valuenow'),'12');
  assert.equal(bar.style.getPropertyValue('--vc-progress'),'1.0000');
  assert.equal(speech.recognitions.length,0);
});

test('only explicit Replay plays the same report again and never requests a microphone',async t=>{
  const {audio,speech,requests,again,progress,call,time}=await open(t);
  audio.sources[0].onended();
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Replay');
  assert.equal(time.textContent,'0:12 / 0:12');
  assert.equal(requests.length,1);
  again.click();
  await tick();
  assert.deepEqual(requests,Array(2).fill({url:'/api/speech',body:{botId:'marvin',jobId:'job-report'}}));
  assert.equal(audio.sources[1].started,true);
  assert.equal(again.hidden,true);
  assert.equal(time.textContent,'0:00 / 0:12');
  audio.sources[1].onended();
  assert.equal(again.hidden,false);
  assert.equal(call.reply('Kolejna odpowiedź.',null),true);
  await tick();
  assert.equal(again.hidden,true);
  assert.equal(progress.hidden,true);
  assert.equal(speech.recognitions.length,0);
});

test('a failed report still offers Play again, then Replay on success',async t=>{
  const {again,audio,speech,progress}=await open(t,{failFirst:true});
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Play again');
  assert.equal(progress.hidden,true);
  assert.equal(audio.sources.length,0);
  again.click();
  await tick();
  audio.sources[0].onended();
  assert.equal(again.textContent,'Replay');
  assert.equal(speech.recognitions.length,0);
});

test('a stopped docked report can restart without enabling the mic or resending the message',async t=>{
  const {get,again,audio,speech,requests,dialog}=await open(t,{docked:true});
  get('interrupt').click();
  assert.equal(again.hidden,false);
  assert.equal(dialog.querySelector('.vc-status-text').textContent,'Playback stopped');
  again.click();
  await tick();
  assert.equal(audio.sources[1].started,true);
  assert.deepEqual(requests.map(r=>r.body.jobId),['job-report','job-report']);
  assert.equal(speech.recognitions.length,0);
});

test('Stop lets me choose the next report speed without playing it or opening the mic',async t=>{
  const {get,again,audio,speed,speech,requests,progress}=await open(t,{docked:true});
  speed.value='1.25';
  speed.dispatchEvent(makeEvent('change'));
  get('interrupt').click();
  assert.ok(!speed.hidden && !progress.hidden,'Stopped report must expose speed before Replay');
  assert.equal(again.textContent,'Replay');
  assert.equal(speed.value,'1.25');
  speed.value='0.75';
  speed.dispatchEvent(makeEvent('change'));
  assert.equal(requests.length,1);
  again.click();
  await tick();
  assert.equal(audio.sources[1].playbackRate.value,0.75);
  assert.equal(speech.recognitions.length,0);
});

test('a short report shows partial seconds while paused, then resets on Stop',async t=>{
  const {get,audio,time,pause,bar}=await open(t,{docked:true,duration:3.75});
  controllable(audio);
  audio.contexts[0].currentTime=0.4;
  pause.click();
  await flush();
  assert.equal(time.textContent,'0:00.4 / 0:03.8');
  get('interrupt').click();
  assert.equal(bar.getAttribute('aria-valuenow'),'0');
  assert.equal(pause.hidden,true);
});

test('Stop during replay preparation keeps the selected rate editable and hides nonexistent time',async t=>{
  const env=await open(t,{docked:true,replayGate:true});
  const {audio,again,speed,speech,requests,progress,pause,bar,time,releaseReplay}=env;
  audio.sources[0].onended();
  assert.equal(again.textContent,'Replay');
  speed.value='1.25';
  speed.dispatchEvent(makeEvent('change'));
  again.click();
  await tick();
  assert.equal(requests.length,2);
  env.get('interrupt').click();
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Replay');
  assert.equal(progress.hidden,false,'Stopped report exposes its controls');
  assert.equal(speed.hidden,false,'Stop during preparation keeps speed editable');
  assert.equal(speed.value,'1.25');
  assert.equal(bar.hidden,true,'No progress bar exists before replay starts');
  assert.equal(time.hidden,true,'No playback time exists before replay starts');
  assert.equal(pause.hidden,true);
  speed.value='0.75';
  speed.dispatchEvent(makeEvent('change'));
  assert.equal(speed.value,'0.75');
  assert.equal(requests.length,2);
  releaseReplay();
  await tick();
  assert.equal(audio.sources.length,1);
  again.click();
  await tick();
  assert.equal(audio.sources.length,2);
  assert.equal(audio.sources[1].playbackRate.value,0.75);
  assert.equal(speech.recognitions.length,0);
});

test('changing speed after a report finishes applies to the next replay only',async t=>{
  const {audio,again,speed,requests,speech}=await open(t);
  audio.sources[0].onended();
  assert.equal(speed.hidden,false);
  speed.value='0.75';
  speed.dispatchEvent(makeEvent('change'));
  assert.equal(requests.length,1);
  again.click();
  await tick();
  assert.equal(audio.sources[1].playbackRate.value,0.75);
  assert.equal(speech.recognitions.length,0);
});

for (const interruption of ['failed','backgrounded']) test(`unmuting a ${interruption} report starts a live conversation`,async t=>{
  const {get,doc,speech,again}=await open(t,{failFirst:interruption==='failed'});
  if (interruption==='backgrounded') {
    for (const hidden of [true,false]) {
      doc.hidden=hidden;
      doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
    }
  }
  assert.equal(again.hidden,false);
  get('mute').click();
  assert.equal(speech.recognitions.length,1);
  assert.equal(again.hidden,true);
});

for (const cause of ['background','failure']) test(`Talk then ${cause} during the report allows explicit microphone recovery`,async t=>{
  const {doc,get,speech,again,audio}=await open(t,{docked:true,timers:true});
  get('mute').click();
  if (cause==='background') {
    for (const hidden of [true,false]) {
      doc.hidden=hidden;
      doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
    }
  } else {
    t.mock.timers.tick(25000);
    await flush();
  }
  assert.equal(again.hidden,false);
  assert.equal(speech.recognitions.length,0);
  get('mute').click();
  get('mute').click();
  assert.equal(speech.recognitions.length,1);
  assert.equal(again.hidden,true);
  assert.equal(audio.sources.length,1);
});

for (const timing of ['during','after']) test(`unmuting ${timing} playback listens only after the report ends`,async t=>{
  const {audio,speech,mic,progress,again,get}=await open(t);
  if (timing==='after') audio.sources[0].onended();
  get('mute').click();
  if (timing==='during') {
    assert.equal(speech.recognitions.length,0);
    audio.sources[0].onended();
  }
  assert.equal(speech.recognitions.length,1);
  assert.ok(mic.hidden && progress.hidden && again.hidden);
});

test('backgrounding stops the report; interrupting a manual replay keeps the mic off',async t=>{
  const {doc,get,audio,speech,mic,progress,again}=await open(t);
  for (const hidden of [true,false]) {
    doc.hidden=hidden;
    doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
  }
  assert.equal(audio.sources[0].stopped,true);
  assert.equal(progress.hidden,true);
  assert.equal(again.hidden,false);
  again.click();
  await tick();
  get('interrupt').click();
  assert.equal(audio.sources[1].stopped,true);
  assert.ok(!again.hidden && progress.hidden && !mic.hidden);
  assert.equal(speech.recognitions.length,0);
});

test('ordinary replies do not offer report controls',async t=>{
  const {audio,mic,progress,again}=await open(t,{report:false});
  assert.ok(mic.hidden && progress.hidden);
  audio.sources[0].onended();
  assert.equal(again.hidden,true);
});

test('report mode uses report-specific labels while ordinary calls keep theirs',async t=>{
  const first=await open(t);
  assert.equal(first.mic.textContent,'Stored report · Mic off');
  assert.equal(first.get('interrupt').textContent,'Stop');
  assert.equal(first.get('hang-up').textContent,'Close');
  assert.equal(first.get('mute').getAttribute('aria-label'),'Unmute microphone');
  first.get('mute').click();
  assert.equal(first.get('interrupt').textContent,'Tap to interrupt');
  assert.equal(first.get('hang-up').textContent,'Hang up');
  first.get('mute').click();
  assert.equal(first.mic.hidden,true);
  first.call.end();

  const ordinary=await open(t,{report:false});
  assert.equal(ordinary.get('interrupt').textContent,'Tap to interrupt');
  assert.equal(ordinary.get('hang-up').textContent,'Hang up');
  assert.ok(ordinary.mic.hidden && ordinary.progress.hidden && ordinary.pause.hidden && ordinary.speed.hidden);
});

test('muted report pause suspends real audio, freezes the clock, and resumes without requests or mic',async t=>{
  const env=await open(t);
  const {audio,dialog,speech,requests,get,again,pause,bar,time,speed}=env;
  const ctx=audio.contexts[0];
  const ctl=controllable(audio);
  const status=()=>dialog.querySelector('.vc-status-text').textContent;

  assert.equal(pause.hidden,false);
  assert.equal(pause.textContent,'Pause');
  assert.equal(speed.hidden,false);
  assert.equal(speed.value,'1');
  assert.equal(bar.getAttribute('type'),'range');
  assert.equal(bar.getAttribute('aria-valuemin'),'0');
  assert.equal(bar.getAttribute('aria-valuemax'),'12');
  assert.equal(bar.getAttribute('aria-valuenow'),'0');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:00 of 0:12');
  assert.equal(time.textContent,'0:00 / 0:12');
  assert.equal(bar.parentNode,env.progress);
  assert.equal(time.parentNode,env.progress);
  assert.equal(pause.parentNode,env.progress);
  assert.equal(speed.parentNode,env.progress);

  ctx.currentTime=3.4;
  await tick(260);
  assert.equal(time.textContent,'0:03 / 0:12');
  assert.equal(bar.getAttribute('aria-valuenow'),'3.4');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:03 of 0:12');

  pause.click();
  await tick(0);
  assert.equal(ctl.suspendCalls,1);
  assert.equal(ctx.state,'suspended');
  assert.equal(audio.sources[0].stopped,false);
  assert.equal(pause.textContent,'Resume');
  assert.equal(pause.getAttribute('aria-label'),'Resume report playback');
  assert.equal(status(),'Paused');
  assert.equal(time.textContent,'0:03 / 0:12');

  ctx.currentTime=8;
  await tick(260);
  assert.equal(time.textContent,'0:03 / 0:12');
  assert.equal(bar.getAttribute('aria-valuenow'),'3.4');
  assert.equal(status(),'Paused');

  pause.click();
  await tick(0);
  assert.equal(ctl.resumeCalls,1);
  assert.equal(ctx.state,'running');
  assert.equal(pause.textContent,'Pause');
  assert.equal(pause.getAttribute('aria-label'),'Pause report playback');
  assert.equal(status(),'Speaking');
  assert.equal(time.textContent,'0:03 / 0:12');

  ctx.currentTime=10;
  await tick(260);
  assert.equal(time.textContent,'0:05 / 0:12');
  assert.equal(bar.getAttribute('aria-valuenow'),'5.4');
  assert.equal(requests.length,1);
  assert.equal(speech.recognitions.length,0);

  audio.sources[0].onended();
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Replay');
  assert.equal(pause.hidden,true);
  assert.equal(speed.hidden,false);
  assert.equal(time.textContent,'0:12 / 0:12');
  assert.equal(bar.getAttribute('aria-valuenow'),'12');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:12 of 0:12');
  assert.equal(speech.recognitions.length,0);
  assert.equal(requests.length,1);
});

test('seeking reuses decoded audio, keeps speed and pause state, and ignores stale completions',async t=>{
  const {audio,speech,requests,bar,pause,time,speed,again}=await open(t,{docked:true,timers:true});
  const ctx=audio.contexts[0];
  const controls=controllable(audio,{deferSuspend:true});
  const seek=seconds=>{
    bar.value=String(seconds);
    bar.dispatchEvent(makeEvent('input'));
  };
  speed.value='1.5';
  speed.dispatchEvent(makeEvent('change'));
  const oldEnd=audio.sources[0].onended;
  seek(3);
  oldEnd();
  assert.equal(audio.sources[0].stopped,true);
  assert.deepEqual(audio.sources[1].startArgs,[0,3]);
  assert.equal(audio.sources[1].playbackRate.value,1.5);
  assert.equal(again.hidden,true);
  ctx.currentTime=1;
  t.mock.timers.tick(260);
  assert.equal(Number(bar.value),4.5);
  pause.click();
  seek(6);
  controls.suspendGate.resolve();
  await flush();
  assert.equal(time.textContent,'0:06 / 0:12');
  seek(7.5);
  assert.deepEqual(audio.sources.at(-1).startArgs,[0,7.5]);
  assert.equal(ctx.state,'suspended');
  assert.equal(pause.textContent,'Resume');
  assert.equal(bar.getAttribute('aria-valuetext'),'0:07 of 0:12');
  pause.click();
  await flush();
  ctx.currentTime=2;
  t.mock.timers.tick(260);
  assert.equal(Number(bar.value),9);
  seek(12);
  assert.equal(again.hidden,false);
  assert.ok(bar.disabled);
  assert.equal(time.textContent,'0:12 / 0:12');
  assert.equal(requests.length,1);
  assert.equal(speech.recognitions.length,0);
});

test('Stop disables seeking until a deliberate replay',async t=>{
  const {get,bar,again,audio}=await open(t,{docked:true});
  get('interrupt').click();
  assert.equal(bar.disabled,true);
  bar.value='4';
  bar.dispatchEvent(makeEvent('input'));
  assert.equal(bar.value,'0');
  assert.equal(audio.sources.length,1);
  again.click();
  await tick();
  assert.equal(bar.disabled,false);
  bar.value='2';
  bar.dispatchEvent(makeEvent('input'));
  assert.deepEqual(audio.sources.at(-1).startArgs,[0,2]);
});

test('report speed is a local relative rate with no preference or request side effects',async t=>{
  const env=await open(t);
  const {audio,speech,requests,get,again,pause,time,speed}=env;
  const ctx=audio.contexts[0];
  controllable(audio);

  assert.equal(speed.value,'1');
  speed.value='1.5';
  speed.dispatchEvent(makeEvent('change',{bubbles:true}));
  await tick(0);
  assert.equal(audio.sources[0].playbackRate.value,1.5);
  assert.equal(speed.value,'1.5');
  ctx.currentTime=2;
  await tick(260);
  assert.equal(time.textContent,'0:03 / 0:12');
  assert.equal(requests.length,1);
  assert.equal(speech.recognitions.length,0);

  pause.click();
  await tick(0);
  const frozen=time.textContent;
  speed.value='0.75';
  speed.dispatchEvent(makeEvent('change',{bubbles:true}));
  await tick(0);
  assert.equal(audio.sources[0].playbackRate.value,0.75);
  assert.equal(time.textContent,frozen);

  pause.click();
  await tick(0);
  ctx.currentTime=6;
  await tick(260);
  assert.equal(time.textContent,'0:06 / 0:12');
  assert.equal(requests.length,1);

  audio.sources[0].onended();
  again.click();
  await tick();
  assert.equal(audio.sources[1].playbackRate.value,0.75);
  assert.equal(get('playback-speed').value,'0.75');
  assert.equal(requests.length,2);
  assert.equal(speech.recognitions.length,0);
});

test('slower and faster report speeds re-arm the watchdog instead of expiring',async t=>{
  const playing=await open(t,{timers:true});
  controllable(playing.audio);
  playing.speed.value='0.75';
  playing.speed.dispatchEvent(makeEvent('change',{bubbles:true}));
  t.mock.timers.tick(14000);
  await flush();
  assert.equal(playing.again.hidden,true);
  assert.equal(playing.audio.sources[0].stopped,false);
  playing.speed.value='1.5';
  playing.speed.dispatchEvent(makeEvent('change',{bubbles:true}));
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(playing.again.hidden,true);
  assert.equal(playing.audio.sources[0].stopped,false);
  playing.audio.sources[0].onended();
  assert.equal(playing.again.hidden,false);
});

test('paused report clears the watchdog and resumes with remaining time',async t=>{
  const paused=await open(t,{timers:true});
  controllable(paused.audio);
  paused.pause.click();
  await flush();
  assert.equal(paused.audio.contexts[0].state,'suspended');
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(paused.again.hidden,true);
  assert.equal(paused.pause.textContent,'Resume');
  paused.pause.click();
  await flush();
  assert.equal(paused.audio.contexts[0].state,'running');
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(paused.again.hidden,true);
  assert.equal(paused.pause.textContent,'Pause');
  paused.audio.sources[0].onended();
  assert.equal(paused.again.hidden,false);
});

test('unmuting while paused resumes audio and starts listening only after the report ends',async t=>{
  const env=await open(t);
  const {audio,speech,requests,get,pause}=env;
  const ctx=audio.contexts[0];
  const ctl=controllable(audio);
  pause.click();
  await tick(0);
  assert.equal(ctx.state,'suspended');
  get('mute').click();
  await tick(0);
  assert.equal(ctx.state,'running');
  assert.equal(ctl.resumeCalls,1);
  assert.equal(pause.hidden,true);
  assert.equal(env.speed.hidden,true);
  assert.equal(speech.recognitions.length,0);
  assert.equal(requests.length,1);
  audio.sources[0].onended();
  assert.equal(speech.recognitions.length,1);
  assert.ok(env.progress.hidden);
  assert.equal(get('play-again').hidden,true);
});

test('hidden async suspend cannot pause a replay, and stop/hangup cleanup pending transport',async t=>{
  const env=await open(t);
  const {audio,speech,requests,get,doc,again,pause}=env;
  const ctx=audio.contexts[0];
  const ctl=controllable(audio,{deferSuspend:true});
  pause.click();
  await flush();
  assert.equal(ctl.suspendCalls,1);
  assert.equal(audio.sources[0].stopped,false);

  doc.hidden=true;
  doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
  assert.equal(audio.sources[0].stopped,true);
  assert.equal(env.progress.hidden,true);
  doc.hidden=false;
  doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
  again.click();
  await flush();
  assert.equal(audio.sources.length,2);
  assert.equal(audio.sources[1].started,true);

  ctl.suspendGate.resolve();
  await flush();
  assert.equal(ctx.state,'running');
  assert.equal(audio.sources[1].stopped,false);
  assert.equal(pause.hidden,false);
  assert.equal(pause.textContent,'Pause');
  assert.equal(speech.recognitions.length,0);
  assert.equal(requests.length,2);
  audio.sources[1].onended();
  assert.equal(again.hidden,false);
  env.call.end();
  assert.equal(ctx.closed,true);

  const resuming=await open(t);
  const rctx=resuming.audio.contexts[0];
  const rctl=controllable(resuming.audio,{deferResume:true});
  resuming.pause.click();
  await flush();
  assert.equal(rctx.state,'suspended');
  resuming.pause.click();
  await flush();
  assert.equal(rctl.resumeCalls,1);
  resuming.get('interrupt').click();
  assert.equal(resuming.audio.sources[0].stopped,true);
  assert.equal(resuming.again.hidden,false);
  assert.equal(resuming.progress.hidden,true);
  rctl.resumeGate.resolve();
  await flush();
  assert.equal(resuming.speech.recognitions.length,0);
  assert.equal(resuming.requests.length,1);

  const hanging=await open(t);
  const hctx=hanging.audio.contexts[0];
  controllable(hanging.audio,{deferResume:true});
  hanging.pause.click();
  await flush();
  hanging.pause.click();
  await flush();
  hanging.call.end();
  assert.equal(hctx.closed,true);
  assert.equal(hanging.audio.sources[0].stopped,true);
  assert.equal(hanging.speech.recognitions.length,0);
  assert.equal(hanging.requests.length,1);
});

test('unmuting while suspend is pending resumes once suspended and never starts the mic early',async t=>{
  const env=await open(t);
  const {audio,speech,requests,get,pause}=env;
  const ctx=audio.contexts[0];
  const ctl=controllable(audio,{deferSuspend:true});
  pause.click();
  await flush();
  assert.equal(ctl.suspendCalls,1);
  get('mute').click();
  await flush();
  assert.equal(speech.recognitions.length,0);
  ctl.suspendGate.resolve();
  await flush();
  assert.equal(ctl.resumeCalls,1);
  assert.equal(ctx.state,'running');
  assert.equal(pause.hidden,true);
  assert.equal(env.speed.hidden,true);
  assert.equal(speech.recognitions.length,0);
  assert.equal(requests.length,1);
  audio.sources[0].onended();
  assert.equal(speech.recognitions.length,1);
});

test('hiding while paused stops the report and foreground replay starts fresh',async t=>{
  const env=await open(t);
  const {audio,speech,requests,get,doc,again,pause,time}=env;
  const ctx=audio.contexts[0];
  controllable(audio);
  pause.click();
  await tick(0);
  assert.equal(ctx.state,'suspended');
  doc.hidden=true;
  doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
  assert.equal(audio.sources[0].stopped,true);
  assert.equal(env.progress.hidden,true);
  assert.equal(speech.recognitions.length,0);
  doc.hidden=false;
  doc.dispatchEvent(makeEvent('visibilitychange',{bubbles:false}));
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Play again');
  again.click();
  await tick();
  assert.equal(audio.sources.length,2);
  assert.equal(audio.sources[1].started,true);
  assert.equal(audio.sources[1].stopped,false);
  assert.equal(ctx.state,'running');
  assert.equal(env.progress.hidden,false);
  assert.equal(pause.hidden,false);
  assert.equal(pause.textContent,'Pause');
  assert.equal(time.textContent,'0:00 / 0:12');
  assert.equal(speech.recognitions.length,0);
  assert.equal(requests.length,2);
  audio.sources[1].onended();
  assert.equal(again.hidden,false);
  assert.equal(again.textContent,'Replay');
  assert.equal(speech.recognitions.length,0);
});

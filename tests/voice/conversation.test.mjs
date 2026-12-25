import test from 'node:test';
import assert from 'node:assert/strict';
import {installDom, tick, byTestId, makeEvent} from './dom.mjs';
import {installAudio, uninstallAudio} from './fakes.mjs';
import {startCall, dictate} from '../../web/voice/index.js';
import {localRecognition} from '../../web/voice/local.js';

function mic(t, transcribe) {
  const doc = installDom();
  const audio = installAudio({duration:12});
  const tracks = [];
  let port;
  const devices = Object.getOwnPropertyDescriptor(navigator,'mediaDevices');
  Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
    getUserMedia:async()=>{
      const track = {stopped:false,stop(){this.stopped=true},addEventListener(){}};
      tracks.push(track);
      return {getTracks:()=>[track],getAudioTracks:()=>[track]};
    },
  }});
  globalThis.AudioContext = class extends AudioContext {
    sampleRate = 16000;
    audioWorklet = {async addModule(){}};
    createMediaStreamSource(){return {connect(){}}}
  };
  globalThis.AudioWorkletNode = class {
    constructor(){this.port=port={}}
    connect(){}
  };
  t.after(()=>{
    if (devices) Object.defineProperty(navigator,'mediaDevices',devices);
    else delete navigator.mediaDevices;
    delete globalThis.AudioWorkletNode;
    uninstallAudio();
  });
  const block = Float32Array.from({length:320},(_,i)=>.09*Math.sin(i*Math.PI/40));
  const silence = new Float32Array(320);
  const feed = (ms, data=block)=>{
    for(let i=0;i<ms;i+=20) port.onmessage?.({data});
  };
  const phrase = ()=>{feed(440);feed(1300,silence)};
  return {recognition:localRecognition(transcribe),feed,phrase,tracks,doc,audio,silence};
}

async function open(t, transcribe, send) {
  const m = mic(t,transcribe);
  const sent=[];
  const call=startCall({
    recognition:m.recognition,
    send:async text=>{
      sent.push(text);
      return send ? send(text) : `j${sent.length}`;
    },
    speech:async()=>new Response(new Uint8Array([0,1]),{headers:{'X-Marvin-Voice':'ivona:jacek'}}),
  });
  t.after(()=>call.end());
  await tick();
  return {...m,call,sent};
}

test('a short pause starts transcription but only a full pause sends the result once',async t=>{
  const clips=[];
  const {feed,silence,sent}=await open(t,pcm=>{clips.push(pcm);return 'check calendar'});
  feed(440);
  feed(200,silence);
  await tick();
  assert.equal(clips.length,1);
  assert.equal(clips[0].length,10240);
  feed(380,silence);
  await tick();
  assert.deepEqual(sent,[]);
  feed(20,silence);
  await tick();
  assert.deepEqual(sent,['check calendar']);
  assert.equal(clips.length,1);
});

test('continuing the sentence cancels a preview and transcribes both sides of the pause',async t=>{
  const late=Promise.withResolvers(), clips=[];
  const {feed,sent,silence}=await open(t,(pcm,lang,signal)=>{
    clips.push({pcm,signal});
    return clips.length===1 ? late.promise : 'invite only Anna';
  });
  feed(440);
  feed(400,silence);
  feed(20);
  assert.equal(clips.length,1);
  assert.equal(clips[0].signal.aborted,true);
  feed(340);
  feed(600,silence);
  await tick();
  late.resolve('invite everyone');
  await tick();
  assert.equal(clips[1].pcm.length,22400);
  assert.deepEqual(sent,['invite only Anna']);
});

test('a failed preview stays private if the speaker continues',async t=>{
  let count=0;
  const {feed,silence,call,sent}=await open(t,async()=>{
    if (++count===1) throw Error('uncertain',{cause:'uncertain-language'});
    return 'wersja ostateczna';
  });
  feed(400);
  feed(320,silence);
  await tick();
  assert.equal(count,1);
  assert.doesNotMatch(call.element.textContent,/didn’t catch/);
  feed(320);
  feed(600,silence);
  await tick();
  assert.deepEqual(sent,['wersja ostateczna']);
  assert.doesNotMatch(call.element.textContent,/didn’t catch/);
});

test('many short pauses cannot upload an unbounded series of longer previews',async t=>{
  const clips=[];
  const {feed,sent,silence}=await open(t,pcm=>{
    clips.push(pcm);
    return pcm.length===137600 ? 'complete sentence' : 'fragment';
  });
  for (let i=0;i<10;i++) {
    feed(500);
    feed(300,silence);
    await tick();
  }
  assert.deepEqual(sent,[]);
  assert.ok(clips.length<=2);
  feed(400);
  feed(600,silence);
  await tick();
  assert.deepEqual(sent,['complete sentence']);
});

test('a full audio buffer cannot commit a command mid-pause or lose its correction',async t=>{
  const clips=[];
  const {feed,sent,silence}=await open(t,pcm=>{
    clips.push(pcm.length);
    return clips.length===1 ? 'send it' : 'only to Marta';
  });
  feed(59500);
  feed(500,silence);
  await tick();
  assert.deepEqual(sent,[]);
  feed(20,silence);
  feed(400);
  feed(600,silence);
  await tick();
  assert.deepEqual(sent,['send it only to Marta']);
  assert.equal(clips.length,2);
  assert.ok(clips.every(n=>n<=60*16000));
});

test('a pause spanning the audio limit ends the turn without another transcription',async t=>{
  const clips=[];
  const {feed,sent,silence}=await open(t,pcm=>{clips.push(pcm);return 'finished'});
  feed(59500);
  feed(580,silence);
  await tick();
  assert.deepEqual(sent,[]);
  feed(20,silence);
  await tick();
  assert.deepEqual(sent,['finished']);
  assert.equal(clips.length,1);
});

test('mute cancels a preview before the final pause',async t=>{
  const late=Promise.withResolvers();
  let pending;
  const {feed,silence,call,sent}=await open(t,(_pcm,_lang,signal)=>{
    pending=signal;
    return late.promise;
  });
  feed(440);
  feed(260,silence);
  byTestId(call.element,'mute').click();
  assert.equal(pending?.aborted,true);
  late.resolve('old speech');
  await tick();
  assert.deepEqual(sent,[]);
});

test('switching languages during the pause reuses the audio, not the old text',async t=>{
  const results=[],requests=[];
  const {recognition,feed,silence}=mic(t,(pcm,language,signal)=>{
    requests.push({pcm,language,signal});
    return language==='pl'?'polski':'english';
  });
  const rec=new recognition();
  t.after(()=>rec.abort());
  rec.lang='pl';
  rec.onresult=e=>results.push(e.results[0][0].transcript);
  await rec.start();
  feed(440);
  feed(300,silence);
  await tick();
  rec.lang='en';
  feed(300,silence);
  await tick();
  assert.deepEqual(requests.map(r=>r.language),['pl','en']);
  assert.equal(requests[0].signal.aborted,true);
  assert.deepEqual(requests[0].pcm,requests[1].pcm);
  assert.deepEqual(results,['english']);
});

test('dictation waits for the full pause before sending audio to Whisper',async t=>{
  let count=0;
  const {recognition,feed,silence}=mic(t,()=>{count++;return 'draft'});
  const updates=[];
  const stop=dictate('en-US',text=>updates.push(text),assert.fail,undefined,false,{recognition});
  t.after(stop);
  await tick();
  feed(440);
  feed(400,silence);
  await tick();
  assert.equal(count,0);
  feed(200,silence);
  await tick();
  assert.deepEqual(updates,['draft']);
});

test('one recording covers two phrases separated by a pause during recognition',async t=>{
  const first=Promise.withResolvers();
  const clips=[];
  const {phrase,feed,sent,tracks,silence}=await open(t,pcm=>{
    clips.push(pcm);
    return clips.length===1 ? first.promise : 'na jutro';
  });
  feed(400,silence);
  phrase();
  assert.equal(clips.length,1);
  assert.equal(tracks[0].stopped,false);
  feed(180);
  first.resolve('przenieś spotkanie');
  await tick();
  assert.deepEqual(sent,[]);
  phrase();
  await tick();
  assert.deepEqual(sent,['przenieś spotkanie na jutro']);
  assert.equal(tracks.length,1);
  assert.ok(clips[0].findIndex(x=>Math.abs(x)>1000)>1600,'retain audio before voice onset');
});

test('a late answer does not speak over a correction and a new voice stops ongoing audio before decoding',async t=>{
  const answers=['one','two','three'];
  const {call,tracks,audio,sent,phrase,feed}=await open(t,()=>answers.shift());
  phrase();
  await tick();
  assert.deepEqual(sent,['one']);
  feed(200);
  assert.equal(call.reply('obsolete','j1'),true);
  await tick();
  assert.equal(audio.sources.length,0);
  phrase();
  await tick();
  assert.deepEqual(sent,['one','two']);
  call.reply('answer two','j2');
  await tick();
  assert.equal(audio.sources.length,1);
  feed(40);
  assert.equal(audio.sources[0].stopped,false,'ignore a click');
  feed(160);
  assert.equal(audio.sources[0].stopped,true);
  assert.equal(tracks[0].stopped,false);
  assert.equal(sent.length,2);
  phrase();
  await tick();
  assert.deepEqual(sent,['one','two','three']);
  call.end();
  assert.equal(tracks.length,1);
  assert.equal(tracks[0].stopped,true);
});

test('only the latest correction is read aloud when the original job runs through two more turns',async t=>{
  const answers=['original','first correction','second correction'];
  const {call,phrase,audio,sent}=await open(t,()=>answers.shift());
  for(let i=0;i<3;i++) {
    phrase();
    await tick();
  }
  assert.deepEqual(sent,['original']);
  call.reply('old result','j1');
  await tick();
  call.reply('also outdated','j2');
  await tick();
  assert.deepEqual(sent,['original','first correction','second correction']);
  assert.equal(audio.sources.length,0);
  call.reply('final result','j3');
  await tick();
  assert.equal(audio.sources.length,1);
});

test('cutting in with a recovered answer queued does not strand new voice turns',async t=>{
  const first=Promise.withResolvers();
  const answers=['one','two','three','four'];
  const {call,phrase,audio,sent}=await open(t,()=>answers.shift(),text=>text==='one'?first.promise:text);
  phrase();
  await tick();
  first.reject(Object.assign(Error('no receipt'),{submissionId:'one'}));
  await tick();
  phrase();
  await tick();
  call.reply('second answer','two');
  await tick();
  assert.ok(audio.sources[0].started);
  call.reply('recovered first answer','one');
  phrase();
  await tick();
  assert.ok(audio.sources[0].stopped);
  assert.deepEqual(sent,['one','two','three']);
  assert.equal(audio.sources.length,1);
  call.reply('third answer','three');
  await tick();
  phrase();
  await tick();
  assert.deepEqual(sent,['one','two','three','four']);
});

test('a failed send does not drop a correction being transcribed',async t=>{
  const first=Promise.withResolvers(), correction=Promise.withResolvers();
  let count=0;
  const {call,phrase,sent,tracks,audio}=await open(t,()=>++count===1?'one':correction.promise,text=>text==='one'?first.promise:text);
  phrase();
  await tick();
  phrase();
  first.reject(Object.assign(Error('no receipt'),{submissionId:'one'}));
  await tick();
  correction.resolve('two');
  await tick();
  assert.deepEqual(sent,['one','two']);
  assert.equal(tracks[0].stopped,false);
  assert.deepEqual(call.unsent().map(turn=>turn.preferredId),['one']);
  call.reply('late answer','one');
  await tick();
  assert.deepEqual(call.unsent(),[]);
  assert.equal(audio.sources.length,0,'a recovered receipt must not make an interrupted answer speak');
  call.reply('current answer','two');
  await tick();
  assert.equal(audio.sources.length,1);
});

test('speech starting just before the decoder returns stays in the same request',async t=>{
  const first=Promise.withResolvers();
  let count=0;
  const {phrase,feed,sent}=await open(t,()=>++count===1 ? first.promise : 'only to Marta');
  phrase();
  feed(80);
  first.resolve('send the invitation');
  await tick();
  assert.deepEqual(sent,[]);
  phrase();
  await tick();
  assert.deepEqual(sent,['send the invitation only to Marta']);
});

test('a short click just before recognition finishes does not swallow the request',async t=>{
  const first=Promise.withResolvers();
  const {phrase,feed,sent,silence}=await open(t,()=>first.promise);
  phrase();
  feed(40);
  first.resolve('check calendar');
  await tick();
  feed(120,silence);
  await tick();
  assert.deepEqual(sent,['check calendar']);
});

test('uncertain language does not disable the mic, mute discards in-flight speech',async t=>{
  const late=Promise.withResolvers();
  let tries=0;
  const {call,tracks,sent,phrase}=await open(t,async()=>{
    if (!tries++) throw new Error('unknown',{cause:'uncertain-language'});
    return late.promise;
  });
  phrase();
  await tick();
  assert.equal(tracks[0].stopped,false);
  assert.doesNotMatch(call.element.textContent,/Microphone unavailable/);
  phrase();
  await tick();
  assert.equal(tries,2);
  byTestId(call.element,'mute').click();
  assert.equal(tracks[0].stopped,true);
  late.resolve('should never send');
  await tick();
  assert.deepEqual(sent,[]);
});

test('hiding a call discards pending voice and resumes listening without replaying it',async t=>{
  const first=Promise.withResolvers();
  let count=0;
  const {doc,phrase,tracks,sent}=await open(t,()=>++count===1 ? first.promise : 'after returning');
  phrase();
  doc.hidden=true;
  doc.dispatchEvent(makeEvent('visibilitychange'));
  assert.ok(tracks[0].stopped);
  first.resolve('hidden');
  doc.hidden=false;
  doc.dispatchEvent(makeEvent('visibilitychange'));
  await tick();
  assert.deepEqual(sent,[]);
  assert.equal(tracks[1].stopped,false);
  phrase();
  await tick();
  assert.deepEqual(sent,['after returning']);
});

test('unmuting halfway through playback still filters the current speaker output',async t=>{
  const {call,phrase,audio,feed,tracks}=await open(t,()=>'hello');
  const output=Float32Array.from({length:32000},(_,i)=>.25*Math.sin(i*i*.00007));
  const context=audio.contexts[0];
  context.decodeAudioData=async()=>({duration:2,sampleRate:16000,getChannelData:()=>output});
  phrase();
  await tick();
  const mute=byTestId(call.element,'mute');
  mute.click();
  call.reply('speaker audio','j1');
  await tick();
  assert.equal(audio.sources[0].started,true);
  context.currentTime=1;
  mute.click();
  await tick();
  assert.equal(tracks[1].stopped,false);
  for(let i=16000;i<19840;i+=320) {
    context.currentTime=(i+320)/16000+.085;
    feed(20,output.slice(i,i+320).map(x=>x*.25));
  }
  assert.equal(audio.sources[0].stopped,false);
  feed(200);
  assert.equal(audio.sources[0].stopped,true);
});

test('Talk waits for the stored report to finish before opening the local microphone',async t=>{
  const {recognition,tracks,audio}=mic(t,assert.fail);
  const call=startCall({
    recognition,initial:'A report',initialJobId:'report',report:true,startMuted:true,
    speech:async()=>new Response(new Uint8Array([0,1]),{headers:{'X-Marvin-Voice':'ivona:jacek'}})
  });
  t.after(()=>call.end());
  await tick();
  byTestId(call.element,'mute').click();
  await tick();
  assert.equal(tracks.length,0);
  audio.sources[0].onended();
  await tick();
  assert.equal(tracks.length,1);
});

test('finishing with a saturated decoder releases Send and does not approve an incomplete draft',async t=>{
  const late=Promise.withResolvers();
  const {recognition,phrase,feed,tracks}=mic(t,()=>late.promise);
  const errors=[];
  const stop=dictate('pl-PL',assert.fail,e=>errors.push(e),undefined,false,{recognition});
  t.after(stop);
  await tick();
  for(let i=0;i<9;i++) phrase();
  feed(400);
  const result=stop.finish();
  late.resolve('old');
  assert.equal(await Promise.race([result,tick().then(()=>'still pending')]),false);
  assert.equal(errors.length,1);
  assert.ok(tracks[0].stopped);
});

test('do not submit half a command when its spoken correction fails recognition',async t=>{
  const first=Promise.withResolvers();
  let turn=0;
  const {phrase,sent}=await open(t,async()=>{
    switch (++turn) {
      case 1:return first.promise;
      case 2:throw new Error('unknown',{cause:'uncertain-language'});
      default:return 'new request';
    }
  });
  phrase();
  phrase();
  first.resolve('send to everyone');
  await tick();
  assert.deepEqual(sent,[]);
  phrase();
  await tick();
  assert.deepEqual(sent,['new request']);
});

test('a late transcription cannot update a draft after it was cancelled',async t=>{
  const late=Promise.withResolvers();
  const {recognition,phrase,tracks}=mic(t,()=>late.promise);
  const updates=[];
  const stop=dictate('pl-PL',text=>updates.push(text),assert.fail,undefined,false,{recognition});
  await tick();
  phrase();
  const sending=stop.finish();
  stop();
  late.resolve('old draft');
  assert.equal(await sending,false);
  await tick();
  assert.deepEqual(updates,[]);
  assert.ok(tracks[0].stopped);
});

test('dictation appends repeated phrases and finishes the last phrase before release',async t=>{
  const {recognition,phrase,feed,tracks}=mic(t,async()=>'tak');
  const updates=[];
  const stop=dictate('pl-PL',text=>updates.push(text),assert.fail,undefined,false,{recognition});
  t.after(stop);
  await tick();
  phrase();
  await tick();
  assert.deepEqual(updates,['tak']);
  assert.equal(tracks[0].stopped,false);
  feed(440);
  await stop.finish();
  assert.deepEqual(updates,['tak','tak tak']);
  assert.equal(tracks[0].stopped,true);
});

test('playback leaking back into the mic is not an interruption',async t=>{
  const {recognition,feed}=mic(t,assert.fail);
  const rec=new recognition();
  t.after(()=>rec.abort());
  let starts=0;
  rec.onspeechstart=()=>starts++;
  await rec.start();
  const output=Float32Array.from({length:16000},(_,i)=>.25*Math.sin(i*i*.00007));
  const context={currentTime:0};
  rec.monitorPlayback({sampleRate:16000,getChannelData:()=>output},context);
  for(let i=0;i<8000;i+=320) {
    context.currentTime=(i+320)/16000+.085;
    feed(20,output.slice(i,i+320).map(x=>x*.25));
  }
  assert.equal(starts,0);
  feed(200);
  assert.equal(starts,1);
});

test('worklet sends time for silent Firefox quanta instead of leaving a phrase open forever',async t=>{
  let Capture;
  globalThis.sampleRate=16000;
  globalThis.AudioWorkletProcessor=class {};
  globalThis.registerProcessor=(_,processor)=>{Capture=processor};
  t.after(()=>{
    delete globalThis.registerProcessor;
    delete globalThis.sampleRate;
    delete globalThis.AudioWorkletProcessor;
  });
  await import('../../web/voice/capture.js');
  const capture=new Capture();
  const frames=[];
  capture.port={postMessage:samples=>frames.push(samples.slice())};
  for(let i=0;i<5;i++)capture.process([[]],[ [new Float32Array(128)] ]);
  assert.equal(frames.length,2);
  assert.ok(frames.every(frame=>frame.every(x=>x===0)));
});

test('once the user cuts in, matching sounds in the rest of the sentence survive',async t=>{
  const clips=[];
  const {recognition,feed,silence}=mic(t,async pcm=>{clips.push(pcm);return 'a new question'});
  const rec=new recognition();
  t.after(()=>rec.abort());
  await rec.start();
  const output=Float32Array.from({length:16000},(_,i)=>.25*Math.sin(i*i*.00007));
  const context={currentTime:0};
  rec.monitorPlayback({sampleRate:16000,getChannelData:()=>output},context);
  feed(200);
  for(let i=0;i<6400;i+=320) {
    context.currentTime=(i+320)/16000+.085;
    feed(20,output.slice(i,i+320).map(x=>x*.25));
  }
  feed(800,silence);
  assert.ok(clips[0].subarray(3500,9500).some(x=>x>200));
});

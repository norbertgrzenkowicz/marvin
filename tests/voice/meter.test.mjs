import test from 'node:test';
import assert from 'node:assert/strict';
import { startMeter, level } from '../../web/voice/meter.js';
import { dictate } from '../../web/voice/index.js';

test('dictation previews unfinished words without treating them as a completed phrase',t=>{
  let rec;
  const saved=globalThis.SpeechRecognition;
  globalThis.SpeechRecognition=class { start(){rec=this} abort(){} };
  t.after(()=>{globalThis.SpeechRecognition=saved});
  const previews=[],finals=[];
  const stop=dictate('en-US',text=>finals.push(text),assert.fail,undefined,false,{preview:text=>previews.push(text)});
  t.after(stop);
  rec.onresult({results:[{0:{transcript:'good mor'},isFinal:false}]});
  assert.deepEqual(previews,['good mor']);
  assert.deepEqual(finals,[]);
  rec.onresult({results:[{0:{transcript:'good morning'},isFinal:true}]});
  assert.deepEqual(finals,['good morning']);
});

test('quiet samples become dots, louder signals grow and clipping stays bounded',()=>{
  const signal = amplitude => Float32Array.of(amplitude,-amplitude);
  assert.equal(level(signal(0.001)),0);
  assert.ok(level(signal(0.01))>0);
  assert.ok(level(signal(0.2))>level(signal(0.01)));
  assert.equal(level(signal(1)),1);
});

test('hanging up before microphone permission resolves releases the late stream',async()=>{
  const pending=Promise.withResolvers();
  let stopped=0;
  const canvas={hidden:true};
  const stop=startMeter(canvas,{mediaDevices:{getUserMedia:()=>pending.promise}});
  stop();
  pending.resolve({getTracks:()=>[{stop(){stopped++}}]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stopped,1);
  assert.equal(canvas.hidden,true);
});

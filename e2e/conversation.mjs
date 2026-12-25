import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium,firefox} from 'playwright-core';

const [model,english,engine='chromium'] = process.argv.slice(2);
assert.ok(model && english,'Pass a multilingual Whisper model and whisper.cpp jfk.wav');
const proof=join('var','proof',`conversation-${engine}-${Date.now()}`);
await mkdir(proof,{recursive:true});
const dir=await mkdtemp(join(tmpdir(),'marvin-conversation-'));
const app=spawn('bin/marvin',['-listen','127.0.0.1:0','-db',join(dir,'test.db'),'-provider','local'],{
  env:{PATH:process.env.PATH,HOME:process.env.HOME,MARVIN_WHISPER_MODEL:model},
});
const exited=once(app,'exit');
let browser;
try {
  let url;
  for await (const chunk of app.stderr.iterator({destroyOnReturn:false})) {
    url=chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if(url)break;
  }
  app.stderr.on('data',d=>console.log(d.toString().slice(0,200)));
  assert.ok(url);
  const state=()=>fetch(url+'/api/state').then(r=>r.json());
  const initial=await state();
  assert.ok(initial.whisper && initial.jacek==='local' && !initial.messages.length);
  assert.deepEqual(initial.bots.map(b=>b.provider),['local','local']);
  for (const asset of ['app.js','voice/segments.js','voice/local.js','voice/index.js','voice/player.js','voice/capture.js']) {
    assert.ok(await (await fetch(`${url}/${asset}`)).text()===await readFile(`web/${asset}`,'utf8'),`rebuild bin/marvin: stale ${asset}`);
  }
  const post=(path,body)=>fetch(url+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const preview=await post('speech/preview',{language:'pl-PL',voice:'ivona:jacek',speed:1});
  assert.equal(preview.headers.get('x-marvin-voice'),'ivona:jacek');
  const pl=Buffer.from(await preview.arrayBuffer()).toString('base64');
  const prompt=join(dir,'recall.wav');
  execFileSync(join(homedir(),'Library/Application Support/Marvin/ivona-jacek/speak'),[prompt,'1'],{input:'Co pamiętasz?',timeout:6000});
  const recall=(await readFile(prompt)).toString('base64');
  const en=execFileSync('ffmpeg',['-v','error','-i',english,'-t','3.2','-f','wav','-']).toString('base64');
  browser=await ({chromium,firefox})[engine].launch(engine==='firefox'?{firefoxUserPrefs:{'media.autoplay.default':0}}:{});
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  page.setDefaultTimeout(20000);
  await page.addInitScript(()=>{
    const tracks=[],starts=[],stops=[],peaks=[];
    let mic;
    const begin=AudioBufferSourceNode.prototype.start;
    const stop=AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.start=function(...args){
      if(this.context!==mic){
        starts.push(performance.now());
        peaks.push(this.buffer.getChannelData(0).reduce((max,x)=>Math.max(max,Math.abs(x)),0));
        const echo=mic.createBufferSource();
        echo.buffer=this.buffer;
        const gain=mic.createGain();
        gain.gain.value=.18;
        echo.connect(gain).connect(window.input);
        begin.call(echo,mic.currentTime+.087);
        this.addEventListener('ended',()=>stop.call(echo,mic.currentTime+.087),{once:true});
      }
      return begin.apply(this,args);
    };
    AudioBufferSourceNode.prototype.stop=function(...args){
      if(this.context!==mic)stops.push(performance.now());
      return stop.apply(this,args);
    };
    const Context=window.AudioContext;
    navigator.mediaDevices.getUserMedia=async()=>{
      mic=new Context();
      await mic.resume();
      const dest=mic.createMediaStreamDestination();
      tracks.push(...dest.stream.getTracks());
      window.input=dest;
      return dest.stream;
    };
    window.playFixture=async base64=>{
      const source=mic.createBufferSource();
      source.buffer=await mic.decodeAudioData(Uint8Array.from(atob(base64),c=>c.charCodeAt(0)).buffer);
      source.connect(window.input);
      const start=performance.now();
      source.start();
      return new Promise(resolve=>{source.onended=()=>resolve({start,end:performance.now()})});
    };
    window.logAudio=()=>({tracks:tracks.map(t=>t.readyState),starts,stops,peaks,inputState:mic.state});
  });
  const transcriptions=[];
  const now=()=>page.evaluate(()=>performance.now());
  const began=new Map();
  page.on('request',r=>{
    if(r.url().includes('/api/transcribe?'))began.set(r,performance.now());
  });
  console.log('Evidence:',proof);
  page.on('response',async r=>{
    if (r.url().includes('/api/transcribe?')) {
      const text=await r.text();
      const ms=Math.round(performance.now()-began.get(r.request()));
      transcriptions.push({status:r.status(),ms,...(r.ok()?JSON.parse(text):{text})});
      console.log(r.status(),ms+'ms',text.trim());
    }
  });
  const play=clip=>page.evaluate(data=>playFixture(data),clip);
  const by=id=>page.getByTestId(id);
  const snapshot=name=>page.screenshot({path:join(proof,name+'.png')});
  await page.goto(url);
  await by('bot-marvin').waitFor();
  await by('composer').fill('Test: ');
  await page.click('#mic');
  await page.locator('#dictation-meter').waitFor();
  const pending=page.waitForRequest(r=>r.url().includes('/api/transcribe?'));
  await play(pl);
  await snapshot('after-speaking');
  await pending;
  const decoding=await now();
  await by('composer').fill('Edited: ');
  assert.ok(await page.locator('#dictation-meter').isVisible(),'editing the live draft stopped capture');
  const englishAudio=play(en);
  await page.waitForFunction(()=>/pizz/i.test(document.querySelector('#draft').value));
  const msToDraft=Math.round(await now()-decoding);
  await snapshot('draft');
  await englishAudio;
  assert.equal((await state()).jobs.length,0);
  const receipt=Promise.withResolvers();
  const sending=page.waitForRequest('**/api/message');
  await page.route('**/api/message',async route=>{
    const response=await route.fetch();
    await receipt.promise;
    await route.fulfill({response});
  },{times:1});
  await by('send').click();
  await sending;
  const locked=await page.locator('#mic').isDisabled();
  receipt.resolve();
  await page.waitForFunction(()=>!document.querySelector('#draft').value && !document.querySelector('#mic').disabled);
  assert.ok(locked,'the outgoing draft must not become the next dictation prefix');
  await by('message-user').waitFor();
  const draft=(await state()).jobs;
  assert.equal(draft.length,1);
  assert.match(draft[0].text,/^Edited: Dobry.*pizz.*(fellow|american)/i);
  const seed=await post('message',{botId:'marvin',id:'agenda',text:'/remember meeting=Przygotuj proszę szczegółowy raport z dzisiejszego spotkania i podaj listę uczestników.'});
  assert.ok(seed.ok);
  await page.waitForFunction(async()=> (await (await fetch('/api/state')).json()).memories.length===1);
  await by('voice').click();
  await page.locator('.vc-meter').waitFor();
  await by('voice-input').fill('/recall');
  await by('voice-send').click();
  await page.locator('dialog[data-state="speaking"] .vc-meter').waitFor();
  await page.waitForFunction(()=>performance.now()-logAudio().starts[0]>=1400);
  assert.deepEqual(await page.evaluate(()=>logAudio().stops),[],'Marvin should ignore his own speaker output');
  await snapshot('speaking');
  const submitted=page.waitForResponse('**/api/message');
  const {start:onset,end}=await play(pl);
  const {starts,stops}=await page.evaluate(()=>logAudio());
  assert.ok(starts.length && stops.length);
  const interruptMs=Math.round(stops[0]-onset);
  assert.ok(interruptMs>0 && interruptMs<550,`stopped in ${interruptMs} ms`);
  assert.ok((await submitted).ok());
  await page.waitForFunction(()=>logAudio().starts.length>=2);
  const reply=await page.evaluate(()=>logAudio());
  assert.ok(reply.peaks[1]>.01,'the spoken reply must be audible');
  const msToReply=Math.round(reply.starts[1]-end);
  assert.ok(msToReply>0,'reply started before the end of recorded input');
  await by('hang-up').click();
  const interruption=(await state()).jobs.find(j=>j.channel==='voice' && j.text!=='/recall');
  assert.match(interruption.text,/^Dobry.*pizz/i);
  assert.deepEqual(transcriptions.map(t=>t.language),['pl','en','pl']);
  await by('voice').click();
  await page.locator('.vc-meter').waitFor();
  const ask=await play(recall);
  await page.waitForFunction(()=>logAudio().starts.length>=3);
  const spoken=await page.evaluate(()=>logAudio());
  const recallMs=Math.round(spoken.starts[2]-ask.end);
  assert.ok(recallMs>0 && spoken.peaks[2]>.01);
  await by('hang-up').click();
  const {jobs,messages}=await state();
  assert.equal(jobs.length,5);
  const command=jobs.find(j=>/^co pamiętasz[.?!]*$/i.test(j.text));
  assert.equal(command?.status,'done',JSON.stringify(transcriptions));
  assert.match(messages.find(m=>m.jobId===command.id && m.role==='assistant').text,/dzisiejszego spotkania/);
  await by('composer').fill('Keep in Marvin');
  await page.click('#mic');
  await page.locator('#dictation-meter').waitFor();
  const held=Promise.withResolvers();
  const switching=page.waitForRequest(r=>r.url().includes('/api/transcribe?'));
  await page.route(/\/api\/transcribe\?/,async route=>{
    await held.promise;
    await route.abort();
  },{times:1});
  await play(pl);
  await by('send').click();
  await switching;
  await by('bot-scout').click();
  held.resolve();
  await page.waitForFunction(()=>!document.querySelector('#send').disabled);
  assert.equal(await by('composer').inputValue(),'');
  await by('bot-marvin').click();
  assert.equal(await by('composer').inputValue(),'Keep in Marvin');
  assert.equal((await state()).jobs.length,jobs.length);
  const audio=await page.evaluate(()=>logAudio());
  assert.ok(audio.tracks.every(t=>t==='ended'));
  assert.deepEqual(errors,[]);
  const evidence={engine,msToDraft,msToReply,recallMs,interruptMs,audio,transcriptions,jobs:jobs.map(j=>[j.channel,j.text])};
  console.log({proof,msToDraft,msToReply,recallMs,interruptMs,audio});
  await writeFile(join(proof,'result.json'),JSON.stringify(evidence,null,2));
}finally{
  await browser?.close();
  app.kill();
  await exited;
  await rm(dir,{recursive:true,force:true});
}

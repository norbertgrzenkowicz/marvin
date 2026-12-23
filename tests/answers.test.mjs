import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom, makeEvent } from './graph/dom.mjs';
import { installAudio, uninstallAudio } from './voice/fakes.mjs';
import { deliverReply } from '../web/sync.js';

const first = {id:`act_${'a'.repeat(32)}`,flowId:'inspect',name:'Inspect CI'};
const second = {id:`act_${'b'.repeat(32)}`,flowId:'logs',name:'Read logs'};
const comparison = {kind:'comparison',before:82,after:83,rows:[
  {label:'Login',before:true,after:false},
  {label:'Checkout',before:false,after:true},
]};
const sources = {kind:'sources',before:'701',after:'716'};
const offers = (...choices) => ({kind:'actions',choices});
const report = (...blocks) => ({
  id:'m1',botId:'marvin',jobId:'j1',channel:'voice',role:'assistant',at:10,
  spoken:'Login started failing in build 83, and checkout recovered.',
  text:'Full report. Login failed. Checkout passed. Sources: CI runs 701 and 716.',
  answer:{version:1,blocks:blocks.length ? blocks : [comparison,sources,offers(first)]},
});
const tick = () => new Promise(resolve=>setImmediate(resolve));
let instance = 0;

async function chat(messages, respond, storage = {}, history = []) {
  const doc = installDom();
  const html = readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
  doc.body.append(doc.createElement('main'));
  for (const [,tag,id] of html.matchAll(/<(\w+) [^>]*?\bid="([^"]+)"/g)) {
    const node = doc.createElement(tag);
    node.id = id;
    doc.body.append(node);
  }
  doc.getElementById('chat-search').append(doc.createElement('button'));
  const state = {messages,jobs:[],bots:[{id:'marvin',name:'Marvin'},{id:'scout',name:'Scout'}]};
  const connection = {online:true};
  const posts = [], utterances = [];
  let events;
  const phone = {matches:false};
  Object.assign(globalThis,{
    window:globalThis,matchMedia:()=>phone,sessionStorage:Object.assign(storage,{getItem:()=>null}),
    EventSource:class {constructor(){events=this;}},
    SpeechSynthesisUtterance:class {constructor(text){this.text=text;}},
    speechSynthesis:{speak:u=>utterances.push(u),cancel(){},getVoices:()=>[]},
    fetch:async (path,init)=>{
      if (path==='/api/state') {
        if (!connection.online) throw Error('Disconnected');
        return Response.json(state);
      }
      if (path.startsWith('/api/history?')) return Response.json(history);
      const body = JSON.parse(init.body);
      posts.push({path,body});
      return respond?.(path,body,state) ?? Response.json({id:body.id});
    },
  });
  await import(`../web/app.js?chat=${++instance}`);
  await tick();
  const get = id=>doc.querySelector(`[data-testid="${id}"]`);
  assert.ok(get('message-assistant'), 'Chat loaded');
  return {doc,get,state,posts,utterances,connection,phone,refresh:()=>events.onmessage()};
}

test('live delivery uses short speech independently of detail; legacy messages retain their text',()=>{
  const heard = [];
  const call = {reply:(text,id)=>heard.push([text,id])};
  deliverReply({},call,report());
  deliverReply({},call,{...report(),answer:undefined});
  deliverReply({},call,{jobId:'j2',text:'Ordinary answer',spoken:' '});
  deliverReply({},call,{jobId:'j3',text:'Fallback',spoken:'ą'.repeat(257)});
  assert.deepEqual(heard,[[report().spoken,'j1'],[report().spoken,'j1'],['Ordinary answer','j2'],['Fallback','j3']]);
});

const clip = engine => new Response(new Uint8Array([1,2]), {headers:{'Content-Type':'audio/wav','X-Marvin-Voice':engine}});

test('a report can be replayed from the thread after the incoming banner is gone',async t=>{
  const audio = installAudio();
  t.after(uninstallAudio);
  const {doc,posts,get} = await chat([{...report(),answer:null,channel:'call'}],()=>clip('ivona:jacek'));
  const play = doc.querySelectorAll('button').find(b=>b.textContent==='Play report');
  assert.ok(play);
  play.click();
  await tick();
  assert.equal(audio.sources[0].started,true);
  assert.equal(posts[0].body.jobId,'j1');
  assert.equal(posts.length,1);
  assert.equal(get('mic-off').hidden,false);
  get('hang-up').click();
});

test('activity summarizes the question in its language without repeating it in chat or the inbox',async()=>{
  const {doc,state,refresh,get}=await chat([report()]);
  const activity=doc.getElementById('activity');
  for (const [language,text,summary] of [
    ['en-US','jaki jest ostatni mejl ktory dostalem?','Sprawdzam ostatnią wiadomość'],
    ['en-US','Pokaż mi najnowszego e-maila','Sprawdzam ostatnią wiadomość'],
    ['en-US','Jaki był mój ostatni mail?','Sprawdzam ostatnią wiadomość'],
    ['pl-PL','What was my last email?','Checking your latest email'],
    ['pl-PL','Draft an email to Alex','Drafting your email'],
    ['en-US','Sprawdz moj kalendarz na jutro','Sprawdzam Twój kalendarz'],
    ['pl-PL','Hey, something, please.','Thinking it through'],
    ['en-US','Co o tym myślisz?','Zastanawiam się nad tym'],
    ['pl-PL','/sessions','Sprawdzam aktywne sesje'],
    ['en-US','/tool deployment_status {}','Checking deployment status'],
    ['en-US','/tool lookup {"query":"ostatnia wiadomość"}','Running a tool'],
  ]) {
    state.bots[0].language=language;
    state.jobs=[{id:'current',botId:'marvin',text,status:'running',channel:'chat'}];
    await refresh();
    assert.equal(activity.textContent,summary);
    assert.equal(get('bot-marvin').querySelector('.preview').textContent,summary);
    const stop=activity.querySelector('button');
    assert.equal(stop.getAttribute('aria-label'),'Stop task');
    assert.ok(!stop.title.includes(text));
  }
});

test('Stop distinguishes identical tasks and keeps its target when the queue changes',async()=>{
  const {doc,state,refresh,posts}=await chat([report()]);
  const job={botId:'marvin',text:'/tool release_status {"build":83}',channel:'chat',status:'queued'};
  state.jobs=[{...job,id:'waiting'}, {...job,id:'running',status:'running',progress:'Scout · 1 of 2',channel:'voice'}];
  await refresh();
  const activity=doc.getElementById('activity');
  const [running,waiting]=activity.children;
  assert.match(running.textContent,/Checking release status/);
  assert.doesNotMatch(activity.textContent,/Voice|Chat|Scout|1 of 2|Stop|Working|build/);
  assert.match(running.querySelector('button').getAttribute('aria-description'),/release status.*Scout.*Voice/i);
  waiting.querySelector('button').focus();
  state.jobs.unshift({...job,id:'later'});
  await refresh();
  assert.equal(new Set(activity.children.map(row=>row.textContent)).size,3);
  const stops=activity.querySelectorAll('button');
  assert.equal(new Set(stops.map(button=>button.getAttribute('aria-label'))).size,3);
  const spoken=[stops[1].getAttribute('aria-label'),stops[1].getAttribute('aria-description')].join(' ');
  assert.equal(spoken.match(/Checking release status/g)?.length,1);
  assert.equal(doc.activeElement,stops[1]);
  doc.activeElement.click();
  await tick();
  assert.deepEqual(posts,[{path:'/api/cancel',body:{id:'waiting',botId:'marvin'}}]);
  state.jobs=[];
  await refresh();
  assert.equal(activity.children.length,0);
});

test('a stopped external action lets me copy the original request without running it again',async t=>{
  const stopped='The service stopped during an action. Check its result before retrying.';
  const {state,refresh,posts,get}=await chat([{...report(),answer:null,spoken:null,text:stopped}]);
  state.jobs=[{id:'j1',botId:'marvin',text:'/tool save {"build":83}',status:'failed',error:stopped}];
  await refresh();
  const warning=get('message-assistant');
  assert.ok(!warning.querySelector('time'),'The shared time marker already dates this warning');
  assert.match(warning.textContent,/save/i);
  assert.match(get('bot-marvin').textContent,/Result unknown/);
  assert.ok(get('bot-marvin').querySelector('time')?.textContent,'Keep the activity time when the result is unknown');
  assert.doesNotMatch(get('bot-marvin').textContent,/Failed/);
  assert.match(warning.querySelector('summary').textContent,/request/i);
  assert.match(warning.querySelector('details').textContent,/build.*83/);
  const copy=warning.querySelector('button');
  assert.ok(copy,'the original request can be copied');
  let copied;
  Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>{copied=text;}},configurable:true});
  t.after(()=>delete navigator.clipboard);
  copy.click();
  assert.equal(copied,'/tool save {"build":83}');
  const checked=get('mark-checked');
  assert.ok(checked,'Record a destination check without repeating the write');
  checked.click();
  assert.match(warning.textContent,/Checked by you/);
  assert.match(get('bot-marvin').textContent,/Checked/);
  assert.doesNotMatch(get('bot-marvin').textContent,/Failed|Result unknown/);
  checked.click();
  assert.match(get('bot-marvin').textContent,/Result unknown/);
  assert.equal(posts.length,0);
});

test('a conversation groups rapid turns but dates a new exchange after inactivity',async()=>{
  const messages = [0,1000,2000,3000,4000,602000].map((at,i)=>({...report(),role:i===5?'assistant':'user',answer:null,id:`m${i}`,channel:'chat',at}));
  const {doc} = await chat(messages);
  assert.equal(doc.getElementById('thread').querySelectorAll('time').length,2);
});

test('remote bot deletion ends playback and restores the surviving chat’s own draft', async t=>{
  const audio = installAudio();
  t.after(uninstallAudio);
  const {doc,get,state,refresh} = await chat([report()],()=>clip('ivona:jacek'));
  const draft = doc.getElementById('draft');
  get('bot-scout').click();
  draft.value = 'Scout draft';
  get('bot-marvin').click();
  draft.value = 'Marvin draft';
  doc.querySelector('.answer-listen').click();
  await tick();
  assert.equal(audio.sources[0].started,true);
  state.bots.shift();
  state.messages = [];
  await refresh();
  assert.equal(draft.value,'Scout draft');
  assert.equal(audio.sources[0].stopped,true);
  assert.ok(!get('hang-up'));
  assert.ok(!get('message-assistant'));
});

test('Play summary reads only the stored conclusion beside the checks and sources',async t=>{
  const audio = installAudio();
  t.after(uninstallAudio);
  const {get,doc,posts,utterances} = await chat([report()],()=>clip('ivona:jacek'));
  assert.ok(get('message-assistant').textContent.startsWith(report().spoken));
  assert.deepEqual(get('answer-comparison').querySelectorAll('tr').map(row=>row.children.map(c=>c.textContent)),[
    ['Check','Build 82CI 701','Build 83CI 716'],['Login','Passed','Failed'],['Checkout','Failed','Passed'],
  ]);
  assert.equal(get('answer-sources').querySelector('summary').textContent,'Results by CI run');
  assert.match(get('answer-sources').textContent,/Build 82 · CI run 701Failed: Checkout.*Build 83 · CI run 716Failed: Login/);
  assert.match(get('answer-sources').textContent,/CI run 701.*Passed: Login.*CI run 716.*Passed: Checkout/);
  const copiedRuns=[];
  Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>copiedRuns.push(text)},configurable:true});
  t.after(()=>delete navigator.clipboard);
  for (const copy of get('answer-sources').querySelectorAll('button')) {
    assert.match(copy.textContent,/Copy ID/,'Distinguish copying a run ID from copying all results');
    copy.click();
  }
  assert.deepEqual(copiedRuns,['701','716']);
  assert.equal(get('investigate').textContent,'Investigate build 83');
  const listen = doc.querySelector('.answer-listen');
  assert.equal(listen.textContent,'Play summary');
  try {
    listen.click();
    await tick();
    assert.equal(doc.querySelector('.vc-reply-text').textContent,report().spoken);
    assert.equal(audio.sources[0].started,true);
    const lateEnd = audio.sources[0].onended;
    get('interrupt').click();
    assert.equal(audio.sources[0].stopped,true);
    get('hang-up').click();
    listen.click();
    await tick();
    lateEnd();
    assert.equal(get('voice-call').getAttribute('data-state'),'speaking');
    audio.sources[1].onended();
    assert.equal(get('interrupt').hidden,true);
    assert.deepEqual(utterances,[]);
    assert.deepEqual(posts,Array(2).fill({path:'/api/speech',body:{botId:'marvin',jobId:'j1'}}));
  } finally { get('hang-up')?.click(); }
});

test('report time reflects the sender’s saved speed without fetching any audio',async()=>{
  const {doc,posts,state,refresh}=await chat([report()]);
  const text='Szczegóły planu'.repeat(60);
  state.bots.forEach((bot,i)=>Object.assign(bot,{notify:true,speed:i===0?0.6:1.5}));
  for (const {id:botId} of state.bots) {
    state.messages.push({...report(),id:botId,jobId:botId,botId,text,spoken:null,answer:null,channel:'call'});
    await refresh();
    const offer=doc.getElementById('incoming');
    assert.match(offer.textContent,botId==='marvin'?/≈2 min/:/≈40 sec/);
    offer.querySelector('.dismiss-report').click();
  }
  assert.deepEqual(posts,[]);
});

test('an incoming report rejects device audio and replays the same stored job without a submission',async t=>{
  const audio = installAudio();
  t.after(uninstallAudio);
  let engine='system';
  const {doc,get,posts,state,refresh,utterances} = await chat([{...report(),answer:null}],()=>clip(engine));
  state.bots[1].notify=true;
  state.messages.push({...report(),id:'incoming',botId:'scout',channel:'call'});
  await refresh();
  assert.match(doc.getElementById('incoming').textContent,/≈\d+ sec/);
  assert.equal(posts.length,0,'Show an estimate before requesting speech');
  doc.querySelector('#incoming .primary').click();
  try {
    assert.equal(doc.querySelector('.vc-name').textContent,'Scout');
    assert.equal(get('mic-off').hidden,false);
    assert.equal(doc.querySelector('.vc-reply-text').textContent,report().spoken);
    await tick();
    assert.equal(audio.sources.length,0);
    assert.equal(get('play-again').hidden,false);
    engine='ivona:jacek';
    get('play-again').click();
    await tick();
    assert.equal(audio.sources[0].started,true);
    assert.deepEqual(utterances,[]);
    assert.deepEqual(posts,Array(2).fill({path:'/api/speech',body:{botId:'scout',jobId:'j1'}}));
  } finally { get('hang-up')?.click(); }
});

test('opening a queued report in chat defers the first offer and consumes only the chosen report',async t=>{
  installAudio();
  t.after(uninstallAudio);
  const {doc,get,posts,state,refresh}=await chat([report()],()=>clip('ivona:jacek'));
  state.bots.forEach(b=>b.notify=true);
  const call={...report(),channel:'call',answer:null};
  state.messages.push({...call,id:'a',jobId:'first',botId:'scout'},{...call,id:'b',jobId:'second'});
  await refresh();
  const incoming=doc.getElementById('incoming');
  assert.match(incoming.textContent,/Scout/);
  const play=doc.querySelector('.call').querySelector('.answer-listen');
  assert.equal(play.textContent,'Play report');
  play.click();
  try {
    await tick();
    assert.deepEqual(posts,[{path:'/api/speech',body:{botId:'marvin',jobId:'second'}}]);
    assert.equal(incoming.hidden,true,'Do not cover playback with a different offer');
  } finally { get('hang-up')?.click(); }
  assert.equal(incoming.hidden,false);
  assert.match(incoming.textContent,/Scout/);
  incoming.querySelector('.dismiss-report').click();
  assert.equal(incoming.hidden,true,'The already played report must not ring again');
});

test('an incoming report cannot play through another bot when the owner disappears',async()=>{
  const {doc,get,posts,utterances,state,refresh} = await chat([report()]);
  state.bots[1].notify=true;
  state.messages.push({...report(),id:'incoming',botId:'scout',channel:'call'});
  await refresh();
  state.bots.pop();
  state.messages.pop();
  await refresh();
  const incoming = doc.getElementById('incoming');
  try {
    if (!incoming.hidden) incoming.querySelector('.primary').click();
    assert.deepEqual(utterances,[]);
    assert.deepEqual(posts,[]);
    assert.equal(get('voice-call'),null);
    assert.equal(incoming.hidden,true);
  } finally { get('hang-up')?.click(); }
});

test('unknown, contradictory, malformed or oversized reports fall back to text without actions',async()=>{
  const invalid = [
    {...report(),answer:{...report().answer,version:2}},
    {...report(),answer:null}, {...report(),spoken:42},
    report(comparison),report(comparison,null),report(comparison,sources,sources),
    report({...comparison,before:83},sources), report({...comparison,after:'83'},sources),
    report({...comparison,after:2147483648},sources),
    report({...comparison,rows:[...comparison.rows,{label:'LOGIN',before:false,after:true}]},sources),
    ...['<img src=x>', 'Login ', 'ą'.repeat(51)].map(label=>report({...comparison,rows:[{label,before:false,after:true}]},sources)),
    report({...comparison,rows:[]},sources),report({...comparison,rows:[null]},sources),
    report({...comparison,rows:[{label:'Login',before:true,after:true}]},sources),
    report({...comparison,rows:[{label:'Login',before:true,after:0}]},sources),
    report({...comparison,rows:Array.from({length:33},(_,i)=>({...comparison.rows[0],label:`Check ${i}`}))},sources),
    report({...comparison,rows:[{...comparison.rows[0],label:'ą'.repeat(8500)}]},sources),
    report(comparison,{...sources,after:'701'}), report(comparison,{...sources,before:1}),
    report(comparison,{...sources,after:'https://example.com'}),
    report(comparison,sources,offers()),report(comparison,sources,offers(first,first)),
    report(comparison,sources,offers(...Array.from({length:9},(_,i)=>({...first,id:`act_${String(i).repeat(32)}`,name:`Name ${i}`,flowId:`flow${i}`})))),
    ...['act_1','act_'+ 'a'.repeat(33),'act_'+'A'.repeat(32),first.id.slice(4)].map(id=>report(comparison,sources,offers({...first,id}))),
    report(comparison,sources,offers({...first,flowId:''})),
    report(comparison,sources,offers({...first,name:42})),
    report(comparison,sources,offers({...first,name:'ą'.repeat(61)})),
    {...report(),investigation:{id:second.id,status:'running'}},
  ];
  const messages = invalid.map((m,i)=>({...m,id:`m${i}`}));
  const {doc,get,posts} = await chat([...messages,{...report(),id:'evidence',answer:report(comparison,sources).answer}]);
  assert.ok(get('answer-comparison'),'Valid evidence alone is still displayed');
  assert.equal(!!get('investigate'),false);
  assert.deepEqual(doc.querySelectorAll('.bubble').slice(0,-1).map(n=>n.textContent),messages.map(m=>m.text));
  assert.deepEqual(posts,[]);
});

test('history only admits the owning bot and reconciles a late reply even outside the jobs window',async()=>{
  const recent = Array.from({length:100},(_,i)=>({...report(),id:`new-${i}`,answer:null}));
  const other = {...report(),botId:'scout',text:'Private history',id:'other'};
  const {doc,get,state,refresh,posts} = await chat(recent,undefined,{},[other,report()]);
  doc.querySelector('.earlier').click();
  await tick();
  assert.doesNotMatch(doc.body.textContent,/Private history/);
  assert.ok(get('investigate'));
  state.messages.push({...other,jobId:first.id},{...report(),role:'user',jobId:first.id,id:'u1',answer:null});
  await refresh();
  assert.ok(get('investigate'));
  state.messages.push({...report(),jobId:first.id,id:'a1',answer:null,text:'Investigation result.'});
  await refresh();
  assert.equal(!!get('investigate'),false);
  assert.deepEqual(posts,[]);
});

for(const same of [true,false]) test(`a historical report reconciles a cancelled ${same?'retry':'competitor'} beyond the recent jobs window`,async()=>{
  const recent = Array.from({length:100},(_,i)=>({...report(),id:`new-${i}`,answer:null}));
  const old=report(comparison,sources,offers(first,second));
  const {doc,get,posts}=await chat(recent,()=>same?
    Response.json({id:first.id,investigation:{id:first.id,status:'cancelled'}}):
    Response.json({error:'Already used',investigation:{id:second.id,status:'cancelled'}},{status:409}),{},[old]);
  doc.querySelector('.earlier').click();
  await tick();
  const picker=doc.querySelector('.bubble select');
  picker.value=first.id;
  picker.onchange();
  get('investigate').click();
  await tick();
  assert.match(get('investigation-status').textContent,/stopped/i);
  assert.match(get('investigation-status').textContent,/No final report/);
  assert.match(get('investigation-status').textContent,/only once/);
  assert.equal(posts.length,1);
});

test('stopped investigations show only recorded elapsed time and the last reported step',async()=>{
  const run={id:first.id,status:'cancelled',progress:'Scout · Step 1 of 2',elapsedMs:12755};
  const {get,state,refresh}=await chat([{...report(),investigation:run}]);
  const status=()=>get('investigation-status').textContent;
  assert.match(status(),/Scout · Step 1 of 2/);
  assert.match(status(),/0:12/);
  assert.match(status(),/includes queue time/i);
  state.messages[0]={...report(),investigation:{...run,elapsedMs:null}};
  await refresh();
  assert.doesNotMatch(status(),/0:12|0:00/);
  assert.doesNotMatch(status(),/includes queue time/i);
});

test('a stopped investigation offers a fresh comparison without running the old action',async()=>{
  const stopped={...report(),investigation:{id:first.id,status:'cancelled'}};
  const {get,posts}=await chat([stopped]);
  assert.equal(posts.length,0);
  assert.ok(get('refresh-report'));
  await get('refresh-report').onclick();
  assert.equal(posts.length,1);
  assert.equal(posts[0].body.text,'/compare');
  assert.notEqual(posts[0].body.id,first.id);
  assert.match(get('investigation-status').textContent,/new report requested/i);
});

test('a rejected new comparison keeps the stopped reason and lets the user try again',async()=>{
  const stopped={...report(),investigation:{id:first.id,status:'cancelled'}};
  const {get,posts,refresh}=await chat([stopped],()=>Response.json({error:'Not accepted'},{status:403}));
  await get('refresh-report').onclick();
  await refresh();
  assert.match(get('investigation-status').textContent,/Investigation stopped/);
  assert.equal(get('refresh-report').textContent,'New comparison');
  assert.equal(posts.length,1);
});

test('a permission denial names the problem and retries the same investigation',async()=>{
  const {get,posts}=await chat([report()],()=>Response.json({error:'Check the server token.'},{status:403}));
  get('investigate').click();
  await tick();
  assert.match(get('investigation-status').textContent,/Check the server token/);
  get('investigation-status').querySelector('button').click();
  await tick();
  assert.equal(posts.length,2);
  assert.deepEqual(posts[0],posts[1]);
});

test('a definitive refresh rejection does not turn a changed workflow into expired results',async()=>{
  const {get}=await chat([report()],path=>path==='/api/investigate'
    ? Response.json({reason:'workflow'},{status:409}) : Response.json({error:'Not accepted'},{status:403}));
  get('investigate').click();
  await tick();
  assert.match(get('investigation-status').textContent,/Inspect CI.*workflow changed/i);
  assert.match(get('investigation-status').textContent,/No change log.*keeps this report/i);
  await get('refresh-report').onclick();
  assert.match(get('investigation-status').textContent,/Inspect CI.*workflow changed/i);
});

test('a concurrent choice wins over an ambiguous retry and Stop targets the winner',async()=>{
  const msg = report(comparison,sources,offers(first,{...second,name:first.name}));
  const {doc,get,posts} = await chat([msg],(path,body,s)=>{
    if (path==='/api/investigate') {
      s.messages[0].investigation={id:second.id,status:'running',progress:'Checking logs'};
      s.jobs.push({botId:'marvin',id:second.id,status:'running'});
      return Response.json({error:'Already used'},{status:409});
    }
  });
  const picker = doc.querySelector('.bubble select');
  assert.notEqual(picker.children[1].textContent,picker.children[2].textContent);
  picker.value=picker.children[1].value;
  picker.dispatchEvent(makeEvent('change'));
  get('investigate').click();
  await tick();
  assert.match(get('investigation-status').textContent,/Checking logs/);
  get('investigation-status').querySelector('button').click();
  await tick();
  assert.deepEqual(posts[1],{path:'/api/cancel',body:{id:second.id,botId:'marvin'}});
});

test('polling preserves disclosure, focus and explicit workflow; progress and Stop follow the winning bot and job',async()=>{
  const msg = report(comparison,sources,offers(first,second));
  const {doc,get,state,refresh,posts} = await chat([msg],(path,body,s)=>{
    if (path==='/api/investigate') s.jobs.push({botId:'marvin',id:body.id,status:'running',progress:'Scout · 1 of 2'});
    if (path==='/api/cancel') s.jobs.at(-1).status='cancelled';
  });
  const select = doc.querySelector('.bubble select');
  assert.ok(select,'Several offers need a choice');
  assert.equal(select.value,'');
  assert.equal(get('investigate').disabled,true);
  assert.deepEqual(select.children.slice(1).map(n=>n.textContent),['Inspect CI','Read logs']);
  select.value=select.children[2].value;
  select.dispatchEvent(makeEvent('change'));
  select.focus();
  get('answer-sources').open=true;
  const draft = doc.getElementById('draft');
  draft.value='Do not send';
  state.jobs.push({botId:'scout',id:second.id,status:'done'});
  state.bots[0].speed = 1.2;
  state.messages.push({...report(),id:'new',answer:null});
  await refresh();
  assert.equal(doc.activeElement===select,true);
  assert.equal(get('answer-sources').open,true);
  assert.deepEqual(posts,[]);
  const run = get('investigate');
  run.focus();
  run.click();
  run.click();
  await tick();
  assert.deepEqual(posts,[{path:'/api/investigate',body:{id:second.id,botId:'marvin',messageId:'m1',flowId:'logs',target:83}}]);
  assert.match(get('investigation-status').textContent,/Scout · 1 of 2/);
  const stop = get('investigation-status').querySelector('button');
  assert.equal(stop.textContent,'Stop');
  assert.equal(doc.activeElement===stop,true);
  state.jobs.at(-1).progress='Marvin · 2 of 2';
  await refresh();
  assert.equal(doc.activeElement===stop,true);
  assert.match(get('investigation-status').textContent,/Marvin · 2 of 2/);
  stop.click();
  await tick();
  assert.deepEqual(posts[1],{path:'/api/cancel',body:{id:second.id,botId:'marvin'}});
  assert.match(get('investigation-status').textContent,/stopped/i);
  assert.equal(draft.value,'Do not send');
});

test('lost receipt survives reload, never retries automatically and clears on same-bot historical confirmation',async()=>{
  const storage = {};
  const offline = ()=>{throw Error('offline');};
  const a = await chat([report()],offline,storage);
  assert.ok(a.get('investigate'));
  a.get('investigate').click();
  await tick();
  assert.match(a.get('investigation-status').textContent,/unconfirmed/i);
  const b = await chat([report()],offline,storage);
  await b.refresh();
  assert.equal(b.posts.length,0);
  const retry = b.get('investigation-status').querySelector('button');
  assert.match(retry.textContent,/Retry/);
  retry.click();
  await tick();
  assert.deepEqual(b.posts,[a.posts[0]]);
  b.state.messages[0].investigation={id:first.id,status:'done'};
  await b.refresh();
  assert.equal(b.get('investigate'),null);
  assert.doesNotMatch(b.doc.body.textContent,/unconfirmed|Retry/i);
  assert.equal(b.posts.length,1);
});

test('offline notice stays out of the Retry target and clears when the result arrives',async t=>{
  t.mock.method(console,'error',()=>{});
  const {doc,get,state,posts,connection,refresh} = await chat([report()],()=>{
    connection.online=false;
    throw Error('Disconnected');
  });
  get('investigate').click();
  await tick();
  const connectionShown = doc.getElementById('connection-status').textContent;
  const popup = doc.getElementById('notice').textContent;
  const pending = get('investigation-status').textContent;
  const retry = get('investigation-status').querySelector('button');
  connection.online=true;
  state.messages[0].investigation={id:first.id,status:'done'};
  state.messages.push({...report(),answer:null,id:'result',jobId:first.id,text:'The login test timed out.'});
  await refresh();
  assert.match(pending,/unconfirmed/i);
  assert.doesNotMatch(pending,/Reconnecting|when connected/i);
  assert.match(pending,/same request.*won’t run twice/i);
  assert.equal(retry.disabled,false);
  assert.equal(popup,'');
  assert.match(connectionShown,/Reconnecting/);
  assert.match(connectionShown,/Send and Retry.*may fail.*Nothing is queued/);
  assert.equal(doc.getElementById('connection-status').textContent,'');
  assert.ok(!get('investigation-status').hidden);
  assert.match(get('investigation-status').textContent,/Investigation complete/);
  assert.doesNotMatch(get('investigation-status').textContent,/Reconnecting/);
  assert.equal(posts.length,1);
});

test('opening a chat from the disconnected mobile inbox never brings a toast over Retry',async t=>{
  t.mock.method(console,'error',()=>{});
  const {doc,get,phone,connection,refresh,posts} = await chat([report()],()=>{throw Error('Disconnected');});
  phone.matches=true;
  connection.online=false;
  await refresh();
  get('bot-marvin').click();
  get('investigate').click();
  await tick();
  const retry = get('investigation-status').querySelector('button');
  retry.focus();
  connection.online=true;
  await refresh();
  assert.equal(doc.getElementById('notice').textContent,'');
  assert.equal(doc.getElementById('connection-status').textContent,'');
  assert.equal(doc.activeElement===retry,true);
  assert.equal(posts.length,1);
});

test('a conflict during a disconnect cannot deny a competing investigation', async t=>{
  t.mock.method(console,'error',()=>{});
  const {connection,get,state,refresh,posts} = await chat([report(comparison,sources,offers(first,second))],()=>{
    connection.online=false;
    return Response.json({error:'Conflict'},{status:409});
  });
  const picker=get('message-assistant').querySelector('select');
  picker.value=first.id;
  picker.onchange();
  get('investigate').click();
  await tick();
  const line=get('investigation-status').textContent;
  connection.online=true;
  state.messages[0].investigation={id:second.id,status:'running',progress:'Scout · 1 of 2'};
  await refresh();
  assert.match(line,/unconfirmed/i);
  assert.match(get('investigation-status').textContent,/Scout/);
  assert.equal(posts.length,1);
});

test('only a completed investigation reply carries its own report’s build and CI run',async t=>{
  const source={...report(),investigation:{id:first.id,status:'done'}};
  const turn={id:'m2',role:'user',text:'Investigate',jobId:first.id,channel:'chat',botId:'marvin',at:20};
  const reply={...turn,id:'m3',role:'assistant',text:'Timeout.'};
  const {doc,get,state,refresh}=await chat([source,turn,reply]);
  assert.equal(get('investigation-source')?.textContent,'Compare builds 82–83 · CI 716');
  assert.equal(get('listen-finding')?.textContent,'Play finding');
  assert.equal(get('investigation-source').tagName,'BUTTON');
  get('investigation-source').click();
  assert.equal(doc.activeElement,get('answer-comparison'));
  assert.ok(get('view-finding'));
  get('view-finding').click();
  assert.equal(doc.activeElement,get('investigation-source'));
  assert.equal(get('copy-finding').textContent,'Copy finding');
  let copied;
  Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>{copied=text;}},configurable:true});
  t.after(()=>delete navigator.clipboard);
  get('copy-finding').click();
  assert.equal(copied,'Timeout.');
  assert.equal(doc.querySelectorAll('[data-testid="investigation-source"]').length,1);
  assert.ok(get('investigation-source').parentNode.textContent.includes('Timeout.'));
  for (const other of [{...source,botId:'scout'},{...source,investigation:{id:first.id,status:'failed'}},
    {...source,investigation:{id:second.id,status:'done'}}]) {
    state.messages=[other,turn,reply];
    await refresh();
    assert.ok(!get('investigation-source'));
  }
});

test('only an unambiguous trace within a linked finding can be copied separately',async t=>{
  const source={...report(),investigation:{id:first.id,status:'done'}};
  const finding={id:'reply',role:'assistant',jobId:first.id,text:'Timeout. Trace bbea109f.',botId:'marvin',channel:'chat',at:10};
  const {get,state,refresh}=await chat([source,finding]);
  let copied;
  Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>{copied=text;}},configurable:true});
  t.after(()=>delete navigator.clipboard);
  assert.equal(get('copy-trace')?.getAttribute('aria-label'),'Copy trace ID bbea109f');
  get('copy-trace').click();
  assert.equal(copied,'bbea109f');
  get('copy-finding').click();
  assert.equal(copied,finding.text);
  for(const text of ['There is no trace.', 'Trace bbea109f. Trace 1234abcd.', 'Trace bbea109f-more.']) {
    state.messages=[source,{...finding,text}];
    await refresh();
    assert.ok(!get('copy-trace'));
  }
  state.messages=[finding];
  await refresh();
  assert.ok(!get('copy-trace'));
});

test('a stale investigation distinguishes replaced evidence from changed workflow assignments',async()=>{
  for (const [reason,notice] of [['workflow',/workflow changed/i],['report',/Report out of date/]]) {
    const {get,posts}=await chat([report()],()=>Response.json({error:'Refresh the report.',reason},{status:409}));
    get('investigate').click();
    await tick();
    assert.match(get('investigation-status').textContent,notice);
    assert.match(get('investigation-status').textContent,/latest builds/i);
    assert.equal(get('copy-report').textContent,'Copy original');
    assert.equal(get('listen').textContent,'Play original');
    const message=get('message-assistant').textContent;
    assert.ok(message.search(notice)<message.indexOf('CI 701'),'warn before showing the original report');
    const original=get('original-report');
    assert.match(message,/Previous report:/);
    assert.match(original.querySelector('summary').textContent,/82.*83/);
    assert.ok(original?.contains(get('answer-comparison')) && !original.open,'old results should require opening Original report');
    assert.ok(!original.contains(get('refresh-report')),'new comparison stays available outside the old evidence');
    assert.ok(!original.contains(get('report-headline')) && get('report-headline')?.textContent===report().spoken,'Keep the old conclusion visible as historical context');
    if (reason==='workflow') assert.match(get('investigation-status').textContent,/Inspect CI/);
    assert.equal(posts.length,1);
    assert.ok(get('refresh-report'));
  }
});

test('stale choice requires explicit refresh in the owning chat and leaves the draft focused',async()=>{
  const sent = Promise.withResolvers();
  const {doc,get,posts,refresh} = await chat([report()],path=>{
    if (path==='/api/investigate') return Response.json({error:'Workflow changed.'},{status:409});
    sent.resolve();
  });
  const draft = doc.getElementById('draft');
  draft.value='Draft';
  assert.ok(get('investigate'));
  get('investigate').click();
  draft.focus();
  await tick();
  await refresh();
  assert.equal(posts.length,1);
  assert.match(get('investigation-status').textContent,/Nothing started/);
  assert.equal(doc.activeElement===draft,true);
  get('refresh-report').click();
  await sent.promise;
  assert.equal(posts.length,2);
  assert.equal(posts[1].path,'/api/message');
  assert.deepEqual(posts[1].body,{id:posts[1].body.id,botId:'marvin',text:'/compare',channel:'chat'});
  assert.equal(draft.value,'Draft');
});

test('a lost refresh receipt is not a new report until that chat confirms the same job',async()=>{
  const sent = Promise.withResolvers();
  const {get,state,posts,refresh} = await chat([report()],(path,body)=>{
    if (path==='/api/investigate') return Response.json({error:'Expired.'},{status:409});
    sent.resolve(body.id);
    throw Error('Lost refresh receipt');
  });
  get('investigate').click();
  await tick();
  get('refresh-report').click();
  const id = await sent.promise;
  await tick();
  assert.match(get('investigation-status').textContent,/refresh unconfirmed/i);
  state.jobs.push({id,botId:'scout',status:'done'});
  await refresh();
  assert.ok(get('refresh-report'));
  state.jobs.push({id,botId:'marvin',status:'done'});
  await refresh();
  assert.equal(!!get('refresh-report'),false);
  assert.equal(posts.length,2);
});

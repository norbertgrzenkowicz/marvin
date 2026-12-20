import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomInt} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

const baseline='d2d5e4c';
const configDir=process.platform==='darwin'?join(homedir(),'Library/Application Support'):process.env.XDG_CONFIG_HOME||join(homedir(),'.config');
const jacek=join(configDir,'Marvin','ivona-jacek','speak');
const files=new Map(execFileSync('git',['ls-tree','-r','--name-only',baseline,'web'],{encoding:'utf8'})
  .trim().split('\n').map(path=>[path.slice(3),execFileSync('git',['show',`${baseline}:${path}`])]));
const cases=[
  ['Follow up',1080],['Follow up',375],['Inspect',320],['Inspect',840],
  ['Polski',375],['Polski',320],['Recovery',390],['Same checks',375],['Missing source data',390],['Quiet watch',390]
];

export async function checkTaste({base,proof,api,waitFor,comparison}){
  const browser=await chromium.launch();
  const bundle=join(proof,'pairs'), key=[], pages=[];
  await mkdir(bundle);
  const bot=(await api('state')).bots.find(b=>b.id==='marvin');
  try{
    for (const [i,[task,width]] of cases.entries()){
      const sample=comparison.sample();
      const polish=task==='Polski', silent=task==='Quiet watch', run=task==='Follow up';
      const lang=polish?'pl-PL':'en-US';
      await api('bot',{...bot,language:lang});
      if(polish) for(const b of [sample.before,sample.after]){
        b.results.find(c=>c.id==='login').label='Logowanie przez zewnętrznego dostawcę tożsamości';
        b.results.find(c=>c.id==='checkout').label='Płatność kartą';
      }
      if(task==='Recovery')sample.after.results.find(c=>c.id==='login').passed=true;
      if(task==='Same checks')sample.after.results=sample.before.results;
      comparison.supply(task==='Missing source data'?{}:sample);
      const id=`case-${i}`,question=polish?'Co się zmieniło w moich kompilacjach?':'What changed with my builds?';
      if(silent){
        const {id:r}=await api('routine',{botId:bot.id,name:'Builds',text:'/compare',due:1,every:60,enabled:true,onlyChanges:true});
        const state=await waitFor(s=>s.jobs.some(j=>j.routineId===r&&j.status==='done'));
        const jobs=state.jobs.filter(j=>j.routineId===r);
        assert.ok(!state.messages.some(m=>jobs.some(j=>j.id===m.jobId)));
        await api('remove',{kind:'routine',id:r});
      }else await api('message',{botId:bot.id,text:question,id,channel:'voice'});
      const state=silent?await api('state'):await waitFor(s=>s.messages.some(m=>m.jobId===id&&m.role==='assistant'));
      const report=state.messages.find(m=>m.jobId===id&&m.role==='assistant');
      assert.equal(Boolean(report?.answer),i<7);
      if(i===8)assert.equal(state.jobs.find(j=>j.id===id).status,'failed');
      const order=randomInt(2)?[true,false]:[false,true];
      const pair={task,width,report,sample,recordings:[]};
      key.push(pair);
      let html=`<section><h2>Pair ${i+1}</h2><div>`;
      for (const [side,old] of order.entries()){
        const name=`${i+1}-${side?'B':'A'}`;
        const recorded={name,client:old?baseline:'candidate',steps:[]};
        pair.recordings.push(recorded);
        const size={width,height:820};
        const context=await browser.newContext({viewport:size,hasTouch:width<721,reducedMotion:'reduce',recordVideo:{dir:proof,size}});
        const page=await context.newPage();
        const video=page.video();
        page.setDefaultTimeout(7500);
        const visible=new Set([id]);
        await page.route('**/*',async route=>{
          const req=route.request(),url=new URL(req.url());
          if(url.origin!==base)return route.abort();
          if(old && !url.pathname.startsWith('/api/')){
            const path=url.pathname==='/'?'/index.html':url.pathname;
            if(files.has(path))return route.fulfill({body:files.get(path),contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':path.endsWith('.svg')?'image/svg+xml':'text/html'});
          }
          if(url.pathname==='/api/state'){
            const response=await route.fetch();
            const snapshot=await response.json();
            snapshot.messages=snapshot.messages.filter(m=>visible.has(m.jobId)).map(m=>{
              if(old&&m.jobId===id) {delete m.investigation;delete m.answer;delete m.spoken;}
              return m;
            });
            snapshot.jobs=snapshot.jobs.filter(j=>visible.has(j.id));
            return route.fulfill({response,json:snapshot});
          }
          if(['/api/message','/api/investigate'].includes(url.pathname)){
            recorded.job=req.postDataJSON().id;
            visible.add(recorded.job);
          }
          return route.continue();
        });
        await page.goto(base);
        const by=test=>page.getByTestId(test);
        if(width<721)await by('bot-marvin').tap();
        await by('composer').waitFor();
        if(!silent){
          await by('message-assistant').waitFor();
          const speech=old?report.text:report.spoken||report.text;
          execFileSync(jacek,[join(bundle,`${name}.wav`),'1'],{input:speech,timeout:30000});
          recorded.engine='ivona:jacek';
          recorded.speech=speech;
        }
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        if(!old && report?.answer){
          const cells=by('answer-comparison').locator('thead th, td');
          const split=await cells.evaluateAll(nodes=>nodes.flatMap(node=>{
            const text=node.firstChild, range=document.createRange();
            return Array.from(text.textContent.matchAll(/\S+/g),match=>{
              range.setStart(text,match.index);
              range.setEnd(text,match.index+match[0].length);
              return range.getClientRects().length>1 ? match[0] : null;
            }).filter(Boolean);
          }));
          assert.deepEqual(split,[],`Split headers or outcomes at ${width}px: ${split}`);
        }
        await page.screenshot({path:join(bundle,`${name}.png`)});
        if(run){
          const step=async(locator,label)=>{
            await locator.click();
            recorded.steps.push(label);
          };
          if(old){
            await step(page.locator('#actions'),'Actions');
            await step(page.getByText('Run a workflow',{exact:true}),'Run a workflow');
            await step(by('run-flow').first(),'Run');
            await by('run-input').fill(report.text);
            recorded.steps.push('Enter evidence');
            await step(by('confirm-run'),'Confirm');
          }else await step(by('investigate'),'Investigate');
          const done=await waitFor(s=>!!recorded.job&&s.jobs.some(j=>j.id===recorded.job&&j.status==='done'));
          const reply=done.messages.find(m=>m.role==='assistant'&&m.jobId===recorded.job&&m.botId===bot.id);
          assert.match(reply.text,/Login timed out in build 83/);
          await page.locator(`[data-job="${recorded.job}"][data-testid="message-assistant"]`).waitFor();
          recorded.result=reply.text;
        }else if(!old&&report?.answer){
          await by('answer-sources').locator('summary').click();
          await page.screenshot({path:join(proof,`${name}-expanded.png`)});
        }
        await page.waitForTimeout(750);
        await context.close();
        await video.saveAs(join(bundle,`${name}.webm`));
        await video.delete();
        html+=`<article><h3>${side?'B':'A'}</h3><video controls preload="none" poster="${name}.png" src="${name}.webm"></video>${silent?'<p>Silent</p>':`<audio controls preload="none" src="${name}.wav"></audio>`}</article>`;
      }
      pages.push(html+'</div></section>');
      await writeFile(join(proof,'key.json'),JSON.stringify(key,null,2));
    }
    await writeFile(join(bundle,'index.html'),`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Answer review</title>
      <style>body{background:#151516;color:#eee;font:16px/1.5 system-ui;max-width:1280px;margin:auto;padding:16px}div{display:flex;flex-wrap:wrap;gap:12px}article{flex:1;min-width:min(100%,300px)}video,audio{width:100%;max-height:68vh}section{border-top:1px solid #444;margin-top:24px}</style>
      <h1>Which saved your attention?</h1><p>Choose A, B or tie. What changed? Was the next step useful? Was silence right? Local samples, separate audio.</p>${pages.join('')}`);
  }finally{await browser.close()}
}

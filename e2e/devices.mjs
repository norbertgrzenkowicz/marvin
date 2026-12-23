import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, firefox } from 'playwright-core';

async function queuedRetry(page, waitFor, api, source, effects, proof) {
  const write = '/tool save {"build":85}';
  const hold = '/tool release_status {"hold":"queued-retry"}';
  const sentinel = '/remember retry-sentinel=OK';
  const by = id => page.getByTestId(id);

  const baseline = await page.evaluate(() => fetch('/api/state').then(r => r.json()));
  const stale = { ...baseline, jobs: [], messages: [] };
  let hideState = false;
  let writeReceipts = 0;
  let releaseWrite;
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });

  await page.route('**/api/state', route => {
    if (hideState) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stale) });
    }
    return route.continue();
  });
  await page.route('**/api/message', async route => {
    const data = route.request().postDataJSON();
    if (data.text === write) {
      writeReceipts++;
      if (writeReceipts === 1) {
        hideState = true;
        await route.fetch();
        await writeGate;
        return route.abort('failed');
      }
    }
    return route.continue();
  });

  await by('hang-up').tap();
  await by('voice-call').waitFor({ state: 'detached' });
  await by('voice').tap();
  await by('voice-call').waitFor({ state: 'attached' });
  await by('voice-input').fill(write);
  await by('voice-send').tap();
  await waitFor(s => s.jobs.some(j => j.text === write && j.channel === 'voice'));

  const released = once(source, 'held', { signal: AbortSignal.timeout(15000) });
  await by('voice-input').fill(hold);
  await by('voice-send').tap();

  releaseWrite();
  await by('voice-call').getByText(/Couldn't send/).waitFor();
  await by('voice-input').fill(write);
  await by('voice-send').tap();
  await by('voice-input').fill(sentinel);
  await by('voice-send').tap();

  hideState = false;
  const [releaseHeld] = await released;
  const holdJob = (await api('state')).jobs.find(j => j.text === hold && j.channel === 'voice');
  assert.ok(holdJob, 'held turn job exists');
  await api('cancel', { id: holdJob.id });
  releaseHeld();

  await by('interrupt').waitFor({ state: 'visible' });
  await by('interrupt').click();

  const state = await waitFor(s => s.jobs.some(j => j.text === sentinel && j.channel === 'voice' && j.status === 'done')
    && s.jobs.every(j => !['queued', 'running'].includes(j.status)));
  const result = {
    writes: effects.filter(e => e.build === 85).length,
    writeJobs: state.jobs.filter(j => j.text === write).length,
    writePosts: writeReceipts,
  };
  await writeFile(join(proof, 'queued-retry.json'), JSON.stringify(result, null, 2));
  assert.deepEqual(result, { writes: 1, writeJobs: 1, writePosts: 1 });
  console.log('Queued voice retry: one write, one stored job, queue drained.');
}

async function lostReceipts(page, waitFor, effects, proof) {
  let online = true;
  await page.route('**/api/state',route=>online ? route.continue() : route.abort('internetdisconnected'));
  const disconnect = async () => {
    online = false;
    await page.route('**/api/message', async route => {
      const response = await route.fetch();
      assert.equal(response.status(),200);
      await route.abort('failed');
    },{times:1});
  };
  const by = id => page.getByTestId(id);
  const back = page.getByRole('button',{name:'All chats'});
  const text = '/tool save {"build":84}';
  await page.getByRole('button',{name:'Actions',exact:true}).tap();
  await page.getByRole('button',{name:'Computer mode',exact:true}).tap();
  await by('composer').fill(text);
  await disconnect();
  await by('send').tap();
  await page.locator('#shell.offline #send:enabled').waitFor();
  await waitFor(s=>s.jobs.some(j=>j.text===text && j.channel==='computer' && j.status==='done'));
  await back.tap();
  await by('bot-scout').tap();
  await back.tap();
  await by('bot-marvin').tap();
  assert.equal(await by('composer').inputValue(),text);
  await by('composer').fill('');
  await by('voice').tap();
  await by('voice-input').fill('/tools');
  await page.route('**/api/message',async route=>{
    online = true;
    await route.continue();
  },{times:1});
  await by('voice-send').tap();
  await by('voice-call').getByText(/\/tool release_status/).waitFor();
  await by('hang-up').tap();
  await by('composer').fill(text);
  await by('send').tap();
  await by('voice').waitFor();

  const question = '/recall';
  const ask = async () => {
    await by('voice').tap();
    await by('voice-input').fill(question);
    await by('voice-send').tap();
  };
  await disconnect();
  await ask();
  await page.locator('#shell.offline').waitFor();
  const voiceJob = j=>j.text===question && j.channel==='voice' && j.botId==='marvin';
  await waitFor(s=>s.jobs.some(j=>voiceJob(j) && j.status==='done'));
  online = true;
  await page.reload();
  await by('bot-marvin').tap();
  await ask();
  const visible = await by('voice-call').getByText('timezone: Warsaw').waitFor().then(()=>true,()=>false);
  await page.screenshot({path:join(proof,'voice-retry.png')});
  const state = await waitFor(s=>s.jobs.every(j=>!['queued','running'].includes(j.status)));
  const result = {
    writes: effects.filter(e=>e.build===84).length,
    writeJobs: state.jobs.filter(j=>j.text===text).length,
    voiceJobs: state.jobs.filter(voiceJob).length,
    visible
  };
  await writeFile(join(proof,'retries.json'),JSON.stringify(result,null,2));
  assert.deepEqual(result,{writes:1,writeJobs:1,voiceJobs:1,visible:true});
  console.log('Lost receipts: one write across modes and an unrelated call, existing voice answer delivered after reload.');
}

async function mixedVoiceWrites({browser, base, api, waitFor, effects, proof},live=false) {
  const {id}=await api('bot',{name:'Identical voice requests'});
  const page=await browser.newPage();
  page.setDefaultTimeout(7500);
  const by=key=>page.getByTestId(key);
  const attempts=[],release=Promise.withResolvers();
  const build=live?89:88;
  const text=`/tool save {"build":${build}}`;
  let blocked=false;
  try {
    await page.route('**/api/state',route=>blocked?route.fulfill({status:503}):route.continue());
    await page.route('**/api/message',async route=>{
      attempts.push(route.request().postDataJSON());
      if (attempts.length===1) {
        await release.promise;
        return route.fulfill({status:403,json:{error:'Forbidden'}});
      }
      if (attempts.length>2) return route.continue();
      blocked=true;
      assert.equal((await route.fetch()).status(),200);
      await route.abort('failed');
    });
    await page.goto(base);
    await by(`bot-${id}`).click();
    await by('voice').click();
    for (let i=0;i<2;i++) {
      await by('voice-input').fill(text);
      await by('voice-send').click();
    }
    release.resolve();
    await page.locator('[data-testid=voice-call][data-state=idle]').getByText(/Couldn't send/).waitFor();
    await waitFor(s=>s.jobs.some(j=>j.botId===id && j.status==='done'));
    const recovery=by('voice-recovery');
    if (!live) {
      await by('hang-up').click();
      await recovery.getByText(/Not sent.*2 left/).waitFor();
    } else assert.equal(await by('voice-input').inputValue(),text);
    const receipt=page.waitForResponse('**/api/message');
    if (live) await by('voice-send').click();
    else await recovery.getByRole('button',{name:'Send',exact:true}).click();
    assert.equal((await receipt).status(),200);
    assert.equal(new Set(attempts.map(a=>a.id)).size,3,'A rejected Send must not adopt a separate lost receipt');
    if (live) await by('hang-up').click();
    await recovery.getByText(/Not confirmed/).waitFor();
    const state=await waitFor(s=>s.jobs.filter(j=>j.botId===id && j.status==='done').length===2);
    const jobs=state.jobs.filter(j=>j.botId===id);
    assert.deepEqual(jobs.map(j=>j.id).sort(),attempts.slice(1).map(a=>a.id).sort());
    blocked=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await recovery.waitFor({state:'hidden'});
    const writes=effects.filter(e=>e.build===build);
    assert.equal(writes.length,2);
    await writeFile(join(proof,live?'mixed-live-voice.json':'mixed-voice.json'),JSON.stringify({attempts,jobs,writes},null,2));
  } finally {
    release.resolve();
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

async function crossModeWrites({browser, base, api, waitFor, effects, proof, source}) {
  await droppedComputerRequest({browser,base,api});
  await reportModeChange({browser,base,api});
  await rejectedTurns({browser,base,api});
  await cancelledTurn({browser,base,api,waitFor,source,proof});
  await mixedVoiceWrites({browser,base,api,waitFor,effects,proof});
  await mixedVoiceWrites({browser,base,api,waitFor,effects,proof},true);
  const receipts=[];
  for (const [channel,build,count] of [['computer',86,1],['voice',87,2]]) {
    const page=await browser.newPage();
    page.setDefaultTimeout(7500);
    const {id}=await api('bot',{name:'Write recovery'});
    const by=key=>page.getByTestId(key);
    const text=`/tool save {"build":${build}}`;
    const attempts=[];
    const release=Promise.withResolvers();
    let restricted=false, snapshot;
    try {
      await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
      await page.route('**/api/state',route=>!restricted ? route.continue() :
        snapshot ? route.fulfill({json:snapshot}) : route.fulfill({status:503}));
      await page.route('**/api/message',async route=>{
        attempts.push(route.request().postDataJSON());
        if (attempts.length>count) return route.continue();
        restricted=true;
        if (channel==='voice') await release.promise;
        assert.equal((await route.fetch()).status(),200);
        await route.abort('failed');
      });
      await page.goto(base);
      await by(`bot-${id}`).click();
      if (channel==='voice') {
        await by('voice').click();
        for(let i=0;i<count;i++) {
          await by('voice-input').fill(text);
          await by('voice-send').click();
        }
        release.resolve();
        await page.locator('[data-testid=voice-call][data-state=idle]').getByText(/Couldn't send/).waitFor();
      } else {
        await page.getByRole('button',{name:'Actions',exact:true}).click();
        await page.getByRole('button',{name:'Computer mode',exact:true}).click();
        await by('composer').fill(text);
        await by('send').click();
        await page.locator('#shell.offline #send:enabled').waitFor();
        await page.getByRole('button',{name:'Leave computer mode'}).click();
      }
      const state=await waitFor(s=>s.jobs.filter(j=>j.botId===id && j.status==='done').length===count);
      assert.equal(new Set(attempts.map(a=>a.id)).size,count);
      if (channel==='voice') {
        const job=attempts[1].id;
        snapshot={...state,jobs:state.jobs.filter(j=>j.id!==job),messages:state.messages.filter(m=>m.jobId!==job)};
        await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await by('voice-call').getByText('Approved build 83',{exact:true}).first().waitFor();
        assert.equal(await by('voice-input').inputValue(),text);
        assert.ok(await by('voice-call').getByText(/Couldn't send/).isVisible());
        await by('hang-up').click();
        await by('voice-recovery').getByText(text,{exact:true}).waitFor();
      }
      await by('composer').fill(`${text}\u0085`);
      const receipt=page.waitForResponse('**/api/message');
      await by('send').click();
      if (channel==='computer') {
        await page.getByRole('button',{name:'Retry in Computer mode'}).waitFor();
        assert.equal(attempts.length,count);
        await page.getByRole('button',{name:'Retry in Computer mode'}).click();
      }
      assert.equal((await receipt).status(),200);
      assert.deepEqual(attempts[count],attempts[count-1],'Repost only the original unresolved ID and channel');
      await by('voice').waitFor();
      assert.equal(await by('voice-recovery').isVisible(),false,'Clear recovered turns after a successful chat retry');
      assert.equal((await api('state')).jobs.filter(j=>j.botId===id).length,count);
      const writes=effects.filter(e=>e.build===build).length;
      assert.equal(writes,count);
      receipts.push({channel,build,writes,attempts:attempts.map(a=>a.id)});
    } finally {
      release.resolve();
      await page.close();
      await api('remove',{kind:'bot',id});
    }
  }
  await writeFile(join(proof,'cross-mode.json'),JSON.stringify(receipts,null,2));
}

export async function reportModeChange({browser,base,api}) {
  const {id}=await api('bot',{name:'Report permissions',notify:true});
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  const by=key=>page.getByTestId(key);
  const release=Promise.withResolvers();
  try {
    await page.route('**/api/speech',async route=>{
      await release.promise;
      await route.abort();
    });
    await page.goto(base);
    await by(`bot-${id}`).click();
    await api('routine',{botId:id,name:'Notes',text:'/note Read the agenda.',due:Date.now(),enabled:true,call:true});
    await page.getByRole('button',{name:'Dismiss report'}).click();
    await page.getByRole('button',{name:'Actions',exact:true}).click();
    await page.getByRole('button',{name:'Computer mode',exact:true}).click();
    await page.getByRole('button',{name:'Play report'}).click();
    await page.locator('#report-player dialog[open]').waitFor();
    await page.getByRole('button',{name:'Leave computer mode'}).click();
    await by('composer').fill('Review the notes in private');
    await by('mute').click();
    assert.equal(await by('voice-input').inputValue(),'');
    assert.ok(await by('voice-call').getByText(/draft.*chat/i).isVisible(),'Explain where the draft stays after Talk');
    const sent=page.waitForRequest('**/api/message');
    await by('voice-input').fill('/recall');
    await by('voice-send').click();
    const turn=(await sent).postDataJSON();
    await by('message-assistant').nth(1).waitFor({state:'attached'});
    assert.equal(turn.channel,'voice','Talk cannot reuse Computer access after leaving that mode');
    assert.equal((await api('state')).jobs.find(j=>j.id===turn.id).channel,'voice');
    await by('hang-up').click();
    assert.equal(await by('composer').inputValue(),'Review the notes in private');
  } finally {
    release.resolve();
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

export async function rejectedTurns({browser,base,api}) {
  const {id}=await api('bot',{name:'Rejected drafts'});
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const by=key=>page.getByTestId(key);
  const release=Promise.withResolvers();
  const turns=['/remember city=Oslo','/recall'];
  const attempts=[];
  try {
    await page.route('**/api/message',async route=>{
      attempts.push(route.request().postDataJSON());
      await release.promise;
      await route.fulfill({status:403,json:{error:'No permission'}});
    });
    await page.goto(base);
    await by(`bot-${id}`).click();
    await by('voice').click();
    for (const text of turns) {
      await by('voice-input').fill(text);
      await by('voice-send').click();
    }
    const last=page.waitForResponse(r=>r.url().endsWith('/api/message') && r.request().postDataJSON().text===turns[1]);
    release.resolve();
    await last;
    await page.locator('[data-testid=voice-call][data-state=idle]').waitFor();
    await by('hang-up').click();
    const recovery=by('voice-recovery');
    for(const text of turns){
      assert.equal(await recovery.isVisible(),true,`Lost rejected turn: ${text}`);
      assert.equal(await recovery.locator('p').textContent(),text);
      await recovery.getByRole('button',{name:'Dismiss'}).click();
    }
    assert.equal(await recovery.isVisible(),false);
    assert.deepEqual(attempts.map(t=>t.text),turns);
    assert.ok(!(await api('state')).jobs.some(j=>j.botId===id));
  } finally {
    release.resolve();
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

async function cancelledTurn({browser,base,api,waitFor,source,proof}) {
  const {id}=await api('bot',{name:'Cancellation receipts'});
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  const by=key=>page.getByTestId(key);
  const text='/tool release_status {"hold":"unconfirmed"}';
  let release;
  try {
    const before=await api('state');
    let hideReceipt=true;
    await page.route('**/api/state',route=>hideReceipt?route.fulfill({json:before}):route.continue());
    await page.route('**/api/message',async route=>{
      assert.equal((await route.fetch()).status(),200);
      await route.abort('failed');
    },{times:1});
    await page.goto(base);
    await by(`bot-${id}`).click();
    const held=once(source,'held',{signal:AbortSignal.timeout(10000)});
    await by('voice').click();
    await by('voice-input').fill(text);
    await by('voice-send').click();
    [release]=await held;
    await by('voice-call').getByText(/Couldn't send/).waitFor();
    const first=(await api('state')).jobs.find(j=>j.botId===id);
    assert.equal(first.channel,'voice');
    await api('cancel',{id:first.id,botId:id});
    release();
    release=null;
    hideReceipt=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(()=>!document.querySelector('[data-testid=voice-input]').value);
    await by('hang-up').click();
    assert.equal(await by('voice-recovery').isVisible(),false);
    const repeated=once(source,'held',{signal:AbortSignal.timeout(10000)});
    await by('composer').fill(text);
    await by('send').click();
    [release]=await repeated;
    release();
    release=null;
    const state=await waitFor(s=>s.jobs.some(j=>j.botId===id && j.status==='done'));
    const jobs=state.jobs.filter(j=>j.botId===id);
    assert.deepEqual(jobs.map(j=>[j.channel,j.status,j.text]),[['chat','done',text],['voice','cancelled',text]]);
    assert.notEqual(jobs[0].id,jobs[1].id);
    await writeFile(join(proof,'cancelled-turn.json'),JSON.stringify(jobs,null,2));
  } finally {
    release?.();
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

export async function droppedComputerRequest({browser,base,api}) {
  const {id}=await api('bot',{name:'Computer retry'});
  const page=await browser.newPage({viewport:{width:375,height:720}});
  const by=key=>page.getByTestId(key);
  const text='/tool screen_info {}', attempts=[];
  page.setDefaultTimeout(4500);
  try {
    await page.route('**/api/message',route=>{
      attempts.push(route.request().postDataJSON());
      return route.abort('failed');
    });
    await page.goto(base);
    await by(`bot-${id}`).click();
    await page.getByRole('button',{name:'Actions',exact:true}).click();
    await page.getByRole('button',{name:'Computer mode',exact:true}).click();
    await by('composer').fill(text);
    await by('send').click();
    await page.locator('#send:enabled').waitFor();
    await page.getByRole('button',{name:'Leave computer mode'}).click();
    await by('composer').fill(`${text}\u0085`);
    await by('send').click();
    const retry=page.getByRole('button',{name:'Retry in Computer mode'});
    await retry.or(page.locator('#send:enabled')).first().waitFor();
    assert.equal(attempts.length,1,'ordinary Send cannot silently enable Computer mode');
    await retry.waitFor();
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.equal(await by('composer').inputValue(),`${text}\u0085`);
    assert.equal(attempts.length,1);
    await by('send').click();
    await retry.click();
    await page.locator('#send:enabled').waitFor();
    assert.deepEqual(attempts,[attempts[0],attempts[0]]);
    assert.equal(attempts[0].channel,'computer');
    assert.ok(!(await api('state')).jobs.some(j=>j.botId===id));
    await page.route('**/api/message',route=>route.fulfill({status:401}),{times:1});
    await page.getByRole('button',{name:'Actions',exact:true}).click();
    await page.getByRole('button',{name:'Computer mode',exact:true}).click();
    await by('composer').fill('/help');
    await by('send').click();
    await page.getByLabel('Marvin token').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#login').waitFor({state:'detached'});
    assert.equal(await page.locator('#mode').isVisible(),false,'Expired access must also clear the Computer indicator');
    assert.equal(await by('composer').inputValue(),'/help');
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

async function delayedDictation(browser, base) {
  const page = await browser.newPage({ viewport: { width: 375, height: 720 } });
  page.setDefaultTimeout(7500);
  await page.addInitScript(() => {
    window.starts = 0;
    window.SpeechRecognition = class {
      static async available({processLocally}) {
        return processLocally ? 'downloadable' : 'unavailable';
      }
      static install() {
        return new Promise(resolve => {
          window.completeSetup = () => {
            delete window.completeSetup;
            resolve(true);
          };
        });
      }
      start() {
        window.starts++;
        this.onstart?.();
        this.onresult?.({results:[Object.assign([{ transcript:'Dictated' }], { isFinal:true })]});
      }
      abort() {}
    };
  });
  await page.goto(base);
  const dictate = page.getByRole('button', { name:'Dictate' });
  const composer = page.getByTestId('composer');
  await page.getByTestId('bot-marvin').click();
  await dictate.click();
  await page.waitForFunction(() => window.completeSetup);
  await composer.fill('My draft');
  await page.evaluate(() => window.completeSetup());
  assert.equal(await page.evaluate(() => window.starts), 0);
  assert.equal(await composer.inputValue(), 'My draft');
  await page.evaluate(() => localStorage.setItem('marvin-speech-setup:en-US', String(Date.now())));
  await dictate.click();
  await page.getByRole('button', { name:'Retry setup' }).press('Enter');
  await page.waitForFunction(() => window.completeSetup);
  await page.evaluate(() => window.completeSetup());
  await page.waitForFunction(() => window.starts === 1);
  assert.equal(await composer.inputValue(), 'My draft Dictated');
  await page.close();
}

async function touchInvestigation({browser, base, proof, api, waitFor, investigations}) {
  const context = await browser.newContext({
    viewport: {width: 320, height: 680}, isMobile: true, hasTouch: true, reducedMotion:'reduce',
    recordVideo: {dir:proof, size:{width:320,height:680}}
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const by = id => page.getByTestId(id);
  const requestIDs = [], errors = [];
  const aboveComposer=async button=>page.waitForFunction(el=>{
    const bounds=el.getBoundingClientRect(), scroll=document.querySelector('#scroll').getBoundingClientRect();
    return bounds.top>=scroll.top && bounds.bottom+8<=scroll.bottom;
  },await button.elementHandle(),{timeout:2500});
  page.on('pageerror',e=>errors.push(e.message));
  try {
    await page.goto(base);
    await by('bot-marvin').tap();
    const ask = async () => {
      const request = page.waitForRequest(r=>r.url()===`${base}/api/message`);
      await by('composer').fill('What changed with my builds?');
      await by('send').tap();
      const {id} = (await request).postDataJSON();
      const state = await waitFor(s=>s.messages.some(m=>m.jobId===id && m.role==='assistant'));
      const reply = state.messages.find(m=>m.jobId===id && m.role==='assistant');
      assert.equal(reply.botId,'marvin');
      const bubble = page.locator(`[data-job="${id}"][data-testid="message-assistant"]`);
      await bubble.getByTestId('answer-comparison').waitFor();
      return {bubble,reply};
    };
    const stale = await ask();
    const flow = (await api('state')).flows.find(f=>f.investigate && f.botId==='marvin');
    await api('flow',{...flow,name:'Revised'});
    await stale.bubble.getByTestId('investigate').tap();
    await by('refresh-report').waitFor();
    assert.equal(investigations.length,0);
    assert.equal(await stale.bubble.getByTestId('answer-comparison').isVisible(),false);
    await aboveComposer(stale.bubble.getByTestId('original-report').locator('summary').first());
    await page.screenshot({path:join(proof,'answer-stale.png')});
    await stale.bubble.getByTestId('original-report').getByText(/Original report.*82.*83/).tap();
    assert.equal(await stale.bubble.getByTestId('answer-comparison').isVisible(),true);
    await stale.bubble.getByText('Results by CI run',{exact:true}).tap();
    assert.match(await stale.bubble.getByTestId('answer-sources').innerText(),/701[\s\S]*716/);
    assert.equal(investigations.length,0);
    await api('flow',flow);
    const {reply,bubble} = await ask();
    const choice = reply.answer.blocks.at(-1).choices[0];
    const run = bubble.getByTestId('investigate');
    const details = bubble.getByTestId('answer-sources');
    await details.locator('summary').tap();
    assert.match(await details.innerText(),/701[\s\S]*716/);
    await aboveComposer(run);
    await page.screenshot({path:join(proof,'answer-touch.png')});
    await details.locator('summary').tap();
    await by('composer').fill('Keep this draft');
    await run.focus();
    await api('message',{id:'other-bot',botId:'scout',text:'/help'});
    await waitFor(s=>s.jobs.some(j=>j.id==='other-bot' && j.status==='done'));
    await page.getByTestId('bot-scout').getByText(/Save a rule/).waitFor({state:'attached'});
    assert.ok(await run.evaluate(el=>document.activeElement===el));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const box = await run.boundingBox();
    assert.ok(box.height>=44 && box.x>=0 && box.x+box.width<=320);
    let disconnected = false;
    await page.route('**/api/state',route=>disconnected ? route.abort('internetdisconnected') : route.continue());
    await page.route('**/api/investigate',async route=>{
      requestIDs.push(route.request().postDataJSON().id);
      disconnected=true;
      if (requestIDs.length===1) return route.abort('internetdisconnected');
      const receipt=await route.fetch();
      assert.equal(receipt.status(),200);
      await route.abort('failed');
    });
    await run.tap();
    const retry=page.getByRole('button',{name:'Retry',exact:true});
    await retry.waitFor();
    assert.equal(investigations.length,0);
    assert.ok(await retry.isEnabled());
    assert.doesNotMatch(await bubble.getByTestId('investigation-status').innerText(),/when connected/i);
    assert.match(await page.locator('#connection-status').innerText(),/Retry may fail/i);
    await aboveComposer(retry);
    await page.screenshot({path:join(proof,'answer-offline.png')});
    const notice=await page.locator('#notice').boundingBox();
    const retryBox=await retry.boundingBox();
    assert.ok(!notice || notice.y>=retryBox.y+retryBox.height || notice.y+notice.height<=retryBox.y,
      'Connection notice obscures Retry');
    await retry.evaluate(button=>{button.click();button.click();});
    const done=await waitFor(s=>s.jobs.some(j=>j.id===choice.id && j.status==='done'));
    const replies=done.messages.filter(m=>m.role==='assistant' && m.jobId===choice.id);
    assert.equal(replies.length,1);
    assert.equal(replies[0].botId,'marvin');
    assert.deepEqual(requestIDs,[choice.id,choice.id]);
    assert.equal(investigations.length,2);
    assert.ok(investigations[1].input.includes(investigations[0].result));
    assert.equal(replies[0].text,investigations[1].result);
    disconnected=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    const final=page.locator(`[data-job="${choice.id}"][data-testid="message-assistant"]`).filter({hasText:replies[0].text});
    await final.waitFor();
    assert.equal(await by('composer').inputValue(),'Keep this draft');
    await page.screenshot({path:join(proof,'answer-reconnected.png')});
    await page.reload();
    await by('bot-marvin').tap();
    await final.waitFor();
    assert.equal(await final.count(),1);
    assert.equal(investigations.length,2);
    assert.deepEqual(errors,[]);
    await writeFile(join(proof,'answer-touch.json'),JSON.stringify({
      report:reply,requestIDs,replies,investigations,jobs:done.jobs.filter(j=>j.id===choice.id),errors
    },null,2));
  } finally {
    await page.screenshot({path:join(proof,'touch-last.png')});
    await context.close();
  }
}

export async function voiceExpiry({browser,base,api}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const target=await api('bot',{name:'Voice drafts'});
  try {
    const sent=[];
    let reject;
    const gate=new Promise(resolve=>{reject=resolve;});
    await page.route('**/api/message',async route=>{
      sent.push(route.request().postDataJSON());
      if (sent.length>1) return route.continue();
      await gate;
      await route.fulfill({status:401});
    });
    await page.goto(base);
    const by=id=>page.getByTestId(id);
    await by(`bot-${target.id}`).click();
    await by('voice').click();
    for (const text of ['/remember key=once','/recall']) {
      await by('voice-input').fill(text);
      await by('voice-send').click();
    }
    await by('voice-input').fill('Still writing');
    reject();
    await page.getByLabel('Marvin token').waitFor();
    assert.equal(await by('voice-call').count(),0);
    await page.keyboard.press('Escape');
    const recovery=by('voice-recovery');
    assert.match(await recovery.innerText(),/key=once/);
    await by('bot-marvin').click();
    assert.equal(await recovery.isVisible(),false);
    await by(`bot-${target.id}`).click();
    assert.equal(sent.length,1);
    await recovery.getByRole('button',{name:'Retry'}).click();
    await recovery.getByText('/recall').waitFor();
    assert.deepEqual(sent[1],sent[0]);
    await recovery.getByRole('button',{name:'Send'}).click();
    await recovery.getByText('Still writing').waitFor();
    assert.equal(sent.length,3);
    assert.equal(sent[2].botId,target.id);
    assert.equal(sent[2].text,'/recall');
    await recovery.getByRole('button',{name:'Dismiss'}).click();
    assert.equal(await recovery.isVisible(),false);
    assert.doesNotMatch(await by(`bot-${target.id}`).innerText(),/Unsent/);
    await by('message-assistant').filter({hasText:'once'}).waitFor();
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id:target.id});
  }
}

export async function repeatAfterRecovery({browser,base,api}) {
  const bots=[];
  const makeBot=async name=>{
    const {id}=await api('bot',{name});
    bots.push(id);
    return id;
  };
  const jobsFor=id=>api('state').then(state=>state.jobs.filter(j=>j.botId===id));
  try {
    {
      const page=await browser.newPage();
      page.setDefaultTimeout(4500);
      const id=await makeBot('Immediate hang-up');
      const by=key=>page.getByTestId(key);
      try {
        await page.goto(base);
        await by(`bot-${id}`).click();
        await page.route('**/api/state',route=>route.fulfill({status:503}));
        await by('voice').click();
        await by('voice-input').fill('/remember city=Oslo');
        const posted=page.waitForResponse('**/api/message');
        await by('voice-call').evaluate(dialog=>{
          dialog.querySelector('[data-testid=voice-send]').click();
          dialog.querySelector('[data-testid=hang-up]').click();
        });
        const receipt=await posted;
        assert.equal(receipt.status(),200);
        await page.locator('#shell.offline').waitFor();
        await by('voice-recovery').waitFor({state:'hidden'});
        assert.deepEqual((await jobsFor(id)).map(job=>job.id),[(await receipt.json()).id]);
        assert.doesNotMatch(await by(`bot-${id}`).innerText(),/Unsent/);
      } finally { await page.close(); }
    }
    {
      const page=await browser.newPage();
      page.setDefaultTimeout(4500);
      const id=await makeBot('Call recovery');
      const by=key=>page.getByTestId(key);
      const sent=[];
      try {
        await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
        await page.route('**/api/state',route=>sent.length ? route.fulfill({status:503}) : route.continue());
        await page.route('**/api/message',route=>{
          sent.push(route.request().postDataJSON());
          return sent.length===1 ? route.abort('failed') : route.continue();
        });
        await page.goto(base);
        await by(`bot-${id}`).click();
        await by('voice').click();
        await by('voice-input').fill('/recall');
        await by('voice-send').click();
        await by('voice-call').getByText(/Couldn't send/).waitFor();
        await by('hang-up').click();
        await by('voice-recovery').getByText('/recall',{exact:true}).waitFor();
        await by('composer').fill('/recall');
        await by('send').click();
        await by('voice').waitFor();
        assert.deepEqual(sent,[sent[0],sent[0]]);
        assert.equal(await by('voice-recovery').isVisible(),false,'A retry receipt retires the voice prompt even while offline');
        assert.doesNotMatch(await by(`bot-${id}`).innerText(),/Unsent/);
      } finally { await page.close(); }
    }
    {
      const page=await browser.newPage();
      page.setDefaultTimeout(5000);
      const id=await makeBot('Receipt recovery');
      const by=key=>page.getByTestId(key);
      const sent=[];
      const gate=Promise.withResolvers();
      let expired=false;
      try {
        await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
        await page.route('**/api/state',route=>expired?route.fulfill({status:401}):route.continue());
        await page.route('**/api/message',async route=>{
          sent.push(route.request().postDataJSON());
          if(sent.length>1) return route.continue();
          await gate.promise;
          expired=true;
          const response=await route.fetch();
          assert.equal(response.status(),200);
          await route.abort('failed');
        });
        await page.goto(base);
        await by(`bot-${id}`).click();
        await by('voice').click();
        for(let i=0;i<2;i++){
          await by('voice-input').fill('/recall');
          await by('voice-send').click();
        }
        gate.resolve();
        const token=page.getByLabel('Marvin token');
        await token.waitFor();
        expired=false;
        await token.fill('restored-session');
        await token.press('Enter');
        const recovery=by('voice-recovery');
        await recovery.getByRole('button',{name:'Send',exact:true}).waitFor();
        assert.equal(sent.length,1);
        assert.match(await by(`bot-${id}`).innerText(),/Unsent/);
        await recovery.getByRole('button',{name:'Send',exact:true}).click();
        await recovery.waitFor({state:'hidden'});
        assert.equal(sent.length,2,'Another identical voice turn must have its own submission');
        assert.notEqual(sent[0].id,sent[1].id);
        assert.deepEqual((await jobsFor(id)).map(j=>j.id).sort(),sent.map(j=>j.id).sort());
        assert.doesNotMatch(await by(`bot-${id}`).innerText(),/Unsent/);
      } finally {
        gate.resolve();
        await page.close();
      }
    }
    for (const loseSecond of [false,true]) {
      const page=await browser.newPage();
      page.setDefaultTimeout(5000);
      const id=await makeBot(loseSecond?'Pending repeat':'Queued recovery');
      const by=key=>page.getByTestId(key);
      const sent=[];
      const gate=Promise.withResolvers();
      const states=[503,401];
      let armed=false;
      try {
        await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
        await page.route('**/api/state',route=>armed
          ?route.fulfill({status:states.shift() ?? 401})
          :route.continue());
        await page.route('**/api/message',async route=>{
          sent.push(route.request().postDataJSON());
          if (loseSecond && sent.length===2) return route.abort('failed');
          if(sent.length>1) return route.continue();
          await gate.promise;
          const response=await route.fetch();
          assert.equal(response.status(),200);
          await route.abort('failed');
        });
        await page.goto(base);
        await by(`bot-${id}`).click();
        await by('voice').click();
        for(let i=0;i<2;i++){
          await by('voice-input').fill('/recall');
          await by('voice-send').click();
        }
        armed=true;
        gate.resolve();
        const token=page.getByLabel('Marvin token');
        await token.waitFor();
        assert.deepEqual(states,[]);
        assert.equal(sent.length,2,'Both queued turns must have been attempted before auth recovery');
        assert.notEqual(sent[0].id,sent[1].id);
        const recovery=by('voice-recovery');
        if (loseSecond) {
          assert.deepEqual((await jobsFor(id)).map(j=>j.id),[sent[0].id],'Only the first voice turn has reached the service');
          await page.keyboard.press('Escape');
          await token.waitFor({state:'hidden'});
          assert.match(await recovery.innerText(),/2 left/);
          await recovery.getByRole('button',{name:'Dismiss'}).click();
          await recovery.getByRole('button',{name:'Retry',exact:true}).waitFor();
          assert.doesNotMatch(await recovery.innerText(),/2 left/);
          await page.locator('#connection-status').getByRole('button',{name:'Sign in'}).click();
        }
        await token.fill('restored-session');
        armed=false;
        await token.press('Enter');
        if (loseSecond) {
          await page.locator('#shell.offline').waitFor({state:'detached'});
          assert.equal(sent.length,2,'Sign-in must not resubmit a pending repeat');
          const retried=page.waitForResponse(r=>r.url().endsWith('/api/message'));
          await recovery.getByRole('button',{name:'Retry',exact:true}).click();
          assert.equal((await retried).status(),200);
        }
        await recovery.waitFor({state:'hidden'});
        assert.equal(sent.length,loseSecond?3:2,`Expected ${loseSecond?'a single retry':'no retry'} for two matching turns`);
        if (loseSecond) assert.deepEqual(sent[2],sent[1],'Retry must be bound to the second turn');
        assert.deepEqual((await jobsFor(id)).map(j=>j.id).sort(),[sent[0].id,sent[1].id].sort());
        assert.doesNotMatch(await by(`bot-${id}`).innerText(),/Unsent/);
      } finally {
        gate.resolve();
        await page.close();
      }
    }
    {
      const page=await browser.newPage();
      page.setDefaultTimeout(5000);
      const id=await makeBot('Dismissed recovery');
      const by=key=>page.getByTestId(key);
      const sent=[];
      let expired=false;
      try {
        await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
        await page.route('**/api/state',route=>expired?route.fulfill({status:401}):route.continue());
        await page.route('**/api/message',async route=>{
          sent.push(route.request().postDataJSON());
          if(sent.length>1) return route.continue();
          expired=true;
          const response=await route.fetch();
          assert.equal(response.status(),200);
          await route.abort('failed');
        });
        await page.goto(base);
        await by(`bot-${id}`).click();
        await by('voice').click();
        await by('voice-input').fill('/recall');
        await by('voice-send').click();
        const token=page.getByLabel('Marvin token');
        await token.waitFor();
        await page.keyboard.press('Escape');
        await token.waitFor({state:'hidden'});
        const recovery=by('voice-recovery');
        await recovery.getByRole('button',{name:'Retry',exact:true}).waitFor();
        assert.equal(sent.length,1);
        assert.match(await by(`bot-${id}`).innerText(),/Unsent/);
        await recovery.getByRole('button',{name:'Dismiss'}).click();
        await recovery.waitFor({state:'hidden'});
        assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('marvin-pending-')).length),0,'Dismiss must release the unconfirmed pending ID');
        await page.locator('#connection-status').getByRole('button',{name:'Sign in'}).click();
        await token.waitFor();
        await token.fill('restored-session');
        expired=false;
        await token.press('Enter');
        await page.waitForFunction(async botId=>(await (await fetch('/api/state')).json()).jobs.filter(j=>j.botId===botId).length===1,id,{timeout:5000});
        assert.equal(sent.length,1,'Signing in must not resend the dismissed turn');
        await by('voice').click();
        await by('voice-input').fill('/recall');
        const second=page.waitForResponse(r=>r.url().endsWith('/api/message')&&r.status()===200);
        await by('voice-send').click();
        await second;
        await page.waitForFunction(async botId=>(await (await fetch('/api/state')).json()).jobs.filter(j=>j.botId===botId).length===2,id,{timeout:5000});
        assert.equal(sent.length,2,'Explicitly sending another identical turn must create its own request');
        assert.notEqual(sent[0].id,sent[1].id);
        assert.deepEqual((await jobsFor(id)).map(j=>j.id).sort(),sent.map(item=>item.id).sort());
        assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('marvin-pending-')).length),0);
      } finally {
        await page.close();
      }
    }
  } finally {
    for(const id of bots) if((await api('state')).bots.some(b=>b.id===id)) await api('remove',{kind:'bot',id});
  }
}

export async function keepRetypedDraft({browser,base,api}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const {id}=await api('bot',{name:'Drafts'});
  const composer=page.getByTestId('composer');
  const send=page.getByTestId('send');
  try {
    await page.goto(base);
    await page.getByTestId(`bot-${id}`).click();
    for (const leave of [false,true]) {
      const {promise,resolve}=Promise.withResolvers();
      await page.route('**/api/message',async route=>{
        const response=await route.fetch();
        await promise;
        await route.fulfill({response});
      },{times:1});
      try {
        await composer.fill('/help');
        await send.click();
        await page.locator('#send:disabled').waitFor();
        await composer.clear();
        await composer.fill('/help');
        if (leave) await page.getByTestId('bot-scout').click();
      } finally { resolve(); }
      await page.locator('#send:enabled').waitFor({state:'attached'});
      if (leave) await page.getByTestId(`bot-${id}`).click();
      assert.equal(await composer.inputValue(),'/help','A receipt must not clear a newly typed draft with identical words');
    }
    assert.equal((await api('state')).jobs.filter(j=>j.botId===id).length,2);
    await composer.clear();
    const hold=Promise.withResolvers();
    const attempts=[];
    await page.route('**/api/message',async route=>{
      attempts.push(route.request().postDataJSON());
      if (attempts.length===1) await hold.promise;
      await route.continue();
    });
    const recovery=page.getByTestId('voice-recovery');
    try {
      await page.getByTestId('voice').click();
      const input=page.getByTestId('voice-input');
      await input.fill('/help');
      const request=page.waitForRequest('**/api/message');
      await page.getByTestId('voice-send').click();
      await request;
      await input.fill('/help');
      await page.getByTestId('hang-up').click();
      await recovery.getByText(/2 left/).waitFor();
    } finally { hold.resolve(); }
    await recovery.getByText(/Not sent/).waitFor();
    assert.equal(attempts.length,1);
    assert.match(await recovery.innerText(),/\/help/);
    await recovery.getByRole('button',{name:'Send',exact:true}).click();
    await recovery.waitFor({state:'hidden'});
    assert.equal(attempts.length,2);
    assert.notEqual(attempts[0].id,attempts[1].id);
    const voice=(await api('state')).jobs.filter(j=>j.botId===id && j.channel==='voice' && j.text==='/help');
    assert.deepEqual(voice.map(j=>j.id).sort(),attempts.map(j=>j.id).sort());
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

export async function reviewFlowRemoval({browser,base,api}) {
  const {id:botId}=await api('bot',{name:'Review desk'});
  const plan={name:'Weekly digest',botId,nodes:[{id:'one',botId:'scout',text:'/help',after:[]}]};
  const {id,revision}=await api('flow',plan);
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const by=key=>page.getByTestId(key);
  try {
    await page.goto(`${base}/#workflow=${id}`);
    await by('flow-name').fill('Personal draft');
    await by('delete-flow').click();
    await page.route('**/api/remove',async route=>{
      await api('flow',{...plan,id,name:'Team digest',nodes:[{...plan.nodes[0],botId:'marvin'}]});
      await route.continue();
    },{times:1});
    const response=page.waitForResponse('**/api/remove');
    await by('confirm-delete-flow').click();
    const result=await response;
    assert.equal(result.status(),409);
    assert.deepEqual(result.request().postDataJSON(),{kind:'flow',id,expectedRevision:revision});
    await by('graph-notice').filter({hasText:/workflow changed/i}).waitFor();
    await by('edit-flow').click();
    assert.equal(await by('flow-name').inputValue(),'Personal draft');
    assert.equal(await by('save-flow').innerText(),'Save copy');
    const state=await api('state');
    assert.equal(state.flows.find(f=>f.id===id).nodes[0].botId,'marvin');
    assert.equal(state.jobs.some(j=>j.botId===botId),false);
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id:botId});
  }
}

export async function reviewInventory({browser,base,api}) {
  const page=await browser.newPage({viewport:{width:320,height:650},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(4500);
  const {id}=await api('bot',{name:'Projects'});
  const owned=name=>api('flow',{name,botId:id,nodes:[{id:'one',botId:id,text:'/help',after:[]}]});
  try {
    await page.goto(base);
    await page.getByTestId(`options-${id}`).tap();
    await page.getByRole('button',{name:'Delete bot'}).tap();
    const dialog=page.locator('#delete-confirmation');
    const remove=dialog.getByRole('button',{name:'Delete',exact:true});
    const review=dialog.getByRole('button',{name:'Review deletion',exact:true});
    const attempts=[];
    page.on('request',req=>{if(req.url().endsWith('/api/remove')) attempts.push(req.postDataJSON());});
    await owned('Remote addition');
    await dialog.getByText(/Workflows: 0 → 1/).waitFor();
    assert.match(await dialog.innerText(),/nothing has been deleted/i);
    assert.doesNotMatch(await dialog.innerText(),/permanently deletes/i);
    assert.doesNotMatch(await dialog.innerText(),/1 workflow\b/);
    assert.equal(await remove.isVisible(),false);
    await review.tap();
    await dialog.getByText('1 workflow',{exact:true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/Workflows: 0 → 1/);
    assert.equal(await remove.isEnabled(),true);
    assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Cancel');
    const offline=route=>route.fulfill({status:503});
    await page.route('**/api/state',offline);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await dialog.getByText(/Reconnecting/).waitFor();
    assert.ok(await remove.isDisabled());
    assert.ok(await dialog.getByRole('button',{name:'Hide instead'}).isEnabled());
    await page.unroute('**/api/state',offline);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await dialog.getByText(/Reconnecting/).waitFor({state:'hidden'});
    assert.deepEqual(attempts,[]);
    await page.route('**/api/remove',async route=>{
      await owned('Between click and commit');
      await route.continue();
    },{times:1});
    const conflict=page.waitForResponse(r=>r.url().endsWith('/api/remove'));
    await remove.tap();
    assert.equal((await conflict).status(),409);
    assert.deepEqual(attempts[0].expectedCounts,{memory:0,skill:0,routine:0,flow:1});
    await dialog.getByText(/Workflows: 1 → 2/).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/2 workflows\b/);
    await review.tap();
    await dialog.getByText('2 workflows',{exact:true}).waitFor();
    assert.equal(await remove.isEnabled(),true);
    await dialog.getByRole('button',{name:'Cancel',exact:true}).tap();
    assert.equal(attempts.length,1);
    assert.equal((await api('state')).flows.filter(f=>f.botId===id).length,2);
  } finally {
    await page.close();
    if ((await api('state')).bots.some(bot=>bot.id===id)) await api('remove',{kind:'bot',id});
  }
}

export async function botContextMenu({browser,base}) {
  const page=await browser.newPage({reducedMotion:'reduce'});
  page.setDefaultTimeout(4500);
  try {
    await page.goto(base);
    const menu=page.locator('#menu');
    const remove=menu.getByRole('button',{name:'Delete bot'});
    const scout=page.getByTestId('bot-scout');
    await scout.hover();
    await page.mouse.down({button:'right'});
    await page.mouse.up({button:'right'});
    assert.ok(await remove.isVisible(),`${browser.browserType().name()}: releasing over the row dismissed the bot menu`);
    assert.equal(await menu.locator('small').innerText(),'Scout');

    await page.getByTestId('bot-marvin').click({button:'right'});
    assert.ok(await menu.getByText('Marvin',{exact:true}).isVisible());
    await page.keyboard.press('Escape');
    assert.ok(await menu.isHidden());

    await scout.hover();
    await page.mouse.down({button:'right'});
    if (await remove.isVisible()) {
      const box=await remove.boundingBox();
      await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
    }
    await page.mouse.up({button:'right'});
    assert.ok(await remove.isVisible());
    assert.equal(await page.locator('#delete-confirmation').count(),0);
    await page.getByRole('searchbox',{name:'Search chats'}).click();
    assert.ok(await menu.isHidden());
  } finally { await page.close(); }
}

export async function confirmCurrentBot({browser,base,api}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const {id}=await api('bot',{name:'First name'});
  try {
    await page.goto(base);
    const menu=page.getByTestId(`options-${id}`);
    await menu.click();
    await page.getByRole('button',{name:'Delete bot'}).click();
    await api('bot',{id,name:'Renamed'});
    const response=page.waitForResponse(r=>r.url().endsWith('/api/remove'));
    await page.getByRole('button',{name:'Delete',exact:true}).click();
    const result=await response;
    assert.equal(result.request().postDataJSON().expectedName,'First name');
    assert.equal(result.status(),409);
    await page.getByRole('button',{name:'Delete',exact:true}).waitFor({state:'detached'});
    await page.getByTestId(`bot-${id}`).filter({hasText:'Renamed'}).waitFor();
    const review=page.getByRole('button',{name:'Review new name',exact:true});
    await review.click();
    await page.getByRole('heading',{name:'Delete Renamed?'}).waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Cancel');
    assert.equal((await api('state')).bots.find(bot=>bot.id===id).name,'Renamed');
    await api('placement',{id:'scout',placement:'pinned'});
    await page.locator('#bots .bot-row').first().getByTestId('bot-scout').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#delete-confirmation').waitFor({state:'detached'});
    assert.ok(await menu.evaluate(el=>document.activeElement===el),'Restore focus to the current options button');
    await menu.click();
    await page.getByRole('button',{name:'Delete bot'}).click();
    await page.getByRole('button',{name:'Hide instead'}).click();
    const hidden=page.getByRole('status').filter({hasText:'Renamed hidden'});
    await hidden.waitFor();
    await api('placement',{id,placement:'normal'});
    await menu.waitFor();
    assert.equal(await hidden.isVisible(),false,'A restored bot must not still be announced as hidden');
  } finally {
    await page.close();
    await api('placement',{id:'scout',placement:'normal'});
    if ((await api('state')).bots.some(bot=>bot.id===id)) await api('remove',{kind:'bot',id});
  }
}

export async function stopHiddenDictation({browser,base}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  try {
    await page.addInitScript(()=>{
      window.SpeechRecognition=class {
        start(){window.recording=true;this.onstart?.();}
        abort(){window.recording=false;}
      };
    });
    await page.goto(base);
    await page.getByTestId('bot-marvin').waitFor();
    for (const open of ['delete','edit','workflows']) {
      await page.getByRole('button',{name:'Dictate',exact:true}).click();
      await page.waitForFunction(()=>window.recording);
      if (open==='workflows') await page.getByRole('button',{name:'Chat options'}).click();
      else await page.getByTestId('options-scout').click();
      await page.getByRole('button',{name:{delete:'Delete bot',edit:'Edit bot',workflows:'Workflows'}[open],exact:true}).click();
      assert.equal(await page.evaluate(()=>window.recording),false,`Dictation behind ${open}`);
      await page.keyboard.press('Escape');
    }
  } finally { await page.close(); }
}

export async function savedWorkflowAfterRefresh({browser,base,api,proof}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const bot=await api('bot',{name:'Review owner'});
  const flow={botId:bot.id,name:'Weekly review',nodes:[{id:'review',botId:'scout',text:'/help',after:[]}]};
  const {id}=await api('flow',flow);
  const desk=await api('bot',{name:'Warsaw desk',language:'pl-PL'});
  try {
    await page.goto(base);
    await page.getByTestId(`bot-${bot.id}`).click();
    await page.getByTestId('profile').click();
    await page.getByTestId('workflows').click();
    const panel=page.getByTestId('workflows-panel');
    const run=panel.getByRole('button',{name:'Run Weekly review'});
    await run.focus();
    assert.match(await panel.innerText(),/Scout/);
    const old=await run.elementHandle();
    const changed=page.waitForResponse(async r=>r.url().endsWith('/api/state') &&
        (await r.json()).flows.some(f=>f.id===id && f.nodes[0].botId==='marvin'));
    await api('flow',{...flow,id,nodes:[{...flow.nodes[0],botId:'marvin'}]});
    await changed;
    await panel.getByText(/1 step · Marvin/).waitFor();
    assert.ok(await run.evaluate(el=>document.activeElement===el),'Retain the focused command when a step changes');
    await old.evaluate(el=>el.click());
    assert.equal(await page.getByTestId('run-input').count(),0,'An old click must not silently open Run for a different recipient');
    await run.click();
    const prompt=page.getByTestId('run-dialog');
    assert.match(await prompt.innerText(),/Marvin/,'Show recipients before sending input');
    for (const size of [{width:1280,height:720},{width:375,height:720},{width:720,height:375},{width:1280,height:720}]) {
      await page.setViewportSize(size);
      await prompt.evaluate(async el=>{
        await document.fonts.ready;
        await Promise.all(el.closest('dialog').getAnimations({subtree:true}).map(a=>a.finished));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      });
      assert.ok(await prompt.evaluate(el=>[el.querySelector('h3'),el.querySelector('.mg-prompt-steps'),
        el.querySelector('textarea'),...el.querySelectorAll('button')].every(control=>{
          const box=control.getBoundingClientRect();
          return [0.1,0.5,0.9].every(f=>control.contains(document.elementFromPoint(box.x+box.width*f,box.y+box.height/2)));
        })),`The name, recipient, input and run actions must be visible together at ${size.width}×${size.height}`);
    }
    if (proof) {
      const actions=await Promise.all(['cancel-run','confirm-run'].map(id=>page.getByTestId(id).boundingBox()));
      await writeFile(join(proof,'workflow-actions.json'),JSON.stringify(actions));
      await page.screenshot({path:join(proof,'workflow-recipient.png')});
    }
    await page.getByTestId('cancel-run').click();
    assert.ok(!(await api('state')).jobs.some(j=>j.flowId===id));
    await page.getByTestId('run-flow').click();
    const text='  Review notes\n';
    await page.getByTestId('run-input').fill(text);
    const attempts=[];
    await page.route('**/api/message',async route=>{
      attempts.push(route.request().postDataJSON());
      const response=await route.fetch();
      assert.equal(response.status(),200);
      if (attempts.length===1) await route.fulfill({status:502,json:{error:'Lost receipt'}});
      else await route.fulfill({response});
    });
    const offline=route=>route.fulfill({status:503});
    await page.route('**/api/state',offline);
    await page.getByTestId('confirm-run').click();
    await page.getByTestId('run-error').waitFor();
    await api('flow',{...flow,id,nodes:[{...flow.nodes[0],botId:desk.id}]});
    await page.unroute('**/api/state',offline);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.getByTestId('graph-notice').filter({hasText:/Marvin.*Warsaw desk/}).waitFor();
    await page.getByTestId('run-flow').click();
    assert.equal(await page.getByTestId('run-input').inputValue(),text);
    assert.match(await prompt.innerText(),/Warsaw desk/);
    assert.equal((await api('state')).jobs.filter(j=>j.flowId===id).length,1);
    await page.getByTestId('confirm-run').click();
    await page.getByTestId('graph-dialog').waitFor({state:'detached'});
    assert.deepEqual(attempts.map(a=>a.expectedNodes[0].botId),['marvin',desk.id]);
    assert.notEqual(attempts[0].id,attempts[1].id);
    await page.getByTestId('message-assistant').filter({hasText:'Zapisz regułę'}).last().waitFor();
    const state=await api('state');
    const jobs=state.jobs.filter(j=>j.flowId===id);
    assert.equal(jobs.length,2);
    for (const a of attempts) assert.ok(jobs.some(j=>j.id===a.id && j.text===text && j.status==='done'));
    const replies=attempts.map(a=>state.messages.find(m=>m.jobId===a.id && m.role==='assistant')?.text);
    assert.match(replies[0],/Save a rule/);
    assert.match(replies[1],/Zapisz regułę/);
    assert.deepEqual(await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('marvin-pending-'))),[]);
    if (proof) await writeFile(join(proof,'workflow-receipts.json'),JSON.stringify({attempts,jobs,replies},null,2));
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id:bot.id});
    await api('remove',{kind:'bot',id:desk.id});
  }
}

export async function deletionClearsPending({browser,base,api}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4500);
  const bots=await Promise.all(['Notebook A','Notebook B'].map(name=>api('bot',{name})));
  const attempts=[];
  try {
    await page.route('**/api/message',route=>{
      attempts.push(route.request().postDataJSON().id);
      return route.abort('failed');
    });
    await page.goto(base);
    for (const {id} of bots) {
      await page.getByTestId(`bot-${id}`).click();
      await page.getByTestId('composer').fill('Private draft');
      await page.getByTestId('send').click();
      await page.locator('#send:enabled').waitFor();
    }
    const stored=()=>page.evaluate(()=>JSON.stringify(Object.entries(sessionStorage).filter(([key])=>key.startsWith('marvin-pending-'))));
    assert.equal(attempts.length,2);
    assert.ok(attempts.every(id=>(id && id.length>0)));
    assert.ok((await stored()).includes(attempts[0]));
    assert.ok(!(await stored()).includes('Private draft'));
    await api('remove',{kind:'bot',id:bots[0].id});
    await page.getByTestId(`bot-${bots[0].id}`).waitFor({state:'detached'});
    const remaining=await stored();
    assert.ok(!remaining.includes(attempts[0]),'Do not retain a deleted bot’s pending IDs');
    assert.ok(remaining.includes(attempts[1]));
  } finally {
    await page.close();
    const state=await api('state');
    for (const {id} of bots) if (state.bots.some(b=>b.id===id)) await api('remove',{kind:'bot',id});
  }
}

export async function routineAfterRefresh({browser,base,api}) {
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  const bot=await api('bot',{name:'Routine recovery'});
  const routine={botId:bot.id,name:'Weekly notes',text:'/note Work log',due:Date.now()+3600000,every:604800,enabled:true};
  const {id}=await api('routine',routine);
  let disrupted=false;
  try {
    await page.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
    await page.route('**/api/state',route=>disrupted?route.fulfill({status:503}):route.continue());
    await page.goto(base);
    await page.getByTestId(`bot-${bot.id}`).click();
    await page.getByTestId('profile').click();
    await page.getByTestId('routines').click();
    const toggle=page.getByRole('checkbox',{name:'Enable Weekly notes'});
    const status=page.getByTestId('routine-status');
    assert.ok(await toggle.isChecked());
    disrupted=true;
    await toggle.click();
    await page.locator('#shell.offline').waitFor({state:'attached'});
    await page.waitForFunction(()=>!document.querySelector('.routine-switch input')?.disabled);
    assert.equal((await api('state')).routines.find(r=>r.id===id).enabled,false);
    assert.equal(await status.innerText(),'Paused','A successful pause survives a lost state refresh');
    assert.equal(await toggle.isChecked(),false);
    await page.getByTestId('skills').click();
    await page.getByTestId('routines').click();
    assert.equal(await status.innerText(),'Paused','Reopening the tab cannot undo an acknowledged pause');
    await api('routine',{...routine,id});
    disrupted=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await status.filter({hasText:'Active'}).waitFor();
    assert.ok(await toggle.isChecked());
    const snapshot=await api('state');
    const latest={id:'routine-history',routineId:id,botId:bot.id,text:routine.text,at:Date.now(),status:'running'};
    for (const phase of ['running','done']) {
      const previous={...latest,id:'previous',at:latest.at-60000,status:'failed',error:'Run interrupted'};
      const other={...previous,id:'other',botId:'scout',error:'Other bot'};
      await page.route('**/api/state',route=>route.fulfill({json:{...snapshot,jobs:[...snapshot.jobs,previous,other,{...latest,status:phase}]}}),{times:1});
      await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      await page.getByText(new RegExp(`Last run · .* · ${phase}`)).waitFor();
    }
    disrupted=true;
    await page.getByText('Recent runs · 2').click();
    const history=await page.getByTestId('routine-history').innerText();
    assert.match(history,/done[\s\S]*failed[\s\S]*Run interrupted/);
    assert.doesNotMatch(history,/Other bot/);
    await page.getByTestId('new-routine').click();
    await page.getByRole('textbox',{name:'Name',exact:true}).fill('Daily brief');
    await page.getByRole('textbox',{name:'Message or task'}).fill('Review new messages');
    await page.getByTestId('save-item').click();
    const saved=page.getByRole('button',{name:/Daily brief/});
    await saved.waitFor();
    assert.ok((await api('state')).routines.some(r=>r.botId===bot.id && r.name==='Daily brief'));
    await saved.click();
    await page.getByRole('button',{name:'Remove routine'}).click();
    await page.getByRole('button',{name:'Remove now'}).click();
    await page.getByTestId('new-routine').waitFor();
    assert.equal(await saved.count(),0,'Removal is reflected despite a lost state refresh');
    assert.ok(!(await api('state')).routines.some(r=>r.botId===bot.id && r.name==='Daily brief'));
    await page.getByRole('button',{name:'Edit bot'}).click();
    await page.getByTestId('place-bot').click();
    await page.getByRole('button',{name:'Show bot',exact:true}).waitFor();
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    await page.getByRole('button',{name:'Edit bot'}).click();
    assert.equal(await page.getByTestId('place-bot').innerText(),'Show bot');
    assert.equal((await api('state')).bots.find(b=>b.id===bot.id).placement,'hidden');
  } finally {
    await page.close();
    await api('remove',{kind:'bot',id:bot.id});
  }
}

async function stopPreparingReport({browser,base,api}) {
  const page=await browser.newPage({viewport:{width:1366,height:800},reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  const {id}=await api('bot',{name:'Playback',notify:true});
  const release=Promise.withResolvers();
  try {
    await page.route('**/api/speech',async route=>{
      await release.promise;
      await route.abort();
    });
    await page.goto(base);
    await page.getByTestId(`bot-${id}`).click();
    await api('routine',{botId:id,name:'Notes',text:'/note Check the notebook.',due:Date.now(),enabled:true,call:true});
    const preparing=page.waitForRequest('**/api/speech');
    await page.getByRole('button',{name:'Play report from Playback'}).click();
    await preparing;
    await page.getByTestId('composer').fill('Keep this draft');
    await page.getByTestId('interrupt').click();
    const top=(await page.locator('#compose').boundingBox()).y;
    for (const control of ['play-again','playback-speed']) {
      const box=await page.getByTestId(control).boundingBox();
      assert.ok(box && box.y+box.height<=top,`${control} must clear the composer after stopping during preparation`);
    }
    assert.equal(await page.getByTestId('playback-time').isVisible(),false);
    await page.getByTestId('playback-speed').selectOption({value:'0.75'});
    await page.getByTestId('hang-up').click();
    assert.equal(await page.getByTestId('composer').inputValue(),'Keep this draft');
  } finally {
    release.resolve();
    await page.close();
    await api('remove',{kind:'bot',id});
  }
}

export async function deleteAcrossDevices({browser, base, proof, api}) {
  await stopPreparingReport({browser,base,api});
  await routineAfterRefresh({browser,base,api});
  await savedWorkflowAfterRefresh({browser,base,api,proof});
  await deletionClearsPending({browser,base,api});
  await stopHiddenDictation({browser,base});
  await keepRetypedDraft({browser,base,api});
  await reviewFlowRemoval({browser,base,api});
  await reviewInventory({browser,base,api});
  await confirmCurrentBot({browser,base,api});
  await voiceExpiry({browser,base,api});
  await repeatAfterRecovery({browser,base,api});
  const {id} = await api('bot',{name:'Atlas',color:'#72b7ff'});
  const unrelated = await api('flow',{name:'Morning check',botId:'scout',
    nodes:[{id:'review',botId:'scout',text:'/help',after:[]}]});
  const flow = await api('flow',{name:'Morning check',botId:'scout',
    nodes:[{id:'review',botId:id,text:'/help',after:[]}]});
  const desktop = await browser.newPage();
  const phone = await browser.newPage({viewport:{width:320,height:650},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  for (const page of [phone,desktop]) page.setDefaultTimeout(5000);
  try {
    await desktop.addInitScript(()=>sessionStorage.setItem('marvin-token','test-session'));
    await Promise.all([desktop.goto(base),phone.goto(base)]);
    await phone.getByTestId(`options-${id}`).tap();
    await phone.getByRole('button',{name:'Delete bot'}).waitFor();
    await phone.screenshot({path:join(proof,'phone-bot-menu.png')});
    await phone.getByRole('button',{name:'Delete bot'}).tap();
    const preview=phone.locator('#delete-confirmation');
    assert.match(await preview.innerText(),/Morning check/,'Known cross-bot steps must be flagged before the destructive action');
    await preview.getByRole('button',{name:'Open workflow'}).waitFor();
    assert.equal(await preview.getByRole('button',{name:'Delete',exact:true}).count(),0);
    await phone.screenshot({path:join(proof,'phone-linked-workflow.png')});
    await preview.getByRole('button',{name:'Open workflow'}).tap();
    await phone.getByTestId('node-bot').waitFor();
    await phone.getByTestId('node-bot').selectOption({value:'marvin'});
    const actions=[];
    const observe=request=>{if(request.method()==='POST') actions.push(request.url());};
    phone.on('request',observe);
    await api('flow',{id:flow.id,name:'Morning check',botId:'scout',nodes:[{id:'review',botId:'scout',text:'/help',after:[]}]});
    await phone.getByRole('button',{name:'Review deletion',exact:true}).tap();
    await preview.getByRole('heading',{name:'Delete Atlas?'}).waitFor();
    assert.deepEqual(actions,[],'Remote reassignment only returns to review');
    phone.off('request',observe);
    assert.ok((await api('state')).bots.some(bot=>bot.id===id));
    await phone.getByRole('button',{name:'Cancel',exact:true}).tap();
    await preview.waitFor({state:'detached'});
    await phone.getByTestId(`options-${id}`).and(phone.locator(':focus')).waitFor();
    await phone.getByTestId(`bot-${id}`).tap();
    await phone.getByTestId('profile').tap();
    await phone.getByRole('button',{name:'Edit bot'}).tap();
    await phone.getByTestId('bot-name').fill('Unsaved');
    await phone.getByTestId('voice-settings').tap();
    const unobscured=element=>{
      const box=element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
    };
    const saveBot=phone.getByTestId('save-bot');
    assert.ok(await saveBot.evaluate(unobscured),'Save is reachable while editing voice settings');
    await phone.route('**/api/bot',route=>route.fulfill({status:400,json:{error:'Name unavailable.'}}),{times:1});
    await saveBot.tap();
    const failure=phone.getByRole('alert').filter({hasText:'Name unavailable.'});
    await failure.waitFor();
    assert.ok(await failure.evaluate(unobscured),'Save reveals the error without losing edits');
    assert.equal(await phone.getByTestId('bot-name').inputValue(),'Unsaved');
    assert.equal((await api('state')).bots.find(b=>b.id===id).name,'Atlas');
    await phone.getByTestId('delete-bot').tap();
    const dialog = phone.locator('#delete-confirmation');
    assert.equal(await dialog.getByRole('heading').innerText(),'Delete Atlas?');
    assert.equal(await dialog.getByRole('button',{name:'Hide instead'}).isVisible(),true);
    assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    assert.equal(await dialog.getByText('Cancel').evaluate(el=>el===document.activeElement),true);
    await phone.screenshot({path:join(proof,'phone-delete.png')});
    await api('flow',{id:flow.id,name:'Morning check',botId:'scout',nodes:[{id:'review',botId:id,text:'/help',after:[]}]});
    await phone.route('**/api/remove',route=>route.fulfill({status:401}),{times:1});
    await dialog.getByRole('button',{name:'Delete',exact:true}).tap();
    const token=phone.getByLabel('Marvin token');
    await token.waitFor();
    await phone.keyboard.press('Escape');
    await token.waitFor({state:'hidden'});
    assert.equal(await phone.getByTestId('bot-name').inputValue(),'Unsaved');
    const blocked=phone.waitForResponse(r=>r.url().endsWith('/api/remove') && r.status()===400);
    await dialog.getByRole('alert').evaluate(el=>{
      window.rejections=[];
      new MutationObserver(()=>{
        if (el.textContent) window.rejections.push(el.textContent);
      }).observe(el,{childList:true});
    });
    await dialog.getByRole('button',{name:'Delete',exact:true}).tap();
    assert.equal((await (await blocked).json()).blockingFlowId,flow.id);
    await dialog.getByRole('button',{name:'Open workflow'}).waitFor();
    assert.ok(await dialog.getByRole('button',{name:'Hide instead'}).isVisible());
    const rejection = await dialog.getByRole('alert').filter({hasText:'Morning check'}).innerText();
    assert.deepEqual(await phone.evaluate(()=>window.rejections),[rejection],'announce only the final workflow guidance');
    assert.match(rejection,/Morning check/);
    assert.match(rejection,/Scout/);
    const session = await phone.context().newCDPSession(phone);
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    await session.detach();
    const blockedDialog = nodes.find(n=>n.role?.value==='dialog' && n.name?.value.includes('Atlas'));
    assert.equal(blockedDialog?.description?.value, rejection);
    const buttons = await dialog.getByRole('button').evaluateAll(items => items.map(el=>el.getBoundingClientRect().top));
    assert.ok(buttons[0]<=buttons[1], 'Tab follows the visible order of recovery actions');
    assert.equal(await dialog.getByRole('button',{name:'Delete',exact:true}).count(),0);
    await phone.screenshot({path:join(proof,'phone-delete-blocked.png')});
    await dialog.getByRole('button',{name:'Open workflow'}).tap();
    assert.equal(await phone.getByTestId('node-bot').inputValue(),id);
    assert.ok(await phone.getByTestId('node-task').isDisabled());
    assert.equal(await phone.getByTestId('remove-node').count(),0);
    assert.match(await phone.getByTestId('graph-dialog').innerText(),/Reassign.*Atlas.*before deleting/i);
    assert.match(await phone.getByTestId('graph-dialog').innerText(),/won’t run/);
    await phone.screenshot({path:join(proof,'phone-workflow-fix.png')});
    await phone.getByTestId('node-bot').selectOption({value:'scout'});
    await phone.getByTestId('back-to-list').tap();
    await phone.locator(`[data-flow-id="${flow.id}"]`).getByTestId('edit-flow').tap();
    assert.ok(await phone.getByTestId('node-task').isDisabled());
    assert.equal(await phone.getByTestId('node-bot').inputValue(),'scout');
    assert.equal(await phone.getByTestId('run-flow').count(),0);
    const outage=route=>route.fulfill({status:503});
    await phone.route('**/api/state',outage);
    await phone.getByTestId('save-flow').tap();
    await phone.getByTestId('graph-dialog').waitFor({state:'detached'});
    await dialog.getByRole('heading',{name:'Delete Atlas?'}).waitFor();
    await phone.unroute('**/api/state',outage);
    await phone.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    assert.ok((await api('state')).bots.some(bot=>bot.id===id),'Repair must never delete the bot');
    await dialog.getByRole('button',{name:'Cancel'}).tap();
    const afterRepair=await api('state');
    const saved=afterRepair.flows.find(f=>f.id===flow.id);
    assert.deepEqual(saved.nodes,[{id:'review',botId:'scout',text:'/help',after:[]}]);
    assert.ok(!afterRepair.jobs.some(j=>j.flowId===flow.id));
    assert.equal(saved.botId,'scout');
    assert.equal(await phone.getByTestId('bot-name').inputValue(),'Unsaved');
    await api('remove',{kind:'flow',id:flow.id});
    await api('remove',{kind:'flow',id:unrelated.id});
    await desktop.reload();
    await desktop.getByTestId('composer').fill('Keep this draft');
    await desktop.getByTestId(`bot-${id}`).click({button:'right'});
    await desktop.screenshot({path:join(proof,'desktop-bot-menu.png'),animations:'disabled'});
    const name=desktop.getByTestId('bot-marvin').locator('.row-title strong');
    assert.ok(await name.evaluate(el=>el.clientWidth>=el.scrollWidth),'Keep Marvin readable even with a warning and time');
    await desktop.getByRole('button',{name:'Delete bot'}).click();
    await desktop.keyboard.press('Tab');
    await desktop.keyboard.press('Enter');
    await phone.getByTestId('new-bot').waitFor();
    await desktop.getByTestId(`bot-${id}`).waitFor({state:'detached'});
    assert.equal(await desktop.getByTestId('composer').inputValue(),'Keep this draft');
    assert.equal(await phone.locator('dialog[open]').count(),0);
    await phone.reload();
    await phone.getByTestId('bot-scout').waitFor();
    assert.equal(await phone.getByTestId(`bot-${id}`).count(),0);
    const other=await api('bot',{name:'Notebook',color:'#b098ff'});
    await desktop.getByTestId(`bot-${other.id}`).click();
    await desktop.getByTestId('profile').click();
    await desktop.getByTestId('new-memory').click();
    await desktop.getByLabel('Name',{exact:true}).fill('Lunch');
    await desktop.getByLabel('Remember',{exact:true}).fill('Noon');
    await desktop.route('**/api/memory',async route=>{
      const response=await route.fetch();
      assert.equal(response.status(),200);
      await api('remove',{kind:'bot',id:other.id});
      await route.fulfill({response});
    },{times:1});
    await desktop.locator('#sheet form').evaluate(form=>form.onsubmit(new Event('submit')));
    assert.equal(await desktop.getByTestId(`bot-${other.id}`).count(),0);
    assert.equal(await desktop.locator('dialog[open]').count(),0,'A completed save reopened a deleted profile');
    const temporary=await api('bot',{name:'Temporary',color:'#b098ff'});
    const row=desktop.getByTestId(`bot-${temporary.id}`);
    await row.waitFor();
    await desktop.getByTestId('composer').clear();
    await desktop.evaluate(()=>{
      window.SpeechRecognition = class {
        start() { window.listening=true; this.onstart?.(); }
        abort() { window.listening=false; }
      };
    });
    await desktop.getByTestId('voice').click();
    await desktop.waitForFunction(()=>window.listening===true);
    await desktop.route('**/api/state',route=>route.fulfill({status:401}),{times:1});
    await desktop.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await desktop.getByLabel('Marvin token').waitFor();
    assert.equal(await desktop.evaluate(()=>window.listening),false,'Sign-in must stop speech recognition');
    assert.equal(await desktop.getByTestId('voice-call').count(),0);
    await api('remove',{kind:'bot',id:temporary.id});
    await desktop.keyboard.press('Escape');
    await row.waitFor({state:'detached'});
    await phone.route('**/api/state',route=>route.fulfill({status:401}),{times:1});
    await phone.reload();
    await token.waitFor();
    await phone.keyboard.press('Escape');
    assert.ok(await phone.locator('#login[open]').count(),'An unauthenticated first load exposed controls');
    await token.fill('test-session');
    await phone.getByRole('button',{name:'Connect',exact:true}).tap();
    await phone.getByTestId('bot-marvin').waitFor();
    const query=desktop.getByRole('searchbox',{name:'Search chats'});
    await query.fill('arv');
    assert.equal(await desktop.getByTestId('bot-marvin').locator('mark').innerText(),'arv');
    await query.fill('');
    const archive=await api('bot',{name:'Archive',color:'#b098ff'});
    await phone.getByTestId(`bot-${archive.id}`).tap();
    const long='Look at this line.\n'.repeat(160)+'Last line.';
    await api('message',{botId:archive.id,id:crypto.randomUUID(),text:long,channel:'chat'});
    const bubble=phone.getByTestId('message-user').filter({hasText:'Last line.'});
    await bubble.waitFor();
    await bubble.evaluate(el=>el.scrollIntoView({block:'end'}));
    const box=await bubble.boundingBox();
    await phone.touchscreen.tap(box.x+32,box.y+box.height-24);
    const copy=phone.locator('#message-menu').getByRole('button',{name:'Copy'});
    await copy.waitFor();
    assert.ok(await copy.evaluate(el=>{
      const {top,bottom}=el.getBoundingClientRect();
      return top>=0 && bottom<=innerHeight;
    }),'Long-message actions are outside the viewport');
    await phone.keyboard.press('Escape');
    await api('remove',{kind:'bot',id:archive.id});
  } finally {
    await Promise.all([desktop.close(),phone.close()]);
  }
}

export async function checkDevices({ base, proof, api, waitFor, source, effects, investigations }) {
  const browser = await chromium.launch();
  const errors = [];
  try {
    await botContextMenu({browser,base});
    if (existsSync(firefox.executablePath())) {
      const gecko=await firefox.launch();
      try { await botContextMenu({browser:gecko,base}); }
      finally { await gecko.close(); }
    }
    await deleteAcrossDevices({browser,base,proof,api});
    await crossModeWrites({browser,base,api,waitFor,effects,proof,source});
    await delayedDictation(browser, base);
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
    });
    for (const page of [desktop, phone]) {
      page.setDefaultTimeout(7500);
      page.on('pageerror', err => errors.push(err.message));
    }
    await Promise.all([desktop.goto(base), phone.goto(base)]);
    await phone.getByTestId('bot-marvin').tap();
    await desktop.getByTestId('bot-marvin').click();
    const transcript = phone.getByTestId('message-assistant');
    const voice = desktop.getByTestId('voice-call');
    const stop = phone.getByRole('button', { name: 'Stop task' });

    await desktop.getByTestId('composer').fill('/remember timezone=Warsaw');
    await desktop.keyboard.press('Enter');
    await transcript.filter({hasText:'Saved: timezone'}).waitFor();
    await phone.getByTestId('composer').fill('/recall');
    await phone.getByTestId('send').tap();
    await transcript.filter({hasText:'timezone: Warsaw'}).waitFor();
    await desktop.getByTestId('message-assistant').filter({hasText:'timezone: Warsaw'}).last().waitFor();
    const search=desktop.getByRole('searchbox',{name:'Search chats'});
    await search.fill('Warsaw');
    assert.equal(await desktop.locator('#matches').innerText(),'1 of 2');
    assert.ok(await desktop.getByRole('button',{name:/Edit in this chat/}).isVisible());
    assert.ok(await desktop.getByRole('searchbox',{name:'Find in chat'}).isHidden());
    await search.press('Shift+Enter');
    assert.equal(await desktop.locator('#matches').innerText(),'1 of 2');
    await desktop.getByTestId('bot-marvin').click();
    const query=desktop.getByRole('searchbox',{name:'Find in chat'});
    assert.equal(await search.inputValue(),'');
    assert.equal(await query.inputValue(),'Warsaw');
    assert.equal(await desktop.locator('#matches').innerText(),'1 of 2');
    await query.press('Enter');
    assert.equal(await desktop.locator('#matches').innerText(),'2 of 2');
    await query.press('Enter');
    assert.equal(await desktop.locator('#matches').innerText(),'2 of 2');
    await query.press('Shift+Enter');
    assert.equal(await desktop.locator('#matches').innerText(),'1 of 2');
    assert.ok(await desktop.getByTestId('message-user').filter({hasText:'/recall'}).last().isVisible(),
      'Find must preserve the messages between matches');
    await query.press('Escape');
    assert.equal(await desktop.locator('#thread mark').count(),0);
    await transcript.filter({hasText:'timezone: Warsaw'}).last().tap();
    const actions=phone.locator('#message-menu');
    await actions.getByRole('button',{name:'Read aloud'}).waitFor();
    await actions.getByRole('button',{name:'Copy',exact:true}).waitFor();
    await phone.keyboard.press('Escape');
    await phone.screenshot({path:join(proof,'phone-memory.png')});
    await phone.getByRole('button', { name: 'All chats' }).tap();
    await phone.getByTestId('bot-scout').tap();
    const scout = transcript.filter({hasText:'report: brief'});
    await scout.first().waitFor();
    const before = await scout.count();
    await phone.getByTestId('composer').fill('/recall');
    await phone.getByTestId('send').tap();
    await scout.nth(before).waitFor();
    assert.equal(await transcript.filter({hasText:'Warsaw'}).count(),0);
    await phone.getByRole('button', { name: 'All chats' }).tap();
    await phone.getByTestId('bot-marvin').tap();

    await desktop.getByTestId('voice').click();
    const submit = async key => {
      const text = `/tool release_status {"hold":"${key}"}`;
      const started = once(source,'held',{signal:AbortSignal.timeout(15000)});
      await desktop.getByTestId('voice-input').fill(text);
      await desktop.getByTestId('voice-send').click();
      await stop.waitFor();
      const state = await waitFor(s => s.jobs.some(j => j.text === text && j.status === 'running'));
      const job = state.jobs.find(j => j.text === text);
      const [release] = await started;
      return {job, release};
    };
    const first = await submit('cancel');
    const activity=phone.locator('#activity');
    await activity.getByText('Checking release status',{exact:true}).waitFor();
    assert.equal(await activity.innerText(),'Checking release status');
    assert.match(await stop.getAttribute('aria-description'),/release status.*Voice/i);
    const touchTarget=await stop.boundingBox();
    assert.ok(touchTarget.width>=44 && touchTarget.height>=44);
    assert.equal(await activity.evaluate(el=>el.getAnimations({subtree:true}).length),0);
    await phone.screenshot({path:join(proof,'phone-stop.png')});
    await stop.tap();
    await waitFor(s => s.jobs.find(j => j.id === first.job.id)?.status === 'cancelled');
    first.release();
    await voice.getByText('Task stopped.').waitFor();
    await desktop.screenshot({path:join(proof,'desktop-stopped.png')});
    const second = await submit('hangup');
    await desktop.getByTestId('hang-up').click();
    const work=desktop.locator('#activity');
    await work.getByText('Checking release status',{exact:true}).waitFor();
    assert.equal(await work.evaluate(el=>el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===Infinity).length),3);
    const question='jaki jest ostatni mejl ktory dostalem?';
    await desktop.getByTestId('composer').fill(question);
    await desktop.keyboard.press('Enter');
    await work.getByText(/Sprawdzam ostatnią wiadomość/).waitFor();
    const queued=(await api('state')).jobs.find(j=>j.text===question);
    assert.equal(queued.status,'queued');
    await desktop.getByTestId('composer').focus();
    await desktop.keyboard.press('Shift+Tab');
    await desktop.keyboard.press('Shift+Tab');
    const focused=work.locator('button:focus-visible');
    assert.equal(await focused.getAttribute('data-stop-job'),queued.id);
    assert.equal(await focused.evaluate(el=>getComputedStyle(el).opacity),'1');
    await desktop.screenshot({path:join(proof,'desktop-queued-stop.png')});
    await desktop.keyboard.press('Enter');
    await waitFor(s=>s.jobs.some(j=>j.id===queued.id && j.status==='cancelled') &&
      s.jobs.some(j=>j.id===second.job.id && j.status==='running'));
    await desktop.getByTestId('bot-scout').click();
    await desktop.getByTestId('bot-marvin').getByText('Checking release status',{exact:true}).waitFor();
    await desktop.screenshot({path:join(proof,'desktop-working.png')});
    second.release();
    await transcript.filter({hasText:'Approved build 83'}).waitFor();
    await desktop.getByTestId('bot-marvin').getByText('New',{exact:true}).waitFor();
    assert.ok(await desktop.getByTestId('bot-marvin').locator('time').isVisible());
    await desktop.screenshot({path:join(proof,'desktop-unread.png')});
    await desktop.close();
    await phone.reload();
    await phone.getByTestId('bot-marvin').tap();
    await transcript.filter({hasText:'Approved build 83'}).waitFor();
    const state = await api('state');
    const replies = id => state.messages.filter(m=>m.role==='assistant' && m.jobId===id);
    assert.equal(replies(first.job.id).length,0);
    assert.equal(replies(queued.id).length,0);
    assert.deepEqual(replies(second.job.id).map(m=>m.text),['Approved build 83']);
    assert.deepEqual(errors,[]);
    await phone.screenshot({path:join(proof,'phone-after-close.png')});
    await writeFile(join(proof,'devices.json'),JSON.stringify({
      jobs:state.jobs.filter(j=>[first.job.id,second.job.id,queued.id].includes(j.id)), messages:state.messages, errors
    },null,2));
    console.log('Two devices: private rules, remote cancellation and one answer after hang-up and reload.');
    await lostReceipts(phone,waitFor,effects,proof);
    await queuedRetry(phone,waitFor,api,source,effects,proof);
    assert.deepEqual(errors,[]);
    await phone.close();
    await touchInvestigation({browser,base,proof,api,waitFor,investigations});
  } finally {
    await browser.close();
  }
}

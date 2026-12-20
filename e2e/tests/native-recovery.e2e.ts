import { readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test, expect, type APIRequest } from 'e2e';
import { apiBase, fetchState, fillComposer, openBotChat, openStartScreen, pollState, uniqueRunId, type MessageRecord } from './support.ts';

async function report(request: APIRequest) {
  const id = uniqueRunId();
  expect(await request.post(`${apiBase()}/api/message`, {json:{id,botId:'marvin',text:'/compare'}})).toBeOK();
  const reply=await pollState(request,s=>s.messages.find(m=>m.jobId===id && m.role==='assistant'),'new report');
  return (reply as MessageRecord & {answer:{blocks:{choices:{id:string}[]}[]}}).answer.blocks[2].choices[0].id;
}

test('a bot removed before its creation receipt leaves the inbox usable', {platforms:['ios']}, async ({app,screen,platform,request})=>{
  const file=join(dirname(process.env.MARVIN_COMPARISON_PROOF!),'remove-on-create');
  const name=`Ephemeral ${uniqueRunId()}`;
  await writeFile(file,name);
  try {
    await openStartScreen(app,screen,platform);
    await screen.getByTestId('new-bot').tap();
    await screen.getByTestId('bot-name').fill(name);
    await screen.getByRole('button',{name:'Create',exact:true}).tap();
    await expect(screen.getByText(/Pull down to refresh/)).toBeVisible();
    await screen.getByRole('button',{name:'OK'}).tap();
    await expect(screen.getByTestId('bot-marvin')).toBeVisible();
    expect((await fetchState(request)).bots.some(bot=>bot.name===name)).toBe(false);
  } finally { await rm(file,{force:true}); }
});

test('permission errors stay visible on a previously connected device', {platforms:['ios']}, async ({app,screen,platform})=>{
  const denied=join(dirname(process.env.MARVIN_COMPARISON_PROOF!),'deny-request');
  await openBotChat(app,screen,platform,'marvin');
  try {
    await writeFile(denied,'/api/state');
    await expect(screen.getByText(/Check the server token/)).toBeVisible();
  } finally { await rm(denied,{force:true}); }
  await expect(screen.getByText(/Check the server token/)).toBeHidden();
});

test('switching out of Computer mode preserves an unconfirmed native write', {platforms:['ios']}, async ({app,screen,platform,request})=>{
  const proof=dirname(process.env.MARVIN_COMPARISON_PROOF!);
  const offline=join(proof,'offline');
  const text='/tool save {"build":86}';
  const drop=join(proof,'drop-message');
  const original=await request.post(`${apiBase()}/api/bot`,{json:{name:'Receipt recovery'}});
  const {id}=await original.json<{id:string}>();
  const evidence=async()=>JSON.parse(await readFile(join(proof,'ios-writes.json'),'utf8'));
  try {
    const flow=await request.post(`${apiBase()}/api/flow`,{json:{botId:id,name:'Briefing',nodes:[
      {id:'one',botId:'scout',text:'/help',after:[]}
    ]}});
    expect(flow).toBeOK();
    const {id:flowId}=await flow.json<{id:string}>();
    await openBotChat(app,screen,platform,id);
    await screen.getByTestId('compose-tools').tap();
    await screen.getByRole('button',{name:'Computer mode',exact:true}).tap();
    await expect(screen.getByText('Computer mode · text and voice',{exact:true})).toBeVisible();
    await fillComposer(screen,text);
    await writeFile(offline,id);
    await screen.getByTestId('send').tap();
    await pollState(request,s=>s.jobs.find(j=>j.botId===id && j.status==='done'),'accepted original write');
    await expect(screen.getByText(/Not confirmed/)).toBeVisible();
    await screen.getByTestId('compose-tools').tap();
    await screen.getByRole('button',{name:'Leave computer mode',exact:true}).tap();
    await expect(screen.getByText('Computer mode · text and voice',{exact:true})).toBeHidden();
    await expect(screen.getByTestId('composer')).toHaveValue(text);
    await screen.getByRole('button',{name:'Inbox',exact:true}).tap();
    await screen.getByRole('button',{name:/Check connection/}).tap();
    await expect(screen.getByTestId('server-url')).toBeDisabled();
    await screen.getByRole('button',{name:'Save',exact:true}).tap();
    await screen.getByTestId(`bot-${id}`).tap();
    await expect(screen.getByTestId('composer')).toHaveValue(text);
    await expect(screen.getByRole('button',{name:'Review message',exact:true})).toBeVisible();
    await screen.getByTestId('send').tap();
    const retry=screen.getByRole('button',{name:'Retry in Computer mode',exact:true});
    await expect(retry).toBeVisible();
    await expect(screen.getByText(/Check the destination.*same request ID.*existing job/)).toBeVisible();
    await expect(screen.getByRole('button',{name:'Copy request',exact:true})).toBeVisible();
    await app.screenshot('native-write-review');
    expect((await evidence()).writes).toHaveLength(1);
    await screen.getByRole('button',{name:'Keep for later',exact:true}).tap();
    await expect(retry).toBeHidden();
    await expect(screen.getByTestId('composer')).toHaveValue(text);
    const review=screen.getByRole('button',{name:/Not confirmed.*Review/});
    await expect(review).toBeEnabled();
    expect((await evidence()).writes).toHaveLength(1);
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('workflows'),{direction:'down'});
    await screen.getByTestId('workflows').tap();
    await screen.getByRole('button',{name:'Run Briefing',exact:true}).tap();
    await screen.getByTestId('workflow-input').fill('Review the calendar');
    await writeFile(drop,id);
    await screen.getByRole('button',{name:'Start run',exact:true}).tap();
    await expect(screen.getByText(/Run not confirmed/)).toBeVisible();
    const second=await pollState(request,s=>s.jobs.find(j=>j.flowId===flowId && j.status==='done'),'accepted second request');
    await rm(drop);
    await screen.getByRole('button',{name:'Done',exact:true}).tap();
    await screen.getByRole('button',{name:/Back|Edit Receipt recovery/}).first().tap();
    await screen.getByRole('button',{name:'Cancel',exact:true}).tap();
    const pending=screen.getByTestId('pending-requests');
    await expect(pending).toContainText('Review 2 requests');
    await pending.tap();
    await expect(screen.getByText('2 pending requests',{exact:true}).last()).toBeVisible();
    await expect(screen.getByRole('button',{name:/Computer.*save/})).toBeVisible();
    const briefing=screen.getByRole('button',{name:/Briefing.*Review the calendar/});
    await expect(briefing).toBeVisible();
    await app.screenshot('pending-requests');
    await briefing.tap();
    await expect(screen.getByText('Review the calendar',{exact:true})).toBeVisible();
    await expect(screen.getByText('Briefing',{exact:true}).last()).toBeVisible();
    await expect(screen.getByText('Receipt recovery · Workflow',{exact:true})).toBeVisible();
    await expect(retry).toBeHidden();
    await app.screenshot('pending-briefing');
    await screen.getByRole('button',{name:'Keep for later',exact:true}).tap();
    await expect(pending).toContainText('Review 2 requests');
    await pending.tap();
    await briefing.tap();
    await screen.getByRole('button',{name:'Retry',exact:true}).tap();
    await expect(review).toBeEnabled();
    await expect(screen.getByTestId('composer')).toHaveValue(text);
    expect((await evidence()).writes).toHaveLength(1);
    expect((await fetchState(request)).jobs.filter(j=>j.flowId===flowId).map(j=>j.id)).toEqual([second.id]);
    const edited=text+' ';
    await fillComposer(screen,edited);
    await expect(screen.getByTestId('composer')).toHaveValue(edited);
    await expect(screen.getByRole('button',{name:'Review message',exact:true})).toBeVisible();
    await screen.getByTestId('send').tap();
    await expect(retry).toBeVisible();
    expect((await evidence()).writes).toHaveLength(1);
    await retry.tap();
    await expect(retry).toBeHidden();
    await expect(screen.getByTestId('composer')).toBeVisible();
    await expect(screen.getByText(/Not confirmed/)).toBeHidden();
    await expect(screen.getByTestId('composer')).toHaveValue(edited);
    await expect(screen.getByRole('button',{name:'Send',exact:true})).toBeEnabled();
    const {writes,effects}=await evidence();
    expect(writes).toEqual([writes[0],writes[0]]);
    expect(writes[0]).toMatchObject({text,botId:id,status:200,channel:'computer'});
    expect(effects).toEqual([{build:86}]);
    expect((await fetchState(request)).jobs.filter(j=>j.botId===id).map(j=>j.id).sort()).toEqual([writes[0].id,second.id].sort());
  } finally {
    await rm(drop,{force:true});
    await rm(offline,{force:true});
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id}})).toBeOK();
  }
});

for (const workflow of [false,true]) {
  test(workflow ? 'retry identifies the original workflow and recipients' : 'retry keeps a retyped draft with the same words',
    {platforms:['ios']}, async ({app,screen,platform,request})=>{
    const proof=dirname(process.env.MARVIN_COMPARISON_PROOF!);
    const offline=join(proof,'offline');
    const drop=join(proof,'drop-message');
    const created=await request.post(`${apiBase()}/api/bot`,{json:{name:'Project desk'}});
    expect(created).toBeOK();
    const {id}=await created.json<{id:string}>();
    try {
      if (workflow) {
        expect(await request.post(`${apiBase()}/api/flow`,{json:{botId:id,name:'Review notes',nodes:[
          {id:'check',botId:'scout',text:'/help',after:[]},
          {id:'context',botId:'marvin',text:'/help',after:[]},
          {id:'review',botId:id,text:'/recall',after:['context','check','context']},
        ]}})).toBeOK();
      }
      await openBotChat(app,screen,platform,id);
      if (workflow) {
        await screen.getByTestId('compose-tools').tap();
        await screen.getByRole('button',{name:'Workflows',exact:true}).tap();
        await screen.getByRole('button',{name:/Review notes/}).tap();
        await expect(screen.getByTestId('workflows-panel')).toBeHidden();
      }
      const text=workflow?'Check the calendar':'/help';
      await fillComposer(screen,text);
      if (workflow) {
        await screen.getByTestId('send').tap();
        await expect(screen.getByRole('button',{name:'Start run',exact:true})).toBeVisible();
        await expect(screen.getByText(/Step 1.*Scout: \/help/)).toBeVisible();
        await expect(screen.getByText(/Step 3.*Project desk: \/recall\s+Inputs in order: Step 2, Step 1, Step 2/)).toBeVisible();
        await expect(screen.getByText(/Chat draft.*read.only/i)).toBeVisible();
        const content=screen.getByText(text,{exact:true});
        await expect(content).toBeVisible();
        const input=await content.boundingBox();
        const note=await screen.getByText(/All steps get your input/).boundingBox();
        const start=await screen.getByRole('button',{name:'Start run',exact:true}).boundingBox();
        if (!input || !note || !start) throw new Error('Missing workflow review or confirmation');
        expect(Math.max(input.y+input.height,note.y+note.height),'Start run must not overlap input details').toBeLessThanOrEqual(start.y-8);
        expect((await fetchState(request)).jobs.filter(j=>j.botId===id)).toHaveLength(0);
        await app.screenshot('workflow-confirmation');
        await screen.getByRole('button',{name:'Cancel',exact:true}).tap();
        await expect(screen.getByTestId('composer')).toHaveValue(text);
      }
      await writeFile(offline,id);
      await writeFile(drop,id);
      await screen.getByTestId('send').tap();
      if (workflow) await screen.getByRole('button',{name:'Start run',exact:true}).tap();
      const first=await pollState(request,s=>s.jobs.find(j=>j.botId===id && j.status==='done'),'original request completed');
      await expect(screen.getByText(/Not confirmed/)).toBeVisible();
      await rm(drop);
      const composer=screen.getByTestId('composer');
      if (workflow) {
        const detach=screen.getByRole('button',{name:'Remove workflow',exact:true});
        await detach.tap();
        await expect(detach).toBeHidden();
        await expect(screen.getByTestId('voice')).toBeEnabled();
        await expect(screen.getByRole('button',{name:/Not confirmed.*Review notes.*Review/})).toBeVisible();
      } else {
        await fillComposer(screen,'A different draft');
        await composer.fill(text);
        await expect(screen.getByRole('button',{name:'Review message',exact:true})).toBeVisible();
      }
      await screen.getByRole('button',{name:/Not confirmed.*Review/}).tap();
      const retry=screen.getByRole('button',{name:'Retry',exact:true});
      await expect(retry).toBeVisible();
      if (workflow) {
        await app.screenshot('workflow-retry');
        await expect(screen.getByText(/Review notes/)).toBeVisible();
        await expect(screen.getByText(/Step 1.*Scout: \/help/)).toBeVisible();
        await expect(screen.getByText(/Step 3.*Project desk: \/recall\s+Inputs in order: Step 2, Step 1, Step 2/)).toBeVisible();
        await expect(screen.getByText(/above the message field/)).toBeVisible();
        await expect(screen.getByText(/Check the destination/)).toBeHidden();
      }
      await retry.tap();
      await expect(retry).toBeHidden();
      await expect(screen.getByText(/Not confirmed/)).toBeHidden();
      await expect(composer).toHaveValue(text);
      await expect(screen.getByRole('button',{name:'Send',exact:true})).toBeEnabled();
      expect((await fetchState(request)).jobs.filter(j=>j.botId===id).map(j=>j.id)).toEqual([first.id]);
    } finally {
      await rm(drop,{force:true});
      await rm(offline,{force:true});
      expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id}})).toBeOK();
    }
  });
}

test('native retry reconciles a lost receipt and Stop cancels the held step', {platforms:['ios']}, async ({app,screen,platform,request})=>{
  const proof=dirname(process.env.MARVIN_COMPARISON_PROOF!);
  const file=join(proof,'drop-receipt');
  const id=await report(request);
  await writeFile(file,id);
  try {
    await openBotChat(app,screen,platform,'marvin');
    const denied=join(proof,'deny-request');
    try {
      await writeFile(denied,'/api/investigate');
      await screen.getByTestId('investigate').last().tap();
      await expect(screen.getByText(/Check the server token/)).toBeVisible();
      expect((await fetchState(request)).jobs.some(j=>j.id===id)).toBe(false);
    } finally { await rm(denied,{force:true}); }
    await screen.getByTestId('retry-investigation').last().tap();
    await expect(screen.getByTestId('retry-investigation')).toBeVisible();
    await expect(screen.getByText(/Reconnecting/)).toHaveCount(1);
    await expect(screen.getByText(/Retry may fail/)).toBeVisible();
    await app.screenshot('native-unconfirmed');
    await screen.getByTestId('retry-investigation').tap();
    await expect(screen.getByTestId('active-task')).toBeVisible();
    await expect(screen.getByText(/Scout · Step 1 of 2/)).toBeVisible();
    await app.screenshot('native-progress');
    await screen.getByTestId('stop-investigation').tap();
    await expect(screen.getByText('Build 83 · Investigation stopped.')).toBeVisible();
    await expect(screen.getByText(/Scout · Step 1 of 2/)).toBeVisible();
    await expect(screen.getByText(/Elapsed \d+:\d\d/)).toBeVisible();
    await expect(screen.getByText(/includes queue time/i)).toBeVisible();
    await expect(screen.getByText(/No final report/)).toBeVisible();
    const state=await fetchState(request);
    expect(state.jobs.filter(j=>j.id===id).map(j=>j.status)).toEqual(['cancelled']);
    expect(state.messages.filter(m=>m.jobId===id && m.role==='assistant')).toEqual([]);
    const posts=JSON.parse(await readFile(join(proof,'device-posts.json'),'utf8'));
    expect(posts.filter((p:{id:string})=>p.id===id)).toEqual([{id,status:200,drop:true},{id,status:200,drop:false}]);
    await app.screenshot('native-stopped');
  } finally {
    await rm(file,{force:true});
    const job=(await fetchState(request)).jobs.find(j=>j.id===id);
    if (job?.status==='running' || job?.status==='queued') await request.post(`${apiBase()}/api/cancel`,{json:{id,botId:'marvin'}});
  }
});

test('native large text keeps a stale report actionable without starting work', {platforms:['ios']},async ({screen,request,app,platform})=>{
  const id=await report(request);
  const flow=(await fetchState(request)).flows.find(f=>f.name==='Investigate')!;
  expect(await request.post(`${apiBase()}/api/flow`,{json:flow})).toBeOK();
  const proof=dirname(process.env.MARVIN_COMPARISON_PROOF!);
  const {simulator,bundle}=JSON.parse(await readFile(join(proof,'installation.json'),'utf8'));
  expect(simulator).toBe(process.env.MARVIN_IOS_DEVICE);
  expect(bundle).toMatch(/^app\.marvin\.verify\.r\d+$/);
  const size=(...args:string[])=>execFileSync('xcrun',['simctl','ui',simulator,'content_size',...args],{encoding:'utf8'}).trim();
  const original=size();
  try {
    size('accessibility-medium');
    expect(size()).toBe('accessibility-medium');
    await openBotChat(app,screen,platform,'marvin');
    await expect(screen.getByTestId('investigate').last()).toBeVisible();
    await expect(screen.getByText('Build 82: Failed',{exact:true}).last()).toBeVisible();
    await expect(screen.getByText('Build 82 · CI 701',{exact:true}).last()).toBeVisible();
    await expect(screen.getByText('Build 83 · CI 716',{exact:true}).last()).toBeVisible();
    await app.screenshot('native-large-text');
    await screen.getByTestId('investigate').last().tap();
    await expect(screen.getByTestId('refresh-report').last()).toBeVisible();
    await expect(screen.getByText(/Investigate.*workflow changed.*Nothing started/).last()).toBeVisible();
    await expect(screen.getByText(/No change log.*keeps this report/).last()).toBeVisible();
    await expect(screen.getByRole('button',{name:'Copy original',exact:true}).last()).toBeVisible();
    await expect(screen.getByRole('button',{name:'Play original',exact:true}).last()).toBeVisible();
    await expect(screen.getByTestId('report-time').last()).toBeVisible();
    expect((await fetchState(request)).jobs.some(j=>j.id===id)).toBe(false);
    await app.screenshot('native-stale');
    const denied=join(proof,'deny-request');
    try {
      await writeFile(denied,'/api/message');
      await screen.getByTestId('refresh-report').last().tap();
      await expect(screen.getByText(/Check the server token/)).toBeVisible();
      await screen.getByRole('button',{name:'OK'}).tap();
      await expect(screen.getByText(/Check the server token/)).toBeHidden();
      await expect(screen.getByTestId('refresh-report').last()).toBeVisible();
    } finally { await rm(denied,{force:true}); }
    const originalReport=screen.getByRole('button',{name:/Original report.*82.*83/}).last();
    await expect(originalReport).toBeEnabled();
    await originalReport.tap();
    await expect(screen.getByText('Build 83 · CI 716',{exact:true}).last()).toBeVisible();
    expect((await fetchState(request)).jobs.some(j=>j.id===id)).toBe(false);
  } finally { size(original); }
});

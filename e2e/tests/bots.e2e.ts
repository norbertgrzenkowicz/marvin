import { expect, test } from 'e2e';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  apiBase,
  createBotThroughUi,
  expectNoMemory,
  fetchState,
  fillComposer,
  findBotByName,
  openBotChat,
  pollState,
  removeMemoriesByKey,
  sendChatCommand,
  uniqueRunId,
  waitForMemory,
} from './support.ts';

test('delete a bot only after confirming its saved name', async ({ app, screen, request, platform }) => {
  const before = await fetchState(request);
  const bot = await createBotThroughUi(app, screen, platform, request, `Atlas ${uniqueRunId()}`);
  const color=screen.getByRole('button',{name:bot.color==='#fd93c0'?'Sky':'Rose',exact:true});
  await sendChatCommand(screen, request, bot.id, '/remember city=Oslo');
  await screen.getByTestId('profile').tap();
  if (platform === 'web') {
    await screen.getByRole('button', { name: 'Edit bot' }).tap();
    await screen.getByTestId('bot-name').fill('Unsaved edit');
  } else {
    await color.tap();
    await expect(color).toBeSelected();
  }
  const remove = screen.getByTestId('delete-bot');
  const hide = screen.getByTestId('place-bot');
  if (platform === 'ios') {
    await screen.scrollTo('bottom');
    const footer=screen.getByText('Permanently removes this bot and its data.',{exact:true});
    await expect(footer).toBeVisible();
    const action=await remove.boundingBox(), caption=await footer.boundingBox();
    if (!action || !caption) throw new Error('Missing deletion action or explanation');
    expect(action.height).toBeGreaterThanOrEqual(44);
    expect(caption.y).toBeGreaterThanOrEqual(action.y+action.height);
  } else await remove.scrollIntoView();
  await expect(hide).toBeVisible();
  await app.screenshot('delete-entry');
  await remove.tap();
  const title = screen.getByText(`Delete ${bot.name}?`, { exact: true });
  await expect(title).toBeVisible();
  await expect(screen.getByText(/permanently deletes.*chat.*memory.*skills.*routines.*workflows/)).toBeVisible();
  await expect(screen.getByText(/drafts.*scheduled calls/i)).toBeVisible();
  await expect(screen.getByText(/1 memory rule/)).toBeVisible();
  await expect(screen.getByText(platform==='ios' ? /Restore from Hidden bots.*Inbox/ : /Restore from Hidden bots.*Chats/).last()).toBeVisible();
  await app.screenshot('delete-confirmation');
  const alert = platform === 'ios' ? screen : screen.getByRole('dialog', { name: `Delete ${bot.name}?` });
  await alert.getByRole('button', { name: 'Cancel', exact: true }).tap();
  await expect(title).toBeHidden();
  if (platform === 'web') await expect(screen.getByTestId('bot-name')).toHaveValue('Unsaved edit');
  expect((await fetchState(request)).bots.find(b => b.id === bot.id)).toEqual(bot);
  await waitForMemory(request, bot.id, 'city', 'Oslo');
  await hide.tap();
  await pollState(request,s=>s.bots.find(b=>b.id===bot.id && b.placement==='hidden'),'hidden from editor');
  await expect(screen.getByRole('button',{name:'Show bot',exact:true})).toBeVisible();
  await hide.tap();
  await pollState(request,s=>s.bots.find(b=>b.id===bot.id && !b.placement),'restored from editor');
  await expect(screen.getByRole('button',{name:'Hide bot',exact:true})).toBeVisible();
  await remove.tap();
  const offline=platform==='ios' ? join(dirname(process.env.MARVIN_COMPARISON_PROOF!), 'offline') : null;
  const hold=offline ? join(dirname(offline),'hold-placement') : null;
  const alternative=alert.getByRole('button',{name:'Hide instead',exact:true});
  await expect(alternative).toBeVisible();
  try {
    if (offline) {
      const online=await alternative.boundingBox();
      await writeFile(offline,bot.id);
      const notice=screen.getByText(/Reconnecting/);
      await expect(notice).toBeVisible();
      const disconnected=await alternative.boundingBox();
      if (!online || !disconnected) throw new Error('Missing Hide instead');
      expect(Math.abs(disconnected.y-online.y),'Reconnecting must not move the deletion controls').toBeLessThan(2);
      const confirm=await alert.getByRole('button',{name:'Delete',exact:true}).boundingBox();
      const warning=await notice.boundingBox();
      if (!confirm || !warning) throw new Error('Missing offline confirmation');
      expect(confirm.height).toBeGreaterThanOrEqual(44);
      expect(warning.y+warning.height,'Explain the disabled action before the button').toBeLessThanOrEqual(confirm.y-8);
      await app.screenshot('ios-offline-confirmation');
      await expect(alert.getByRole('button',{name:'Delete',exact:true}),'Block permanent removal while counts are stale').toBeDisabled();
      await expect(alternative).toBeEnabled();
    }
    if (hold) await writeFile(hold,bot.id);
    try {
      await alternative.tap();
      await pollState(request,s=>s.bots.find(b=>b.id===bot.id && b.placement==='hidden'),'hide instead of removing');
      if (hold) {
        await expect(alert.getByRole('button',{name:'Delete',exact:true}),'Hide must never show Deleting').toBeDisabled();
        await expect(alert.getByRole('button',{name:/Hiding/})).toBeDisabled();
      }
    } finally { if (hold) await rm(hold,{force:true}); }
    await expect(title).toBeHidden();
    await expect(screen.getByRole('button',{name:'Show bot',exact:true})).toBeVisible();
    if (offline) await expect(screen.getByText(/Reconnecting/)).toBeVisible();
  } finally { if (offline) await rm(offline,{force:true}); }
  if (offline) await expect(screen.getByText(/Reconnecting/)).toBeHidden();
  await expect(hide).toBeEnabled();
  await hide.tap();
  await pollState(request,s=>s.bots.find(b=>b.id===bot.id && !b.placement),'restore without deleting');
  if (platform === 'web') await expect(screen.getByTestId('bot-name')).toHaveValue('Unsaved edit');
  await waitForMemory(request,bot.id,'city','Oslo');
  if (platform === 'ios') {
    await remove.tap();
    await expect(title).toBeVisible();
    const res=await request.post(`${apiBase()}/api/flow`,{json:{
      name:'Morning check',botId:'scout',nodes:[{id:'review',botId:bot.id,text:'/help',after:[]}],
    }});
    expect(res).toBeOK();
    const {id}=await res.json<{id:string}>();
    try {
      await alert.getByRole('button',{name:'Delete',exact:true}).tap();
      await expect(screen.getByText(/Morning check/)).toBeVisible();
      await app.screenshot('ios-delete-blocked');
      await expect(screen.getByText(`Can’t delete ${bot.name}`,{exact:true})).toBeVisible();
      await expect(screen.getByText(/reassign.*Scout/i)).toBeVisible();
      await expect(alert.getByRole('button',{name:'Hide instead',exact:true})).toBeEnabled();
      await expect(alert.getByRole('button',{name:'Delete',exact:true})).toBeHidden();
      await alert.getByRole('button',{name:'Close',exact:true}).tap();
      await expect(screen.getByText(/0 owned.*1 linked/)).toBeVisible();
      await remove.tap();
      await expect(screen.getByText(/Before deleting/)).toBeVisible();
      await expect(screen.getByText(/Morning check/)).toBeVisible();
      await expect(alert.getByRole('button',{name:'Delete',exact:true})).toBeHidden();
      await expect(alert.getByRole('button',{name:'Hide instead',exact:true})).toBeVisible();
      await app.screenshot('ios-linked-workflow');
      await screen.getByRole('button',{name:'Open workflow',exact:true}).tap();
      await expect(screen.getByText('Morning check',{exact:true})).toBeVisible();
      await expect(screen.getByRole('link',{name:'Edit on web'})).toBeVisible();
      await expect(screen.getByText(`Step 1 · ${bot.name}`,{exact:true})).toBeVisible();
      const save=screen.getByRole('button',{name:'Save',exact:true});
      await expect(save).toBeDisabled();
      await screen.getByRole('button',{name:'Scout',exact:true}).tap();
      await expect(save).toBeEnabled();
      await app.screenshot('ios-workflow-fix');
      await writeFile(offline!,id);
      try {
        await save.tap();
        await expect(title,'approved reassignment returns to review even without sync').toBeVisible();
        await expect(screen.getByText(/Reconnecting/)).toBeVisible();
      } finally { await rm(offline!,{force:true}); }
      await expect(screen.getByText(/Reconnecting/)).toBeHidden();
      await expect(alert.getByRole('button',{name:'Delete',exact:true})).toBeEnabled();
      const saved=await pollState(request,s=>s.flows.find(f=>f.id===id && f.nodes[0].botId==='scout'),'native step reassignment');
      expect(saved.botId).toBe('scout');
      expect(saved.nodes[0].text).toBe('/help');
      await expect(screen.getByText('Morning check',{exact:true})).toBeHidden();
      await expect(title,'return to review without deleting on Save').toBeVisible();
      await waitForMemory(request,bot.id,'city','Oslo');
      await alert.getByRole('button',{name:'Cancel',exact:true}).tap();
      await expect(title).toBeHidden();
      await screen.scrollUntilVisible(color,{direction:'up'});
      await expect(color).toBeSelected();
      await waitForMemory(request,bot.id,'city','Oslo');
      await screen.scrollUntilVisible(remove,{direction:'down'});
    } finally {
      expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'flow',id}})).toBeOK();
    }
  }
  await remove.tap();
  if (platform === 'ios') {
    expect(await request.post(`${apiBase()}/api/bot`,{json:{...bot,name:'Renamed'}})).toBeOK();
    await alert.getByRole('button',{name:'Delete',exact:true}).tap();
    const changed = screen.getByText('Bot renamed',{exact:true});
    await expect(changed).toBeVisible();
    await expect(screen.getByText(new RegExp(`${bot.name}.*Renamed`))).toBeVisible();
    await expect(screen.getByText(/Renamed/)).toBeVisible();
    await expect(screen.getByRole('button',{name:'Delete',exact:true})).toBeHidden();
    await expect(alternative).toBeEnabled();
    await app.screenshot('rename-conflict');
    await screen.getByRole('button',{name:'Review new name',exact:true}).tap();
    await expect(changed).toBeHidden();
    await expect(screen.getByText('Delete Renamed?',{exact:true})).toBeVisible();
    await waitForMemory(request,bot.id,'city','Oslo');
    await screen.getByRole('button',{name:'Delete',exact:true}).tap();
  } else await alert.getByRole('button', { name: 'Delete', exact: true }).tap();
  const after = await pollState(request, s => s.bots.some(b => b.id === bot.id) ? undefined : s, 'bot deleted');
  if (platform==='ios') {
    const file=join(dirname(process.env.MARVIN_COMPARISON_PROOF!), 'ios-removals.json');
    const removals=JSON.parse(await readFile(file,'utf8'));
    const expectedCounts={memory:1,skill:0,routine:0,flow:0};
    expect(removals.filter((r:{id:string})=>r.id===bot.id)).toEqual([
      {id:bot.id,expectedName:bot.name,expectedCounts,status:400},
      {id:bot.id,expectedName:bot.name,expectedCounts,status:409},
      {id:bot.id,expectedName:'Renamed',expectedCounts,status:200},
    ]);
  }
  expect(after.bots).toEqual(before.bots);
  expect([...after.memories, ...after.jobs, ...after.messages].some(item => item.botId === bot.id)).toBe(false);
  await expect(remove).toBeHidden();
  await expect(screen.getByTestId('bot-marvin')).toBeVisible();
  await expect(screen.getByTestId(`bot-${bot.id}`)).toHaveCount(0);
  await app.screenshot('after-delete');
});

test('remote repair and changed inventory both return to review without deleting', {platforms:['ios']}, async ({app,screen,request})=>{
  const name=`Handoff ${uniqueRunId()}`;
  const create=await request.post(`${apiBase()}/api/bot`,{json:{name}});
  expect(create).toBeOK();
  const {id}=await create.json<{id:string}>();
  const node=(botId:string)=>({id:'step',botId,text:'/help',after:[]});
  const workflow={botId:'scout',name:'Team check',nodes:[node(id)]};
  const created=await request.post(`${apiBase()}/api/flow`,{json:workflow});
  expect(created).toBeOK();
  const {id:flowId}=await created.json<{id:string}>();
  const action=(title:string)=>screen.getByRole('button',{name:title,exact:true});
  try {
    await openBotChat(app,screen,'ios',id);
    await screen.getByTestId('profile').tap();
    await screen.scrollTo('bottom');
    await expect(screen.getByText(/0 owned.*1 linked/)).toBeVisible();
    await screen.getByTestId('delete-bot').tap();
    await expect(screen.getByText(/Before deleting/)).toBeVisible();
    await action('Open workflow').tap();
    await action('Scout').tap();
    await expect(action('Save')).toBeEnabled();
    const changed={...workflow,id:flowId,nodes:[node('marvin')]};
    expect(await request.post(`${apiBase()}/api/flow`,{json:changed})).toBeOK();
    await expect(screen.getByText(/steps have been reassigned/)).toBeVisible();
    await expect(action('Review deletion')).toBeEnabled();
    await action('Review deletion').tap();
    await expect(screen.getByText(`Delete ${name}?`,{exact:true})).toBeVisible();
    await expect(action('Delete')).toBeEnabled();
    expect(await request.post(`${apiBase()}/api/flow`,{json:{botId:id,name:'Personal check',nodes:[node(id)]}})).toBeOK();
    await expect(screen.getByText(/Workflows: 0 → 1/)).toBeVisible();
    await expect(screen.getByText('1 workflow',{exact:true}),'One changed count, not two totals').toBeHidden();
    await expect(screen.getByText(`Counts changed for ${name}`,{exact:true})).toBeVisible();
    await expect(screen.getByText(/nothing has been deleted/i)).toBeVisible();
    await expect(screen.getByText(/deletion can’t be undone/i)).toBeHidden();
    await expect(action('Delete')).toBeHidden();
    await app.screenshot('ios-inventory-changed');
    await action('Review deletion').tap();
    await expect(action('Delete')).toBeEnabled();
    await expect(screen.getByText('1 workflow',{exact:true})).toBeVisible();
    await expect(screen.getByText(/Workflows: 0 → 1/)).toBeHidden();
    await action('Cancel').tap();
    const state=await fetchState(request);
    expect(state.bots.some(b=>b.id===id)).toBe(true);
    expect(state.flows.find(f=>f.id===flowId)?.nodes).toEqual(changed.nodes);
    expect(state.flows.filter(f=>f.botId===id)).toHaveLength(1);
    expect(state.jobs.some(j=>j.flowId===flowId)).toBe(false);
    expect(state.jobs.some(j=>j.botId===id)).toBe(false);
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'flow',id:flowId}})).toBeOK();
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id,expectedName:name}})).toBeOK();
  }
});

test('remote deletion leaves the chat without transferring its draft', async ({ app, screen, request, platform }) => {
  const bot = await createBotThroughUi(app, screen, platform, request, `Temporary ${uniqueRunId()}`);
  if (platform==='ios') {
    await expect(screen.getByRole('button',{name:'Dictate message',exact:true})).toBeVisible();
    await app.screenshot('ios-chat-resting');
    await screen.getByTestId('composer').tap();
    await expect(screen.getByTestId('composer')).toBeFocused();
    await expect(screen.getByTestId('send'),'Focusing an empty draft should leave just dictation').toBeHidden();
    await expect(screen.getByRole('button',{name:'Dictate message',exact:true})).toBeVisible();
    await app.screenshot('ios-empty-keyboard');
  }
  const before = platform==='ios' ? await screen.getByTestId('composer').boundingBox() : null;
  const microphone=platform==='ios' ? await screen.getByRole('button',{name:'Dictate message',exact:true}).boundingBox() : null;
  await fillComposer(screen, 'Draft for this bot only');
  await expect(screen.getByTestId('send')).toBeVisible();
  if (platform==='ios') {
    await expect(screen.getByRole('button',{name:'Dictate message',exact:true})).toBeEnabled();
    await expect(screen.getByTestId('composer')).toHaveValue('Draft for this bot only');
    await expect(screen.getByTestId('voice')).toBeVisible();
    const dictation=await screen.getByRole('button',{name:'Dictate message',exact:true}).boundingBox();
    const send=await screen.getByTestId('send').boundingBox();
    const after=await screen.getByTestId('composer').boundingBox();
    if (!before || !after) throw new Error('Missing input field');
    expect(Math.abs(after.width-before.width),'Typing must not move the cursor by resizing the focused input').toBeLessThan(2);
    if (!microphone || !dictation || !send) throw new Error('Missing dictation or Send target');
    const overflow=await screen.getByRole('button',{name:`Chat options for ${bot.name}`,exact:true}).boundingBox();
    if (!overflow) throw new Error('Missing right header control');
    expect(Math.abs(microphone.x+microphone.width-overflow.x-overflow.width),'No empty Send slot after the microphone').toBeLessThan(12);
    expect(Math.abs(dictation.x-microphone.x),'Keep dictation under the same finger when Send appears').toBeLessThan(2);
    expect(dictation.x-(after.x+after.width),'Dictate belongs at the trailing edge of the composer').toBeGreaterThanOrEqual(0);
    const gap=Math.max(dictation.x-send.x-send.width,send.x-dictation.x-dictation.width);
    expect(gap,'Separate Send from dictation while typing').toBeGreaterThanOrEqual(12);
    await app.screenshot('ios-chat-typing');
  }
  expect(await request.post(`${apiBase()}/api/remove`, { json: { kind: 'bot', id: bot.id } })).toBeOK();
  await expect(screen.getByTestId(`bot-${bot.id}`)).toHaveCount(0);
  await screen.getByTestId('bot-marvin').tap();
  await expect(screen.getByTestId('voice')).toBeVisible();
  await expect(screen.getByTestId('send')).toBeHidden();
});

test('creating a bot from the UI registers it and opens its chat', async ({ app, screen, request, platform }) => {
  const runId = uniqueRunId();
  const name = `E2E Bot ${runId}`;

  const bot = await createBotThroughUi(app, screen, platform, request, name);
  expect(bot.id, 'created bot has an id').not.toBe('');
  expect(bot.name).toBe(name);
  expect(bot.language, 'created bot gets a supported default language').toMatch(/^(en-US|pl-PL)$/);
  expect(bot.speed, 'created bot gets a valid default speed').toBeGreaterThanOrEqual(0.6);
  expect(bot.speed, 'created bot gets a valid default speed').toBeLessThanOrEqual(1.6);
  expect(typeof bot.notify, 'created bot gets a boolean notify default').toBe('boolean');

  const { user, reply } = await sendChatCommand(screen, request, bot.id, '/help');
  expect(user.botId, 'the /help user message belongs to the new bot chat').toBe(bot.id);
  expect(reply.botId, 'the /help reply belongs to the new bot chat').toBe(bot.id);
  expect(reply.text, 'the new bot chat answers /help').toContain('/remember');

  await app.screenshot('bot-created-chat');
});

test('a bot keeps its memory isolated from Marvin and can forget it', async ({ app, screen, request, platform }) => {
  const runId = uniqueRunId();
  const name = `E2E Isolated ${runId}`;
  const key = `e2e_iso_${runId}`;
  const value = `isolated_${runId}`;
  const marvin = await findBotByName(request, 'Marvin');

  try {
    const bot = await createBotThroughUi(app, screen, platform, request, name);

    const saved = await sendChatCommand(screen, request, bot.id, `/remember ${key}=${value}`);
    expect(saved.reply.text, 'the new bot saves its memory').toMatch(/^Saved\b/);
    await waitForMemory(request, bot.id, key, value);
    await expectNoMemory(request, marvin.id, key);

    await openBotChat(app, screen, platform, marvin.id);
    const marvinRecall = await sendChatCommand(screen, request, marvin.id, '/recall');
    expect(marvinRecall.reply.text, 'Marvin must not recall another bot value').not.toContain(value);
    await expectNoMemory(request, marvin.id, key);
    await expect(
      screen.getByTestId('message-assistant').filter({ hasText: value }),
      'Marvin chat has no assistant message containing the other bot value',
    ).toHaveCount(0);

    await openBotChat(app, screen, platform, bot.id);
    const ownRecall = await sendChatCommand(screen, request, bot.id, '/recall');
    expect(ownRecall.reply.text, 'the owning bot recalls its stored value').toContain(value);

    if (platform==='web') {
      const literal=`/note ${value}`;
      await screen.getByTestId('profile').tap();
      const entry=screen.getByTestId('memory-panel').getByRole('button',{name:new RegExp(`${key}.*${value}`)});
      await entry.tap();
      const text=screen.getByRole('textbox',{name:'Remember'});
      await text.fill(literal);
      await screen.getByTestId('save-item').tap();
      await entry.tap();
      await expect(text).toHaveValue(literal);
      await screen.getByTestId('save-item').tap();
      await waitForMemory(request,bot.id,key,literal);
      await screen.getByRole('button',{name:'Close',exact:true}).tap();
    }

    const forgot = await sendChatCommand(screen, request, bot.id, `/forget ${key}`);
    expect(forgot.reply.text, 'the owning bot forgets its memory').toMatch(/^Forgot\b/);
    await expectNoMemory(request, bot.id, key);

    await app.screenshot('bot-isolation');
  } finally {
    await removeMemoriesByKey(request, key);
  }
});

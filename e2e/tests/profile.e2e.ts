import { expect, test } from 'e2e';
import { apiBase, createBotThroughUi, fetchState, findBotByName, openBotChat, openStartScreen, pollState, uniqueRunId } from './support.ts';

test('profile opens from chat and switches between skills, routines and workflows', async ({ app, screen, request, platform }) => {
  const marvin = await findBotByName(request, 'Marvin');
  await openBotChat(app, screen, platform, marvin.id);

  await screen.getByTestId('profile').tap();
  if (platform==='ios') {
    await screen.scrollTo('bottom');
    const reports=await screen.getByRole('switch',{name:/Incoming reports/}).boundingBox();
    const library=await screen.getByTestId('memory').boundingBox();
    if (!reports || !library) throw new Error('Missing incoming reports or library');
    expect(reports.y+reports.height,'Finish settings before opening separately saved items').toBeLessThan(library.y);
  }
  await expect(screen.getByTestId('skills'), 'profile exposes the skills control').toBeVisible();
  await expect(screen.getByTestId('routines'), 'profile exposes the routines control').toBeVisible();
  await expect(screen.getByTestId('workflows'), 'profile exposes the workflows control').toBeVisible();

  await screen.getByTestId('skills').tap();
  await expect(screen.getByTestId('skills-panel'), 'skills panel is shown').toBeVisible();
  await expect(screen.getByTestId('routines-panel'), 'routines panel is hidden while skills is active').toBeHidden();
  await expect(screen.getByTestId('workflows-panel'), 'workflows panel is hidden while skills is active').toBeHidden();

  await screen.getByTestId('routines').tap();
  await expect(screen.getByTestId('routines-panel'), 'routines panel is shown').toBeVisible();
  await expect(screen.getByTestId('skills-panel'), 'skills panel is hidden while routines is active').toBeHidden();
  await expect(screen.getByTestId('workflows-panel'), 'workflows panel is hidden while routines is active').toBeHidden();
  await app.screenshot('profile-routines');

  await screen.getByTestId('workflows').tap();
  await expect(screen.getByTestId('workflows-panel'), 'workflows panel is shown').toBeVisible();
  await expect(screen.getByTestId('skills-panel'), 'skills panel is hidden while workflows is active').toBeHidden();
  await expect(screen.getByTestId('routines-panel'), 'routines panel is hidden while workflows is active').toBeHidden();

  await app.screenshot('profile-workflows');
});

test('run from profile reviews the saved steps without using the chat draft', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const created=await request.post(`${apiBase()}/api/bot`,{json:{name:'Planning desk'}});
  expect(created).toBeOK();
  const {id}=await created.json<{id:string}>();
  const action=(name:string)=>screen.getByRole('button',{name,exact:true});
  const twin=await request.post(`${apiBase()}/api/bot`,{json:{name:'Scout'}});
  expect(twin).toBeOK();
  const {id:other}=await twin.json<{id:string}>();
  try {
    const flow={botId:id,name:'Briefing',nodes:[{id:'one',botId:'scout',text:'/help',after:[]}]};
    const saved=await request.post(`${apiBase()}/api/flow`,{json:flow});
    expect(saved).toBeOK();
    const {id:flowId}=await saved.json<{id:string}>();
    await openBotChat(app,screen,platform,id);
    await screen.getByTestId('composer').fill('Private draft');
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('workflows'),{direction:'down'});
    await screen.getByTestId('workflows').tap();
    const input=screen.getByTestId('workflow-input');
    const start=action('Start run');
    await action('Run Briefing').tap();
    await expect(start).toBeDisabled();
    await input.fill('Team agenda');
    await expect(start).toBeEnabled();
    await expect(screen.getByText(/Step 1.*Scout.*#scout: \/help/)).toBeVisible();
    const update={...flow,id:flowId,nodes:[{...flow.nodes[0],botId:other}]};
    expect(await request.post(`${apiBase()}/api/flow`,{json:update})).toBeOK();
    await expect(start,'A changed recipient invalidates the displayed review').toBeDisabled();
    await expect(input).toHaveValue('Team agenda');
    await action('Cancel').tap();
    await action('Run Briefing').tap();
    await expect(screen.getByText(new RegExp(`Step 1.*Scout.*#${other.slice(0,6)}.*: /help`))).toBeVisible();
    expect((await fetchState(request)).jobs.filter(j=>j.flowId===flowId)).toHaveLength(0);
    await input.fill('Review the calendar');
    await app.screenshot('direct-workflow');
    await start.tap();
    await expect(screen.getByText(/Started.*Planning desk/)).toBeVisible();
    await expect(start).toBeHidden();
    const job=await pollState(request,s=>s.jobs.find(j=>j.flowId===flowId && j.status==='done'),'direct workflow completed');
    expect(job).toMatchObject({botId:id,channel:'chat',text:'Review the calendar'});
    const state=await fetchState(request);
    expect(state.jobs.filter(j=>j.botId===id)).toHaveLength(1);
    expect(state.messages.some(m=>m.text==='Private draft')).toBe(false);
    await action('Done').tap();
    await screen.getByRole('button',{name:/Back|Edit Planning desk/}).first().tap();
    await action('Cancel').tap();
    await expect(screen.getByTestId('composer')).toHaveValue('Private draft');
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id}})).toBeOK();
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id:other}})).toBeOK();
  }
});

test('editing a saved workflow protects concurrent changes and preserves step inputs without running', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const bot=await request.post(`${apiBase()}/api/bot`,{json:{name:'Release desk'}});
  expect(bot).toBeOK();
  const {id:botId}=await bot.json<{id:string}>();
  const button=(name:string)=>screen.getByRole('button',{name,exact:true});
  try {
    const recipe={botId,name:'Briefing',nodes:[
      {id:'first',botId:'scout',text:'/help',after:[]},
      {id:'last',botId,text:'  Keep both results.  ',after:['first','first']}
    ]};
    const saved=await request.post(`${apiBase()}/api/flow`,{json:recipe});
    expect(saved).toBeOK();
    const {id}=await saved.json<{id:string}>();
    await openBotChat(app,screen,platform,botId);
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('workflows'),{direction:'down'});
    await screen.getByTestId('workflows').tap();
    await button('Edit Briefing').tap();
    const save=button('Save');
    const task=screen.getByTestId('step-task-first');
    await expect(save).toBeDisabled();
    await task.fill('/recall');
    await expect(save).toBeEnabled();
    const update={...recipe,id,name:'Daily briefing'};
    expect(await request.post(`${apiBase()}/api/flow`,{json:update})).toBeOK();
    await expect(save,'Do not overwrite a newer workflow').toBeDisabled();
    await expect(task).toHaveValue('/recall');
    await button('Cancel').tap();
    await button('Edit Daily briefing').tap();
    await expect(task).toHaveValue('/help');
    await expect(screen.getByText(/Inputs in order: Step 1, Step 1/)).toBeVisible();
    await screen.getByTestId('step-recipient-first').tap();
    await button('Marvin').tap();
    await app.screenshot('edit-workflow');
    await task.fill('/recall');
    await save.tap();
    await expect(save).toBeHidden();
    await expect(screen.getByText(/Step 1.*Marvin: \/recall/)).toBeVisible();
    const state=await fetchState(request);
    expect(state.flows.find(flow=>flow.id===id)).toMatchObject({...update,nodes:[
      {...recipe.nodes[0],botId:'marvin',text:'/recall'},recipe.nodes[1]
    ]});
    expect(state.jobs.some(job=>job.flowId===id)).toBe(false);
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'bot',id:botId}})).toBeOK();
  }
});

test('an unsaved iOS bot can play and stop a sample without starting a conversation', { platforms: ['ios'] }, async ({ app, screen, request, platform }) => {
  await openStartScreen(app, screen, platform);
  const before = await fetchState(request);
  await screen.getByTestId('new-bot').tap();
  await expect(screen.getByTestId('test-voice')).toBeHidden();
  await expect(screen.getByText(/Which sources can it use.*avoid/)).toBeVisible();
  await app.screenshot('new-bot');
  await screen.getByTestId('voice-settings').tap();
  await expect(screen.getByText('Polish voice · Fixed, Jacek · IVONA', { exact: true })).toBeVisible();
  await expect(screen.getByText(/Jacek always speaks Polish.*Preview speed before saving/)).toBeVisible();
  await expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  const slider = await screen.getByRole('slider', { name: 'Speed' }).boundingBox();
  if (!slider) throw new Error('Missing speed slider');
  const point = (fraction: number) => ({
    x: Math.round(slider.x + slider.width * fraction), y: Math.round(slider.y + slider.height / 2),
  });
  await screen.swipe({ from: point(0.42), to: point(0.12), duration: 650 });
  await expect(screen.getByText('0.7×', { exact: true })).toBeVisible();
  const preview = screen.getByRole('button', { name: 'Test voice' });
  const bounds=await preview.boundingBox();
  if (!bounds) throw new Error('Preview unavailable');
  expect(bounds.y+bounds.height,'Preview must fit above the home indicator on iPhone 17 Pro').toBeLessThanOrEqual(852);
  await app.screenshot('ios-new-bot-preview');
  await preview.tap();
  await expect(screen.getByText('Playing…', { exact: true })).toBeVisible();
  await screen.getByRole('button', { name: 'Stop', exact: true }).tap();
  await expect(preview).toBeVisible();
  await screen.getByRole('button', { name: 'Cancel' }).tap();
  await expect(screen.getByTestId('inbox')).toBeVisible();
  const after = await fetchState(request);
  expect(after.bots).toEqual(before.bots);
  expect(after.messages).toEqual(before.messages);
  expect(after.jobs).toEqual(before.jobs);
});

test('Jacek stays the only voice when the listening language changes', { platforms: ['web'] }, async ({ app, screen, request, platform }) => {
  const bot = await createBotThroughUi(app, screen, platform, request, `Montaż ${uniqueRunId()}`);
  const edit = async () => {
    await screen.getByTestId('profile').tap();
    await screen.getByRole('button', { name: 'Edit bot' }).tap();
    await screen.getByTestId('voice-settings').tap();
  };
  const language = screen.getByRole('combobox', { name: 'Listening language' });
  const voice = screen.getByTestId('bot-voice');
  const save = screen.getByTestId('save-bot');
  await edit();
  await language.selectOption({ value: 'pl-PL' });
  await expect(voice).toHaveText('Jacek · IVONA');
  await expect(screen.getByRole('combobox', { name: 'Voice' })).toHaveCount(0);
  await expect(screen.getByRole('button', { name: 'Test voice' })).toBeVisible();
  await app.screenshot('jacek-polish');
  await save.tap();
  await expect(save).toBeHidden();
  const saved = await pollState(request, s => s.bots.find(b => b.id === bot.id && b.language === 'pl-PL'), 'Polish profile');
  expect(saved.voice).toBe('ivona:jacek');
  expect(saved.speed).toBe(bot.speed);
  await edit();
  await expect(voice).toHaveText('Jacek · IVONA');
  await language.selectOption({ value: 'en-US' });
  await expect(voice).toHaveText('Jacek · IVONA');
  await expect(screen.getByRole('combobox', { name: 'Voice' })).toHaveCount(0);
  await app.screenshot('jacek-english-input');
  await save.tap();
  const changed = await pollState(request, s => s.bots.find(b => b.id === bot.id && b.language === 'en-US'), 'English profile');
  expect(changed.voice).toBe('ivona:jacek');
});

import { expect, test } from 'e2e';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { apiBase, fetchState, openBotChat, pollState, uniqueRunId } from './support.ts';

test('renaming a routine on another device invalidates an open deletion confirmation', async ({app,screen,request,platform})=>{
  const native=platform==='ios';
  const offline=native ? join(dirname(process.env.MARVIN_COMPARISON_PROOF!),'offline') : null;
  const original={botId:'marvin',name:'Morning schedule',text:'/note Pack lunch',due:Date.now()+3600000,every:86400,enabled:true};
  const created=await request.post(`${apiBase()}/api/routine`,{json:original});
  expect(created).toBeOK();
  const {id}=await created.json<{id:string}>();
  const button=(name:string)=>screen.getByRole('button',{name,exact:true});
  try {
    await openBotChat(app,screen,platform,'marvin');
    await screen.getByTestId('profile').tap();
    if (native) await screen.scrollUntilVisible(screen.getByTestId('routines'),{direction:'down'});
    await screen.getByTestId('routines').tap();
    await screen.getByText(original.name,{exact:true}).tap();
    const remove=button(native?'Delete routine':'Remove routine');
    if (native) await screen.scrollUntilVisible(remove,{direction:'down'});
    await remove.tap();
    await expect(screen.getByText(/(Delete|Remove) Morning schedule\?/)).toBeVisible();
    if (offline) await writeFile(offline,id);
    expect(await request.post(`${apiBase()}/api/routine`,{json:{...original,id,name:'School pickup'}})).toBeOK();
    await button(native?'Delete':'Remove now').tap();
    await expect(screen.getByText(/routine changed/i)).toBeVisible();
    expect((await fetchState(request)).routines.find(r=>r.id===id)).toMatchObject({name:'School pickup',enabled:true});
    if (offline) await rm(offline);
    if (native) await button('OK').tap();
    else await button('Cancel').tap();
    await expect(remove).toBeVisible();
  } finally {
    if (offline) await rm(offline,{force:true});
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

test('swiping a routine requires confirmation before removal', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const created=await request.post(`${apiBase()}/api/routine`,{json:{
    botId:'marvin',name:'Review invoices',text:'/note Check receipts',due:Date.now()+3600000,every:86400,enabled:true,
  }});
  expect(created).toBeOK();
  const {id}=await created.json<{id:string}>();
  try {
    await openBotChat(app,screen,platform,'marvin');
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('routines'),{direction:'down'});
    await screen.getByTestId('routines').tap();
    const row=screen.getByText('Review invoices',{exact:true});
    await expect(row).toBeVisible();
    const box=await row.boundingBox();
    if (!box) throw new Error('Missing routine row');
    const y=Math.round(box.y+box.height/2);
    await screen.swipe({from:{x:260,y},to:{x:110,y},duration:430});
    await screen.getByRole('button',{name:'Delete',exact:true}).tap();
    await expect(screen.getByText('Delete Review invoices?',{exact:true})).toBeVisible();
    await screen.getByRole('button',{name:'Cancel',exact:true}).tap();
    await expect(row).toBeVisible();
    expect((await fetchState(request)).routines.find(r=>r.id===id)).toMatchObject({enabled:true});
  } finally {
    await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}});
  }
});

test('converting a change watch to a reminder clears the hidden filter', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const routine=await request.post(`${apiBase()}/api/routine`,{json:{
    botId:'marvin',name:'Calendar check',text:'/sessions',due:Date.now()+3600000,every:86400,enabled:true,onlyChanges:true,
  }});
  expect(routine).toBeOK();
  const {id}=await routine.json<{id:string}>();
  try {
    await openBotChat(app,screen,platform,'marvin');
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('routines'),{direction:'down'});
    await screen.getByTestId('routines').tap();
    await screen.getByText('Calendar check',{exact:true}).tap();
    const text=screen.getByTestId('entry-text');
    await expect(text).toHaveValue('/sessions');
    await text.clear();
    await text.pressSequentially('/note Check calendar');
    await expect(text).toHaveValue('Check calendar');
    await expect(screen.getByText(/Reminders always notify.*change filter is off/)).toBeVisible();
    await app.screenshot('converted-reminder');
    await screen.getByRole('button',{name:'Save',exact:true}).tap();
    await pollState(request,s=>s.routines.find(r=>r.id===id && r.text==='/note Check calendar' && !r.onlyChanges && r.every===86400),'saved daily reminder without change filter');
    await expect(screen.getByText('Check calendar',{exact:true})).toBeVisible();
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

test('a pause saved in the editor stays paused when state reads fail', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const offline=join(dirname(process.env.MARVIN_COMPARISON_PROOF!),'offline');
  const routine=await request.post(`${apiBase()}/api/routine`,{json:{
    botId:'marvin',name:'Evening review',text:'/note Check the calendar',due:Date.now()+3600000,every:86400,enabled:true,
  }});
  expect(routine).toBeOK();
  const {id}=await routine.json<{id:string}>();
  try {
    await openBotChat(app,screen,platform,'marvin');
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('routines'),{direction:'down'});
    await screen.getByTestId('routines').tap();
    await screen.getByText('Evening review',{exact:true}).tap();
    await expect(screen.getByTestId('entry-text')).toHaveValue('Check the calendar');
    const enabled=screen.getByRole('switch',{name:'Active',exact:true}).first();
    await screen.scrollUntilVisible(enabled,{direction:'down'});
    await enabled.tap();
    await writeFile(offline,id);
    const save=screen.getByRole('button',{name:'Save',exact:true});
    await save.tap();
    await pollState(request,s=>s.routines.find(r=>r.id===id && !r.enabled && r.text==='/note Check the calendar'),'stored editor pause keeps this a reminder');
    await expect(screen.getByText('Paused',{exact:true})).toBeVisible();
    await screen.getByText('Evening review',{exact:true}).tap();
    await save.tap();
    await expect(screen.getByText('Paused',{exact:true})).toBeVisible();
    await pollState(request,s=>s.routines.find(r=>r.id===id && !r.enabled),'reopening and saving preserves the pause');
  } finally {
    await rm(offline,{force:true});
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

test('a confirmed pause survives a failed refresh on iOS', {platforms:['ios']}, async ({app,screen,request,platform})=>{
  const offline=join(dirname(process.env.MARVIN_COMPARISON_PROOF!),'offline');
  const routine=await request.post(`${apiBase()}/api/routine`,{json:{
    botId:'marvin',name:'Daily review',text:'/note Check the project calendar',due:Date.now()+3600000,every:86400,enabled:true,
  }});
  expect(routine).toBeOK();
  const {id}=await routine.json<{id:string}>();
  try {
    await openBotChat(app,screen,platform,'marvin');
    await screen.getByTestId('profile').tap();
    await screen.scrollUntilVisible(screen.getByTestId('routines'),{direction:'down'});
    await screen.getByTestId('routines').tap();
    await expect(screen.getByText('Daily review',{exact:true})).toBeVisible();
    await expect(screen.getByText('Daily',{exact:true})).toBeVisible();
    await expect(screen.getByText('Check the project calendar',{exact:true})).toBeVisible();
    await expect(screen.getByText('Active',{exact:true})).toBeVisible();
    await expect(screen.getByText('No recent runs',{exact:true})).toBeVisible();
    await app.screenshot('routine-active');
    await writeFile(offline,id);
    const toggle=screen.getByRole('switch',{name:'Enable Daily review'}).first();
    await toggle.tap();
    await pollState(request,s=>s.routines.find(r=>r.id===id && !r.enabled),'stored paused routine');
    await expect(screen.getByText(/Paused/)).toBeVisible();
    await app.screenshot('routine-paused');
    await rm(offline,{force:true});
    await toggle.tap();
    await pollState(request,s=>s.routines.find(r=>r.id===id && r.enabled),'resumed routine');
    await expect(screen.getByText(/Paused/)).toBeHidden();
    await expect(screen.getByText('Active',{exact:true})).toBeVisible();
    await screen.getByText('Daily review',{exact:true}).tap();
    await expect(screen.getByText('Routine name',{exact:true})).toBeVisible();
    await expect(screen.getByText('Message or task',{exact:true})).toBeVisible();
    await expect(screen.getByTestId('entry-text')).toHaveValue('Check the project calendar');
    await expect(screen.getByText(/Next run/)).toBeVisible();
    await expect(screen.getByText('No recent runs',{exact:true})).toBeVisible();
    const remove=screen.getByRole('button',{name:'Delete routine',exact:true});
    await screen.scrollUntilVisible(remove,{direction:'down'});
    await app.screenshot('routine-editor');
    const name=screen.getByTestId('entry-name');
    await screen.scrollUntilVisible(name,{direction:'up'});
    await name.fill('Unsaved rename');
    await screen.scrollUntilVisible(remove,{direction:'down'});
    await remove.tap();
    await expect(screen.getByText('Delete Daily review?',{exact:true})).toBeVisible();
    await screen.getByRole('button',{name:'Cancel',exact:true}).last().tap();
    await screen.scrollUntilVisible(name,{direction:'up'});
    await expect(name).toHaveValue('Unsaved rename');
    await screen.scrollUntilVisible(remove,{direction:'down'});
    await pollState(request,s=>s.routines.find(r=>r.id===id && r.enabled && r.name==='Daily review'),'cancelled removal keeps the saved name');
    await writeFile(offline,id);
    await remove.tap();
    await screen.getByRole('button',{name:'Delete',exact:true}).tap();
    await pollState(request,s=>!s.routines.some(r=>r.id===id) || undefined,'confirmed removal deletes the routine');
    await expect(screen.getByText('Daily review',{exact:true})).toBeHidden();
    await expect(screen.getByTestId('new-routine')).toBeVisible();
  } finally {
    await rm(offline,{force:true});
    await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}});
  }
});

test('create and pause a change watch in the bot profile', { platforms: ['web'] }, async ({app, screen, request, platform}) => {
  const name = `Build ${uniqueRunId()}`;
  await openBotChat(app, screen, platform, 'marvin');
  await screen.getByTestId('profile').tap();
  await screen.getByTestId('routines').tap();
  await screen.getByTestId('new-routine').tap();
  await screen.getByRole('textbox', { name: 'Name' }).fill(name);
  await screen.getByRole('combobox', { name: 'Action' }).selectOption({ label: 'Only report changes' });
  await screen.getByRole('textbox', { name: 'Message or task' }).fill('/tool release_status {}');
  await screen.getByTestId('save-item').tap();
  const watch = await pollState(request, s => s.routines.find(r => r.name===name), 'new change watch');
  expect(watch.enabled).toBe(true);
  expect(watch.onlyChanges).toBe(true);
  expect(watch.every).toBeGreaterThan(0);
  await expect(screen.getByTestId('routine-status')).toHaveText('Active');
  await screen.getByRole('checkbox', {name: `Enable ${name}`}).tap();
  await pollState(request, s => s.routines.find(r => r.id===watch.id && !r.enabled), 'paused watch');
  await expect(screen.getByTestId('routine-status')).toHaveText('Paused');
  await app.screenshot('paused-watch');
  await screen.getByRole('button', {name:new RegExp(name)}).tap();
  await screen.getByRole('button', {name:'Remove routine'}).tap();
  await screen.getByRole('button', {name:'Remove now'}).tap();
  await pollState(request, s => !s.routines.some(r => r.id===watch.id) || undefined, 'removed watch');
});

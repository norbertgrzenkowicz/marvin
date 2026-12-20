import { expect, test } from 'e2e';
import { apiBase, createBotThroughUi, fetchState, openBotChat, pollState, sendChatCommand, uniqueRunId } from './support.ts';

test('a voice rule reaches chat, and a scheduled call leaves exactly one report', { platforms: ['web'] }, async ({app, screen, request, platform}) => {
  const key = uniqueRunId();
  const bot = await createBotThroughUi(app, screen, platform, request, `Reports ${key}`);
  const rule = `Reference ${key}`;
  await screen.getByTestId('voice').tap();
  await screen.getByTestId('voice-input').fill(`Remember that ${rule}`);
  await screen.getByTestId('voice-send').tap();
  await expect(screen.getByTestId('voice-call').getByText('Saved.')).toBeVisible();
  await screen.getByTestId('hang-up').tap();
  const { reply } = await sendChatCommand(screen, request, bot.id, '/recall');
  expect(reply.text).toBe(rule);
  const scheduled = await sendChatCommand(screen, request, bot.id, `Call me in 2 seconds, Ready ${key}`);
  expect(scheduled.reply.text).toContain('In-app call');
  const { id } = await pollState(request, s => s.routines.find(r => r.botId===bot.id && r.text===`/note Ready ${key}`), 'scheduled reminder');
  try {
    await expect(screen.getByText('Incoming report', {exact:true})).toBeVisible();
    await expect(screen.getByTestId('report-estimate')).toBeVisible();
    await app.screenshot('report-ready');
    await screen.getByRole('button', {name:`Play report from ${bot.name}`, exact:true}).tap();
    const transcript = screen.getByTestId('message-assistant').filter({ hasText: `Ready ${key}` });
    await expect(transcript).toBeVisible();
    await expect(screen.getByTestId('voice-call').getByText(new RegExp(`Ready ${key}`))).toBeHidden();
    await expect(screen.getByRole('button', { name: 'Talk · Unmute microphone', exact: true })).toBeVisible();
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    await expect(screen.getByRole('slider',{name:'Report playback progress'})).toBeVisible();
    await expect(screen.getByTestId('playback-time')).toBeVisible();
    await expect(screen.getByTestId('voice')).toBeHidden();
    await app.screenshot('web-report-playing');
    await screen.getByRole('button',{name:'Pause report playback',exact:true}).tap();
    await expect(screen.getByRole('button',{name:'Resume report playback',exact:true})).toBeVisible();
    await screen.getByTestId('playback-speed').selectOption({value:'1.25'});
    const composer = screen.getByTestId('composer');
    await composer.fill('Review the report later');
    await expect(composer).toHaveValue('Review the report later');
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    await app.screenshot('web-report-paused');
    await screen.getByRole('button',{name:'Resume report playback',exact:true}).tap();
    await expect(screen.getByText('Report finished',{exact:true})).toBeVisible();
    await screen.getByTestId('playback-speed').selectOption({value:'0.75'});
    await screen.getByRole('button',{name:'Replay',exact:true}).tap();
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    await expect(screen.getByText('Speaking',{exact:true})).toBeVisible();
    await expect(screen.getByTestId('playback-speed')).toHaveValue('0.75');
    await screen.getByTestId('hang-up').tap();
    await expect(composer).toHaveValue('Review the report later');
    await expect(transcript).toHaveCount(1);
    const calls = await pollState(request, s => s.messages.filter(m=>m.channel==='call' && m.botId===bot.id), 'call transcript');
    expect(calls.length).toBe(1);
    expect(calls[0].text).toBe(`Reminder\nReady ${key}`);
    await app.screenshot('incoming-report');
    await expect(screen.getByRole('button', {name:'Play report'})).toBeVisible();
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

test('declining an incoming report keeps its transcript', { platforms: ['ios'] }, async ({app, screen, request, platform}) => {
  const text = `Ready ${uniqueRunId()}`;
  await openBotChat(app, screen, platform, 'marvin');
  const response = await request.post(`${apiBase()}/api/routine`, {
    json: { botId: 'marvin', name: 'Review', text: `/note ${text}`, due: Date.now(), every: 0, enabled: true, call: true },
  });
  expect(response).toBeOK();
  const { id } = await response.json<{id:string}>();
  try {
    await expect(screen.getByText('Incoming report')).toBeVisible();
    await expect(screen.getByTestId('composer'),'Incoming reports must leave the chat usable').toBeVisible();
    await expect(screen.getByRole('button',{name:'Play report',exact:true})).toBeHidden();
    await expect(screen.getByTestId('message-assistant').filter({hasText:text}),'Offer and bubble should not repeat the same text').toBeHidden();
    await app.screenshot('ios-incoming-report');
    await screen.getByTestId('hang-up').tap();
    const report = screen.getByTestId('message-assistant').filter({ hasText: text });
    await expect(report).toHaveCount(1);
    await expect(report).toBeVisible();
    const calls = await pollState(request, s => s.messages.filter(m=>m.channel==='call' && m.text.includes(text)), 'iOS report');
    expect(calls.map(m=>m.text)).toEqual([`Review\n${text}`]);
    await app.screenshot('ios-report-transcript');
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

test('answering and replaying a report keeps one transcript without enabling the microphone', { platforms: ['ios'] }, async ({app, screen, request, platform}) => {
  const spoken = 'Please check the kitchen timer and bring the blue notebook to the desk.';
  const reportText = `Review\n${spoken}`;
  await openBotChat(app, screen, platform, 'scout');
  await screen.getByTestId('composer').fill('Scout draft');
  const before = await fetchState(request);
  const baselineMessages = new Set(before.messages.map(m => m.id));
  const baselineJobs = new Set(before.jobs.map(j => j.id));
  const response = await request.post(`${apiBase()}/api/routine`, {
    json: { botId: 'marvin', name: 'Review', text: `/note ${spoken}`, due: Date.now(), every: 0, enabled: true, call: true },
  });
  expect(response).toBeOK();
  const { id } = await response.json<{id:string}>();
  try {
    await expect(screen.getByText('Incoming report')).toBeVisible();
    const answer = screen.getByRole('button', { name: 'Play report from Marvin', exact:true });
    await expect(answer).toBeVisible();
    await expect(screen.getByText('Review', { exact: true }), 'the incoming report names the routine').toBeVisible();
    await expect(screen.getByText('Opens Marvin’s chat',{exact:true})).toBeVisible();
    await expect(screen.getByTestId('report-estimate')).toContainText('5 sec');
    await expect(screen.getByText(spoken, { exact: true }), 'the incoming report shows the spoken text').toBeVisible();
    const report = await pollState(
      request,
      s => s.messages.find(m => !baselineMessages.has(m.id) && m.botId === 'marvin' && m.role === 'assistant' && m.channel === 'call' && m.text === reportText),
      'new iOS report',
    );
    const pendingDraft=screen.getByTestId('composer');
    await expect(pendingDraft).toHaveValue('Scout draft');
    await pendingDraft.fill('Scout draft edited');
    await expect(answer).toBeVisible();
    await app.screenshot('ios-report-ready');
    await answer.tap();
    await expect(answer, 'one tap dismisses the incoming report action').toBeHidden();
    await expect(screen.getByText('Incoming report')).toBeHidden();
    await expect(screen.getByText('Speaking', { exact: true })).toBeVisible();
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    await expect(screen.getByTestId('report-duration')).toBeVisible();
    await expect(screen.getByTestId('voice'),'Offer one way to start a live call during playback').toBeHidden();
    await app.screenshot('ios-report-speaking');
    await screen.getByTestId('report-pause').tap();
    await expect(screen.getByText('Paused',{exact:true})).toBeVisible();
    await expect(screen.getByTestId('playing-report')).toContainText('Marvin · Review');
    const slider=await screen.getByTestId('report-progress').boundingBox();
    if (!slider) throw new Error('Missing playback position');
    const clock=screen.getByTestId('report-duration');
    const elapsed=await clock.textContent();
    const point=(fraction:number)=>({
      x:Math.round(slider.x+slider.width*fraction),y:Math.round(slider.y+slider.height/2),
    });
    const times=elapsed?.match(/^0:([\d.]+) \/ 0:([\d.]+)$/);
    if (!times) throw new Error(`Unexpected short report duration: ${elapsed}`);
    await screen.swipe({from:point(0.08+0.84*Number(times[1])/Number(times[2])),to:point(0.65),duration:530});
    await expect(clock).toContainText(/^0:0[23]\./);
    await expect(screen.getByText('Paused',{exact:true})).toBeVisible();
    await screen.getByTestId('report-speed').tap();
    await screen.getByRole('button',{name:'1.25×',exact:true}).tap();
    await expect(screen.getByTestId('report-speed')).toContainText('1.25×');
    await expect(screen.getByTestId('report-duration')).toContainText('0:0');
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    const talk=screen.getByRole('button',{name:'Talk',exact:true});
    await expect(talk).toHaveCount(1);
    await expect(talk).toBeVisible();
    await app.screenshot('ios-report-paused');
    const composer=screen.getByTestId('composer');
    await expect(composer,'Chat stays available during playback').toBeVisible();
    await expect(screen.getByTestId('profile')).toContainText('Marvin');
    await expect(composer,'The previous bot’s draft must not follow the report').not.toHaveValue('Scout draft edited');
    await expect(screen.getByRole('button',{name:'Send',exact:true})).toBeHidden();
    const transcript=screen.getByTestId('message-assistant').filter({hasText:spoken});
    const visibleReport=async()=>{
      const body=await transcript.boundingBox();
      const player=await screen.getByTestId('playing-report').boundingBox();
      if (!body || !player) throw new Error('Missing transcript or player');
      expect(body.y+body.height,'Keep the last line above playback controls').toBeLessThanOrEqual(player.y-10);
    };
    await visibleReport();
    await composer.fill('Draft during playback');
    await expect(screen.getByTestId('report-pause')).toBeVisible();
    await visibleReport();
    await app.screenshot('ios-playback-draft');
    await screen.getByRole('button',{name:'Resume',exact:true}).tap();
    await expect(screen.getByText('Speaking', { exact: true })).toBeHidden();
    await expect(screen.getByText('Report finished', { exact: true })).toBeVisible();
    await expect(talk).toBeVisible();
    await expect(screen.getByTestId('interrupt')).toBeHidden();
    await expect(screen.getByTestId('report-duration')).toBeVisible();
    const replay=screen.getByTestId('replay-report');
    await expect(replay).toBeVisible();
    await screen.getByTestId('report-speed').tap();
    await screen.getByRole('button',{name:'0.75×',exact:true}).tap();
    await app.screenshot('ios-report-finished');
    await replay.tap();
    await expect(screen.getByText('Speaking', { exact: true })).toBeVisible();
    await expect(screen.getByTestId('mic-off')).toBeVisible();
    await expect(screen.getByTestId('report-speed')).toContainText('0.75×');
    await expect(replay).toBeVisible();
    await expect(screen.getByText('Report finished', { exact: true })).toBeVisible();
    await expect(talk).toBeVisible();
    await screen.getByTestId('hang-up').tap();
    await expect(composer).toHaveValue('Draft during playback');
    await expect(screen.getByTestId('voice')).toBeEnabled();
    const bubble = screen.getByTestId('message-assistant').filter({ hasText: spoken });
    await expect(bubble).toHaveCount(1);
    await expect(bubble).toBeVisible();
    await app.screenshot('ios-report-answered');
    const after = await fetchState(request);
    const fresh = after.messages.filter(m => !baselineMessages.has(m.id) && m.botId === 'marvin');
    expect(fresh.map(m => ({ id: m.id, jobId: m.jobId, role: m.role, channel: m.channel, text: m.text }))).toEqual([
      { id: report.id, jobId: report.jobId, role: 'assistant', channel: 'call', text: reportText },
    ]);
    expect(after.messages.find(m => m.id === report.id)).toEqual(report);
    const freshJobs = after.jobs.filter(j => !baselineJobs.has(j.id) && j.botId === 'marvin');
    expect(freshJobs.map(j => ({ id: j.id, channel: j.channel, status: j.status }))).toEqual([
      { id: report.jobId, channel: 'call', status: 'done' },
    ]);
    expect(freshJobs.filter(j => j.channel === 'voice')).toEqual([]);
    await screen.getByTestId('inbox').tap();
    await screen.getByTestId('bot-scout').tap();
    await expect(screen.getByTestId('composer')).toHaveValue('Scout draft edited');
  } finally {
    expect(await request.post(`${apiBase()}/api/remove`,{json:{kind:'routine',id}})).toBeOK();
  }
});

import { readFile } from 'node:fs/promises';
import { expect, test } from 'e2e';
import { fetchState, fillComposer, openBotChat, pollState, type MessageRecord } from './support.ts';

type Report = MessageRecord & {
  spoken: string;
  answer: {
    version: number;
    blocks: [
      { kind: 'comparison'; before: number; after: number; rows: { label: string; before: boolean; after: boolean }[] },
      { kind: 'sources'; before: string; after: string },
      { kind: 'actions'; choices: { id: string; flowId: string; name: string }[] },
    ];
  };
  investigation?: { id: string; status: string };
};

async function receiver(): Promise<{
  reads: unknown[];
  investigations: { name: string; input: string; result: string }[];
}> {
  const path = process.env.MARVIN_COMPARISON_PROOF;
  if (!path) throw new Error('Use the isolated verification launcher for the build comparison journey');
  return JSON.parse(await readFile(path, 'utf8'));
}

test('investigates build 83 from its comparison and returns the dependent result', {
  trace: 'on', video: 'on',
}, async ({ app, screen, request, platform }) => {
  const initial = await receiver();
  const botId = 'marvin';
  const question = 'What changed with my builds?';
  await openBotChat(app, screen, platform, botId);
  const before = await fetchState(request);
  const known = new Set(before.messages.map(m => m.id));
  const flow = before.flows.find(f => f.botId === botId && f.name === 'Investigate');
  if (!flow) throw new Error('Missing saved Investigate workflow for Marvin');
  await fillComposer(screen, question);
  await screen.getByTestId('send').tap();
  const report = await pollState(request, state => {
    const fresh = state.messages.filter(m => !known.has(m.id) && m.botId === botId && m.channel === 'chat');
    const user = fresh.find(m => m.role === 'user' && m.text === question);
    return fresh.find(m => m.role === 'assistant' && m.jobId === user?.jobId) as Report | undefined;
  }, 'Marvin’s reply to this build question');
  expect(report.spoken).toMatch(/Login.*fail.*83.*checkout.*recover/i);
  expect(report.answer.version).toBe(1);
  const [comparison, sources, actions] = report.answer.blocks;
  expect(comparison).toEqual({ kind: 'comparison', before: 82, after: 83, rows: [
    { label: 'Login', before: true, after: false },
    { label: 'Checkout', before: false, after: true },
  ] });
  expect(sources).toEqual({ kind: 'sources', before: '701', after: '716' });
  expect(actions.kind).toBe('actions');
  expect(actions.choices.length).toBe(1);
  const choice = actions.choices[0];
  expect(choice.id).toMatch(/^act_[0-9a-f]{32}$/);
  expect(choice.flowId).toBe(flow.id);
  expect(choice.name).toBe(flow.name);

  const card = screen.getByTestId('message-assistant').filter({ hasText: report.spoken }).last();
  if (platform === 'web') {
    await expect(card).toHaveAttribute('data-job', report.jobId);
    await expect(card).toBeVisible();
  } else {
    await expect(screen.getByText(report.spoken)).toBeVisible();
    await expect(screen.getByTestId('composer')).not.toBeFocused();
  }
  const scope = platform === 'web' ? card : screen;
  await expect(scope.getByTestId('answer-comparison')).toBeVisible();
  const investigate = scope.getByTestId('investigate');
  await expect(investigate).toBeVisible();
  await expect(investigate).toContainText('83');
  await expect(scope.getByText('Run links, times and test logs unavailable.',{exact:true})).toBeVisible();
  await expect(screen.getByRole('button',{name:'Play summary',exact:true}).last()).toBeVisible();
  await app.screenshot('answer-comparison');
  if (platform === 'ios') {
    await screen.getByTestId('listen').last().tap();
    await expect(screen.getByText('Speaking', { exact: true })).toBeVisible();
    await app.screenshot('ios-answer-speaking');
    await screen.getByTestId('hang-up').tap();
    await expect(investigate).toBeVisible();
  }
  const details = scope.getByTestId('answer-sources');
  const disclosure = platform === 'web' ? details.getByText('Results by CI run') : details;
  await disclosure.tap();
  await expect(scope.getByText(/CI run 701/)).toBeVisible();
  await expect(scope.getByText(/CI run 716/)).toBeVisible();
  await expect(scope.getByText(/Passed: Login/)).toBeVisible();
  await expect(scope.getByText(/Passed: Checkout/)).toBeVisible();
  if (platform==='ios') await expect(screen.getByText(report.spoken)).toBeVisible();
  await app.screenshot('answer-sources');
  await disclosure.tap();
  const preview = await receiver();
  expect(preview.reads.slice(initial.reads.length)).toEqual([{}]);
  expect(preview.investigations).toEqual(initial.investigations);
  expect((await fetchState(request)).jobs.some(j => j.id === choice.id)).toBe(false);
  await investigate.tap();

  const completed = await pollState(request, state => {
    const job = state.jobs.find(j => j.id === choice.id && j.botId === botId);
    return job && job.status !== 'queued' && job.status !== 'running' ? { state, job } : undefined;
  }, `terminal job for ${choice.id}`);
  const { state, job } = completed;
  expect(job.status, job.error).toBe('done');
  expect(job.channel).toBe('chat');
  expect('flowId' in job && job.flowId).toBe(flow.id);
  expect(state.jobs.find(j => j.id === report.jobId && j.botId === botId)?.status).toBe('done');
  const original = state.messages.find(m => m.id === report.id && m.botId === botId) as Report;
  expect(original.investigation?.id).toBe(choice.id);
  expect(original.investigation?.status).toBe('done');
  const replies = state.messages.filter(m => m.jobId === job.id && m.role === 'assistant');
  expect(replies.length).toBe(1);
  const [reply] = replies;
  expect(reply.botId).toBe(botId);
  expect(reply.channel).toBe('chat');
  const proof = await receiver();
  expect(proof.reads.slice(initial.reads.length)).toEqual([{}, {}]);
  const calls = proof.investigations.slice(initial.investigations.length);
  expect(calls.map(c => c.name)).toEqual(['inspect_build', 'explain_build']);
  const [inspect, explain] = calls;
  expect(inspect.result).toMatch(/^receipt-[0-9a-f-]+$/);
  expect(explain.input).toContain(inspect.result);
  expect(explain.input).toMatch(/\b83\b/);
  expect(explain.input).toMatch(/\b716\b/);
  expect(explain.input).toContain('Login');
  expect(explain.input).not.toMatch(/<[^>]+>|answer-comparison|act_[0-9a-f]{32}|report: brief/);
  expect(explain.result).toContain('Login timed out in build 83');
  expect(reply.text).toBe(explain.result);
  const bubble = screen.getByTestId('message-assistant').filter({ hasText: reply.text });
  await expect(bubble).toHaveCount(1);
  if (platform === 'web') await expect(bubble).toHaveAttribute('data-job', job.id);
  await expect(bubble).toBeVisible();
  await expect(platform==='web' ? bubble.getByTestId('finding-text') : bubble).toHaveText(reply.text);
  await expect(screen.getByTestId('investigation-source').last()).toHaveText('Compare builds 82–83 · CI 716');
  await expect(screen.getByTestId('copy-finding').last()).toBeVisible();
  await expect(screen.getByTestId('listen-finding').last()).toBeVisible();
  const trace=explain.result.match(/Trace ([\da-f]+)\./)?.[1];
  if (!trace) throw new Error('The receiver did not return a trace ID');
  await expect(screen.getByRole('button',{name:`Copy trace ID ${trace}`,exact:true})).toBeVisible();
  await app.screenshot('answer-investigation-result');
  await screen.getByTestId('investigation-source').last().tap();
  await expect(scope.getByTestId('answer-comparison')).toBeVisible();
  await screen.getByTestId('view-finding').last().tap();
  await expect(bubble).toBeVisible();
  expect((await receiver()).investigations).toEqual(proof.investigations);
});

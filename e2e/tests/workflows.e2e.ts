import { test } from '@e2e-dev/web';
import { expect, type APIRequest } from 'e2e';
import {
  apiBase,
  createBotThroughUi,
  fetchState,
  findBotByName,
  pollState,
  uniqueRunId,
  type FlowRecord,
} from './support.ts';

async function removeFlowByName(request: APIRequest, name: string): Promise<void> {
  const state = await fetchState(request);
  for (const flow of state.flows.filter((item) => item.name === name)) {
    const response = await request.post(`${apiBase()}/api/remove`, {
      json: { kind: 'flow', id: flow.id },
    });
    expect(response).toBeOK();
  }
}

test('creates and runs a two-node workflow chain from the profile', { platforms: ['web'] }, async ({ app, screen, request, platform, browser }) => {
  const runId = uniqueRunId();
  const flowName = `E2E Chain ${runId}`;
  const startingInput = `Run workflow ${runId}`;
  const bot = await createBotThroughUi(app, screen, platform, request, `E2E Workflow Bot ${runId}`);
  const scout = await findBotByName(request, 'Scout');

  try {
    await screen.getByTestId('profile').tap();
    await screen.getByTestId('workflows').tap();
    await expect(screen.getByTestId('workflows-panel'), 'workflows panel is shown in profile').toBeVisible();
    await app.screenshot('workflows-empty');
    await screen.getByTestId('open-graph').tap();
    await expect(screen.getByTestId('graph-dialog'), 'workflow graph dialog is open').toBeVisible();

    await expect(screen.getByTestId('flow-name'), 'workflow editor shows the name field').toBeVisible();
    await screen.getByTestId('flow-name').fill(flowName);

    const nodes = screen.getByTestId('node');
    await expect(nodes, 'new workflow starts with one node').toHaveCount(1);
    await nodes.nth(0).getByTestId('node-bot').selectOption({ value: scout.id });
    await nodes.nth(0).getByTestId('node-task').fill('/help');

    await screen.getByTestId('add-node').tap();
    await expect(nodes, 'workflow has two nodes after adding a step').toHaveCount(2);
    await nodes.nth(1).getByTestId('node-bot').selectOption({ value: bot.id });
    await nodes.nth(1).getByTestId('node-task').fill('/recall');
    await nodes.nth(1).getByTestId('add-dependency').selectOption({ label: 'Step 1' });
    await expect(nodes.nth(1).getByTestId('remove-dependency'), 'second node depends on the first node').toBeVisible();
    await app.screenshot('workflow-handoff');
    const step = await nodes.nth(1).boundingBox();
    const remove = await nodes.nth(1).getByTestId('remove-node').boundingBox();
    if (!step || !remove) throw new Error('Second step or its remove button is missing');
    expect(remove.x + remove.width, 'long bot names keep the remove control inside its step').toBeLessThanOrEqual(step.x + step.width);

    const before = await fetchState(request);
    const knownJobs = new Set(before.jobs.map((job) => job.id));
    await screen.getByTestId('run-flow').tap();
    await expect(screen.getByTestId('run-dialog'), 'run dialog asks for workflow input').toBeVisible();
    await expect(screen.getByTestId('run-dialog')).toContainText('after Step 1');
    await screen.getByTestId('run-input').fill(startingInput);
    await expect(screen.getByTestId('run-input')).toHaveValue(startingInput);
    await browser.evaluate(`Promise.all(document.querySelector('[data-testid="run-dialog"]')
      .getAnimations().map(a => a.finished)).then(() => true)`);
    await app.screenshot('workflow-recipients');
    await screen.getByTestId('confirm-run').tap();
    await expect(screen.getByTestId('graph-dialog'), 'graph dialog closes when the run starts').toBeHidden();

    const completed = await pollState(
      request,
      (state) => {
        const saved: FlowRecord | undefined = state.flows.find((flow) => flow.botId === bot.id && flow.name === flowName);
        if (!saved || saved.nodes.length !== 2) {
          return undefined;
        }
        const helpNode = saved.nodes.find((node) => node.text === '/help');
        const recallNode = saved.nodes.find((node) => node.text === '/recall');
        if (!helpNode || !recallNode || !recallNode.after.includes(helpNode.id)) {
          return undefined;
        }
        if (helpNode.botId !== scout.id || recallNode.botId !== bot.id) {
          return undefined;
        }
        const job = state.jobs.find((item) => item.botId === bot.id && !knownJobs.has(item.id));
        if (!job || job.status !== 'done') {
          return undefined;
        }
        const reply = state.messages.find(
          (message) =>
            message.botId === bot.id &&
            message.jobId === job.id &&
            message.role === 'assistant' &&
            message.channel === 'chat',
        );
        return reply ? { saved, job, reply } : undefined;
      },
      `workflow "${flowName}" to finish with an assistant reply for bot "${bot.id}"`,
    );

    expect(completed.job.status).toBe('done');
    expect(completed.job.error).toBe('');
    expect(completed.reply.text, 'final /recall reply for a new bot with no saved rules').toBe('No saved rules yet.');
    await expect(
      screen.getByTestId('message-assistant').filter({ hasText: 'No saved rules yet.' }).last(),
      'chat bubble shows the final workflow reply',
    ).toHaveText('No saved rules yet.');
    await app.screenshot('workflow-chain-result');

    await screen.getByTestId('profile').tap();
    await screen.getByTestId('workflows').tap();
    const run = screen.getByRole('button', {name: `Run ${flowName}`, exact: true});
    await expect(run).toBeVisible();
    await app.screenshot('workflow-saved');
    await run.tap();
    const input = screen.getByTestId('run-input');
    await input.fill('Run saved steps');
    const previous = await fetchState(request);
    expect(previous.jobs.filter(j => j.botId === bot.id)).toHaveLength(1);
    await screen.getByTestId('confirm-run').tap();
    await expect(screen.getByTestId('graph-dialog')).toBeHidden();
    const again = await pollState(request, state => {
      const job = state.jobs.find(j => j.botId === bot.id && j.id !== completed.job.id && j.status === 'done');
      return job && {job, saved: state.flows.find(flow => flow.id === completed.saved.id)};
    }, 'saved workflow run from profile');
    expect('flowId' in again.job && again.job.flowId).toBe(completed.saved.id);
    expect(again.saved).toEqual(completed.saved);
    await screen.getByTestId('profile').tap();
    await screen.getByTestId('workflows').tap();
    await screen.getByRole('button',{name:new RegExp(`${flowName}.*Edit`)}).tap();
    const task=screen.getByTestId('node-task').first();
    await task.fill('Collect the weekend notes');
    await screen.getByTestId('back-to-list').tap();
    await screen.getByTestId('close-graph').tap();
    await removeFlowByName(request,flowName);
    await screen.getByTestId('profile').tap();
    await screen.getByTestId('workflows').tap();
    await screen.getByRole('button',{name:'Resume drafts',exact:true}).tap();
    await screen.getByTestId('resume-copy').tap();
    await expect(task).toHaveValue('Collect the weekend notes');
    await expect(screen.getByTestId('run-flow')).toBeDisabled();
    const afterRemoval=await fetchState(request);
    expect(afterRemoval.flows.some(flow=>flow.botId===bot.id)).toBe(false);
    expect(afterRemoval.jobs.filter(j=>j.botId===bot.id)).toHaveLength(2);
  } finally {
    await removeFlowByName(request, flowName);
  }
});

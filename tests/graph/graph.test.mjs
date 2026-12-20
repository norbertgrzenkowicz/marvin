import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, makeEvent } from './dom.mjs';
import { forgetGraph, openGraph } from '../../web/graph/index.js';

const bots = [
  { id: 'marvin', name: 'Marvin', color: '#ff8766', role: 'owner', language: 'en-US', speed: 1 },
  { id: 'scout', name: 'Scout', color: '#65cdb1', role: 'assistant', language: 'en-US', speed: 1 },
];

const sampleFlows = () => [
  {
    id: 'f1',
    botId: 'marvin',
    name: 'Morning digest',
    nodes: [
      { id: 'n1', botId: 'marvin', text: 'Collect notes', after: [] },
      { id: 'n2', botId: 'scout', text: 'Summarize', after: ['n1'] },
    ],
  },
  { id: 'f2', botId: 'scout', name: 'Scout only', nodes: [{ id: 'x', botId: 'scout', text: 'Other', after: [] }] },
];

const persistedFlow = () => ({
  id: 'f1', botId: 'marvin', name: '  Morning digest ', revision: 'v1', investigate: true,
  nodes: [
    { id: 'one', botId: 'marvin', text: ' Collect notes\n', after: [] },
    { id: 'two', botId: 'scout', text: '\tSummarize  ', after: ['one', 'one'] },
  ],
});

const byTestId = (root, id) => root.querySelector(`[data-testid="${id}"]`);
const allByTestId = (root, id) => root.querySelectorAll(`[data-testid="${id}"]`);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fill(node, value, type = 'input') {
  node.value = value;
  node.dispatchEvent(makeEvent(type));
}

function choose(select, value) {
  select.value = value;
  select.dispatchEvent(makeEvent('change'));
}

function open(overrides = {}) {
  const doc = installDom();
  const prevFocus = doc.createElement('button');
  doc.body.append(prevFocus);
  prevFocus.focus();

  const state = { bots: structuredClone(bots), flows: sampleFlows(), ...(overrides.state ?? {}) };
  if (overrides.flows !== undefined) state.flows = overrides.flows;
  const calls = { post: [], run: [], avatar: [] };
  const postImpl = overrides.post ?? (async (path, body) => ({ id: body?.id ?? 'f-new' }));
  const runImpl = overrides.run ?? (async () => ({ id: 'job-1' }));
  const api = {
    bot: overrides.bot === null ? null : (overrides.bot ?? state.bots[0]),
    initialFlowId: overrides.initialFlowId,
    runSaved: overrides.runSaved,
    reassignBotId: overrides.reassignBotId,
    onRepaired: overrides.onRepaired,
    state,
    post: async (path, body) => {
      calls.post.push({ path, body: structuredClone(body) });
      return postImpl(path, body);
    },
    run: async (flowId, text, expectedNodes) => {
      calls.run.push({ flowId, text });
      return runImpl(flowId, text, expectedNodes);
    },
  };
  if (overrides.avatar !== null) {
    api.avatar = (bot, size) => {
      calls.avatar.push({ id: bot.id, size });
      const mark = doc.createElement('span');
      mark.setAttribute('data-avatar', `${bot.id}:${size}`);
      return mark;
    };
  }
  const handle = openGraph(api);
  const dialog = byTestId(doc.body, 'graph-dialog');
  return { doc, state, calls, api, handle, dialog, prevFocus };
}

const nodes = (dialog) => allByTestId(dialog, 'node');
const notice = (dialog) => byTestId(dialog, 'graph-notice');
const edgePairs = (dialog) =>
  dialog
    .querySelectorAll('.mg-edge')
    .map((p) => `${p.getAttribute('data-from')}>${p.getAttribute('data-to')}`);

function startNew(dialog, name) {
  byTestId(dialog, 'new-flow').click();
  if (name !== undefined) fill(byTestId(dialog, 'flow-name'), name);
}

function addSteps(dialog, count) {
  for (let i = 0; i < count; i += 1) byTestId(dialog, 'add-node').click();
}

function fillTasks(dialog, texts) {
  allByTestId(dialog, 'node-task').forEach((textarea, i) => {
    if (texts[i] !== undefined) fill(textarea, texts[i]);
  });
}

function addDep(dialog, nodeIndex, depIndex) {
  const target = nodes(dialog)[nodeIndex];
  const depId = nodes(dialog)[depIndex].getAttribute('data-node-id');
  choose(byTestId(target, 'add-dependency'), depId);
}

test('comparison opt-in follows the named workflow through drafts, save, reopen and opt-out', async () => {
  const { dialog, calls, handle } = open();
  startNew(dialog, '  Inspect CI  ');
  fillTasks(dialog, ['/input inspect_build']);
  const toggle = () => byTestId(dialog, 'flow-investigate');
  assert.ok(toggle(), 'Offer for build comparisons');
  assert.ok(toggle().closest('details')?.querySelector('summary'), 'The optional integration has its own disclosure');
  assert.equal(toggle().checked, false);
  toggle().checked = true;
  toggle().dispatchEvent(makeEvent('change'));
  byTestId(dialog, 'back-to-list').click();
  byTestId(dialog, 'new-flow').click();
  assert.equal(toggle().checked, true);
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post[0].body.investigate, true);
  assert.equal(calls.post[0].body.name, 'Inspect CI');
  allByTestId(dialog, 'edit-flow').at(-1).click();
  assert.equal(toggle().checked, true);
  toggle().checked = false;
  toggle().dispatchEvent(makeEvent('change'));
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post[1].body.id, 'f-new');
  assert.equal(calls.post[1].body.investigate ?? false, false);
  handle.close();
});

test('list shows the current bot workflows with avatars, meta and actions', () => {
  const env = open();
  const { dialog, doc, calls } = env;
  assert.ok(dialog);
  assert.equal(env.handle.layer.tagName, 'DIALOG');
  assert.equal(doc.getElementById(env.handle.layer.getAttribute('aria-labelledby')).textContent, 'Workflows');

  const items = allByTestId(dialog, 'flow-item');
  assert.equal(items.length, 1);
  assert.match(items[0].textContent, /Morning digest/);
  assert.match(items[0].textContent, /2 steps · Marvin, Scout/);
  assert.doesNotMatch(dialog.textContent, /Scout only/);
  for (const id of ['run-flow', 'edit-flow', 'delete-flow']) assert.ok(byTestId(items[0], id), id);
  assert.ok(byTestId(dialog, 'new-flow'));
  assert.ok(byTestId(dialog, 'close-graph'));

  assert.ok(calls.avatar.some((c) => c.id === 'marvin' && c.size === 22));
  assert.ok(items[0].querySelector('[data-avatar="marvin:22"]'));
  assert.ok(items[0].querySelector('[data-avatar="scout:22"]'));
  env.handle.close();
});

test('empty list explains the feature and keeps the create action', () => {
  const env = open({ flows: [] });
  assert.equal(allByTestId(env.dialog, 'flow-item').length, 0);
  assert.match(env.dialog.textContent, /No workflows yet/);
  assert.ok(byTestId(env.dialog, 'new-flow'));
  env.handle.close();
});

test('dialog manages focus, wraps Tab, closes on Escape, backdrop and close button', () => {
  const env = open();
  const { dialog, doc, prevFocus } = env;
  assert.equal(doc.activeElement, dialog);

  dialog.dispatchEvent(makeEvent('keydown', { key: 'Tab' }));
  assert.equal(doc.activeElement, byTestId(dialog, 'new-flow'));

  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab', shiftKey: true }));
  const usable = dialog
    .querySelectorAll('button, input, select, textarea, [tabindex]')
    .filter((n) => !n.disabled && n.tabIndex >= 0);
  assert.equal(doc.activeElement, usable[usable.length - 1]);
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab' }));
  assert.equal(doc.activeElement, usable[0]);

  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.equal(byTestId(doc.body, 'graph-dialog'), null);
  assert.equal(doc.activeElement, prevFocus);
  env.handle.close();

  const env2 = open();
  env2.doc.body.querySelector('.mg-layer').click();
  assert.equal(byTestId(env2.doc.body, 'graph-dialog'), null);
  assert.equal(env2.doc.activeElement, env2.prevFocus);

  const env3 = open();
  byTestId(env3.dialog, 'close-graph').click();
  assert.equal(byTestId(env3.doc.body, 'graph-dialog'), null);
  assert.equal(env3.doc.activeElement, env3.prevFocus);
});

test('new flow opens an editor with one ready step defaulting to the current bot', () => {
  const env = open();
  const { dialog, doc } = env;
  byTestId(dialog, 'new-flow').click();

  assert.equal(byTestId(dialog, 'flow-name').value, '');
  assert.equal(doc.activeElement, byTestId(dialog, 'flow-name'));
  let steps = nodes(dialog);
  assert.equal(steps.length, 1);
  const botSelect = byTestId(steps[0], 'node-bot');
  assert.deepEqual(botSelect.children.map((o) => o.value), ['marvin', 'scout']);
  assert.equal(botSelect.value, 'marvin');
  assert.equal(byTestId(steps[0], 'node-task').value, '');
  assert.ok(steps[0].querySelector('[data-avatar="marvin:20"]'));
  for (const id of ['add-node', 'save-flow', 'run-flow', 'back-to-list']) assert.ok(byTestId(dialog, id), id);
  assert.equal(dialog.querySelectorAll('.mg-edge').length, 0);

  byTestId(dialog, 'add-node').click();
  const tasks = allByTestId(dialog, 'node-task');
  assert.equal(tasks.length, 2);
  assert.equal(doc.activeElement, tasks[1]);

  steps = nodes(dialog);
  choose(byTestId(steps[1], 'node-bot'), 'scout');
  assert.equal(byTestId(nodes(dialog)[1], 'node-bot').value, 'scout');
  assert.ok(nodes(dialog)[1].querySelector('[data-avatar="scout:20"]'));
});

test('save validates name and tasks, then posts a new flow and lists it', async () => {
  const env = open();
  const { dialog, calls } = env;
  startNew(dialog);

  byTestId(dialog, 'save-flow').click();
  assert.equal(calls.post.length, 0);
  assert.equal(notice(dialog).getAttribute('role'), 'alert');
  assert.match(notice(dialog).textContent, /Name this workflow/);
  assert.equal(env.doc.activeElement, byTestId(dialog, 'flow-name'));

  fill(byTestId(dialog, 'flow-name'), 'Daily brief');
  byTestId(dialog, 'save-flow').click();
  assert.equal(calls.post.length, 0);
  assert.match(notice(dialog).textContent, /Write a task for step 1\./);
  assert.equal(env.doc.activeElement, allByTestId(dialog, 'node-task')[0]);

  byTestId(dialog, 'add-node').click();
  fillTasks(dialog, ['Collect notes', '']);
  byTestId(dialog, 'save-flow').click();
  assert.equal(calls.post.length, 0);
  assert.match(notice(dialog).textContent, /Write a task for step 2\./);
  assert.equal(env.doc.activeElement, allByTestId(dialog, 'node-task')[1]);

  const ids = nodes(dialog).map((n) => n.getAttribute('data-node-id'));
  assert.equal(new Set(ids).size, 2);
  fillTasks(dialog, ['  Collect notes ', ' Summarize ']);
  choose(byTestId(nodes(dialog)[1], 'node-bot'), 'scout');
  assert.equal(notice(dialog), null);
  byTestId(dialog, 'save-flow').click();
  await tick();

  assert.equal(calls.post.length, 1);
  assert.deepEqual(calls.post[0], {
    path: '/api/flow',
    body: {
      botId: 'marvin',
      name: 'Daily brief',
      nodes: [
        { id: ids[0], botId: 'marvin', text: 'Collect notes', after: [] },
        { id: ids[1], botId: 'scout', text: 'Summarize', after: [] },
      ],
    },
  });
  const items = allByTestId(dialog, 'flow-item');
  assert.equal(items.length, 2);
  assert.match(items[1].textContent, /Daily brief/);
  assert.match(items[1].textContent, /2 steps · Marvin, Scout/);
  assert.equal(notice(dialog).getAttribute('role'), 'status');
  assert.match(notice(dialog).textContent, /Workflow saved\./);

  byTestId(items[1], 'edit-flow').click();
  assert.equal(byTestId(dialog, 'flow-name').value, 'Daily brief');
  assert.deepEqual(allByTestId(dialog, 'node-task').map((t) => t.value), ['Collect notes', 'Summarize']);
  assert.deepEqual(edgePairs(dialog), []);
});

test('save disables actions while pending, ignores double clicks and recovers from errors', async () => {
  let settle;
  const env = open({
    post: () => new Promise((resolve, reject) => {
      settle = { resolve, reject };
    }),
  });
  const { dialog, calls } = env;
  startNew(dialog, 'Slow flow');
  fillTasks(dialog, ['Work']);

  byTestId(dialog, 'save-flow').click();
  assert.equal(byTestId(dialog, 'save-flow').disabled, true);
  assert.equal(byTestId(dialog, 'run-flow').disabled, true);
  assert.equal(dialog.getAttribute('aria-busy'), 'true');
  byTestId(dialog, 'save-flow').click();
  byTestId(dialog, 'save-flow').dispatchEvent(makeEvent('click'));
  assert.equal(calls.post.length, 1);

  settle.reject(new Error('Disk full'));
  await tick();
  assert.equal(notice(dialog).getAttribute('role'), 'alert');
  assert.equal(notice(dialog).textContent, 'Disk full');
  assert.equal(byTestId(dialog, 'save-flow').disabled, false);
  assert.equal(dialog.getAttribute('aria-busy'), 'false');
  assert.equal(byTestId(dialog, 'flow-name').value, 'Slow flow');
  assert.equal(allByTestId(dialog, 'node-task')[0].value, 'Work');

  byTestId(dialog, 'save-flow').click();
  assert.equal(calls.post.length, 2);
  settle.resolve({ id: 'f-77' });
  await tick();
  assert.ok(allByTestId(dialog, 'flow-item').some((item) => /Slow flow/.test(item.textContent)));
});

test('opening a profile workflow goes straight to its saved steps and marks edits unsaved', () => {
  const { dialog } = open({ initialFlowId: 'f1' });
  assert.equal(byTestId(dialog, 'flow-name')?.value, 'Morning digest');
  assert.deepEqual(edgePairs(dialog), ['n1>n2']);
  assert.equal(byTestId(dialog, 'save-flow').textContent, 'Saved');
  fill(byTestId(dialog, 'node-task'), 'Read notes');
  assert.equal(byTestId(dialog, 'save-flow').textContent, 'Save');
  byTestId(dialog, 'back-to-list').click();
  assert.ok(byTestId(dialog, 'flow-item'));
});

test('Run from a profile asks for input and runs only the saved workflow', async () => {
  let expectedNodes;
  const {dialog,calls}=open({
    initialFlowId:'f1',runSaved:true,flows:[persistedFlow()],
    run: (id, text, nodes) => { expectedNodes = nodes; },
  });
  const field=byTestId(dialog,'run-input');
  assert.ok(field,'ask for input directly');
  assert.equal(calls.run.length,0);
  fill(field,'Review the launch');
  byTestId(dialog,'confirm-run').click();
  await tick();
  assert.deepEqual(calls.run,[{flowId:'f1',text:'Review the launch'}]);
  assert.deepEqual(expectedNodes, persistedFlow().nodes);
  assert.deepEqual(calls.post,[]);
});

test('adding a duplicate dependency requires review and keeps the run input for the updated graph', async () => {
  let expectedNodes;
  const { handle, state, dialog, calls } = open({
    initialFlowId: 'f1',
    run: (id, text, nodes) => { expectedNodes = nodes; },
  });
  byTestId(dialog, 'run-flow').click();
  fill(byTestId(dialog, 'run-input'), 'Keep this input');
  state.flows[0].nodes[1].after.push('n1');
  handle.sync(state);
  assert.ok(!byTestId(dialog, 'run-input'), 'the run prompt must close for review');
  assert.match(notice(dialog).textContent, /review/i);
  assert.match(byTestId(dialog, 'run-flow').textContent, /Review changes/);
  assert.deepEqual(edgePairs(dialog), ['n1>n2']);
  byTestId(dialog, 'run-flow').click();
  assert.deepEqual(calls.run, []);
  assert.equal(byTestId(dialog, 'run-input').value, 'Keep this input');
  byTestId(dialog, 'confirm-run').click();
  await tick();
  assert.deepEqual(expectedNodes, state.flows[0].nodes);
  assert.deepEqual(calls.post, []);
});

test('stale or foreign profile links fall back to the owner’s list', () => {
  const { dialog } = open({ initialFlowId: 'f2' });
  assert.ok(byTestId(dialog, 'flow-item'));
  assert.doesNotMatch(dialog.textContent, /Scout only/);
});

test('editing a saved flow loads name, steps, bots, edges and posts the same id', async () => {
  const env = open();
  const { dialog, calls } = env;
  byTestId(allByTestId(dialog, 'flow-item')[0], 'edit-flow').click();

  assert.equal(byTestId(dialog, 'flow-name').value, 'Morning digest');
  const steps = nodes(dialog);
  assert.equal(steps.length, 2);
  assert.deepEqual(allByTestId(dialog, 'node-task').map((t) => t.value), ['Collect notes', 'Summarize']);
  assert.deepEqual(allByTestId(dialog, 'node-bot').map((s) => s.value), ['marvin', 'scout']);
  assert.deepEqual(edgePairs(dialog), ['n1>n2']);
  assert.deepEqual(allByTestId(steps[1], 'remove-dependency').map((b) => b.getAttribute('data-dep-id')), ['n1']);
  assert.ok(!byTestId(steps[1], 'add-dependency'), 'no empty dependency picker');
  assert.ok(!byTestId(steps[0], 'add-dependency'), 'the sole downstream step would make a loop');

  fill(byTestId(dialog, 'flow-name'), 'Morning digest v2');
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post.length, 1);
  assert.deepEqual(calls.post[0], {
    path: '/api/flow',
    body: {
      id: 'f1',
      botId: 'marvin',
      name: 'Morning digest v2',
      expectedRevision: '',
      nodes: [
        { id: 'n1', botId: 'marvin', text: 'Collect notes', after: [] },
        { id: 'n2', botId: 'scout', text: 'Summarize', after: ['n1'] },
      ],
    },
  });
  assert.match(allByTestId(dialog, 'flow-item')[0].textContent, /Morning digest v2/);
});

test('dependency edits draw fan-out and fan-in edges, keep scroll and survive step removal', () => {
  const env = open({ flows: [] });
  const { dialog, doc } = env;
  startNew(dialog, 'Pipeline');
  addSteps(dialog, 2);
  fillTasks(dialog, ['Collect', 'Summarize', 'Send']);
  const [a, b, c] = nodes(dialog).map((n) => n.getAttribute('data-node-id'));
  assert.equal(new Set([a, b, c]).size, 3);

  const svg = dialog.querySelector('svg.mg-edges');
  assert.ok(svg);
  assert.ok(Number(svg.getAttribute('width')) > 0);
  assert.ok(Number(svg.getAttribute('height')) > 0);
  const xById = (id) => parseFloat(nodes(dialog).find((n) => n.getAttribute('data-node-id') === id).style.left);
  assert.equal(xById(a), 0);
  assert.equal(xById(b), 0);
  assert.equal(xById(c), 0);

  addDep(dialog, 1, 0);
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`]);
  assert.ok(xById(b) > xById(a));
  assert.deepEqual(allByTestId(nodes(dialog)[1], 'remove-dependency').map((n) => n.getAttribute('data-dep-id')), [a]);
  assert.deepEqual(byTestId(nodes(dialog)[1], 'add-dependency').children.map((o) => o.value), ['', c]);

  dialog.querySelector('.mg-canvas').scrollLeft = 140;
  addDep(dialog, 2, 0);
  assert.equal(dialog.querySelector('.mg-canvas').scrollLeft, 140);
  addDep(dialog, 2, 1);
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${a}>${c}`, `${b}>${c}`]);
  assert.ok(xById(c) > xById(b));
  assert.deepEqual(allByTestId(nodes(dialog)[2], 'remove-dependency').map((n) => n.getAttribute('data-dep-id')), [a, b]);
  assert.equal(notice(dialog), null);

  allByTestId(nodes(dialog)[2], 'remove-dependency')
    .find((btn) => btn.getAttribute('data-dep-id') === b)
    .click();
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${a}>${c}`]);
  assert.equal(xById(c), xById(b));

  addDep(dialog, 2, 1);
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${a}>${c}`, `${b}>${c}`]);
  byTestId(nodes(dialog)[1], 'remove-node').click();
  assert.equal(nodes(dialog).length, 2);
  assert.deepEqual(edgePairs(dialog), [`${a}>${c}`]);
  assert.deepEqual(allByTestId(nodes(dialog)[1], 'remove-dependency').map((n) => n.getAttribute('data-dep-id')), [a]);

  byTestId(nodes(dialog)[0], 'remove-node').click();
  byTestId(nodes(dialog)[0], 'remove-node').click();
  assert.equal(nodes(dialog).length, 0);
  assert.equal(dialog.querySelectorAll('.mg-edge').length, 0);
  assert.match(dialog.textContent, /No steps yet/);
  byTestId(dialog, 'save-flow').click();
  assert.match(notice(dialog).textContent, /Add at least one step\./);

  byTestId(dialog, 'add-node').click();
  assert.equal(nodes(dialog).length, 1);
  assert.equal(doc.activeElement, byTestId(nodes(dialog)[0], 'node-task'));
});

test('dependency edits that would create a loop are rejected with an inline alert', () => {
  const env = open({ flows: [] });
  const { dialog, doc } = env;
  startNew(dialog, 'Chain');
  addSteps(dialog, 3);
  fillTasks(dialog, ['One', 'Two', 'Three', 'Independent']);
  const [a, b, c, d] = nodes(dialog).map((n) => n.getAttribute('data-node-id'));
  const previousPicker = byTestId(nodes(dialog)[0], 'add-dependency');
  addDep(dialog, 1, 0);
  addDep(dialog, 2, 1);
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${b}>${c}`]);

  const aSelect = () => byTestId(nodes(dialog)[0], 'add-dependency');
  assert.deepEqual(aSelect().children.map((o) => o.value), ['', d]);
  assert.equal(aSelect().children.some((o) => o.value === a), false);

  choose(previousPicker, c);
  assert.equal(notice(dialog).getAttribute('role'), 'alert');
  assert.match(notice(dialog).textContent, /would create a cycle/);
  assert.equal(aSelect().value, '');
  assert.equal(doc.activeElement, aSelect());
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${b}>${c}`]);
  assert.equal(allByTestId(nodes(dialog)[0], 'remove-dependency').length, 0);

  choose(previousPicker, b);
  assert.match(notice(dialog).textContent, /would create a cycle/);
  assert.deepEqual(edgePairs(dialog), [`${a}>${b}`, `${b}>${c}`]);

  allByTestId(nodes(dialog)[2], 'remove-dependency')
    .find((btn) => btn.getAttribute('data-dep-id') === b)
    .click();
  assert.equal(notice(dialog), null);
  addDep(dialog, 0, 2);
  assert.deepEqual(edgePairs(dialog), [`${c}>${a}`, `${a}>${b}`]);
  assert.deepEqual(allByTestId(nodes(dialog)[0], 'remove-dependency').map((n) => n.getAttribute('data-dep-id')), [c]);
  assert.equal(notice(dialog), null);
});

test('a cyclic draft loaded from state cannot be saved until repaired', async () => {
  const flow = {
    id: 'bad',
    botId: 'marvin',
    name: 'Loop',
    nodes: [
      { id: 'x', botId: 'marvin', text: 'A', after: ['y'] },
      { id: 'y', botId: 'marvin', text: 'B', after: ['x'] },
    ],
  };
  const env = open({ flows: [flow] });
  byTestId(allByTestId(env.dialog, 'flow-item')[0], 'edit-flow').click();
  assert.equal(env.dialog.querySelectorAll('.mg-edge').length, 0);
  byTestId(env.dialog, 'save-flow').click();
  assert.equal(env.calls.post.length, 0);
  assert.match(notice(env.dialog).textContent, /Dependencies cannot loop\./);

  allByTestId(nodes(env.dialog)[0], 'remove-dependency')
    .find((btn) => btn.getAttribute('data-dep-id') === 'y')
    .click();
  assert.deepEqual(edgePairs(env.dialog), ['x>y']);
  byTestId(env.dialog, 'save-flow').click();
  await tick();
  assert.equal(env.calls.post.length, 1);
  assert.deepEqual(env.calls.post[0].body.nodes, [
    { id: 'x', botId: 'marvin', text: 'A', after: [] },
    { id: 'y', botId: 'marvin', text: 'B', after: ['x'] },
  ]);
});

test('run asks for input, validates it, runs a saved flow directly and closes on success', async () => {
  const env = open();
  const { dialog, doc, calls } = env;
  byTestId(allByTestId(dialog, 'flow-item')[0], 'edit-flow').click();
  byTestId(dialog, 'run-flow').click();
  assert.equal(calls.post.length, 0);

  const prompt = byTestId(dialog, 'run-dialog');
  assert.ok(prompt);
  assert.equal(prompt.getAttribute('role'), 'dialog');
  assert.equal(prompt.getAttribute('aria-modal'), 'true');
  assert.match(doc.getElementById(prompt.getAttribute('aria-labelledby')).textContent, /Morning digest/);
  assert.match(prompt.textContent, /Input/);
  const input = byTestId(prompt, 'run-input');
  assert.equal(doc.activeElement, input);

  byTestId(prompt, 'confirm-run').click();
  assert.equal(calls.run.length, 0);
  assert.equal(calls.post.length, 0);
  const error = byTestId(prompt, 'run-error');
  assert.equal(error.getAttribute('role'), 'alert');
  assert.match(error.textContent, /Describe what the workflow should work on\./);
  assert.equal(doc.activeElement, input);

  fill(byTestId(dialog, 'run-input'), '\u0085');
  byTestId(dialog, 'confirm-run').click();
  assert.equal(calls.run.length,0);
  fill(byTestId(dialog, 'run-input'), '  Summarize unread mail \n');
  assert.equal(byTestId(dialog, 'run-error'), null);
  byTestId(dialog, 'confirm-run').click();
  assert.equal(byTestId(dialog, 'confirm-run').disabled, true);
  await tick();
  assert.equal(calls.post.length, 0);
  assert.deepEqual(calls.run, [{ flowId: 'f1', text: '  Summarize unread mail \n' }]);
  assert.equal(byTestId(doc.body, 'graph-dialog'), null);
  assert.equal(doc.activeElement, env.prevFocus);
});

test('list run action asks for input and calls run with the flow id without saving', async () => {
  const env = open();
  const row = allByTestId(env.dialog, 'flow-item')[0];
  byTestId(row, 'run-flow').click();
  fill(byTestId(env.dialog, 'run-input'), 'Status?');
  byTestId(env.dialog, 'confirm-run').click();
  await tick();
  assert.equal(env.calls.post.length, 0);
  assert.deepEqual(env.calls.run, [{ flowId: 'f1', text: 'Status?' }]);
  assert.equal(byTestId(env.doc.body, 'graph-dialog'), null);
});

test('run on an edited draft saves it first, then runs, and keeps the prompt on failure', async () => {
  let failPost = false;
  let failRun = false;
  const submittedNodes = [];
  const env = open({
    post: async () => {
      if (failPost) throw new Error('Save offline');
      return { id: 'f9', revision: 'v1' };
    },
    run: async (id, text, nodes) => {
      submittedNodes.push(nodes);
      if (failRun) throw new Error('Queue down');
      return { id: 'job-9' };
    },
  });
  const { dialog, calls, doc } = env;
  startNew(dialog);
  fillTasks(dialog, ['  Do the thing\n']);
  const nodeId = nodes(dialog)[0].getAttribute('data-node-id');

  byTestId(dialog, 'run-flow').click();
  assert.equal(byTestId(dialog, 'run-dialog'), null);
  assert.match(notice(dialog).textContent, /Name this workflow/);

  fill(byTestId(dialog, 'flow-name'), 'Daily brief');
  byTestId(dialog, 'run-flow').click();
  assert.ok(byTestId(dialog, 'run-dialog'));
  assert.match(byTestId(dialog, 'confirm-run').textContent, /save.*run/i);
  assert.equal(calls.post.length, 0);
  assert.equal(doc.activeElement, byTestId(dialog, 'run-input'));
  fill(byTestId(dialog, 'run-input'), 'Go');

  failPost = true;
  byTestId(dialog, 'confirm-run').click();
  await tick();
  assert.equal(calls.post.length, 1);
  assert.equal(calls.post[0].body.nodes[0].id, nodeId);
  assert.equal('id' in calls.post[0].body, false);
  assert.equal(calls.run.length, 0);
  assert.match(byTestId(dialog, 'run-error').textContent, /Save offline/);
  assert.ok(byTestId(dialog, 'run-dialog'));
  assert.equal(byTestId(dialog, 'run-input').value, 'Go');
  assert.equal(byTestId(dialog, 'confirm-run').disabled, false);

  failPost = false;
  failRun = true;
  byTestId(dialog, 'confirm-run').click();
  await tick();
  assert.equal(calls.post.length, 2);
  assert.equal('id' in calls.post[1].body, false);
  assert.deepEqual(calls.run, [{ flowId: 'f9', text: 'Go' }]);
  assert.match(byTestId(dialog, 'run-error').textContent, /Queue down/);
  assert.equal(byTestId(dialog, 'confirm-run').disabled, false);

  const saved = { revision: 'v1', id: 'f9', botId: 'marvin', name: 'Daily brief',
    nodes: [{ id: nodeId, botId: 'marvin', text: 'Do the thing', after: [] }] };
  env.handle.sync({ bots, flows: [...env.state.flows, saved] });
  assert.equal(byTestId(dialog, 'run-input')?.value, 'Go');
  failRun = false;
  byTestId(dialog, 'confirm-run').click();
  await tick();
  assert.equal(calls.post.length, 2);
  assert.deepEqual(submittedNodes, [saved.nodes, saved.nodes]);
  assert.deepEqual(calls.run, [
    { flowId: 'f9', text: 'Go' },
    { flowId: 'f9', text: 'Go' },
  ]);
  assert.equal(byTestId(doc.body, 'graph-dialog'), null);
  assert.equal(doc.activeElement, env.prevFocus);
});

test('Ctrl/Cmd+Enter in the run prompt submits, and the underlying view is inert while it is open', async () => {
  const env = open();
  const { dialog, doc, calls } = env;
  byTestId(allByTestId(dialog, 'flow-item')[0], 'run-flow').click();
  const input = byTestId(dialog, 'run-input');
  assert.equal(byTestId(dialog, 'flow-item').closest('[inert]') !== null, true);
  fill(input, 'Summarize today');
  input.dispatchEvent(makeEvent('keydown', { key: 'Enter', metaKey: true }));
  await tick();
  assert.deepEqual(calls.run, [{ flowId: 'f1', text: 'Summarize today' }]);
  assert.ok(!byTestId(doc.body, 'graph-dialog'));
});

test('Escape and Cancel dismiss only the run prompt first and Tab stays inside it', () => {
  const env = open();
  const { dialog, doc, calls } = env;
  byTestId(allByTestId(dialog, 'flow-item')[0], 'run-flow').click();
  assert.ok(byTestId(dialog, 'run-dialog'));
  byTestId(dialog, 'cancel-run').click();
  assert.ok(!byTestId(dialog, 'run-dialog'), 'cancel closes the prompt');
  assert.ok(byTestId(dialog, 'flow-item'));
  assert.equal(calls.run.length, 0);
  assert.ok(doc.activeElement === byTestId(allByTestId(dialog, 'flow-item')[0], 'run-flow'), 'focus returns to the row run button');

  byTestId(allByTestId(dialog, 'flow-item')[0], 'run-flow').click();
  fill(byTestId(dialog, 'run-input'), 'Half typed');
  assert.ok(doc.activeElement === byTestId(dialog, 'run-input'), 'input is focused when the prompt opens');
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab' }));
  assert.ok(doc.activeElement === byTestId(dialog, 'cancel-run'), 'Tab moves to Cancel');
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab' }));
  assert.ok(doc.activeElement === byTestId(dialog, 'confirm-run'), 'Tab moves to Start run');
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab' }));
  assert.ok(doc.activeElement === byTestId(dialog, 'run-input'), 'Tab wraps to the input');
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Tab', shiftKey: true }));
  assert.ok(doc.activeElement === byTestId(dialog, 'confirm-run'), 'Shift+Tab wraps backwards');

  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.ok(!byTestId(dialog, 'run-dialog'), 'Escape closes the prompt first');
  assert.ok(byTestId(doc.body, 'graph-dialog'), 'dialog stays open');
  byTestId(allByTestId(dialog, 'flow-item')[0], 'run-flow').click();
  assert.equal(byTestId(dialog, 'run-input').value, '', 'reopening starts with an empty input');
  byTestId(dialog, 'cancel-run').click();
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.ok(!byTestId(doc.body, 'graph-dialog'), 'Escape closes the dialog when no prompt is open');
  assert.ok(doc.activeElement === env.prevFocus, 'focus returns to the trigger');
});

test('repairing a deletion shows the blocking step, keeps edits until saved and returns without running', async () => {
  const flow = persistedFlow();
  const {dialog,calls,doc}=open({
    initialFlowId:'f1',reassignBotId:'scout',flows:[flow],
    state: { bots: [...bots, { id: 'reviewer', name: 'Reviewer' }] },
  });
  const step=allByTestId(dialog,'node-bot')[1];
  assert.match(dialog.textContent,/Reassign.*Scout/);
  assert.equal(doc.activeElement,step);
  assert.equal(byTestId(dialog,'run-flow'),null);
  assert.ok(!byTestId(dialog,'add-node'));
  assert.ok(!byTestId(dialog,'remove-node'));
  assert.ok(!byTestId(dialog,'remove-dependency'));
  assert.ok(byTestId(dialog,'flow-name').disabled);
  assert.ok(allByTestId(dialog,'node-task').every(control=>control.disabled));
  assert.ok(allByTestId(dialog,'node-bot')[0].disabled,'Only the blocking steps can move');
  assert.equal(byTestId(dialog,'save-flow').disabled,true,'cannot save an unresolved assignment');
  choose(step,'reviewer');
  assert.ok(!allByTestId(dialog,'node-bot')[1].disabled,'Can correct the destination before saving');
  assert.equal(calls.post.length,0);
  byTestId(dialog,'save-flow').click();
  await tick();
  const { revision, ...expected } = persistedFlow();
  expected.nodes[1].botId = 'reviewer';
  assert.deepEqual(calls.post, [{ path: '/api/flow', body: { ...expected, expectedRevision: revision } }]);
  assert.deepEqual(flow, persistedFlow());
  assert.equal(calls.run.length,0);
  assert.equal(byTestId(doc.body,'graph-dialog'),null);
});

for (const timing of ['before opening', 'while viewing']) {
  test(`another client completes reassignment ${timing}: return to review without saving or deleting`, () => {
    const updated = persistedFlow();
    updated.nodes[1].botId = 'marvin';
    let reviews = 0;
    const {handle,dialog,calls,doc} = open({
      initialFlowId:'f1', reassignBotId:'scout', onRepaired:()=>reviews++,
      flows:[timing==='before opening' ? updated : persistedFlow()],
    });
    if (timing==='while viewing') handle.sync({bots,flows:[updated]});
    assert.ok(handle.isOpen);
    assert.equal(reviews,0);
    assert.doesNotMatch(dialog.textContent,/Save to return|before running/);
    const review = byTestId(dialog,'review-deletion');
    assert.ok(review && !review.disabled);
    assert.equal(doc.activeElement,review);
    review.click();
    assert.ok(!handle.isOpen);
    assert.equal(reviews,1);
    assert.deepEqual(calls.post,[]);
    assert.deepEqual(calls.run,[]);
  });
}

for (const timing of ['in an open repair', 'before resuming a repair']) {
  test(`remote reassignment ${timing} preserves a different selection and offers review`,async()=>{
    const people=[...bots,{id:'other',name:'Other'}];
    let reviews=0;
    const {api,handle,dialog,calls,doc}=open({initialFlowId:'f1',reassignBotId:'scout',
      onRepaired:()=>reviews++,flows:[persistedFlow()],state:{bots:people}});
    choose(allByTestId(dialog,'node-bot')[1],'other');
    const updated=persistedFlow();
    updated.nodes[1].botId='marvin';
    api.state.flows=[updated];
    if (timing==='in an open repair') handle.sync(api.state);
    else {
      handle.close();
      openGraph(api);
    }
    const review=byTestId(doc.body,'review-deletion');
    assert.ok(review && !review.disabled);
    assert.equal(doc.activeElement,review);
    assert.equal(byTestId(doc.body,'run-flow'),null);
    assert.equal(byTestId(doc.body,'save-flow'),null);
    assert.equal(allByTestId(doc.body,'node-bot')[1].value,'marvin');
    review.click();
    assert.equal(reviews,1);
    const list=openGraph({...api,initialFlowId:undefined,reassignBotId:undefined}).element;
    byTestId(list,'resume-copy').click();
    assert.equal(allByTestId(list,'node-bot')[1].value,'other');
    assert.equal(byTestId(list,'save-flow').textContent,'Save copy');
    assert.deepEqual(calls.post,[]);
    byTestId(list,'save-flow').click();
    await tick();
    const {id,revision,...copy}=persistedFlow();
    copy.nodes[1].botId='other';
    assert.deepEqual(calls.post,[{path:'/api/flow',body:copy}]);
    assert.deepEqual(calls.run,[]);
  });
}

test('repairing a blocked deletion does not commit an older unsaved workflow edit',async()=>{
  const {api,doc,calls,dialog,handle}=open({initialFlowId:'f1'});
  fill(byTestId(dialog,'flow-name'),'Private draft');
  handle.close();
  openGraph({...api,reassignBotId:'scout'});
  choose(allByTestId(doc.body,'node-bot')[1],'marvin');
  byTestId(doc.body,'save-flow').click();
  await tick();
  assert.equal(calls.post[0].body.name,'Morning digest');
  api.state.flows[0].nodes[1].botId='marvin';
  openGraph(api);
  assert.equal(byTestId(doc.body,'flow-name').value,'Private draft');
  assert.equal(byTestId(doc.body,'save-flow').textContent,'Save copy');
});

test('Back from a repair lets Edit resume the reassignment shown as a draft', () => {
  const {dialog,calls}=open({initialFlowId:'f1',reassignBotId:'scout'});
  choose(allByTestId(dialog,'node-bot')[1],'marvin');
  byTestId(dialog,'back-to-list').click();
  assert.match(dialog.textContent,/Edit will resume/);
  byTestId(dialog,'edit-flow').click();
  assert.equal(allByTestId(dialog,'node-bot')[1].value,'marvin');
  assert.equal(byTestId(dialog,'save-flow').disabled,false);
  assert.equal(calls.post.length,0);
});

test('resuming a repair through Back and Edit saves the exact original payload without deleting or running', async () => {
  const flow = persistedFlow();
  let repaired = 0;
  const {dialog,calls,doc}=open({
    initialFlowId:'f1',reassignBotId:'scout',flows:[flow],
    state: { bots: [...bots, { id: 'reviewer', name: 'Reviewer' }] },
    onRepaired: () => { repaired += 1; },
  });
  choose(allByTestId(dialog,'node-bot')[1],'reviewer');
  byTestId(dialog,'back-to-list').click();
  assert.equal(calls.post.length,0);
  byTestId(dialog,'edit-flow').click();
  assert.match(dialog.textContent,/Reassign.*Scout/);
  assert.equal(byTestId(dialog,'run-flow'),null);
  assert.equal(byTestId(dialog,'delete-flow'),null);
  assert.equal(byTestId(dialog,'add-node'),null);
  assert.ok(byTestId(dialog,'flow-name').disabled);
  assert.ok(allByTestId(dialog,'node-task').every(control=>control.disabled));
  assert.equal(byTestId(dialog,'save-flow').disabled,false);
  assert.equal(calls.post.length,0);
  byTestId(dialog,'save-flow').click();
  await tick();
  const { revision, ...expected } = persistedFlow();
  expected.nodes[1].botId = 'reviewer';
  assert.deepEqual(calls.post, [{ path: '/api/flow', body: { ...expected, expectedRevision: revision } }]);
  assert.deepEqual(flow, persistedFlow());
  assert.deepEqual(calls.run, []);
  assert.equal(calls.post.some(call => call.path === '/api/remove'), false);
  assert.equal(repaired, 1);
  assert.equal(byTestId(doc.body,'graph-dialog'),null);
});

test('opening a repair draft later from Manage workflows preserves unedited inputs without reopening deletion', async()=>{
  const {api,handle,dialog,calls}=open({initialFlowId:'f1',reassignBotId:'scout',flows:[persistedFlow()]});
  choose(allByTestId(dialog,'node-bot')[1],'marvin');
  handle.close();
  const list=openGraph({...api,initialFlowId:undefined,reassignBotId:undefined}).element;
  byTestId(list,'edit-flow').click();
  assert.ok(!byTestId(list,'run-flow'),'A resumed reassignment must not offer Save & run');
  assert.doesNotMatch(list.textContent,/return to the deletion confirmation/i);
  byTestId(list,'save-flow').click();
  await tick();
  const {revision,...expected}=persistedFlow();
  expected.nodes[1].botId='marvin';
  assert.deepEqual(calls.post,[{path:'/api/flow',body:{...expected,expectedRevision:revision}}]);
  assert.equal(calls.run.length,0);
  assert.ok(byTestId(list,'flow-item'));
});

test('undoing every reassignment lets Manage workflows edit the saved workflow normally', () => {
  const {api,handle,dialog,calls}=open({initialFlowId:'f1',reassignBotId:'scout'});
  choose(allByTestId(dialog,'node-bot')[1],'marvin');
  choose(allByTestId(dialog,'node-bot')[1],'scout');
  handle.close();
  const list=openGraph({...api,initialFlowId:undefined,reassignBotId:undefined}).element;
  byTestId(list,'edit-flow').click();
  assert.ok(!byTestId(list,'flow-name').disabled,'Reverted repair must not lock ordinary editing');
  assert.ok(byTestId(list,'run-flow'));
  assert.equal(allByTestId(list,'node-bot')[1].value,'scout');
  assert.deepEqual(calls.post,[]);
});

test('Back from a repair with an existing draft points to the independent copy', () => {
  const {api,doc,dialog,handle}=open({initialFlowId:'f1'});
  fill(byTestId(dialog,'flow-name'),'Private draft');
  handle.close();
  openGraph({...api,reassignBotId:'scout'});
  choose(allByTestId(doc.body,'node-bot')[1],'marvin');
  byTestId(doc.body,'back-to-list').click();
  assert.match(notice(doc.body).textContent,/copy.*Resume/i);
  byTestId(doc.body,'resume-copy').click();
  assert.equal(byTestId(doc.body,'flow-name').value,'Morning digest');
  assert.equal(allByTestId(doc.body,'node-bot')[1].value,'marvin');
  byTestId(doc.body,'back-to-list').click();
  byTestId(doc.body,'edit-flow').click();
  assert.equal(byTestId(doc.body,'flow-name').value,'Private draft');
});

test('deleting from the editor confirms the saved workflow and Cancel keeps the draft', () => {
  const {dialog,calls,doc}=open({initialFlowId:'f1'});
  fill(byTestId(dialog,'flow-name'),'New name');
  const remove=byTestId(dialog,'delete-flow');
  assert.ok(remove,'Delete is available for a saved workflow');
  remove.click();
  assert.match(dialog.textContent,/Delete "Morning digest"\?/);
  assert.equal(doc.activeElement,byTestId(dialog,'cancel-delete'));
  byTestId(dialog,'cancel-delete').click();
  byTestId(dialog,'edit-flow').click();
  assert.equal(byTestId(dialog,'flow-name').value,'New name');
  assert.equal(calls.post.length,0);
});

test('a stale workflow deletion sends the reviewed revision and preserves the open edit',async()=>{
  const {dialog,calls}=open({initialFlowId:'f1',flows:[persistedFlow()],post:async()=>{
    throw Object.assign(new Error('Workflow changed. Review it before deleting.'),{status:409});
  }});
  fill(byTestId(dialog,'flow-name'),'Edited separately');
  byTestId(dialog,'delete-flow').click();
  byTestId(dialog,'confirm-delete-flow').click();
  await tick();
  assert.deepEqual(calls.post,[{path:'/api/remove',body:{kind:'flow',id:'f1',expectedRevision:'v1'}}]);
  assert.match(notice(dialog).textContent,/Workflow changed/);
  byTestId(dialog,'edit-flow').click();
  assert.equal(byTestId(dialog,'flow-name').value,'Edited separately');
});

test('delete asks for inline confirmation, calls remove and updates the list', async () => {
  let fail = false;
  const env = open({
    post: async (path, body) => {
      if (fail) throw new Error('Remove failed');
      return { id: body.id };
    },
  });
  const { dialog, calls, doc } = env;
  assert.equal(allByTestId(dialog, 'flow-item').length, 1);

  byTestId(dialog, 'delete-flow').click();
  assert.equal(calls.post.length, 0);
  assert.match(dialog.textContent, /Delete "Morning digest"\?/);
  assert.equal(doc.activeElement, byTestId(dialog, 'cancel-delete'));
  byTestId(dialog, 'cancel-delete').click();
  assert.equal(byTestId(dialog, 'confirm-delete-flow'), null);
  assert.equal(allByTestId(dialog, 'flow-item').length, 1);

  byTestId(dialog, 'delete-flow').click();
  fail = true;
  byTestId(dialog, 'confirm-delete-flow').click();
  assert.equal(byTestId(dialog, 'confirm-delete-flow').disabled, true);
  await tick();
  assert.deepEqual(calls.post, [{ path: '/api/remove', body: { kind: 'flow', id: 'f1', expectedRevision: '' } }]);
  assert.equal(notice(dialog).getAttribute('role'), 'alert');
  assert.equal(notice(dialog).textContent, 'Remove failed');
  assert.equal(allByTestId(dialog, 'flow-item').length, 1);
  assert.equal(byTestId(dialog, 'confirm-delete-flow'), null);

  fail = false;
  byTestId(dialog, 'delete-flow').click();
  byTestId(dialog, 'confirm-delete-flow').click();
  await tick();
  assert.equal(calls.post.length, 2);
  assert.deepEqual(calls.post[1], { path: '/api/remove', body: { kind: 'flow', id: 'f1', expectedRevision: '' } });
  assert.equal(allByTestId(dialog, 'flow-item').length, 0);
  assert.match(dialog.textContent, /No workflows yet/);
  assert.equal(notice(dialog).getAttribute('role'), 'status');
  assert.match(notice(dialog).textContent, /Deleted "Morning digest"\./);
});

test('renders user text literally and never as markup', () => {
  const evilName = '<img src=x onerror="window.pwned=1">';
  const evilTask = '<script>window.pwned=2</script>';
  const env = open({
    flows: [{ id: 'e1', botId: 'marvin', name: evilName, nodes: [{ id: 'n1', botId: 'marvin', text: evilTask, after: [] }] }],
  });
  const { dialog } = env;
  assert.ok(dialog.textContent.includes(evilName));
  assert.equal(dialog.querySelectorAll('img').length, 0);
  assert.equal(dialog.querySelectorAll('script').length, 0);

  byTestId(dialog, 'edit-flow').click();
  assert.equal(byTestId(dialog, 'flow-name').value, evilName);
  assert.equal(allByTestId(dialog, 'node-task')[0].value, evilTask);
  assert.equal(dialog.querySelectorAll('script, img').length, 0);
});

test('works without an avatar callback, with unknown bots and missing flows', () => {
  const env = open({
    avatar: null,
    flows: [{ id: 'u1', botId: 'marvin', name: 'Mystery', nodes: [{ id: 'n1', botId: 'ghost', text: 'Haunt', after: [] }] }],
  });
  const row = allByTestId(env.dialog, 'flow-item')[0];
  assert.match(row.textContent, /1 step · ghost/);
  assert.ok(row.querySelector('.mg-avatar-fallback'));
  byTestId(row, 'edit-flow').click();
  const select = byTestId(env.dialog, 'node-bot');
  assert.equal(select.value, 'ghost');
  assert.deepEqual(select.children.map((o) => o.value), ['marvin', 'scout', 'ghost']);
  assert.match(nodes(env.dialog)[0].querySelector('.mg-avatar-fallback').textContent, /G/);
  env.handle.close();

  const env2 = open({ bot: null, state: { bots: [], flows: undefined } });
  assert.match(env2.dialog.textContent, /No workflows yet/);
  startNew(env2.dialog, 'No bots');
  fillTasks(env2.dialog, ['Work']);
  byTestId(env2.dialog, 'save-flow').click();
  assert.equal(env2.calls.post.length, 0);
  assert.match(notice(env2.dialog).textContent, /Pick a bot for step 1\./);
});

test('back returns to the list without saving and Escape closes from the editor', () => {
  const env = open({ flows: [] });
  const { dialog, doc, calls } = env;
  startNew(dialog, 'Keep me');
  fillTasks(dialog, ['First']);
  byTestId(dialog, 'back-to-list').click();
  assert.equal(allByTestId(dialog, 'flow-item').length, 0);
  assert.match(dialog.textContent, /No workflows yet/);
  assert.equal(calls.post.length, 0);
  assert.equal(doc.activeElement, byTestId(dialog, 'new-flow'));

  const env2 = open();
  byTestId(allByTestId(env2.dialog, 'flow-item')[0], 'edit-flow').click();
  env2.doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.equal(byTestId(env2.doc.body, 'graph-dialog'), null);
  assert.equal(env2.doc.activeElement, env2.prevFocus);
});

function reopen(env) {
  const handle = openGraph({
    bot: env.api.bot,
    state: env.state,
    post: env.api.post,
    run: env.api.run,
    avatar: env.api.avatar,
  });
  return { handle, dialog: byTestId(env.doc.body, 'graph-dialog') };
}

test('a replaced step requires review before run and keeps the original input', async () => {
  const {handle, state, dialog, calls} = open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Private notes');
  state.flows[0].nodes[1].botId = 'marvin';
  state.bots.pop();
  handle.sync(state);
  assert.equal(byTestId(dialog,'run-input'),null);
  assert.match(notice(dialog).textContent,/review/i);
  assert.match(notice(dialog).textContent,/Step 2.*Scout.*Marvin/);
  assert.equal(allByTestId(dialog,'node-bot')[1].value,'marvin');
  assert.deepEqual(calls.run,[]);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Private notes');
  handle.close();
});

test('a rejected run applies the reassignment received while the request was in flight', async () => {
  const pending = Promise.withResolvers();
  const {handle, state, dialog, calls} = open({initialFlowId:'f1', run:()=>pending.promise});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Review before sending');
  byTestId(dialog,'confirm-run').click();
  state.flows[0].nodes[1].botId = 'marvin';
  state.bots.pop();
  handle.sync(state);
  pending.reject(new Error('Workflow changed. Review the steps before running it.'));
  await tick();
  assert.equal(!!byTestId(dialog,'run-input'),false);
  assert.equal(allByTestId(dialog,'node-bot')[1].value,'marvin');
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Review before sending');
  assert.equal(calls.run.length,1);
  handle.close();
});

test('a deleted workflow never pre-fills the next new workflow with its input', () => {
  const {handle,state,dialog} = open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Private notes');
  handle.sync({...state,flows:[]});
  startNew(dialog,'Unrelated');
  fillTasks(dialog,['New task']);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'');
  handle.close();
});

test('same-name recipients remain distinguishable in the picker, change notice and confirmation', () => {
  const people = [bots[0],{...bots[1],id:'abc123a'},{...bots[1],id:'abc123b'}];
  const flow = sampleFlows()[0];
  flow.nodes[1].botId = 'abc123a';
  const { dialog, handle, calls } = open({state:{bots:people, flows:[flow]}});
  byTestId(dialog,'run-flow').click();
  assert.match(byTestId(dialog,'run-dialog').textContent,/Step 2 · Scout #abc123a/);
  const revised = structuredClone(flow);
  revised.nodes[1].botId = 'abc123b';
  handle.sync({bots:people,flows:[revised]});
  assert.match(notice(dialog).textContent,/Scout #abc123a → Scout #abc123b/);
  const labels = allByTestId(dialog,'node-bot')[1].querySelectorAll('option').map(o=>o.textContent);
  assert.deepEqual(labels,['Marvin','Scout #abc123a','Scout #abc123b']);
  byTestId(dialog,'run-flow').click();
  assert.match(byTestId(dialog,'run-dialog').textContent,/Step 2 · Scout #abc123b/);
  assert.deepEqual(calls.run,[]);
});

test('Run identifies each input recipient and reverse dependencies without implying list order', () => {
  const flow = sampleFlows()[0];
  flow.nodes.push({id:'n3',botId:'marvin',text:'Inspect',after:[]});
  flow.nodes[0].after = ['n3','n2','n3'];
  flow.nodes[1].after = [];
  const { dialog, calls } = open({flows: [flow]});
  byTestId(dialog, 'run-flow').click();
  const recipients = byTestId(dialog, 'run-dialog').querySelector('.mg-prompt-steps');
  assert.match(recipients.textContent, /Step 1 · Marvin · after Step 3, Step 2, Step 3/);
  assert.match(recipients.textContent, /Step 2 · Scout · starts with input/);
  assert.deepEqual(calls.run, []);
});

test('remote deletion after Back keeps the edit as a copy that only an explicit save can create', async () => {
  const { handle, state, dialog, calls } = open({ flows: [persistedFlow()] });
  byTestId(dialog, 'edit-flow').click();
  fill(byTestId(dialog, 'flow-name'), 'Local digest');
  fill(byTestId(dialog, 'node-task'), 'Read my notes');
  byTestId(dialog, 'back-to-list').click();
  handle.sync({ ...state, flows: [] });

  assert.equal(byTestId(dialog, 'edit-flow'), null);
  assert.equal(allByTestId(dialog, 'resume-copy').length, 1);
  assert.match(notice(dialog).textContent, /resume.*copy|copy.*resume/i);
  byTestId(dialog, 'resume-copy').click();
  assert.equal(byTestId(dialog, 'flow-name').value, 'Local digest');
  assert.equal(byTestId(dialog, 'node-task').value, 'Read my notes');
  assert.equal(byTestId(dialog, 'delete-flow'), null);
  assert.equal(byTestId(dialog, 'run-flow').disabled, true);
  assert.equal(byTestId(dialog, 'save-flow').textContent, 'Save copy');
  assert.deepEqual(calls.post, []);
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.deepEqual(calls.post, [{ path: '/api/flow', body: {
    botId: 'marvin', name: 'Local digest', investigate: true,
    nodes: [
      { id: 'one', botId: 'marvin', text: 'Read my notes', after: [] },
      { id: 'two', botId: 'scout', text: '\tSummarize  ', after: ['one', 'one'] },
    ],
  } }]);
  assert.deepEqual(calls.run, []);
  assert.equal(byTestId(dialog, 'resume-copy'), null);
  assert.equal(byTestId(dialog, 'flow-item').getAttribute('data-flow-id'), 'f-new');
});

test('reopening after remote deletion keeps copies, new drafts and other owners’ edits separate', () => {
  const env = open();
  const { handle, state, dialog, api } = env;
  startNew(dialog, 'New draft');
  byTestId(dialog, 'back-to-list').click();
  byTestId(dialog, 'edit-flow').click();
  fill(byTestId(dialog, 'flow-name'), 'Earlier copy');
  state.flows[0].revision = 'v2';
  handle.sync(state);
  byTestId(dialog, 'back-to-list').click();
  byTestId(dialog, 'edit-flow').click();
  fill(byTestId(dialog, 'flow-name'), 'Later edit');
  handle.close();
  state.flows.shift();

  const scout = { ...api, bot: state.bots[1] };
  const other = openGraph(scout).element;
  assert.equal(byTestId(other, 'resume-copy'), null);
  byTestId(other, 'edit-flow').click();
  fill(byTestId(other, 'flow-name'), 'Scout draft');
  const list = reopen(env).dialog;
  assert.deepEqual(allByTestId(list, 'resume-copy').map(button =>
    button.closest('li').querySelector('.mg-row-name').textContent).sort(), ['Earlier copy', 'Later edit']);
  startNew(list);
  assert.equal(byTestId(list, 'flow-name').value, 'New draft');
  forgetGraph('marvin');
  assert.equal(byTestId(reopen(env).dialog, 'resume-copy'), null);
  const again = openGraph(scout).element;
  byTestId(again, 'edit-flow').click();
  assert.equal(byTestId(again, 'flow-name').value, 'Scout draft');
  assert.equal(byTestId(again, 'save-flow').textContent, 'Save');
  assert.deepEqual(env.calls.post, []);
  assert.deepEqual(env.calls.run, []);
});

test('a remotely deleted repair resumes as an editable copy without returning to deletion', async () => {
  let repaired = 0;
  const { handle, state, dialog, calls } = open({
    initialFlowId: 'f1', reassignBotId: 'scout', onRepaired: () => { repaired++; },
  });
  choose(allByTestId(dialog, 'node-bot')[1], 'marvin');
  byTestId(dialog, 'back-to-list').click();
  handle.sync({ ...state, flows: [] });
  assert.ok(byTestId(dialog, 'resume-copy'));
  byTestId(dialog, 'resume-copy').click();
  assert.equal(allByTestId(dialog, 'node-bot')[1].value, 'marvin');
  assert.equal(byTestId(dialog, 'flow-name').disabled, false);
  assert.equal(byTestId(dialog, 'run-flow').disabled, true);
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post.length, 1);
  assert.equal(calls.post[0].path, '/api/flow');
  assert.equal(calls.post[0].body.id, undefined);
  assert.deepEqual(calls.run, []);
  assert.equal(repaired, 0);
  assert.ok(handle.isOpen);
});

test('remote deletion retires interrupted input without creating a copy or reusing the text', () => {
  const { handle, state, dialog } = open({ initialFlowId: 'f1' });
  byTestId(dialog, 'run-flow').click();
  fill(byTestId(dialog, 'run-input'), 'Private context');
  state.flows[0].revision = 'v2';
  handle.sync(state);
  byTestId(dialog, 'back-to-list').click();
  handle.sync({ ...state, flows: [] });
  assert.equal(byTestId(dialog, 'resume-copy'), null);
  handle.sync(state);
  byTestId(dialog, 'run-flow').click();
  assert.equal(byTestId(dialog, 'run-input').value, '');
});

test('remote deletion of the owner forgets its stashed edits instead of recovering copies', () => {
  const env = open({ initialFlowId: 'f1' });
  fill(byTestId(env.dialog, 'flow-name'), 'Private draft');
  byTestId(env.dialog, 'back-to-list').click();
  env.handle.sync({ bots: [bots[1]], flows: [] });
  assert.equal(env.handle.isOpen, false);
  env.state.flows = [];
  assert.equal(byTestId(reopen(env).dialog, 'resume-copy'), null);
});

test('a removed assignee makes an unsaved step unassigned instead of switching bots', () => {
  const {handle, state, dialog} = open();
  startNew(dialog,'New handoff');
  choose(byTestId(dialog,'node-bot'),'scout');
  fillTasks(dialog,['Keep this']);
  state.bots.pop();
  handle.sync(state);
  const select=byTestId(dialog,'node-bot');
  assert.equal(select.value,'');
  assert.doesNotMatch(select.textContent,/Scout/);
  assert.equal(byTestId(dialog,'node-task').value,'Keep this');
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input'),null);
  handle.close();
});

test('a restored draft cannot run or overwrite a reassigned workflow before saving a separate copy', async () => {
  const env = open({initialFlowId:'f1'});
  fill(byTestId(env.dialog,'node-task'),'Unsaved work');
  env.handle.close();
  env.state.flows[0].nodes[1].botId = 'marvin';
  const {dialog} = reopen(env);
  byTestId(dialog,'edit-flow').click();
  assert.equal(byTestId(dialog,'node-task').value,'Unsaved work');
  assert.equal(byTestId(dialog,'run-flow').disabled,true);
  assert.match(notice(dialog).textContent,/changed.*copy/i);
  byTestId(dialog,'save-flow').click();
  await tick();
  assert.equal(env.calls.post[0].body.id,undefined);
  assert.deepEqual(env.calls.run,[]);
});

test('a conflicting copy and a new workflow keep independent drafts', () => {
  const {handle,dialog,state} = open();
  startNew(dialog,'New draft');
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'edit-flow').click();
  fill(byTestId(dialog,'flow-name'),'Edited original');
  state.flows[0].nodes[1].botId = 'marvin';
  handle.sync(state);
  byTestId(dialog,'back-to-list').click();
  startNew(dialog);
  assert.equal(byTestId(dialog,'flow-name').value,'New draft');
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'resume-copy').click();
  assert.equal(byTestId(dialog,'flow-name').value,'Edited original');
  handle.close();
});

test('an interrupted list run keeps both the earlier unsaved edits and the new run input', () => {
  const {handle,dialog,state} = open({initialFlowId:'f1'});
  fill(byTestId(dialog,'node-task'),'Unsaved instruction');
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Important context');
  state.flows[0].nodes[1].botId='marvin';
  handle.sync(state);
  byTestId(dialog,'back-to-list').click();
  const copy = byTestId(dialog,'resume-copy');
  assert.ok(copy,'Unsaved instruction must remain available as a separate draft');
  copy.click();
  assert.equal(byTestId(dialog,'node-task').value,'Unsaved instruction');
  assert.ok(byTestId(dialog,'run-flow').disabled);
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'edit-flow').click();
  assert.equal(byTestId(dialog,'node-task').value,'Collect notes');
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Important context');
  handle.close();
});

test('two reassignments keep interrupted input until the user cancels the run', () => {
  const {handle,dialog,state} = open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Keep my text');
  for (const id of ['marvin','scout']) {
    state.flows[0].nodes[1].botId = id;
    handle.sync(state);
  }
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Keep my text');
  byTestId(dialog,'cancel-run').click();
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'');
  handle.close();
});

test('list Run resumes interrupted input across Back and another reassignment', async () => {
  const {handle,dialog,state,calls} = open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Review Oslo notes');
  state.flows[0].nodes[1].botId='marvin';
  handle.sync(state);
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Review Oslo notes');
  state.flows[0].nodes[1].botId='scout';
  handle.sync(state);
  assert.equal(byTestId(dialog,'run-input'),null);
  assert.deepEqual(calls.run,[]);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Review Oslo notes');
  byTestId(dialog,'confirm-run').click();
  await tick();
  assert.deepEqual(calls.run,[{flowId:'f1',text:'Review Oslo notes'}]);
  assert.deepEqual(calls.post,[]);
});

test('list Run requires review if a stashed input predates the new assignment', () => {
  const {handle,dialog,state} = open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Private notes');
  state.flows[0].nodes[1].botId='marvin';
  handle.sync(state);
  byTestId(dialog,'back-to-list').click();
  state.flows[0].nodes[1].botId='scout';
  handle.sync(state);
  byTestId(dialog,'run-flow').click();
  assert.ok(!byTestId(dialog,'run-input'));
  assert.match(notice(dialog).textContent,/review/i);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Private notes');
  byTestId(dialog,'cancel-run').click();
  byTestId(dialog,'back-to-list').click();
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'');
  handle.close();
});

test('removing a former assignee keeps clean interrupted input on the reviewed workflow', async () => {
  const {handle,dialog,state,calls}=open({initialFlowId:'f1'});
  byTestId(dialog,'run-flow').click();
  fill(byTestId(dialog,'run-input'),'Read the handover');
  state.flows[0].nodes[0].botId='scout';
  handle.sync(state);
  byTestId(dialog,'back-to-list').click();
  for (const step of state.flows[0].nodes) step.botId='marvin';
  state.bots=state.bots.filter(b=>b.id!=='scout');
  handle.sync(state);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input'),null);
  assert.deepEqual(allByTestId(dialog,'node-bot').map(n=>n.value),['marvin','marvin']);
  byTestId(dialog,'run-flow').click();
  assert.equal(byTestId(dialog,'run-input').value,'Read the handover');
  byTestId(dialog,'confirm-run').click();
  await tick();
  assert.deepEqual(calls.run,[{flowId:'f1',text:'Read the handover'}]);
  assert.deepEqual(calls.post,[]);
});

test('pinning a bot elsewhere leaves the workflow insertion point in place', () => {
  const {handle,dialog,state,doc} = open({initialFlowId:'f1'});
  const task = byTestId(dialog,'node-task');
  task.focus();
  fill(task,'Ongoing edit');
  handle.sync({...state,bots:state.bots.map(b=>({...b,placement:'pinned'}))});
  assert.ok(doc.activeElement===byTestId(dialog,'node-task'));
  assert.equal(doc.activeElement.value,'Ongoing edit');
  handle.close();
});

test('deleting a graph owner during save closes the draft and prevents running under a different bot', async () => {
  let saved;
  const env = open({flows: [], post: () => new Promise(resolve => { saved = resolve; })});
  startNew(env.dialog, 'Private check');
  fillTasks(env.dialog, ['Read notes']);
  byTestId(env.dialog, 'run-flow').click();
  fill(byTestId(env.dialog, 'run-input'), 'Private request');
  byTestId(env.dialog, 'confirm-run').click();
  forgetGraph('scout');
  assert.ok(env.handle.isOpen);
  forgetGraph('marvin');
  assert.ok(!env.handle.isOpen);
  saved({id:'updated'});
  await tick();
  assert.deepEqual(env.calls.run, []);
  const again = reopen(env);
  byTestId(again.dialog, 'new-flow').click();
  assert.equal(byTestId(again.dialog, 'flow-name').value, '');
});

test('Escape keeps a dirty new draft and reopening restores it for saving', async () => {
  const env = open({ flows: [] });
  const { dialog, doc } = env;
  startNew(dialog, 'Launch checklist');
  byTestId(dialog, 'add-node').click();
  fillTasks(dialog, ['Collect notes', 'Summarize notes']);
  choose(byTestId(nodes(dialog)[1], 'node-bot'), 'scout');
  addDep(dialog, 1, 0);
  const nodeIds = nodes(dialog).map((n) => n.getAttribute('data-node-id'));

  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.ok(!byTestId(doc.body, 'graph-dialog'));

  const again = reopen(env);
  assert.match(again.dialog.textContent, /No workflows yet/);
  byTestId(again.dialog, 'new-flow').click();
  assert.equal(byTestId(again.dialog, 'flow-name').value, 'Launch checklist');
  assert.deepEqual(allByTestId(again.dialog, 'node-task').map((t) => t.value), ['Collect notes', 'Summarize notes']);
  assert.deepEqual(allByTestId(again.dialog, 'node-bot').map((s) => s.value), ['marvin', 'scout']);
  assert.deepEqual(edgePairs(again.dialog), [`${nodeIds[0]}>${nodeIds[1]}`]);
  assert.match(notice(again.dialog).textContent, /Restored unsaved changes\./);

  byTestId(again.dialog, 'save-flow').click();
  await tick();
  assert.equal(env.calls.post.length, 1);
  assert.equal('id' in env.calls.post[0].body, false);
  assert.ok(byTestId(again.dialog, 'flow-item'));
});

test('backdrop close keeps an edited saved flow as a draft that Edit restores', async () => {
  const env = open();
  const { dialog, doc } = env;
  byTestId(allByTestId(dialog, 'flow-item')[0], 'edit-flow').click();
  fill(byTestId(dialog, 'flow-name'), 'Morning digest reworked');
  fill(allByTestId(dialog, 'node-task')[0], 'Collect more notes');
  doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.ok(!byTestId(doc.body, 'graph-dialog'));

  const again = reopen(env);
  const row = allByTestId(again.dialog, 'flow-item')[0];
  assert.ok(row.querySelector('.mg-row-flag'));
  assert.match(row.textContent, /Draft/);
  byTestId(row, 'edit-flow').click();
  assert.equal(byTestId(again.dialog, 'flow-name').value, 'Morning digest reworked');
  assert.equal(allByTestId(again.dialog, 'node-task')[0].value, 'Collect more notes');
  assert.match(notice(again.dialog).textContent, /Restored unsaved changes\./);

  fill(byTestId(again.dialog, 'flow-name'), 'Morning digest third');
  again.dialog.parentNode.click();
  assert.ok(!byTestId(doc.body, 'graph-dialog'));

  const third = reopen(env);
  const thirdRow = allByTestId(third.dialog, 'flow-item')[0];
  assert.ok(thirdRow.querySelector('.mg-row-flag'));
  byTestId(thirdRow, 'edit-flow').click();
  assert.equal(byTestId(third.dialog, 'flow-name').value, 'Morning digest third');
  byTestId(third.dialog, 'run-flow').click();
  fill(byTestId(third.dialog, 'run-input'), 'Go');
  byTestId(third.dialog, 'confirm-run').click();
  await tick();
  assert.equal(env.calls.post.length, 1);
  assert.equal(env.calls.post[0].body.id, 'f1');
  assert.equal(env.calls.post[0].body.name, 'Morning digest third');
  assert.deepEqual(env.calls.run, [{ flowId: 'f1', text: 'Go' }]);
});

test('Back keeps dirty drafts, flags saved flows, restores New workflow and clears on save', async () => {
  const env = open({ flows: [] });
  const { dialog, calls } = env;
  startNew(dialog, 'Half done');
  fillTasks(dialog, ['First task']);
  byTestId(dialog, 'back-to-list').click();
  assert.equal(allByTestId(dialog, 'flow-item').length, 0);
  assert.match(notice(dialog).textContent, /Unsaved draft kept/);
  assert.equal(calls.post.length, 0);

  byTestId(dialog, 'new-flow').click();
  assert.equal(byTestId(dialog, 'flow-name').value, 'Half done');
  assert.deepEqual(allByTestId(dialog, 'node-task').map((t) => t.value), ['First task']);
  assert.match(notice(dialog).textContent, /Restored unsaved changes\./);
  fill(byTestId(dialog, 'flow-name'), 'Half done saved');
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post.length, 1);
  const savedRow = allByTestId(dialog, 'flow-item')[0];
  assert.match(savedRow.textContent, /Half done saved/);
  assert.equal(savedRow.querySelector('.mg-row-flag'), null);

  byTestId(savedRow, 'edit-flow').click();
  fill(byTestId(dialog, 'flow-name'), 'Changed again');
  byTestId(dialog, 'back-to-list').click();
  const flagged = allByTestId(dialog, 'flow-item')[0];
  assert.ok(flagged.querySelector('.mg-row-flag'));
  assert.match(notice(dialog).textContent, /Unsaved draft kept/);
  byTestId(flagged, 'edit-flow').click();
  assert.equal(byTestId(dialog, 'flow-name').value, 'Changed again');
  assert.match(notice(dialog).textContent, /Restored unsaved changes\./);
  byTestId(dialog, 'save-flow').click();
  await tick();
  assert.equal(calls.post.length, 2);
  assert.equal(allByTestId(dialog, 'flow-item')[0].querySelector('.mg-row-flag'), null);

  byTestId(dialog, 'close-graph').click();
  const again = reopen(env);
  byTestId(again.dialog, 'new-flow').click();
  assert.equal(byTestId(again.dialog, 'flow-name').value, '');
  assert.equal(allByTestId(again.dialog, 'node-task')[0].value, '');
  assert.equal(notice(again.dialog), null);
});

test('delete discards a stashed draft and clean Escape never creates one', async () => {
  const clean = open();
  byTestId(allByTestId(clean.dialog, 'flow-item')[0], 'edit-flow').click();
  clean.doc.activeElement.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  const cleanAgain = reopen(clean);
  assert.equal(allByTestId(cleanAgain.dialog, 'flow-item')[0].querySelector('.mg-row-flag'), null);
  byTestId(allByTestId(cleanAgain.dialog, 'flow-item')[0], 'edit-flow').click();
  assert.equal(byTestId(cleanAgain.dialog, 'flow-name').value, 'Morning digest');
  assert.equal(notice(cleanAgain.dialog), null);

  const env = open();
  byTestId(allByTestId(env.dialog, 'flow-item')[0], 'edit-flow').click();
  fill(byTestId(env.dialog, 'flow-name'), 'Doomed edit');
  byTestId(env.dialog, 'back-to-list').click();
  assert.ok(allByTestId(env.dialog, 'flow-item')[0].querySelector('.mg-row-flag'));
  byTestId(env.dialog, 'delete-flow').click();
  byTestId(env.dialog, 'confirm-delete-flow').click();
  await tick();
  assert.equal(allByTestId(env.dialog, 'flow-item').length, 0);

  const again = reopen(env);
  const row = allByTestId(again.dialog, 'flow-item')[0];
  assert.equal(row.querySelector('.mg-row-flag'), null);
  byTestId(row, 'edit-flow').click();
  assert.equal(byTestId(again.dialog, 'flow-name').value, 'Morning digest');
  assert.equal(notice(again.dialog), null);
});

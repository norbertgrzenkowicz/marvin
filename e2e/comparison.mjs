import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const pair = {
  version: 1, scope: 'app', checks: ['login', 'checkout', 'lint'],
  before: { build: 82, run: '701', results: [
    { id: 'login', label: 'Login', passed: true },
    { id: 'checkout', label: 'Checkout', passed: false },
    { id: 'lint', label: 'Lint', passed: true },
  ] },
  after: { build: 83, run: '716', results: [
    { id: 'checkout', label: 'Checkout', passed: true },
    { id: 'login', label: 'Login', passed: false },
    { id: 'lint', label: 'Lint', passed: true },
  ] },
};

const graph = {
  name: 'Investigate', botId: 'marvin', investigate: true,
  nodes: [
    { id: 'inspect', botId: 'scout', text: '/input inspect_build', after: [] },
    { id: 'explain', botId: 'marvin', text: '/input explain_build', after: ['inspect'] },
  ],
};

export const comparisonTools = ['build_pair', 'inspect_build', 'explain_build'];

export function comparisonFixture(file) {
  let current=pair;
  const investigations = [];
  const evidence = { pair, reads: [], investigations, errors: [] };
  const save = () => writeFileSync(file, JSON.stringify(evidence, null, 2));

  async function seed(api) {
    const { id } = await api('flow', graph);
    evidence.flow = (await api('state')).flows.find(flow => flow.id === id);
    save();
    assert.ok(evidence.flow, 'The saved investigation was not returned in state');
    for (const [key, value] of Object.entries(graph)) assert.deepEqual(evidence.flow[key], value);
  }

  function read(name, args) {
    if (name === 'build_pair') {
      evidence.reads.push(args);
      assert.deepEqual(args, {});
      return JSON.stringify(current);
    }
    const { input } = args;
    assert.equal(typeof input, 'string');
    assert.deepEqual(args, { input });
    assert.match(input, /\b83\b/);
    assert.match(input, /\b716\b/);
    assert.match(input, /\bLogin\b/);
    assert.doesNotMatch(input, /<[^>]+>|```|\*\*|answer-comparison|act_[0-9a-f]{32}|report: brief/);
    if (name === 'inspect_build') return `receipt-${randomUUID()}`;
    const previous = investigations.at(-1);
    assert.equal(previous?.name, 'inspect_build');
    assert.deepEqual(input.match(/receipt-[0-9a-f-]+/g), [previous.result]);
    return `Login timed out in build 83. Trace ${previous.result.slice(-8)}.`;
  }

  function call({ name, arguments: args }) {
    let text, isError = false;
    try {
      text = read(name, args);
    } catch (error) {
      isError = true;
      text = `Rejected ${name}: ${error.message}`;
      evidence.errors.push({ name, args, text });
    }
    if (name !== 'build_pair') investigations.push({ name, input: args?.input, result: text });
    save();
    return { content: [{ type: 'text', text }], isError };
  }

  function verify({ messages, jobs }) {
    const ids = new Set(messages.filter(m => m.answer || m.jobId.startsWith('act_')).map(m => m.jobId));
    evidence.jobs = jobs.filter(j => ids.has(j.id) || j.id.startsWith('act_'));
    evidence.messages = messages.filter(m => ids.has(m.jobId));
    save();
    assert.deepEqual(evidence.errors, []);
  }

  return { seed, call, investigations, verify, sample:()=>structuredClone(pair), supply:next=>{current=next;} };
}

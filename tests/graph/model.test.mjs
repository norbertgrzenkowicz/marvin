import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NODE_W,
  GAP_X,
  GAP_Y,
  layoutGraph,
  hasCycle,
  wouldCreateCycle,
  addDependency,
  removeDependency,
  addNode,
  removeNode,
  validateDraft,
  toFlowPayload,
  draftFromFlow,
} from '../../web/graph/model.js';

const node = (id, after = [], text = 'task', botId = 'marvin') => ({ id, botId, text, after });

test('addDependency builds fan-out and fan-in without mutating input', () => {
  const start = [node('a'), node('b'), node('c')];
  const snapshot = JSON.stringify(start);

  const fanOut = addDependency(start, 'b', 'a');
  assert.equal(fanOut.error, undefined);
  assert.deepEqual(fanOut.nodes.find((n) => n.id === 'b').after, ['a']);
  assert.deepEqual(start, JSON.parse(snapshot));

  const fanIn = addDependency(fanOut.nodes, 'c', 'a');
  const diamond = addDependency(fanIn.nodes, 'c', 'b');
  assert.deepEqual(diamond.nodes.find((n) => n.id === 'c').after, ['a', 'b']);
  assert.equal(hasCycle(diamond.nodes), false);
});

test('addDependency rejects duplicates, self edges and every cycle shape', () => {
  const chain = addDependency(addDependency([node('a'), node('b'), node('c')], 'b', 'a').nodes, 'c', 'b').nodes;
  assert.equal(addDependency(chain, 'b', 'a').error, 'exists');
  assert.equal(addDependency(chain, 'a', 'a').error, 'cycle');
  assert.equal(addDependency(chain, 'a', 'b').error, 'cycle');
  assert.equal(addDependency(chain, 'a', 'c').error, 'cycle');
  assert.equal(addDependency(chain, 'nope', 'a').error, 'missing');
  assert.equal(addDependency(chain, 'a', 'nope').error, 'missing');
  assert.equal(wouldCreateCycle(chain, 'a', 'c'), true);
  assert.equal(wouldCreateCycle(chain, 'c', 'a'), false);
  assert.equal(hasCycle(chain), false);

  const broken = [node('a', ['b']), node('b', ['a'])];
  assert.equal(hasCycle(broken), true);
  assert.equal(wouldCreateCycle(broken, 'a', 'a'), true);
});

test('removing one repeated input leaves the other occurrence in place', () => {
  const saved = [node('a'),node('b',['a','a'])];
  assert.deepEqual(removeDependency(saved,'b','a')[1].after,['a']);
  assert.deepEqual(saved[1].after,['a','a']);
});

test('removeDependency and removeNode keep references clean', () => {
  const graph = [node('a'), node('b', ['a']), node('c', ['a', 'b'])];
  const afterUnlink = removeDependency(graph, 'c', 'a');
  assert.deepEqual(afterUnlink.find((n) => n.id === 'c').after, ['b']);
  assert.deepEqual(graph.find((n) => n.id === 'c').after, ['a', 'b']);

  const afterRemove = removeNode(graph, 'a');
  assert.deepEqual(afterRemove.map((n) => n.id), ['b', 'c']);
  assert.deepEqual(afterRemove.find((n) => n.id === 'b').after, []);
  assert.deepEqual(afterRemove.find((n) => n.id === 'c').after, ['b']);
});

test('addNode appends an empty step with the requested bot', () => {
  const nodes = addNode([node('a')], { id: 'b', botId: 'scout' });
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes[1], { id: 'b', botId: 'scout', text: '', after: [] });
});

test('validateDraft reports name, empty steps and missing tasks in step order', () => {
  const empty = validateDraft({ name: '  ', nodes: [] });
  assert.deepEqual(empty.map((e) => e.field), ['name', 'nodes']);

  const blank = validateDraft({ name: 'Digest', nodes: [node('a', [], '  '), node('b', [], 'ok')] });
  assert.equal(blank.length, 1);
  assert.equal(blank[0].field, 'task');
  assert.equal(blank[0].nodeId, 'a');
  assert.equal(blank[0].message, 'Write a task for step 1.');

  const cyclic = validateDraft({ name: 'Digest', nodes: [node('a', ['b'], 'x'), node('b', ['a'], 'y')] });
  assert.equal(cyclic[0].field, 'cycle');
  assert.equal(cyclic[0].message, 'Dependencies cannot loop.');

  const valid = validateDraft({ name: 'Digest', nodes: [node('a'), node('b', ['a'])] });
  assert.deepEqual(valid, []);
});

test('toFlowPayload trims text, keeps ids, dedupes edges and omits new flow ids', () => {
  const draft = {
    botId: 'marvin',
    name: '  Weekly digest ',
    nodes: [node('a', [], '  Collect notes '), node('b', ['a', 'a'], ' Summarize ', 'scout')],
  };
  assert.deepEqual(toFlowPayload(draft), {
    botId: 'marvin',
    name: 'Weekly digest',
    nodes: [
      { id: 'a', botId: 'marvin', text: 'Collect notes', after: [] },
      { id: 'b', botId: 'scout', text: 'Summarize', after: ['a'] },
    ],
  });
  assert.equal('id' in toFlowPayload(draft), false);

  const existing = toFlowPayload({ ...draft, id: 'f1' });
  assert.equal(existing.id, 'f1');
});

test('draftFromFlow drops dangling edges but keeps repeated inputs to a saved step', () => {
  const flow = {
    id: 'f1',
    botId: 'marvin',
    name: 'Digest',
    nodes: [
      { id: 'a', botId: 'marvin', text: 'one' },
      { id: 'b', botId: 'scout', text: 'two', after: ['a', 'ghost', 'a'] },
    ],
  };
  const draft = draftFromFlow(flow);
  assert.deepEqual(draft, {
    id: 'f1',
    botId: 'marvin',
    name: 'Digest',
    nodes: [
      { id: 'a', botId: 'marvin', text: 'one', after: [] },
      { id: 'b', botId: 'scout', text: 'two', after: ['a', 'a'] },
    ],
  });
  assert.notEqual(draft.nodes, flow.nodes);
  assert.notEqual(draft.nodes[1].after, flow.nodes[1].after);
  assert.deepEqual(toFlowPayload(draft).nodes[1].after, ['a','a']);
  assert.deepEqual(draftFromFlow({ id: 'f2', botId: 'x', name: 'Empty' }).nodes, []);
});

test('layoutGraph places steps in dependency columns with fan-in and fan-out edges', () => {
  const nodes = [node('c', ['a', 'b']), node('a'), node('b', ['a']), node('d', ['e', 'c']), node('e')];
  const layout = layoutGraph(nodes);
  const step = NODE_W + GAP_X;

  assert.equal(layout.positions.a.x, 0);
  assert.equal(layout.positions.a.y, 0);
  assert.equal(layout.positions.e.x, 0);
  assert.equal(layout.positions.e.y, layout.positions.a.h + GAP_Y);
  assert.equal(layout.positions.b.x, step);
  assert.equal(layout.positions.b.y, 0);
  assert.equal(layout.positions.c.x, 2 * step);
  assert.equal(layout.positions.d.x, 3 * step);
  assert.equal(layout.width, 3 * step + NODE_W);
  assert.equal(layout.height, 2 * layout.positions.a.h + GAP_Y);

  const pairs = layout.edges.map((e) => `${e.from}>${e.to}`).sort();
  assert.deepEqual(pairs, ['a>b', 'a>c', 'b>c', 'c>d', 'e>d']);
  for (const edge of layout.edges) {
    assert.match(edge.path, /^M[\d.]+ [\d.]+ C/);
  }
});

test('layoutGraph routes edges that skip a column below the intermediate steps', () => {
  const nodes = [node('a'), node('b', ['a']), node('c', ['b', 'a'])];
  const layout = layoutGraph(nodes);
  const skip = layout.edges.find((e) => e.from === 'a' && e.to === 'c');
  assert.ok(skip);
  const laneMatch = / L([\d.]+) ([\d.]+) C/.exec(skip.path);
  assert.ok(laneMatch, 'skipping edge uses a horizontal lane');
  const laneY = Number(laneMatch[2]);
  const bBottom = layout.positions.b.y + layout.positions.b.h;
  assert.ok(laneY >= bBottom + 20, `lane ${laneY} clears step b bottom ${bBottom}`);
  assert.equal(layout.height, laneY + 16);

  const adjacent = layout.edges.find((e) => e.from === 'b' && e.to === 'c');
  assert.doesNotMatch(adjacent.path, / L/);

  const twoLanes = layoutGraph([node('a'), node('b', ['a']), node('c', ['b', 'a']), node('d', ['c', 'a'])]);
  const lanes = twoLanes.edges.filter((e) => e.path.includes(' L')).map((e) => Number(/ L([\d.]+) ([\d.]+) C/.exec(e.path)[2]));
  assert.equal(lanes.length, 2);
  assert.notEqual(lanes[0], lanes[1], 'long edges use separate lanes so they do not overlap');
  assert.ok(twoLanes.height >= Math.max(...lanes) + 16);
});

test('compact layout stacks a handoff in dependency order and routes branches around cards', () => {
  const nodes = [node('c', ['b', 'a']), node('b', ['a']), node('a')];
  const { positions, edges, width, height } = layoutGraph(nodes, { a: 300, b: 255, c: 220 }, 288);
  assert.equal(width, 288);
  assert.equal(positions.a.y, 0);
  assert.ok(positions.b.y > 300);
  assert.ok(positions.c.y > positions.b.y + 255);
  assert.equal(height, positions.c.y + 220);
  assert.equal(edges.length, 3);
  const skip = edges.find(edge => edge.from === 'a' && edge.to === 'c');
  const lane = Number(/ H([\d.]+)/.exec(skip.path)[1]);
  assert.ok(lane > positions.b.x + positions.b.w && lane < width);
});

test('layoutGraph honors measured heights and handles empty or cyclic drafts', () => {
  const heights = { a: 260, b: 150 };
  const tall = layoutGraph([node('a'), node('b')], heights);
  assert.equal(tall.positions.a.h, 260);
  assert.equal(tall.positions.b.y, 260 + GAP_Y);
  assert.equal(tall.height, 260 + GAP_Y + 150);

  const empty = layoutGraph([]);
  assert.deepEqual(empty.positions, {});
  assert.deepEqual(empty.edges, []);
  assert.equal(empty.width, 0);
  assert.equal(empty.height, 0);

  const cyclic = layoutGraph([node('a', ['b']), node('b', ['a']), node('c')]);
  assert.ok(Number.isFinite(cyclic.width) && cyclic.width > 0);
  assert.ok(cyclic.positions.a && cyclic.positions.b && cyclic.positions.c);
});

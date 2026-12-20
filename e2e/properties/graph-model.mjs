import assert from 'node:assert/strict';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { removeNode } from '../../web/graph/model.js';

const MAX_NODES = 7;

const graphGen = gen
  .tuple(
    gen.int({ min: 1, max: MAX_NODES }),
    gen.array(gen.int({ min: 1, max: 9 }), { minLength: MAX_NODES, maxLength: MAX_NODES }),
    gen.array(gen.bool(), { minLength: MAX_NODES * MAX_NODES, maxLength: MAX_NODES * MAX_NODES }),
    gen.array(gen.int({ min: 0, max: 9999 }), { minLength: MAX_NODES, maxLength: MAX_NODES }),
    gen.int({ min: 0, max: 99999 }),
  )
  .map(([rawCount, gaps, edgeBits, sortKeys, targetPick]) => {
    const count = rawCount;
    const ids = [];
    let value = 10;
    for (let i = 0; i < count; i += 1) {
      value += gaps[i] + 1;
      ids.push(`step-${value}`);
    }
    const base = ids.map((id, i) => ({
      id,
      botId: `bot-${i}`,
      text: `task ${i}`,
      after: ids.slice(0, i).filter((_, j) => edgeBits[i * MAX_NODES + j]),
    }));
    const order = ids.map((_, i) => i).sort((a, b) => sortKeys[a] - sortKeys[b] || a - b);
    const nodes = order.map((i) => base[i]);
    const target = ids[targetPick % (count + 1)] ?? 'missing-step';
    return { nodes, target };
  });

propTest(
  'removeNode leaves no dangling after ids and does not mutate input',
  { maxRuns: 100, showStats: true },
  property(graphGen, ({ nodes, target }, cx) => {
    cx.collect(nodes.some((n) => n.id === target) ? 'existing' : 'missing');
    cx.collect(nodes.length <= 3 ? 'small' : 'large');

    const before = JSON.stringify(nodes);
    const originalAfter = new Map(nodes.map((n) => [n.id, [...n.after]]));
    const result = removeNode(nodes, target);

    assert.equal(JSON.stringify(nodes), before, 'input graph must not be mutated');
    assert.ok(!result.some((n) => n.id === target), 'removed node must not remain');

    const resultIds = new Set(result.map((n) => n.id));
    assert.equal(resultIds.size, result.length, 'result must not contain duplicate ids');
    for (const n of result) {
      assert.match(n.id, /^step-\d+$/);
      assert.ok(Array.isArray(n.after), 'after must stay an array');
      for (const dep of n.after) {
        assert.ok(resultIds.has(dep), `dangling dependency ${dep} on ${n.id}`);
      }
      assert.ok(!n.after.includes(target), `remaining node ${n.id} still refers to removed ${target}`);
      const expectedAfter = originalAfter.get(n.id).filter((d) => d !== target);
      assert.deepEqual(n.after, expectedAfter, `unexpected after list on ${n.id}`);
    }

    const expectedIds = nodes.map((n) => n.id).filter((id) => id !== target);
    assert.deepEqual(result.map((n) => n.id), expectedIds, 'only the target node should be removed');
  }),
);

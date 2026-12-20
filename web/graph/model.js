export const NODE_W = 312;
export const NODE_H = 208;
export const GAP_X = 80;
export const GAP_Y = 16;

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

export function recipientName(bots, bot) {
  if (!bot?.name) return bot?.id || 'Removed bot';
  const name = bot.name.normalize().toLowerCase();
  const others = bots.filter(b => b.id !== bot.id && b.name?.normalize().toLowerCase() === name);
  if (!others.length) return bot.name;
  const prefix = bot.id.slice(0, 6);
  return `${bot.name} #${others.some(b => b.id.startsWith(prefix)) ? bot.id : prefix}`;
}

export function newNode({ id, botId }) {
  return { id: String(id), botId: botId == null ? '' : String(botId), text: '', after: [] };
}

export function savedFlow(flow) {
  const rawNodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const nodes = rawNodes.filter(Boolean).map((n) => ({
    id: String(n.id),
    botId: n.botId == null ? '' : String(n.botId),
    text: typeof n.text === 'string' ? n.text : '',
    after: Array.isArray(n.after) ? n.after.map(String) : [],
  }));
  return {
    id: flow?.id == null ? null : String(flow.id),
    botId: flow?.botId == null ? '' : String(flow.botId),
    name: typeof flow?.name === 'string' ? flow.name : '',
    ...(flow?.revision && { revision: flow.revision }),
    ...(flow?.investigate === true && { investigate: true }),
    nodes,
  };
}

export function draftFromFlow(flow) {
  const draft = savedFlow(flow);
  const ids = new Set(draft.nodes.map((n) => n.id));
  for (const node of draft.nodes) {
    node.after = node.after.filter((id) => ids.has(id));
  }
  return draft;
}

export function topoOrder(nodes) {
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const indegree = new Map(nodes.map((n) => [n.id, 0]));
  const children = new Map(nodes.map((n) => [n.id, []]));

  for (const n of nodes) {
    for (const dep of new Set(n.after ?? [])) {
      if (dep === n.id || !indegree.has(dep)) continue;
      indegree.set(n.id, indegree.get(n.id) + 1);
      children.get(dep).push(n.id);
    }
  }

  const ready = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order = [];
  while (ready.length) {
    ready.sort((a, b) => index.get(a) - index.get(b));
    const id = ready.shift();
    order.push(id);
    for (const child of children.get(id)) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) ready.push(child);
    }
  }

  const placed = new Set(order);
  const cyclic = nodes.filter((n) => !placed.has(n.id)).map((n) => n.id);
  return { order, cyclic };
}

export function hasCycle(nodes) {
  return topoOrder(nodes).cyclic.length > 0;
}

export function wouldCreateCycle(nodes, nodeId, afterId) {
  if (sameId(nodeId, afterId)) return true;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const stack = [String(afterId)];
  while (stack.length) {
    const id = stack.pop();
    if (sameId(id, nodeId)) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of byId.get(id)?.after ?? []) stack.push(String(dep));
  }
  return false;
}

export function addDependency(nodes, nodeId, afterId) {
  const node = nodes.find((n) => sameId(n.id, nodeId));
  const dep = nodes.find((n) => sameId(n.id, afterId));
  if (!node || !dep) return { nodes, error: 'missing' };
  if (sameId(nodeId, afterId)) return { nodes, error: 'cycle' };
  if ((node.after ?? []).some((d) => sameId(d, afterId))) return { nodes, error: 'exists' };
  if (wouldCreateCycle(nodes, nodeId, afterId)) return { nodes, error: 'cycle' };
  return {
    nodes: nodes.map((n) => (sameId(n.id, nodeId) ? { ...n, after: [...(n.after ?? []), dep.id] } : n)),
  };
}

export function removeDependency(nodes, nodeId, afterId, index) {
  return nodes.map((n) => {
    if (!sameId(n.id, nodeId)) return n;
    const position = index ?? n.after.findIndex(id => sameId(id, afterId));
    if (!sameId(n.after[position], afterId)) return n;
    return { ...n, after: n.after.toSpliced(position, 1) };
  });
}

export function addNode(nodes, step) {
  return [...nodes, newNode(step)];
}

export function removeNode(nodes, nodeId) {
  return nodes
    .filter((n) => !sameId(n.id, nodeId))
    .map((n) => ({ ...n, after: (n.after ?? []).filter((d) => !sameId(d, nodeId)) }));
}

export function validateDraft(draft) {
  const errors = [];
  if (!String(draft.name ?? '').trim()) {
    errors.push({ field: 'name', message: 'Name this workflow before saving.' });
  }
  if (!draft.nodes.length) {
    errors.push({ field: 'nodes', message: 'Add at least one step.' });
  }
  draft.nodes.forEach((n, i) => {
    if (!String(n.text ?? '').trim()) {
      errors.push({ field: 'task', nodeId: n.id, message: `Write a task for step ${i + 1}.` });
    }
    if (!String(n.botId ?? '').trim()) {
      errors.push({ field: 'bot', nodeId: n.id, message: `Pick a bot for step ${i + 1}.` });
    }
  });
  if (hasCycle(draft.nodes)) {
    errors.push({ field: 'cycle', message: 'Dependencies cannot loop.' });
  }
  return errors;
}

export function toFlowPayload(draft) {
  const persisted = draft.id || draft.copyKey;
  const payload = {};
  if (draft.id) {
    payload.id = String(draft.id);
    payload.expectedRevision = draft.revision ?? '';
  }
  payload.botId = String(draft.botId ?? '');
  payload.name = persisted ? draft.name : String(draft.name ?? '').trim();
  if (draft.investigate === true) payload.investigate = true;
  payload.nodes = draft.nodes.map((n) => ({
    id: String(n.id),
    botId: String(n.botId ?? ''),
    text: persisted ? n.text : String(n.text ?? '').trim(),
    after: persisted ? [...n.after] : [...new Set((n.after ?? []).map(String))],
  }));
  return payload;
}

export function toReassignmentPayload(saved, draft, reassignBotId) {
  const { revision = '', nodes, ...flow } = saved;
  const recipients = new Map(draft.nodes.map((n) => [n.id, n.botId]));
  return {
    ...flow,
    expectedRevision: revision,
    nodes: nodes.map((n) => n.botId === reassignBotId ? { ...n, botId: recipients.get(n.id) } : n),
  };
}

export function layoutGraph(nodes, heights = {}, compactWidth = 0) {
  const { order, cyclic } = topoOrder(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const layerOf = new Map();
  let maxLayer = -1;

  for (const id of order) {
    const deps = (byId.get(id).after ?? []).filter((d) => layerOf.has(d) && d !== id);
    const layer = deps.length ? Math.max(...deps.map((d) => layerOf.get(d))) + 1 : 0;
    layerOf.set(id, layer);
    if (layer > maxLayer) maxLayer = layer;
  }
  for (const id of cyclic) layerOf.set(id, maxLayer + 1);

  const layers = Array.from({ length: maxLayer + 1 + (cyclic.length ? 1 : 0) }, () => []);
  nodes.forEach((n, i) => layers[layerOf.get(n.id)].push({ id: n.id, i }));

  const heightOf = (id) => {
    const h = heights[id];
    return Number.isFinite(h) && h > 0 ? h : NODE_H;
  };
  if (compactWidth && nodes.length) {
    return stackLayout([...order, ...cyclic], byId, layerOf, heightOf, compactWidth);
  }
  const centerY = new Map();
  const positions = {};
  let width = 0;
  let height = 0;

  layers.forEach((entries, layer) => {
    if (layer > 0 && entries.length > 1) {
      const barycenter = ({ id }) => {
        const deps = (byId.get(id).after ?? []).filter((d) => centerY.has(d) && d !== id);
        return deps.length ? deps.reduce((sum, d) => sum + centerY.get(d), 0) / deps.length : Infinity;
      };
      const keys = new Map(entries.map((entry) => [entry.id, barycenter(entry)]));
      entries.sort((a, b) => {
        const ka = keys.get(a.id);
        const kb = keys.get(b.id);
        if (ka !== kb) return ka < kb ? -1 : 1;
        return a.i - b.i;
      });
    }
    let y = 0;
    for (const { id } of entries) {
      const h = heightOf(id);
      const x = layer * (NODE_W + GAP_X);
      positions[id] = { x, y, w: NODE_W, h, layer };
      centerY.set(id, y + h / 2);
      y += h + GAP_Y;
      width = Math.max(width, x + NODE_W);
      height = Math.max(height, y - GAP_Y);
    }
  });

  const edges = [];
  const lanes = [];
  for (const n of nodes) {
    const target = positions[n.id];
    for (const dep of new Set(n.after ?? [])) {
      const source = positions[dep];
      if (!source || dep === n.id || source.layer >= target.layer) continue;
      if (source.layer + 1 === target.layer) {
        edges.push({ from: dep, to: n.id, path: edgePath(source, target) });
        continue;
      }
      const route = skipEdgePath(source, target, layers, positions, lanes);
      edges.push({ from: dep, to: n.id, path: route.path });
      height = Math.max(height, route.lane + 16);
    }
  }

  return { positions, edges, width, height };
}

function stackLayout(ids, byId, layerOf, heightOf, width) {
  const positions = {};
  const edges = [];
  let height = 0;
  let lanes = 0;
  ids.forEach((id, i) => {
    const y = i ? height + 44 : 0;
    positions[id] = { x: 0, y, h: heightOf(id), layer: i };
    height = y + positions[id].h;
    for (const from of new Set(byId.get(id).after ?? [])) {
      if (layerOf.get(from) < layerOf.get(id)) {
        edges.push({ from, to: id, lane: from === ids[i - 1] ? 0 : ++lanes });
      }
    }
  });
  const w = width - (lanes ? 24 : 0);
  for (const id of ids) positions[id].w = w;
  for (const edge of edges) {
    const source = positions[edge.from];
    const bottom = source.y + source.h;
    const top = positions[edge.to].y;
    const x = w + 9 + ((edge.lane - 1) % 3) * 6;
    const detour = edge.lane ? ` V${bottom + 18} H${x} V${top - 18} H${w / 2}` : '';
    edge.path = `M${w / 2} ${bottom}${detour} V${top}`;
  }
  return { positions, edges, width, height };
}

function skipEdgePath(source, target, layers, positions, lanes) {
  let bottom = 0;
  for (let layer = source.layer + 1; layer < target.layer; layer += 1) {
    for (const entry of layers[layer]) {
      const pos = positions[entry.id];
      if (pos) bottom = Math.max(bottom, pos.y + pos.h);
    }
  }
  let lane = Math.round(bottom + 30);
  while (lanes.some((used) => Math.abs(used - lane) < 14)) lane += 14;
  lanes.push(lane);

  const sx = source.x + source.w;
  const sy = source.y + source.h / 2;
  const tx = target.x;
  const ty = target.y + target.h / 2;
  const inset = Math.min(52, Math.max(24, (tx - sx) / 2 - 4));
  const path =
    `M${round(sx)} ${round(sy)} ` +
    `C${round(sx + 22)} ${round(sy)} ${round(sx + 26)} ${round(lane)} ${round(sx + inset)} ${round(lane)} ` +
    `L${round(tx - inset)} ${round(lane)} ` +
    `C${round(tx - 26)} ${round(lane)} ${round(tx - 22)} ${round(ty)} ${round(tx)} ${round(ty)}`;
  return { path, lane };
}

function edgePath(source, target) {
  const sx = source.x + source.w;
  const sy = source.y + source.h / 2;
  const tx = target.x;
  const ty = target.y + target.h / 2;
  const bend = Math.max(28, (tx - sx) * 0.5);
  return `M${round(sx)} ${round(sy)} C${round(sx + bend)} ${round(sy)} ${round(tx - bend)} ${round(ty)} ${round(tx)} ${round(ty)}`;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

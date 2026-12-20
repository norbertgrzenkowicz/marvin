import {
  NODE_W,
  GAP_X,
  recipientName,
  savedFlow,
  draftFromFlow,
  newNode,
  addDependency,
  wouldCreateCycle,
  removeDependency,
  addNode,
  removeNode,
  validateDraft,
  toFlowPayload,
  toReassignmentPayload,
  layoutGraph,
} from './model.js';
import { trimCommand } from '../sync.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

let instanceCounter = 0;
let activeClose = null;
let activeOwner = null;
const draftStores = new WeakMap();

export function forgetGraph(owner) {
  if (activeOwner === owner) activeClose?.();
  const drafts = storeFor(document);
  for (const key of drafts.keys()) if (key.startsWith(`${owner}\u0000`)) drafts.delete(key);
}

export function workflowDrafts(owner) {
  const drafts = [...storeFor(document).values()].filter(({draft,dirty}) => dirty && draft.botId === owner);
  return {
    creating: drafts.some(({draft}) => !draft.id && !draft.copyKey),
    editing: drafts.some(({draft}) => draft.id || draft.copyKey),
  };
}

function storeFor(doc) {
  let store = draftStores.get(doc);
  if (!store) {
    store = new Map();
    draftStores.set(doc, store);
  }
  return store;
}

const ICONS = {
  plus: ['M8 3.25v9.5', 'M3.25 8h9.5'],
  close: ['M4 4l8 8', 'M12 4l-8 8'],
  back: ['M9.5 3.5 5 8l4.5 4.5', 'M5 8h6.5'],
  trash: ['M3 4.5h10', 'M6.25 4.5V3.25h3.5V4.5', 'M4.5 4.5l.55 8.25h5.9l.55-8.25', 'M6.75 7v3.25', 'M9.25 7v3.25'],
  play: ['M5.6 3.4v9.2L12.6 8z'],
};

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === true) continue;
    node.append(child);
  }
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.setAttribute('class', value);
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'on') {
      for (const [type, handler] of Object.entries(value)) {
        if (typeof handler === 'function') node.addEventListener(type, handler);
      }
    } else if (key === 'disabled') {
      node.disabled = Boolean(value);
      if (value) node.setAttribute('disabled', '');
    } else if (key === 'hidden') {
      node.hidden = Boolean(value);
      if (value) node.setAttribute('hidden', '');
    } else if (key === 'value') {
      continue;
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(node, children);
  if (props.value != null) node.value = props.value;
  return node;
}

function svgNode(tag, props = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    node.setAttribute(key, String(value));
  }
  return node;
}

function icon(name, size = 16) {
  const svg = svgNode('svg', {
    class: 'mg-icon',
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: name === 'play' ? 'currentColor' : 'none',
    stroke: name === 'play' ? 'none' : 'currentColor',
    'stroke-width': '1.5',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  for (const d of ICONS[name]) svg.append(svgNode('path', { d }));
  return svg;
}

function emptyIllustration() {
  const svg = svgNode('svg', {
    class: 'mg-empty-art',
    width: '176',
    height: '76',
    viewBox: '0 0 176 76',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.4',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  svg.append(
    svgNode('path', { d: 'M44 25 C58 25 56 14 72 14', opacity: '0.8' }),
    svgNode('path', { d: 'M44 51 C58 51 56 62 72 62', opacity: '0.8' }),
    svgNode('path', { d: 'M112 14 C128 14 128 38 140 38', opacity: '0.8' }),
    svgNode('path', { d: 'M112 62 C128 62 128 38 140 38', opacity: '0.8' }),
    svgNode('rect', { x: '8', y: '25', width: '36', height: '26', rx: '8' }),
    svgNode('rect', { x: '72', y: '2', width: '40', height: '24', rx: '8' }),
    svgNode('rect', { x: '72', y: '50', width: '40', height: '24', rx: '8' }),
    svgNode('rect', { x: '140', y: '25', width: '28', height: '26', rx: '8' }),
    svgNode('path', { d: 'M16 34h20', opacity: '0.45' }),
    svgNode('path', { d: 'M16 41h12', opacity: '0.45' }),
    svgNode('circle', { cx: '92', cy: '14', r: '2', fill: 'currentColor', stroke: 'none' }),
    svgNode('circle', { cx: '92', cy: '34', r: '2', fill: 'currentColor', stroke: 'none', opacity: '0.5' }),
    svgNode('circle', { cx: '92', cy: '62', r: '2', fill: 'currentColor', stroke: 'none' }),
  );
  return svg;
}

function errorMessage(err, fallback) {
  const message = err && typeof err.message === 'string' ? err.message.trim() : '';
  return message || fallback;
}

export function openGraph({ bot, state, post, run, avatar, initialFlowId, reassignBotId, onRepaired, runSaved, create = false } = {}) {
  if (typeof activeClose === 'function') activeClose();

  const doc = document;
  const uid = `mg${++instanceCounter}`;
  const ownerId = bot && bot.id != null ? String(bot.id) : null;
  let bots = Array.isArray(state?.bots) ? state.bots.filter(Boolean) : [];
  const owned = (snapshot) => (Array.isArray(snapshot?.flows) ? snapshot.flows : [])
    .filter(Boolean)
    .filter((flow) => ownerId == null || String(flow.botId) === ownerId)
    .map(savedFlow);
  const prevFocus = doc.activeElement;
  const draftStore = storeFor(doc);

  const ui = {
    view: 'list',
    flows: owned(state),
    draft: null,
    dirty: false,
    busy: null,
    notice: null,
    confirmDelete: null,
    prompt: null,
  };

  let closed = false;
  let copyCounter = 0;
  let pendingSync;
  let layer;
  let dialog;
  let noticeHost;
  let promptEl = null;
  let promptNoticeEl = null;
  let trapRoot = null;
  let canvasEl = null;
  let stageEl = null;
  let svgEl = null;
  let nodeEls = new Map();
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(relayout) : null;

  function keyFor(draftId) {
    return `${ownerId ?? '*'}\u0000${draftId == null ? 'new' : String(draftId)}`;
  }

  function stashDraft() {
    const draft = ui.draft;
    if (!draft || (!ui.dirty && !draft.runInput)) return;
    const original = ui.flows.find(flow => flow.id === draft.id);
    if (repairing() && draftStore.has(keyFor(draft.id))) detachDraft(draft);
    draftStore.set(keyFor(draft.copyKey ?? draft.id), {draft, original, dirty: ui.dirty});
  }

  function takeStash(draftId) {
    const key = keyFor(draftId);
    const found = draftStore.get(key);
    if (!found) return null;
    draftStore.delete(key);
    if (found.dirty) clearMissingBots(found.draft);
    return found;
  }

  function detachDraft(draft) {
    draft.copyKey = `copy:${uid}-${++copyCounter}`;
    draft.id = null;
    delete draft.revision;
    delete draft.repairBotId;
  }

  function reconcileStashes(interruptedRunId) {
    const savedIds = new Set(ui.flows.map(flow => flow.id));
    for (const [key, {draft}] of draftStore) {
      const id = draft.id;
      if (id == null || key !== keyFor(id)) continue;
      if (savedIds.has(id) && id !== interruptedRunId) continue;
      const prior = takeStash(id);
      if (prior.dirty) {
        detachDraft(draft);
        draftStore.set(keyFor(draft.copyKey), prior);
      }
      if (!savedIds.has(id) && ui.notice?.draftId === id) {
        ui.notice = {kind: 'info', text: prior.dirty
          ? 'This workflow was removed. Resume your unsaved copy below.'
          : 'This workflow was removed.'};
      }
    }
  }

  function preserveConflictingDraft(latest) {
    const resumeRepair = latest && returnsToReview(ui.draft);
    detachDraft(ui.draft);
    if (resumeRepair) {
      stashDraft();
      ui.draft = {...draftFromFlow(latest), repairBotId: reassignBotId};
      ui.dirty = false;
      ui.notice = {kind: 'info', text: 'Workflow changed. Your selection is kept as an unsaved copy in Workflows.'};
      return;
    }
    ui.notice = {kind: 'info', text: 'Workflow changed. Review your edits and save a copy to keep both versions.'};
  }

  function clearMissingBots(draft) {
    let missing = false;
    for (const node of draft.nodes) {
      if (node.botId && !bots.some((b) => b.id === node.botId)) {
        node.botId = '';
        missing = true;
      }
    }
    return missing;
  }

  function sync(snapshot) {
    if (closed) return;
    if (ownerId != null && !snapshot.bots.some(b => String(b.id) === ownerId)) return forgetGraph(ownerId);
    const flows = owned(snapshot);
    const sameBots = bots.length === snapshot.bots.length && bots.every(({id,name,color},i) => {
      const next = snapshot.bots[i];
      return id === next.id && name === next.name && color === next.color;
    });
    if (sameBots && JSON.stringify(ui.flows) === JSON.stringify(flows)) {
      pendingSync = null;
      return;
    }
    pendingSync = {bots: snapshot.bots, flows};
    if (!ui.busy) render();
  }

  function reconcile() {
    const {flows} = pendingSync;
    const priorBots = bots;
    bots = pendingSync.bots;
    pendingSync = null;
    const id = ui.draft?.id ?? ui.prompt?.flowId;
    const previous = ui.flows.find((f) => f.id === id);
    const latest = flows.find((f) => f.id === id);
    const changed = previous && JSON.stringify(previous) !== JSON.stringify(latest);
    ui.flows = flows;
    reconcileStashes(changed && ui.prompt?.mode === 'list' ? id : null);
    if (changed) {
      if (ui.dirty && ui.draft) {
        preserveConflictingDraft(latest);
      } else {
        const { runInput, repairBotId } = ui.draft ?? {};
        ui.draft = latest ? draftFromFlow(latest) : null;
        if (ui.draft && repairBotId) ui.draft.repairBotId = repairBotId;
        if (ui.draft && runInput) ui.draft.runInput = runInput;
        ui.view = latest ? 'editor' : 'list';
        const changes = latest?.nodes.flatMap((step,i) => {
          const old = previous.nodes.find(node => node.id === step.id);
          if (!old || old.botId === step.botId) return [];
          const recipients = [...priorBots, ...bots];
          const from = recipientName(recipients, priorBots.find(bot => bot.id === old.botId));
          return [`Step ${i+1}: ${from} → ${recipientName(recipients, botFor(step.botId))}`];
        });
        const detail = changes?.length ? `Workflow changed. ${changes.join(' · ')}` : 'Workflow changed';
        ui.notice = {kind: 'info', review: !!latest && !repairBotId, text: !latest ? 'This workflow was removed.' :
          repairBotId ? `${detail}.` : `${detail}. Review the steps before running.`};
      }
    }
    const missing = ui.draft && clearMissingBots(ui.draft);
    if (missing) {
      ui.dirty = true;
      ui.notice = {kind:'error', text:'A bot was removed. Assign its steps to another bot.'};
    }
    if ((changed || missing) && ui.prompt) {
      if (ui.draft && (!changed || latest)) ui.draft.runInput = ui.prompt.text;
      ui.prompt = null;
    }
    ui.confirmDelete = null;
    if (ui.prompt) return () => focusTestId('run-input');
    if (missing) return () => focusNodeControl(ui.draft.nodes.find(n=>!n.botId).id, 'node-bot');
    if (repairComplete()) return () => focusTestId('review-deletion');
    if (blockedStep()) return () => focusNodeControl(blockedStep().id, 'node-bot');
    if (changed) return () => focusTestId(latest ? 'flow-name' : 'new-flow');
  }

  function dropStash(draftId) {
    draftStore.delete(keyFor(draftId));
  }

  function botFor(id) {
    const key = id == null ? '' : String(id);
    const listed = bots.find((b) => String(b.id) === key);
    if (listed) return listed;
    if (bot && String(bot.id) === key) return bot;
    return { id: key, name: key || 'Unassigned', color: '#8e8e96' };
  }

  function botOptions() {
    const list = [...bots];
    if (bot && bot.id != null && !list.some((b) => String(b.id) === String(bot.id))) list.unshift(bot);
    return list;
  }

  function defaultBotId() {
    if (bot && bot.id != null) return String(bot.id);
    const first = bots[0];
    return first && first.id != null ? String(first.id) : '';
  }

  function avatarNode(botObj, size) {
    const wrap = el('span', { class: 'mg-avatar', 'aria-hidden': 'true' });
    let sticker = null;
    if (typeof avatar === 'function') {
      try {
        sticker = avatar(botObj, size);
      } catch {
        sticker = null;
      }
    }
    if (sticker && sticker.nodeType === 1) {
      wrap.append(sticker);
    } else {
      const name = String(botObj?.name || botObj?.id || '?').trim();
      wrap.append(el('span', { class: 'mg-avatar-fallback', text: (name[0] || '?').toUpperCase() }));
    }
    return wrap;
  }

  function freshStepId() {
    const used = new Set((ui.draft?.nodes ?? []).map((n) => n.id));
    for (;;) {
      const random = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
      const id = `n-${random}`;
      if (!used.has(id)) return id;
    }
  }

  function syncNotice() {
    if (!noticeHost) return;
    noticeHost.replaceChildren();
    if (!ui.notice) return;
    noticeHost.append(
      el('div', {
        class: `mg-notice mg-notice--${ui.notice.kind}`,
        role: ui.notice.kind === 'error' ? 'alert' : 'status',
        'data-testid': 'graph-notice',
        text: ui.notice.text,
      }),
    );
  }

  function setNotice(kind, text) {
    ui.notice = kind ? { kind, text } : null;
    syncNotice();
  }

  function markEdited() {
    if (!ui.dirty) {
      ui.dirty = true;
      const save = dialog.querySelector('[data-testid="save-flow"]');
      save.textContent = 'Save';
      save.disabled = !!blockedStep();
      const runLabel = dialog.querySelector('[data-testid="run-flow"] span');
      if (runLabel) runLabel.textContent = 'Save and run';
    }
    if (!ui.notice) return;
    ui.notice = null;
    syncNotice();
  }

  function syncPromptError() {
    if (!promptNoticeEl) return;
    promptNoticeEl.replaceChildren();
    const message = ui.prompt?.error;
    if (!message) return;
    promptNoticeEl.append(
      el('p', { class: 'mg-prompt-error', role: 'alert', 'data-testid': 'run-error', text: message }),
    );
  }

  function focusTestId(testId, index = 0) {
    const all = [...dialog.querySelectorAll(`[data-testid="${testId}"]`)];
    const target = index === 'last' ? all[all.length - 1] : all[index];
    if (target && !target.disabled && typeof target.focus === 'function') target.focus();
    return target ?? null;
  }

  function focusNodeControl(nodeId, testId, options) {
    const host = nodeEls.get(String(nodeId));
    const target = host ? host.querySelector(`[data-testid="${testId}"]`) : null;
    const receiver = target && !target.disabled ? target : host;
    if (receiver && typeof receiver.focus === 'function') receiver.focus(options);
  }

  function rowElement(flowId) {
    return [...dialog.querySelectorAll('[data-testid="flow-item"]')]
      .find((row) => row.getAttribute('data-flow-id') === String(flowId)) ?? null;
  }

  function focusRowButton(flowId, testId) {
    const button = rowElement(flowId)?.querySelector(`[data-testid="${testId}"]`);
    if (button && !button.disabled) {
      button.focus();
      return true;
    }
    return false;
  }

  function recordSave(draft, payload, result) {
    const id = result?.id != null ? String(result.id) : draft.id;
    if (id == null) throw new Error('The service did not return a workflow id.');
    draft.id = id;
    draft.revision = result?.revision;
    delete draft.copyKey;
    const record = savedFlow({ ...payload, id, revision: draft.revision });
    const index = ui.flows.findIndex((flow) => flow.id === id);
    if (index >= 0) ui.flows[index] = record;
    else ui.flows.push(record);
    ui.dirty = false;
    return id;
  }

  function showValidationError(error) {
    setNotice('error', error.message);
    if (error.field === 'name') focusTestId('flow-name');
    else if (error.field === 'nodes') focusTestId('add-node');
    else if (error.nodeId != null) {
      focusNodeControl(error.nodeId, error.field === 'bot' ? 'node-bot' : 'node-task');
    }
  }

  function startNewFlow(copyKey = null) {
    const stashed = takeStash(copyKey);
    const botId = defaultBotId();
    ui.draft = stashed?.draft ?? {
      id: null,
      botId: bot && bot.id != null ? String(bot.id) : botId,
      name: '',
      nodes: [newNode({ id: freshStepId(), botId })],
    };
    ui.view = 'editor';
    ui.dirty = Boolean(stashed);
    ui.notice = stashed ? { kind: 'info', text: copyKey ? 'Review these edits before saving a separate copy.' : 'Restored unsaved changes.' } : null;
    ui.confirmDelete = null;
    ui.prompt = null;
    render();
    focusTestId('flow-name');
  }

  function startEditFlow(flowId, repairBotId) {
    const flow = ui.flows.find((f) => String(f.id) === String(flowId));
    if (!flow) return;
    const prior = draftStore.get(keyFor(flowId));
    const stashed = !repairBotId || prior?.draft.repairBotId === repairBotId ? takeStash(flowId) : null;
    ui.draft = stashed?.draft ?? draftFromFlow(flow);
    if (repairBotId) ui.draft.repairBotId = repairBotId;
    ui.view = 'editor';
    ui.dirty = !!stashed?.dirty;
    ui.notice = stashed ? { kind: 'info', text: 'Restored unsaved changes.' } : null;
    if (stashed && JSON.stringify(stashed.original) !== JSON.stringify(flow)) {
      if (ui.dirty) preserveConflictingDraft(flow);
      else {
        ui.draft = {...draftFromFlow(flow), runInput: ui.draft.runInput};
        ui.notice = {kind: 'info', review: true, text: 'Workflow changed. Review the steps before running.'};
      }
    }
    ui.confirmDelete = null;
    ui.prompt = null;
    render();
    const blocked = blockedStep();
    if (blocked) focusNodeControl(blocked.id,'node-bot');
    else if (repairComplete()) focusTestId('review-deletion');
    else if (repairing()) focusTestId('save-flow');
    else focusTestId('flow-name');
  }

  function repairing() {
    return !!ui.draft?.repairBotId;
  }

  function returnsToReview(draft) {
    return draft.repairBotId && draft.repairBotId === reassignBotId && draft.id === initialFlowId;
  }

  function needsReassignment(node) {
    const saved = ui.flows.find(flow => flow.id === ui.draft.id);
    return saved?.nodes.some(step => step.id === node.id && step.botId === ui.draft.repairBotId);
  }

  function blockedStep() {
    return repairing() && ui.draft.nodes.find(node => node.botId === ui.draft.repairBotId);
  }

  function repairComplete() {
    return repairing() && returnsToReview(ui.draft) && !ui.dirty && !blockedStep();
  }

  function backToList(deleteId = null) {
    if (ui.busy) return;
    const kept = Boolean(ui.draft && (ui.dirty || ui.draft.runInput));
    if (kept) stashDraft();
    const copy = ui.draft?.copyKey;
    const draftId = ui.draft?.id;
    ui.view = 'list';
    ui.draft = null;
    ui.dirty = false;
    ui.prompt = null;
    ui.notice = kept
      ? {
          kind: 'info',
          draftId,
          text: copy ? 'Unsaved copy kept. Resume it below.' : !draftId
            ? 'Unsaved draft kept. New workflow will resume it.'
            : 'Unsaved draft kept. Edit will resume it.',
        }
      : null;
    ui.confirmDelete = deleteId;
    render();
    focusTestId(deleteId ? 'cancel-delete' : 'new-flow');
  }

  function handleAddNode(event) {
    if (ui.busy || !ui.draft) return;
    const id = freshStepId();
    ui.draft.nodes = addNode(ui.draft.nodes, { id, botId: defaultBotId() });
    ui.dirty = true;
    ui.notice = null;
    render();
    focusNodeControl(id, 'node-task', { preventScroll: true });
    const smooth = event.detail && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    nodeEls.get(id).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: smooth ? 'smooth' : 'instant' });
  }

  function handleRemoveNode(nodeId) {
    if (ui.busy || !ui.draft) return;
    const index = ui.draft.nodes.findIndex((n) => String(n.id) === String(nodeId));
    ui.draft.nodes = removeNode(ui.draft.nodes, nodeId);
    ui.dirty = true;
    ui.notice = null;
    render();
    const remaining = ui.draft.nodes;
    if (!remaining.length) {
      focusTestId('add-node');
      return;
    }
    const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
    focusNodeControl(next.id, 'node-task');
  }

  function handleAddDependency(nodeId, depId) {
    if (ui.busy || !ui.draft) return;
    const select = nodeEls.get(String(nodeId))?.querySelector('[data-testid="add-dependency"]') ?? null;
    if (!depId) return;
    const result = addDependency(ui.draft.nodes, nodeId, depId);
    if (result.error) {
      if (select) select.value = '';
      if (result.error === 'cycle') {
        setNotice('error', 'That dependency would create a cycle. Steps cannot depend on themselves, directly or through other steps.');
      } else {
        setNotice('error', 'That dependency is not available.');
      }
      if (select && !select.disabled) select.focus();
      return;
    }
    ui.draft.nodes = result.nodes;
    ui.dirty = true;
    ui.notice = null;
    render();
    focusNodeControl(nodeId, 'add-dependency');
  }

  function handleRemoveDependency(nodeId, depId, index) {
    if (ui.busy || !ui.draft) return;
    ui.draft.nodes = removeDependency(ui.draft.nodes, nodeId, depId, index);
    ui.dirty = true;
    ui.notice = null;
    render();
    focusNodeControl(nodeId, 'add-dependency');
  }

  async function saveFlow() {
    if (ui.busy || !ui.draft) return;
    if (blockedStep()) return;
    const errors = validateDraft(ui.draft);
    if (errors.length) {
      showValidationError(errors[0]);
      return;
    }
    const draft = ui.draft;
    ui.busy = 'save';
    ui.notice = null;
    render();
    try {
      const payload = repairing()
        ? toReassignmentPayload(ui.flows.find((flow) => flow.id === draft.id), draft, draft.repairBotId)
        : toFlowPayload(draft);
      const result = await post('/api/flow', payload);
      if (closed) return;
      const id = recordSave(draft, payload, result);
      ui.busy = null;
      stashDraft();
      ui.view = 'list';
      ui.draft = null;
      ui.prompt = null;
      ui.confirmDelete = null;
      if (returnsToReview(draft)) {
        close();
        onRepaired?.();
        return;
      }
      ui.notice = { kind: 'info', text: 'Workflow saved.' };
      render();
      if (!focusRowButton(draft.id, 'edit-flow')) focusTestId('new-flow');
    } catch (err) {
      ui.busy = null;
      ui.notice = { kind: 'error', text: errorMessage(err, 'Could not save the workflow.') };
      render();
      focusTestId('save-flow');
    }
  }

  async function deleteFlow(flow) {
    const flowId = flow.id;
    if (closed || ui.busy || ui.confirmDelete !== flowId || !ui.flows.includes(flow)) return;
    ui.busy = 'delete';
    render();
    try {
      await post('/api/remove', { kind: 'flow', id: flowId, expectedRevision: flow.revision ?? '' });
    } catch (err) {
      ui.busy = null;
      ui.confirmDelete = null;
      ui.notice = { kind: 'error', text: errorMessage(err, 'Could not delete the workflow.') };
      render();
      if (!focusRowButton(flowId, 'edit-flow')) focusTestId('new-flow');
      return;
    }
    ui.busy = null;
    ui.confirmDelete = null;
    dropStash(flowId);
    ui.flows = ui.flows.filter((f) => String(f.id) !== String(flowId));
    ui.notice = { kind: 'info', text: `Deleted "${flow.name}".` };
    render();
    focusTestId('new-flow');
  }

  function requestRun() {
    if (ui.busy || !ui.draft || ui.draft.copyKey || repairing()) return;
    const errors = validateDraft(ui.draft);
    if (errors.length) {
      showValidationError(errors[0]);
      return;
    }
    ui.prompt = { mode: 'editor', flowId: ui.draft.id, name: ui.draft.name.trim(), text: ui.draft.runInput ?? '', error: null };
    delete ui.draft.runInput;
    ui.notice = null;
    render();
    focusTestId('run-input');
  }

  function openListRun(flow) {
    if (ui.busy) return;
    const prior = draftStore.get(keyFor(flow.id));
    const text = prior && !prior.dirty ? prior.draft.runInput : '';
    if (text) {
      if (JSON.stringify(prior.original) !== JSON.stringify(flow)) return startEditFlow(flow.id);
      dropStash(flow.id);
    }
    ui.prompt = { mode: 'list', flowId: String(flow.id), name: flow.name || '', text, error: null };
    ui.notice = null;
    render();
    focusTestId('run-input');
  }

  function closePrompt() {
    if (!ui.prompt) return;
    const previous = ui.prompt;
    ui.prompt = null;
    render();
    if (ui.view === 'list' && previous.mode === 'list') {
      if (!focusRowButton(previous.flowId, 'run-flow')) focusTestId('new-flow');
    } else {
      focusTestId('run-flow');
    }
  }

  async function confirmRun() {
    if (ui.busy || !ui.prompt) return;
    const prompt = ui.prompt;
    const text = prompt.text;
    if (!trimCommand(text)) {
      prompt.error = 'Describe what the workflow should work on.';
      syncPromptError();
      focusTestId('run-input');
      return;
    }

    let flowId = prompt.flowId;
    if (prompt.mode === 'editor') {
      const draft = ui.draft;
      if (ui.dirty || !draft.id) {
        const errors = validateDraft(draft);
        if (errors.length) {
          ui.prompt = null;
          render();
          showValidationError(errors[0]);
          return;
        }
        ui.busy = 'run';
        prompt.error = null;
        render();
        try {
          const payload = toFlowPayload(draft);
          const result = await post('/api/flow', payload);
          if (closed) return;
          flowId = recordSave(draft, payload, result);
        } catch (err) {
          ui.busy = null;
          prompt.error = errorMessage(err, 'Could not save the workflow.');
          render();
          focusTestId('run-input');
          return;
        }
      } else {
        flowId = draft.id;
      }
    }

    ui.busy = 'run';
    render();
    try {
      const selected = ui.flows.find((f) => f.id === flowId);
      await run(String(flowId), text, selected.nodes);
    } catch (err) {
      ui.busy = null;
      prompt.error = errorMessage(err, 'Could not start the workflow.');
      render();
      focusTestId('run-input');
      return;
    }
    close();
  }

  function buildBotSelect(node, stepNo, busy) {
    const select = el('select', {
      class: 'mg-bot-picker',
      'data-testid': 'node-bot',
      'data-node-id': node.id,
      'aria-label': `Bot for step ${stepNo}`,
      disabled: busy || (repairing() && !needsReassignment(node)),
      on: {
        change: (event) => {
          node.botId = event.target.value;
          ui.dirty = !repairing() || ui.draft.nodes.some(step =>
            needsReassignment(step) && step.botId !== ui.draft.repairBotId);
          ui.notice = null;
          render();
          focusNodeControl(node.id, 'node-bot');
        },
      },
    });
    const options = botOptions().map((b) => ({
      value: b.id == null ? '' : String(b.id),
      label: b.name ? recipientName(bots, b) : b.id == null ? 'Unassigned' : String(b.id),
    }));
    if (!options.length) options.push({ value: '', label: 'No bots' });
    if (!options.some((o) => o.value === node.botId)) {
      options.push({ value: node.botId, label: node.botId || 'Unassigned' });
    }
    for (const option of options) select.append(el('option', { value: option.value, text: option.label }));
    select.value = node.botId;
    select.title = options.find(option => option.value === node.botId)?.label ?? '';
    return el('span', { class: 'mg-select mg-select--bot' },
      el('span', { 'aria-hidden': 'true', text: select.title }), select);
  }

  function buildDependencyChips(node, busy) {
    const stepIndex = new Map(ui.draft.nodes.map((n, i) => [n.id, i]));
    const stepNo = stepIndex.get(node.id) + 1;
    if (!node.after.length) {
      return el('span', { class: 'mg-deps-none', text: 'Starts immediately' });
    }
    return node.after.map((depId, index) => {
      const depIndex = stepIndex.get(depId);
      const label = depIndex == null ? 'Missing step' : `Step ${depIndex + 1}`;
      return el('span', { class: 'mg-chip' },
        el('span', { class: 'mg-chip-label', text: label }),
        !repairing() && el('button', {
          class: 'mg-chip-x',
          type: 'button',
          'data-testid': 'remove-dependency',
          'data-node-id': node.id,
          'data-dep-id': depId,
          'aria-label': `Remove dependency on ${label.toLowerCase()} from step ${stepNo}`,
          disabled: busy,
          on: { click: () => handleRemoveDependency(node.id, depId, index) },
        }, icon('close', 11)),
      );
    });
  }

  function buildDepSelect(node, stepNo, busy) {
    const stepIndex = new Map(ui.draft.nodes.map((n, i) => [n.id, i]));
    const candidates = ui.draft.nodes.filter(n => !node.after.includes(n.id) && !wouldCreateCycle(ui.draft.nodes,node.id,n.id));
    if (!candidates.length) return null;
    const select = el('select', {
      class: 'mg-select mg-select--dep',
      'data-testid': 'add-dependency',
      'data-node-id': node.id,
      'aria-label': `Add dependency to step ${stepNo}`,
      disabled: busy,
      on: { change: (event) => handleAddDependency(node.id, event.target.value) },
    });
    select.append(el('option', {
      value: '',
      text: 'Add prerequisite…',
    }));
    for (const candidate of candidates) {
      select.append(el('option', {
        value: candidate.id,
        text: `Step ${stepIndex.get(candidate.id) + 1}`,
      }));
    }
    select.value = '';
    return select;
  }

  function buildNodeCard(node, index, busy) {
    const stepNo = index + 1;
    const taskId = `${uid}-task-${index}`;
    const card = el('article', {
      class: 'mg-node',
      'data-testid': 'node',
      'data-node-id': node.id,
      'aria-label': `Step ${stepNo}`,
      tabindex: '-1',
    },
      el('div', { class: 'mg-node-head' },
        el('span', { class: 'mg-node-index', 'aria-hidden': 'true', text: String(stepNo).padStart(2, '0') }),
        el('span', { class: 'mg-node-bot' },
          avatarNode(botFor(node.botId), 20),
          buildBotSelect(node, stepNo, busy),
        ),
        !repairing() && el('button', {
          class: 'mg-icon-btn mg-icon-btn--sm',
          type: 'button',
          'data-testid': 'remove-node',
          'data-node-id': node.id,
          'aria-label': `Remove step ${stepNo}`,
          disabled: busy,
          on: { click: () => handleRemoveNode(node.id) },
        }, icon('trash', 15)),
      ),
      el('label', { class: 'mg-sr-only', for: taskId, text: `Task for step ${stepNo}` }),
      el('textarea', {
        class: 'mg-textarea',
        id: taskId,
        rows: 3,
        'data-testid': 'node-task',
        'data-node-id': node.id,
        placeholder: 'What should this step do?',
        value: node.text,
        disabled: busy || repairing(),
        on: {
          input: (event) => {
            node.text = event.target.value;
            markEdited();
          },
        },
      }),
      (!repairing() || node.after.length > 0) && el('div', { class: 'mg-deps' },
        node.after.length > 0 && el('span', { class: 'mg-deps-label', text: 'After' }),
        el('div', { class: 'mg-chips' }, buildDependencyChips(node, busy)),
        !repairing() && buildDepSelect(node, stepNo, busy),
      ),
    );
    card.style.setProperty('--mg-bot-color', botFor(node.botId).color || '#c9c9d0');
    card.style.width = `${NODE_W}px`;
    return card;
  }

  function relayout() {
    if (!ui.draft || !canvasEl || !stageEl || !nodeEls.size) return;
    const available = canvasEl.clientWidth && canvasEl.clientWidth - 2 * parseFloat(getComputedStyle(canvasEl).paddingLeft);
    const compact = available && available < 2 * NODE_W + GAP_X ? Math.min(available, 420) : 0;
    stageEl.className = compact ? 'mg-stage mg-stack' : 'mg-stage';
    const nodes = ui.draft.nodes;
    const heights = {};
    for (const [id, card] of nodeEls) {
      const height = Number(card.offsetHeight);
      if (height > 0) heights[id] = height;
    }
    const layout = layoutGraph(nodes, heights, compact);
    for (const [id, card] of nodeEls) {
      const position = layout.positions[id];
      if (!position) continue;
      card.style.left = `${position.x}px`;
      card.style.top = `${position.y}px`;
      card.style.width = `${position.w}px`;
    }
    stageEl.style.width = `${layout.width}px`;
    stageEl.style.height = `${layout.height}px`;
    if (!svgEl) return;
    svgEl.setAttribute('width', String(layout.width));
    svgEl.setAttribute('height', String(layout.height));
    svgEl.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
    for (const child of [...svgEl.children]) {
      if (child.localName !== 'defs') child.remove();
    }
    for (const edge of layout.edges) {
      nodeEls.get(edge.from).setAttribute('data-output', '');
      nodeEls.get(edge.to).setAttribute('data-input', '');
      svgEl.append(svgNode('path', {
        class: 'mg-edge',
        d: edge.path,
        'data-from': edge.from,
        'data-to': edge.to,
        'marker-end': `url(#${uid}-arrow)`,
      }));
    }
  }

  function panCanvas(event) {
    if (event.pointerType === 'touch' || event.button || event.target.closest('.mg-node')) return;
    const canvas = event.currentTarget;
    const x = canvas.scrollLeft + event.clientX;
    const y = canvas.scrollTop + event.clientY;
    canvas.setPointerCapture(event.pointerId);
    canvas.onpointermove = move => {
      if (move.pointerId === event.pointerId) canvas.scrollTo(x - move.clientX, y - move.clientY);
    };
    canvas.onlostpointercapture = () => canvas.onpointermove = null;
  }

  function renderEditor() {
    const draft = ui.draft;
    const busy = Boolean(ui.busy);
    const saved = Boolean(draft.id && !ui.dirty && !validateDraft(draft).length);
    const previousCanvas = canvasEl;
    const scroll = previousCanvas
      ? { left: previousCanvas.scrollLeft, top: previousCanvas.scrollTop }
      : { left: 0, top: 0 };
    const titleId = `${uid}-title`;
    const steps = draft.nodes.length;
    const offer = el('input', {
      type: 'checkbox',
      'data-testid': 'flow-investigate',
      disabled: busy,
      on: {
        change: () => {
          draft.investigate = offer.checked;
          markEdited();
        },
      },
    });
    offer.checked = draft.investigate === true;

    const header = el('header', { class: 'mg-head mg-head--editor' },
      el('h2', { class: 'mg-sr-only', id: titleId, text: repairing() ? 'Reassign steps' : 'Edit workflow' }),
      el('button', {
        class: 'mg-icon-btn',
        type: 'button',
        'data-testid': 'back-to-list',
        'aria-label': 'Back to workflows',
        disabled: busy,
        on: { click: () => backToList() },
      }, icon('back')),
      el('input', {
        class: 'mg-name-input',
        id: `${uid}-flow-name`,
        type: 'text',
        'data-testid': 'flow-name',
        'aria-label': 'Workflow name',
        placeholder: 'Workflow name',
        maxlength: 80,
        autocomplete: 'off',
        spellcheck: 'false',
        value: draft.name,
        disabled: busy || repairing(),
        on: {
          input: (event) => {
            draft.name = event.target.value;
            markEdited();
          },
        },
      }),
      el('div', { class: 'mg-head-actions' },
        !repairing() && draft.id && el('button', {
          class: 'mg-btn mg-btn--sm mg-delete-flow', type: 'button', title: 'Delete workflow', 'aria-label': 'Delete workflow',
          'data-testid': 'delete-flow', disabled: busy, on: { click: () => backToList(draft.id) },
        }, icon('trash', 16), el('span', { text: 'Delete workflow' })),
        repairComplete() ? el('button', {
          class: 'mg-btn mg-btn--sm mg-btn--primary', type: 'button', 'data-testid': 'review-deletion',
          on: { click: () => {
            if (closed || ui.busy || !repairComplete()) return;
            close();
            onRepaired?.();
          } },
        }, 'Review deletion') : el('button', {
          class: repairing() ? 'mg-btn mg-btn--sm mg-btn--primary' : 'mg-btn mg-btn--sm',
          type: 'button',
          'data-testid': 'save-flow',
          disabled: busy || saved || !!blockedStep(),
          on: { click: () => saveFlow() },
        }, ui.busy === 'save' ? 'Saving…' : draft.copyKey ? 'Save copy' : saved && !repairing() ? 'Saved' : 'Save'),
        !repairing() && el('button', {
          class: 'mg-btn mg-btn--sm mg-btn--primary',
          type: 'button',
          'data-testid': 'run-flow',
          disabled: busy || !!draft.copyKey,
          on: { click: () => requestRun() },
        }, !ui.notice?.review && icon('play', 14), el('span', {
          text: ui.busy === 'run' ? 'Starting…' : ui.notice?.review ? 'Review changes' : saved || draft.copyKey ? 'Run' : 'Save and run',
        })),
      ),
      !repairing() && el('p', { class: 'mg-editor-meta' },
        el('span', { class: 'mg-count', text: `${steps} ${steps === 1 ? 'step' : 'steps'}` }),
        el('span', { class: 'mg-hint', text: steps === 1 ? 'Add a step to use this result.' : 'Arrows pass results between steps.' }),
      ),
      !repairing() && el('button', {
        class: 'mg-btn mg-btn--sm',
        type: 'button',
        'data-testid': 'add-node',
        disabled: busy,
        on: { click: handleAddNode },
      }, icon('plus', 14), el('span', { text: 'Add step' })),
      repairing() ? el('p', { class:'mg-repair', role:'status',
        text:repairComplete() ? 'These steps were reassigned. You can return to review without saving.'
          : blockedStep()
          ? `Reassign ${recipientName(bots, botFor(draft.repairBotId))}’s steps before deleting the bot. ${returnsToReview(draft) ? 'Save to review deletion. ' : ''}This won’t run the workflow.`
          : returnsToReview(draft) ? 'Save to return to the deletion confirmation. This won’t run the workflow.'
          : 'Save changes only the reassigned steps. This won’t run the workflow.' }) :
      el('details', { class: 'mg-editor-options', ...(draft.investigate && {open:true}) },
        el('summary', {tabindex:0, text:'Advanced options'}),
        el('label', { class: 'mg-offer' }, offer, 'Offer for build comparisons')),
    );

    const canvas = el('div', { class: 'mg-canvas', on: { pointerdown: panCanvas } });
    if (!steps) {
      canvas.append(
        el('div', { class: 'mg-empty mg-empty--canvas' },
          el('h3', { class: 'mg-empty-title', text: 'No steps yet' }),
          el('p', { class: 'mg-empty-copy', text: 'Add a step to start building this workflow.' }),
        ),
      );
      dialog.replaceChildren(header, noticeHost, canvas);
      canvasEl = canvas;
      stageEl = null;
      svgEl = null;
      nodeEls = new Map();
      trapRoot = dialog;
      return;
    }

    const stage = el('div', { class: 'mg-stage' });
    const svg = svgNode('svg', { class: 'mg-edges', 'aria-hidden': 'true', focusable: 'false' });
    const defs = svgNode('defs');
    const marker = svgNode('marker', {
      id: `${uid}-arrow`,
      viewBox: '0 0 10 10',
      refX: '17',
      refY: '5',
      markerWidth: '7',
      markerHeight: '7',
      orient: 'auto',
    });
    marker.append(svgNode('path', { d: 'M0 0.5 L9.5 5 L0 9.5 z', class: 'mg-edge-arrow' }));
    defs.append(marker);
    svg.append(defs);
    stage.append(svg);

    const map = new Map();
    draft.nodes.forEach((node, index) => {
      const card = buildNodeCard(node, index, busy);
      map.set(String(node.id), card);
      stage.append(card);
      resize?.observe(card);
    });
    function highlightEdges() {
      for (const path of svg.querySelectorAll('.mg-edge')) {
        const connected = [path.dataset.from, path.dataset.to].some(id => map.get(id).matches(':hover, :focus-within'));
        path.classList.toggle('mg-edge--active', connected);
      }
    }
    for (const type of ['pointerover', 'pointerout', 'focusin', 'focusout']) stage.addEventListener(type, highlightEdges);
    canvas.append(stage);
    dialog.replaceChildren(header, noticeHost, canvas);
    canvasEl = canvas;
    stageEl = stage;
    svgEl = svg;
    nodeEls = map;
    trapRoot = dialog;
    relayout();
    resize?.observe(canvas);
    if (scroll.left || scroll.top) {
      canvas.scrollLeft = scroll.left;
      canvas.scrollTop = scroll.top;
    }
  }

  function renderList() {
    const busy = Boolean(ui.busy);
    const titleId = `${uid}-title`;
    const header = el('header', { class: 'mg-head' },
      el('div', { class: 'mg-head-text' },
        el('p', { class: 'mg-kicker', text: 'Bot workflows' }),
        el('h2', { class: 'mg-title', id: titleId, text: 'Workflows' }),
        el('p', {
          class: 'mg-sub',
          text: `Draft a chain of steps for ${bot?.name || 'this bot'}. Each step can use its own bot.`,
        }),
      ),
      el('div', { class: 'mg-head-actions' },
        el('button', {
          class: 'mg-btn mg-btn--primary',
          type: 'button',
          'data-testid': 'new-flow',
          disabled: busy,
          on: { click: () => startNewFlow() },
        }, icon('plus'), el('span', { text: 'New workflow' })),
        el('button', {
          class: 'mg-icon-btn',
          type: 'button',
          'data-testid': 'close-graph',
          'aria-label': 'Close workflows',
          on: { click: () => close() },
        }, icon('close')),
      ),
    );

    const copies = [...draftStore.values()].map(entry=>entry.draft)
      .filter(draft=>draft.copyKey && draft.botId === ownerId);
    if (!ui.flows.length && !copies.length) {
      dialog.replaceChildren(header, noticeHost,
        el('div', { class: 'mg-empty' },
          emptyIllustration(),
          el('h3', { class: 'mg-empty-title', text: 'No workflows yet' }),
          el('p', {
            class: 'mg-empty-copy',
            text: 'Build a chain of steps once, then run it with any input. Results come back in chat.',
          }),
        ),
      );
      trapRoot = dialog;
      return;
    }

    const list = el('ul', { class: 'mg-list', 'aria-label': 'Saved workflows' });
    for (const draft of copies) {
      list.append(el('li', {class:'mg-row'},
        el('div', {class:'mg-row-main'},
          el('p', {class:'mg-row-name',text:draft.name || 'Untitled workflow'}),
          el('p', {class:'mg-row-meta',text:'Unsaved copy'})),
        el('button', {class:'mg-btn mg-btn--sm',type:'button','data-testid':'resume-copy',
          disabled:busy,on:{click:()=>startNewFlow(draft.copyKey)}}, 'Resume')));
    }
    for (const flow of ui.flows) {
      const id = String(flow.id);
      const name = flow.name || 'Untitled workflow';
      if (ui.confirmDelete != null && String(ui.confirmDelete) === id) {
        list.append(
          el('li', { class: 'mg-row mg-row--confirm', 'data-testid': 'flow-item', 'data-flow-id': id },
            el('div', { class: 'mg-row-main' },
              el('p', { class: 'mg-row-name', text: `Delete "${flow.name}"?` }),
              el('p', { class: 'mg-row-meta', text: draftStore.has(keyFor(id))
                ? 'This removes the saved workflow and your unsaved changes.' : 'This removes the workflow for every chat.' }),
            ),
            el('div', { class: 'mg-row-actions' },
              el('button', {
                class: 'mg-btn mg-btn--sm',
                type: 'button',
                'data-testid': 'cancel-delete',
                disabled: busy,
                on: {
                  click: () => {
                    ui.confirmDelete = null;
                    render();
                    focusRowButton(id, 'delete-flow');
                  },
                },
              }, 'Cancel'),
              el('button', {
                class: 'mg-btn mg-btn--sm mg-btn--primary',
                type: 'button',
                'data-testid': 'confirm-delete-flow',
                disabled: busy,
                on: { click: () => deleteFlow(flow) },
              }, busy === 'delete' ? 'Deleting…' : 'Delete workflow'),
            ),
          ),
        );
        continue;
      }

      const botIds = [...new Set(flow.nodes.map((n) => n.botId).filter((value) => value !== ''))];
      const botNames = botIds.map(value => recipientName(bots, botFor(value)));
      const stepCount = flow.nodes.length;
      const meta = `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}${botNames.length ? ` · ${botNames.slice(0, 3).join(', ')}` : ''}`;
      const hasDraft = draftStore.has(keyFor(id));
      const cluster = el('span', { class: 'mg-avatars', 'aria-hidden': 'true' },
        botIds.slice(0, 3).map((value) => avatarNode(botFor(value), 22)),
      );
      if (!botIds.length) cluster.append(el('span', { class: 'mg-avatar mg-avatar--placeholder' }));

      list.append(
        el('li', { class: 'mg-row', 'data-testid': 'flow-item', 'data-flow-id': id },
          cluster,
          el('div', { class: 'mg-row-main' },
            el('div', { class: 'mg-row-title' },
              el('p', { class: 'mg-row-name', text: name }),
              hasDraft ? el('span', { class: 'mg-row-flag', text: 'Draft' }) : null,
            ),
            el('p', { class: 'mg-row-meta', text: meta }),
          ),
          el('div', { class: 'mg-row-actions' },
            el('button', {
              class: 'mg-btn mg-btn--sm mg-btn--primary',
              type: 'button',
              'data-testid': 'run-flow',
              'data-flow-id': id,
              'aria-label': `Run ${name}`,
              disabled: busy,
              on: { click: () => openListRun(flow) },
            }, 'Run'),
            el('button', {
              class: 'mg-btn mg-btn--sm',
              type: 'button',
              'data-testid': 'edit-flow',
              'data-flow-id': id,
              'aria-label': `Edit ${name}`,
              disabled: busy,
              on: { click: () => startEditFlow(id) },
            }, 'Edit'),
            el('button', {
              class: 'mg-btn mg-btn--sm mg-btn--ghost',
              type: 'button',
              'data-testid': 'delete-flow',
              'data-flow-id': id,
              'aria-label': `Delete ${name}`,
              disabled: busy,
              on: {
                click: () => {
                  ui.confirmDelete = id;
                  ui.notice = null;
                  render();
                  focusTestId('cancel-delete');
                },
              },
            }, 'Delete'),
          ),
        ),
      );
    }
    dialog.replaceChildren(header, noticeHost, list);
    trapRoot = dialog;
  }

  function renderPrompt() {
    const prompt = ui.prompt;
    if (!prompt) return;
    const saves = prompt.mode === 'editor' && (ui.dirty || !ui.draft.id);
    const flow = prompt.mode === 'editor' ? ui.draft : ui.flows.find(item => item.id === prompt.flowId);
    const stepLabels = new Map(flow.nodes.map((node, i) => [node.id, `Step ${i + 1}`]));
    const busy = ui.busy === 'run';
    const titleId = `${uid}-prompt-title`;
    const inputId = `${uid}-run-input`;
    promptNoticeEl = el('div', { class: 'mg-prompt-notice' });
    promptEl = el('div', {
      class: 'mg-prompt',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      'data-testid': 'run-dialog',
    },
      el('p', { class: 'mg-kicker', text: 'Run workflow' }),
      el('h3', {
        class: 'mg-prompt-title',
        id: titleId,
        text: `Run ${prompt.name.trim() || 'this workflow'}`,
      }),
      flow && el('div', { class: 'mg-prompt-steps' },
        el('strong', {text: 'Input recipients'}),
        flow.nodes.map((node, i) => {
          const dependencies = node.after.map(id => stepLabels.get(id) ?? 'Missing step');
          const order = dependencies.length ? `after ${dependencies.join(', ')}` : 'starts with input';
          return el('p', {}, `Step ${i + 1} · ${recipientName(bots, botFor(node.botId))} · `, el('span', {text: order}));
        })),
      el('p', {
        class: 'mg-prompt-sub',
        text: `${saves ? 'This saves your changes first. ' : ''}${flow.nodes.length > 1 ? 'All steps get your input. Connected steps also get earlier results. ' : ''}Results come back in chat.`,
      }),
      el('label', { class: 'mg-label', for: inputId, text: 'Input' }),
      el('textarea', {
        class: 'mg-textarea mg-prompt-input',
        id: inputId,
        rows: 3,
        placeholder: 'What should this workflow work on?',
        'data-testid': 'run-input',
        value: prompt.text,
        on: {
          input: (event) => {
            prompt.text = event.target.value;
            if (prompt.error) {
              prompt.error = null;
              syncPromptError();
            }
          },
          keydown: (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              confirmRun();
            }
          },
        },
      }),
      promptNoticeEl,
      el('div', { class: 'mg-prompt-actions' },
        el('button', {
          class: 'mg-btn',
          type: 'button',
          'data-testid': 'cancel-run',
          disabled: busy,
          on: { click: () => closePrompt() },
        }, 'Cancel'),
        el('button', {
          class: 'mg-btn mg-btn--primary',
          type: 'button',
          'data-testid': 'confirm-run',
          disabled: busy,
          on: { click: () => confirmRun() },
        }, busy ? 'Starting…' : saves ? 'Save and run' : 'Start run'),
      ),
    );
    for (const child of [...dialog.children]) {
      child.setAttribute('inert', '');
      child.setAttribute('aria-hidden', 'true');
    }
    dialog.append(el('div', { class: 'mg-prompt-layer' }, promptEl));
    syncPromptError();
    trapRoot = promptEl;
  }

  function render() {
    if (closed) return;
    const restoreFocus = pendingSync && !ui.busy ? reconcile() : null;
    resize?.disconnect();
    dialog.className = `mg-dialog mg-dialog--${ui.view === 'editor' && ui.draft ? 'editor' : 'list'}`;
    dialog.setAttribute('aria-busy', ui.busy ? 'true' : 'false');
    promptEl = null;
    promptNoticeEl = null;
    trapRoot = dialog;
    noticeHost = el('div', { class: 'mg-notice-host' });
    if (ui.view === 'editor' && ui.draft) renderEditor();
    else renderList();
    syncNotice();
    if (ui.prompt) renderPrompt();
    restoreFocus?.();
  }

  function trapFocus(event) {
    const root = trapRoot || dialog;
    const items = [...root.querySelectorAll('button, input, select, textarea, [tabindex]')]
      .filter((node) => !node.disabled && !node.hidden && node.tabIndex >= 0 &&
        (node.tagName === 'SUMMARY' || !node.closest('details') || node.closest('details').open));
    const active = doc.activeElement;
    if (!items.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      dialog.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const inside = active && root.contains(active) && items.includes(active);
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (!inside) {
      (event.shiftKey ? last : first).focus();
      return;
    }
    const index = items.indexOf(active);
    const step = event.shiftKey ? -1 : 1;
    items[(index + step + items.length) % items.length].focus();
  }

  function onKeydown(event) {
    if (closed || (event.target?.closest?.('dialog') && !layer.contains(event.target))) return;
    if (event.key === 'Escape') {
      if (ui.busy) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (ui.prompt) closePrompt();
      else close();
      return;
    }
    if (event.key === 'Tab') trapFocus(event);
  }

  function close() {
    if (closed) return;
    if (ui.view === 'editor') stashDraft();
    closed = true;
    resize?.disconnect();
    doc.removeEventListener('keydown', onKeydown);
    layer.remove();
    pendingSync = null;
    if (activeClose === close) {
      activeClose = null;
      activeOwner = null;
    }
    if (prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus();
      } catch {
      }
    }
  }

  layer = el('dialog', { class: 'mg-layer', 'aria-labelledby': `${uid}-title` });
  dialog = el('div', {
    class: 'mg-dialog',
    'data-testid': 'graph-dialog',
    tabindex: '-1',
  });
  layer.append(dialog);
  layer.addEventListener('click', (event) => {
    if (event.target === layer && !ui.busy) close();
  });
  doc.body.append(layer);
  layer.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!ui.busy) close();
  });
  layer.showModal?.();
  doc.addEventListener('keydown', onKeydown);
  activeClose = close;
  activeOwner = ownerId;
  reconcileStashes();
  const saved = runSaved && ui.flows.find(flow=>flow.id===initialFlowId);
  if (saved) openListRun(saved);
  else if (create) startNewFlow();
  else if (initialFlowId != null) startEditFlow(initialFlowId,reassignBotId);
  if (!ui.draft && !ui.prompt) {
    render();
    dialog.focus();
  }

  return {
    close,
    sync,
    element: dialog,
    layer,
    get isOpen() {
      return !closed;
    },
  };
}

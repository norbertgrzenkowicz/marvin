export function refreshQueue(load) {
  let running, queued;
  return function refresh() {
    queued = true;
    if (!running) running = (async () => {
      try {
        while (queued) {
          queued = false;
          await load();
        }
      } finally { running = null; }
    })();
    return running;
  };
}

async function confirmed(received, id) {
  if (typeof received !== 'function') return false;
  try {
    return Boolean(await received(id));
  } catch {
    return false;
  }
}

export function ambiguous(error) {
  const status = Number(error?.status);
  return !(status >= 400 && status < 500);
}

function pendingEntries(raw) {
  if (!raw) return [];
  if (!raw.startsWith('[')) return [{id: raw}];
  return JSON.parse(raw).filter(entry=>typeof entry?.id==='string' && entry.id);
}

function forgetPending(storage, key, matches) {
  let entries;
  try { entries = pendingEntries(storage[key]); }
  catch { return; }
  const remaining = entries.filter(entry=>!matches(entry));
  if (remaining.length === entries.length) return;
  if (remaining.length) storage[key]=JSON.stringify(remaining);
  else delete storage[key];
}

export function clearPending(storage, id) {
  if (!storage || id == null || id === '') return;
  for (const key of Object.keys(storage)) {
    if (key.startsWith('marvin-pending-')) forgetPending(storage,key,entry=>entry.id===String(id));
  }
}

export function forgetBotSubmissions(storage, botId) {
  for (const key of Object.keys(storage)) {
    if (key.startsWith('marvin-pending-')) forgetPending(storage,key,entry=>entry.botId===botId);
  }
}

export function reportLine(value,limit=512) {
  return typeof value === 'string' && value.length <= limit && !!value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && new TextEncoder().encode(value).length <= limit;
}

export function speechText({spoken,text,role}) {
  return role !== 'user' && reportLine(spoken) ? spoken : text;
}

export function deliverReply(storage, call, message) {
  if (!call || !message || typeof call.reply !== 'function') return false;
  const delivered = call.reply(speechText(message), message.jobId, () => clearPending(storage, message.jobId));
  return Boolean(delivered);
}

const inflight = new WeakMap();

export function trimCommand(text) {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu,'');
}

async function digest(text) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash)).join('.');
}

export async function submitMessage(storage, post, body, received, preferredId, assigned, { fresh = false, confirmComputer } = {}) {
  if (!body.flowId) body = {...body,text:trimCommand(body.text)};
  const bound = preferredId == null || preferredId === '' ? null : String(preferredId);
  const identity = JSON.stringify([body.botId, body.text, body.flowId]);
  const steps = body.expectedNodes?.map(({id,botId,text,after})=>[id,botId,text,after ?? []]);
  const shared = JSON.stringify([identity, steps, bound, body.channel || 'chat']);
  const pending = inflight.get(storage) ?? new Map();
  const existing = !fresh && pending.get(shared);
  if (existing) {
    if (existing.id) assigned?.(existing.id,existing.channel);
    else if (assigned) existing.listeners.push(assigned);
    return existing.promise;
  }
  const request = {listeners:assigned ? [assigned] : []};
  request.promise = send();
  if (fresh) return request.promise;
  inflight.set(storage,pending);
  pending.set(shared,request);
  try {
    return await request.promise;
  } finally {
    pending.delete(shared);
    if (!pending.size) inflight.delete(storage);
  }

  async function send() {
    const [hash,plan] = await Promise.all([digest(identity),steps && digest(JSON.stringify(steps))]);
    const key = `marvin-pending-${hash}`;
    const entries = pendingEntries(storage[key]);
    const pending = fresh ? null : entries.find(entry=>entry.plan===plan);
    const id = bound || pending?.id || crypto.randomUUID();
    const recorded = entries.find((entry) => entry.id === id);
    const known = Boolean(bound || pending);
    request.id = id;
    request.channel = recorded?.channel || body.channel || 'chat';
    for (const listener of request.listeners) listener(id,request.channel);
    if (!recorded) storage[key]=JSON.stringify([...entries,{id,botId:body.botId,channel:request.channel,plan}]);
    if (!known || !await confirmed(received, id)) {
      if (recorded?.channel==='computer' && body.channel!=='computer' && !await confirmComputer?.(id)) {
        throw Object.assign(Error('Computer mode retry cancelled.'),{submissionId:id});
      }
      try {
        const message = {...body,id};
        if (recorded?.channel) message.channel = recorded.channel;
        await post('/api/message', message);
      } catch (error) {
        const uncertain = ambiguous(error);
        if (!uncertain || !await confirmed(received, id)) {
          if (!known && !uncertain) forgetPending(storage,key,entry=>entry.id===id);
          else if (error && typeof error === 'object') {
            try { error.submissionId = id; } catch { /* frozen */ }
          }
          throw error;
        }
      }
    }
    forgetPending(storage,key,entry=>entry.id===id);
    if (steps) {
      for (const prior of entries) {
        if (prior.plan!==plan && await confirmed(received,prior.id)) forgetPending(storage,key,entry=>entry.id===prior.id);
      }
    }
    return id;
  }
}

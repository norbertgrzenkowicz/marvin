import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshQueue, submitMessage, clearPending, deliverReply } from '../web/sync.js';

function storedIds(storage) {
  return Object.values(storage).flatMap(raw=>JSON.parse(raw).map(entry=>entry.id));
}

test('a save during a stale GET waits until the new bot is available',async()=>{
  const first=Promise.withResolvers(), second=Promise.withResolvers();
  const snapshots=[first,second];
  let visible=[];
  const refresh=refreshQueue(async()=>{visible=await snapshots.shift().promise});
  const old=refresh();
  const saved=refresh().then(()=>assert.ok(visible.includes('scout')));
  first.resolve(['marvin']);
  await new Promise(resolve=>setImmediate(resolve));
  second.resolve(['marvin','scout']);
  await Promise.all([old,saved]);
});

test('retry an uncertain write after switching bots and reloading without a second effect',async()=>{
  const requests=new Set(), storage={};
  const body={botId:'marvin',channel:'chat',text:'/tool write {}'};
  const send=async(_,msg)=>{requests.add(msg.id);return {id:msg.id}};
  await assert.rejects(submitMessage(storage,async(...args)=>{await send(...args);throw Error('lost reply')},body));
  await submitMessage(storage,send,{...body,botId:'scout'});
  await submitMessage({...storage},send,body);
  assert.equal(requests.size,2);
  await submitMessage(storage,send,body);
  await submitMessage(storage,send,body);
  assert.equal(requests.size,3);
});

test('ordinary retries use Go whitespace boundaries but workflow inputs stay byte-exact', async () => {
  const storage={}, attempts=[];
  const lose=async (_,message)=>{attempts.push(message);throw Error('lost receipt');};
  const body={botId:'marvin',channel:'computer',text:'/tool write {}'};
  await assert.rejects(submitMessage(storage,lose,body),/lost receipt/);
  const same={...body,channel:'chat',text:`\u0085${body.text}\u3000`};
  await assert.rejects(submitMessage(storage,lose,same),/Computer mode retry cancelled/);
  assert.equal(attempts.length,1);
  await assert.rejects(submitMessage(storage,lose,same,null,null,null,{confirmComputer:()=>true}),/lost receipt/);
  assert.deepEqual(attempts[1],attempts[0]);
  const bom={...body,text:`\ufeff${body.text}`};
  await assert.rejects(submitMessage(storage,lose,bom),/lost receipt/);
  assert.equal(attempts[2].text,bom.text);
  assert.notEqual(attempts[2].id,attempts[0].id);
  const workflow={...body,channel:'chat',flowId:'review',expectedNodes:[{id:'one',botId:'marvin',text:'/help',after:[]}]};
  for (const text of ['Notes','  Notes\n','Notes']) {
    await assert.rejects(submitMessage(storage,lose,{...workflow,text}),/lost receipt/);
    assert.equal(attempts.at(-1).text,text);
  }
  assert.notEqual(attempts[3].id,attempts[4].id);
  assert.equal(attempts[3].id,attempts[5].id);
});

test('only the same reviewed workflow can claim an uncertain receipt after reload', async () => {
  const storage = {}, posted = [];
  const body = {botId:'marvin', flowId:'digest', text:'This week', expectedNodes:[
    {id:'check', botId:'scout', text:'Review private notes', after:[]},
    {id:'reply', botId:'marvin', text:'Summarize', after:['check']},
  ]};
  const lose = async (_, message) => { posted.push(message); throw Error('lost receipt'); };
  await assert.rejects(submitMessage(storage, lose, body), /lost receipt/);
  assert.ok(!JSON.stringify(storage).includes('private notes'));
  const reloaded = {...storage};
  const revised = structuredClone(body);
  revised.expectedNodes[0].botId = 'marvin';
  await assert.rejects(submitMessage(reloaded, lose, revised), /lost receipt/);
  assert.notEqual(posted[0].id, posted[1].id);
  const reordered = {text:'Review private notes', id:'check', botId:'scout', after:null};
  const retry = await submitMessage(reloaded, () => assert.fail('already accepted'),
    {...body, expectedNodes:[reordered, body.expectedNodes[1]]}, id => id===posted[0].id);
  assert.equal(retry,posted[0].id);
  assert.deepEqual(storedIds(reloaded), [posted[1].id]);
});

test('overlapping confirmations only coalesce identical recipients, tasks and dependencies', async () => {
  const storage = {};
  const check = {id:'check',botId:'marvin',text:'/help',after:[]};
  const reply = {id:'reply',botId:'scout',text:'/recall',after:['check']};
  const run = change => submitMessage(storage, async () => {}, {
    botId:'marvin',flowId:'review',text:'Updates',expectedNodes:[check,{...reply,...change}],
  });
  const [a,b,...rest] = await Promise.all([run({}),run({}),run({botId:'marvin'}),run({text:'/help'}),run({after:[]})]);
  assert.equal(a,b);
  assert.equal(new Set([a,...rest]).size,4);
  assert.deepEqual(storage,{});
});

test('switching out of computer mode cannot give an uncertain write a fresh ID', async () => {
  const storage = {};
  const command = {botId:'marvin',channel:'computer',text:'/terminal build'};
  let first;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    throw Error('lost receipt');
  }, command));
  const consent = [];
  await assert.rejects(submitMessage(storage, async () => assert.fail('Computer request posted without consent'),
    {...command,channel:'chat'}, async()=>false),/Computer mode/);
  assert.deepEqual(storedIds(storage),[first]);
  const retried = await submitMessage(storage, async (_, message) => {
    assert.equal(message.channel,'computer');
    return {id:message.id};
  }, {...command,channel:'chat'},async()=>false,undefined,undefined,{confirmComputer:async id=>{consent.push(id);return true;}});
  assert.deepEqual(consent,[first]);
  assert.equal(retried,first);
});

test('an accepted submission with a lost response reconciles by its original ID without a second write', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'/recall'};
  const writes = [];
  let accepted = false;
  const id = await submitMessage(storage, async (_, message) => {
    writes.push(message.id);
    accepted = true;
    throw Error('lost reply');
  }, body, async (candidate) => candidate === writes[0] && accepted);
  assert.deepEqual(writes, [id]);
  assert.equal(Object.keys(storage).length, 0);
});

test('an unresolved ambiguous submission is retried by its original ID once accepted', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'/recall'};
  const writes = [];
  let accepted = false;
  let first;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    writes.push(message.id);
    throw Error('offline');
  }, body, async () => accepted));
  assert.equal(Object.keys(storage).length, 1);
  accepted = true;
  const id = await submitMessage(storage, async (_, message) => {
    writes.push(`duplicate:${message.id}`);
    return {id:message.id};
  }, body, async (candidate) => candidate === first && accepted);
  assert.equal(id, first);
  assert.deepEqual(writes, [first]);
  assert.equal(Object.keys(storage).length, 0);
});

test('a failed reconciliation check is treated as unresolved and keeps the pending ID', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'/recall'};
  let first;
  const lost = Error('lost receipt');
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    throw lost;
  }, body, async () => {
    throw Error('state unavailable');
  }), /lost receipt/);
  assert.equal(lost.submissionId, first);
  assert.equal(Object.keys(storage).length, 1);
  const retried = await submitMessage(storage, async () => {
    throw Error('must not repost');
  }, body, async (candidate) => candidate === first);
  assert.equal(retried, first);
});

test('a 5xx gateway failure is ambiguous and reconciles by original ID', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'/remember fruit=apple'};
  let visible = false;
  let writes = 0;
  const gateway = Object.assign(Error('Bad gateway'), {status: 502});
  await assert.rejects(submitMessage(storage, async (_, message) => {
    writes++;
    assert.ok(message.id);
    throw gateway;
  }, body, async () => visible), /Bad gateway/);
  assert.equal(writes, 1);
  assert.equal(typeof gateway.submissionId, 'string');
  assert.equal(Object.keys(storage).length, 1);
  visible = true;
  const id = await submitMessage(storage, async () => {
    throw Error('must not repost');
  }, body, async (candidate) => candidate === gateway.submissionId);
  assert.equal(id, gateway.submissionId);
  assert.equal(Object.keys(storage).length, 0);
});

test('a definitive 4xx rejection is not ambiguous and clears pending storage', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'/remember broken'};
  let receivedCalls = 0;
  const rejected = Object.assign(Error('Invalid request'), {status: 400});
  await assert.rejects(submitMessage(storage, async () => {
    throw rejected;
  }, body, async () => {
    receivedCalls++;
    return true;
  }), /Invalid request/);
  assert.equal(rejected.submissionId, undefined);
  assert.equal(receivedCalls, 0);
  assert.equal(Object.keys(storage).length, 0);
});

test('confirming a submission clears matching pending storage only', async () => {
  const storage = {other: 'keep', 'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'};
  clearPending(storage, 'job-1');
  assert.deepEqual(storage, {other: 'keep', 'marvin-pending-b': 'job-2'});
});

test('a malformed session record cannot prevent cleanup of unrelated submissions', () => {
  const storage={'marvin-pending-bad':'[broken','marvin-pending-good':'done'};
  clearPending(storage,'done');
  assert.equal(storage['marvin-pending-good'],undefined);
  assert.equal(storage['marvin-pending-bad'],'[broken');
});

test('an unrelated snapshot or old job does not clear pending storage', () => {
  const storage = {'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'};
  assert.equal(deliverReply(storage, null, {text: 'old answer', jobId: 'job-1'}), false);
  assert.equal(deliverReply(storage, {reply: () => false}, {text: 'unrelated', jobId: 'job-1'}), false);
  assert.deepEqual(storage, {'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'});
});

test('a live call consuming a recovered pending ID clears only that pending entry', () => {
  const storage = {'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'};
  const seen = [];
  const call = {
    reply(text, id, onConsumed) {
      seen.push([text, id]);
      if (id !== 'job-1') return false;
      onConsumed?.(id);
      return true;
    },
  };
  assert.equal(deliverReply(storage, call, {text: 'Saved: fruit', jobId: 'job-1'}), true);
  assert.deepEqual(seen, [['Saved: fruit', 'job-1']]);
  assert.deepEqual(storage, {'marvin-pending-b': 'job-2'});
});

test('deliverReply clears only the message job after explicit consumption by decorated forwards', () => {
  const storage = {'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'};
  const unconfirmed = {
    reply: (...args) => {
      assert.equal(args[1], 'job-1');
      return true;
    },
  };
  assert.equal(deliverReply(storage, unconfirmed, {text: 'Saved: one', jobId: 'job-1'}), true);
  assert.deepEqual(storage, {'marvin-pending-a': 'job-1', 'marvin-pending-b': 'job-2'});

  const misdirected = {
    reply: (...args) => {
      args[2]?.('job-2');
      return true;
    },
  };
  assert.equal(deliverReply(storage, misdirected, {text: 'Saved: one', jobId: 'job-1'}), true);
  assert.deepEqual(storage, {'marvin-pending-b': 'job-2'});
});

test('a retry that receives 401 preserves an earlier ambiguous submission ID', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/remember fruit=apple'};
  const ids = [];
  let attempt = 0;
  const post = async (_, message) => {
    ids.push(message.id);
    attempt++;
    if (attempt === 1) throw Object.assign(Error('Bad gateway'), {status: 502});
    if (attempt === 2) throw Object.assign(Error('Unauthorized'), {status: 401});
    return {id: message.id};
  };
  await assert.rejects(submitMessage(storage, post, body, async () => false), /Bad gateway/);
  const first = ids[0];
  assert.deepEqual(storedIds(storage), [first]);
  await assert.rejects(submitMessage(storage, post, body, async () => false), (error) => {
    assert.match(error.message, /Unauthorized/);
    assert.equal(error.submissionId, first);
    return true;
  });
  assert.deepEqual(storedIds(storage), [first]);
  const id = await submitMessage(storage, post, body, async () => false);
  assert.equal(id, first);
  assert.deepEqual(ids, [first, first, first]);
  assert.equal(Object.keys(storage).length, 0);
});

test('manual retry after reload keeps the original ID and clears storage only after confirmation', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/recall'};
  let first;
  const gateway = Object.assign(Error('Bad gateway'), {status: 502});
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    throw gateway;
  }, body, async () => false), /Bad gateway/);
  const reloaded = {...storage};
  let posts = 0;
  const retried = await submitMessage(reloaded, async () => {
    posts++;
    throw Error('must not repost');
  }, body, async (candidate) => candidate === first);
  assert.equal(retried, first);
  assert.equal(posts, 0);
  assert.equal(Object.keys(reloaded).length, 0);
});

test('a bound preferred ID is reused after the pending entry is cleared', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/tool write {}'};
  let first;
  const gateway = Object.assign(Error('Bad gateway'), {status: 502});
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    throw gateway;
  }, body, async () => false), /Bad gateway/);
  assert.deepEqual(storedIds(storage), [first]);
  clearPending(storage, first);
  assert.equal(Object.keys(storage).length, 0);
  const writes = [];
  const id = await submitMessage(storage, async (_, message) => {
    writes.push(message.id);
    return {id: message.id};
  }, body, async () => false, first);
  assert.equal(id, first);
  assert.deepEqual(writes, [first]);
  assert.equal(Object.keys(storage).length, 0);
});

test('a bound preferred ID that the server already has skips the repost', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/tool write {}'};
  let first;
  const gateway = Object.assign(Error('Bad gateway'), {status: 502});
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    throw gateway;
  }, body, async () => false), /Bad gateway/);
  clearPending(storage, first);
  let posts = 0;
  const id = await submitMessage(storage, async () => {
    posts++;
    throw Error('must not repost');
  }, body, async (candidate) => candidate === first, first);
  assert.equal(id, first);
  assert.equal(posts, 0);
  assert.equal(Object.keys(storage).length, 0);
});

test('an independent queued turn gets a fresh ID without replacing the first pending retry', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/recall'};
  const posts = [];
  let firstId;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    firstId = message.id;
    posts.push(message.id);
    throw Object.assign(Error('Bad gateway'), {status: 503});
  }, body, async () => false), /Bad gateway/);
  assert.deepEqual(storedIds(storage), [firstId]);
  const secondId = await submitMessage(storage, async (_, message) => {
    posts.push(message.id);
    return {id: message.id};
  }, body, async () => false, undefined, undefined, {fresh: true});
  assert.notEqual(secondId, firstId);
  assert.deepEqual(posts, [firstId, secondId]);
  assert.deepEqual(storedIds(storage), [firstId], 'the original pending ID stays for its retry');
});

test('a bound preferred ID does not overwrite a different pending ID for the same key', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/tool write {}'};
  let pendingId;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    pendingId = message.id;
    throw Object.assign(Error('Bad gateway'), {status: 502});
  }, body, async () => false), /Bad gateway/);
  assert.deepEqual(storedIds(storage), [pendingId]);

  const bound = 'preferred-retry';
  const posted = [];
  const id = await submitMessage(storage, async (_, message) => {
    assert.deepEqual(storedIds(storage), [pendingId, bound]);
    posted.push(message.id);
    return {id: message.id};
  }, body, async () => false, bound);
  assert.equal(id, bound);
  assert.deepEqual(posted, [bound]);
  assert.deepEqual(storedIds(storage), [pendingId]);
});

async function legacyPendingKey(body) {
  const bytes = new TextEncoder().encode(JSON.stringify([body.botId, body.text, body.flowId]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `marvin-pending-${Array.from(hash).join('.')}`;
}

test('two unresolved identical writes keep independent pending IDs and a confirmed reply clears only its own', async () => {
  const storage = {};
  const body = {botId: 'marvin', channel: 'voice', text: '/tool write {}'};
  const accepted = new Set();
  const posted = [];
  let fail = true;
  const post = async (_, message) => {
    posted.push(message.id);
    accepted.add(message.id);
    if (fail) throw Object.assign(Error('Bad gateway'), {status: 502});
    return {id: message.id};
  };
  let first;
  await assert.rejects(submitMessage(storage, post, body, async () => false), (error) => {
    first = error.submissionId;
    return true;
  });
  let second;
  await assert.rejects(submitMessage(storage, post, body, async () => false, undefined, undefined, {fresh: true}), (error) => {
    second = error.submissionId;
    return true;
  });
  assert.notEqual(first, second);
  assert.equal(new Set(posted).size, 2);
  const call = {
    reply(text, id, onConsumed) {
      if (id !== first) return false;
      onConsumed?.(id);
      return true;
    },
  };
  assert.equal(deliverReply(storage, call, {text: 'Saved: A', jobId: first}), true);
  fail = false;
  const before = posted.length;
  const retried = await submitMessage(storage, post, {...body, channel: 'chat'}, async (candidate) => accepted.has(candidate));
  assert.equal(retried, second);
  assert.equal(posted.length, before, 'the accepted second write must reconcile without another post');
  assert.equal(new Set(posted).size, 2);
  assert.equal(Object.keys(storage).length, 0);
});

test('a cross-mode retry of an accepted computer write resumes the original channel without a conflict', async () => {
  const storage = {};
  const command = {botId: 'marvin', channel: 'computer', text: '/terminal build'};
  const jobs = new Map();
  const posts = [];
  const post = async (_, message) => {
    posts.push({...message});
    const existing = jobs.get(message.id);
    if (existing) {
      if (existing.botId !== message.botId || existing.text !== message.text ||
          existing.channel !== message.channel || (existing.flowId ?? '') !== (message.flowId ?? '')) {
        throw Object.assign(Error('This message ID already belongs to a different request'), {status: 409});
      }
      return {id: message.id};
    }
    jobs.set(message.id, {...message});
    if (posts.length === 1) throw Error('lost receipt');
    return {id: message.id};
  };
  let first;
  await assert.rejects(submitMessage(storage, post, command, async () => false), (error) => {
    first = error.submissionId;
    return true;
  });
  assert.equal(first, posts[0].id);
  const retried = await submitMessage(storage, post, {...command, channel: 'chat'}, async () => false,
    undefined,undefined,{confirmComputer:async()=>true});
  assert.equal(retried, first);
  assert.deepEqual(posts.map((message) => message.channel), ['computer', 'computer']);
  assert.equal(jobs.size, 1);
  assert.equal(Object.keys(storage).length, 0);
});

test('an intentional fresh repeat keeps its new channel and pending ID beside an older computer submission', async () => {
  const storage = {};
  const command = {botId: 'marvin', channel: 'computer', text: '/tool write {}'};
  const firstIds = [];
  let first;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    first = message.id;
    firstIds.push(message.id);
    throw Object.assign(Error('Bad gateway'), {status: 502});
  }, command, async () => false), /Bad gateway/);
  let second;
  const secondPosts = [];
  await assert.rejects(submitMessage(storage, async (_, message) => {
    second = message.id;
    secondPosts.push(message.id);
    assert.equal(message.channel, 'voice');
    throw Object.assign(Error('Bad gateway'), {status: 502});
  }, {...command, channel: 'voice'}, async () => false, undefined, undefined, {fresh: true}), /Bad gateway/);
  assert.notEqual(second, first);
  assert.deepEqual(firstIds, [first]);
  assert.deepEqual(secondPosts, [second]);
  clearPending(storage, first);
  const posts = [];
  const retried = await submitMessage(storage, async (_, message) => {
    posts.push({id: message.id, channel: message.channel});
    return {id: message.id};
  }, {...command, channel: 'chat'}, async () => false);
  assert.equal(retried, second);
  assert.deepEqual(posts, [{id: second, channel: 'voice'}]);
  assert.equal(Object.keys(storage).length, 0);
});

test('older pending ID entries stay compatible while newer metadata entries survive until their own cleanup', async () => {
  const body = {botId: 'marvin', channel: 'voice', text: '/recall'};
  const key = await legacyPendingKey(body);
  const legacyOnly = {[key]: 'legacy-only', other: 'keep'};
  clearPending(legacyOnly, 'legacy-only');
  assert.deepEqual(legacyOnly, {other: 'keep'});

  const storage = {[key]: 'legacy-id', other: 'keep'};
  let second;
  await assert.rejects(submitMessage(storage, async (_, message) => {
    second = message.id;
    throw Object.assign(Error('Bad gateway'), {status: 502});
  }, body, async () => false, undefined, undefined, {fresh: true}), /Bad gateway/);
  assert.notEqual(second, 'legacy-id');
  const retriedIds = [];
  const retried = await submitMessage(storage, async (_, message) => {
    retriedIds.push(message.id);
    return {id: message.id};
  }, body, async () => false);
  assert.equal(retried, 'legacy-id');
  assert.deepEqual(retriedIds, ['legacy-id']);
  const lastIds = [];
  const last = await submitMessage(storage, async (_, message) => {
    lastIds.push(message.id);
    return {id: message.id};
  }, body, async () => false);
  assert.equal(last, second);
  assert.deepEqual(lastIds, [second]);
  assert.equal(storage[key], undefined);
  assert.equal(storage.other, 'keep');
});

test('a legacy receipt conflict never guesses another channel or enables computer tools', async () => {
  const body = {botId: 'marvin', channel: 'chat', text: '/terminal build'};
  const key = await legacyPendingKey(body);
  const storage = {[key]: 'legacy-computer'};
  const posts = [];
  const post = async (_, message) => {
    posts.push(message.channel);
    if (message.channel !== 'computer') throw Object.assign(Error('Conflict'), {status: 409});
    return {id: message.id};
  };
  await assert.rejects(submitMessage(storage, post, body, async () => false), {status:409,submissionId:'legacy-computer'});
  assert.deepEqual(posts, ['chat']);
  const id = await submitMessage(storage, post, {...body,channel:'computer'}, async () => false);
  assert.equal(id, 'legacy-computer');
  assert.equal(Object.keys(storage).length, 0);
});

test('an interrupted request with a missing error cannot be acknowledged as sent', async () => {
  const storage = {};
  const body = {botId:'marvin',channel:'voice',text:'Write the report'};
  const ids = [];
  await assert.rejects(submitMessage(storage, async (_, message) => {
    ids.push(message.id);
    throw undefined;
  }, body));
  const retry=await submitMessage(storage, async (_, message)=>({id:message.id}),body);
  assert.deepEqual(ids,[retry]);
});

test('a fast reply cannot lead to a second write during concurrent message lookup', async () => {
  const storage = {};
  const ids = [];
  const send = () => submitMessage(storage, async (_, message) => {
    ids.push(message.id);
    return {id: message.id};
  }, {botId: 'marvin', channel: 'voice', text: '/tool save {}'});
  const [first, second] = await Promise.all([send(), send()]);
  assert.deepEqual(ids, [first]);
  assert.equal(first, second);
  assert.notEqual(await send(), first, 'a later intentional request still runs');
});

test('concurrent identical submissions share one request and one ID', async () => {
  const storage = {};
  const posts = [];
  const gate = Promise.withResolvers();
  const post = async (_, message) => {
    posts.push(message.id);
    await gate.promise;
    return { id: message.id };
  };
  const body = { botId: 'marvin', channel: 'voice', text: '/recall' };
  const first = submitMessage(storage, post, body, async () => false);
  const second = submitMessage(storage, post, body, async () => false);
  for (let i = 0; i < 200 && posts.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 1);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(posts.length, 1);
  assert.equal(Object.keys(storage).length, 0);
});

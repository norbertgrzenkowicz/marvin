import { $, el, avatar, action, icon, iconButton, notify, copyText } from './ui.js';
import { startCall, dictate } from './voice/index.js';
import { localRecognition } from './voice/local.js';
import { openGraph, forgetGraph } from './graph/index.js';
import { profile, editBot, settings, editItem, confirmDeleteBot, roleTitle } from './profile.js';
import { refreshQueue, submitMessage, deliverReply, clearPending, forgetBotSubmissions, speechText, trimCommand } from './sync.js';
import { createAnswer, decodeAnswer } from './answers.js';

for (const node of document.querySelectorAll('[data-icon]')) node.append(icon(node.dataset.icon));
const phone = matchMedia('(max-width: 720px)');
const drafts = new Map(), earlier = new Map(), exhausted = new Set(), seenCalls = new Set();
const reports = [];
const voiceDrafts = new Map();
const unread = new Set();
let showHidden = false, matches = [], matchIndex = -1;
const bubbles = new Map();
const checkedActions = new Set();
const draft = $('#draft'), scroll = $('#scroll'), sheet = $('#sheet');
let current = 'marvin', state, call, callBotId, stopDictation, computer = false;
let draftEdits = 0, outgoingDraft;
let token = sessionStorage.getItem('marvin-token') || '';
let events, retry, openWorkflow, loginDismissed = false;
const refresh = refreshQueue(loadState);
const bot = () => state.bots.find(b => b.id === current);
const clock = time => new Date(time).toLocaleTimeString([], { hour:'numeric', minute:'2-digit' });
const services = { get state(){return state;}, post, select, graph, refresh, setComputer, stopMic };

async function request(path, body) {
  const headers = token ? {Authorization:`Bearer ${token}`} : {};
  const init = {headers, signal:AbortSignal.timeout(15000)};
  if (body) {
    headers['Content-Type'] = 'application/json';
    init.method = 'POST';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path,init);
  if (response.status === 401) {
    if (!loginDismissed || path!=='/api/state') login();
    else endSession();
    const error = new Error('Check your Marvin token.');
    error.status = 401;
    throw error;
  }
  if (!response.ok) {
    const problem = await response.json().catch(()=>null);
    const error = new Error(problem?.error || 'Request failed');
    if (path === '/api/investigate') {
      error.investigation = problem?.investigation;
      error.reason = problem?.reason;
    }
    if (path === '/api/remove') {
      error.blockingFlowId = problem?.blockingFlowId;
      error.reason = problem?.reason;
    }
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function endSession() {
  call?.end();
  $('#retry-computer')?.close();
  stopMic();
  if (computer) {
    computer = false;
    render();
  }
}

function login() {
  endSession();
  if ($('#token')) return;
  if (state) setOffline(true);
  sheet.dispatchEvent(new Event('disconnect'));
  const input = el('input',{id:'token',type:'password',autofocus:true,required:true,placeholder:'Marvin token',label:'Marvin token',autocomplete:'current-password'});
  const form = el('form',{class:'fields'},input,el('button',{class:'solid'},'Connect'));
  const dialog = el('dialog',{id:'login',label:'Connect to Marvin'},
    el('header',{},el('h2',{},'Connect to Marvin'),state && iconButton('Close','close',()=>dialog.close())),form);
  dialog.oncancel=e=>{if (!state) e.preventDefault();};
  dialog.onclose=()=>{
    dialog.remove();
    loginDismissed=dialog.returnValue!=='connect';
    refresh();
  };
  document.body.append(dialog);
  dialog.showModal();
  form.onsubmit = e => {
    e.preventDefault();
    token = input.value.trim();
    sessionStorage.setItem('marvin-token',token);
    dialog.close('connect');
  };
}

async function post(path, body) {
  let response;
  try { response = await request(path,body); }
  catch (err) {
    if ((path==='/api/flow' || (path==='/api/remove' && ['routine','flow'].includes(body.kind))) && [404,409].includes(err.status)) await refresh();
    throw err;
  }
  await refresh();
  if ($('#shell').classList.contains('offline') || $('#token')) {
    if (path==='/api/flow' && body.id && response.id===body.id && response.revision) {
      const {expectedRevision,...edit}=body;
      const index=state.flows.findIndex(f=>f.id===edit.id && f.botId===edit.botId && (f.revision??'')===expectedRevision);
      if (index!==-1) {
        state.flows[index]={...edit,revision:response.revision};
        if (sheet.open) sheet.dispatchEvent(new Event('snapshot'));
      }
    }
    if (path==='/api/routine' && response.id) {
      const saved=response.routine || {...body,id:response.id};
      const index=state.routines.findIndex(r=>r.id===saved.id && r.botId===body.botId);
      if (index>=0) state.routines[index]=saved;
      else if (!body.id && state.bots.some(b=>b.id===body.botId)) state.routines.push(saved);
      if (sheet.open) sheet.dispatchEvent(new Event('snapshot'));
    }
    if (path==='/api/remove' && body.kind==='routine') {
      state.routines=state.routines.filter(r=>r.id!==body.id);
      if (sheet.open) sheet.dispatchEvent(new Event('snapshot'));
    }
    if (path==='/api/placement') {
      const target=state.bots.find(b=>b.id===body.id);
      if (target) {
        target.placement=body.placement==='normal' ? undefined : body.placement;
        if (sheet.open && sheet.dataset.owner===body.id) sheet.dispatchEvent(new Event('placement'));
        render();
      }
    }
  }
  if (path==='/api/remove' && body.kind==='bot' && state.bots.some(b=>b.id===body.id)) {
    state.bots=state.bots.filter(b=>b.id!==body.id);
    for (const key of ['messages','jobs','memories','skills','routines','flows']) {
      state[key]=state[key].filter(item=>item.botId!==body.id);
    }
    forgetBot(body.id);
    restoreSelection();
    render(true);
    incoming();
  }
  if (path==='/api/placement' && body.placement==='hidden' && !sheet.open) {
    const saved=state.bots.find(b=>b.id===body.id && b.placement==='hidden');
    if (saved) {
      const notice=$('#bot-notice');
      notice.dataset.owner=saved.id;
      notice.dataset.name=saved.name;
      notify(`${saved.name} hidden. Routines and notifications stay active.`,notice);
    }
  }
  return response;
}

function setOffline(offline) {
  const shell = $('#shell');
  if (shell.classList.contains('offline') === offline) return;
  const atBottom = scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight < 2;
  shell.classList.toggle('offline',offline);
  if (offline) $('#delete-confirmation')?.dispatchEvent(new Event('snapshot'));
  for (const selector of ['#connection-status','#inbox-connection']) {
    $(selector).replaceChildren(...(offline ? [icon('offline',16),'Reconnecting… Send and Retry may fail. Nothing is queued.'] : []));
  }
  if (atBottom) scroll.scrollTop = scroll.scrollHeight;
}

async function loadState() {
  clearTimeout(retry);
  try {
    const next = await request('/api/state');
    loginDismissed=false;
    const old = state;
    state = next;
    if (!old && bot()?.placement==='hidden') current='';
    for (const b of old?.bots || []) {
      const saved=next.bots.find(item=>item.id===b.id);
      if (!saved) forgetBot(b.id);
      else if (sheet.open && sheet.dataset.owner===b.id && b.placement!==saved.placement) {
        sheet.dispatchEvent(new Event('placement'));
      }
    }
    if (openWorkflow?.isOpen) openWorkflow.sync(next);
    const lostSelection = restoreSelection();
    const known = new Set(old?.messages.map(m=>`${m.botId}:${m.id}`));
    for (const msg of state.messages) {
      if (msg.role !== 'assistant') continue;
      const key = `${msg.botId}:${msg.id}`;
      const newReply = old && !known.has(key);
      if (newReply && (msg.botId!==current || (phone.matches && !$('#shell').classList.contains('chat')))) unread.add(msg.botId);
      if (msg.channel === 'call' && !seenCalls.has(key)) {
        seenCalls.add(key);
        const owner = state.bots.find(b=>b.id===msg.botId);
        if (old && owner?.notify) reports.push({msg,owner});
      }
      if (call && msg.botId === callBotId && newReply) deliverReply(sessionStorage, call, msg);
    }
    for (const job of state.jobs) {
      if (job.status !== 'cancelled' || !job.id) continue;
      if (call && job.botId === callBotId) call.cancel(job.id);
      clearPending(sessionStorage, job.id);
    }
    setOffline(false);
    $('#delete-confirmation')?.dispatchEvent(new Event('snapshot'));
    if (sheet.open) sheet.dispatchEvent(new Event('snapshot'));
    if (!old || JSON.stringify(old)!==JSON.stringify(next)) render(lostSelection);
    if (!old && window.location?.hash.startsWith('#workflow=')) {
      const id = window.location.hash.slice('#workflow='.length);
      history.replaceState(null,'',location.pathname+location.search);
      const flow = next.flows.find(item=>item.id===id);
      if (flow) {
        select(flow.botId);
        graph({initialFlowId:id});
      } else notify('Workflow no longer available.');
    }
    if (old && lostSelection) (phone.matches ? $('#search') : $('#profile')).focus();
    incoming();
    if (!token && !events) {
      events = new EventSource('/api/events');
      events.onmessage = refresh;
      events.onerror = () => {
        events.close();
        events = null;
        retry = setTimeout(refresh,2000);
      };
    } else if (token) retry = setTimeout(refresh,document.hidden ? 8000 : 1400);
  } catch (err) {
    if (!$('#token')) {
      setOffline(true);
      retry = setTimeout(refresh,3000);
      if (err.status===401) {
        for (const id of ['#connection-status','#inbox-connection']) {
          $(id).replaceChildren('Session expired. ',action('Sign in',null,login));
        }
      } else console.error(err);
    }
  }
}

function restoreSelection() {
  if (bot()) return false;
  const next=state.bots.find(b=>b.placement!=='hidden')?.id || '';
  if (next===current) return false;
  switchChat(next);
  $('#shell').classList.remove('chat');
  return true;
}

function forgetBot(id) {
  if (callBotId===id) call?.end();
  const retry=$('#retry-computer');
  if (retry?.dataset.owner===id) retry.close();
  const confirmation=$('#delete-confirmation');
  if (confirmation?.dataset.owner===id) confirmation.close();
  if (sheet.dataset.owner===id) sheet.close();
  if ($('#menu').dataset.owner===id) $('#menu').hidePopover?.();
  if (id===current) {
    $('#message-menu').hidePopover?.();
    $('#shortcuts').hidePopover?.();
  }
  forgetGraph(id);
  forgetBotSubmissions(sessionStorage,id);
  drafts.delete(id);
  unread.delete(id);
  voiceDrafts.delete(id);
  earlier.delete(id);
  exhausted.delete(id);
  for (const key of bubbles.keys()) if (key.startsWith(`${id}:`)) bubbles.delete(key);
  for (const key of checkedActions) if (key.startsWith(`${id}:`)) checkedActions.delete(key);
  for (const key of seenCalls) if (key.startsWith(`${id}:`)) seenCalls.delete(key);
  for (const key of Object.keys(sessionStorage)) if (key.startsWith(`marvin-investigation-${id}:`)) delete sessionStorage[key];
  for (let i=reports.length-1;i>=0;i--) if (reports[i].msg.botId===id) reports.splice(i,1);
}

function openMenu(target, trigger, items, owner=current, anchor=trigger) {
  target.dataset.owner=owner;
  target.replaceChildren(...items.filter(Boolean));
  target.addEventListener('beforetoggle',e=>{
    if (e.newState !== 'open') return;
    const box = anchor.getBoundingClientRect();
    const right = box.right > innerWidth-box.left;
    const rowMenu=anchor.classList.contains('bot-row');
    const limit=rowMenu ? $('.rail-foot').getBoundingClientRect().top : innerHeight;
    const above = limit-box.bottom < (rowMenu ? 246 : 210) && box.top > limit-box.bottom;
    const x = Math.max(8,right ? innerWidth-box.right : box.left);
    const y = Math.max(8,Math.min(Math.max(innerHeight/2,innerHeight-210),(above ? innerHeight-box.top : box.bottom)+8));
    target.style.inset = 'auto';
    target.style[right?'right':'left'] = `${x}px`;
    target.style[above?'bottom':'top'] = `${y}px`;
    target.style.maxWidth = `calc(100vw - ${x+8}px)`;
    target.style.maxHeight = rowMenu && !above ? `${Math.max(52,limit-y-8)}px` : `calc(100dvh - ${y+8}px)`;
    target.style.transformOrigin = `${above?'bottom':'top'} ${right?'right':'left'}`;
    anchor.classList.add('menu-anchor');
    target.addEventListener('beforetoggle',()=>anchor.classList.remove('menu-anchor'),{once:true});
  },{once:true});
  target.onclick = e => { if (e.target.closest('button')) target.hidePopover(); };
}

function composeState() {
  const filled = !!trimCommand(draft.value) || !!stopDictation?.finish;
  $('#mic').disabled = !!stopDictation?.finishing || !!outgoingDraft && outgoingDraft===drafts.get(current);
  $('#send').hidden = !filled;
  $('#call').hidden = filled;
  draft.style.height = 'auto';
  draft.style.height = `${Math.min(draft.scrollHeight,150)}px`;
}

function updateDraft() {
  if (draft.value) drafts.set(current,{text:draft.value});
  else drafts.delete(current);
  composeState();
}

function switchChat(id) {
  if (state.bots.some(b=>b.id===current) && (drafts.get(current)?.text ?? '')!==draft.value) updateDraft();
  if (call?.docked) call.end();
  computer = false;
  stopMic();
  $('#message-menu').hidePopover?.();
  current = id;
  unread.delete(id);
  matches[matchIndex]?.classList.remove('match-current');
  matches = [];
  matchIndex = -1;
  $('#query').value = '';
  $('#chat-search').hidden = true;
  $('#find').setAttribute('aria-expanded','false');
  $('#chat-search').classList.remove('global-hits');
  draft.value = drafts.get(id)?.text || '';
  composeState();
}

function select(id) {
  if (!state?.bots.some(b=>b.id===id)) { notify('Waiting for this bot to reconnect.'); return; }
  $('#shell').classList.add('chat');
  switchChat(id);
  render(true);
  if (!$('#incoming').hidden) incoming();
  if (!phone.matches) draft.focus();
}

function highlight(text, search, snippet=false) {
  if (!search) return [text];
  const start=text.toLocaleLowerCase().indexOf(search);
  if (start<0) return [text];
  const end=start+search.length;
  const prefix=snippet && start>12 ? '…'+text.slice(start-8,start) : text.slice(0,start);
  return [prefix,el('mark',{},text.slice(start,end)),text.slice(end)];
}

async function placeBot(b,placement) {
  try {
    await post('/api/placement',{id:b.id,placement});
    if (placement==='hidden' && state.bots.some(item=>item.id===b.id && item.placement==='hidden')) {
      showHidden=false;
      $('#search').value='';
      if (current===b.id && !call) {
        switchChat(state.bots.find(item=>item.placement!=='hidden' && item.id!==b.id)?.id || '');
      }
    }
    render();
    const focus = placement==='hidden' ? 'hidden-bots' : `options-${b.id}`;
    $(`[data-testid="${focus}"]`)?.focus({preventScroll:true});
  } catch (error) { notify(error.message); }
}

function interruptedWrite(message,jobs) {
  if (message?.role!=='assistant' || !message.text.startsWith('The service stopped during an action.')) return;
  return jobs.find(j=>j.botId===message.botId && j.id===message.jobId && j.status==='failed' && j.error===message.text)?.text;
}

function conversations() {
  const notice=$('#bot-notice');
  if (notice.dataset.owner && !state.bots.some(b=>b.id===notice.dataset.owner &&
      b.name===notice.dataset.name && b.placement==='hidden')) {
    notice.hidden=true;
    notice.textContent='';
    delete notice.dataset.owner;
    delete notice.dataset.name;
  }
  const search = $('#search').value.toLocaleLowerCase().trim();
  const rows = [];
  const count=state.bots.filter(b=>b.placement==='hidden').length;
  if (!count) showHidden=false;
  const order=b=>b.placement==='hidden' ? 2 : b.placement==='pinned' ? 0 : 1;
  const bots=state.bots.toSorted((a,b)=>order(a)-order(b));
  if (!search && bots[0]?.placement==='pinned') rows.push(el('span',{class:'rail-group'},'Pinned'));
  let section;
  for (const b of bots) {
    const hidden=b.placement==='hidden', pinned=b.placement==='pinned';
    if (!search && section==='pinned' && !pinned && !hidden) rows.push(el('span',{class:'rail-group'},'Recent'));
    if (!search && hidden && section!=='hidden') {
      const toggle=action(`Hidden bots · ${count}`,'hide',()=>{
        showHidden=!showHidden;
        conversations();
      },{class:'hidden-bots',test:'hidden-bots'});
      toggle.setAttribute('aria-expanded',String(showHidden));
      toggle.append(icon(showHidden?'up':'down',16));
      rows.push(toggle);
    }
    section=b.placement || 'normal';
    if (hidden && !showHidden && !search) continue;
    const thread = state.messages.filter(m=>m.botId===b.id);
    const hits = search ? thread.filter(m=>m.text.toLocaleLowerCase().includes(search)) : thread;
    const match = search ? hits[0] : hits.at(-1);
    if (search && !match && !b.name.toLocaleLowerCase().includes(search)) continue;
    const active = !search && state.jobs.findLast(j=>j.botId===b.id && ['running','queued'].includes(j.status));
    const pending = !search && (current!==b.id || (phone.matches && !$('#shell').classList.contains('chat'))) && drafts.get(b.id)?.text;
    const failed = !search && !active && !pending && match?.jobId && state.jobs.some(j=>j.botId===b.id && j.id===match.jobId && j.status==='failed');
    const interrupted = failed && interruptedWrite(match,state.jobs);
    const checked = interrupted && checkedActions.has(`${b.id}:${match.id}`);
    const failure = failed && (checked ? 'Checked' : interrupted ? 'Result unknown' : 'Failed');
    const attention = hidden ? 'Hidden' : voiceDrafts.has(b.id) ? 'Unsent' : failure || (unread.has(b.id) ? 'New' : '');
    const preview = active ? taskSummary(active,b.language) : interrupted ? taskName({text:interrupted}) :
      pending || (match ? (match.role==='user'?'You: ':'')+(search?match.text:speechText(match).replace(/\n+/,' · ')) : roleTitle(b) || 'New conversation');
    const portrait=avatar(b,48);
    if (b.color && state.bots.find(other=>other.color?.toLowerCase()===b.color.toLowerCase())?.id!==b.id) {
      const words=b.name.trim().split(/\s+/);
      portrait.classList.add('monogram');
      portrait.classList.toggle('paired',words.length>1);
      portrait.querySelector('.visor').dataset.label=words.slice(0,2).map(word=>Array.from(word)[0]).join('').toLocaleUpperCase();
    }
    const badge=attention && el('small',{class:`attention ${attention.toLowerCase().replaceAll(' ','-')}`},attention);
    const row = el('button',{class:'contact',title:b.name,test:`bot-${b.id}`,onclick:()=>{
      select(b.id);
      if (search && match) {
        const term=$('#search').value.trim();
        $('#search').value='';
        conversations();
        find(term);
      }
    }},portrait,el('span',{class:'contact-text'},
      el('span',{class:'row-title'},pinned && icon('pin',16),
        el('strong',{},highlight(b.name,search)),
        hidden ? badge :
        match && (search ? el('small',{},`${hits.length} ${hits.length===1?'match':'matches'}`) : el('time',{},clock(match.at)))),
      el('span',{class:'row-summary'},!hidden && badge,
        el('span',{class:'preview'},active && activityDots(),!active && pending && el('strong',{},'Draft: '),highlight(preview,search,true)))));
    if (b.id === current) row.setAttribute('aria-current','page');
    const options=iconButton(`Options for ${b.name}`,'more',()=>openOptions(options),{class:'bare bot-options',test:`options-${b.id}`});
    options.setAttribute('aria-haspopup','true');
    function openOptions(trigger) {
      const menu=$('#menu');
      menu.hidePopover();
      const returnFocus=()=>{
        menu.hidePopover();
        $(`[data-testid="${trigger.dataset.testid}"]`)?.focus({preventScroll:true});
      };
      openMenu(menu,trigger,[
        el('small',{},b.name),
        action('Edit bot','edit',()=>{
          returnFocus();
          const target=state.bots.find(item=>item.id===b.id);
          if (!target) return;
          if (!phone.matches && current!==b.id) select(b.id);
          editBot(services,target);
        }),
        !hidden && action(pinned?'Unpin bot':'Pin bot','pin',()=>placeBot(b,pinned?'normal':'pinned')),
        action(hidden?'Show bot':'Hide bot',hidden?'show':'hide',()=>placeBot(b,hidden?'normal':'hidden')),
        action('Delete bot','trash',()=>{returnFocus();confirmDeleteBot(services,b,returnFocus);},{class:'destructive'})
      ],b.id,row.parentElement);
      menu.showPopover();
      menu.querySelector('button').focus();
    }
    row.oncontextmenu=e=>{
      if (phone.matches) return;
      e.preventDefault();
      openOptions(row);
      // Firefox dismisses the popover if the opening press ends outside it.
      if (e.isTrusted && e.pointerType==='mouse' && e.buttons) $('#menu').setPointerCapture(e.pointerId);
    };
    const restore=hidden && action('Restore',null,()=>placeBot(b,'normal'),{
      label:`Restore ${b.name}`,title:`Show ${b.name} in Chats`,class:'restore',test:`restore-${b.id}`});
    rows.push(el('div',{class:`bot-row${pinned?' pinned':hidden?' concealed':''}`},row,restore,options));
  }
  const focused = document.activeElement?.dataset?.testid;
  $('#bots').replaceChildren(...(rows.length ? rows : [el('p',{class:'hint'},'No chats found. Try a name or message.')]));
  if (focused) rows.flatMap(row=>[row,...row.children]).find(button=>button.dataset.testid===focused)?.focus({preventScroll:true});
}

function showProfile(tab) { profile(services,bot(),tab); }
function newRoutine() { editItem(services,bot(),'routine'); }
function graph({owner=bot(),initialFlowId,create=false,keepEditor=false,reassignBotId,onRepaired,runSaved}={}) {
  stopMic();
  if (!keepEditor) sheet.close();
  openWorkflow=openGraph({bot:owner,state,post,avatar,initialFlowId,create,reassignBotId,onRepaired,runSaved,run:async(flowId,text,expectedNodes)=>{
    await submit({botId:owner.id,text,channel:'chat',flowId,expectedNodes});
    if (current!==owner.id || keepEditor) notify(`Started in ${owner.name}.`);
  }});
}

function intro() {
  const b = bot();
  return el('div',{class:'intro'},
    el('button',{class:'portrait',onclick:()=>showProfile(),label:`Edit ${b.name}`},avatar(b,118)),
    el('h2',{},b.name),
    el('p',{},roleTitle(b) || 'New conversation'),
    el('div',{class:'suggestions'},
      action('Talk','phone',()=>voice(),{class:'talk'}),
      action('Set a reminder','clock',newRoutine),
      action('Check sessions','terminal',()=>quick('/sessions'),{class:'sessions'})));
}

function playButton(m,report,play,finding) {
  if (m.channel==='call') return action('Play report','play',play,{class:'answer-listen'});
  if (!report) return iconButton('Read aloud','play',play);
  const pl=bot().language==='pl-PL';
  const label=finding ? (pl?'Odtwórz wynik':'Play finding') : (pl?'Odtwórz podsumowanie':'Play summary');
  return action(label,'play',play,{class:'answer-listen',test:finding?'listen-finding':'listen'});
}

function bubble(m,report,interrupted,source) {
  const role = m.role, own = role === 'user';
  const label = {voice:'Voice',computer:'Computer'}[m.channel];
  const b = bot();
  const pl = b.language==='pl-PL';
  const answer = report && createAnswer(report,m,{
    language:b.language,request,refresh,post,offline:()=>$('#shell').classList.contains('offline'),
    onConflict:()=>{
      copyAction.replaceChildren(icon('copy',18),pl?'Kopiuj oryginał':'Copy original');
      playback.replaceChildren(icon('play',18),pl?'Odtwórz oryginał':'Play original');
    },
    compare:(botId,id)=>submit({botId,text:'/compare',channel:'chat'},id),
    viewFinding:id=>{
      const result=bubbles.get(`${m.botId}:${id}`)?.article.querySelector('[data-testid="investigation-source"]');
      result?.focus({preventScroll:true});
      result?.scrollIntoView?.({block:'center'});
    },
  });
  const copy = ()=>copyText(m.text);
  const play = () => {
    if (m.botId === current) voice(m);
  };
  const playback = !own && playButton(m,report || source,play,source);
  const copyLabel = interrupted ? 'Copy warning' : 'Copy';
  const copyTitle=source ? (pl?'Kopiuj wynik':'Copy finding') : (pl?'Kopiuj raport':'Copy report');
  const copyAction=source || answer ? action(copyTitle,'copy',copy,{test:source?'copy-finding':'copy-report',class:'answer-copy'}) : iconButton(copyLabel,'copy',copy);
  const controls = el('div',{class:'meta'},label,copyAction,playback);
  const featured = answer || source || m.channel==='call';
  const stamp = new Date(m.at).toLocaleString([],{dateStyle:'medium',timeStyle:'short'});
  if (answer || source) controls.append(el('time',{title:stamp},clock(m.at)));
  const more = iconButton('Message actions','more',e=>openMenu($('#message-menu'),e.currentTarget,[
    el('small',{},`${label || 'Chat'} · ${stamp}`),action(copyLabel,'copy',copy),
    playback && action('Read aloud','play',play)
  ],current,message),{class:'bare message-actions'});
  more.setAttribute('popovertarget','message-menu');
  const text = interrupted ? 'Marvin stopped before it could confirm this change. Check the destination before trying again.' :
    answer ? speechText(m) : m.text;
  const body = el('span',answer?{test:'report-headline'}:source?{test:'finding-text'}:{},text);
  const message = el('div',{class:'bubble',test:`message-${role}`,dir:'auto'},body,answer?.content);
  if (own && m.channel==='voice') message.classList.add('spoken-request');
  if (interrupted) {
    const tool = /^\/tool\s+(\S+)/.exec(interrupted)?.[1];
    const key=`${m.botId}:${m.id}`;
    const warning=el('strong',{class:'action-warning'});
    const mark=action('',null,()=>{
      if (checkedActions.has(key)) checkedActions.delete(key);
      else checkedActions.add(key);
      updateCheck();
      conversations();
    },{class:'pill',test:'mark-checked'});
    function updateCheck() {
      const checked=checkedActions.has(key);
      warning.classList.toggle('checked',checked);
      warning.replaceChildren(icon(checked?'check':'attention',17),`${tool || 'Action'} · ${checked?'Checked by you':'Result unknown'}`);
      warning.title=stamp;
      mark.textContent=checked?'Undo check':'Mark checked';
    }
    updateCheck();
    message.insertBefore(warning,body);
    message.append(el('details',{class:'request-details'},el('summary',{},'Review original request'),
      el('p',{},interrupted),el('div',{},action('Copy request','copy',()=>copyText(interrupted),{class:'pill'}),mark)));
  }
  message.dataset.job = m.jobId;
  const link=source && action(source.title,'send',()=>{
    const table=bubbles.get(`${m.botId}:${source.id}`)?.article.querySelector('[data-testid="answer-comparison"]');
    table?.focus({preventScroll:true});
    table?.scrollIntoView?.({block:'center'});
  },{class:'investigation-source',test:'investigation-source',title:'View comparison'});
  if (link) {
    link.setAttribute('aria-description',pl?'Pokaż porównanie':'View comparison');
    message.insertBefore(link,body);
    message.classList.add('finding');
    const traces=[...m.text.matchAll(/\bTrace ([a-fA-F0-9]{8,64})(?=\.?(?:\s|$))/g)];
    if (traces.length===1) {
      const id=traces[0][1];
      const title=pl?'Kopiuj ID śladu':'Copy trace ID';
      message.append(action(title,'copy',()=>copyText(id),{label:`${title} ${id}`,class:'copy-trace',test:'copy-trace'}));
    }
  }
  const article = el('article',{class:featured ? `${role} report` : role,label:stamp},
    message,controls,!featured && more);
  if (interrupted) article.classList.add('interrupted');
  if (m.channel==='call') article.classList.add('call');
  if (!featured && !interrupted) {
    message.onclick=e=>{
      if (link && link.contains(e.target)) return;
      if (more.offsetWidth && !window.getSelection()?.toString()) more.click();
    };
  }
  let highlighted = '';
  return {article,update:answer?.update,match(query) {
    if (highlighted === query) return;
    highlighted = query;
    const visible = query && !text.toLocaleLowerCase().includes(query) && m.text.toLocaleLowerCase().includes(query) ? m.text : text;
    body.replaceChildren(...highlight(visible,query));
  }};
}

function syncThread(content) {
  const root = $('#thread'), keep = new Set(content);
  for (const child of [...root.children]) if (!keep.has(child)) child.remove();
  content.forEach((node,i)=>{
    if (root.children[i] !== node) root.insertBefore(node,root.children[i] || null);
  });
}

function historyTime() {
  const label=$('#history-time');
  let group;
  if (!phone.matches && scroll.scrollTop>0) {
    const top=scroll.getBoundingClientRect().top;
    for (const stamp of $('#thread').querySelectorAll('time.day')) {
      if (stamp.getBoundingClientRect().bottom>top) break;
      group=stamp;
    }
  }
  label.hidden=!group;
  if (group && label.dateTime!==group.dateTime) {
    label.dateTime=group.dateTime;
    label.textContent=group.title;
  }
}
scroll.addEventListener('scroll',historyTime);
if (window.ResizeObserver) new ResizeObserver(historyTime).observe(scroll);

function thread(bottom = false) {
  const q = $('#query').value.trim().toLocaleLowerCase();
  const nearEnd = scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<90;
  const latest = state.messages.filter(m=>m.botId===current);
  const all = [...new Map([...(earlier.get(current)||[]),...latest].filter(m=>m.botId===current).map(m=>[m.id,m])).values()];
  const content = [];
  if (!all.length && !q) content.push(intro());
  if (all.length >= 100 && !exhausted.has(current)) content.push(action('Load earlier messages',null,async()=>{
    const id = current, height = scroll.scrollHeight;
    try {
      const more = await request(`/api/history?botId=${id}&before=${all[0].id}`);
      if (!state.bots.some(b=>b.id===id)) return;
      if (more.length<100) exhausted.add(id);
      earlier.set(id,[...more,...all]);
      if (current===id) { thread(); scroll.scrollTop+=scroll.scrollHeight-height; }
    } catch (err) { notify(err.message); }
  },{class:'earlier'}));
  const jobs = state.jobs.filter(j=>j.botId===current);
  const inline = new Set();
  const language = bot().language;
  const investigations = new Map();
  for (const msg of all) {
    if (msg.investigation?.status!=='done') continue;
    const report=decodeAnswer(msg);
    if (report) investigations.set(msg.investigation.id,{id:msg.id,
      title:`${language==='pl-PL'?'Porównaj kompilacje':'Compare builds'} ${report.comparison.before}–${report.comparison.after} · CI ${report.sources.after}`});
  }
  const keys = new Set(all.map(m=>`${current}:${m.id}`));
  for (const key of bubbles.keys()) if (key.startsWith(`${current}:`) && !keys.has(key)) bubbles.delete(key);
  const term = $('#chat-search').hidden ? $('#search').value.trim().toLocaleLowerCase() : q;
  const found = [];
  let date,previous;
  for (const msg of all) {
    const day = new Date(msg.at).toDateString();
    if (day!==date || msg.at-previous>=300000) {
      const stamp = new Date(msg.at);
      const title=`${day===new Date().toDateString()?'Today':day} · ${clock(msg.at)}`;
      content.push(el('time',{class:'day',dateTime:stamp.toISOString(),title},day===date ? clock(msg.at) : title));
    }
    date = day;
    previous = msg.at;
    const key = `${current}:${msg.id}`;
    const report = decodeAnswer(msg);
    const interrupted = interruptedWrite(msg,jobs);
    const source=msg.role==='assistant' && investigations.get(msg.jobId);
    const signature = JSON.stringify([msg.role,msg.channel,msg.jobId,msg.text,msg.at,msg.spoken,report,language,interrupted,source]);
    let view = bubbles.get(key);
    if (view?.signature !== signature) {
      view = {...bubble(msg,report,interrupted,source),signature};
      bubbles.set(key,view);
    }
    view.match(term);
    if (q && view.article.querySelector('mark')) found.push(view.article);
    const jobId = view.update?.(msg.investigation,jobs,all);
    if (jobId) inline.add(jobId);
    content.push(view.article);
  }
  syncThread(content);
  if (q || matches.length || !$('#chat-search').hidden) {
    const previous=matches[matchIndex];
    previous?.classList.remove('match-current');
    matches=found;
    matchIndex=matches.indexOf(previous);
    if (matchIndex<0 && matches.length) matchIndex=0;
    showMatch(0,false);
  }
  activity(jobs.filter(j=>!inline.has(j.id) && ['running','queued'].includes(j.status)));
  if (!q && (bottom || nearEnd)) scroll.scrollTop = scroll.scrollHeight;
  historyTime();
}

function render(bottom=false) {
  if (!state) return;
  renderRecovery();
  conversations();
  const b = bot();
  draft.disabled = !b;
  $('#shell').classList.toggle('awaiting',!b);
  if (!b) {
    $('#history-time').hidden=true;
    $('#profile').replaceChildren();
    $('#profile').removeAttribute('aria-label');
    $('#profile').title=draft.placeholder='';
    $('#thread').replaceChildren(...(state.bots.length ? [el('p',{class:'hint'},'All bots are hidden. Open Hidden bots to show a chat.')] : []));
    activity([]);
    return;
  }
  $('main').style.setProperty('--bot-color',b.color);
  const role=roleTitle(b);
  $('#profile').replaceChildren(avatar(b,32),el('span',{},el('strong',{},b.name),
    role && role.length<=52 && el('small',{},role)),icon(b.placement==='hidden'?'hide':'right',15));
  $('#profile').setAttribute('aria-label',`${b.name} · Bot profile`);
  $('#profile').title=`${b.name} · Bot profile`;
  draft.placeholder = computer ? 'What should I do on screen?' : `Message ${b.name}`;
  const mode = $('#mode');
  mode.hidden = !computer;
  if (computer) mode.replaceChildren(icon('screen',16),'Computer mode',iconButton('Leave computer mode','close',()=>setComputer(false)));
  thread(bottom);
}

function taskName(job) {
  const tool=/^\/tool\s+(\S+)/.exec(job.text)?.[1];
  return tool ? tool[0].toUpperCase()+tool.slice(1).replaceAll('_',' ') : job.text;
}

function taskSummary(job,language) {
  const text=(job.text || '').trim().toLowerCase();
  const command=text.startsWith('/') && text.split(/\s+/,1)[0];
  const words=command?'':text.normalize('NFD').replace(/\p{M}/gu,'').replaceAll('ł','l');
  const polish=/\b(jak[iaeo]?|co|czy|kiedy|gdzie|kto|mam|moj[aey]?|ostatni[aey]?|mejl\w*|sprawdz|pokaz|napisz|prosze|wiadomosc\w*|kalendarz\w*)\b/.test(words);
  const english=/\b(what|who|where|when|how|why|the|my|please|hey|check|show|write|draft|latest|last|inbox|calendar)\b/.test(words);
  const pl=command ? language==='pl-PL' : polish || (!english && (/[ąćęłńóśźż]/.test(text) || language==='pl-PL'));
  if (job.flowId) return pl?'Uruchamiam kolejne kroki':'Running your workflow';
  if (command==='/tool') {
    const subject=/^\/tool\s+([a-z]{2,20})_status(?:\s|$)/.exec(text)?.[1];
    if (subject) return pl?'Sprawdzam bieżący stan':`Checking ${subject} status`;
    return pl?'Korzystam z narzędzia':'Running a tool';
  }
  if (command==='/sessions') return pl?'Sprawdzam aktywne sesje':'Checking active sessions';
  if (command==='/compare') return pl?'Porównuję wyniki kompilacji':'Comparing the builds';
  if (command==='/recall') return pl?'Sprawdzam zapisane reguły':'Checking saved rules';
  if (/\b((mail|e-?mail|mejl)\w*|inbox|poczt\w*|wiadomosc\w*)\b/.test(words)) {
    if (/\b(draft|write|compose|napisz|przygotuj)\b/.test(words)) return pl?'Piszę szkic wiadomości':'Drafting your email';
    if (/\b(last|latest|newest|most recent|ostatni\w*|najnowsz\w*)\b/.test(words)) return pl?'Sprawdzam ostatnią wiadomość':'Checking your latest email';
    return pl?'Sprawdzam skrzynkę odbiorczą':'Checking your inbox';
  }
  if (/\b(calendar|kalendarz\w*)\b/.test(words)) return pl?'Sprawdzam Twój kalendarz':'Checking your calendar';
  return pl?'Zastanawiam się nad tym':'Thinking it through';
}

function activityDots() {
  const dots=el('span',{class:'activity-dots'},el('i'),el('i'),el('i'));
  dots.setAttribute('aria-hidden','true');
  return dots;
}

function activity(jobs) {
  const focused=document.activeElement?.dataset?.stopJob;
  let restore;
  const rows=jobs.toReversed().map((j,i)=>{
    const summary=taskSummary(j,bot().language);
    const label=jobs.length>1 ? `Stop task ${i+1}` : 'Stop task';
    const channel={voice:'Voice',computer:'Computer',call:'Report',chat:'Chat'}[j.channel];
    const stop=iconButton(label,'stop',async()=>{
      try { await post('/api/cancel',{id:j.id,botId:j.botId}); } catch (err) { notify(err.message); }
    },{class:'bare stop-task'});
    stop.dataset.stopJob=j.id;
    stop.setAttribute('aria-description',[summary,j.status==='queued' && 'Queued',j.progress,channel].filter(Boolean).join(' · '));
    if (j.id===focused) restore=stop;
    return el('div',{class:j.status==='queued'?'work queued':'work'},activityDots(),
      el('span',{role:'status'},jobs.length>1 && `${i+1}. `,summary),stop);
  });
  $('#activity').replaceChildren(...rows);
  restore?.focus({preventScroll:true});
}

function received(botId,id) {
  return state.jobs.some(j=>j.botId===botId && j.id===id) || state.messages.some(m=>m.botId===botId && m.jobId===id);
}

function confirmComputer(body) {
  const owner=state.bots.find(b=>b.id===body.botId);
  if (!owner || !state.tools.some(tool=>tool.computer) || $('#retry-computer') || $('#token')) return false;
  return new Promise(resolve=>{
    const dialog=el('dialog',{id:'retry-computer',class:'fields',label:'Computer mode retry'},
      el('h2',{},`Retry with ${owner.name}?`),
      el('p',{},'This request was not confirmed. Retrying allows it to use computer tools.'),
      el('pre',{},body.text),
      action('Cancel',null,()=>dialog.close(),{class:'pill',autofocus:true}),
      action('Retry in Computer mode','screen',()=>dialog.close('retry'),{class:'solid'}));
    dialog.dataset.owner=body.botId;
    dialog.onclose=()=>{
      dialog.remove();
      resolve(dialog.returnValue==='retry' && state.bots.some(b=>b.id===body.botId) && state.tools.some(tool=>tool.computer));
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function submit(body,preferredId,assigned,fresh) {
  if (body.channel === 'computer' && !computer && !await confirmComputer(body)) {
    throw Object.assign(Error('Computer mode retry cancelled.'),
      preferredId == null || preferredId === '' ? {} : {submissionId:String(preferredId)});
  }
  const receipt=await submitMessage(sessionStorage,post,body,async id=>{
    await refresh();
    return received(body.botId,id);
  },preferredId,assigned,{fresh,confirmComputer:()=>confirmComputer(body)});
  const turns=voiceDrafts.get(body.botId);
  const index=turns?.findIndex(turn=>turn.preferredId===receipt);
  if (index>=0) {
    turns.splice(index,1);
    if (!turns.length) voiceDrafts.delete(body.botId);
    if (current===body.botId) renderRecovery();
    conversations();
  }
  return receipt;
}

function renderRecovery() {
  const host = $('#voice-recovery');
  const botId = current, turns = voiceDrafts.get(botId);
  while (turns?.[0]?.preferredId && received(botId,turns[0].preferredId)) {
    clearPending(sessionStorage,turns.shift().preferredId);
  }
  const turn = turns?.[0];
  host.hidden = !turn;
  host.replaceChildren();
  if (!turn) {
    voiceDrafts.delete(botId);
    return;
  }
  const remove = () => {
    if (turns[0] !== turn || voiceDrafts.get(botId) !== turns) return;
    clearPending(sessionStorage, turns.shift().preferredId);
    if (!turns.length) voiceDrafts.delete(botId);
    if (current === botId) renderRecovery();
    conversations();
  };
  const retry = async () => {
    if (turn.busy || turns[0] !== turn) return;
    turn.busy = true;
    renderRecovery();
    const previousId = turn.preferredId ?? null;
    try {
      await submit({botId,text:turn.text,channel:turn.channel},turn.preferredId,id=>{turn.preferredId=id;},turn.fresh ?? !turn.preferredId);
      remove();
    } catch (error) {
      if (!error?.submissionId) turn.preferredId = previousId;
      turn.busy = false;
      if (current === botId) { notify(error.message); renderRecovery(); }
    }
  };
  const label = turn.channel==='computer' ? 'Computer mode' : 'Voice call';
  const verb=turn.preferredId?'Retry':'Send';
  host.append(el('div',{},el('small',{},`${label} · ${turn.busy ? 'Sending…' : turn.preferredId ? 'Not confirmed' : 'Not sent'}${turns.length>1 ? ` · ${turns.length} left` : ''}`),
    el('p',{},turn.text)),action(turn.channel==='computer'?`${verb} in Computer mode`:verb,null,retry,{class:'pill',disabled:turn.busy}),
    iconButton('Dismiss','close',remove,{disabled:turn.busy}));
}

function send(text) {
  return submit({botId:current,text,channel:computer?'computer':'chat'});
}

async function quick(text) {
  try { await send(text); } catch (err) { notify(err.message); }
}

function setComputer(enabled) {
  if (enabled && !state.tools.some(t=>t.computer)) { settings(services); return; }
  computer = enabled;
  render();
  draft.focus();
}

async function sendVoice(botId,channel,text,preferredId,assigned,fresh) {
  const session = call;
  const id = await submit({botId,text,channel},preferredId,assigned,fresh);
  if (session && session === call) {
    const reply = state.messages.find(m=>m.botId===botId && m.jobId===id && m.role==='assistant');
    if (reply) deliverReply(sessionStorage,session,reply);
    else if (state.jobs.some(j=>j.botId===botId && j.id===id && j.status==='cancelled')) {
      session.cancel(id);
      clearPending(sessionStorage,id);
    }
  }
  return id;
}

function trackTranscript(article, host, mark) {
  if (!article) return;
  article.classList.add(mark);
  const visible = window.IntersectionObserver && new IntersectionObserver(([entry])=>{
    if (article.classList.contains(mark)) host.classList.toggle('in-view',entry.intersectionRatio>=0.99);
  },{root:scroll,threshold:0.99});
  visible?.observe(article.querySelector('.bubble'));
  return () => {
    visible?.disconnect();
    host.classList.remove('in-view');
    article.classList.remove(mark);
  };
}

const micLanguages = new Map([['auto','Auto'],['pl','Polski'],['en','English']]);
let micLanguage = 'auto';
try {
  const saved = localStorage.getItem('marvin.micLanguage');
  if (micLanguages.has(saved)) micLanguage = saved;
} catch {}

function micPicker() {
  const select = el('select',{label:'Microphone language'},
    ...Array.from(micLanguages,([value,name])=>el('option',{value},name)));
  select.value = micLanguage;
  select.onchange = () => {
    micLanguage = select.value;
    $('#mic').title = `Dictate · ${micLanguages.get(micLanguage)}`;
    try { localStorage.setItem('marvin.micLanguage',micLanguage); } catch {}
  };
  return el('label',{class:'mic-language'},'Microphone',select);
}

function recognition() {
  if (!state?.whisper) return;
  return localRecognition(async (pcm,language,signal)=>{
    const headers={'Content-Type':'application/octet-stream'};
    if (token) headers.Authorization=`Bearer ${token}`;
    const res=await fetch(`/api/transcribe?lang=${language}`,{method:'POST',headers,body:pcm,signal});
    if (res.status===422) throw new Error('Uncertain language',{cause:'uncertain-language'});
    if (!res.ok) throw Error('Transcription failed');
    return (await res.json()).text;
  },()=>micLanguage);
}

function voice(message) {
  if (call?.docked) call.end();
  if (call) return;
  stopMic();
  callBotId = current;
  const owner=current;
  const channel=()=>computer?'computer':'voice';
  const report = message?.channel==='call';
  const playing = report ? bubbles.get(`${current}:${message.id}`)?.article : null;
  const dock=$('#report-player');
  const finish=trackTranscript(playing,dock,'reading');
  call = startCall({bot:bot(),avatar:avatar(bot(),105),initial:message && speechText(message),initialJobId:message?.jobId,
    recognition:recognition(),micPicker:state.whisper ? micPicker : null,report,reportHost:dock,hasChatDraft:()=>owner===current && !!trimCommand(draft.value),
    startMuted:!!message,send:(...args)=>sendVoice(owner,channel(),...args),onEnd:unsent=>{
    finish?.();
    call = null;
    if (unsent.length && state.bots.some(b=>b.id===owner)) {
      const turns=voiceDrafts.get(owner) || [];
      for (const turn of unsent) {
        turn.channel ??= channel();
        if (!turn.preferredId || !turns.some(item=>item.preferredId===turn.preferredId)) turns.push(turn);
      }
      voiceDrafts.set(owner,turns);
      renderRecovery();
      conversations();
    }
    incoming();
  }});
  if (report) {
    const index=reports.findIndex(({msg})=>msg.botId===owner && msg.id===message.id);
    if (index>=0) reports.splice(index,1);
  }
  incoming();
  playing?.scrollIntoView?.({block:'nearest'});
}

let offer;
function reportLength(text,speed) {
  const seconds=Math.max(1,Math.round(Array.from(text).length/(15*(speed || 1))));
  return seconds<60 ? `≈${seconds} sec` : `≈${Math.round(seconds/60)} min`;
}

function incoming() {
  const n = $('#incoming');
  while (reports.length && !state.bots.some(b=>b.id===reports[0].msg.botId)) reports.shift();
  const next=call || sheet.open ? null : reports[0];
  const article=next && bubbles.get(`${next.owner.id}:${next.msg.id}`)?.article;
  const away=next && (next.owner.id!==current || (phone.matches && !$('#shell').classList.contains('chat')));
  if (offer && offer.report===next && offer.article===article && offer.away===away && !n.hidden) return;
  offer?.finish?.();
  offer=null;
  if (!next) { n.hidden = true; n.replaceChildren(); return; }
  const {msg,owner} = next;
  offer={report:next,article,away,finish:trackTranscript(article,n,'offered')};
  n.hidden = false;
  const transcript=speechText(msg);
  const title=transcript.split('\n',1)[0].trim();
  const estimate=el('span',{test:'report-estimate'},reportLength(transcript,owner.speed));
  n.replaceChildren(avatar(owner,45),el('span',{},el('small',{},el('span',{},'Incoming report'),' · ',estimate,el('span',{class:'listen-state'},'Mic off')),el('strong',{},owner.name),
    el('span',{class:'report-title'},title),el('span',{class:'preview'},transcript.replace(/\n+/,' · ').replace(/\s+/g,' ')),
    away && el('small',{class:'report-destination'},`Opens ${owner.name}’s chat`)),
    action('Dismiss','close',()=>{
      if (offer?.report!==next) return;
      reports.shift();
      incoming();
    },{class:'dismiss-report',label:'Dismiss report'}),
    action('Play report','play',()=>{
      if (offer?.report!==next) return;
      select(owner.id);
      voice(msg);
    },{class:'primary',label:`Play report from ${owner.name}`}));
}

function stopMic() {
  stopDictation?.();
  stopDictation = null;
  draft.required = true;
  composeState();
  if ($('#mic').classList.contains('recording')) $('#mic').replaceChildren(icon('mic'));
  $('#mic').classList.remove('recording');
  $('#mic').setAttribute('aria-label','Dictate');
  $('#mic').title = state?.whisper ? `Dictate · ${micLanguages.get(micLanguage)}` : 'Dictate';
  $('#dictation-status').hidden = true;
}
function find(value='') {
  $('#chat-search').classList.remove('global-hits');
  $('#chat-search').hidden=false;
  $('#find').setAttribute('aria-expanded','true');
  $('#query').value=value;
  $('#query').focus();
  searchChat();
}
function searchChat() {
  matches[matchIndex]?.classList.remove('match-current');
  matchIndex=-1;
  thread();
  showMatch(0);
}
function showMatch(step,jump=true) {
  const count=matches.length;
  if (count) matchIndex=Math.max(0,Math.min(count-1,matchIndex+step));
  $('#previous').disabled=matchIndex<=0;
  $('#next').disabled=matchIndex>=count-1;
  $('#latest').hidden=count<2;
  $('#latest').disabled=matchIndex>=count-1;
  $('#clear-query').hidden=!$('#query').value;
  $('#matches').textContent=count ? `${matchIndex+1} of ${count}` : $('#query').value.trim() ? '0 found' : '';
  matches.forEach((article,i)=>article.classList.toggle('match-current',i===matchIndex));
  if (jump && count) matches[matchIndex].querySelector('mark')?.scrollIntoView?.({block:'center'});
}
function hideFind() {
  const wasOpen = !$('#chat-search').hidden;
  if ($('#chat-search').classList.contains('global-hits')) {
    $('#search').value='';
    $('#chat-search').classList.remove('global-hits');
    conversations();
  }
  $('#chat-search').hidden=true;
  $('#find').setAttribute('aria-expanded','false');
  $('#query').value='';
  thread(true);
  if (wasOpen) (phone.matches ? $('#more') : draft).focus();
}

function startDictation(retry = false) {
  if (call?.docked) call.end();
  const prefix = draft.value;
  const local = recognition();
  $('#mic').classList.add('recording');
  $('#mic').replaceChildren(icon('stop'));
  $('#mic').setAttribute('aria-label','Stop dictation');
  $('#mic').title = 'Stop dictation';
  const preview = text=>{
    const before = local ? draft.value : prefix;
    draft.value = before + (before && !/\s$/.test(before) ? ' ' : '') + text;
    updateDraft();
  };
  stopDictation = dictate(bot().language,(text,phrase)=>{
    preview(local ? phrase : text);
    if (!local) stopMic();
  },err=>{stopMic(); notify(err.message);},(status,canRetry)=>{
    const label = $('#dictation-status');
    label.querySelector('span').textContent = local ? `${status} · ${micLanguages.get(micLanguage)}` : status;
    $('#retry-dictation').hidden = !canRetry;
    label.hidden = false;
  },retry,{meter:$('#dictation-meter'),preview,recognition:local,onWarning:message=>notify(message)});
  draft.required = !stopDictation?.finish;
  composeState();
  if (!$('#mic').classList.contains('recording')) stopMic();
}
function finishDictation() {
  const session = stopDictation;
  if (!session?.finish) {
    stopMic();
    return true;
  }
  if (!session.finishing) {
    $('#mic').disabled = true;
    $('#dictation-status span').textContent = 'Finishing dictation…';
    session.finishing = session.finish().then(ok=>{
      if (session !== stopDictation) return false;
      stopMic();
      if (!ok) notify('Part of your dictation was unclear. Review the draft before sending.');
      return ok;
    });
  }
  return session.finishing;
}
$('#mic').onclick = () => {
  if (!stopDictation) startDictation();
  else finishDictation();
};
$('#retry-dictation').onclick = () => {
  stopMic();
  startDictation(true);
};

$('#compose').onsubmit = async e => {
  e.preventDefault();
  if ($('#send').disabled || !state) return;
  const id = current, mode = computer, edits = draftEdits;
  $('#send').disabled=true;
  try {
    if (stopDictation && !await finishDictation()) return;
    const text = draft.value, submitted = drafts.get(id);
    if (!trimCommand(text) || !state || id!==current || mode!==computer || edits!==draftEdits) return;
    outgoingDraft = submitted;
    composeState();
    await send(text);
    if (drafts.get(id)!==submitted) return;
    drafts.delete(id);
    if (id===current && draft.value===text) {
      draft.value='';
      composeState();
      hideFind();
      draft.focus();
    } else conversations();
  } catch (err) { notify(err.message); }
  finally {
    outgoingDraft = undefined;
    $('#send').disabled=false;
    composeState();
  }
};
draft.oninput = () => {
  draftEdits++;
  if (stopDictation && !stopDictation.finish) stopMic();
  updateDraft();
};
draft.onkeydown = e => {
  if (e.key==='Enter' && !e.shiftKey && !e.isComposing && !phone.matches) {
    e.preventDefault();
    $('#compose').requestSubmit();
  }
};
$('#create').onclick = ()=>editBot(services);
$('#profile').onclick = ()=>showProfile();
$('#settings').onclick = ()=>state ? settings(services) : refresh();
$('#call').onclick = ()=>voice();
$('#find').onclick = ()=>$('#chat-search').hidden ? find() : hideFind();
$('#global-summary').onclick = ()=>{
  $('#search').value='';
  $('#chat-search').classList.remove('global-hits');
  conversations();
  $('#query').focus();
};
$('#query').oninput = ()=>{
  if ($('#chat-search').classList.contains('global-hits')) {
    $('#search').value='';
    $('#chat-search').classList.remove('global-hits');
    conversations();
  }
  searchChat();
};
$('#query').onkeydown = event=>{
  if (event.key==='Enter' && !event.isComposing) {
    event.preventDefault();
    showMatch(event.shiftKey?-1:1);
  }
};
$('#previous').onclick = ()=>showMatch(-1);
$('#next').onclick = ()=>showMatch(1);
$('#latest').onclick = ()=>showMatch(matches.length);
$('#clear-query').onclick = ()=>find();
$('#close-search').onclick = hideFind;
$('#back').onclick = ()=>{
  stopMic();
  if (call?.docked) call.end();
  $('#shell').classList.remove('chat');
  if (state) conversations();
  if (!$('#incoming').hidden) incoming();
};
$('#search').oninput = ()=>{
  if (!state) return;
  conversations();
  if (!bot()) return;
  const term=$('#search').value.trim();
  const global=!phone.matches && !!term && state.messages.some(m=>m.botId===current && m.text.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
  $('#chat-search').classList.toggle('global-hits',global);
  if (global) {
    $('#global-summary').replaceChildren(icon('edit',15),'Edit in this chat');
    $('#global-summary').setAttribute('aria-label',`Edit in this chat: ${term}`);
  }
  $('#chat-search').hidden=!global;
  $('#find').setAttribute('aria-expanded',String(global));
  $('#query').value=global ? term : '';
  searchChat();
};
$('#search').onkeydown=event=>{
  if (event.key==='Enter' && !event.isComposing && $('#chat-search').classList.contains('global-hits')) {
    event.preventDefault();
    showMatch(event.shiftKey?-1:1);
  }
};
$('#more').onclick = e => openMenu($('#menu'),e.currentTarget,[
  action('Edit bot','edit',()=>editBot(services,bot())),
  action('Find in chat','search',()=>find()),
  action('Memory','memory',()=>showProfile('memory')),
  action('Skills','skills',()=>showProfile('skill')),
  action('Routines','clock',()=>showProfile('routine')),
  action('Workflows','flows',graph)
]);
$('#actions').onclick = e => openMenu($('#shortcuts'),e.currentTarget,[
  state.whisper && micPicker(),
  action(computer?'Leave computer mode':'Computer mode','screen',()=>setComputer(!computer)),
  action('New reminder','clock',newRoutine),
  action('Save a rule','memory',()=>editItem(services,bot(),'memory')),
  action('Run a workflow','flows',graph),
  action('Sessions','terminal',()=>quick('/sessions')),
  action('Connections','settings',()=>settings(services))
]);
sheet.addEventListener('close',incoming);
sheet.addEventListener('beforetoggle',e=>{
  if (e.newState==='open') {
    stopMic();
    if (call?.docked) call.end();
  }
});
sheet.onclick = e => {
  if (e.target !== sheet) return;
  const r = sheet.getBoundingClientRect();
  if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) sheet.close();
};
document.addEventListener('keydown',e=>{
  if (document.querySelector('dialog:modal')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='k') {
    e.preventDefault();
    if (phone.matches) $('#back').click();
    $('#search').focus();
  }
  if (e.key==='Escape' && !$('#chat-search').hidden && !document.querySelector(':popover-open')) {
    e.preventDefault();
    hideFind();
  }
});
document.addEventListener('visibilitychange',()=>{if (document.hidden) stopMic(); else refresh();});
refresh();

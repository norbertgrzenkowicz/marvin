import { $, el, avatar, action, icon, iconButton, notify, panel } from './ui.js';
import { createVoicePlayer } from './voice/player.js';
import { workflowDrafts } from './graph/index.js';
import { recipientName } from './graph/model.js';

const sheet = $('#sheet');
const tabs = {
  memory:['Memory','memories','memory','rule','Save a preference here or say “Remember that…” in chat.'],
  skill:['Skills','skills','skills','skill','Give this bot instructions for work you do often.'],
  routine:['Routines','routines','clock','routine','Schedule a reminder or a check here, or type “Call me in 30 minutes, check the build” in chat.'],
  flow:['Workflows','flows','flows','workflow','Add a step for each task. For example, have Scout collect notes, then ask Marvin to summarize them.']
};
const colors = ['#ff8766','#65cdb1','#b098ff','#72b7ff','#f7ca5d','#fd93c0'];
const linkedWorkflows = (state,id) => state.flows.filter(flow=>flow.botId!==id && flow.nodes.some(n=>n.botId===id));
const lineBreak = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
export const roleTitle = bot => (bot.role || '').split(lineBreak,1)[0];
const intervals = [[0,'Once'],[60,'Every minute'],[600,'Every ten minutes'],[3600,'Hourly'],[86400,'Daily'],[604800,'Weekly']];
const label = (name,input) => el('label',{class:'field'},el('span',{},name),input);
const hint = text => el('p',{class:'hint'},text);
const input = (value='',props={}) => el('input',{value,required:true,...props});
const check = (name,checked,detail) => el('label',{class:'switch'},
  el('span',{},name,detail && el('small',{},detail)),el('input',{type:'checkbox',checked}));
const picker = (options,value) => {
  const select = el('select',{},options.map(([id,text])=>el('option',{value:id},text)));
  select.value=String(value);
  return select;
};

function showSheet(title, content, onBack) {
  const {header,signal} = panel(title,...content);
  sheet.scrollTop=0;
  header.className='sheet-head';
  if (onBack) {
    header.prepend(iconButton('Back to profile','back',onBack));
  }
  header.onpointerdown=e=>{
    if (!e.isPrimary || e.button || e.target.closest('button') || !matchMedia('(max-width:720px)').matches) return;
    header.setPointerCapture(e.pointerId);
    const reduced=matchMedia('(prefers-reduced-motion:reduce)').matches;
    header.onpointermove=move=>{
      if (move.pointerId!==e.pointerId || reduced) return;
      sheet.style.transform=`translateY(${Math.max(0,move.clientY-e.clientY)}px)`;
    };
    header.onpointerup=header.onlostpointercapture=end=>{
      if (end.pointerId!==e.pointerId) return;
      header.onpointermove=header.onpointerup=header.onlostpointercapture=null;
      sheet.style.transform='';
      if (end.type!=='pointerup') return;
      const dy=end.clientY-e.clientY;
      if (dy>Math.abs(end.clientX-e.clientX) && (dy>80 || (dy>30 && dy/(end.timeStamp-e.timeStamp)>.5))) sheet.close();
      else if (!reduced && dy>0) sheet.animate([{transform:`translateY(${dy}px)`},{transform:'none'}],{duration:160,easing:'ease-out'});
    };
  };
  return signal;
}

function form(title, content, save, test, onBack) {
  const button = el('button',{class:'solid',test},'Save');
  const error = el('p',{class:'problem',role:'alert'});
  const f = el('form',{class:'fields'},content,error,button);
  f.onsubmit = async e => {
    e.preventDefault();
    if (button.disabled || f.querySelector('.confirm-remove')) return;
    f.inert=button.disabled=true;
    try { await save(); }
    catch (err) {
      error.textContent=err.message;
      error.scrollIntoView({block:'nearest'});
    }
    finally { f.inert=button.disabled=false; }
  };
  return showSheet(title,[f],onBack);
}

export function editBot(api, existing, onBack) {
  if (existing) {
    existing=api.state.bots.find(item=>item.id===existing.id);
    if (!existing) return;
  }
  const unused = colors.find(color=>!api.state.bots.some(item=>item.color.toLowerCase()===color));
  const b = existing ? {...existing} : {
    name:'',color:unused || colors[api.state.bots.length%colors.length],role:'',language:'en-US',
    voice:'ivona:jacek',speed:1,notify:true,provider:api.state.bots[0].provider
  };
  const name = input(b.name,{test:'bot-name',maxLength:60,placeholder:'e.g. Atlas',autocomplete:'off'});
  const title=roleTitle(b);
  const suffix=(b.role || '').slice(title.length);
  const role=input(title,{test:'bot-role',required:false,placeholder:'e.g. Travel planner',autocomplete:'off'});
  const instructions=el('textarea',{test:'bot-instructions',value:suffix.replace(lineBreak,''),rows:2,placeholder:'What should this bot do?'});
  const initialInstructions=instructions.value;
  const identity=el('div',{class:'bot-fields'},label('Name · Required',name),label('Role · Chat subtitle',role));
  const guidance=hint('Which sources can it use? What should it avoid?');
  guidance.id='role-guidance';
  instructions.setAttribute('aria-describedby',guidance.id);
  const palette = el('div',{class:'palette'});
  const preview = el('div',{class:'identity'});
  function paint() {
    preview.replaceChildren(avatar(b,60));
    palette.replaceChildren(...colors.map((color,i)=>{
      const selected = b.color.toLowerCase()===color;
      const users=api.state.bots.filter(bot=>bot.id!==b.id && bot.color.toLowerCase()===color);
      const circle = el('button',{type:'button',label:['Coral','Mint','Lilac','Sky','Honey','Rose'][i],onclick:()=>{
        b.color=color;paint();updateSave();palette.children[i].focus();
      }},avatar({color},30));
      circle.setAttribute('aria-pressed',String(selected));
      if (users.length) {
        circle.title=`Also used by ${users.map(bot=>bot.name).join(', ')}`;
        circle.setAttribute('aria-description',circle.title);
        circle.append(icon('person',18));
      }
      return circle;
    }));
  }
  paint();
  const language = picker([['en-US','English'],['pl-PL','Polski']],b.language);
  const voice = el('output',{class:'fixed-voice',test:'bot-voice'},icon('lock',16),'Jacek · IVONA');
  const rate = el('input',{type:'range',min:0.6,max:1.6,step:0.1,value:b.speed,label:'Speech speed'});
  const value = el('output');
  const route = api.state.jacek==='local' ? null : hint('IVONA Jacek isn’t configured on the server.');
  const status = el('span',{class:'hint',role:'status'});
  const test = action('Test voice','play',togglePreview,{class:'pill',test:'test-voice'});
  let player;
  function stopPreview(message='') {
    player?.close();
    player=null;
    test.replaceChildren(icon('play',18),'Test voice');
    status.textContent=message;
  }
  function togglePreview() {
    if (player) return stopPreview();
    api.stopMic();
    test.replaceChildren(icon('stop',18),'Stop');
    status.textContent='Preparing…';
    player=createVoicePlayer({speed:Number(rate.value)},{
      isHidden:()=>document.hidden || !sheet.open || !advanced.open,
      onHidden:stopPreview,onEnd:stopPreview,onError:stopPreview,
      onStart:notice=>{status.textContent=notice || 'Playing…';}
    });
    player.preview();
  }
  language.onchange=()=>stopPreview();
  rate.oninput=()=>stopPreview();
  const provider = picker(api.state.providers.map(p=>[p.id,p.name+(p.available?'':' · Unavailable')]),b.provider);
  const calls = check('Incoming reports',b.notify);
  const callStatus=el('small');
  calls.firstChild.append(callStatus);
  calls.onchange=()=>{callStatus.textContent=calls.lastChild.checked?'On · Get in-app calls for reminders and routine results.':'Off · Reminders and routine results stay in chat.';};
  calls.onchange();
  const voiceSummary=el('small');
  const connectionSummary=el('small');
  const advanced = el('details',{},el('summary',{test:'voice-settings'},'Voice',voiceSummary),el('div',{class:'fields voice-fields'},
    el('div',{class:'voice-pickers'},label(api.state.whisper?'Bot language':'Listening language',language),label('Polish voice · Fixed',voice)),route,
    hint('Jacek always speaks Polish. Preview speed before saving.'),
    el('div',{class:'voice-speed'},el('div',{class:'switch'},'Speed',rate,value),el('div',{class:'voice-test'},test)),status));
  const providerHint=hint('');
  const connections = el('details',{},el('summary',{},'Connections',connectionSummary),
    el('div',{class:'fields'},label('Provider',provider),providerHint));
  const summarize=()=>{
    value.textContent=`${Number(rate.value).toFixed(1)}×`;
    voiceSummary.textContent=`${language.value==='pl-PL'?'Polish':'English'} ${api.state.whisper?'bot':'input'} · Polish voice: Jacek · ${value.textContent}`;
    const selected=api.state.providers.find(p=>p.id===provider.value);
    connectionSummary.textContent=selected ? `${selected.name} · ${selected.available?'Ready':'Offline'}` : b.provider;
    providerHint.textContent=provider.value==='local'?'Local commands work offline. For open-ended questions, choose another provider.':'';
  };
  summarize();
  provider.onchange=summarize;
  language.addEventListener('change',summarize);
  rate.addEventListener('input',summarize);
  advanced.ontoggle=()=>{
    if (!advanced.open) stopPreview();
    else test.scrollIntoView({block:'nearest'});
  };
  const legend=api.state.bots.some(bot=>bot.id!==b.id && colors.includes(bot.color?.toLowerCase())) &&
    el('small',{class:'avatar-legend'},icon('person',15),'Used by another bot · Initials in Chats');
  const appearance=el('div',{class:'bot-appearance'},preview,el('div',{},palette,legend));
  const roleText=()=>role.value+(instructions.value===initialInstructions?suffix:instructions.value?'\n'+instructions.value:'');
  const changes=()=>({name:name.value.trim(),role:roleText(),color:b.color,
    language:language.value,speed:Number(rate.value),notify:calls.lastChild.checked,provider:provider.value});
  const original=changes();
  const signal = form(existing?`Edit ${existing.name}`:'New bot',[appearance,identity,label('Instructions',instructions),guidance,advanced,connections,existing && calls],async()=>{
    stopPreview();
    const {id} = await api.post('/api/bot',{...b,...changes()});
    if (signal.aborted) return;
    sheet.close();
    if (!existing) api.select(id);
  },'save-bot',onBack);
  const saveButton=sheet.querySelector('[data-testid="save-bot"]');
  if (!existing) saveButton.textContent='Create';
  const editor=saveButton.form;
  const header=sheet.querySelector('.sheet-head');
  if (existing) header.querySelector('h2').title=existing.name;
  const exit=action('Cancel',null,onBack || (()=>sheet.close()),{class:'cancel-edit'});
  header.replaceChildren(exit,header.querySelector('h2'),saveButton);
  editor.prepend(header);
  editor.classList.add('bot-editor');
  function updateSave() {
    const values=changes();
    saveButton.disabled=!values.name || !!existing && Object.keys(values).every(key=>values[key]===original[key]);
  }
  editor.addEventListener('input',updateSave);
  editor.addEventListener('change',updateSave);
  updateSave();
  if (existing) {
    sheet.dataset.owner=b.id;
    const inventory=el('div',{class:'inventory'},el('span',{class:'inventory-title'},'Saved separately'));
    const list=el('div',{class:'inventory-list',id:'inventory-list',hidden:true});
    let selected;
    const sections=Object.entries(tabs).map(([kind,[title,key,glyph,,tip]])=>{
      const count=el('span');
      const toggle=action(title,glyph,()=>{
        selected=selected===kind ? null : kind;
        counts();
      },{class:'inventory-item'});
      toggle.append(count,icon('down',14));
      toggle.setAttribute('aria-controls',list.id);
      inventory.append(toggle);
      return {toggle,count,kind,key,tip};
    });
    const counts=()=>{
      const state=api.state;
      list.hidden=!selected;
      for (const {toggle,count,kind,key,tip} of sections) {
        const owned=state[key].filter(x=>x.botId===b.id);
        const linked=kind==='flow' ? linkedWorkflows(state,b.id) : [];
        count.textContent=linked.length ? `${owned.length} owned · ${linked.length} linked` : String(owned.length);
        toggle.setAttribute('aria-expanded',String(selected===kind));
        if (selected!==kind) continue;
        const items=[...owned.map(item=>item.key || item.name),
          ...linked.map(flow=>`${flow.name} · ${state.bots.find(bot=>bot.id===flow.botId)?.name}’s workflow`)];
        list.replaceChildren(...(items.length?items:[tip]).map(hint));
      }
    };
    counts();
    sheet.addEventListener('snapshot',counts,{signal});
    calls.after(inventory,list);
    const placement=action('',null,async()=>{
      stopPreview();
      const next=hidden?'normal':'hidden';
      editor.inert=true;
      try {
        await api.post('/api/placement',{id:b.id,placement:next});
        if (!signal.aborted) showPlacement(api.state.bots.find(item=>item.id===b.id)?.placement);
      } catch (err) {
        if (!signal.aborted) editor.querySelector('.problem').textContent=err.message;
      } finally {
        editor.inert=false;
        if (!signal.aborted) placement.focus({preventScroll:true});
      }
    },{class:'place-bot',test:'place-bot'});
    let hidden;
    function showPlacement(value) {
      hidden=value==='hidden';
      placement.replaceChildren(icon(hidden?'show':'hide',18),hidden?'Show bot':'Hide bot');
    }
    showPlacement(b.placement);
    sheet.addEventListener('placement',()=>showPlacement(api.state.bots.find(item=>item.id===b.id)?.placement),{signal});
    const remove=action('Delete bot','trash',()=>{
      stopPreview();
      confirmDeleteBot(api,b);
    },{class:'delete-bot',test:'delete-bot'});
    const hideNote=hint('Takes effect immediately. Restore from Hidden bots in Chats. Routines and notifications stay active.');
    const deleteNote=hint('Permanently removes this bot and its data.');
    hideNote.id='placement-hint';
    deleteNote.id='deletion-hint';
    placement.setAttribute('aria-describedby',hideNote.id);
    remove.setAttribute('aria-describedby',deleteNote.id);
    editor.append(el('div',{class:'remove-bot',role:'group',label:'Manage bot'},
      el('span',{class:'inventory-title'},'Manage bot'),placement,hideNote,remove,deleteNote));
  }
  signal.addEventListener('abort',()=>stopPreview(),{once:true});
  sheet.addEventListener('disconnect',()=>stopPreview(),{signal});
  document.addEventListener('visibilitychange',()=>{if (document.hidden) stopPreview();},{signal});
  window.addEventListener('pagehide',()=>stopPreview(),{signal});
  (existing ? exit : name).focus({preventScroll:true});
}

export function confirmDeleteBot(api,b,restoreFocus) {
  const saved=api.state.bots.find(item=>item.id===b.id);
  if (!saved) return;
  api.stopMic();
  const error=el('p',{id:'delete-error',class:'problem',role:'alert'});
  const cancel=action('Cancel',null,()=>dialog.close(),{class:'pill',autofocus:true});
  const hide=action('Hide instead','hide',async()=>{
    for (const button of dialog.querySelectorAll('button')) button.disabled=true;
    hide.textContent='Hiding…';
    try {
      await api.post('/api/placement',{id:saved.id,placement:'hidden'});
      dialog.close();
    } catch (err) {
      for (const button of dialog.querySelectorAll('button')) button.disabled=false;
      hide.replaceChildren(icon('hide',18),'Hide instead');
      syncReview();
      error.textContent=err.message;
      hide.focus();
    }
  },{class:'hide-instead'});
  const alternative=el('section',{class:'alternative'},hide,el('small',{id:'hide-detail'},'Restore from Hidden bots in Chats. Routines and notifications stay active.'));
  hide.setAttribute('aria-describedby','hide-detail');
  function reopen() {
    dialog.addEventListener('close',()=>confirmDeleteBot(api,saved,restoreFocus),{once:true});
    dialog.close();
  }
  function offerRepair(flow,owner) {
    error.className='guidance';
    error.textContent=`Reassign ${saved.name}’s steps in “${flow.name}”. ${owner.name} keeps the workflow and all other steps.`;
    if (alternative.parentNode) alternative.before(error);
    error.after(action('Open workflow',null,()=>{
      dialog.close();
      api.graph({owner,initialFlowId:flow.id,keepEditor:true,reassignBotId:saved.id,
        onRepaired:()=>confirmDeleteBot(api,saved,restoreFocus)});
    },{class:'solid'}));
  }
  const confirm=action('Delete',null,async()=>{
    syncReview();
    if (confirm.disabled) return;
    error.textContent='';
    hide.disabled=cancel.disabled=confirm.disabled=true;
    confirm.textContent='Deleting…';
    try {
      await api.post('/api/remove',{kind:'bot',id:saved.id,expectedName:saved.name,expectedCounts});
      dialog.close();
      const notice=$('#bot-notice');
      delete notice.dataset.owner;
      delete notice.dataset.name;
      notify(`${saved.name} deleted.`,notice);
    } catch (err) {
      if (err.status===409 && err.reason==='inventory') {
        changed=true;
        await api.refresh();
        cancel.disabled=hide.disabled=false;
        confirm.textContent='Delete';
        syncReview();
        cancel.focus();
        return;
      }
      cancel.disabled=false;
      if ([400,404,409].includes(err.status)) {
        dialog.querySelector('h2').textContent=err.status===404?'Bot not found':err.status===409?'Bot renamed':`Can’t delete ${saved.name}`;
        dialog.querySelector('#delete-detail').hidden=true;
        if (!err.blockingFlowId) alternative.remove();
        else hide.disabled=false;
        dialog.setAttribute('aria-describedby',error.id);
        cancel.textContent='Close';
        confirm.remove();
        if (err.status===409 || err.blockingFlowId) await api.refresh();
        if (!dialog.open) return;
        const flow=api.state.flows.find(item=>item.id===err.blockingFlowId);
        const owner=flow && api.state.bots.find(item=>item.id===flow.botId);
        if (owner) offerRepair(flow,owner);
        else error.textContent=err.message;
        const renamed=api.state.bots.find(item=>item.id===saved.id && item.name!==saved.name);
        if (err.status===409 && renamed) {
          error.className='guidance';
          error.textContent=`“${saved.name}” is now “${renamed.name}”. Review the new name before deleting.`;
          cancel.before(action('Review new name',null,reopen,{class:'solid'}));
        }
      } else {
        error.textContent=err.status ? err.message : 'Couldn’t reach Marvin. Check your connection and try again.';
        hide.disabled=confirm.disabled=false;
        confirm.textContent='Delete';
        syncReview();
      }
      dialog.querySelector('button').focus();
    }
  },{class:'pill destructive'});
  const inventory=()=>Object.fromEntries(Object.entries(tabs).map(([kind,[,key]])=>
    [kind,api.state[key].filter(item=>item.botId===saved.id).length]));
  const expectedCounts=inventory();
  const owned=el('p',{class:'owned-items'});
  const consequence=el('p',{},'This permanently deletes this bot’s chat, memory, skills, routines and workflows. Drafts and scheduled calls are also removed.');
  const external=el('p',{class:'hint'},'Files, sign-ins and changes outside Marvin stay.');
  const notice=el('p',{class:'review-notice',role:'status',hidden:true});
  const review=action('Review deletion',null,reopen,{class:'solid',hidden:true});
  let changed=false;
  function syncReview() {
    if (!confirm.isConnected || cancel.disabled) return;
    const offline=$('#shell').classList.contains('offline');
    const counts=inventory();
    const deltas=Object.keys(counts).filter(kind=>counts[kind]!==expectedCounts[kind])
      .map(kind=>`${tabs[kind][0]}: ${expectedCounts[kind]} → ${counts[kind]}`);
    changed ||= deltas.length>0;
    if (changed && !confirm.hidden) {
      dialog.querySelector('h2').textContent=`Counts changed for ${saved.name}`;
      consequence.textContent='Nothing has been deleted. This bot’s saved items changed.';
      external.hidden=confirm.hidden=true;
      cancel.textContent='Close';
    }
    const summary=Object.entries(tabs).flatMap(([kind,[,,,unit]])=>{
      const count=counts[kind];
      if (!offline && count!==expectedCounts[kind]) return [];
      return count ? [`${count} ${kind==='memory'?'memory ':''}${unit}${count===1?'':'s'}`] : [];
    }).join(' · ');
    owned.hidden=!summary && (!changed || deltas.length>0);
    owned.textContent=summary || 'No saved rules, skills, routines or workflows.';
    confirm.disabled=offline || changed;
    review.hidden=!changed;
    review.disabled=offline;
    notice.hidden=!changed && !offline;
    const message=offline?'Reconnecting… Delete needs current details.':changed?
      [...deltas,'Review deletion to check the latest totals.'].join('\n'):'';
    if (notice.textContent!==message) notice.textContent=message;
  }
  const dialog=el('dialog',{id:'delete-confirmation'},
    el('header',{},avatar(saved,44),el('h2',{id:'delete-title'},`Delete ${saved.name}?`)),
    el('section',{id:'delete-detail'},
      owned,consequence,external),
    saved.placement!=='hidden' && alternative,
    error,notice,el('p',{class:'cannot-undo'},'Deletion can’t be undone.'),el('div',{},cancel,review,confirm));
  dialog.dataset.owner=saved.id;
  dialog.setAttribute('aria-labelledby','delete-title');
  dialog.setAttribute('aria-describedby','delete-detail');
  const [linked]=linkedWorkflows(api.state,saved.id);
  const owner=linked && api.state.bots.find(item=>item.id===linked.botId);
  if (owner) {
    dialog.querySelector('h2').textContent=`Before deleting ${saved.name}`;
    dialog.querySelector('#delete-detail').remove();
    dialog.setAttribute('aria-describedby',error.id);
    confirm.remove();
    offerRepair(linked,owner);
  }
  dialog.oncancel=e=>{if (cancel.disabled) e.preventDefault();};
  dialog.onclose=()=>{
    dialog.remove();
    if (document.activeElement===document.body) restoreFocus?.();
  };
  document.body.append(dialog);
  dialog.addEventListener('snapshot',syncReview);
  syncReview();
  dialog.showModal();
}

function confirmRemoval(host, name, remove, trigger) {
  const original=[...host.childNodes];
  const cancel=action('Cancel',null,()=>{
    host.replaceChildren(...original);
    trigger.focus();
  },{class:'pill'});
  const confirm=action('Remove now','trash',async()=>{
    cancel.disabled=confirm.disabled=true;
    try { await remove(); }
    catch (err) {
      error.textContent=err.message;
      cancel.disabled=false;
      confirm.disabled=err.status===409;
      if (confirm.disabled) cancel.focus();
    }
  },{class:'pill'});
  const error=el('p',{class:'problem',role:'alert'});
  host.replaceChildren(el('div',{class:'confirm-remove'},el('span',{},`Remove ${name}?`),cancel,confirm,error));
  cancel.focus();
}

export function profile(api,b,active='memory') {
  b=api.state.bots.find(item=>item.id===b.id);
  if (!b) return;
  const nav = el('nav',{class:'tabs',role:'tablist',label:'Bot profile'});
  const body = el('section',{class:'items',id:'profile-items',role:'tabpanel'});
  const back=()=>profile(api,b,active);
  const info = el('div',{class:'identity'},avatar(b,66),
    el('div',{},el('strong',{},b.name),el('p',{},roleTitle(b) || 'New bot')),
    iconButton('Edit bot','edit',()=>editBot(api,b,back)));
  let displayed;
  function records(kind) {
    const state=api.state;
    const items=state[tabs[kind][1]].filter(x=>x.botId===b.id);
    if (kind==='flow') return items.map(item=>({item,steps:[...new Set(item.nodes.map(n=>n.botId))].map(id=>
      recipientName(state.bots,state.bots.find(bot=>bot.id===id))).join(', ')}));
    if (kind!=='routine') return items.map(item=>({item}));
    const history=new Map();
    for (const job of state.jobs) {
      if (job.botId!==b.id || !job.routineId) continue;
      if (!history.has(job.routineId)) history.set(job.routineId,[]);
      history.get(job.routineId).push({at:job.at,status:job.status,error:job.error});
    }
    return items.map(item=>({item,runs:(history.get(item.id)||[]).sort((a,b)=>b.at-a.at)}));
  }
  function refreshRows() {
    if (active!=='flow' && active!=='routine' || body.querySelector('input:disabled')) return;
    const current=JSON.stringify(records(active));
    if (displayed===current) return;
    const focused=document.activeElement?.dataset.command;
    render(active);
    if (focused) (Array.from(body.querySelectorAll('[data-command]')).find(el=>el.dataset.command===focused)
      || nav.querySelector('[aria-selected=true]')).focus({preventScroll:true});
  }
  function render(kind) {
    active=kind;
    const [title,,glyph,unit,tip] = tabs[kind];
    body.dataset.testid = `${title.toLowerCase()}-panel`;
    body.setAttribute('aria-labelledby',`tab-${kind}`);
    for (const btn of nav.children) {
      const selected=btn.id===`tab-${kind}`;
      btn.setAttribute('aria-selected',String(selected));
      btn.tabIndex=selected?0:-1;
    }
    const items = records(kind);
    displayed=JSON.stringify(items);
    const expanded=new Set(Array.from(body.querySelectorAll('details[open]'),el=>el.dataset.routine));
    const rows = items.map(({item:x,steps,runs})=>{
      const row = el('div',{class:'item'});
      const schedule=()=>[x.call && 'In-app call',intervals.find(([s])=>s===(x.every||0))?.[1] || `Every ${x.every}s`,
        x.onlyChanges && 'Report changes only'].filter(Boolean).join(' · ');
      const detail=el('small',{},kind==='flow'?`${x.nodes.length} ${x.nodes.length===1?'step':'steps'} · ${steps}`:kind==='routine'?schedule():x.text);
      const edit = el('button',{type:'button',class:'item-text',onclick:()=>kind==='flow'?api.graph({owner:b,initialFlowId:x.id}):editItem(api,b,kind,x,back)},
        icon(kind==='routine' && x.call?'phone':glyph,18),el('span',{},el('strong',{},x.key||x.name),detail,kind==='routine' && el('small',{class:'routine-task'},'Task: ',x.text.replace(/^\/note /,'').replace(/^\/tool (\w+) \{\}$/,(_,tool)=>tool.replaceAll('_',' ')))),
        kind==='flow' ? el('span',{class:'flow-edit'},'Edit',icon('right',14)) : icon('right',16));
      edit.dataset.command=`edit-${x.id}`;
      row.append(edit);
      if (kind==='routine') {
        const nextRun=el('small');
        const showNext=()=>{
          nextRun.hidden=!x.enabled;
          nextRun.textContent=x.enabled ? 'Next '+new Date(x.due).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) : '';
        };
        showNext();
        detail.after(nextRun);
        const toggle = el('input',{type:'checkbox',checked:x.enabled,label:`Enable ${x.name}`});
        toggle.dataset.command=`toggle-${x.id}`;
        const status = el('span',{test:'routine-status'},x.enabled?'Active':'Paused');
        toggle.onchange=async()=>{
          toggle.disabled=true;
          try {
            const submitted={...x,enabled:toggle.checked,due:toggle.checked?Math.max(Date.now()+1000,x.due):x.due};
            await api.post('/api/routine',submitted);
            x=api.state.routines.find(r=>r.id===x.id) || submitted;
            toggle.checked=x.enabled;
            status.textContent=x.enabled?'Active':'Paused';
            detail.textContent=schedule();
            showNext();
          } catch (err) {toggle.checked=x.enabled; notify(err.message);}
          finally {
            toggle.disabled=false;
            if (row.isConnected) refreshRows();
          }
        };
        const summary=job=>`${new Date(job.at).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})} · ${job.status}`;
        edit.querySelector('span').append(el('small',{},runs.length ? `Last run · ${summary(runs[0])}` : 'No recent runs'));
        row.append(el('label',{class:'routine-switch'},toggle,status));
        if (runs.length) {
          const button=el('summary',{},`Recent runs · ${runs.length}`);
          button.dataset.command=`history-${x.id}`;
          const history=el('details',{test:'routine-history',class:'routine-history',open:expanded.has(x.id)},button,
            ...runs.map(job=>el('p',{},summary(job),job.error && el('small',{},job.error))));
          history.dataset.routine=x.id;
          return el('div',{},row,history);
        }
      } else if (kind==='flow') {
        const run=action('Run','play',()=>{
          const current=api.state.flows.find(flow=>flow.botId===b.id && flow.id===x.id);
          if (!row.isConnected || !current || current.revision!==x.revision) {
            refreshRows();
            return;
          }
          api.graph({owner:b,initialFlowId:x.id,runSaved:true});
        },{class:'pill run-saved',label:`Run ${x.name}`});
        run.dataset.command=`run-${x.id}`;
        row.append(run);
      } else row.append(iconButton(`Delete ${unit}`,'trash',e=>{
        confirmRemoval(row,x.key||x.name,async()=>{
          await api.post('/api/remove',{id:x.id,kind});
          if (row.isConnected) render(kind);
        },e.currentTarget);
      }));
      return row;
    });
    const drafts = kind==='flow' && workflowDrafts(b.id);
    const add = kind==='flow'?action(drafts.creating?'Resume new workflow':'New workflow',drafts.creating?'edit':'plus',
      ()=>api.graph({owner:b,create:true}),{class:'solid',test:'open-graph'}):
      action(`New ${unit}`,'plus',()=>editItem(api,b,kind,{},back),{class:'solid',test:`new-${kind}`});
    body.replaceChildren(...(items.length?rows:[hint(tip)]),add);
    if (drafts.editing) {
      body.append(action('Resume drafts','flows',()=>api.graph({owner:b}),{class:'subtle'}));
    }
  }
  for (const [kind,[title]] of Object.entries(tabs)) {
    const tab=action(title,null,()=>render(kind),{id:`tab-${kind}`,role:'tab',test:title.toLowerCase()});
    tab.setAttribute('aria-controls',body.id);
    nav.append(tab);
  }
  nav.onkeydown=e=>{
    const tab={ArrowLeft:e.target.previousElementSibling||nav.lastElementChild,ArrowRight:e.target.nextElementSibling||nav.firstElementChild,
      Home:nav.firstElementChild,End:nav.lastElementChild}[e.key];
    if (!tab) return;
    e.preventDefault();
    tab.click();
    tab.focus();
  };
  render(active);
  const signal=showSheet('Bot profile',[info,nav,body]);
  sheet.addEventListener('snapshot',refreshRows,{signal});
  sheet.dataset.owner=b.id;
  nav.querySelector('[aria-selected=true]').focus({preventScroll:true});
}

function localDate(ms) {
  const date = new Date(ms);
  return new Date(ms-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

export function editItem(api,b,kind,item={},onBack) {
  function returnToProfile() {
    const owner=api.state.bots.find(bot=>bot.id===b.id);
    if (owner && sheet.open && !signal.aborted) profile(api,owner,kind);
  }
  const unit=tabs[kind][3];
  const key=kind==='memory'?'key':'name';
  const name=input(item[key]||'',{maxLength:100,placeholder:kind==='memory'?'Example: Reports':'Name'});
  const isRoutine=kind==='routine';
  const isNote=isRoutine && item.text?.startsWith('/note ');
  const text=el('textarea',{value:isNote?item.text.slice(6):item.text||'',required:true,rows:3,maxLength:3500,placeholder:kind==='memory'?'Keep reports to one sentence.':'Instructions'});
  const fields=[label('Name',name),label(kind==='memory'?'Remember':isRoutine?'Message or task':'Instructions',text)];
  const due=input(localDate(item.due||Date.now()+600000),{type:'datetime-local'});
  const repeat=picker(intervals,item.every||0);
  if (repeat.value==='') repeat.add(new Option(`Every ${item.every} seconds`,item.every,true,true));
  const type=picker([['note','Remind me'],['run','Run a task'],['watch','Only report changes']],item.onlyChanges?'watch':item.text&&!isNote?'run':'note');
  const call=check('Call me in the app',!!item.call);
  if (isRoutine){
    const tip=hint('');
    type.onchange=()=>{
      const watch = type.value==='watch';
      repeat.options[0].disabled=watch;
      if (watch && repeat.value==='0') repeat.value='600';
      tip.textContent=watch?'Start with /sessions, /rex or /tool name {}. The first check sets a baseline.':'';
      text.placeholder=watch?'/sessions':type.value==='note'?'What should I remind you about?':'What should I do?';
    };
    type.onchange();
    fields.splice(1,0,label('Action',type));
    fields.push(tip,label('When',due),label('Repeat',repeat),call);
    if (item.id) fields.push(el('div',{class:'remove-routine'},action('Remove routine','trash',e=>{
      const saved=api.state.routines.find(r=>r.id===item.id && r.botId===b.id) ?? item;
      const expectedName=saved.name;
      confirmRemoval(e.currentTarget.parentNode,expectedName,async()=>{
        await api.post('/api/remove',{kind,id:item.id,expectedName});
        returnToProfile();
      },e.currentTarget);
    },{class:'subtle'})));
  }
  const signal=form(`${item.id?'Edit':'New'} ${unit}`,fields,async()=>{
    const body = {...item,botId:b.id,[key]:name.value.trim(),text:text.value.trim()};
    if (isRoutine){
      if (type.value==='note') body.text='/note '+body.text;
      Object.assign(body,{due:new Date(due.value).getTime(),every:Number(repeat.value),enabled:item.enabled??true,
        call:call.lastChild.checked,onlyChanges:type.value==='watch'});
    }
    await api.post('/api/'+kind,body);
    returnToProfile();
  },'save-item',onBack);
  sheet.dataset.owner=b.id;
  name.focus();
}

export function settings(api) {
  const tools=api.state.tools;
  const controls = el('div',{class:'fields connections'},
    el('h3',{},'Model providers'),...api.state.providers.filter(p=>p.id!=='local').map(p=>el('div',{class:'switch'},p.name,
      el('small',{class:p.available?'available':''},p.available?'CLI found':'Unavailable'))),
    hint('Sign in on the server. Choose a provider in each bot’s profile.'),
    el('h3',{},'Tools'),el('div',{class:'switch'},'OpenCode sessions',el('code',{},'/sessions')),
    el('div',{class:'switch'},'Rex terminals',el('code',{},'/rex')),
    ...tools.map(t=>el('div',{class:'tool'},el('strong',{},t.name),hint(t.description))),
    !tools.length && hint('For more tools, start Marvin with -mcp or -desktop and a configuration file.'),
    tools.some(t=>t.computer) && action('Use computer','screen',()=>{sheet.close();api.setComputer(true);},{class:'solid'}),
    sessionStorage.getItem('marvin-token') && action('Disconnect',null,()=>{sessionStorage.removeItem('marvin-token');location.reload();},{class:'pill'}));
  showSheet('Connections',[controls]);
}

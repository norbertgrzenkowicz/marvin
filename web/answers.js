import { action, el, icon, notify, copyText } from './ui.js';
import { clearPending, reportLine } from './sync.js';

const identifier = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(s);
const checkLabel = s => reportLine(s,100) && !s.endsWith(' ') && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} _().+–-]*$/u.test(s);
const unique = (items,key) => new Set(items.map(item=>item[key])).size === items.length;
const fields = (item,...keys) => item && Object.keys(item).length === keys.length && keys.every(k=>Object.hasOwn(item,k));

export function decodeAnswer(message) {
  const {answer,spoken,role,investigation} = message;
  if (role !== 'assistant' || !fields(answer,'version','blocks') || answer.version !== 1 ||
      !Array.isArray(answer.blocks) || ![2,3].includes(answer.blocks.length) ||
      (spoken !== undefined && !reportLine(spoken))) return null;
  const [comparison,sources,actions] = answer.blocks;
  if (!fields(comparison,'kind','before','after','rows') || comparison.kind !== 'comparison' ||
      !fields(sources,'kind','before','after') || sources.kind !== 'sources' ||
      !identifier(sources.before) || !identifier(sources.after) || sources.before === sources.after) return null;
  const {before,after,rows} = comparison;
  if (!Number.isSafeInteger(before) || before <= 0 || !Number.isSafeInteger(after) || after <= before || after > 2147483647 ||
      !Array.isArray(rows) || !rows.length || rows.length > 32 ||
      !rows.every(row=>fields(row,'label','before','after') && checkLabel(row.label) &&
        typeof row.before === 'boolean' && typeof row.after === 'boolean' && row.before !== row.after) ||
      new Set(rows.map(row=>row.label.toLowerCase())).size !== rows.length) return null;
  if (answer.blocks.length === 3) {
    if (!fields(actions,'kind','choices') || actions.kind !== 'actions' ||
        !identifier(message.botId) || !identifier(message.id)) return null;
    const {choices} = actions;
    if (!Array.isArray(choices) || !choices.length || choices.length > 8 ||
        !choices.every(c=>fields(c,'id','name','flowId') && typeof c.id === 'string' && /^act_[a-f0-9]{32}$/.test(c.id) &&
          reportLine(c.name,120) && identifier(c.flowId)) || !unique(choices,'id') || !unique(choices,'flowId')) return null;
  }
  const choices = actions?.choices ?? [];
  if (investigation !== undefined && (!choices.some(c=>c.id === investigation?.id) ||
      !['queued','running','done','cancelled','failed'].includes(investigation.status) ||
      (investigation.progress !== undefined && typeof investigation.progress !== 'string'))) return null;
  if (new TextEncoder().encode(JSON.stringify(answer)).length > 16384) return null;
  return {comparison,sources,choices};
}

function evidence({comparison,sources},pl) {
  const {before,after,rows} = comparison;
  const result = passed => pl ? (passed ? 'Zaliczony' : 'Niezaliczony') : (passed ? 'Passed' : 'Failed');
  const build = n => `${pl ? 'Kompilacja' : 'Build'} ${n}`;
  const table = el('table',{test:'answer-comparison',tabIndex:-1,label:pl?'Zmiany w testach':'Changed checks'},
    el('thead',{},el('tr',{},el('th',{scope:'col'},pl?'Test':'Check'),
      ['before','after'].map(key=>{
        const n=comparison[key], run=`CI ${sources[key]}`;
        return el('th',{scope:'col',label:`${build(n)}, ${run}`},pl?String(n):build(n),el('small',{},run));
      }))),
    el('tbody',{},rows.map(row=>el('tr',{},
      el('th',{scope:'row'},row.label),[row.before,row.after].map(passed=>
        el('td',{class:passed?'passed':'failed',label:result(passed)},pl?(passed?'OK':'Błąd'):result(passed)))))));
  const details = el('details',{test:'answer-sources'},
    el('summary',{},pl?'Wyniki według przebiegu CI':'Results by CI run'));
  for (const key of ['before','after']) {
    const title = `${build(comparison[key])} · ${pl?'Przebieg CI':'CI run'} ${sources[key]}`;
    const failures = rows.filter(row=>!row[key]).map(row=>row.label);
    const passes = rows.filter(row=>row[key]).map(row=>row.label);
    const observations = [failures.length && (pl?'Niezaliczone: ':'Failed: ')+failures.join(', '),
      passes.length && (pl?'Zaliczone: ':'Passed: ')+passes.join(', ')].filter(Boolean);
    const copy=action(pl?'Kopiuj ID':'Copy ID','copy',()=>copyText(sources[key]),{
      label:pl?`Kopiuj ID przebiegu ${sources[key]}`:`Copy ID of CI run ${sources[key]}`,class:'copy-run'
    });
    details.append(el('p',{},el('span',{},el('strong',{},title),observations.map(line=>el('span',{},line))),copy));
  }
  const limits=el('small',{},pl?'Brak linków, godzin i logów z testów.':'Run links, times and test logs unavailable.');
  return el('div',{class:'answer'},table,details,limits);
}

function workflowPicker(choices,pl) {
  const names = choices.map(c=>c.name.trim().toLowerCase());
  return el('select',{label:pl?'Procedura':'Workflow',test:'flow-investigate'},el('option',{value:''},pl?'Wybierz procedurę…':'Choose a workflow…'),
    choices.map((c,i)=>{
      const duplicate = names.indexOf(names[i]) !== names.lastIndexOf(names[i]);
      return el('option',{value:c.id},duplicate ? `${c.name} · ${c.flowId}` : c.name);
    }));
}

export function createAnswer(report, message, {language,request,refresh,post,compare,offline,viewFinding,onConflict}) {
  const {choices,comparison:{after:target}} = report;
  const pl = language === 'pl-PL';
  const content = evidence(report,pl);
  if (!choices.length) return {content};

  const {botId,id:messageId} = message;
  const key = `marvin-investigation-${botId}:${messageId}`;
  const picker = choices.length > 1 ? workflowPicker(choices,pl) : null;
  const run = action(pl?`Sprawdź kompilację ${target}`:`Investigate build ${target}`,'flows',()=>{
    const choice = picker ? choices.find(c=>c.id===picker.value) : choices[0];
    if (choice && !phase) start(choice);
  },{test:'investigate',disabled:!!picker});
  if (picker) picker.onchange = () => { run.disabled = !picker.value; };
  const workflow = picker || el('span',{class:'hint'},icon('show',15),pl?`„${choices[0].name}” · tylko odczyt`:`${choices[0].name} · Read only`);
  const controls = el('div',{class:'answer-controls'},workflow,run);
  content.append(controls);
  const label = el('span');
  const status = el('div',{class:'answer-state',test:'investigation-status',role:'status',tabIndex:-1,hidden:true},label);
  content.append(status);
  const details = content.querySelector('details');
  function revealAction() {
    const article=content.closest?.('article');
    if (!article || !article.isConnected) return;
    const viewport=document.querySelector('#scroll');
    const style=getComputedStyle(viewport);
    const space=viewport.clientHeight-parseFloat(style.scrollPaddingTop)-parseFloat(style.scrollPaddingBottom);
    const conflict=status.classList.contains('conflict');
    const candidates=[article,article.querySelector('.bubble')];
    if (!conflict) candidates.push(content);
    const target=candidates.find(node=>node.offsetHeight+parseFloat(getComputedStyle(node).scrollMarginBottom)<=space);
    const fallback=conflict && details.open ? details : status.hidden ? controls : status;
    (target || fallback).scrollIntoView({block:'nearest'});
  }
  details.ontoggle=()=>{
    if (details.open) revealAction();
  };
  status.setAttribute('aria-atomic','true');
  let phase, accepted, refreshId;

  function show(next, line, button, detail) {
    if (label.textContent !== line || phase !== next) {
      const badge=next==='unconfirmed' || next==='stale' ? icon('attention',16) :
        next.startsWith('active:') || next==='pending' || next==='refreshing' ? el('span',{class:'pulse'}) : null;
      label.replaceChildren(...(badge?[badge,line]:[line]));
      if (detail) label.append(el('small',{},detail),el('small',{},icon('show',15),pl?'Tylko odczyt':'Read only'));
    }
    if (phase === next) return;
    phase = next;
    status.classList.toggle('warning',next==='unconfirmed' || next==='stale');
    if (next==='refreshing' || next==='refreshed') content.classList.add('stale');
    const focused = controls.contains(document.activeElement) || status.contains(document.activeElement);
    controls.remove();
    if (next==='stale' && !status.classList.contains('conflict')) {
      status.classList.add('conflict');
      onConflict?.();
      const bubble=content.parentNode;
      const headline=bubble.children[0];
      const original=el('details',{class:'original-report',test:'original-report'},
        el('summary',{},`${pl?'Poprzedni raport · Kompilacje':'Original report · Builds'} ${report.comparison.before}–${target}`),content);
      bubble.replaceChildren(status,el('span',{class:'previous-report'},pl?'Poprzedni raport:':'Previous report:'),headline,original);
    }
    status.hidden = !line;
    status.replaceChildren(label);
    if (button) status.append(button);
    if (next==='unconfirmed') status.append(el('small',{class:'retry-note'},
      pl?'Ponów po odzyskaniu połączenia.':'Retry when connected.'));
    if (focused) (button || (line ? status : content.querySelector('summary'))).focus({preventScroll:true});
    if (focused || next==='unconfirmed' || next==='stale') revealAction();
  }

  function unconfirmed(choice,denial) {
    const name = picker ? ` · ${choice.name}` : '';
    const line=pl?`Brak potwierdzenia zlecenia${name}. Ponów wysyłkę. Zadanie nie uruchomi się drugi raz.`:
      `Build ${target} · Investigation unconfirmed${name}. Retry sends the same request. The task won’t run twice.`;
    show('unconfirmed',denial || line,action(pl?'Ponów':'Retry',null,()=>start(choice)));
  }

  function refreshed() {
    if (refreshId) clearPending(sessionStorage,refreshId);
    refreshId = null;
    show('refreshed',pl?'Zlecono nowy raport.':'New report requested.');
  }

  function offerRefresh(reason,conflict,choice) {
    const line = reason || (refreshId ? (pl?'Brak potwierdzenia odświeżenia.':'Report refresh unconfirmed.')
      : conflict==='workflow' ? (pl?`Procedura „${choice.name}” się zmieniła. Niczego nie uruchomiono.`:`The ${choice.name} workflow changed. Nothing started.`)
      : (pl?'Raport jest nieaktualny. Niczego nie uruchomiono.':'Report out of date. Nothing started.'));
    const title = reason ? (pl?'Nowe porównanie':'New comparison') :
      refreshId ? (pl?'Ponów odświeżenie':'Retry refresh') : (pl?'Odśwież raport':'Refresh report');
    const origin=reason?'stopped':'stale';
    const detail=reason ? (pl?' Brak raportu końcowego. Niektóre kroki mogły się już zakończyć. Każde porównanie można sprawdzić tylko raz.':' No final report. Some steps may have finished. You can investigate each comparison only once.')
      : (conflict==='workflow' ? (pl?'Brak historii zmian. ':'No change log available. ') : '') +
        (pl?'Po odświeżeniu zobaczysz nowe porównanie najnowszych kompilacji. Ten raport zostanie w czacie.':'Refresh keeps this report and adds a comparison of the latest builds.');
    content.classList.toggle('stale',!reason && conflict!=='workflow');
    show(origin,reason ? line+detail : line,action(title,reason?'right':null,async()=>{
      if (phase !== origin) return;
      show('refreshing',pl?'Odświeżam raport…':'Refreshing report…');
      try {
        await compare(botId,refreshId);
        if (phase==='refreshing') refreshed();
      } catch (err) {
        if (phase!=='refreshing') return;
        refreshId = err.submissionId;
        if (refreshId) offerRefresh();
        else offerRefresh(reason,conflict,choice);
        if (!refreshId) notify(err.message);
      }
    },{test:'refresh-report'}),reason ? null : detail);
  }

  async function start(choice) {
    if (phase && phase !== 'unconfirmed') return;
    const {id,flowId} = choice;
    sessionStorage[key] = id;
    show('pending',pl?'Wysyłam zlecenie…':'Starting investigation…');
    let conflict = false, denial;
    try {
      const receipt = await request('/api/investigate',{id,botId,messageId,flowId,target});
      if (receipt?.id === id && !accepted) {
        const run = receipt.investigation;
        if (!run) update({id,status:'queued'},[]);
        else if (run.id === id && decodeAnswer({...message,investigation:run})) update(run,[]);
      }
    } catch (err) {
      if (err.status===401 || err.status===403) denial=err.message;
      conflict = err.status === 409 && (err.reason || 'report');
      if (conflict && err.investigation && decodeAnswer({...message,investigation:err.investigation})) {
        update(err.investigation,[]);
      }
    }
    await refresh();
    if (accepted) return;
    if (conflict && !offline()) {
      delete sessionStorage[key];
      offerRefresh(null,conflict,choice);
    } else unconfirmed(choice,denial);
  }

  function update(investigation,jobs,messages=[]) {
    if (refreshId && (jobs.some(j=>j.botId===botId && j.id===refreshId) ||
        messages.some(m=>m.botId===botId && m.jobId===refreshId))) refreshed();
    const offered = id => investigation ? investigation.id===id : choices.some(c=>c.id===id);
    const job = jobs.find(j=>j.botId===botId && offered(j.id));
    const reply = messages.find(m=>m.role==='assistant' && m.botId===botId && offered(m.jobId));
    const latest = job || investigation || (reply && {id:reply.jobId,status:'done'});
    if (!latest) return accepted?.id;
    if (!['done','failed','cancelled'].includes(accepted?.status)) accepted = latest;
    delete sessionStorage[key];
    const {id,status:state} = accepted;
    if (reply && state === 'done') {
      show(`replied:${reply.id}`,pl?'Sprawdzanie zakończone.':'Investigation complete.',
        viewFinding && investigation?.status==='done' && action(pl?'Pokaż wynik':'View finding','arrowDown',()=>viewFinding(reply.id),{test:'view-finding'}));
    } else if (state === 'queued' || state === 'running') {
      const progress = job?.progress || investigation?.progress;
      const line = reportLine(progress) ? progress : state === 'queued' ? (pl?'Zlecenie w kolejce.':'Investigation queued.')
        : (pl?`Sprawdzam kompilację ${target}…`:`Checking build ${target}…`);
      show(`active:${id}`,line,action(pl?'Zatrzymaj':'Stop',null,async()=>{
        try { await post('/api/cancel',{id,botId}); } catch (err) { notify(err.message); }
      }));
    } else if (state==='done') {
      show(state,pl?'Sprawdzanie zakończone.':'Investigation complete.');
    } else if (!['refreshing','refreshed','stale'].includes(phase)) {
      const stopped=state==='failed' ? (pl?'Nie udało się sprawdzić kompilacji.':'Investigation failed.')
        : (pl?'Przerwano sprawdzanie.':'Investigation stopped.');
      const progress=investigation?.progress || accepted.progress;
      const elapsed=investigation?.elapsedMs;
      const seconds=Number.isSafeInteger(elapsed) && elapsed>=0 ? Math.floor(elapsed/1000) : null;
      const time=seconds===null ? '' : `${pl?'Czas:':'Elapsed'} ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')} ${pl?'(w tym czas w kolejce)':'(includes queue time)'}`;
      offerRefresh([stopped,reportLine(progress) && progress,time].filter(Boolean).join(' · '));
    }
    return id;
  }

  const pending = choices.find(c=>c.id===sessionStorage[key]);
  if (pending) unconfirmed(pending);
  return {content,update};
}

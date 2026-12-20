export const $ = selector => document.querySelector(selector);

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'test') node.dataset.testid = value;
    else if (key === 'label') node.setAttribute('aria-label', value);
    else node[key] = value;
  }
  node.append(...children.flat().filter(c => c != null && c !== false));
  return node;
}

const paths = {
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21q0-7 8-7t8 7Z',
  search: 'M17.3 17.3 21 21M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M6 18 18 6',
  back: 'm15 5-7 7 7 7', right: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  clear: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9l6 6m0-6-6 6',
  latest: 'M12 4v12m-5-5 5 5 5-5M5 20h14',
  pin: 'm14 3 7 7-3 1-4 4v4l-9-9h4l4-4zM9 15l-6 6',
  hide: 'M3 3l18 18M10 5q7-1 12 7l-3 4M6 6q-3 3-4 6 6 10 15 6M9 9a4 4 0 0 0 6 6',
  show: 'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  lock: 'M6 10h12v10H6zM8 10V7a4 4 0 0 1 8 0v3',
  attention: 'M11 4Q12 2 13 4l9 15q1 2-2 2H4q-3 0-2-2ZM12 10v4m0 3v.2',
  offline: 'M3 3l18 18M2 8q2-2 5-2m4-1q6 0 11 3M5 12q2-2 6-2m5 .6 3 1.4M8 16q4-3 8 0m-4 3v.4',
  send: 'M12 20V4m-7 7 7-7 7 7',
  arrowDown: 'M12 4v16m-7-7 7 7 7-7',
  more: 'M4.5 12h.1m7.4 0h.1m7.4 0h.1',
  mic: 'M15.5 6a3.5 3.5 0 1 0-7 0v5a3.5 3.5 0 1 0 7 0ZM5 11a7 7 0 0 0 14 0m-7 7v3.5',
  phone: 'M3.3 3.5c1-.9 2.8-1.6 3.8-.9.8.6 2.7 4.2 2.7 5.2 0 .7-.7 1.4-1.9 2.8 1.2 2.5 3 4.3 5.5 5.5 1.4-1.2 2.1-1.9 2.8-1.9 1 0 4.6 1.9 5.2 2.7.7 1 0 2.8-.9 3.8-2.2 2.2-8.6-.6-13.2-5.2C3.2 11.4 1.1 5.7 3.3 3.5Z',
  settings: 'M9.8 2.7h4.4l.7 2.4 2 .9 2.3-1.1 2.2 3.8-1.8 1.7v3.2l1.8 1.7-2.2 3.8-2.3-1.1-2 .9-.7 2.4H9.8l-.7-2.4-2-.9-2.3 1.1-2.2-3.8 1.8-1.7v-3.2L2.6 8.7l2.2-3.8L7.1 6l2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-5v5l3 2',
  memory: 'M5 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-5-7 5Z',
  skills: 'M4 5l15 15 2-2L6 3zM8 9l2-2M17 2v6m-3-3h6M5 14v6m-3-3h6M20 9v3m-1.5-1.5h3',
  flows: 'M6 8v8m12 0v-2q0-2-2-2H8q-2 0-2-2m3-5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  terminal: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM6 9l3 3-3 3m6 0h5',
  screen: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Zm8 13v4m-4 0h8',
  edit: 'm15 5 4 4M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1Z',
  stop: 'M7 6h10q1 0 1 1v10q0 1-1 1H7q-1 0-1-1V7q0-1 1-1Z',
  check: 'm4 12 5 5L20 6', play: 'M7 4v16l13-8Z',
  copy: 'M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2ZM3 15V4q0-2 2-2h10',
  trash: 'M3 6h18m-12 0V3h6v3m-10 0 1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7',
  bars: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
};

export function icon(name, size = 20) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('width',size);
  svg.setAttribute('height',size);
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  path.setAttribute('stroke','currentColor');
  path.setAttribute('stroke-width', name === 'more' ? 3.4 : 1.8);
  path.setAttribute('stroke-linecap','round');
  path.setAttribute('stroke-linejoin','round');
  path.setAttribute('fill', ['phone','stop','play'].includes(name) ? 'currentColor' : 'none');
  svg.append(path);
  return svg;
}

export function avatar(bot, size = 40) {
  const body = el('span', {class:'robot'}, el('span',{class:'ears'}),
    el('span',{class:'shell'},el('span',{class:'visor'},el('i'),el('i'))));
  body.style.setProperty('--color',bot.color);
  body.style.fontSize = `${size}px`;
  body.setAttribute('aria-hidden','true');
  const color=bot.color?.toLowerCase();
  body.classList.toggle('scout',color==='#65cdb1');
  body.classList.toggle('sky',color==='#72b7ff');
  body.classList.toggle('round-bot',color==='#b098ff' || color==='#fd93c0');
  return body;
}

export function action(text, glyph, onclick, props = {}) {
  return el('button', {type:'button',onclick,...props}, glyph && icon(glyph,18), text);
}

export function iconButton(label, glyph, onclick, props = {}) {
  return el('button',{type:'button',class:'bare',label,title:label,onclick,...props},icon(glyph));
}

const timers = new WeakMap();
export function notify(text,n=$('#notice')) {
  n.textContent = text;
  n.hidden = false;
  clearTimeout(timers.get(n));
  timers.set(n,setTimeout(()=>n.hidden=true,4500));
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); notify('Copied'); }
  catch { notify('Select the text to copy it.'); }
}

let currentPanel;
export function panel(title, ...content) {
  const d = $('#sheet');
  currentPanel?.abort();
  delete d.dataset.owner;
  const controller = new AbortController();
  currentPanel = controller;
  const {signal} = controller;
  d.addEventListener('close',()=>{if (!d.open) controller.abort();},{signal});
  const heading = el('h2',{id:'sheet-title'},title);
  const header = el('header',{},heading,iconButton('Close','close',()=>d.close()));
  d.replaceChildren(header, ...content);
  if (!d.open) d.showModal();
  return {header,signal};
}

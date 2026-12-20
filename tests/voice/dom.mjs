// Minimal DOM for exercising web/voice without dependencies.
export function installDom() {
  const doc = createDocument();
  globalThis.document = doc;
  return doc;
}

export function makeEvent(type, init = {}) {
  const event = {
    type,
    bubbles: init.bubbles ?? true,
    cancelable: init.cancelable ?? true,
    key: init.key,
    relatedTarget: init.relatedTarget ?? null,
    target: init.target ?? null,
    currentTarget: null,
    defaultPrevented: false,
    _stopped: false,
    _stoppedNow: false,
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    stopImmediatePropagation() {
      this._stopped = true;
      this._stoppedNow = true;
    },
  };
  return event;
}

function createDocument() {
  const doc = {
    nodeType: 9,
    _listeners: new Map(),
    activeElement: null,
    _modal: null,
    createElement(tag) {
      return new FakeElement(tag, null, doc);
    },
    createElementNS(ns, tag) {
      return new FakeElement(tag, ns, doc);
    },
    createTextNode(text) {
      return new FakeText(text, doc);
    },
    addEventListener(type, fn, opts) {
      addListener(doc, type, fn, opts);
    },
    removeEventListener(type, fn) {
      removeListener(doc, type, fn);
    },
    dispatchEvent(event) {
      if (!event.target) event.target = doc;
      event.currentTarget = doc;
      for (const rec of [...(doc._listeners.get(event.type) ?? [])]) {
        rec.fn.call(doc, event);
      }
      return !event.defaultPrevented;
    },
    contains(node) {
      if (!node || node === doc.body) return node === doc.body;
      return doc.body.contains(node);
    },
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    querySelector(selector) {
      return doc.body.querySelector(selector);
    },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`);
    },
    get body() {
      return doc._body;
    },
  };
  doc._body = new FakeElement('body', null, doc);
  doc.documentElement = doc._body;
  doc.activeElement = doc._body;
  return doc;
}

function addListener(target, type, fn, opts) {
  if (typeof fn !== 'function') return;
  const signal = opts && typeof opts === 'object' ? opts.signal : null;
  if (signal && signal.aborted) return;
  const map = target._listeners;
  if (!map.has(type)) map.set(type, []);
  const rec = { fn, signal, onAbort: null };
  if (signal) {
    rec.onAbort = () => removeListener(target, type, fn);
    signal.addEventListener('abort', rec.onAbort, { once: true });
  }
  map.get(type).push(rec);
}

function removeListener(target, type, fn) {
  const list = target._listeners.get(type);
  if (!list) return;
  const index = list.findIndex((rec) => rec.fn === fn);
  if (index >= 0) {
    const [rec] = list.splice(index, 1);
    if (rec.signal && rec.onAbort) rec.signal.removeEventListener('abort', rec.onAbort);
  }
}

function dispatch(target, event) {
  if (!event.target) event.target = target;
  let node = target;
  while (node) {
    event.currentTarget = node;
    const list = [...((node._listeners && node._listeners.get(event.type)) ?? [])];
    for (const rec of list) {
      if (event._stoppedNow) break;
      rec.fn.call(node, event);
    }
    if (event._stopped || !event.bubbles) break;
    if (node === node.ownerDocument) break;
    node = node.parentNode;
  }
  event.currentTarget = null;
  return !event.defaultPrevented;
}

function parseSelector(selector) {
  const parts = [];
  const re = /([#.]?[\w-]+|\[[^\]]+\])/g;
  let match;
  let consumed = 0;
  while ((match = re.exec(selector))) {
    if (match.index !== consumed) throw new Error(`Unsupported selector: ${selector}`);
    consumed = re.lastIndex;
    parts.push(match[0]);
  }
  if (consumed !== selector.trim().length) throw new Error(`Unsupported selector: ${selector}`);
  return parts;
}

function matchesSingleSelector(node, selector) {
  const trimmed = selector.trim();
  for (const part of parseSelector(trimmed)) {
    if (part.startsWith('#')) {
      if (node.getAttribute('id') !== part.slice(1)) return false;
    } else if (part.startsWith('.')) {
      const classes = (node.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
      if (!classes.includes(part.slice(1))) return false;
    } else if (part.startsWith('[')) {
      const inner = part.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) {
        if (!node.hasAttribute(inner.trim())) return false;
      } else {
        const attr = inner.slice(0, eq).trim();
        let want = inner.slice(eq + 1).trim();
        if ((want.startsWith('"') && want.endsWith('"')) || (want.startsWith("'") && want.endsWith("'"))) {
          want = want.slice(1, -1);
        }
        if (node.getAttribute(attr) !== want) return false;
      }
    } else if (node.localName !== part.toLowerCase()) {
      return false;
    }
  }
  return true;
}

function matchesSelector(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  return selector.split(',').some((part) => matchesSingleSelector(node, part));
}

class FakeNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this._listeners = new Map();
  }

  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument.body) return true;
      node = node.parentNode;
    }
    return false;
  }

  addEventListener(type, fn, opts) {
    addListener(this, type, fn, opts);
  }

  removeEventListener(type, fn) {
    removeListener(this, type, fn);
  }

  dispatchEvent(event) {
    return dispatch(this, event);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

class FakeText extends FakeNode {
  constructor(text, doc) {
    super(doc);
    this.nodeType = 3;
    this.localName = '#text';
    this._text = String(text);
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value ?? '');
  }

  get nodeValue() {
    return this._text;
  }

  cloneNode() {
    return new FakeText(this._text, this.ownerDocument);
  }
}

class FakeElement extends FakeNode {
  constructor(tag, ns, doc) {
    super(doc);
    this.nodeType = 1;
    this.localName = String(tag).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.namespaceURI = ns ?? null;
    this._attrs = new Map();
    this.childNodes = [];
    this.style = {
      _props: new Map(),
      setProperty(name, value) {
        this._props.set(name, String(value));
      },
      getPropertyValue(name) {
        return this._props.get(name) ?? '';
      },
      removeProperty(name) {
        this._props.delete(name);
      },
    };
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get previousElementSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes.filter((n) => n.nodeType === 1);
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = value == null ? '' : String(value);
    if (text !== '') {
      const node = new FakeText(text, this.ownerDocument);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  get id() {
    return this.getAttribute('id') ?? '';
  }

  set id(value) {
    this.setAttribute('id', value);
  }

  get className() {
    return this.getAttribute('class') ?? '';
  }

  set className(value) {
    this.setAttribute('class', value);
  }

  get title() {
    return this.getAttribute('title') ?? '';
  }

  set title(value) {
    this.setAttribute('title', value);
  }

  get hidden() {
    return this.hasAttribute('hidden');
  }

  set hidden(value) {
    if (value) this.setAttribute('hidden', '');
    else this.removeAttribute('hidden');
  }

  get disabled() {
    return this.hasAttribute('disabled');
  }

  set disabled(value) {
    if (value) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  get open() {
    return this.hasAttribute('open');
  }

  set open(value) {
    if (value) this.setAttribute('open', '');
    else this.removeAttribute('open');
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  setAttribute(name, value) {
    this._attrs.set(String(name).toLowerCase(), String(value));
  }

  removeAttribute(name) {
    this._attrs.delete(String(name).toLowerCase());
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      const child = typeof node === 'string' ? new FakeText(node, this.ownerDocument) : node;
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }

  prepend(...nodes) {
    const list = nodes.map((node) => (typeof node === 'string' ? new FakeText(node, this.ownerDocument) : node));
    for (const child of list) if (child.parentNode) child.parentNode.removeChild(child);
    for (const child of list) child.parentNode = this;
    this.childNodes = [...list, ...this.childNodes];
  }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index < 0) throw new Error('Node is not a child');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id) {
    return this.querySelector(`#${id}`);
  }

  cloneNode(deep = false) {
    const clone = new FakeElement(this.localName, this.namespaceURI, this.ownerDocument);
    for (const [key, value] of this._attrs) clone._attrs.set(key, value);
    for (const [key, value] of this.style._props) clone.style._props.set(key, value);
    if (deep) {
      for (const child of this.childNodes) {
        const copy = child.cloneNode(true);
        copy.parentNode = clone;
        clone.childNodes.push(copy);
      }
    }
    return clone;
  }

  focus() {
    const doc = this.ownerDocument;
    if (doc.activeElement === this) return;
    const prev = doc.activeElement;
    doc.activeElement = this;
    if (prev && prev !== doc.body && typeof prev.dispatchEvent === 'function') {
      prev.dispatchEvent(makeEvent('blur', { bubbles: false, relatedTarget: this }));
    }
    this.dispatchEvent(makeEvent('focus', { bubbles: false, relatedTarget: prev }));
  }

  blur() {
    const doc = this.ownerDocument;
    if (doc.activeElement !== this) return;
    doc.activeElement = doc.body;
    this.dispatchEvent(makeEvent('blur', { bubbles: false, relatedTarget: null }));
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(makeEvent('click'));
  }

  requestSubmit() {
    this.dispatchEvent(makeEvent('submit'));
  }

  showModal() {
    if (this.open) throw new Error('Dialog is already open');
    this.setAttribute('open', '');
    this.ownerDocument._modal = this;
  }

  close() {
    if (!this.open) return;
    this.removeAttribute('open');
    if (this.ownerDocument._modal === this) this.ownerDocument._modal = null;
    this.dispatchEvent(makeEvent('close', { bubbles: false, cancelable: false }));
  }
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
export const byTestId = (root, id) => root.querySelector(`[data-testid="${id}"]`);

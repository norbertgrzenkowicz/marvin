export function installDom() {
  const doc = createDocument();
  globalThis.document = doc;
  return doc;
}

function createDocument() {
  const doc = {
    nodeType: 9,
    _listeners: new Map(),
    activeElement: null,
    createElement(tag) {
      return new FakeElement(tag, null, doc);
    },
    createElementNS(ns, tag) {
      return new FakeElement(tag, ns, doc);
    },
    createTextNode(text) {
      return new FakeText(text, doc);
    },
    addEventListener(type, fn) {
      addListener(doc, type, fn);
    },
    removeEventListener(type, fn) {
      removeListener(doc, type, fn);
    },
    dispatchEvent(event) {
      if (!event.target) event.target = doc;
      event.currentTarget = doc;
      for (const fn of [...(doc._listeners.get(event.type) ?? [])]) fn.call(doc, event);
      return !event.defaultPrevented;
    },
    contains(node) {
      return doc.body.contains(node) || node === doc.body;
    },
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    querySelector(selector) {
      return doc.body.querySelector(selector);
    },
    getElementById(id) {
      return doc.body.querySelector(`[id="${id}"]`);
    },
  };
  doc.body = new FakeElement('body', null, doc);
  doc.body.parentNode = doc;
  doc.documentElement = doc.body;
  doc.activeElement = doc.body;
  return doc;
}

function addListener(target, type, fn) {
  if (typeof fn !== 'function') return;
  const map = target._listeners;
  if (!map.has(type)) map.set(type, []);
  map.get(type).push(fn);
}

function removeListener(target, type, fn) {
  const list = target._listeners.get(type);
  if (!list) return;
  const index = list.indexOf(fn);
  if (index >= 0) list.splice(index, 1);
}

export function makeEvent(type, init = {}) {
  return {
    type,
    bubbles: init.bubbles ?? true,
    cancelable: init.cancelable ?? true,
    key: init.key,
    shiftKey: Boolean(init.shiftKey),
    metaKey: Boolean(init.metaKey),
    ctrlKey: Boolean(init.ctrlKey),
    isComposing: Boolean(init.isComposing),
    target: init.target ?? null,
    currentTarget: null,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    stopImmediatePropagation() {
      this._stopped = true;
    },
  };
}

class FakeText {
  constructor(text, doc) {
    this.nodeType = 3;
    this.nodeName = '#text';
    this._text = String(text);
    this.parentNode = null;
    this.ownerDocument = doc;
  }
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value ?? '');
  }
}

class FakeElement {
  constructor(tag, namespaceURI, doc) {
    this.nodeType = 1;
    this.localName = String(tag);
    this.tagName = namespaceURI ? String(tag) : String(tag).toUpperCase();
    this.namespaceURI = namespaceURI;
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.dataset = new Proxy({}, {
      set: (_, key, value) => { this.setAttribute(`data-${key}`, value); return true; },
      get: (_, key) => this.getAttribute(`data-${key}`),
    });
    this.classList = {
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(/\s+/).filter(Boolean));
        if (enabled ?? !names.has(name)) names.add(name);
        else names.delete(name);
        this.className = [...names].join(' ');
      },
      add: (name) => this.classList.toggle(name, true),
      remove: (name) => this.classList.toggle(name, false),
      contains: (name) => this.className.split(/\s+/).includes(name),
    };
    this._listeners = new Map();
    this.style = { setProperty(name, value) { this[name] = value; } };
    this._value = undefined;
    this.disabled = false;
    this.hidden = false;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.offsetHeight = 0;
    this.offsetWidth = 0;
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.scrollHeight = 0;
    const initialTabIndex = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName) ? 0 : -1;
    this.tabIndex = initialTabIndex;
    this._tabIndexExplicit = false;
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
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

  get type() {
    return this.getAttribute('type') ?? (this.tagName === 'BUTTON' ? 'submit' : 'text');
  }
  set type(value) {
    this.setAttribute('type', value);
  }

  get innerHTML() {
    throw new Error('innerHTML is not allowed; build nodes with DOM calls');
  }
  set innerHTML(_value) {
    throw new Error('innerHTML is not allowed; build nodes with DOM calls');
  }
  get outerHTML() {
    throw new Error('innerHTML is not allowed; build nodes with DOM calls');
  }
  insertAdjacentHTML() {
    throw new Error('innerHTML is not allowed; build nodes with DOM calls');
  }
  setAttribute(name, value) {
    const key = String(name);
    const val = String(value);
    this.attributes.set(key, val);
    if (key === 'tabindex') {
      this.tabIndex = Number(val);
      this._tabIndexExplicit = true;
    }
    if (key === 'disabled') this.disabled = true;
    if (key === 'hidden') this.hidden = true;
  }
  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(String(name));
  }
  removeAttribute(name) {
    const key = String(name);
    this.attributes.delete(key);
    if (key === 'disabled') this.disabled = false;
    if (key === 'hidden') this.hidden = false;
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('');
  }
  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = value == null ? '' : String(value);
    if (text) this.appendChild(new FakeText(text, this.ownerDocument));
  }

  get value() {
    if (this.tagName === 'SELECT') {
      const options = this.children.filter((node) => node.tagName === 'OPTION');
      if (this._value !== undefined && options.some((option) => option.value === this._value)) return this._value;
      return options[0] ? options[0].value : '';
    }
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') return this.getAttribute('value') ?? this.textContent;
    return undefined;
  }
  set value(value) {
    this._value = value == null ? '' : String(value);
  }

  append(...items) {
    for (const item of items.flat(Infinity)) {
      if (item == null || item === false) continue;
      const node = typeof item === 'string' || typeof item === 'number'
        ? new FakeText(item, this.ownerDocument)
        : item;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  removeChild(node) {
    node.remove();
    return node;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    if (node === ref) return node;
    node.remove();
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, node);
    node.parentNode = this;
    return node;
  }
  replaceChildren(...items) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...items);
  }
  remove() {
    const parent = this.parentNode;
    if (!parent || !parent.childNodes) return;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement.blur();
    parent.childNodes = parent.childNodes.filter((node) => node !== this);
    this.parentNode = null;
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
    let current = this;
    while (current && current.nodeType === 1) {
      if (matchesSelector(current, selector)) return current;
      current = current.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const results = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, fn) {
    addListener(this, type, fn);
  }
  removeEventListener(type, fn) {
    removeListener(this, type, fn);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      node[`on${event.type}`]?.(event);
      for (const fn of [...(node._listeners?.get(event.type) ?? [])]) fn.call(node, event);
      if (!event.bubbles || event._stopped) break;
      node = node.parentNode ?? null;
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(makeEvent('click', { bubbles: true }));
  }
  focus() {
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  scrollIntoView() {}
}

function matchesSelector(element, selector) {
  if (!element || element.nodeType !== 1) return false;
  return String(selector)
    .split(',')
    .some((group) => matchesComplex(element, group.trim()));
}

function matchesComplex(element, group) {
  if (!group) return false;
  const parts = group.split(/\s+/).filter(Boolean);
  if (!matchesCompound(element, parts[parts.length - 1])) return false;
  let current = element.parentNode;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (current && current.nodeType === 1 && !matchesCompound(current, parts[i])) {
      current = current.parentNode;
    }
    if (!current || current.nodeType !== 1) return false;
    current = current.parentNode;
  }
  return true;
}

function matchesCompound(element, compound) {
  if (compound.startsWith('#')) return element.id === compound.slice(1);
  let rest = compound;
  const tagMatch = /^[a-zA-Z][\w-]*/.exec(rest);
  if (tagMatch) {
    if (element.tagName.toUpperCase() !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    let match;
    if ((match = /^\.([\w-]+)/.exec(rest))) {
      const classes = (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
      if (!classes.includes(match[1])) return false;
    } else if ((match = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest))) {
      const name = match[1];
      const value = match[2] ?? match[3] ?? match[4];
      if (value === undefined) {
        if (!element.hasAttribute(name)) return false;
      } else if (element.getAttribute(name) !== value) {
        return false;
      }
    } else if ((match = /^\*/.exec(rest))) {
      // universal
    } else {
      throw new Error(`Unsupported selector: ${compound}`);
    }
    rest = rest.slice(match[0].length);
  }
  return true;
}

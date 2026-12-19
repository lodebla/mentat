/**
 * Trusted prelude evaluated inside the QuickJS context, never by the host. It receives the single host function `h`, which
 * accepts and returns only strings, numbers and booleans, and returns the dispatcher the host calls with primitives too.
 * Elements are integer tokens (-1 is null); callbacks stay in guest maps and the host only ever sees their numeric ids.
 * A wrapper refuses to set any property it does not implement, so unsupported code fails instead of rendering nothing.
 */
export const GUEST_PRELUDE = String.raw`(function (h) {
'use strict';
var g = globalThis;
// No unobserved Promise jobs or constructors that can compile an unchecked program.
for (var proto of [Function.prototype, Object.getPrototypeOf(function* () {})]) {
  Object.defineProperty(proto, 'constructor', { value: undefined, configurable: false, writable: false });
}
for (var key of ['eval', 'Function', 'Promise']) Object.defineProperty(g, key, { value: undefined, configurable: false, writable: false });
var tokens = new WeakMap();
var wrappers = new Map();
var listeners = new Map();
var nextListener = 1;
var frames = new Map();
var nextFrame = 1;
var frameRequested = false;
var timers = new Map();
var nextTimer = 1;
var early = { DOMContentLoaded: [], load: [] };
var readyState = 'loading';

function strict(target, label) {
  return new Proxy(target, {
    set: function (t, key, value) {
      if (typeof key === 'string' && key in t) return Reflect.set(t, key, value);
      throw new TypeError(label + ': proprietà non supportata «' + String(key) + '»');
    },
    defineProperty: function () { throw new TypeError(label + ': definizione di proprietà non supportata'); },
  });
}
function tok(value) {
  var t = tokens.get(value);
  if (t === undefined) throw new TypeError('Elemento non valido');
  return t;
}
function wrap(t) {
  if (typeof t !== 'number' || t < 0) return null;
  var w = wrappers.get(t);
  if (w) return w;
  var target = Object.create(ElementProto);
  w = strict(target, 'Elemento');
  tokens.set(target, t); tokens.set(w, t); wrappers.set(t, w);
  return w;
}
function list(text) {
  var items = text === '' ? [] : text.split(',').map(function (s) { return wrap(Number(s)); });
  Object.defineProperty(items, 'item', { value: function (i) { return items[i] || null; } });
  return Object.freeze(items);
}
function fn(value, label) {
  if (typeof value !== 'function') throw new TypeError(label + ': serve una funzione');
  return value;
}
function kebab(name) { return String(name).replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }); }

function listen(t, type, callback) {
  if (typeof callback !== 'function') return;
  type = String(type);
  if (t === -2 && (type === 'DOMContentLoaded' || type === 'load')) { early[type].push(callback); return; }
  for (var [, l] of listeners) if (l.t === t && l.type === type && l.fn === callback) return;
  var id = nextListener++;
  listeners.set(id, { t: t, type: type, fn: callback });
  h('listen', id, t, type);
}
function unlisten(t, type, callback) {
  type = String(type);
  if (t === -2 && early[type]) { early[type] = early[type].filter(function (f) { return f !== callback; }); return; }
  for (var [id, l] of listeners) if (l.t === t && l.type === type && l.fn === callback) { listeners.delete(id); h('unlisten', id); return; }
}

var ElementProto = {
  setAttribute: function (n, v) { h('setattr', tok(this), String(n), String(v)); },
  getAttribute: function (n) { var v = h('getattr', tok(this), String(n)); return v === false ? null : v; },
  hasAttribute: function (n) { return h('getattr', tok(this), String(n)) !== false; },
  removeAttribute: function (n) { h('rmattr', tok(this), String(n)); },
  addEventListener: function (type, f) { listen(tok(this), type, f); },
  removeEventListener: function (type, f) { unlisten(tok(this), type, f); },
  appendChild: function (child) { h('insert', tok(this), tok(child), -1); return child; },
  append: function () {
    for (var i = 0; i < arguments.length; i++) {
      var n = arguments[i];
      if (tokens.has(n)) h('insert', tok(this), tok(n), -1); else h('appendtext', tok(this), String(n));
    }
  },
  insertBefore: function (child, ref) { h('insert', tok(this), tok(child), ref == null ? -1 : tok(ref)); return child; },
  removeChild: function (child) { h('removechild', tok(this), tok(child)); return child; },
  remove: function () { h('remove', tok(this)); },
  replaceChildren: function () { h('settext', tok(this), ''); this.append.apply(this, arguments); },
  querySelector: function (s) { return wrap(h('query', tok(this), String(s), false)); },
  querySelectorAll: function (s) { return list(h('query', tok(this), String(s), true)); },
  getBoundingClientRect: function () {
    var r = h('rect', tok(this)).split(' ').map(Number);
    return { x: r[0], y: r[1], left: r[0], top: r[1], width: r[2], height: r[3], right: r[0] + r[2], bottom: r[1] + r[3] };
  },
  getContext: function (kind) {
    if (kind !== '2d') throw new TypeError('Contesto non supportato: ' + String(kind));
    var t = tok(this);
    if (!h('ctx', t)) return null;
    return context2d(t, this);
  },
  focus: function () { h('focus', tok(this)); },
  get parentElement() { return wrap(h('parent', tok(this))); },
  get children() { return list(h('children', tok(this))); },
  get style() { return styleOf(tok(this)); },
  get classList() { return classesOf(tok(this)); },
  set innerHTML(v) { throw new TypeError('innerHTML non supportato: crea gli elementi con document.createElement'); },
  set outerHTML(v) { throw new TypeError('outerHTML non supportato'); },
  insertAdjacentHTML: function () { throw new TypeError('insertAdjacentHTML non supportato'); },
};
['textContent', 'innerText', 'value', 'checked', 'disabled', 'hidden', 'min', 'max', 'step', 'width', 'height', 'selectedIndex',
 'id', 'className', 'type', 'name', 'open'].forEach(function (name) {
  Object.defineProperty(ElementProto, name, {
    get: function () { return h('getprop', tok(this), name); },
    set: function (v) { h('setprop', tok(this), name, typeof v === 'boolean' || typeof v === 'number' ? v : String(v)); },
  });
});
['tagName', 'nodeName', 'valueAsNumber', 'clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight', 'isConnected'].forEach(function (name) {
  Object.defineProperty(ElementProto, name, { get: function () { return h('getprop', tok(this), name); } });
});
var handlerSlots = [];
['click', 'input', 'change', 'keydown', 'keyup', 'pointerdown', 'pointermove', 'pointerup'].forEach(function (type) {
  var slot = new Map();
  handlerSlots.push(slot);
  Object.defineProperty(ElementProto, 'on' + type, {
    get: function () { return slot.get(tok(this)) || null; },
    set: function (f) {
      var t = tok(this), old = slot.get(t);
      if (old) unlisten(t, type, old);
      if (typeof f === 'function') { slot.set(t, f); listen(t, type, f); } else slot.delete(t);
    },
  });
});

var styles = new Map();
function styleOf(t) {
  if (styles.has(t)) return styles.get(t);
  var methods = {
    setProperty: function (n, v) { h('setstyle', t, String(n), v == null ? '' : String(v)); },
    getPropertyValue: function (n) { return h('getstyle', t, String(n)); },
    removeProperty: function (n) { h('setstyle', t, String(n), ''); },
  };
  var s = new Proxy({}, {
    get: function (o, key) {
      if (typeof key !== 'string') return undefined;
      if (methods[key]) return methods[key];
      return h('getstyle', t, kebab(key));
    },
    set: function (o, key, v) {
      if (typeof key !== 'string') throw new TypeError('Stile non valido');
      if (key === 'cssText') h('setcss', t, String(v)); else h('setstyle', t, kebab(key), v == null ? '' : String(v));
      return true;
    },
    defineProperty: function () { throw new TypeError('Stile non valido'); },
  });
  styles.set(t, s);
  return s;
}
function classesOf(t) {
  return Object.freeze({
    add: function () { for (var i = 0; i < arguments.length; i++) h('class', t, 'add', String(arguments[i])); },
    remove: function () { for (var i = 0; i < arguments.length; i++) h('class', t, 'remove', String(arguments[i])); },
    toggle: function (c, force) { return h('class', t, force === undefined ? 'toggle' : force ? 'add' : 'remove', String(c)); },
    contains: function (c) { return h('class', t, 'contains', String(c)); },
  });
}

var DRAW = ['fillRect', 'strokeRect', 'clearRect', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'arcTo', 'ellipse', 'rect',
  'quadraticCurveTo', 'bezierCurveTo', 'fill', 'stroke', 'clip', 'fillText', 'strokeText', 'save', 'restore', 'translate',
  'rotate', 'scale', 'setTransform', 'resetTransform'];
var PAINT = ['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textAlign', 'textBaseline', 'globalAlpha', 'lineCap', 'lineJoin', 'lineDashOffset'];
var contexts = new Map();
function context2d(t, canvas) {
  if (contexts.has(t)) return contexts.get(t);
  var state = { fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '10px sans-serif', textAlign: 'start',
    textBaseline: 'alphabetic', globalAlpha: 1, lineCap: 'butt', lineJoin: 'miter', lineDashOffset: 0 };
  var c = { canvas: canvas };
  DRAW.forEach(function (name) {
    c[name] = function () {
      var a = [];
      for (var i = 0; i < arguments.length && i < 8; i++) a.push(typeof arguments[i] === 'string' || typeof arguments[i] === 'boolean' ? arguments[i] : Number(arguments[i]));
      h.apply(undefined, ['draw', t, name].concat(a));
    };
  });
  c.setLineDash = function (segments) { h('draw', t, 'setLineDash', Array.from(segments, Number).join(',')); };
  c.measureText = function (text) { return { width: h('draw', t, 'measureText', String(text)) }; };
  PAINT.forEach(function (name) {
    Object.defineProperty(c, name, {
      get: function () { return state[name]; },
      set: function (v) { v = typeof v === 'number' ? v : String(v); h('paint', t, name, v); state[name] = v; },
    });
  });
  var proxy = strict(c, 'Canvas');
  contexts.set(t, proxy);
  return proxy;
}

var body = wrap(0);
var documentTarget = {
  getElementById: function (id) { return wrap(h('byid', String(id))); },
  querySelector: function (s) { return body.querySelector(s); },
  querySelectorAll: function (s) { return body.querySelectorAll(s); },
  createElement: function (tag) { return wrap(h('create', '', String(tag))); },
  createElementNS: function (ns, tag) { return wrap(h('create', String(ns), String(tag))); },
  addEventListener: function (type, f) { listen(-2, type, f); },
  removeEventListener: function (type, f) { unlisten(-2, type, f); },
  get readyState() { return readyState; },
  body: body,
};
g.document = strict(documentTarget, 'document');
g.window = g;
g.self = g;
g.addEventListener = function (type, f) { listen(-2, type, f); };
g.removeEventListener = function (type, f) { unlisten(-2, type, f); };
g.parent = g.top = Object.freeze({
  postMessage: function (message) {
    if (!message || message.type !== 'interaction' || !message.value) return;
    var v = message.value.value;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new TypeError('Valore di interazione non valido');
    h('notify', String(message.value.name), v);
  },
});
['location', 'history', 'localStorage', 'sessionStorage', 'navigator'].forEach(function (name) {
  var refuse = function () { throw new TypeError(name + ' non è disponibile nel laboratorio'); };
  Object.defineProperty(g, name, { get: refuse, set: refuse });
});
var quiet = function () {};
g.console = Object.freeze({ log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet });
g.performance = Object.freeze({ now: function () { return h('now'); } });
g.requestAnimationFrame = function (callback) {
  var id = nextFrame++;
  frames.set(id, fn(callback, 'requestAnimationFrame'));
  if (!frameRequested) { frameRequested = true; h('frame'); }
  return id;
};
g.cancelAnimationFrame = function (id) { frames.delete(id); };
function timer(callback, ms, args, repeat) {
  var id = nextTimer++;
  ms = Math.max(0, Number(ms) || 0);
  timers.set(id, { fn: fn(callback, 'setTimeout'), args: args, ms: ms, repeat: repeat });
  h('timer', id, ms);
  return id;
}
g.setTimeout = function (callback, ms) { return timer(callback, ms, Array.prototype.slice.call(arguments, 2), false); };
g.setInterval = function (callback, ms) { return timer(callback, ms, Array.prototype.slice.call(arguments, 2), true); };
g.clearTimeout = g.clearInterval = function (id) { if (timers.delete(id)) h('cleartimer', id); };

return function dispatch(kind, id, a, b, c, d, e) {
  if (kind === 'release') {
    var removed = new Set(id.split(',').map(Number));
    for (var token of removed) {
      wrappers.delete(token); styles.delete(token); contexts.delete(token);
      for (var slot of handlerSlots) slot.delete(token);
    }
    for (var [key, listener] of listeners) if (removed.has(listener.t)) listeners.delete(key);
    return;
  }
  if (kind === 'event') {
    var l = listeners.get(id);
    if (!l) return;
    var self = l.t >= 0 ? wrap(l.t) : g.document;
    l.fn.call(self, Object.freeze({ type: a, target: b >= 0 ? wrap(b) : null, currentTarget: self, key: c, offsetX: d, offsetY: e,
      timeStamp: h('now'), preventDefault: quiet, stopPropagation: quiet }));
  } else if (kind === 'frame') {
    var due = Array.from(frames.values());
    frames.clear();
    frameRequested = false;
    for (var i = 0; i < due.length; i++) due[i](a);
  } else if (kind === 'timer') {
    var t = timers.get(id);
    if (!t) return;
    if (t.repeat) h('timer', id, t.ms); else timers.delete(id);
    t.fn.apply(undefined, t.args);
  } else if (kind === 'ready') {
    readyState = 'interactive';
    var ready = { type: 'DOMContentLoaded' };
    early.DOMContentLoaded.forEach(function (f) { f.call(g.document, ready); });
    readyState = 'complete';
    var load = { type: 'load' };
    early.load.forEach(function (f) { f.call(g, load); });
  }
};
})`;

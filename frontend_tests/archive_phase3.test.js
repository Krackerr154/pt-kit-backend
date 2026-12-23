const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'app', 'static');
const readStatic = name => fs.readFileSync(path.join(STATIC_DIR, name), 'utf8');

const PTStats = require(path.join(STATIC_DIR, 'pt-stats.js'));

// ---------------------------------------------------------------------------
// Exact Student-t CDF & inverse (reference implementation matching jStat 1.9.6)
// ---------------------------------------------------------------------------
function gammaln(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - gammaln(1 - z);
  z -= 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i++) x += p[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(x, a, b) {
  const maxIter = 200;
  const eps = 3e-12;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function betainc(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    gammaln(a + b) - gammaln(a) - gammaln(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(x, a, b)) / a;
  return 1 - (bt * betacf(1 - x, b, a)) / b;
}

function studentTCdf(t, df) {
  if (t === 0) return 0.5;
  const x = df / (df + t * t);
  const tail = 0.5 * betainc(x, df / 2, 0.5);
  return t < 0 ? tail : 1 - tail;
}

function studentTInv(p, df) {
  if (p === 0.5) return 0;
  const sign = p < 0.5 ? -1 : 1;
  const target = p < 0.5 ? 1 - p : p;
  let lo = 0;
  let hi = 1;
  while (studentTCdf(hi, df) < target && hi < 1e7) hi *= 2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < target) lo = mid;
    else hi = mid;
  }
  return sign * (lo + hi) / 2;
}

// ---------------------------------------------------------------------------
// Strict RFC-4180 CSV parser for export verification
// ---------------------------------------------------------------------------
function parseCsvRfc4180(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      assert.equal(field.length, 0, `Unexpected quote mid-field at offset ${i}`);
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  assert.equal(inQuotes, false, 'Unterminated quoted CSV field');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Deterministic synthetic cycle & run builders
// ---------------------------------------------------------------------------
function makeCycleRows(cycleNum, opts = {}) {
  const irSlope = opts.irSlope ?? 0.5;
  const tcSlope = opts.tcSlope ?? 0.3;
  const irBase = opts.irBase ?? 25.0;
  const tcBase = opts.tcBase ?? 24.0;
  const nPre = opts.nPre ?? 2;
  const nHeat = opts.nHeat ?? 8;
  const nCool = opts.nCool ?? 2;
  const dt = opts.dt ?? 1;
  const lux = opts.lux ?? 15000;
  const mode = opts.mode ?? 'NORMAL_CYCLIC';
  let t = opts.t0 ?? 0;
  const rows = [];

  for (let i = 0; i < nPre; i++) {
    rows.push({
      cycle_num: cycleNum,
      total_time: t,
      phase_time: i * dt,
      state_label: 'PRE_HEAT',
      ir_temp: irBase,
      tc_temp: tcBase,
      current_lux: 0,
      mode,
    });
    t += dt;
  }
  const heatStart = t;
  for (let h = 0; h < nHeat; h++) {
    const rel = t - heatStart;
    rows.push({
      cycle_num: cycleNum,
      total_time: t,
      phase_time: rel,
      state_label: 'HEATING',
      ir_temp: irBase + irSlope * rel,
      tc_temp: tcBase + tcSlope * rel,
      current_lux: lux + cycleNum * 50 + h * 5,
      mode,
    });
    t += dt;
  }
  if (opts.nHold) {
    const holdTemp = opts.holdTemp ?? 60.0;
    for (let k = 0; k < opts.nHold; k++) {
      rows.push({
        cycle_num: cycleNum,
        total_time: t,
        phase_time: k * dt,
        state_label: 'ISO_HOLD',
        ir_temp: holdTemp,
        tc_temp: holdTemp,
        control_temp: holdTemp,
        current_lux: Math.round(lux * 0.6),
        mode,
      });
      t += dt;
    }
  }
  for (let c = 0; c < nCool; c++) {
    rows.push({
      cycle_num: cycleNum,
      total_time: t,
      phase_time: c * dt,
      state_label: 'COOLING',
      ir_temp: irBase + 1.0,
      tc_temp: tcBase + 0.5,
      current_lux: 0,
      mode,
    });
    t += dt;
  }
  return rows;
}

function makeRunRows(irSlopes, opts = {}) {
  const tcSlopes = opts.tcSlopes || irSlopes.map(s => s * 0.6);
  const dt = opts.dt ?? 1;
  const nHeat = opts.nHeat ?? 8;
  const tStart = opts.t0 ?? 0;
  const gap = opts.gap ?? 5;
  let t = tStart;
  let all = [];
  irSlopes.forEach((s, idx) => {
    const rows = makeCycleRows(idx + 1, {
      ...opts,
      irSlope: s,
      tcSlope: tcSlopes[idx],
      nHeat,
      dt,
      t0: t,
    });
    all = all.concat(rows);
    t = rows[rows.length - 1].total_time + gap;
  });
  return all;
}

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeResponse(ok, status, body) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await tick();
};

// ---------------------------------------------------------------------------
// Tree-structured mini-DOM + HTML fragment parser for running real archive scripts
// ---------------------------------------------------------------------------
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr', 'use', 'path', 'circle', 'rect', 'line',
]);

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function camelToDataAttr(prop) {
  return 'data-' + prop.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
}

function dataAttrToCamel(attr) {
  return attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function parseTokensPalette() {
  const css = readStatic('pt-tokens.css');
  const [light, dark] = css.split(':root[data-theme="dark"]');
  const extract = block => Object.fromEntries(
    [...block.matchAll(/(--pt-[\w-]+):\s*([^;]+);/gi)].map(([, k, v]) => [k, v.trim()]),
  );
  const lightMap = extract(light);
  const darkMap = { ...lightMap, ...extract(dark || '') };
  const resolveVars = map => {
    const out = { ...map };
    for (let pass = 0; pass < 3; pass++) {
      for (const [k, v] of Object.entries(out)) {
        const m = v.match(/^var\((--pt-[\w-]+)\)$/);
        if (m && out[m[1]]) out[k] = out[m[1]];
      }
    }
    return out;
  };
  return { light: resolveVars(lightMap), dark: resolveVars(darkMap) };
}

const TOKEN_PALETTES = parseTokensPalette();

function createArchiveHarness(options = {}) {
  const historyHtml = readStatic('history.html');
  const ptShellJs = readStatic('pt-shell.js');
  const ptStatsJs = readStatic('pt-stats.js');
  const archiveAdvancedJs = readStatic('archive-advanced.js');

  const requests = [];
  const innerHtmlWrites = [];
  const downloads = [];
  const openedUrls = [];
  const createdCharts = [];
  const timers = new Map();
  const intervals = [];
  let nextTimerId = 1;
  let blobCounter = 1;
  const blobStore = new Map();
  const storage = new Map();
  if (options.initialTheme) storage.set('ptkit-theme', options.initialTheme);

  let context = null;

  class MiniEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = opts.bubbles !== undefined ? opts.bubbles : true;
      this.cancelable = !!opts.cancelable;
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
  }

  class MiniNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    get children() {
      return this.childNodes.filter(n => n.nodeType === 1);
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        const items = child.childNodes.slice();
        for (const item of items) this.appendChild(item);
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.nodeType === 11) {
        const items = child.childNodes.slice();
        for (const item of items) this.insertBefore(item, ref);
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    append(...items) {
      for (const item of items) {
        this.appendChild(typeof item === 'string' ? new MiniText(item) : item);
      }
    }
    replaceChildren(...items) {
      for (const c of this.childNodes.slice()) this.removeChild(c);
      this.append(...items);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class MiniText extends MiniNode {
    constructor(text) {
      super(3);
      this._text = String(text ?? '');
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v ?? ''); }
  }

  class MiniFragment extends MiniNode {
    constructor() { super(11); }
  }

  function matchSimpleSelector(el, simple) {
    if (!el || el.nodeType !== 1) return false;
    let rest = simple.trim();
    if (!rest) return false;

    const pseudos = [];
    rest = rest.replace(/:([a-z-]+)(?:\(([^)]*)\))?/gi, (_, name, arg) => {
      pseudos.push([name.toLowerCase(), arg]);
      return '';
    });

    const attrChecks = [];
    rest = rest.replace(/\[([^\]]+)\]/g, (_, body) => {
      const m = body.match(/^([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/);
      if (m) attrChecks.push([m[1], m[2] ?? m[3] ?? m[4] ?? null]);
      return '';
    });

    let idCheck = null;
    rest = rest.replace(/#([\w-]+)/g, (_, id) => {
      idCheck = id;
      return '';
    });

    const classChecks = [];
    rest = rest.replace(/\.([\w-]+)/g, (_, cls) => {
      classChecks.push(cls);
      return '';
    });

    const tagCheck = rest.trim().toLowerCase();
    if (tagCheck && tagCheck !== '*' && el.localName !== tagCheck) return false;
    if (idCheck !== null && el.id !== idCheck) return false;
    for (const cls of classChecks) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const [k, v] of attrChecks) {
      if (!el.hasAttribute(k)) return false;
      if (v !== null && el.getAttribute(k) !== v) return false;
    }
    for (const [name] of pseudos) {
      if (name === 'checked' && !el.checked) return false;
      if (name === 'disabled' && !el.disabled) return false;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some(branch => {
      const parts = branch.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return false;
      if (!matchSimpleSelector(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchSimpleSelector(cur, parts[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  function walkElements(root, fn) {
    for (const child of root.childNodes) {
      if (child.nodeType === 1) {
        fn(child);
        walkElements(child, fn);
      }
    }
  }

  function parseHtmlInto(parent, htmlStr) {
    const stack = [parent];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(htmlStr)) !== null) {
      const [full, closeTag, openTag, attrStr, selfClose, text] = match;
      const top = stack[stack.length - 1];
      if (full.startsWith('<!--')) continue;
      if (closeTag) {
        const low = closeTag.toLowerCase();
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].localName === low) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      if (openTag) {
        const low = openTag.toLowerCase();
        if (low === 'script' || low === 'style') {
          const endRe = new RegExp(`</${low}\\s*>`, 'i');
          const rest = htmlStr.slice(tokenRe.lastIndex);
          const endMatch = endRe.exec(rest);
          if (endMatch) tokenRe.lastIndex += endMatch.index + endMatch[0].length;
          continue;
        }
        const el = new MiniElement(low);
        if (attrStr) {
          const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
          let am;
          while ((am = attrRe.exec(attrStr)) !== null) {
            const k = am[1];
            const v = am[2] ?? am[3] ?? am[4] ?? '';
            el.setAttribute(k, decodeEntities(v));
          }
        }
        top.appendChild(el);
        if (!selfClose && !VOID_TAGS.has(low)) stack.push(el);
        continue;
      }
      if (text !== undefined) {
        top.appendChild(new MiniText(decodeEntities(text)));
      }
    }
  }

  class MiniElement extends MiniNode {
    constructor(tag) {
      super(1);
      this.localName = String(tag).toLowerCase();
      this.tagName = this.localName.toUpperCase();
      this.nodeName = this.tagName;
      this._attrs = {};
      this._classes = new Set();
      this._listeners = {};
      this._styleProps = {};
      this._value = '';
      this._checked = false;
      this._disabled = false;
      this._hidden = false;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 100;
      this.offsetHeight = 44;

      const self = this;
      this.style = new Proxy(
        {
          setProperty(k, v) { self._styleProps[k] = String(v); },
          getPropertyValue(k) { return self._styleProps[k] || ''; },
          removeProperty(k) { delete self._styleProps[k]; },
        },
        {
          get(target, prop) {
            if (prop in target) return target[prop];
            return self._styleProps[prop] ?? '';
          },
          set(_target, prop, val) {
            self._styleProps[prop] = String(val ?? '');
            return true;
          },
        },
      );

      this.classList = {
        add(...cs) {
          for (const c of cs) if (c) self._classes.add(c);
          self._attrs.class = [...self._classes].join(' ');
        },
        remove(...cs) {
          for (const c of cs) self._classes.delete(c);
          self._attrs.class = [...self._classes].join(' ');
        },
        toggle(c, force) {
          const on = force === undefined ? !self._classes.has(c) : !!force;
          if (on) self._classes.add(c);
          else self._classes.delete(c);
          self._attrs.class = [...self._classes].join(' ');
          return on;
        },
        contains(c) { return self._classes.has(c); },
      };

      this.dataset = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          const attr = camelToDataAttr(prop);
          return Object.prototype.hasOwnProperty.call(self._attrs, attr) ? self._attrs[attr] : undefined;
        },
        set(_t, prop, val) {
          if (typeof prop === 'string') self._attrs[camelToDataAttr(prop)] = String(val);
          return true;
        },
        deleteProperty(_t, prop) {
          if (typeof prop === 'string') delete self._attrs[camelToDataAttr(prop)];
          return true;
        },
        ownKeys() {
          return Object.keys(self._attrs).filter(k => k.startsWith('data-')).map(dataAttrToCamel);
        },
      });
    }

    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v ?? ''); }

    get className() { return [...this._classes].join(' '); }
    set className(v) {
      this._classes.clear();
      for (const c of String(v ?? '').split(/\s+/).filter(Boolean)) this._classes.add(c);
      this._attrs.class = [...this._classes].join(' ');
    }

    get value() {
      if (this.localName === 'select') {
        const opts = this.options;
        if (this._value && opts.some(o => o.value === this._value)) return this._value;
        return opts[0] ? opts[0].value : this._value;
      }
      return this._value;
    }
    set value(v) { this._value = String(v ?? ''); }

    get options() {
      if (this.localName !== 'select') return [];
      return this.querySelectorAll('option');
    }

    get checked() { return this._checked; }
    set checked(v) { this._checked = !!v; }

    get disabled() { return this._disabled; }
    set disabled(v) {
      this._disabled = !!v;
      if (this._disabled) this._attrs.disabled = '';
      else delete this._attrs.disabled;
    }

    get hidden() { return this._hidden; }
    set hidden(v) {
      this._hidden = !!v;
      if (this._hidden) this._attrs.hidden = '';
      else delete this._attrs.hidden;
    }

    get type() { return this._attrs.type || ''; }
    set type(v) { this._attrs.type = String(v ?? ''); }

    get href() { return this._attrs.href || ''; }
    set href(v) { this._attrs.href = String(v ?? ''); }

    get download() { return this._attrs.download || ''; }
    set download(v) { this._attrs.download = String(v ?? ''); }

    get title() { return this._attrs.title || ''; }
    set title(v) { this._attrs.title = String(v ?? ''); }

    get textContent() {
      return this.childNodes.map(n => n.textContent).join('');
    }
    set textContent(v) {
      for (const c of this.childNodes.slice()) this.removeChild(c);
      const str = String(v ?? '');
      if (str.length) this.appendChild(new MiniText(str));
    }

    get innerText() { return this.textContent; }
    set innerText(v) { this.textContent = v; }

    get innerHTML() {
      return this.childNodes.map(n => {
        if (n.nodeType === 3) return n.textContent;
        if (n.nodeType === 1) {
          const attrs = Object.entries(n._attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
          return `<${n.localName}${attrs}>${n.innerHTML}</${n.localName}>`;
        }
        return '';
      }).join('');
    }
    set innerHTML(v) {
      const str = String(v ?? '');
      innerHtmlWrites.push({ id: this.id, tag: this.localName, value: str });
      for (const c of this.childNodes.slice()) this.removeChild(c);
      if (str.length) parseHtmlInto(this, str);
    }

    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      this._attrs[key] = val;
      if (key === 'class') this.className = val;
      else if (key === 'value') this._value = val;
      else if (key === 'disabled') this._disabled = true;
      else if (key === 'hidden') this._hidden = true;
      else if (key === 'checked') this._checked = true;
      else if (key === 'style') {
        for (const decl of val.split(';')) {
          const idx = decl.indexOf(':');
          if (idx > 0) {
            const prop = decl.slice(0, idx).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            this._styleProps[prop] = decl.slice(idx + 1).trim();
          }
        }
      }
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
    }
    removeAttribute(k) {
      delete this._attrs[k];
      if (k === 'disabled') this._disabled = false;
      else if (k === 'hidden') this._hidden = false;
      else if (k === 'checked') this._checked = false;
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this._attrs, k);
    }

    querySelector(sel) {
      let found = null;
      walkElements(this, el => {
        if (!found && matchesSelector(el, sel)) found = el;
      });
      return found;
    }
    querySelectorAll(sel) {
      const out = [];
      walkElements(this, el => {
        if (matchesSelector(el, sel)) out.push(el);
      });
      return out;
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    matches(sel) { return matchesSelector(this, sel); }

    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
      if (!this._listeners[type]) return;
      this._listeners[type] = this._listeners[type].filter(f => f !== fn);
    }
    dispatchEvent(ev) {
      const event = ev instanceof MiniEvent ? ev : Object.assign(new MiniEvent(ev?.type || 'event'), ev);
      event.target = this;
      let cur = this;
      while (cur && cur.nodeType === 1) {
        event.currentTarget = cur;
        const handlers = (cur._listeners[event.type] || []).slice();
        for (const fn of handlers) fn.call(cur, event);
        const inlineCode = cur._attrs['on' + event.type];
        if (inlineCode && context) {
          vm.runInContext(`(function(event){ ${inlineCode} })`, context).call(cur, event);
        }
        if (!event.bubbles || event.propagationStopped) break;
        cur = cur.parentElement;
      }
      return !event.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      if (this.localName === 'a' && this.download && this.href && blobStore.has(this.href)) {
        const entry = blobStore.get(this.href);
        downloads.push({ filename: this.download, text: entry.text, type: entry.type });
      }
      if (this.localName === 'input' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent(new MiniEvent('click'));
        this.dispatchEvent(new MiniEvent('change'));
        return;
      }
      this.dispatchEvent(new MiniEvent('click'));
    }
    focus() { document.activeElement = this; }
    blur() { if (document.activeElement === this) document.activeElement = null; }
    getContext() { return { save() {}, restore() {}, clearRect() {}, fillRect() {} }; }
    getBoundingClientRect() { return { left: 334, top: 4, width: 44, height: 40, right: 378, bottom: 44 }; }
  }

  const documentElement = new MiniElement('html');
  const head = new MiniElement('head');
  const body = new MiniElement('body');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const bodyMatch = historyHtml.match(/<body([^>]*)>([\s\S]*)<\/body>/i);
  assert.ok(bodyMatch, 'history.html must contain <body>');
  const bodyClassMatch = bodyMatch[1].match(/class="([^"]*)"/);
  if (bodyClassMatch) body.className = bodyClassMatch[1];
  parseHtmlInto(body, bodyMatch[2]);

  const docListeners = {};
  const document = {
    readyState: 'complete',
    activeElement: null,
    documentElement,
    head,
    body,
    createElement(tag) { return new MiniElement(tag); },
    createElementNS(_ns, tag) { return new MiniElement(tag); },
    createTextNode(text) { return new MiniText(text); },
    createDocumentFragment() { return new MiniFragment(); },
    getElementById(id) {
      let found = null;
      walkElements(documentElement, el => {
        if (!found && el.id === id) found = el;
      });
      return found;
    },
    querySelector(sel) { return documentElement.querySelector(sel); },
    querySelectorAll(sel) { return documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter(f => f !== fn);
    },
  };

  class MockChart {
    static instances = {};
    constructor(_ctx, config) {
      this.id = 'chart_' + (createdCharts.length + 1);
      this.config = config;
      this.data = config.data;
      this.options = config.options || {};
      this.destroyed = false;
      this.updates = [];
      MockChart.instances[this.id] = this;
      createdCharts.push(this);
    }
    update(mode) { this.updates.push(mode ?? 'default'); }
    destroy() {
      this.destroyed = true;
      delete MockChart.instances[this.id];
    }
    resetZoom() { this.zoomReset = true; }
  }

  class MockBlob {
    constructor(parts, opts = {}) {
      this.text = parts.map(p => String(p)).join('');
      this.type = opts.type || '';
    }
  }

  const MockURL = {
    createObjectURL(blob) {
      const url = 'blob:mock-' + (blobCounter++);
      blobStore.set(url, { text: blob.text ?? '', type: blob.type ?? '' });
      return url;
    },
    revokeObjectURL() { /* Keep captured text readable for inspection. */ },
  };

  const fetchHandler = options.fetch || (url => {
    if (url === '/api/experiments') {
      return Promise.resolve(makeResponse(true, 200, options.experiments || []));
    }
    const m = url.match(/^\/api\/experiment\/(\d+)$/);
    if (m && options.experimentData && options.experimentData[m[1]]) {
      return Promise.resolve(makeResponse(true, 200, options.experimentData[m[1]]));
    }
    return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
  });

  const fetch = (url, opts = {}) => {
    const method = (opts && opts.method) || 'GET';
    requests.push({ method, url });
    return fetchHandler(url, opts);
  };

  let scrollYValue = 0;

  context = {
    document,
    Chart: MockChart,
    jStat: { studentt: { cdf: studentTCdf, inv: studentTInv } },
    Event: MiniEvent,
    Blob: MockBlob,
    URL: MockURL,
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    fetch,
    innerWidth: options.innerWidth ?? 1440,
    innerHeight: options.innerHeight ?? 900,
    get scrollY() { return scrollYValue; },
    set scrollY(v) { scrollYValue = Number(v) || 0; },
    scrollTo(xOrOpts, y) {
      if (typeof xOrOpts === 'object' && xOrOpts !== null) {
        if (typeof xOrOpts.top === 'number') scrollYValue = xOrOpts.top;
      } else if (typeof y === 'number') {
        scrollYValue = y;
      }
    },
    requestAnimationFrame(fn) { fn(); return 1; },
    cancelAnimationFrame() {},
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    matchMedia(query) {
      return {
        matches: query.includes('reduced-motion')
          ? !!options.reducedMotion
          : query.includes('dark')
            ? options.systemTheme === 'dark'
            : false,
        addEventListener() {},
      };
    },
    getComputedStyle() {
      const theme = documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const palette = TOKEN_PALETTES[theme];
      return { getPropertyValue: k => palette[k] || '' };
    },
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval() {},
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      const entry = { id, fn, ms, cleared: false };
      timers.set(id, entry);
      if (ms <= 500) {
        setImmediate(() => {
          if (!entry.cleared) {
            timers.delete(id);
            fn();
          }
        });
      }
      return id;
    },
    clearTimeout(id) {
      const entry = timers.get(id);
      if (entry) {
        entry.cleared = true;
        timers.delete(id);
      }
    },
    open(url) { openedUrls.push(url); },
    alert() { throw new Error('window.alert must not be called'); },
  };
  context.window = context;
  vm.createContext(context);

  // Execute scripts in exact history.html order: pt-shell -> pt-stats -> inline script -> archive-advanced
  vm.runInContext(ptShellJs, context, { filename: 'pt-shell.js' });
  vm.runInContext(ptStatsJs, context, { filename: 'pt-stats.js' });

  const inlineScripts = [...historyHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert.ok(inlineScripts.length >= 1, 'history.html must have main inline script');
  for (let i = 0; i < inlineScripts.length; i++) {
    vm.runInContext(inlineScripts[i], context, { filename: `history-inline-${i}.js` });
  }
  vm.runInContext(archiveAdvancedJs, context, { filename: 'archive-advanced.js' });

  // Fire DOMContentLoaded listeners registered by pt-shell.js / scripts
  for (const fn of (docListeners.DOMContentLoaded || []).slice()) fn();

  function selectCheckboxes(ids) {
    const wanted = new Set(ids.map(String));
    const boxes = document.querySelectorAll('.chk');
    for (const box of boxes) {
      const shouldCheck = wanted.has(String(box.value));
      if (box.checked !== shouldCheck) {
        box.checked = shouldCheck;
        box.dispatchEvent(new MiniEvent('change'));
      }
    }
  }

  return {
    c: context,
    doc: document,
    el: id => document.getElementById(id),
    requests,
    innerHtmlWrites,
    downloads,
    openedUrls,
    createdCharts,
    intervals,
    selectCheckboxes,
    latestChart: () => createdCharts[createdCharts.length - 1] || null,
  };
}

// ===========================================================================
// 1. Asset, stylesheet, script-ordering, and theme contract
// ===========================================================================
test('asset & theme contract: pt-archive.css loaded, pt-stats.js intact, zero emojis/hardcoded hex/prohibited APIs', () => {
  const html = readStatic('history.html');
  const archiveCss = readStatic('pt-archive.css');
  const advJs = readStatic('archive-advanced.js');

  // Stylesheet & script order
  const shellJsAt = html.indexOf('<script src="/static/pt-shell.js"></script>');
  const tokensAt = html.indexOf('/static/pt-tokens.css');
  const shellCssAt = html.indexOf('/static/pt-shell.css');
  const archiveCssAt = html.indexOf('/static/pt-archive.css');
  const statsAt = html.indexOf('/static/pt-stats.js');
  const inlineAt = html.indexOf('<script>\n') !== -1 ? html.indexOf('<script>\n') : html.indexOf('<script>');
  const advAt = html.indexOf('/static/archive-advanced.js');

  assert.ok(shellJsAt > 0, 'pt-shell.js present');
  assert.ok(tokensAt > shellJsAt, 'pt-tokens.css follows pt-shell.js');
  assert.ok(shellCssAt > tokensAt, 'pt-shell.css follows pt-tokens.css');
  assert.ok(archiveCssAt > shellCssAt, 'pt-archive.css follows pt-shell.css');
  assert.ok(statsAt > shellJsAt && inlineAt > statsAt, 'pt-stats.js precedes inline script');
  assert.ok(advAt > inlineAt, 'archive-advanced.js follows inline script');

  // Zero emoji glyphs across all Phase 3 frontend files
  for (const [name, content] of [
    ['history.html', html],
    ['pt-archive.css', archiveCss],
    ['archive-advanced.js', advJs],
  ]) {
    const emojis = content.match(/[\p{Extended_Pictographic}\uFE0F]/gu);
    assert.equal(emojis, null, `${name} must contain zero emoji glyphs (found: ${emojis?.join(' ')})`);

    // Zero hardcoded hex or white color declarations
    const hardcoded = content.match(/(?:background(?:-color)?|border(?:-color)?|color)\s*:\s*(?:white\b|#[a-f\d]{3,8}\b)/gi);
    assert.equal(hardcoded, null, `${name} must use semantic --pt-* tokens only (found: ${hardcoded?.join(', ')})`);

    // Zero prohibited dashboard/hardware endpoints on /history
    assert.doesNotMatch(content, /\/api\/current_status/, `${name} must not call /api/current_status`);
    assert.doesNotMatch(content, /\/api\/archive\/count/, `${name} must not call /api/archive/count`);
    assert.doesNotMatch(content, /\/api\/check_command/, `${name} must not probe /api/check_command`);
    assert.doesNotMatch(content, /\/api\/insert_data/, `${name} must not call /api/insert_data`);
  }

  // pt-archive.css must define responsive split layout (>=800px) & mobile portrait states
  assert.match(archiveCss, /392px/, 'pt-archive.css should target 392px desktop archive rail');
  assert.match(archiveCss, /data-mobile-view/, 'pt-archive.css should style mobile list/detail transitions');

  // PTStats numerical reference surface untouched
  for (const fn of [
    'isPlottableRow', 'isHeatingRow', 'filterPlottable', 'filterHeating',
    'groupDataByCycle', 'interpolateToGrid', 'buildCommonTimeGrid',
    'calculateSlopeStats', 'calculateLinearRegression', 'calculateStatistics',
    'slopeCI95', 'welchTTest',
  ]) {
    assert.equal(typeof PTStats[fn], 'function', `PTStats.${fn} must remain exported`);
  }
});

// ===========================================================================
// 2. Honest states: loading, empty, filtered-empty + clear, error + retry
// ===========================================================================
test('honest states: loading, empty archive, filtered-empty + clear, and error + retry recovery', async () => {
  // 2a. Loading state stays honest while /api/experiments is pending, then empty []
  const initialDefer = defer();
  const hEmpty = createArchiveHarness({
    fetch: url => {
      assert.equal(url, '/api/experiments');
      return initialDefer.promise;
    },
  });

  assert.equal(hEmpty.el('archiveStatus').textContent, 'Loading archive');
  assert.ok(hEmpty.el('archiveLoadingState') || /loading/i.test(hEmpty.el('sampleList').textContent));
  assert.equal(hEmpty.el('compareBtn').disabled, true);
  assert.equal(hEmpty.el('analysisBtn').disabled, true);
  assert.equal(hEmpty.el('csvBtn').disabled, true);

  initialDefer.resolve(makeResponse(true, 200, []));
  await settle();

  assert.equal(hEmpty.el('archiveStatus').textContent, 'Archive empty');
  assert.equal(hEmpty.el('archiveCount').hidden, true);
  assert.ok(hEmpty.el('archiveEmptyState'), 'empty archive must render #archiveEmptyState');
  assert.equal(hEmpty.el('archiveFilteredEmpty'), null, 'empty archive must not pretend filters hid runs');
  assert.equal(hEmpty.el('compareBtn').disabled, true);
  assert.equal(hEmpty.el('analysisBtn').disabled, true);
  assert.equal(hEmpty.el('csvBtn').disabled, true);
  assert.equal(hEmpty.intervals.length, 0, '/history must register zero polling intervals');

  // 2b. Error state (503) + retry recovery (200) + filtered-empty + clearFiltersBtn
  const runs = [
    { id: 41, sample_name: 'AuNP-050mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
    { id: 42, sample_name: 'Blank-Control', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T10:00:00Z' },
  ];
  let attempt = 0;
  const hRetry = createArchiveHarness({
    fetch: url => {
      if (url === '/api/experiments') {
        attempt += 1;
        if (attempt === 1) return Promise.resolve(makeResponse(false, 503, { detail: 'DB offline' }));
        return Promise.resolve(makeResponse(true, 200, runs));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    },
  });
  await settle();

  assert.equal(hRetry.el('archiveStatus').textContent, 'Archive unavailable');
  assert.equal(hRetry.el('archiveCount').hidden, true, 'error must not masquerade as 0 archive runs');
  assert.ok(hRetry.el('archiveErrorState'), 'error state must render #archiveErrorState');
  assert.match(hRetry.el('sampleList').textContent, /Archive data could not be loaded/);
  assert.ok(hRetry.el('retryArchiveBtn'), 'error state must provide #retryArchiveBtn');
  assert.equal(hRetry.el('analysisBtn').disabled, true);
  assert.equal(hRetry.el('compareBtn').disabled, true);
  assert.equal(hRetry.el('csvBtn').disabled, true);

  // Click Retry -> recovers cleanly
  hRetry.el('retryArchiveBtn').click();
  await settle();

  assert.equal(attempt, 2, 'clicking #retryArchiveBtn triggers a fresh GET /api/experiments');
  assert.equal(hRetry.el('archiveStatus').textContent, 'Archive loaded');
  assert.equal(hRetry.el('archiveCount').hidden, false);
  assert.equal(hRetry.el('archiveCount').textContent, '2');
  assert.equal(hRetry.doc.querySelectorAll('.chk').length, 2);

  // Filter to non-matching query -> #archiveFilteredEmpty + #clearFiltersBtn
  hRetry.el('operatorSelect').value = 'Gerald';
  hRetry.el('searchBox').value = 'NONEXISTENT-999';
  hRetry.c.filterSamples();

  assert.ok(hRetry.el('archiveFilteredEmpty'), 'non-matching filter renders #archiveFilteredEmpty');
  assert.ok(hRetry.el('clearFiltersBtn'), 'filtered-empty renders #clearFiltersBtn');
  assert.equal(hRetry.doc.querySelectorAll('.chk').length, 0);

  hRetry.el('clearFiltersBtn').click();
  assert.equal(hRetry.el('operatorSelect').value, 'all');
  assert.equal(hRetry.el('searchBox').value, '');
  assert.equal(hRetry.doc.querySelectorAll('.chk').length, 2);
});

// ===========================================================================
// 3. XSS safety across list, filters, metrics, stats, compare, batch, and log
// ===========================================================================
test('XSS safety: malicious sample and operator names render strictly as textContent, never raw HTML', async () => {
  const xssSample = '<img src=x onerror=alert(1)>';
  const xssOperator = '<script>window.__xss=1</script>';
  const xssSample2 = '<svg onload=alert(2)>Blank';
  const runs = [
    { id: 91, sample_name: xssSample, operator_name: xssOperator, mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
    { id: 92, sample_name: xssSample2, operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T09:00:00Z' },
    { id: 93, sample_name: 'Short-XSS', operator_name: xssOperator, mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
  ];
  const experimentData = {
    91: makeRunRows([1.2, 1.4, 1.6], { irBase: 25 }),
    92: makeRunRows([0.2, 0.3, 0.4], { irBase: 24 }),
    93: makeRunRows([0.5, 0.6], { irBase: 24 }),
  };

  const h = createArchiveHarness({ experiments: runs, experimentData });
  await settle();

  // Check list & operator dropdown
  assert.equal(h.doc.querySelectorAll('#sampleList img, #sampleList script, #sampleList svg').length, 0);
  assert.ok(h.el('sampleList').textContent.includes(xssSample));
  assert.ok(h.el('sampleList').textContent.includes(xssOperator));
  assert.ok(h.el('operatorSelect').options.some(o => o.textContent === xssOperator));

  // Single-run analysis + Advanced view + Batch view
  h.selectCheckboxes([91]);
  await settle();
  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('advanced');
  await settle();
  assert.equal(h.doc.querySelectorAll('#statsBox img, #statsBox script').length, 0);
  assert.equal(h.doc.querySelectorAll('#quickMetricsPanel img, #quickMetricsPanel script').length, 0);

  // Two-run compare (>=3 cycles)
  h.selectCheckboxes([91, 92]);
  h.c.loadCompare();
  await settle();
  assert.equal(h.doc.querySelectorAll('#compareStatsBox img, #compareStatsBox script').length, 0);
  assert.equal(
    h.doc.querySelectorAll('#compareStatsBox svg').filter(s => !s.classList.contains('pt-icon') || s.hasAttribute('onload')).length,
    0,
  );
  assert.ok(h.el('compareStatsBox').textContent.includes(xssSample));
  assert.ok(h.el('compareStatsBox').textContent.includes(xssSample2));

  // Two-run compare (<3 cycles declined branch)
  h.selectCheckboxes([91, 93]);
  h.c.loadCompare();
  await settle();
  assert.equal(h.doc.querySelectorAll('#compareStatsBox img, #compareStatsBox script').length, 0);
  assert.ok(h.el('compareStatsBox').textContent.includes(xssSample));

  // Batch stats view + debug log
  h.selectCheckboxes([91]);
  await settle();
  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('batch');
  await settle();
  h.c.log(xssSample + ' ' + xssOperator);
  assert.equal(h.doc.querySelectorAll('#batchStatsBox img, #batchStatsBox script').length, 0);
  assert.equal(h.doc.querySelectorAll('#debugBox img, #debugBox script').length, 0);
  assert.ok(h.el('debugBox').textContent.includes(xssSample));

  // Global guarantee: no untrusted payload substring ever entered innerHTML anywhere
  for (const write of h.innerHtmlWrites) {
    assert.ok(!write.value.includes('<img'), `innerHTML on #${write.id} must never receive untrusted <img>`);
    assert.ok(!write.value.includes('<script'), `innerHTML on #${write.id} must never receive untrusted <script>`);
    assert.ok(!write.value.includes('onerror='), `innerHTML on #${write.id} must never receive onerror=`);
    assert.ok(!write.value.includes('onload='), `innerHTML on #${write.id} must never receive onload=`);
  }
});

// ===========================================================================
// 4. No blanket list pre-fetch & no auto-blank inference
// ===========================================================================
test('no blanket /api/experiment/{id} pre-fetch and no auto-blank inference from record names', async () => {
  const runs = [
    { id: 10, sample_name: 'Blank-DI', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
    { id: 11, sample_name: 'Water Blank', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T10:00:00Z' },
    { id: 12, sample_name: 'AuNP-050mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T11:00:00Z' },
  ];
  const experimentData = {
    10: makeRunRows([0.1, 0.12, 0.11]),
    11: makeRunRows([0.09, 0.1, 0.11]),
    12: makeRunRows([0.8, 0.9, 1.0]),
  };

  const h = createArchiveHarness({ experiments: runs, experimentData });
  await settle();

  // Only GET /api/experiments on initial load
  assert.deepEqual(h.requests, [{ method: 'GET', url: '/api/experiments' }]);
  assert.equal(h.c.getSelected().length, 0, 'must not auto-select Blank-DI or Water Blank');
  assert.equal(h.el('compareBtn').disabled, true);
  assert.equal(h.el('analysisBtn').disabled, true);
  assert.equal(h.el('csvBtn').disabled, true);

  // Only when user selects one run does that single /api/experiment/{id} fetch fire
  h.selectCheckboxes([12]);
  await settle();
  assert.deepEqual(h.requests, [
    { method: 'GET', url: '/api/experiments' },
    { method: 'GET', url: '/api/experiment/12' },
  ]);
});

// ===========================================================================
// 5. Stale detail, analysis, compare, and batch response guards
// ===========================================================================
test('stale response guards discard delayed responses across quick metrics, analysis, compare, and batch', async () => {
  const runs = [
    { id: 101, sample_name: 'Run-A-Slow', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
    { id: 102, sample_name: 'Run-B-Fast', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T09:00:00Z' },
    { id: 103, sample_name: 'Run-C-Fast', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
  ];
  const rowsA = makeRunRows([2.0, 2.2, 2.4], { irBase: 70.0, tcBase: 65.0 }); // max > 86 °C
  const rowsB = makeRunRows([0.5, 0.6, 0.7], { irBase: 30.0, tcBase: 28.0 }); // max ~ 34.9 °C
  const rowsC = makeRunRows([0.1, 0.2, 0.3], { irBase: 22.0, tcBase: 21.0 }); // max ~ 24.1 °C

  const queues = { 101: [], 102: [], 103: [] };
  const h = createArchiveHarness({
    fetch: url => {
      if (url === '/api/experiments') return Promise.resolve(makeResponse(true, 200, runs));
      const m = url.match(/^\/api\/experiment\/(\d+)$/);
      if (m && queues[m[1]] && queues[m[1]].length > 0) {
        return queues[m[1]].shift();
      }
      if (m && m[1] === '101') return Promise.resolve(makeResponse(true, 200, rowsA));
      if (m && m[1] === '102') return Promise.resolve(makeResponse(true, 200, rowsB));
      if (m && m[1] === '103') return Promise.resolve(makeResponse(true, 200, rowsC));
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    },
  });
  await settle();

  // 5a. Quick metrics: Run A (101) slow, immediately switch to Run B (102) fast
  const slowQmA = defer();
  queues[101].push(slowQmA.promise);
  h.selectCheckboxes([101]);
  h.selectCheckboxes([102]);
  await settle();

  assert.equal(h.el('quickMetricsPanel').dataset.expId, '102');
  assert.match(h.el('quickMetricsPanel').textContent, /34\.9 °C/);

  // Resolve slow Run A late -> Run B metrics must stay intact
  slowQmA.resolve(makeResponse(true, 200, rowsA));
  await settle();
  assert.equal(h.el('quickMetricsPanel').dataset.expId, '102');
  assert.match(h.el('quickMetricsPanel').textContent, /34\.9 °C/);
  assert.doesNotMatch(h.el('quickMetricsPanel').textContent, /86\.\d °C/);

  // 5b. Unchecking while quick-metrics fetch is in flight -> late response stays hidden
  const slowQmUncheck = defer();
  queues[101].push(slowQmUncheck.promise);
  h.selectCheckboxes([101]);
  h.selectCheckboxes([]);
  slowQmUncheck.resolve(makeResponse(true, 200, rowsA));
  await settle();
  assert.equal(h.el('quickMetricsPanel').style.display, 'none');

  // 5c. Single-run loadExpAnalysis(): Run A slow, then Run B fast, then Run A resolves late
  const slowAnalysisA = defer();
  h.selectCheckboxes([101]);
  await settle(); // quick metrics for 101 finishes
  queues[101].push(slowAnalysisA.promise);
  h.c.loadExpAnalysis();

  h.selectCheckboxes([102]);
  await settle();
  h.c.loadExpAnalysis();
  await settle();

  assert.equal(h.c.currentExpName, 'Run-B-Fast');
  assert.equal(h.el('analysisWorkspace').dataset.activeExpIds, '102');
  assert.equal(h.latestChart().options.plugins.title.text, 'Expanded: Run-B-Fast');

  // Resolve slow Run A analysis late -> Run B must NOT be overwritten
  slowAnalysisA.resolve(makeResponse(true, 200, rowsA));
  await settle();
  assert.equal(h.c.currentExpName, 'Run-B-Fast');
  assert.equal(h.el('analysisWorkspace').dataset.activeExpIds, '102');
  assert.equal(h.latestChart().options.plugins.title.text, 'Expanded: Run-B-Fast');
  assert.equal(h.c.currentData[0].ir_temp, 30.0);

  // 5d. loadCompare(): A+B slow, then B+C fast, then A+B resolves late
  const slowCmpA = defer();
  queues[101].push(slowCmpA.promise);
  h.selectCheckboxes([101, 102]);
  h.c.loadCompare();

  h.selectCheckboxes([102, 103]);
  const expectedCmpIds = h.c.getSelected().map(s => String(s.id)).join(',');
  h.c.loadCompare();
  await settle();
  assert.equal(h.el('analysisWorkspace').dataset.activeExpIds, expectedCmpIds);
  assert.ok(h.el('compareStatsBox').textContent.includes('Run-C-Fast'));

  slowCmpA.resolve(makeResponse(true, 200, rowsA));
  await settle();
  assert.equal(h.el('analysisWorkspace').dataset.activeExpIds, expectedCmpIds);
  assert.ok(h.el('compareStatsBox').textContent.includes('Run-C-Fast'));
  assert.ok(!h.el('compareStatsBox').textContent.includes('Run-A-Slow'));

  // 5e. Batch view stale guard: start batch (slow), leave to expanded before batch finishes
  h.selectCheckboxes([102]);
  await settle();
  h.c.loadExpAnalysis();
  await settle();
  const slowBatchA = defer();
  queues[101].push(slowBatchA.promise);
  h.c.switchView('batch');
  h.c.switchView('expanded');
  const chartOnExpanded = h.latestChart();
  slowBatchA.resolve(makeResponse(true, 200, rowsA));
  await settle();
  assert.equal(h.latestChart(), chartOnExpanded, 'late batch response must not overwrite active expanded chart');
});

// ===========================================================================
// 6. Selection eligibility, 2-vs-3-cycle Welch boundary, degenerate & unequal
//    intervals, no extrapolation, and exact PTStats numerical parity
// ===========================================================================
test('selection eligibility, 2-vs-3-cycle Welch boundary, degenerate/unequal intervals, and PTStats parity', async () => {
  // Run 41: 3 usable cycles, IR slopes [1.8, 2.0, 2.2] (mean=2.0, sd=0.2), TC slopes [1.1, 1.2, 1.3]
  const rows41 = makeRunRows([1.8, 2.0, 2.2], { tcSlopes: [1.1, 1.2, 1.3], irBase: 30, tcBase: 29, nHeat: 10, dt: 1, t0: 10 });
  // Run 42: 3 usable cycles, IR slopes [0.2, 0.3, 0.4] (mean=0.3, sd=0.1), dt=2s & t0=500 (unequal interval + offset!)
  const rows42 = makeRunRows([0.2, 0.3, 0.4], { tcSlopes: [0.15, 0.2, 0.25], irBase: 24, tcBase: 23.5, nHeat: 10, dt: 2, t0: 500 });
  // Run 43: 2 usable cycles + 1 sparse cycle with only 2 HEATING pts (excluded by >2 rule -> n=2!)
  const rows43 = makeRunRows([0.6, 0.8], { tcSlopes: [0.4, 0.5], irBase: 25, nHeat: 8, dt: 1 })
    .concat(makeCycleRows(3, { irSlope: 1.5, tcSlope: 1.0, nHeat: 2, t0: 100 }));
  // Run 44 & 45: degenerate identical constant slopes [0.5, 0.5, 0.5] -> zero variance
  const rows44 = makeRunRows([0.5, 0.5, 0.5], { irBase: 25, nHeat: 6 });
  const rows45 = makeRunRows([0.5, 0.5, 0.5], { irBase: 25, nHeat: 6 });
  // Run 46: PRE_HEAT-only (zero heating rows)
  const rows46 = makeCycleRows(1, { nPre: 4, nHeat: 0, nCool: 2 });

  const runs = [
    { id: 41, sample_name: 'AuNP-3Cyc', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-10T09:00:00Z' },
    { id: 42, sample_name: 'Blank-3Cyc-2s', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-09T09:00:00Z' },
    { id: 43, sample_name: 'Short-2Cyc', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-08T09:00:00Z' },
    { id: 44, sample_name: 'Const-A', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
    { id: 45, sample_name: 'Const-B', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T09:00:00Z' },
    { id: 46, sample_name: 'NoHeat-Run', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
  ];

  // Reference calculations directly against unchanged pt-stats.js
  const ref41IR = PTStats.calculateSlopeStats(rows41, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const ref41TC = PTStats.calculateSlopeStats(rows41, 'cycle_num', 'state_label', 'total_time', 'tc_temp');
  const ref42IR = PTStats.calculateSlopeStats(rows42, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const ref43IR = PTStats.calculateSlopeStats(rows43, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const refReg41IR = PTStats.calculateLinearRegression(rows41, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const refReg41TC = PTStats.calculateLinearRegression(rows41, 'cycle_num', 'state_label', 'total_time', 'tc_temp');
  const refWelch41v42 = PTStats.welchTTest(ref41IR.slopes, ref42IR.slopes, studentTCdf);

  // Verify PTStats helper still accepts n=2 for CI95 and Welch (module unchanged)
  assert.equal(ref43IR.n, 2, 'sparse 2-point 3rd cycle must be excluded, leaving n=2');
  const ci43 = PTStats.slopeCI95(ref43IR, studentTInv);
  assert.ok(Number.isFinite(ci43) && ci43 > 0, 'PTStats.slopeCI95 still accepts n=2');
  const expectedCi43 = (ref43IR.sd / Math.sqrt(2)) * studentTInv(0.975, 1);
  assert.ok(Math.abs(ci43 - expectedCi43) < 1e-12);
  assert.ok(PTStats.welchTTest(ref41IR.slopes, ref43IR.slopes, studentTCdf) !== null, 'PTStats.welchTTest itself still accepts n=2');

  // Verify unequal-interval interpolation without extrapolation + population SD vs sample SD
  const misC1 = [
    { cycle_num: 1, total_time: 0, state_label: 'HEATING', ir_temp: 20, tc_temp: 20 },
    { cycle_num: 1, total_time: 1, state_label: 'HEATING', ir_temp: 22, tc_temp: 22 },
    { cycle_num: 1, total_time: 2, state_label: 'HEATING', ir_temp: 24, tc_temp: 24 },
    { cycle_num: 1, total_time: 3, state_label: 'HEATING', ir_temp: 26, tc_temp: 26 },
    { cycle_num: 1, total_time: 4, state_label: 'HEATING', ir_temp: 28, tc_temp: 28 },
    { cycle_num: 1, total_time: 5, state_label: 'HEATING', ir_temp: 30, tc_temp: 30 },
  ];
  const misC2 = [
    { cycle_num: 2, total_time: 100, state_label: 'HEATING', ir_temp: 30, tc_temp: 30 },
    { cycle_num: 2, total_time: 102, state_label: 'HEATING', ir_temp: 34, tc_temp: 34 },
    { cycle_num: 2, total_time: 104, state_label: 'HEATING', ir_temp: 38, tc_temp: 38 },
  ];
  const bandStats = PTStats.calculateStatistics(misC1.concat(misC2), 'cycle_num', 'total_time', 'ir_temp', 'tc_temp', 'state_label');
  const meanByT = Object.fromEntries(bandStats.ir.mean.map(p => [p.x, p.y]));
  const upByT = Object.fromEntries(bandStats.ir.upper.map(p => [p.x, p.y]));
  // At t=1: C1=22, C2 interpolated linearly=32 -> mean=27, pop SD=5 (NOT sample SD 7.071)
  assert.ok(Math.abs(meanByT[1] - 27) < 1e-12);
  assert.ok(Math.abs((upByT[1] - meanByT[1]) - 5) < 1e-12, 'overlay bands must use population SD');
  // At t=5: outside C2's [0..4] range -> NO extrapolation! Only C1=30 -> mean=30, SD=0
  assert.ok(Math.abs(meanByT[5] - 30) < 1e-12, 'must not extrapolate Cycle 2 past its max time');
  assert.ok(Math.abs(upByT[5] - 30) < 1e-12);

  // Now exercise full UI contract in harness
  const h = createArchiveHarness({
    experiments: runs,
    experimentData: { 41: rows41, 42: rows42, 43: rows43, 44: rows44, 45: rows45, 46: rows46 },
  });
  await settle();

  // 0 selected
  assert.equal(h.el('compareBtn').disabled, true);
  assert.equal(h.el('analysisBtn').disabled, true);
  assert.equal(h.el('csvBtn').disabled, true);

  // 1 selected -> single-run analysis enabled + exact numeric parity in Advanced view
  h.selectCheckboxes([41]);
  assert.equal(h.el('compareBtn').disabled, false);
  assert.equal(h.el('analysisBtn').disabled, false);
  assert.equal(h.el('csvBtn').disabled, false);

  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('advanced');
  await settle();

  const adv = h.c.lastAdvancedSummary;
  assert.ok(adv, 'lastAdvancedSummary populated');
  assert.ok(Math.abs(adv.statsIR.mean - ref41IR.mean) < 1e-12);
  assert.ok(Math.abs(adv.statsIR.sd - ref41IR.sd) < 1e-12);
  assert.ok(Math.abs(adv.statsTC.mean - ref41TC.mean) < 1e-12);
  assert.ok(Math.abs(adv.statsTC.sd - ref41TC.sd) < 1e-12);
  assert.ok(Math.abs(adv.ciIR - PTStats.slopeCI95(ref41IR, studentTInv)) < 1e-12);
  assert.ok(Math.abs(adv.ciTC - PTStats.slopeCI95(ref41TC, studentTInv)) < 1e-12);
  assert.ok(Math.abs(adv.regIR.r2 - refReg41IR.r2) < 1e-12);
  assert.ok(Math.abs(adv.regTC.r2 - refReg41TC.r2) < 1e-12);
  assert.match(h.el('statsBox').textContent, /visual guide only/i);

  // Single-run n=2 CI still works in UI (PTStats.slopeCI95 accepts n=2)
  h.selectCheckboxes([43]);
  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('advanced');
  await settle();
  assert.ok(Math.abs(h.c.lastAdvancedSummary.ciIR - expectedCi43) < 1e-12);
  assert.doesNotMatch(h.el('statsBox').textContent, /n\/a \(need n(?:≥|>=)2\)/);

  // Zero-heating run -> n=0, CI n/a, no crash
  h.selectCheckboxes([46]);
  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('advanced');
  await settle();
  assert.equal(h.c.lastAdvancedSummary.statsIR.n, 0);
  assert.equal(h.c.lastAdvancedSummary.ciIR, null);

  // 2 selected (3 vs 3 cycles, unequal sampling intervals 1s vs 2s) -> Welch runs & matches PTStats
  h.selectCheckboxes([41, 42]);
  assert.equal(h.el('analysisBtn').disabled, true, 'single-run analysis disabled when 2 runs selected');
  assert.equal(h.el('compareBtn').disabled, false);
  assert.equal(h.el('csvBtn').disabled, false);

  h.c.loadCompare();
  await settle();

  const cmp = h.c.lastCompareSummary;
  assert.ok(cmp && cmp.result && cmp.insufficientN === false);
  assert.ok(Math.abs(cmp.result.t - refWelch41v42.t) < 1e-12);
  assert.ok(Math.abs(cmp.result.df - refWelch41v42.df) < 1e-12);
  assert.ok(Math.abs(cmp.result.p - refWelch41v42.p) < 1e-12);
  const cmpText = h.el('compareStatsBox').textContent;
  assert.match(cmpText, /Two-Sided/i, 'must explicitly identify two-sided Welch test');
  assert.match(cmpText, /n1\s*=\s*3/, 'must report sample count n1');
  assert.match(cmpText, /n2\s*=\s*3/, 'must report sample count n2');
  assert.match(cmpText, /SIGNIFICANT \(p < 0\.05\)/);

  // Verify elapsed-time alignment on unequal intervals (t0=10 dt=1 vs t0=500 dt=2)
  const cmpChart = h.latestChart();
  assert.equal(cmpChart.data.datasets.length, 2);
  assert.equal(cmpChart.data.datasets[0].data[0].x, 0);
  assert.equal(cmpChart.data.datasets[0].data[1].x, 1); // dt = 1s
  assert.equal(cmpChart.data.datasets[1].data[0].x, 0);
  assert.equal(cmpChart.data.datasets[1].data[1].x, 2); // dt = 2s (NOT row index 1!)

  // 2 selected (3 vs 2 cycles) -> UI DECLINES Welch & explains 3-cycle-per-group rule
  h.selectCheckboxes([41, 43]);
  h.c.loadCompare();
  await settle();

  assert.equal(h.c.lastCompareSummary.insufficientN, true);
  assert.equal(h.c.lastCompareSummary.result, null);
  const declinedText = h.el('compareStatsBox').textContent;
  assert.match(declinedText, /Not Computed/i);
  assert.match(declinedText, /at least 3 usable heating cycles per group/i);
  assert.match(declinedText, /n1\s*=\s*3/);
  assert.match(declinedText, /n2\s*=\s*2/);
  assert.doesNotMatch(declinedText, /Two-sided p-value/i, 'must not fabricate p-value when declined');

  // Degenerate identical zero-variance runs (3 vs 3) -> Welch not computable honestly
  h.selectCheckboxes([44, 45]);
  h.c.loadCompare();
  await settle();
  assert.equal(h.c.lastCompareSummary.insufficientN, false);
  assert.equal(h.c.lastCompareSummary.result, null);
  assert.doesNotMatch(h.el('compareStatsBox').textContent, /NaN/);

  // 3 selected -> comparison overlay enabled, analysis disabled, no inferential Welch test
  h.selectCheckboxes([41, 42, 43]);
  assert.equal(h.el('analysisBtn').disabled, true);
  assert.equal(h.el('compareBtn').disabled, false);
  h.c.loadCompare();
  await settle();
  assert.equal(h.c.lastCompareSummary.result, null, 'inferential Welch runs ONLY for exactly 2 runs');
  assert.doesNotMatch(h.el('compareStatsBox').textContent, /Two-sided p-value/i);
  assert.match(h.el('compareStatsBox').textContent, /Multi-Run Comparison \(3 experiments\)/);
  const threeRunCsv = parseCsvRfc4180(h.c.buildCompareSummaryCsv(h.c.lastCompareSummary));
  assert.equal(threeRunCsv[1][5], 'overlay_only');
  assert.doesNotMatch(h.el('debugBox').textContent, /TypeError|ReferenceError/);
});

// ===========================================================================
// 7. CSV export validation (RFC-4180 quoting, IDs, headers, units, row order,
//    and numerical parity — separate from raw server CSV)
// ===========================================================================
test('CSV summary builders enforce RFC-4180 quoting, exact IDs, headers, units, row order, and numeric parity', async () => {
  const trickyName = 'AuNP, "Batch 1"';
  const rows71 = makeRunRows([1.8, 2.0, 2.2], { tcSlopes: [1.1, 1.2, 1.3], irBase: 30, tcBase: 29, nHeat: 10 });
  const rows72 = makeRunRows([0.2, 0.3, 0.4], { tcSlopes: [0.15, 0.2, 0.25], irBase: 24, tcBase: 23.5, nHeat: 10 });
  const rows73 = makeRunRows([0.6, 0.8], { tcSlopes: [0.4, 0.5], irBase: 25, nHeat: 8 });

  const runs = [
    { id: 71, sample_name: trickyName, operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
    { id: 72, sample_name: 'Blank-DI', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T09:00:00Z' },
    { id: 73, sample_name: 'Short-2Cyc', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
  ];

  const h = createArchiveHarness({
    experiments: runs,
    experimentData: { 71: rows71, 72: rows72, 73: rows73 },
  });
  await settle();

  // Direct RFC-4180 csvEscape check (comma, double-quote, newline)
  assert.equal(h.c.csvEscape(trickyName), '"AuNP, ""Batch 1"""');
  assert.equal(h.c.csvEscape('line1\nline2'), '"line1\nline2"');
  assert.equal(h.c.csvEscape('plain'), 'plain');

  // 7a. Single-run Analysis Summary CSV + Full Report CSV
  h.selectCheckboxes([71]);
  await settle();
  h.c.loadExpAnalysis();
  await settle();
  h.c.switchView('advanced');
  await settle();

  const refIR = PTStats.calculateSlopeStats(rows71, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const refTC = PTStats.calculateSlopeStats(rows71, 'cycle_num', 'state_label', 'total_time', 'tc_temp');
  const refRegIR = PTStats.calculateLinearRegression(rows71, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const refRegTC = PTStats.calculateLinearRegression(rows71, 'cycle_num', 'state_label', 'total_time', 'tc_temp');
  const refCiIR = PTStats.slopeCI95(refIR, studentTInv);
  const refCiTC = PTStats.slopeCI95(refTC, studentTInv);

  h.c.exportAnalysisSummary();
  const analysisDl = h.downloads.pop();
  assert.ok(analysisDl, 'exportAnalysisSummary triggers file download');
  assert.match(analysisDl.filename, /^pt-kit_analysis_.*\.csv$/);
  assert.ok(analysisDl.text.includes('"AuNP, ""Batch 1"""'), 'raw CSV must RFC-4180 quote sample name');
  assert.ok(!analysisDl.text.includes('\r'), 'LF line endings only');

  const analysisRows = parseCsvRfc4180(analysisDl.text);
  assert.deepEqual(analysisRows[0], [
    'experiment_id', 'sample_name', 'sensor', 'n_cycles',
    'cycle_slope_mean_C_per_s', 'cycle_slope_sd_C_per_s',
    'ci95_halfwidth_C_per_s', 'pooled_heating_r2_visual_only',
  ]);
  assert.equal(analysisRows.length, 3);
  assert.equal(analysisRows[1].length, analysisRows[0].length);
  assert.equal(analysisRows[2].length, analysisRows[0].length);
  // Row 1 = IR, Row 2 = TC
  assert.equal(analysisRows[1][0], '71');
  assert.equal(analysisRows[1][1], trickyName);
  assert.equal(analysisRows[1][2], 'IR');
  assert.equal(Number(analysisRows[1][3]), refIR.n);
  assert.ok(Math.abs(Number(analysisRows[1][4]) - refIR.mean) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[1][5]) - refIR.sd) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[1][6]) - refCiIR) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[1][7]) - refRegIR.r2) < 1e-12);

  assert.equal(analysisRows[2][0], '71');
  assert.equal(analysisRows[2][1], trickyName);
  assert.equal(analysisRows[2][2], 'TC');
  assert.equal(Number(analysisRows[2][3]), refTC.n);
  assert.ok(Math.abs(Number(analysisRows[2][4]) - refTC.mean) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[2][5]) - refTC.sd) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[2][6]) - refCiTC) < 1e-12);
  assert.ok(Math.abs(Number(analysisRows[2][7]) - refRegTC.r2) < 1e-12);

  // Full report CSV from archive-advanced.js
  h.c.exportExperimentReport();
  const reportDl = h.downloads.pop();
  assert.ok(reportDl, 'exportExperimentReport triggers file download');
  const reportRows = parseCsvRfc4180(reportDl.text);
  assert.deepEqual(reportRows[0], [
    'experiment_id', 'sample_name', 'sensor', 'n_cycles',
    'cycle_slope_mean_C_per_s', 'cycle_slope_sd_C_per_s', 'n_data_points', 'runtime_s',
  ]);
  assert.equal(reportRows.length, 3);
  assert.equal(reportRows[1][0], '71');
  assert.equal(reportRows[1][1], trickyName);
  assert.equal(reportRows[1][2], 'IR');
  assert.equal(Number(reportRows[1][6]), rows71.length);
  assert.equal(Number(reportRows[1][7]), Math.round(rows71[rows71.length - 1].total_time - rows71[0].total_time));
  assert.ok(Math.abs(Number(reportRows[1][4]) - refIR.mean) < 1e-12);
  assert.equal(reportRows[2][2], 'TC');
  assert.ok(Math.abs(Number(reportRows[2][4]) - refTC.mean) < 1e-12);

  // 7b. Comparison Summary CSV — valid >=3 cycles each
  h.selectCheckboxes([71, 72]);
  h.c.loadCompare();
  await settle();
  h.c.exportCompareSummary();
  const cmpDl = h.downloads.pop();
  assert.ok(cmpDl, 'exportCompareSummary triggers download for valid Welch');
  const cmpRows = parseCsvRfc4180(cmpDl.text);
  assert.deepEqual(cmpRows[0], [
    'experiment_id', 'sample_name', 'n_cycles',
    'ir_slope_mean_C_per_s', 'ir_slope_sd_C_per_s',
    'test_type', 'welch_t', 'welch_df', 'p_value_two_sided',
    'significant_at_0.05', 'note',
  ]);
  assert.equal(cmpRows.length, 3);
  for (const r of cmpRows) assert.equal(r.length, cmpRows[0].length, 'rectangular CSV rows');

  const refIR72 = PTStats.calculateSlopeStats(rows72, 'cycle_num', 'state_label', 'total_time', 'ir_temp');
  const refW = PTStats.welchTTest(refIR.slopes, refIR72.slopes, studentTCdf);
  assert.equal(cmpRows[1][0], '71');
  assert.equal(cmpRows[1][1], trickyName);
  assert.equal(Number(cmpRows[1][2]), 3);
  assert.ok(Math.abs(Number(cmpRows[1][3]) - refIR.mean) < 1e-12);
  assert.ok(Math.abs(Number(cmpRows[1][4]) - refIR.sd) < 1e-12);
  assert.equal(cmpRows[1][5], 'welch_two_sided');
  assert.ok(Math.abs(Number(cmpRows[1][6]) - refW.t) < 1e-12);
  assert.ok(Math.abs(Number(cmpRows[1][7]) - refW.df) < 1e-12);
  assert.ok(Math.abs(Number(cmpRows[1][8]) - refW.p) < 1e-12);
  assert.equal(cmpRows[1][9], 'yes');

  assert.equal(cmpRows[2][0], '72');
  assert.equal(cmpRows[2][1], 'Blank-DI');
  assert.equal(Number(cmpRows[2][2]), 3);
  assert.ok(Math.abs(Number(cmpRows[2][3]) - refIR72.mean) < 1e-12);

  // 7c. Comparison Summary CSV — declined <3 cycles
  h.selectCheckboxes([71, 73]);
  h.c.loadCompare();
  await settle();
  h.c.exportCompareSummary();
  const cmpDeclinedDl = h.downloads.pop();
  const cmpDeclinedRows = parseCsvRfc4180(cmpDeclinedDl.text);
  assert.equal(cmpDeclinedRows[1][0], '71');
  assert.equal(cmpDeclinedRows[1][1], trickyName);
  assert.equal(cmpDeclinedRows[1][5], 'welch_declined_min_3_cycles');
  assert.equal(cmpDeclinedRows[1][6], '');
  assert.equal(cmpDeclinedRows[1][7], '');
  assert.equal(cmpDeclinedRows[1][8], '');
  assert.equal(cmpDeclinedRows[1][9], '');
  assert.match(cmpDeclinedRows[1][10], /3/);
  assert.equal(cmpDeclinedRows[2][0], '73');
  assert.equal(Number(cmpDeclinedRows[2][2]), 2);

  // 7d. Raw server CSV download remains strictly separate (/api/export/{id})
  h.selectCheckboxes([71]);
  h.c.downloadSelected();
  assert.deepEqual(h.openedUrls, ['/api/export/71']);
});

// ===========================================================================
// 8. Portrait mobile list <-> detail state retention & Dark/Light repaint on
//    injected archive-advanced.js views
// ===========================================================================
test('mobile list <-> detail preserves filters/selection/scroll and theme toggle repaints injected views', async () => {
  const runs = [
    { id: 41, sample_name: 'AuNP-050mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
    { id: 42, sample_name: 'AuNP-100mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-06T09:00:00Z' },
    { id: 43, sample_name: 'Blank-DI', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-05T09:00:00Z' },
  ];
  const experimentData = {
    41: makeRunRows([1.8, 2.0, 2.2]),
    42: makeRunRows([1.2, 1.4, 1.6]),
    43: makeRunRows([0.2, 0.3, 0.4]),
  };

  const h = createArchiveHarness({
    experiments: runs,
    experimentData,
    innerWidth: 390,
    innerHeight: 844,
    initialTheme: 'light',
  });
  await settle();

  const layout = h.doc.querySelector('.archive-layout');
  assert.ok(layout, '.archive-layout present');

  // Filter, search, scroll, select Run 41
  h.el('operatorSelect').value = 'Gerald';
  h.el('searchBox').value = 'AuNP';
  h.c.filterSamples();
  h.el('sampleList').scrollTop = 135;
  h.c.scrollY = 64;
  h.selectCheckboxes([41]);
  await settle();

  // Enter detail view via loadExpAnalysis
  h.c.loadExpAnalysis();
  await settle();
  assert.equal(layout.getAttribute('data-mobile-view'), 'detail');
  assert.ok(h.el('mobileBackBtn'), '#mobileBackBtn present');

  // Switch through all injected views and toggle Light <-> Dark
  for (const mode of ['rate', 'lux', 'sensor', 'batch']) {
    h.c.switchView(mode);
    await settle();
    const chart = h.latestChart();
    assert.ok(chart && chart.data.datasets.length >= 1, `${mode} view must render datasets`);
    h.c.PTShell.toggle();
    assert.equal(h.doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(chart.options.plugins.title.color, TOKEN_PALETTES.dark['--pt-ink']);
    h.c.PTShell.toggle();
    assert.equal(h.doc.documentElement.getAttribute('data-theme'), 'light');
    assert.equal(chart.options.plugins.title.color, TOKEN_PALETTES.light['--pt-ink']);
  }

  // Click mobile Back button -> returns to list with filter, search, selection, and scroll preserved
  h.el('sampleList').scrollTop = 0;
  h.c.scrollY = 0;
  h.el('mobileBackBtn').click();
  assert.equal(layout.getAttribute('data-mobile-view'), 'list');
  assert.equal(h.el('operatorSelect').value, 'Gerald');
  assert.equal(h.el('searchBox').value, 'AuNP');
  assert.deepEqual([...h.c.getSelected().map(s => s.id)], ['41']);
  assert.equal(h.el('sampleList').scrollTop, 135);
  assert.equal(h.c.scrollY, 64);
});

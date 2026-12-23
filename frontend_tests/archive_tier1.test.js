const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'app', 'static');
const PTStats = require(path.join(STATIC_DIR, 'pt-stats.js'));

const readStatic = name => fs.readFileSync(path.join(STATIC_DIR, name), 'utf8');

function makeCycleRows(cycleNum, opts = {}) {
  const {
    t0 = 0, dt = 1, irBase = 30, tcBase = 29, irSlope = 2.0, tcSlope = 1.2,
    nPre = 2, nHeat = 8, nCool = 2, luxBase = 15000, mode = 'NORMAL_CYCLIC',
  } = opts;
  const rows = [];
  let t = t0;
  for (let i = 0; i < nPre; i++) {
    rows.push({
      total_time: t, phase_time: i * dt, cycle_num: cycleNum, state_label: 'PRE_HEAT',
      ir_temp: irBase, tc_temp: tcBase, current_lux: 0, mode,
    });
    t += dt;
  }
  const heatStart = t;
  for (let i = 0; i < nHeat; i++) {
    const rel = t - heatStart;
    rows.push({
      total_time: t, phase_time: rel, cycle_num: cycleNum, state_label: 'HEATING',
      ir_temp: +(irBase + irSlope * rel).toFixed(4),
      tc_temp: +(tcBase + tcSlope * rel).toFixed(4),
      current_lux: luxBase + cycleNum * 100 + i * 10,
      mode,
    });
    t += dt;
  }
  for (let i = 0; i < nCool; i++) {
    rows.push({
      total_time: t, phase_time: i * dt, cycle_num: cycleNum, state_label: 'COOLING',
      ir_temp: +(irBase + 2).toFixed(4), tc_temp: +(tcBase + 1.5).toFixed(4),
      current_lux: 0, mode,
    });
    t += dt;
  }
  return rows;
}

function makeRunRows(irSlopes, opts = {}) {
  const tcSlopes = opts.tcSlopes || irSlopes.map(s => +(s * 0.6).toFixed(4));
  let all = [];
  let t = opts.t0 || 0;
  irSlopes.forEach((s, idx) => {
    const rows = makeCycleRows(idx + 1, { ...opts, t0: t, irSlope: s, tcSlope: tcSlopes[idx] });
    all = all.concat(rows);
    t = rows[rows.length - 1].total_time + 4;
  });
  return all;
}

function makeResponse(ok, status, body) {
  return {
    ok,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// Lightweight DOM harness tailored for history.html + archive-advanced.js
function createMiniEnv(opts = {}) {
  const html = readStatic('history.html');
  const advJs = readStatic('archive-advanced.js');
  const requests = [];
  const downloads = [];
  const openedUrls = [];
  const createdCharts = [];
  const copiedTexts = [];
  const timeouts = [];

  class EventObj {
    constructor(type, extra = {}) {
      this.type = type;
      this.target = extra.target || null;
      this.key = extra.key || '';
      this.altKey = !!extra.altKey;
      this.ctrlKey = !!extra.ctrlKey;
      this.metaKey = !!extra.metaKey;
      this.defaultPrevented = false;
      this.stopped = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
  }

  class Node {
    constructor(tag = '') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.listeners = {};
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this._text = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.width = 900;
      this.height = 420;
      this.classList = {
        _set: new Set(),
        add: (...cs) => cs.forEach(c => c && this.classList._set.add(c)),
        remove: (...cs) => cs.forEach(c => this.classList._set.delete(c)),
        contains: c => this.classList._set.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classList._set.has(c) : !!force;
          if (on) this.classList._set.add(c); else this.classList._set.delete(c);
          return on;
        },
      };
    }
    get className() { return [...this.classList._set].join(' '); }
    set className(v) {
      this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = String(v); }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
    }
    get textContent() {
      if (!this.children.length) return this._text;
      return this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? '');
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attrs[k] = sv;
      if (k === 'class') this.className = sv;
      if (k === 'value') this.value = sv;
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = sv;
      }
    }
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (key in this.dataset) return this.dataset[key];
      }
      return k in this.attrs ? this.attrs[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) { this.children.splice(i, 1); child.parentNode = null; }
      return child;
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i >= 0) this.children.splice(i, 0, child);
      else this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      (this.listeners[ev.type] || []).forEach(fn => fn.call(this, ev));
      return !ev.defaultPrevented;
    }
    closest(sel) {
      let cur = this;
      const want = sel.toUpperCase();
      while (cur) {
        if (cur.tagName === want) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    click() {
      if (this.tagName === 'A') {
        downloads.push({ href: this.href || '', download: this.download ?? '' });
      }
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent(new EventObj('change', { target: this }));
      }
      this.dispatchEvent(new EventObj('click', { target: this }));
    }
    getContext() {
      return {
        fillStyle: '',
        globalAlpha: 1,
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        fillRect(x, y, w, h) { this._filled = { x, y, w, h, fillStyle: this.fillStyle }; },
        drawImage() { this._drew = true; },
      };
    }
    toDataURL(mime) {
      return `data:${mime || 'image/png'};base64,iVBORw0KGgoAAAANSUhEUg==`;
    }
    querySelectorAll(sel) {
      const results = [];
      const walk = node => {
        for (const ch of node.children) {
          if (matches(ch, sel)) results.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return results;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function matchesSimple(el, part) {
    if (!el || !el.tagName) return false;
    if (part === '.chk:checked') return el.classList.contains('chk') && el.checked;
    if (part === '.chk') return el.classList.contains('chk');
    if (part === '.cycle-chk') return el.classList.contains('cycle-chk');
    if (part === '.archive-layout') return el.classList.contains('archive-layout');
    if (part.startsWith('#')) return el.id === part.slice(1);
    if (part.startsWith('.')) return el.classList.contains(part.slice(1));
    return el.tagName === part.toUpperCase();
  }

  function matches(el, selector) {
    const parts = selector.trim().split(/\s+/);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    if (parts.length === 1) return true;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  const root = new Node('html');
  root.setAttribute('data-theme', 'light');
  const head = root.appendChild(new Node('head'));
  const body = root.appendChild(new Node('body'));

  const ids = [
    'archiveCount', 'archiveStatus', 'themeToggle', 'archiveLayout', 'operatorSelect',
    'sortSelect', 'modeFilterSelect', 'statusFilterSelect', 'searchBox', 'selectionSummary',
    'clearSelectionBtn', 'sampleList', 'compareBtn', 'analysisBtn', 'csvBtn',
    'mobileDetailBar', 'mobileBackBtn', 'mobileDetailTitle', 'mobilePrevBtn', 'mobileNextBtn',
    'analysisEmpty', 'analysisWorkspace', 'inspectorHeaderBar', 'inspectorTitle', 'runMetaStrip',
    'prevRunBtn', 'nextRunBtn', 'quickMetricsPanel', 'loading', 'analysisTools',
    'btnExpanded', 'btnOverlay', 'btnAdvanced', 'tempModeAbsBtn', 'tempModeDeltaBtn',
    'phaseBandsBtn', 'resetZoomBtn', 'statsBox', 'compareToolbar', 'cmpChIr', 'cmpChTc',
    'cmpChLux', 'cmpTempAbs', 'cmpTempDelta', 'cmpResetZoomBtn', 'compareStatsBox',
    'modeSummary', 'analysisChart', 'chartActionBar', 'mobTempAbsBtn', 'mobTempDeltaBtn',
    'mobResetZoomBtn', 'exportPngBtn', 'copyStatsBtn', 'cycleBreakdownPanel', 'debugBox', 'noticeBar',
  ];
  const byId = {};
  ids.forEach(id => {
    const tag = id.includes('Select') ? 'select' : id === 'searchBox' ? 'input'
      : id === 'analysisChart' ? 'canvas' : id.endsWith('Btn') || id.startsWith('btn') || id.startsWith('cmp') ? 'button' : 'div';
    const el = new Node(tag);
    el.id = id;
    if (id === 'archiveLayout') { el.className = 'archive-layout'; el.setAttribute('data-mobile-view', 'list'); }
    if (id === 'analysisWorkspace' || id === 'noticeBar' || id === 'clearSelectionBtn' || id === 'archiveCount') el.hidden = true;
    if (id === 'compareBtn' || id === 'analysisBtn' || id === 'csvBtn') el.disabled = true;
    if (id === 'operatorSelect' || id === 'modeFilterSelect' || id === 'statusFilterSelect') el.value = 'all';
    if (id === 'sortSelect') el.value = 'default';
    byId[id] = el;
    body.appendChild(el);
  });

  const doc = {
    documentElement: root,
    head,
    body,
    readyState: 'complete',
    activeElement: body,
    createElement: tag => new Node(tag),
    createElementNS: (_, tag) => new Node(tag),
    createTextNode: txt => { const n = new Node('#text'); n._text = String(txt); return n; },
    getElementById: id => {
      if (byId[id]) return byId[id];
      const found = root.querySelector('#' + id);
      return found || null;
    },
    querySelectorAll: sel => root.querySelectorAll(sel),
    querySelector: sel => root.querySelector(sel),
    addEventListener() {},
  };

  class MockChart {
    constructor(ctx, cfg) {
      this.ctx = ctx;
      this.data = cfg.data;
      this.options = cfg.options;
      this.plugins = cfg.plugins || [];
      this.zoomResetCount = 0;
      this.destroyed = false;
      createdCharts.push(this);
    }
    destroy() { this.destroyed = true; }
    update() {}
    render() {}
    resetZoom() { this.zoomResetCount += 1; }
    getDatasetMeta() { return { controller: {}, data: [] }; }
  }

  const winListeners = {};
  const ctx = {
    console,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    RegExp,
    parseFloat,
    parseInt,
    isNaN,
    isFinite,
    Event: EventObj,
    PTStats,
    Chart: MockChart,
    document: doc,
    innerWidth: opts.innerWidth || 1440,
    innerHeight: opts.innerHeight || 900,
    scrollY: 0,
    pageYOffset: 0,
    scrollTo(_, y) { ctx.scrollY = y; },
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout() {},
    requestAnimationFrame: fn => fn(),
    URL: {
      createObjectURL: blob => 'blob:mock:' + (blob && blob._text ? blob._text.length : 0),
      revokeObjectURL() {},
    },
    Blob: class MockBlob { constructor(parts) { this._text = parts.join(''); } },
    navigator: {
      clipboard: {
        writeText: async text => { copiedTexts.push(text); },
      },
    },
    getComputedStyle: () => ({
      getPropertyValue: name => ({
        '--pt-surface': '#FFFFFF',
        '--pt-canvas': '#F5F7FA',
        '--pt-ch-ir': '#0369A1',
        '--pt-ch-tc': '#C2410C',
        '--pt-ch-plateau': '#047857',
        '--pt-accent': '#0369A1',
      }[name] || ''),
    }),
    PTShell: {
      status(id, text) { const el = doc.getElementById(id); if (el) el.textContent = text; },
      archiveCount(n) {
        const el = doc.getElementById('archiveCount');
        if (!el) return;
        if (n === null || n === 0) el.hidden = true;
        else { el.hidden = false; el.textContent = String(n); }
      },
      paint(ch) {
        const pal = ['#0369A1', '#6D28D9', '#047857'];
        ch.data.datasets.forEach(ds => {
          if (ds.ptSample != null) ds.borderColor = pal[ds.ptSample % pal.length];
          else if (ds.ptChannel === 'ir') ds.borderColor = '#0369A1';
          else if (ds.ptChannel === 'tc') ds.borderColor = '#C2410C';
          else if (ds.ptChannel === 'lux') ds.borderColor = '#B45309';
        });
      },
      toggle() {
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
      },
    },
    open: url => openedUrls.push(url),
    addEventListener: (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); },
    dispatchWindowEvent: ev => (winListeners[ev.type] || []).forEach(fn => fn(ev)),
    fetch: url => {
      requests.push(url);
      if (url === '/api/experiments') return Promise.resolve(makeResponse(true, 200, opts.experiments || []));
      const m = url.match(/^\/api\/experiment\/(\d+)$/);
      if (m && opts.experimentData && opts.experimentData[m[1]]) {
        return Promise.resolve(makeResponse(true, 200, opts.experimentData[m[1]]));
      }
      return Promise.resolve(makeResponse(false, 404, { detail: 'not found' }));
    },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;

  const inlineScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
  vm.createContext(ctx);
  vm.runInContext(inlineScript, ctx, { filename: 'history.html' });
  vm.runInContext(advJs, ctx, { filename: 'archive-advanced.js' });

  return {
    c: ctx,
    doc,
    byId,
    requests,
    downloads,
    openedUrls,
    copiedTexts,
    timeouts,
    latestChart: () => createdCharts[createdCharts.length - 1] || null,
    EventObj,
  };
}

const settle = () => new Promise(r => setTimeout(r, 15));

// ===========================================================================
// 1. 1-click instant inspect + in-memory trace cache + zero double-fetch
// ===========================================================================
test('1-click row inspect opens workspace with ΔT KPI + protocol pills, uses cache, and avoids double-fetch', async () => {
  const runs = [
    {
      id: 41, sample_name: 'AuNP-050mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC',
      status: 'COMPLETED', started_at: '2026-01-08T09:00:00Z',
      illumination_mode: 'TARGET_LUX', target_lux: 15000,
    },
    {
      id: 42, sample_name: 'Blank-Control', operator_name: 'Sinta', mode: 'FIXED_TEMPERATURE',
      status: 'ABORTED', started_at: '2026-01-07T10:30:00Z',
      illumination_mode: 'TEMPERATURE_CONTROLLED', target_lux: null, target_temperature: 60, hold_duration_s: 120,
    },
  ];
  const data = {
    41: makeRunRows([1.8, 2.0, 2.2], { irBase: 30, tcBase: 29, nHeat: 10 }),
    42: makeRunRows([0.3, 0.4, 0.5], { irBase: 24, tcBase: 23.5, nHeat: 8 }),
  };
  const h = createMiniEnv({ experiments: runs, experimentData: data });
  await settle();

  // Initial load: strictly GET /api/experiments, zero detail fetches
  assert.deepEqual(h.requests, ['/api/experiments']);
  assert.equal(h.byId.analysisWorkspace.hidden, true);

  // Click Run 41 row directly (outside checkbox) -> 1 fetch, immediate workspace + 6 KPIs incl. ΔT + protocol metadata
  const rows = h.doc.querySelectorAll('#sampleList tbody tr');
  assert.equal(rows.length, 2);
  rows[0].click();
  await settle();

  assert.equal(h.requests.filter(u => u === '/api/experiment/41').length, 1, 'must fetch /api/experiment/41 exactly once (no double fetch)');
  assert.equal(h.byId.analysisWorkspace.hidden, false);
  assert.equal(h.byId.inspectorTitle.textContent, 'AuNP-050mM');
  assert.match(h.byId.runMetaStrip.textContent, /TARGET 15000 lx/);
  assert.match(h.byId.runMetaStrip.textContent, /Gerald/);
  assert.match(h.byId.quickMetricsPanel.textContent, /ΔT \(IR\)/);
  assert.match(h.byId.quickMetricsPanel.textContent, /\+19\.8 °C/);
  assert.equal(h.byId.prevRunBtn.disabled, true);
  assert.equal(h.byId.nextRunBtn.disabled, false);

  // Step Next -> fetches Run 42 once, shows protocol metadata (Fixed + Setpoint 60 °C + Hold 120 s)
  h.c.stepInspectRun(1);
  await settle();
  assert.equal(h.byId.inspectorTitle.textContent, 'Blank-Control');
  assert.match(h.byId.runMetaStrip.textContent, /Setpoint 60 °C/);
  assert.match(h.byId.runMetaStrip.textContent, /Hold 120 s/);
  assert.equal(h.requests.filter(u => u === '/api/experiment/42').length, 1);

  // Step Prev via ArrowUp keyboard shortcut -> returns to Run 41 with ZERO new network fetch (cache hit!)
  const beforeReqs = h.requests.length;
  h.c.dispatchWindowEvent(new h.EventObj('keydown', { key: 'ArrowUp' }));
  await settle();
  assert.equal(h.byId.inspectorTitle.textContent, 'AuNP-050mM');
  assert.equal(h.requests.length, beforeReqs, 're-inspecting cached run must incur 0 extra fetches');
});

// ===========================================================================
// 2. Mode & Status filters + Clear Selection button
// ===========================================================================
test('Mode/Status filters and Clear Selection button filter and reset cleanly', async () => {
  const runs = [
    { id: 1, sample_name: 'Cyclic-OK', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', status: 'COMPLETED', started_at: '2026-01-08T09:00:00Z' },
    { id: 2, sample_name: 'Fixed-Abort', operator_name: 'Sinta', mode: 'FIXED_TEMPERATURE', status: 'ABORTED', started_at: '2026-01-07T09:00:00Z' },
    { id: 3, sample_name: 'Plateau-OK', operator_name: 'Gerald', mode: 'NATURAL_PLATEAU', status: 'COMPLETED', started_at: '2026-01-06T09:00:00Z' },
  ];
  const h = createMiniEnv({ experiments: runs, experimentData: {} });
  await settle();

  assert.equal(h.doc.querySelectorAll('.chk').length, 3);
  assert.equal(h.byId.clearSelectionBtn.hidden, true);

  // Mode filter -> FIXED_TEMPERATURE
  h.byId.modeFilterSelect.value = 'FIXED_TEMPERATURE';
  h.c.filterSamples();
  assert.equal(h.doc.querySelectorAll('.chk').length, 1);
  assert.match(h.byId.sampleList.textContent, /Fixed-Abort/);

  // Status filter -> COMPLETED (combined with FIXED_TEMPERATURE -> filtered empty)
  h.byId.statusFilterSelect.value = 'COMPLETED';
  h.c.filterSamples();
  assert.ok(h.doc.getElementById('archiveFilteredEmpty'));

  // Clear filters resets Mode & Status
  h.c.clearFilters();
  assert.equal(h.byId.modeFilterSelect.value, 'all');
  assert.equal(h.byId.statusFilterSelect.value, 'all');
  assert.equal(h.doc.querySelectorAll('.chk').length, 3);

  // Check 2 boxes -> Clear selection appears and clears all
  const chks = h.doc.querySelectorAll('.chk');
  chks[0].click();
  chks[1].click();
  assert.equal(h.byId.clearSelectionBtn.hidden, false);
  assert.equal(h.byId.selectionSummary.textContent, '2 selected');
  h.c.clearSelection();
  assert.equal(h.byId.clearSelectionBtn.hidden, true);
  assert.equal(h.byId.selectionSummary.textContent, '0 selected');
});

// ===========================================================================
// 3. Per-cycle breakdown table & non-destructive outlier exclusion
// ===========================================================================
test('per-cycle breakdown computes exact metrics and non-destructive outlier exclusion updates stats without mutating raw data', async () => {
  const runs = [
    { id: 41, sample_name: 'AuNP-3Cyc', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', status: 'COMPLETED', started_at: '2026-01-08T09:00:00Z' },
  ];
  const rows41 = makeRunRows([1.0, 2.0, 3.0], { irBase: 30, tcBase: 29, nHeat: 8 });
  const h = createMiniEnv({ experiments: runs, experimentData: { 41: rows41 } });
  await settle();

  await h.c.inspectExperiment('41');
  h.c.switchView('advanced');
  await settle();

  assert.equal(h.byId.cycleBreakdownPanel.style.display, 'block');
  assert.match(h.byId.cycleBreakdownPanel.textContent, /3 of 3 active/);
  assert.equal(h.c.lastAdvancedSummary.statsIR.n, 3);
  assert.ok(Math.abs(h.c.lastAdvancedSummary.statsIR.mean - 2.0) < 1e-9);

  // Exclude Cycle 1 (slope 1.0) -> remaining cycles [2.0, 3.0] give mean = 2.5, n = 2; currentData untouched!
  h.c.toggleCycleExclusion('1');
  assert.match(h.byId.cycleBreakdownPanel.textContent, /2 of 3 active/);
  assert.match(h.byId.cycleBreakdownPanel.textContent, /1 excluded \(local view only\)/);
  assert.equal(h.c.lastAdvancedSummary.statsIR.n, 2);
  assert.ok(Math.abs(h.c.lastAdvancedSummary.statsIR.mean - 2.5) < 1e-9);
  assert.equal(h.c.currentData.length, rows41.length, 'raw currentData must remain unmutated');

  // Reset cycles -> back to 3 cycles, mean = 2.0
  h.c.resetExcludedCycles();
  assert.match(h.byId.cycleBreakdownPanel.textContent, /3 of 3 active/);
  assert.equal(h.c.lastAdvancedSummary.statsIR.n, 3);
  assert.ok(Math.abs(h.c.lastAdvancedSummary.statsIR.mean - 2.0) < 1e-9);
});

// ===========================================================================
// 4. Absolute °C <-> ΔT scale toggle & Compare IR / TC / Lux switcher
// ===========================================================================
test('°C <-> ΔT transform and Compare IR/TC/Lux switcher re-render cleanly from cache with 0 extra fetches', async () => {
  const runs = [
    { id: 41, sample_name: 'AuNP-Warm', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-08T09:00:00Z' },
    { id: 42, sample_name: 'Blank-Cool', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
  ];
  const data = {
    41: makeRunRows([2.0, 2.0, 2.0], { irBase: 30, tcBase: 28, nHeat: 6, luxBase: 20000 }),
    42: makeRunRows([0.5, 0.5, 0.5], { irBase: 22, tcBase: 21, nHeat: 6, luxBase: 14000 }),
  };
  const h = createMiniEnv({ experiments: runs, experimentData: data });
  await settle();

  // Single-run ΔT toggle
  await h.c.inspectExperiment('41');
  assert.equal(h.latestChart().data.datasets[0].data[0].y, 30);
  h.c.setTempDisplayMode('delta');
  assert.equal(h.latestChart().data.datasets[0].data[0].y, 0, 'PRE_HEAT baseline must zero to 0 in ΔT mode');
  assert.equal(h.latestChart().options.scales.y.title.text, 'ΔTemperature (°C)');
  h.c.setTempDisplayMode('abs');

  // Multi-run Compare + zero-fetch channel & ΔT switches
  const chks = h.doc.querySelectorAll('.chk');
  chks[0].checked = true;
  chks[1].checked = true;
  await h.c.loadCompare();
  const reqsAfterCompare = h.requests.length;

  assert.equal(h.latestChart().data.datasets[0].data[0].y, 30);
  assert.equal(h.latestChart().data.datasets[1].data[0].y, 22);

  h.c.setTempDisplayMode('delta');
  assert.equal(h.latestChart().data.datasets[0].data[0].y, 0);
  assert.equal(h.latestChart().data.datasets[1].data[0].y, 0);

  h.c.setCompareChannel('tc');
  assert.match(h.latestChart().data.datasets[0].label, /\(TC ΔT\)/);

  h.c.setCompareChannel('lux');
  assert.equal(h.latestChart().options.scales.y.title.text, 'Illuminance (lx)');
  assert.match(h.latestChart().data.datasets[0].label, /\(Lux\)/);

  assert.equal(h.requests.length, reqsAfterCompare, 'switching Compare channel and ΔT must trigger 0 extra fetches');
});

// ===========================================================================
// 5. Phase shading, PNG export, Copy stats, and Popup-blocker-safe multi-CSV
// ===========================================================================
test('phase shading, PNG export, clipboard stats copy, and popup-safe multi-CSV download work cleanly', async () => {
  const runs = [
    { id: 41, sample_name: 'AuNP-050mM', operator_name: 'Gerald', mode: 'NORMAL_CYCLIC', started_at: '2026-01-08T09:00:00Z' },
    { id: 42, sample_name: 'Blank-DI', operator_name: 'Sinta', mode: 'NORMAL_CYCLIC', started_at: '2026-01-07T09:00:00Z' },
  ];
  const data = {
    41: makeRunRows([1.8, 2.0, 2.2], { irBase: 30, tcBase: 29, nHeat: 8 }),
    42: makeRunRows([0.2, 0.3, 0.4], { irBase: 24, tcBase: 23, nHeat: 8 }),
  };
  const h = createMiniEnv({ experiments: runs, experimentData: data });
  await settle();

  await h.c.inspectExperiment('41');
  // Phase bands enabled by default on Expanded
  const bandsPlugin = h.latestChart().options.plugins.archivePhaseBands;
  assert.equal(bandsPlugin.enabled, true);
  assert.ok(bandsPlugin.regions.length >= 3, 'must detect heating/cooling regions');

  h.c.togglePhaseBands();
  assert.equal(h.latestChart().options.plugins.archivePhaseBands.enabled, false);

  // PNG export
  h.c.exportChartPng();
  const pngDl = h.downloads.pop();
  assert.ok(pngDl && pngDl.download.endsWith('.png'), 'exportChartPng must download a .png');
  assert.ok(pngDl.href.startsWith('data:image/png;base64,'));

  // Copy stats
  await h.c.copyStatsToClipboard();
  assert.equal(h.copiedTexts.length, 1);
  assert.match(h.copiedTexts[0], /AuNP-050mM/);
  assert.match(h.copiedTexts[0], /DeltaT_IR_C/);
  assert.match(h.copiedTexts[0], /C1\t/);

  // Multi-CSV download (2 selected) uses staggered anchor clicks, NOT window.open loop
  const chks = h.doc.querySelectorAll('.chk');
  chks[0].checked = true;
  chks[1].checked = true;
  h.c.downloadSelected();
  assert.equal(h.openedUrls.length, 0, 'multi-CSV export must not spam window.open popups');
  const dlBefore = h.downloads.length;
  h.timeouts.forEach(t => t.fn());
  const added = h.downloads.slice(dlBefore).map(d => d.href);
  assert.deepEqual(added, ['/api/export/41', '/api/export/42']);
});

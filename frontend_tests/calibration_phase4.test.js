const fs = require('node:fs');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const runDashboard = require('./dashboard_scripts');

const calHtml = fs.readFileSync('app/static/calibration.html', 'utf8');
const calCss = fs.readFileSync('app/static/pt-calibration.css', 'utf8');
const indexHtml = fs.readFileSync('app/static/index.html', 'utf8');
const shellJs = fs.readFileSync('app/static/pt-shell.js', 'utf8');

function defer() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

function makeResponse(ok, status, body, contentType = 'application/json') {
  const isJson = contentType.includes('application/json');
  return {
    ok,
    status,
    headers: { get: k => (k.toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => {
      if (!isJson) throw new SyntaxError('Unexpected token < in JSON at position 0');
      return body;
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function makeEl(id = '', tag = 'div') {
  const attrs = {};
  const listeners = {};
  const classes = new Set();
  const styleProps = {};
  const children = [];
  const node = {
    id,
    tagName: tag.toUpperCase(),
    value: '',
    href: '#',
    checked: false,
    hidden: false,
    disabled: false,
    inert: false,
    innerText: '',
    textContent: '',
    innerHTML: '',
    className: '',
    dataset: {},
    children,
    options: [],
    selectedIndex: 0,
    style: {
      display: '',
      width: '',
      setProperty(k, v) { styleProps[k] = String(v); },
      getPropertyValue(k) { return styleProps[k] || ''; },
    },
    classList: {
      add(...cs) { cs.forEach(c => classes.add(c)); node.className = [...classes].join(' '); },
      remove(...cs) { cs.forEach(c => classes.delete(c)); node.className = [...classes].join(' '); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        node.className = [...classes].join(' ');
        return on;
      },
      contains(c) { return classes.has(c); },
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'class') {
        classes.clear();
        String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
        node.className = String(v);
      }
      if (k === 'href') node.href = String(v);
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) { children.push(c); return c; },
    append(...cs) { children.push(...cs); },
    replaceChildren(...cs) { children.length = 0; children.push(...cs); },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    focus() { node.focused = true; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatchEvent(ev) { (listeners[ev.type] || []).forEach(fn => fn(ev)); return true; },
    getContext() { return {}; },
    _attrs: attrs,
    _styleProps: styleProps,
    _listeners: listeners,
  };
  return node;
}

function createCalibrationPageHarness(options = {}) {
  const elements = new Map();
  const requests = [];
  const intervals = new Map();
  const clearedIntervals = [];
  const windowListeners = {};
  let nextIntervalId = 1;
  let nextTimeoutId = 1;
  const timeouts = new Map();

  const phaseIds = ['phase1', 'phase2', 'phase3', 'phaseResults'];
  phaseIds.forEach(pid => {
    const p = makeEl(pid);
    if (pid === 'phase1') p.classList.add('active');
    elements.set(pid, p);
  });
  for (const id of ['calGateNotice', 'refEmptyNote', 'refOfflineNote']) {
    const e = makeEl(id);
    e.hidden = true;
    elements.set(id, e);
  }
  for (const id of ['btnBare', 'btnTape', 'btnFull']) {
    const b = makeEl(id, 'button');
    b.disabled = true;
    elements.set(id, b);
  }

  const getEl = id => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  let configHandler = options.configHandler || (async () => makeResponse(true, 200, {
    max_hardware_lux: '55000',
    lux_attenuation_factor: '4.125',
    cal_bare_lux: '26400',
    cal_taped_lux: '6400',
    cal_timestamp: '1767603600',
  }));
  let statusHandler = options.statusHandler || (async () => makeResponse(true, 200, {
    active_experiment: null,
    recent_data: [{ current_lux: 1200, state_code: 0 }],
    device: { connected: true, age_seconds: 0.5, last_seen_at: 1767603600 },
  }));
  let calPostHandler = options.calPostHandler || (async url => {
    const phase = new URL('http://local' + url).searchParams.get('phase');
    return makeResponse(true, 200, { status: 'calibrating', phase });
  });
  let calStatusHandler = options.calStatusHandler || (async () => makeResponse(true, 200, {
    state: { phase: 'idle', bare_lux: null, taped_lux: null, factor: null },
    config: {},
  }));

  class Chart {
    static instances = {};
    constructor(_ctx, cfg) {
      this.data = cfg.data;
      this.options = cfg.options;
      this.config = cfg;
    }
    update() {}
    destroy() {}
  }

  const document = {
    documentElement: makeEl('html', 'html'),
    body: makeEl('body', 'body'),
    getElementById: getEl,
    createElement: tag => makeEl('', tag),
    querySelector: () => makeEl(),
    querySelectorAll: sel => (sel === '.phase-panel' ? phaseIds.map(getEl) : []),
    addEventListener() {},
  };

  const fetch = (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    requests.push({ method, url, opts });
    if (url === '/api/archive/count') return Promise.resolve(makeResponse(true, 200, { count: 2 }));
    if (url === '/api/get_config') return Promise.resolve(configHandler(url, opts));
    if (url === '/api/current_status') return Promise.resolve(statusHandler(url, opts));
    if (url.startsWith('/api/calibrate_tape')) return Promise.resolve(calPostHandler(url, opts));
    if (url === '/api/calibration_status') return Promise.resolve(calStatusHandler(url, opts));
    return Promise.reject(new Error(`Unexpected fetch: ${method} ${url}`));
  };

  const context = {
    document,
    Chart,
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Object,
    Array,
    Promise,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
    encodeURIComponent,
    AbortController,
    fetch,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { id, fn, ms });
      return id;
    },
    clearInterval(id) {
      if (intervals.has(id)) {
        clearedIntervals.push({ id, ...intervals.get(id) });
        intervals.delete(id);
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimeoutId++;
      timeouts.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    addEventListener(type, fn) {
      (windowListeners[type] = windowListeners[type] || []).push(fn);
    },
    dispatchWindowEvent(type) {
      (windowListeners[type] || []).forEach(fn => fn({ type }));
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(shellJs, context, { filename: 'pt-shell.js' });
  const inlineScript = calHtml.split('<script>').at(-1).split('</script>')[0];
  vm.runInContext(inlineScript, context, { filename: 'calibration.inline.js' });

  return {
    c: context,
    el: getEl,
    requests,
    intervals,
    clearedIntervals,
    timeouts,
    setConfigHandler(fn) { configHandler = fn; },
    setStatusHandler(fn) { statusHandler = fn; },
    setCalPostHandler(fn) { calPostHandler = fn; },
    setCalStatusHandler(fn) { calStatusHandler = fn; },
    postRequests() { return requests.filter(r => r.method === 'POST'); },
    activeIntervalsByMs(ms) { return [...intervals.values()].filter(i => i.ms === ms); },
  };
}

function createDashboardWizardHarness() {
  const elements = new Map();
  const requests = [];
  const intervals = new Map();
  const clearedIntervals = [];
  const windowListeners = {};
  const timeouts = new Map();
  let nextIntervalId = 1;
  let nextTimeoutId = 1;

  const getEl = id => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const defaults = {
    experimentMode: 'NORMAL_CYCLIC',
    operatorName: 'QA',
    sampleName: 'Phase4-Sample',
    duration: '60',
    cycles: '5',
    targetLux: '38000',
    interval: '1',
    maxTemp: '100',
    targetTemperature: '60',
    rampRate: '5',
    fixedControlSensor: 'TC',
    temperatureTolerance: '1',
    qualificationDwell: '30',
    qualifiedHoldMinutes: '10',
    plateauHoldMinutes: '10',
    plateauControlSensor: 'TC',
    detectionWindow: '30',
    maxAbsSlope: '0.2',
    maxPeakToPeak: '1',
    confirmationDuration: '60',
    maxDiscoveryTime: '60',
    postPlateauBehavior: 'PASSIVE',
  };
  for (const [id, val] of Object.entries(defaults)) {
    const e = makeEl(id, 'input');
    e.value = val;
    elements.set(id, e);
  }
  for (const hid of ['stopModal', 'reviewModal', 'calWizardModal', 'telemetryNotice', 'chartOverlay', 'runActionNotice', 'calWizGateNotice', 'calWizPendingNote', 'calWizCloseNotice', 'calWizStoredSummary']) {
    const e = makeEl(hid);
    e.hidden = true;
    elements.set(hid, e);
  }

  const radioTarget = makeEl('illuminationTarget', 'input');
  radioTarget.name = 'illuminationMode';
  radioTarget.value = 'TARGET_LUX';
  radioTarget.checked = true;
  elements.set('illuminationTarget', radioTarget);

  const radioMax = makeEl('illuminationMaximum', 'input');
  radioMax.name = 'illuminationMode';
  radioMax.value = 'MAX_OUTPUT';
  radioMax.checked = false;
  elements.set('illuminationMaximum', radioMax);

  const grid = makeEl('dashboardGrid');
  grid.setAttribute('data-ui-state', 'IDLE');
  const shell = makeEl('pageShell');

  const document = {
    activeElement: null,
    documentElement: makeEl('html', 'html'),
    body: makeEl('body', 'body'),
    getElementById: getEl,
    createElement: tag => makeEl('', tag),
    createTextNode: text => ({ textContent: text }),
    querySelector(sel) {
      if (sel === 'input[name="illuminationMode"]:checked') return radioMax.checked ? radioMax : radioTarget;
      if (sel === '.dashboard-grid') return grid;
      if (sel === '.page-shell') return shell;
      return makeEl();
    },
    querySelectorAll: () => [],
    addEventListener() {},
  };

  class Chart {
    static register() {}
    constructor(_ctx, cfg) {
      this.data = cfg.data;
      this.options = cfg.options;
      this.ctx = { save() {}, restore() {}, fillRect() {} };
      this.scales = { x: { getPixelForValue: x => x } };
      this.chartArea = { top: 0, bottom: 100 };
    }
    update() {}
    destroy() {}
    resetZoom() {}
  }

  let statusHandler = async () => makeResponse(true, 200, {
    active_experiment: null,
    recent_data: [{ total_time: 5, ir_temp: 25, tc_temp: 24.5, current_lux: 1200, state_code: 0, cycle_num: 0 }],
    device: { connected: true, age_seconds: 0.4, last_seen_at: 1767603600 },
  });
  let calPostHandler = async url => {
    const phase = new URL('http://local' + url).searchParams.get('phase');
    return makeResponse(true, 200, { status: 'calibrating', phase });
  };
  let calStatusHandler = async () => makeResponse(true, 200, {
    state: { phase: 'idle', bare_lux: null, taped_lux: null, factor: null },
    config: {},
  });
  let configHandler = async () => makeResponse(true, 200, {
    max_hardware_lux: '55000',
    lux_attenuation_factor: '4.125',
    cal_timestamp: '1767603600',
  });

  const fetch = (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    requests.push({ method, url, opts });
    if (url === '/api/get_config') return Promise.resolve(configHandler(url, opts));
    if (url === '/api/archive/count') return Promise.resolve(makeResponse(true, 200, { count: 1 }));
    if (url === '/api/experiments') return Promise.resolve(makeResponse(true, 200, []));
    if (url === '/api/current_status') return Promise.resolve(statusHandler(url, opts));
    if (url.startsWith('/api/calibrate_tape')) return Promise.resolve(calPostHandler(url, opts));
    if (url === '/api/calibration_status') return Promise.resolve(calStatusHandler(url, opts));
    return Promise.reject(new Error(`Unexpected fetch: ${method} ${url}`));
  };

  const context = {
    document,
    Chart,
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Object,
    Array,
    Promise,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
    encodeURIComponent,
    AbortController,
    fetch,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { id, fn, ms });
      return id;
    },
    clearInterval(id) {
      if (intervals.has(id)) {
        clearedIntervals.push({ id, ...intervals.get(id) });
        intervals.delete(id);
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimeoutId++;
      timeouts.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    addEventListener(type, fn) {
      (windowListeners[type] = windowListeners[type] || []).push(fn);
    },
    dispatchWindowEvent(type) {
      (windowListeners[type] || []).forEach(fn => fn({ type }));
    },
    alert() { throw new Error('alert must not be called'); },
  };
  context.window = context;
  vm.createContext(context);
  runDashboard(indexHtml, context);

  return {
    c: context,
    el: getEl,
    requests,
    intervals,
    clearedIntervals,
    timeouts,
    setStatusHandler(fn) { statusHandler = fn; },
    setCalPostHandler(fn) { calPostHandler = fn; },
    setCalStatusHandler(fn) { calStatusHandler = fn; },
    setConfigHandler(fn) { configHandler = fn; },
    postRequests() { return requests.filter(r => r.method === 'POST'); },
    calPollIntervals() { return [...intervals.values()].filter(i => i.ms === 1500); },
    logText() { return getEl('sysLog').children.map(ch => ch.textContent).join('\n'); },
  };
}

// =========================================================================
// 1. Asset & static hygiene contract
// =========================================================================
test('static asset contract: link order, semantic tokens only, zero emojis/CRLF, 50% PWM preserved, zero hardware/extra-save endpoints', () => {
  // Pure LF & zero emojis
  assert.equal(calHtml.includes('\r'), false, 'calibration.html must use pure LF');
  assert.equal(calCss.includes('\r'), false, 'pt-calibration.css must use pure LF');
  assert.equal(indexHtml.includes('\r'), false, 'index.html must use pure LF');
  assert.equal(calHtml.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'calibration.html must contain zero emojis');
  assert.equal(calCss.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'pt-calibration.css must contain zero emojis');
  assert.equal(indexHtml.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'index.html must contain zero emojis');

  // Stylesheet link order: pt-shell.js -> pt-tokens.css -> pt-shell.css -> pt-calibration.css
  const shellJsPos = calHtml.indexOf('src="/static/pt-shell.js"');
  const tokensPos = calHtml.indexOf('href="/static/pt-tokens.css"');
  const shellCssPos = calHtml.indexOf('href="/static/pt-shell.css"');
  const calCssPos = calHtml.indexOf('href="/static/pt-calibration.css"');
  assert.ok(shellJsPos > 0 && tokensPos > shellJsPos && shellCssPos > tokensPos && calCssPos > shellCssPos,
    'pt-calibration.css must be linked after pt-shell.css (and after pt-tokens.css and pt-shell.js)');

  // Zero hardcoded hex / white / rgb() / rgba() colors in pt-calibration.css and calibration.html
  const cssStripped = calCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\([^)]*\)/g, '');
  assert.doesNotMatch(cssStripped, /#[0-9a-f]{3,8}\b/i, 'pt-calibration.css must contain zero hex colors');
  assert.doesNotMatch(cssStripped, /:\s*[^;]*(?<![\w-])white(?![\w-])/i, 'pt-calibration.css must contain zero hardcoded white');
  assert.doesNotMatch(cssStripped, /\brgba?\s*\(/i, 'pt-calibration.css must contain zero rgb()/rgba() colors');

  const htmlWithoutScript = calHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/href="[^"]*"/g, '');
  assert.doesNotMatch(htmlWithoutScript, /(?:fill|stroke|color|background)\s*[:=]\s*["']?(?:#[0-9a-f]{3,8}\b|white\b|rgba?\s*\()/i,
    'calibration.html markup/SVG must contain zero hardcoded hex/white/rgb colors');
  assert.doesNotMatch(calHtml, /(?:background|color|borderColor|fill|stroke)\s*[:=]\s*['"]?(?:#[0-9a-f]{3,8}\b|white\b|rgba?\s*\()/i,
    'calibration.html must contain zero hardcoded colors');

  // Zero v04 "25%" PWM references; 50% PWM preserved for Bare & Taped on both entry points
  assert.doesNotMatch(calHtml, /\b25\s*%/i, 'calibration.html must never copy v04 25% PWM label');
  const wizardMarkup = indexHtml.slice(indexHtml.indexOf('id="calWizardModal"'), indexHtml.indexOf('id="calWizardModal"') + 3500);
  assert.doesNotMatch(wizardMarkup, /\b25\s*%/i, 'dashboard calibration dialog must never contain 25% PWM label');

  const phase1Block = calHtml.slice(calHtml.indexOf('id="phase1"'), calHtml.indexOf('id="phase2"'));
  const phase2Block = calHtml.slice(calHtml.indexOf('id="phase2"'), calHtml.indexOf('id="phase3"'));
  assert.match(phase1Block, /50%\s*PWM/i, 'Step 1 Bare must preserve 50% PWM reference');
  assert.match(phase2Block, /50%\s*PWM/i, 'Step 2 Taped must preserve 50% PWM reference');
  assert.match(wizardMarkup, /calStep-zero[\s\S]*?50%/i, 'dashboard zero-point step must preserve 50% reference');
  assert.match(wizardMarkup, /calStep-reference[\s\S]*?50%/i, 'dashboard reference step must preserve 50% reference');

  // Zero /api/check_command or /api/insert_data references
  const wizardScript = indexHtml.slice(indexHtml.indexOf('function getChecklistModel'), indexHtml.indexOf('function handleCalWizardKeydown'));
  for (const [name, src] of [['calibration.html', calHtml], ['pt-calibration.css', calCss], ['dashboard wizard', wizardMarkup + wizardScript]]) {
    assert.doesNotMatch(src, /\/api\/check_command/, `${name} must never reference /api/check_command`);
    assert.doesNotMatch(src, /\/api\/insert_data/, `${name} must never reference /api/insert_data`);
  }

  // No second Save POST endpoint invented
  const calApiPaths = [...(calHtml + wizardScript).matchAll(/['"`](\/api\/[^'"`?]+)/g)].map(m => m[1]);
  const allowedPaths = new Set(['/api/calibrate_tape', '/api/calibration_status', '/api/current_status', '/api/get_config', '/api/archive/count']);
  for (const p of calApiPaths) {
    assert.ok(allowedPaths.has(p), `unexpected calibration API endpoint: ${p}`);
  }
  assert.doesNotMatch(calHtml + wizardScript, /save_cal|save_config|set_config|update_config/i,
    'must not invent a second Save calibration endpoint');

  // Required Phase 4 UI hooks present
  for (const id of [
    'calWorkspace', 'calBench', 'calReferencePanel', 'storedConfigPanel',
    'calStepper', 'calProgressFill', 'calActiveThumb', 'calStepItem1', 'calStepItem4',
    'opticalBenchSvg', 'schematicTapeLayer', 'schematicPwmBadge', 'schematicSensorLabel', 'schematicCaption',
    'calGateNotice', 'luxVal', 'statusMsg', 'calibChart', 'btnBare', 'btnTape', 'btnFull',
    'resBare', 'resTaped', 'resFactor', 'resMax', 'resTimestamp', 'lastCalibrated',
    'refCalStatus', 'refFactor', 'refMaxLux', 'refBareLux', 'refTapedLux', 'refTimestamp',
  ]) {
    assert.match(calHtml, new RegExp(`id="${id}"`), `calibration.html missing #${id}`);
  }
  for (const id of ['calWizardModal', 'calWizardProgress', 'calWizGateNotice', 'calWizPendingNote', 'calWizCloseNotice', 'calWizStoredSummary']) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `index.html missing #${id}`);
  }
});

// =========================================================================
// 2. Unified freshness & conflict gating on /static/calibration.html
// =========================================================================
test('calibration.html freshness and active-experiment gating locks starts while keeping stored config viewable', async () => {
  const h = createCalibrationPageHarness();
  await settle();

  // Stored config loaded & viewable immediately
  assert.equal(h.el('refFactor').textContent, '4.125×');
  assert.equal(h.el('refMaxLux').textContent, '55000 lx');
  assert.equal(h.el('refCalStatus').textContent, 'Calibrated');

  // 3.9s connected -> unlocked
  h.setStatusHandler(async () => makeResponse(true, 200, {
    active_experiment: null,
    recent_data: [{ current_lux: 1500 }],
    device: { connected: true, age_seconds: 3.9 },
  }));
  await h.c.refreshLux(false);
  assert.equal(h.el('btnBare').disabled, false, 'age 3.9s connected must unlock #btnBare');
  assert.equal(h.el('calGateNotice').hidden, true);

  // Blocked states: 4.0s (stale), 10.0s (disconnected), NaN, -1, string '1', null, Infinity, connected:false, active_experiment
  const blockedCases = [
    ['stale 4.0s', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: 4.0 } }],
    ['disconnected 10.0s', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: 10.0 } }],
    ['NaN age', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: NaN } }],
    ['negative age -1', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: -1 } }],
    ['string age "1"', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: '1' } }],
    ['null age', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: null } }],
    ['connected:false', { active_experiment: null, recent_data: [{ current_lux: 1500 }], device: { connected: false, age_seconds: 0.2 } }],
    ['active experiment', { active_experiment: { id: 88, status: 'WAITING' }, recent_data: [{ current_lux: 1500 }], device: { connected: true, age_seconds: 0.2 } }],
  ];

  for (const [label, payload] of blockedCases) {
    h.setStatusHandler(async () => makeResponse(true, 200, payload));
    await h.c.refreshLux(false);
    assert.equal(h.el('btnBare').disabled, true, `${label}: #btnBare must be disabled`);
    assert.equal(h.el('btnTape').disabled, true, `${label}: #btnTape must be disabled`);
    assert.equal(h.el('btnFull').disabled, true, `${label}: #btnFull must be disabled`);
    assert.equal(h.el('calGateNotice').hidden, false, `${label}: #calGateNotice must explain lock`);
    // Stored config stays viewable even when blocked/disconnected
    assert.equal(h.el('refFactor').textContent, '4.125×', `${label}: stored factor must remain visible`);
    assert.equal(h.el('refMaxLux').textContent, '55000 lx', `${label}: stored max lux must remain visible`);
  }

  // Reconnect fresh -> unlocks cleanly and clears gate notice
  h.setStatusHandler(async () => makeResponse(true, 200, {
    active_experiment: null,
    recent_data: [{ current_lux: 1500 }],
    device: { connected: true, age_seconds: 0.4 },
  }));
  await h.c.refreshLux(false);
  assert.equal(h.el('btnBare').disabled, false, 'reconnect must unlock #btnBare');
  assert.equal(h.el('calGateNotice').hidden, true);

  // Programmatic startPhase() call while gated must send ZERO POSTs
  h.setStatusHandler(async () => makeResponse(true, 200, {
    active_experiment: { id: 88, status: 'WAITING' },
    recent_data: [{ current_lux: 1500 }],
    device: { connected: true, age_seconds: 0.2 },
  }));
  await h.c.refreshLux(false);
  assert.equal(await h.c.startPhase('bare'), false, 'startPhase must refuse while experiment active');
  assert.equal(h.postRequests().length, 0, 'zero POSTs allowed while gated');
});

// =========================================================================
// 3. Unified freshness & conflict gating on / dashboard wizard (live while open)
// =========================================================================
test('dashboard calibration dialog reacts live while open to fresh/stale/disconnected/invalid-age/active-experiment transitions', async () => {
  const h = createDashboardWizardHarness();
  await settle();

  const pushStatus = (device, exp = null, lux = 1400) => {
    h.setStatusHandler(async () => makeResponse(true, 200, {
      active_experiment: exp,
      recent_data: [{ total_time: 10, ir_temp: 25, tc_temp: 24, current_lux: lux, state_code: exp ? 2 : 0, cycle_num: exp ? 1 : 0 }],
      device,
    }));
    return h.c.updateStatus(true);
  };

  // Fresh 3.9s -> open wizard and advance to Zero Point step
  await pushStatus({ connected: true, age_seconds: 3.9 });
  await settle();
  h.c.openCalWizard();
  assert.equal(h.el('calWizardModal').hidden, false);
  assert.equal(h.el('calWizNext').disabled, false, '3.9s connected unlocks Prepare Next');
  h.c.calWizardNext();
  assert.equal(h.c.calWizardState.step, 'zero');
  assert.equal(h.el('calMeasureZero').disabled, false, '3.9s connected unlocks #calMeasureZero');

  // Live transition while ALREADY OPEN: 4.0s stale -> 10.0s disconnected -> bad ages -> active experiment -> fresh recovery
  const blocked = [
    ['stale 4.0s', { connected: true, age_seconds: 4.0 }, null],
    ['disconnected 10.0s', { connected: true, age_seconds: 10.0 }, null],
    ['NaN age', { connected: true, age_seconds: NaN }, null],
    ['-1 age', { connected: true, age_seconds: -1 }, null],
    ['string age', { connected: true, age_seconds: '1' }, null],
    ['connected:false', { connected: false, age_seconds: 0.2 }, null],
    ['active experiment', { connected: true, age_seconds: 0.2 }, { id: 91, status: 'WAITING', mode: 'NORMAL_CYCLIC' }],
  ];

  for (const [label, dev, exp] of blocked) {
    await pushStatus(dev, exp);
    await settle();
    assert.equal(h.el('calWizardModal').hidden, false, `${label}: wizard stays open so user sees honest gate`);
    assert.equal(h.el('calMeasureZero').disabled, true, `${label}: #calMeasureZero must lock live`);
    assert.equal(h.el('calWizGateNotice').hidden, false, `${label}: #calWizGateNotice must be visible`);
    h.c.startCalWizardMeasure('bare');
    await settle();
    assert.equal(h.postRequests().length, 0, `${label}: zero POSTs allowed while gated`);
  }

  // Recover back to fresh idle -> unlocks live without reopening
  h.c.isRunning = false;
  h.c.lastActiveExperiment = null;
  await pushStatus({ connected: true, age_seconds: 0.5 }, null, 1800);
  await settle();
  assert.equal(h.el('calMeasureZero').disabled, false, 'reconnect unlocks #calMeasureZero live');
  assert.equal(h.el('calWizGateNotice').hidden, true);
  assert.match(h.el('calWizLux').innerHTML, /^1800 /);
});

// =========================================================================
// 4. startPhase() HTTP r.ok, non-JSON, contract, dedupe & timeout on calibration.html
// =========================================================================
test('calibration.html startPhase() hardens 409/422/500-HTML/network/mismatched/duplicate/timeout with read-only reconciliation', async () => {
  const h = createCalibrationPageHarness();
  await settle();
  await h.c.refreshLux(false);
  assert.equal(h.el('btnBare').disabled, false);

  const rejections = [
    ['HTTP 409 JSON', async () => makeResponse(false, 409, { detail: 'ESP32 busy' })],
    ['HTTP 422 JSON', async () => makeResponse(false, 422, { detail: 'Invalid phase parameter' })],
    ['HTTP 500 HTML non-JSON', async () => makeResponse(false, 500, '<html><body>500 Server Error</body></html>', 'text/html')],
    ['network failure', async () => { throw new Error('ECONNREFUSED'); }],
    ['200 invalid JSON body', async () => makeResponse(true, 200, '<html>unexpected</html>', 'text/html')],
    ['mismatched phase', async () => makeResponse(true, 200, { status: 'calibrating', phase: 'tape' })],
    ['non-calibrating status', async () => makeResponse(true, 200, { status: 'error', phase: 'bare' })],
  ];

  for (const [label, handler] of rejections) {
    h.setCalPostHandler(handler);
    const ok = await h.c.startPhase('bare');
    assert.equal(ok, false, `${label}: startPhase must return false`);
    assert.equal(h.el('calStepper').getAttribute('data-step'), '1', `${label}: must not advance step`);
    assert.equal(h.el('phase1').classList.contains('active'), true, `${label}: phase1 stays active`);
    assert.equal(h.el('btnBare').disabled, false, `${label}: #btnBare re-enables on fresh device`);
    assert.equal(h.el('calGateNotice').hidden, false, `${label}: notice must explain rejection`);
    assert.equal(h.activeIntervalsByMs(1500).length, 0, `${label}: must not start status poll on rejection`);
  }

  // Duplicate clicks while in-flight send strictly 1 POST
  const postsBeforeDedupe = h.postRequests().length;
  const inflight = defer();
  h.setCalPostHandler(() => inflight.promise);
  const p1 = h.c.startPhase('bare');
  const p2 = h.c.startPhase('bare');
  const p3 = h.c.startPhase('bare');
  assert.equal(h.postRequests().length, postsBeforeDedupe + 1, 'duplicate in-flight clicks must send strictly 1 POST');
  assert.equal(h.el('btnBare').disabled, true, '#btnBare disabled while POST in-flight');
  assert.equal(await p2, false);
  assert.equal(await p3, false);
  inflight.resolve(makeResponse(false, 409, { detail: 'Conflict' }));
  assert.equal(await p1, false);

  // Timeout triggers read-only reconciliation with ZERO automatic POST resubmission
  const postsBeforeTimeout = h.postRequests().length;
  const calStatusCallsBefore = h.requests.filter(r => r.url === '/api/calibration_status').length;
  const curStatusCallsBefore = h.requests.filter(r => r.url === '/api/current_status').length;

  h.setCalPostHandler(async () => {
    const e = new Error('The operation was aborted');
    e.name = 'AbortError';
    throw e;
  });
  h.setCalStatusHandler(async () => makeResponse(true, 200, {
    state: { phase: 'idle', bare_lux: null, taped_lux: null, factor: null },
    config: {},
  }));
  const reconciledIdle = await h.c.startPhase('bare');
  assert.equal(reconciledIdle, false);
  assert.equal(h.postRequests().length, postsBeforeTimeout + 1, 'timeout must NEVER auto-retry POST');
  assert.equal(h.requests.filter(r => r.url === '/api/calibration_status').length, calStatusCallsBefore + 1,
    'timeout must reconcile via GET /api/calibration_status');
  assert.ok(h.requests.filter(r => r.url === '/api/current_status').length > curStatusCallsBefore,
    'timeout must reconcile device freshness via GET /api/current_status');
  assert.match(h.el('calGateNoticeText').textContent, /timed out/i);
  assert.match(h.el('calGateNoticeText').textContent, /no automatic retry/i);

  // Timeout when server actually accepted & reports bare_running -> attaches read-only monitor without resending POST
  const postsBeforeRunningReconcile = h.postRequests().length;
  h.setCalStatusHandler(async () => makeResponse(true, 200, {
    state: { phase: 'bare_running', bare_lux: null, taped_lux: null, factor: null },
    config: {},
  }));
  const reconciledRunning = await h.c.startPhase('bare');
  assert.equal(reconciledRunning, true);
  assert.equal(h.postRequests().length, postsBeforeRunningReconcile + 1, 'running reconciliation must NEVER resend POST');
  assert.equal(h.activeIntervalsByMs(1500).length, 1, 'running reconciliation monitors status poll');
  h.c.teardownCalibrationTimers();
});

// =========================================================================
// 5. startCalWizardMeasure() HTTP r.ok, non-JSON, contract, dedupe & timeout on /
// =========================================================================
test('dashboard wizard startCalWizardMeasure() hardens 409/422/500-HTML/network/mismatched/duplicate/timeout', async () => {
  const h = createDashboardWizardHarness();
  await settle();
  await h.c.updateStatus(true);
  await settle();

  h.c.openCalWizard();
  h.c.calWizardNext();
  assert.equal(h.c.calWizardState.step, 'zero');

  const rejections = [
    ['HTTP 409 JSON', async () => makeResponse(false, 409, { detail: 'ESP32 not ready' })],
    ['HTTP 422 JSON', async () => makeResponse(false, 422, { detail: 'Bad phase' })],
    ['HTTP 500 HTML', async () => makeResponse(false, 500, '<h1>500 Bad Gateway</h1>', 'text/html')],
    ['network error', async () => { throw new Error('offline'); }],
    ['mismatched phase', async () => makeResponse(true, 200, { status: 'calibrating', phase: 'full' })],
    ['non-calibrating status', async () => makeResponse(true, 200, { status: 'idle', phase: 'bare' })],
  ];

  for (const [label, handler] of rejections) {
    h.setCalPostHandler(handler);
    h.c.startCalWizardMeasure('bare');
    await settle();
    assert.equal(h.c.calWizardState.measuring, null, `${label}: busy state cleared`);
    assert.equal(h.c.calWizardState.bareLux, null, `${label}: bareLux remains null`);
    assert.equal(h.c.calWizardState.step, 'zero', `${label}: does not advance step`);
    assert.equal(h.el('calMeasureZero').disabled, false, `${label}: re-enables button`);
    assert.equal(h.el('calWizGateNotice').hidden, false, `${label}: shows rejection notice`);
    assert.equal(h.calPollIntervals().length, 0, `${label}: no poll timer started`);
  }

  // Duplicate click while in-flight -> strictly 1 POST
  const postsBefore = h.postRequests().length;
  const inflight = defer();
  h.setCalPostHandler(() => inflight.promise);
  h.c.startCalWizardMeasure('bare');
  h.c.startCalWizardMeasure('bare');
  assert.equal(h.postRequests().length, postsBefore + 1, 'duplicate wizard click sends strictly 1 POST');
  inflight.resolve(makeResponse(false, 409, { detail: 'Busy' }));
  await settle();

  // Timeout triggers read-only GET /api/calibration_status with ZERO automatic POST retry
  const postsBeforeTimeout = h.postRequests().length;
  const statusBefore = h.requests.filter(r => r.url === '/api/calibration_status').length;
  h.setCalPostHandler(async () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  });
  h.setCalStatusHandler(async () => makeResponse(true, 200, {
    state: { phase: 'idle', bare_lux: null, taped_lux: null, factor: null },
    config: {},
  }));
  h.c.startCalWizardMeasure('bare');
  await settle();
  assert.equal(h.postRequests().length, postsBeforeTimeout + 1, 'wizard timeout must NEVER resend POST');
  assert.equal(h.requests.filter(r => r.url === '/api/calibration_status').length, statusBefore + 1,
    'wizard timeout must reconcile via GET /api/calibration_status');
  assert.match(h.el('calWizGateNotice').textContent, /timed out/i);
  assert.match(h.el('calWizGateNotice').textContent, /no automatic retry/i);
  h.c.teardownCalWizardTimers();
});

// =========================================================================
// 6. Server-truth phase advancement, stale session rejection, missing-vs-zero lux (calibration.html)
// =========================================================================
test('calibration.html rejects stale prior-session done states, distinguishes missing vs 0 lux, and renders Step 4 server config with 0 extra Save POSTs', async () => {
  const h = createCalibrationPageHarness();
  await settle();
  await h.c.refreshLux(false);

  // Missing vs genuine 0 lux formatting
  for (const missing of [null, undefined, NaN, '', 'bad']) {
    assert.equal(h.c.formatLuxDisplay(missing), '--', `missing ${String(missing)} must not format as 0`);
  }
  assert.equal(h.c.formatLuxDisplay(0), '0', 'numeric 0 must format cleanly as 0');
  assert.equal(h.c.formatLuxDisplay('0'), '0', 'string "0" must format cleanly as 0');

  // Verify live display treats null lux as -- and genuine 0 as 0 lx
  h.setStatusHandler(async () => makeResponse(true, 200, {
    active_experiment: null, recent_data: [{ current_lux: null }], device: { connected: true, age_seconds: 0.3 },
  }));
  await h.c.refreshLux(false);
  assert.match(h.el('luxVal').innerHTML, /^-- /, 'null current_lux must render as --, never 0 lx');

  h.setStatusHandler(async () => makeResponse(true, 200, {
    active_experiment: null, recent_data: [{ current_lux: 0 }], device: { connected: true, age_seconds: 0.3 },
  }));
  await h.c.refreshLux(false);
  assert.match(h.el('luxVal').innerHTML, /^0 /, 'genuine 0 current_lux must render as 0 lx');

  // Step 1 Bare: stale bare_done before bare_running MUST NOT advance; null bare_lux MUST NOT advance
  const bareSeq = [
    { state: { phase: 'bare_done', bare_lux: 19999 }, config: {} }, // stale from prior session
    { state: { phase: 'bare_running', bare_lux: null }, config: {} }, // confirms running
    { state: { phase: 'bare_done', bare_lux: null }, config: {} }, // missing lux -> rejected
    { state: { phase: 'bare_done', bare_lux: 24500 }, config: {} }, // valid reading -> advances!
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, bareSeq.shift()));
  assert.equal(await h.c.startPhase('bare'), true);
  await settle(); // consumes seq[0] (stale bare_done)
  assert.equal(h.el('calStepper').getAttribute('data-step'), '1', 'stale bare_done before bare_running must not advance');

  await h.c.pollCalStatus(); // consumes seq[1] (bare_running)
  assert.equal(h.el('calStepper').getAttribute('data-step'), '1');

  await h.c.pollCalStatus(); // consumes seq[2] (bare_done with bare_lux: null)
  assert.equal(h.el('calStepper').getAttribute('data-step'), '1', 'null bare_lux must not advance or act as 0 lx');

  await h.c.pollCalStatus(); // consumes seq[3] (valid 24500)
  assert.equal(h.el('calStepper').getAttribute('data-step'), '2', 'valid bare_done advances to Step 2');
  assert.equal(h.el('step2BareRef').textContent, '24500 lx');
  assert.equal(h.el('schematicTapeLayer').getAttribute('data-present'), 'true');

  // Refresh device readiness before Step 2
  await h.c.refreshLux(false);

  // Step 2 Tape: stale tape_done ignored; null factor/taped ignored; valid advances to Step 3
  const tapeSeq = [
    { state: { phase: 'tape_done', taped_lux: 4000, factor: 3.0 }, config: {} }, // stale
    { state: { phase: 'tape_running', taped_lux: null, factor: null }, config: {} },
    { state: { phase: 'tape_done', taped_lux: null, factor: 4.0 }, config: {} }, // missing taped_lux
    { state: { phase: 'tape_done', taped_lux: 6125, factor: 4.0 }, config: {} }, // valid
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, tapeSeq.shift()));
  assert.equal(await h.c.startPhase('tape'), true);
  await settle();
  assert.equal(h.el('calStepper').getAttribute('data-step'), '2', 'stale tape_done must not advance');

  await h.c.pollCalStatus(); // tape_running
  await h.c.pollCalStatus(); // null taped_lux
  assert.equal(h.el('calStepper').getAttribute('data-step'), '2', 'null taped_lux must not advance');

  await h.c.pollCalStatus(); // valid
  assert.equal(h.el('calStepper').getAttribute('data-step'), '3', 'valid tape_done advances to Step 3');
  assert.equal(h.el('previewFactor').textContent, '4.000');

  // Refresh device readiness before Step 3
  await h.c.refreshLux(false);

  // Step 3 Full: stale done before full_running ignored; stale cal_timestamp <= baseline ignored; fresh server config advances to Step 4
  const fullSeq = [
    { state: { phase: 'done' }, config: { max_hardware_lux: '55000', cal_timestamp: '1767603600' } }, // stale before running
    { state: { phase: 'full_running' }, config: {} },
    { state: { phase: 'done' }, config: { max_hardware_lux: '55000', cal_timestamp: '1767603600' } }, // stale timestamp <= baseline
    { state: { phase: 'done' }, config: { max_hardware_lux: null, cal_timestamp: '1767690000' } }, // missing max_hardware_lux
    {
      state: { phase: 'done', bare_lux: 24500, taped_lux: 6125, factor: 4.0 },
      config: {
        cal_bare_lux: '24500',
        cal_taped_lux: '6125',
        lux_attenuation_factor: '4.000',
        max_hardware_lux: '68400',
        cal_timestamp: '1767690000',
      },
    },
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, fullSeq.shift()));
  assert.equal(await h.c.startPhase('full'), true);
  await settle();
  assert.equal(h.el('calStepper').getAttribute('data-step'), '3', 'stale done before full_running must not advance');

  await h.c.pollCalStatus(); // full_running
  await h.c.pollCalStatus(); // stale timestamp <= baseline
  assert.equal(h.el('calStepper').getAttribute('data-step'), '3', 'stale cal_timestamp must not advance');

  await h.c.pollCalStatus(); // null max_hardware_lux
  assert.equal(h.el('calStepper').getAttribute('data-step'), '3', 'null max_hardware_lux must not advance');

  await h.c.pollCalStatus(); // valid fresh config -> Step 4 Saved
  assert.equal(h.el('calStepper').getAttribute('data-step'), '4');
  assert.equal(h.el('phaseResults').classList.contains('active'), true);
  assert.equal(h.el('resBare').textContent, '24500 lx');
  assert.equal(h.el('resTaped').textContent, '6125 lx');
  assert.equal(h.el('resFactor').textContent, '4.000×');
  assert.equal(h.el('resMax').textContent, '68400 lx');
  assert.notEqual(h.el('resTimestamp').textContent, 'Not calibrated');
  assert.equal(h.el('refMaxLux').textContent, '68400 lx');

  // Strictly 3 POSTs total (bare, tape, full) — ZERO extra Save POST!
  const posts = h.postRequests().map(r => r.url);
  assert.deepEqual(posts, [
    '/api/calibrate_tape?phase=bare',
    '/api/calibrate_tape?phase=tape',
    '/api/calibrate_tape?phase=full',
  ]);
  h.c.teardownCalibrationTimers();
});

// =========================================================================
// 7. Server-truth phase advancement & missing-vs-zero lux on / dashboard wizard
// =========================================================================
test('dashboard wizard rejects stale done states, distinguishes missing vs 0 lux, and completes with strictly 3 POSTs', async () => {
  const h = createDashboardWizardHarness();
  await settle();
  await h.c.updateStatus(true);
  await settle();

  assert.equal(h.c.formatCalLux(null), '--');
  assert.equal(h.c.formatCalLux(undefined), '--');
  assert.equal(h.c.formatCalLux(NaN), '--');
  assert.equal(h.c.formatCalLux(''), '--');
  assert.equal(h.c.formatCalLux(0), '0', 'wizard must format genuine 0 as 0');

  h.c.openCalWizard();
  h.c.calWizardNext(); // -> zero

  const bareSeq = [
    { state: { phase: 'bare_done', bare_lux: 11111 }, config: {} }, // stale before running
    { state: { phase: 'bare_running', bare_lux: null }, config: {} },
    { state: { phase: 'bare_done', bare_lux: null }, config: {} }, // missing lux
    { state: { phase: 'bare_done', bare_lux: 25000 }, config: {} }, // valid
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, bareSeq.shift()));
  h.c.startCalWizardMeasure('bare');
  await settle();
  assert.equal(h.c.calWizardState.bareLux, null, 'stale bare_done ignored');
  h.c.pollCalWizardStatus(); await settle(); // bare_running
  h.c.pollCalWizardStatus(); await settle(); // null bare_lux
  assert.equal(h.c.calWizardState.bareLux, null, 'null bare_lux ignored');
  h.c.pollCalWizardStatus(); await settle(); // valid 25000
  assert.equal(h.c.calWizardState.bareLux, 25000);
  assert.equal(h.calPollIntervals().length, 0, 'bare completion clears poll interval');

  h.c.calWizardNext(); // -> reference

  const tapeSeq = [
    { state: { phase: 'tape_running', taped_lux: null, factor: null }, config: {} },
    { state: { phase: 'tape_done', taped_lux: 5000, factor: 5.0 }, config: {} },
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, tapeSeq.shift()));
  h.c.startCalWizardMeasure('tape');
  await settle();
  h.c.pollCalWizardStatus(); await settle();
  assert.equal(h.c.calWizardState.tapedLux, 5000);
  assert.equal(h.c.calWizardState.factor, 5.0);

  const fullSeq = [
    { state: { phase: 'full_running' }, config: {} },
    { state: { phase: 'done' }, config: { max_hardware_lux: '55000', cal_timestamp: '1767603600' } }, // stale <= baseline
    { state: { phase: 'done' }, config: { max_hardware_lux: '72000', cal_timestamp: '1767700000' } }, // valid fresh
  ];
  h.setCalStatusHandler(async () => makeResponse(true, 200, fullSeq.shift()));
  h.c.startCalWizardMeasure('full');
  await settle();
  h.c.pollCalWizardStatus(); await settle(); // stale timestamp ignored
  assert.equal(h.c.calWizardState.correctedMax, null, 'stale timestamp must not complete wizard');
  h.c.pollCalWizardStatus(); await settle(); // fresh server config
  assert.equal(h.c.calWizardState.correctedMax, 72000);
  assert.equal(h.c.calWizardState.savedAt, 1767700000);
  assert.equal(h.calPollIntervals().length, 0, 'completion clears poll interval');

  h.c.calWizardNext(); // -> confirm
  assert.equal(h.c.calWizardState.step, 'confirm');
  assert.match(h.el('calWizSaved').textContent, /Saved by the instrument on/);
  assert.deepEqual(h.postRequests().map(r => r.url), [
    '/api/calibrate_tape?phase=bare',
    '/api/calibrate_tape?phase=tape',
    '/api/calibrate_tape?phase=full',
  ]);
});

// =========================================================================
// 8. Timer & teardown hygiene, out-of-order poll immunity & honest close wording
// =========================================================================
test('teardown stops obsolete timers, prevents duplicate timers on reopen, ignores late out-of-order responses, and uses honest mid-operation close wording', async () => {
  // Part A: Dashboard wizard close-while-pending, late response immunity, reopen zero-duplicate timers
  const hw = createDashboardWizardHarness();
  await settle();
  await hw.c.updateStatus(true);
  await settle();

  hw.c.openCalWizard();
  hw.c.calWizardNext(); // -> zero

  const latePoll = defer();
  hw.setCalStatusHandler(() => latePoll.promise);
  hw.c.startCalWizardMeasure('bare');
  await settle();
  assert.equal(hw.calPollIntervals().length, 1, 'exactly 1 wizard status poll timer active');
  assert.equal(hw.el('calWizPendingNote').hidden, false, 'pending note visible during active measurement');
  const pendingHtmlMatch = indexHtml.match(/id="calWizPendingNote"[^>]*>([^<]+)</);
  assert.ok(pendingHtmlMatch, '#calWizPendingNote static copy present in index.html');
  assert.match(pendingHtmlMatch[1], /does not cancel hardware activity/i);

  // Close wizard mid-operation -> clears poll timer and records honest non-cancellation note
  hw.c.closeCalWizard(true);
  assert.equal(hw.calPollIntervals().length, 0, 'closing dialog must stop obsolete poll timer');
  assert.match(hw.logText(), /does not cancel hardware activity/i);
  assert.doesNotMatch(hw.logText(), /cancelled hardware|lamp off|stopped hardware/i);

  // Late poll resolves AFTER close -> must be completely ignored
  latePoll.resolve(makeResponse(true, 200, {
    state: { phase: 'bare_done', bare_lux: 33333 },
    config: {},
  }));
  await settle();
  assert.equal(hw.c.calWizardState.bareLux, null, 'late response after close must be ignored');

  // Reopen wizard -> honest notice shown, starting new measurement creates strictly 1 poll timer (zero duplicates)
  hw.c.openCalWizard();
  assert.equal(hw.el('calWizCloseNotice').hidden, false, 'reopen surfaces honest notice for prior mid-phase close');
  assert.match(hw.el('calWizCloseNotice').textContent, /does not cancel hardware activity/i);
  assert.equal(hw.calPollIntervals().length, 0);

  hw.c.calWizardNext();
  hw.setCalStatusHandler(async () => makeResponse(true, 200, {
    state: { phase: 'bare_running', bare_lux: null },
    config: {},
  }));
  hw.c.startCalWizardMeasure('bare');
  await settle();
  assert.equal(hw.calPollIntervals().length, 1, 'reopen + start must have strictly 1 poll timer (zero duplicates)');

  // Out-of-order polls inside active session: Poll 1 resolves AFTER Poll 2 -> Poll 1 ignored
  const p1 = defer();
  const p2 = defer();
  const q = [() => p1.promise, () => p2.promise];
  hw.setCalStatusHandler(() => q.shift()());
  hw.c.pollCalWizardStatus(); // seq 1 (slow)
  hw.c.pollCalWizardStatus(); // seq 2 (fast)
  p2.resolve(makeResponse(true, 200, { state: { phase: 'bare_running', bare_lux: null }, config: {} }));
  await settle();
  p1.resolve(makeResponse(true, 200, { state: { phase: 'bare_done', bare_lux: 12345 }, config: {} }));
  await settle();
  assert.equal(hw.c.calWizardState.bareLux, null, 'out-of-order earlier poll must not overwrite/advance after newer poll');

  // pagehide clears all wizard timers cleanly
  hw.c.dispatchWindowEvent('pagehide');
  assert.equal(hw.calPollIntervals().length, 0, 'pagehide must clear active wizard poll timer');

  // Part B: calibration.html resetWizard & pagehide clear timers and ignore late polls
  const hc = createCalibrationPageHarness();
  await settle();
  await hc.c.refreshLux(false);

  const calLate = defer();
  hc.setCalStatusHandler(() => calLate.promise);
  assert.equal(await hc.c.startPhase('bare'), true);
  assert.equal(hc.activeIntervalsByMs(1000).length, 1);
  assert.equal(hc.activeIntervalsByMs(1500).length, 1);

  hc.c.resetWizard();
  assert.equal(hc.activeIntervalsByMs(1000).length, 0, 'resetWizard stops 1000ms live poll');
  assert.equal(hc.activeIntervalsByMs(1500).length, 0, 'resetWizard stops 1500ms cal status poll');

  // Late response from pre-reset session arrives -> ignored, does not advance to Step 2
  calLate.resolve(makeResponse(true, 200, {
    state: { phase: 'bare_done', bare_lux: 22222 },
    config: {},
  }));
  await settle();
  assert.equal(hc.el('calStepper').getAttribute('data-step'), '1', 'late post-reset response must be ignored');

  // pagehide tears down even the 2000ms idle monitor
  assert.equal(hc.activeIntervalsByMs(2000).length, 1, 'idle monitor running before pagehide');
  hc.c.dispatchWindowEvent('pagehide');
  assert.equal(hc.intervals.size, 0, 'pagehide must clear ALL calibration page intervals');
});

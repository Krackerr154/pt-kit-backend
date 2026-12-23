const fs = require('node:fs');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const htmlPath = process.env.PTKIT_DASHBOARD_HTML || 'app/static/index.html';
const cssPath = process.env.PTKIT_MONITOR_CSS || 'app/static/pt-monitor.css';
const html = fs.readFileSync(htmlPath, 'utf8');
const runDashboard = require('./dashboard_scripts');

function defer() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeResponse(ok, status, body) {
  return { ok, status, json: async () => body };
}

function createHarness(options = {}) {
  let nowMs = options.now ?? 2_000_000;
  const now = () => nowMs;
  class ClockDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now()]));
    }
    static now() { return now(); }
  }

  const elements = new Map();
  const requests = [];
  const intervals = [];
  const timers = new Map();
  let nextTimerId = 1;

  function makeEl(id = '', tag = 'div') {
    const attrs = {};
    const listeners = {};
    const classes = new Set();
    const styleProps = {};
    const children = [];
    let defaultChild = null;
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
      cells: Array.from({ length: 5 }, () => ({ innerText: '', textContent: '', innerHTML: '', style: {}, className: '' })),
      options: [],
      selectedIndex: 0,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      style: {
        display: 'none',
        opacity: '1',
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
      querySelector(sel) {
        if (id === 'finishedPanel' && sel === 'div') {
          if (!defaultChild) defaultChild = makeEl('finishedPanelTitle', 'div');
          return defaultChild;
        }
        if (!defaultChild) defaultChild = makeEl();
        return defaultChild;
      },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains() { return false; },
      focus() { document.activeElement = node; },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      dispatchEvent(ev) { (listeners[ev.type] || []).forEach(fn => fn(ev)); return true; },
      getContext() { return {}; },
      _attrs: attrs,
      _listeners: listeners,
    };
    return node;
  }

  const defaults = {
    experimentMode: 'NORMAL_CYCLIC',
    operatorName: 'Gerald',
    sampleName: 'Phase2B-Run',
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

  for (const hiddenId of ['stopModal', 'reviewModal', 'calWizardModal', 'telemetryNotice', 'chartOverlay', 'runActionNotice']) {
    const e = makeEl(hiddenId);
    e.hidden = true;
    elements.set(hiddenId, e);
  }
  const stopBtnLabel = makeEl('stopBtnLabel', 'span');
  stopBtnLabel.textContent = 'EMERGENCY STOP';
  elements.set('stopBtnLabel', stopBtnLabel);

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
  const tempBox = makeEl('chartContainer');
  const luxBox = makeEl('luxChartContainer');
  const controlCard = makeEl('controlCard');

  const channelButtons = ['ir', 'tc', 'lux', 'setpoint'].map(ch => {
    const b = makeEl('toggle' + ch, 'button');
    b.dataset.channel = ch;
    b.setAttribute('aria-pressed', 'true');
    return b;
  });
  const viewButtons = ['temperature', 'illuminance', 'both'].map(v => {
    const b = makeEl('view-' + v, 'button');
    b.dataset.view = v;
    b.setAttribute('aria-pressed', v === 'temperature' ? 'true' : 'false');
    return b;
  });
  const windowButtons = ['live', '1m', '5m', 'all'].map(w => {
    const b = makeEl('win-' + w, 'button');
    b.dataset.window = w;
    b.setAttribute('aria-pressed', w === 'live' ? 'true' : 'false');
    return b;
  });

  const document = {
    activeElement: null,
    documentElement: makeEl('html', 'html'),
    body: makeEl('body', 'body'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    createElement(tag) { return makeEl('', tag); },
    createTextNode(text) { return { textContent: text }; },
    querySelector(sel) {
      if (sel === 'input[name="illuminationMode"]:checked') return radioMax.checked ? radioMax : radioTarget;
      if (sel === '.dashboard-grid') return grid;
      if (sel === '.page-shell') return shell;
      if (sel === '.chart-container') return tempBox;
      if (sel === '.lux-chart-container') return luxBox;
      if (sel === '.control-card') return controlCard;
      return makeEl();
    },
    querySelectorAll(sel) {
      if (sel === '[data-channel]') return channelButtons;
      if (sel === '[data-view]') return viewButtons;
      if (sel === '[data-window]') return windowButtons;
      return [];
    },
    addEventListener() {},
  };

  class Chart {
    static register() {}
    constructor(_ctx, config) {
      this.data = config.data;
      this.options = config.options;
      this.ctx = { save() {}, restore() {}, fillRect() {} };
      this.scales = { x: { getPixelForValue: x => x } };
      this.chartArea = { top: 0, bottom: 100 };
    }
    update() {}
    destroy() {}
    resetZoom() {}
  }

  const statusQueue = [];
  const stopQueue = [];
  const startQueue = [];

  const fetch = (url, opts = {}) => {
    const method = opts.method || 'GET';
    requests.push({ method, url, opts });
    if (url === '/api/get_config') return Promise.resolve(makeResponse(true, 200, { max_hardware_lux: 94000 }));
    if (url === '/api/archive/count') return Promise.resolve(makeResponse(true, 200, { count: 1 }));
    if (url === '/api/experiments') return Promise.resolve(makeResponse(true, 200, []));
    if (url === '/api/current_status') {
      assert.ok(statusQueue.length > 0, 'unexpected /api/current_status fetch with empty queue');
      const next = statusQueue.shift();
      return typeof next === 'function' ? next(opts) : Promise.resolve(next);
    }
    if (method === 'POST' && url === '/api/stop_experiment') {
      assert.ok(stopQueue.length > 0, 'unexpected /api/stop_experiment POST with empty queue');
      const next = stopQueue.shift();
      return typeof next === 'function' ? next(opts) : Promise.resolve(next);
    }
    if (method === 'POST' && url === '/api/start_experiment') {
      assert.ok(startQueue.length > 0, 'unexpected /api/start_experiment POST with empty queue');
      const next = startQueue.shift();
      return typeof next === 'function' ? next(opts) : Promise.resolve(next);
    }
    return Promise.reject(new Error(`Unexpected fetch: ${method} ${url}`));
  };

  const context = {
    document,
    Chart,
    console,
    Date: ClockDate,
    Math,
    JSON,
    Number,
    parseInt,
    parseFloat,
    Promise,
    AbortController,
    fetch,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval() {},
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      const entry = { id, fn, ms, cleared: false };
      timers.set(id, entry);
      if (ms <= 1000) {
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
    alert() { throw new Error('alert must not be called'); },
  };
  context.window = context;
  vm.createContext(context);
  runDashboard(html, context);

  return {
    c: context,
    grid,
    el: id => document.getElementById(id),
    requests,
    intervals,
    advance(ms) { nowMs += ms; },
    setNow(ms) { nowMs = ms; },
    queueStatus(item) { statusQueue.push(item); },
    queueStop(item) { stopQueue.push(item); },
    queueStart(item) { startQueue.push(item); },
    logText() {
      return document.getElementById('sysLog').children.map(ch => ch.textContent).join('\n');
    },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) await tick();
};

test('exact freshness boundaries at 3.999s, 4.0s, 9.999s, and 10.0s for getEsp32Indicator, getHealthState, and updateStatus', async () => {
  const h = createHarness();
  const { c, el } = h;

  // Pure function boundary checks
  assert.equal(c.getEsp32Indicator(true, 0).state, 'connected');
  assert.equal(c.getEsp32Indicator(true, 3.999).state, 'connected');
  assert.equal(c.getEsp32Indicator(true, 4.0).state, 'stale');
  assert.equal(c.getEsp32Indicator(true, 9.999).state, 'stale');
  assert.equal(c.getEsp32Indicator(true, 10.0).state, 'disconnected');
  assert.equal(c.getEsp32Indicator(false, 0.1).state, 'disconnected');
  assert.equal(c.getEsp32Indicator(true, null).state, 'disconnected');
  assert.equal(c.getEsp32Indicator(true, NaN).state, 'disconnected');
  assert.equal(c.getEsp32Indicator(true, -0.1).state, 'disconnected');

  assert.equal(c.getHealthState(true, 0, true).state, 'live');
  assert.equal(c.getHealthState(true, 3.999, true).state, 'live');
  assert.equal(c.getHealthState(true, 4.0, true).state, 'stale');
  assert.equal(c.getHealthState(true, 9.999, true).state, 'stale');
  assert.equal(c.getHealthState(true, 10.0, true).state, 'offline');
  assert.equal(c.getHealthState(false, 0.1, true).state, 'stale');
  assert.equal(c.getHealthState(true, 0.1, false).state, 'invalid');
  assert.equal(c.getHealthState(true, null, true).state, 'no-data');
  assert.equal(c.getHealthState(true, NaN, true).state, 'no-data');
  assert.equal(c.getHealthState(true, -0.1, true).state, 'no-data');

  // Negative / NaN ages fail closed in readDeviceTelemetry
  for (const badAge of [-0.1, NaN, Infinity, null, undefined, '1']) {
    const t = c.readDeviceTelemetry({ connected: true, age_seconds: badAge }, 1000);
    assert.equal(t.ageSeconds, null);
    assert.equal(t.deviceConnected, false);
  }

  // Full updateStatus boundary walkthrough
  const sample = { ir_temp: 26.4, tc_temp: 25.8, current_lux: 1200, total_time: 10, state_code: 0, cycle_num: 0 };
  const cases = [
    { age: 3.999, esp32: 'connected', health: /^Live$/, locked: false, noticeHidden: true },
    { age: 4.0, esp32: 'stale', health: /^Stale/, locked: true, noticeHidden: false, noticeRe: /TELEMETRY STALE/ },
    { age: 9.999, esp32: 'stale', health: /^Stale/, locked: true, noticeHidden: false, noticeRe: /TELEMETRY STALE/ },
    { age: 10.0, esp32: 'disconnected', health: /^Offline/, locked: true, noticeHidden: false, noticeRe: /TELEMETRY OFFLINE/ },
    { age: 3.999, esp32: 'connected', health: /^Live$/, locked: false, noticeHidden: true },
  ];

  for (const tc of cases) {
    h.queueStatus(makeResponse(true, 200, {
      active_experiment: null,
      device: { connected: true, last_seen_at: 1767603600, age_seconds: tc.age },
      recent_data: [sample],
    }));
    c.updateStatus();
    await settle();
    assert.equal(el('connStatus').textContent, `ESP32 ${tc.esp32}`, `age=${tc.age}`);
    assert.equal(el('connStatus').getAttribute('data-status'), tc.esp32, `data-status age=${tc.age}`);
    assert.match(el('healthIR').textContent, tc.health, `healthIR age=${tc.age}`);
    assert.equal(el('reviewStartBtn').disabled, tc.locked, `reviewStartBtn age=${tc.age}`);
    assert.equal(el('mobileReviewBtn').disabled, tc.locked, `mobileReviewBtn age=${tc.age}`);
    assert.equal(el('telemetryNotice').hidden, tc.noticeHidden, `telemetryNotice age=${tc.age}`);
    if (tc.noticeRe) assert.match(el('telemetryNotice').textContent, tc.noticeRe);
  }
});

test('repeated identical readings stay connected/Live with fresh server age, and stale reload starts locked', async () => {
  const h = createHarness({ now: 5_000_000 });
  const { c, el } = h;
  const identical = { ir_temp: 24.5, tc_temp: 24.1, current_lux: 500, total_time: 0, state_code: 0, cycle_num: 0 };

  for (const stepMs of [0, 5000, 12000, 25000]) {
    h.advance(stepMs);
    h.queueStatus(makeResponse(true, 200, {
      active_experiment: null,
      device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
      recent_data: [identical],
    }));
    c.updateStatus();
    await settle();
    assert.equal(el('connStatus').textContent, 'ESP32 connected');
    assert.equal(el('healthIR').textContent, 'Live');
    assert.equal(el('healthTC').textContent, 'Live');
    assert.equal(el('healthLux').textContent, 'Live');
    assert.equal(el('reviewStartBtn').disabled, false);
    assert.equal(el('mobileReviewBtn').disabled, false);
  }

  // Simulated reload with stale telemetry (4.0 s) starts locked immediately
  const staleReload = createHarness();
  staleReload.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 4.0 },
    recent_data: [identical],
  }));
  staleReload.c.updateStatus();
  await settle();
  assert.equal(staleReload.el('connStatus').textContent, 'ESP32 stale');
  assert.equal(staleReload.el('reviewStartBtn').disabled, true);
  assert.equal(staleReload.el('mobileReviewBtn').disabled, true);
  assert.notEqual(staleReload.el('healthIR').textContent, 'Live');

  // Simulated reload with old offline telemetry (120 s) starts locked immediately
  const offlineReload = createHarness();
  offlineReload.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: false, last_seen_at: 1767603600, age_seconds: 120 },
    recent_data: [identical],
  }));
  offlineReload.c.updateStatus();
  await settle();
  assert.equal(offlineReload.el('connStatus').textContent, 'ESP32 disconnected');
  assert.equal(offlineReload.el('reviewStartBtn').disabled, true);
  assert.equal(offlineReload.el('mobileReviewBtn').disabled, true);
});

test('out-of-order updateStatus guard ignores late Poll 1 after Poll 2 resolves (success and late rejection)', async () => {
  const h = createHarness();
  const { c, el, grid } = h;

  // Verify 1000ms status poll interval is registered and skips overlapping in-flight fetches
  const pollInterval = h.intervals.find(i => i.ms === 1000);
  assert.ok(pollInterval, '1000 ms poll cadence must be preserved');
  const statusFetchCount = () => h.requests.filter(r => r.url === '/api/current_status').length;

  const inflight = defer();
  h.queueStatus(() => inflight.promise);
  pollInterval.fn();
  assert.equal(statusFetchCount(), 1, 'initial scheduled tick sends 1 status fetch');
  pollInterval.fn();
  pollInterval.fn();
  assert.equal(statusFetchCount(), 1, 'scheduled 1000ms ticks must not overlap while a status poll is in flight');
  inflight.reject(new Error('transient timeout'));
  await settle();

  // After rejection settles, scheduled 1000ms tick must resume polling (never wedged)
  h.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: true, last_seen_at: 1767603599, age_seconds: 0.2 },
    recent_data: [],
  }));
  pollInterval.fn();
  await settle();
  assert.equal(statusFetchCount(), 2, 'scheduled tick resumes polling cleanly after prior fetch settles');

  // Case 1: Poll 1 (stale/IDLE) resolves AFTER Poll 2 (fresh/RUNNING)
  const poll1 = defer();
  const poll2 = defer();
  h.queueStatus(() => poll1.promise);
  h.queueStatus(() => poll2.promise);

  c.updateStatus();     // Poll 1 (slow)
  c.updateStatus(true); // Poll 2 (fast, forced to exercise out-of-order guard)

  poll2.resolve(makeResponse(true, 200, {
    active_experiment: { id: 42, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 5, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: [{ total_time: 20, ir_temp: 55.5, tc_temp: 52.3, current_lux: 38000, state_code: 2, cycle_num: 1 }],
  }));
  await settle();

  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(el('valIR').textContent, '55.5 °C');
  assert.equal(el('valIR').innerText, '55.5 °C');
  assert.equal(el('valTC').textContent, '52.3 °C');
  assert.equal(el('valLux').textContent, '38000 lx');
  assert.equal(el('valTime').innerText, '00:20');
  assert.equal(el('connStatus').textContent, 'ESP32 connected');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 0s ago');
  assert.equal(c.scientificSeries.samples.length, 1);

  // Late Poll 1 arrives with older IDLE/disconnected state and lower temperatures
  poll1.resolve(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: false, last_seen_at: 1767603500, age_seconds: 45 },
    recent_data: [{ total_time: 5, ir_temp: 25.0, tc_temp: 24.0, current_lux: 10, state_code: 0, cycle_num: 0 }],
  }));
  await settle();

  // Poll 1 MUST be completely ignored — zero rollback
  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING', 'late Poll 1 must not roll back UI state to IDLE');
  assert.equal(c.isRunning, true);
  assert.equal(el('valIR').textContent, '55.5 °C', 'late Poll 1 must not roll back IR temperature');
  assert.equal(el('valIR').innerText, '55.5 °C', 'late Poll 1 must not roll back IR innerText');
  assert.equal(el('valTC').textContent, '52.3 °C', 'late Poll 1 must not roll back TC temperature');
  assert.equal(el('valLux').textContent, '38000 lx', 'late Poll 1 must not roll back lux');
  assert.equal(el('valTime').innerText, '00:20', 'late Poll 1 must not roll back elapsed time');
  assert.equal(el('connStatus').textContent, 'ESP32 connected', 'late Poll 1 must not roll back freshness state');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 0s ago');
  assert.equal(c.scientificSeries.samples.length, 1, 'late Poll 1 must not inject stale samples');

  // Case 2: Late Poll 3 rejects AFTER newer Poll 4 succeeded -> must not flip backend offline
  const poll3 = defer();
  const poll4 = defer();
  h.queueStatus(() => poll3.promise);
  h.queueStatus(() => poll4.promise);

  c.updateStatus();     // Poll 3 (slow, will fail)
  c.updateStatus(true); // Poll 4 (fast, succeeds)

  poll4.resolve(makeResponse(true, 200, {
    active_experiment: { id: 42, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 5, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603601, age_seconds: 0.3 },
    recent_data: [{ total_time: 21, ir_temp: 56.0, tc_temp: 52.8, current_lux: 38100, state_code: 2, cycle_num: 1 }],
  }));
  await settle();
  assert.equal(el('backendStatus').textContent, 'Backend online');
  assert.equal(el('valTime').innerText, '00:21');

  poll3.reject(new Error('late timeout'));
  await settle();
  assert.equal(el('backendStatus').textContent, 'Backend online', 'late rejected poll must not mark backend offline');
  assert.equal(el('connStatus').textContent, 'ESP32 connected');
  assert.equal(el('valTime').innerText, '00:21');

  // Case 3: Late poll initiated before resetUI() resolves AFTER resetUI() -> ignored, no resurrection
  const pollBeforeReset = defer();
  h.queueStatus(() => pollBeforeReset.promise);
  c.updateStatus();
  c.resetUI();
  assert.equal(grid.getAttribute('data-ui-state'), 'IDLE');
  pollBeforeReset.resolve(makeResponse(true, 200, {
    active_experiment: { id: 42, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 5, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603602, age_seconds: 0.2 },
    recent_data: [{ total_time: 22, ir_temp: 57.0, tc_temp: 53.0, current_lux: 38200, state_code: 2, cycle_num: 1 }],
  }));
  await settle();
  assert.equal(grid.getAttribute('data-ui-state'), 'IDLE', 'late pre-reset poll must not resurrect RUNNING');
  assert.equal(c.scientificSeries.samples.length, 0, 'late pre-reset poll must not inject samples after resetUI()');
});

test('network interruption (503 and rejection) preserves known age and elapsed time with Stop accessible, then recovers cleanly', async () => {
  const h = createHarness({ now: 3_000_000 });
  const { c, el, grid } = h;
  const activeExp = { id: 42, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 5, duration: 60, max_temp: 100 };

  // Establish live RUNNING telemetry with 1s age at t=42s
  h.queueStatus(makeResponse(true, 200, {
    active_experiment: activeExp,
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 1 },
    recent_data: [{ total_time: 42, ir_temp: 48.2, tc_temp: 45.1, current_lux: 36000, state_code: 2, cycle_num: 1 }],
  }));
  c.updateStatus();
  await settle();
  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(el('valTime').innerText, '00:42');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 1s ago');
  assert.equal(el('stopBtn').style.display, 'block');
  assert.equal(el('stopBtn').disabled, false);

  // HTTP 503 after 5 seconds -> known age advances to 6s, elapsed time preserved, Stop stays enabled
  h.advance(5000);
  h.queueStatus(makeResponse(false, 503, { detail: 'Service unavailable' }));
  c.updateStatus();
  await settle();
  assert.equal(el('backendStatus').textContent, 'Backend offline');
  assert.equal(el('connStatus').textContent, 'ESP32 disconnected');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 6s ago');
  assert.equal(el('valTime').innerText, '00:42', 'elapsed time preserved on 503');
  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(el('stopBtn').style.display, 'block', 'Stop remains visible on 503');
  assert.equal(el('stopBtn').disabled, false, 'Stop remains enabled on 503');
  assert.equal(el('telemetryNotice').hidden, false);

  // Network rejection after another 6 seconds -> known age advances to 12s, Stop still accessible
  h.advance(6000);
  h.queueStatus(() => Promise.reject(new Error('Network down')));
  c.updateStatus();
  await settle();
  assert.equal(el('backendStatus').textContent, 'Backend offline');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 12s ago');
  assert.equal(el('valTime').innerText, '00:42', 'elapsed time preserved on rejection');
  assert.equal(el('stopBtn').style.display, 'block');
  assert.equal(el('stopBtn').disabled, false);

  // Fresh telemetry returns -> clean recovery
  h.advance(2000);
  h.queueStatus(makeResponse(true, 200, {
    active_experiment: activeExp,
    device: { connected: true, last_seen_at: 1767603614, age_seconds: 0.2 },
    recent_data: [
      { total_time: 42, ir_temp: 48.2, tc_temp: 45.1, current_lux: 36000, state_code: 2, cycle_num: 1 },
      { total_time: 55, ir_temp: 51.0, tc_temp: 47.4, current_lux: 36200, state_code: 2, cycle_num: 1 },
    ],
  }));
  c.updateStatus();
  await settle();
  assert.equal(el('backendStatus').textContent, 'Backend online');
  assert.equal(el('connStatus').textContent, 'ESP32 connected');
  assert.equal(el('sampleFreshness').textContent, 'Sample: 0s ago');
  assert.equal(el('valTime').innerText, '00:55');
  assert.equal(el('healthIR').textContent, 'Live');
  assert.equal(el('telemetryNotice').hidden, true);
});

test('STOPPING duplicate-request guard, honest ABORTED wording and export link, and recoverable rejected stop', async () => {
  const h = createHarness();
  const { c, el, grid } = h;
  const activeExp = { id: 42, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 5, duration: 60, max_temp: 100 };

  // Enter RUNNING with live sample
  h.queueStatus(makeResponse(true, 200, {
    active_experiment: activeExp,
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: [{ total_time: 18, ir_temp: 44.0, tc_temp: 41.0, current_lux: 35000, state_code: 2, cycle_num: 1 }],
  }));
  c.updateStatus();
  await settle();
  assert.equal(c.currentExpId, 42);
  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING');

  // 1. Rejected stop while double-invoked -> only 1 POST, disables #stopBtn while pending, recovers cleanly to RUNNING
  const rejectedStop = defer();
  h.queueStop(() => rejectedStop.promise);
  c.stopExperiment();
  c.stopExperiment(); // duplicate call while pending MUST be ignored

  const stopPosts = () => h.requests.filter(r => r.method === 'POST' && r.url === '/api/stop_experiment');
  assert.equal(stopPosts().length, 1, 'duplicate stopExperiment() calls must send only 1 POST');
  assert.equal(c.isStopping, true);
  assert.equal(grid.getAttribute('data-ui-state'), 'STOPPING');
  assert.equal(el('stopBtn').disabled, true, '#stopBtn must be disabled while STOPPING');
  assert.equal(el('stopBtn').getAttribute('aria-busy'), 'true', '#stopBtn should expose aria-busy while STOPPING');
  assert.match(el('stopBtnLabel').textContent, /STOPPING/i, '#stopBtnLabel shows STOPPING state');
  assert.equal(el('confirmStop').disabled, true, '#confirmStop must be disabled while STOPPING');
  assert.equal(el('stickyStop').disabled, true, '#stickyStop must be disabled while STOPPING');

  rejectedStop.resolve(makeResponse(false, 500, { detail: 'Serial command failed' }));
  await settle();

  assert.equal(c.isStopping, false);
  assert.equal(c.isRunning, true);
  assert.equal(grid.getAttribute('data-ui-state'), 'RUNNING', 'rejected stop returns cleanly to RUNNING');
  assert.equal(el('stopBtn').disabled, false, 'rejected stop re-enables #stopBtn');
  assert.notEqual(el('stopBtn').getAttribute('aria-busy'), 'true', 'rejected stop clears aria-busy on #stopBtn');
  assert.equal(el('confirmStop').disabled, false, 'rejected stop re-enables #confirmStop');
  assert.equal(el('finishedPanel').style.display, 'none');
  assert.equal(el('runActionNotice').hidden, false, 'rejected stop reveals #runActionNotice');
  const failText = `${el('runActionNotice').textContent} ${el('chartOverlay').textContent} ${el('monitoringEmptyContext').textContent} ${h.logText()}`;
  assert.match(failText, /stop failed/i, 'rejected stop surfaces recoverable warning');

  // 2. Accepted stop (again called twice while pending) -> 1 more POST, ABORTED, exact export href, honest wording
  const acceptedStop = defer();
  h.queueStop(() => acceptedStop.promise);
  c.stopExperiment();
  c.stopExperiment();
  assert.equal(stopPosts().length, 2, 'second stop attempt sends exactly 1 POST despite duplicate invocation');
  assert.equal(el('stopBtn').disabled, true);

  acceptedStop.resolve(makeResponse(true, 200, { status: 'stopped' }));
  await settle();

  assert.equal(c.isStopping, false);
  assert.equal(c.isRunning, false);
  assert.equal(c.terminalUiState, 'ABORTED');
  assert.equal(grid.getAttribute('data-ui-state'), 'ABORTED');
  assert.equal(el('finishedPanel').style.display, 'block');
  assert.equal(el('chartOverlay').hidden, true, 'ABORTED keeps frozen chart unobstructed by #chartOverlay');
  assert.equal(el('downloadLink').href, '/api/export/42', 'accepted stop retains exact /api/export/<id> href');
  const outcome = el('terminalResultBanner').getAttribute('data-outcome') || el('terminalResultBanner').dataset.outcome;
  assert.equal(outcome, 'ABORTED', '#terminalResultBanner reflects ABORTED outcome');

  // Must NOT falsely claim physical lamp shutdown from server response
  const postStopTexts = [
    el('runActionNotice').textContent,
    el('chartOverlay').textContent,
    el('monitoringEmptyContext').textContent,
    el('finishedPanel').querySelector('div').textContent,
    el('terminalResultBanner').textContent,
    el('terminalResultTitle').textContent,
    el('terminalResultMeta').textContent,
    h.logText(),
  ].join(' ');
  assert.doesNotMatch(postStopTexts, /lamp is off|lamp has been turned off|lamp turned off/i,
    'accepted server stop response must not falsely claim physical lamp shutdown');
});

test('remote start, waiting guidance, mid-run refresh, DONE/ABORTED ignore late IDLE, and resetUI/accepted start clear buffers with zero leakage', async () => {
  // 1. Remote start while IDLE (status === 'WAITING') with empty samples -> waiting guidance
  const hRemote = createHarness();
  hRemote.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 88, status: 'WAITING', mode: 'FIXED_TEMPERATURE', target_temperature: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: [],
  }));
  hRemote.c.updateStatus();
  await settle();
  assert.equal(hRemote.grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(hRemote.c.currentExpId, 88);
  assert.equal(hRemote.c.activeMode, 'FIXED_TEMPERATURE');
  assert.equal(hRemote.el('monitoringEmpty').hidden, false);
  assert.match(hRemote.el('monitoringEmptyTitle').textContent, /waiting for first/i);

  // 2. Refresh mid-run plots synced samples immediately, then DONE ignores late cached IDLE
  const hRefresh = createHarness();
  const midSamples = [
    { total_time: 10, ir_temp: 34.0, tc_temp: 32.0, current_lux: 22000, state_code: 2, cycle_num: 1 },
    { total_time: 11, ir_temp: 35.0, tc_temp: 32.5, current_lux: 22100, state_code: 2, cycle_num: 1 },
    { total_time: 12, ir_temp: 36.0, tc_temp: 33.0, current_lux: 22200, state_code: 2, cycle_num: 1 },
  ];
  hRefresh.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 63, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 3, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: midSamples,
  }));
  hRefresh.c.updateStatus();
  await settle();
  assert.equal(hRefresh.grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(hRefresh.c.scientificSeries.samples.length, 3);
  assert.equal(hRefresh.c.chart.data.datasets[0].data.length, 3);
  assert.equal(hRefresh.c.luxChart.data.datasets[0].data.length, 3);
  assert.equal(hRefresh.el('valTime').innerText, '00:12');

  // Complete cycle (state 2 -> 3) to populate cycleHistory, then finish (state 5 = DONE)
  hRefresh.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 63, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 3, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603605, age_seconds: 0.2 },
    recent_data: [
      ...midSamples,
      { total_time: 15, ir_temp: 39.0, tc_temp: 34.5, current_lux: 22300, state_code: 2, cycle_num: 1 },
      { total_time: 16, ir_temp: 38.5, tc_temp: 34.2, current_lux: 0, state_code: 3, cycle_num: 1 },
    ],
  }));
  hRefresh.c.updateStatus();
  await settle();
  assert.equal(hRefresh.c.cycleHistory.length, 1);

  hRefresh.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: true, last_seen_at: 1767603610, age_seconds: 0.2 },
    recent_data: [{ total_time: 60, ir_temp: 30.0, tc_temp: 29.0, current_lux: 0, state_code: 5, cycle_num: 3 }],
  }));
  hRefresh.c.updateStatus();
  await settle();
  assert.equal(hRefresh.c.terminalUiState, 'DONE');
  assert.equal(hRefresh.el('downloadLink').href, '/api/export/63');

  // Late cached IDLE poll must NOT overwrite DONE
  const doneCycleInfo = hRefresh.el('cycleInfo').innerText;
  hRefresh.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: true, last_seen_at: 1767603611, age_seconds: 0.2 },
    recent_data: [{ total_time: 0, ir_temp: 23.0, tc_temp: 23.0, current_lux: 0, state_code: 0, cycle_num: 0 }],
  }));
  hRefresh.c.updateStatus();
  await settle();
  assert.equal(hRefresh.c.terminalUiState, 'DONE');
  assert.equal(hRefresh.grid.getAttribute('data-ui-state'), 'DONE');
  assert.equal(hRefresh.el('finishedPanel').style.display, 'block');
  assert.equal(hRefresh.el('downloadLink').href, '/api/export/63');
  assert.equal(hRefresh.el('cycleInfo').innerText, doneCycleInfo);

  // Explicit resetUI() clears prior samples, cycleHistory, export href, and buffers with zero leakage into next run
  hRefresh.c.resetUI();
  assert.equal(hRefresh.grid.getAttribute('data-ui-state'), 'IDLE');
  assert.equal(hRefresh.c.currentExpId, null);
  assert.equal(hRefresh.el('downloadLink').href, '#', 'resetUI() clears stale #downloadLink href');
  assert.equal(hRefresh.c.scientificSeries.samples.length, 0);
  assert.equal(hRefresh.c.cycleHistory.length, 0);
  assert.equal(hRefresh.c.heatingDataIR.length, 0);
  assert.equal(hRefresh.c.liveHeatingBufferIR.length, 0);

  // 3. Firmware safety abort (state_code === 15) ignores late cached IDLE
  const hFwAbort = createHarness();
  hFwAbort.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 74, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 2, duration: 60, max_temp: 90 },
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: [{ total_time: 10, ir_temp: 88.0, tc_temp: 85.0, current_lux: 38000, state_code: 2, cycle_num: 1 }],
  }));
  hFwAbort.c.updateStatus();
  await settle();
  hFwAbort.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 74, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 2, duration: 60, max_temp: 90 },
    device: { connected: true, last_seen_at: 1767603601, age_seconds: 0.2 },
    recent_data: [{ total_time: 11, ir_temp: 92.0, tc_temp: 89.0, current_lux: 0, state_code: 15, cycle_num: 1 }],
  }));
  hFwAbort.c.updateStatus();
  await settle();
  assert.equal(hFwAbort.c.terminalUiState, 'ABORTED');
  assert.equal(hFwAbort.grid.getAttribute('data-ui-state'), 'ABORTED');
  assert.equal(hFwAbort.el('finishedPanel').style.display, 'block');
  assert.equal(hFwAbort.el('chartOverlay').hidden, true, 'firmware state 15 ABORTED keeps frozen chart visible');
  assert.equal(hFwAbort.el('downloadLink').href, '/api/export/74', 'firmware state 15 abort must retain /api/export/<id>');
  assert.doesNotMatch(
    `${hFwAbort.el('terminalResultMeta').textContent} ${hFwAbort.el('runActionNotice').textContent} ${hFwAbort.logText()}`,
    /lamp is off/i,
    'firmware state 15 abort notice must use honest safety interlock wording',
  );

  // Late cached IDLE after firmware abort must be ignored
  hFwAbort.queueStatus(makeResponse(true, 200, {
    active_experiment: null,
    device: { connected: true, last_seen_at: 1767603602, age_seconds: 0.2 },
    recent_data: [{ total_time: 0, ir_temp: 24.0, tc_temp: 24.0, current_lux: 0, state_code: 0, cycle_num: 0 }],
  }));
  hFwAbort.c.updateStatus();
  await settle();
  assert.equal(hFwAbort.c.terminalUiState, 'ABORTED');
  assert.equal(hFwAbort.grid.getAttribute('data-ui-state'), 'ABORTED');
  assert.equal(hFwAbort.el('downloadLink').href, '/api/export/74');

  // 4. Accepted new start clears prior buffers, shows waiting guidance before first post-start sample, zero leakage
  const hNext = createHarness();
  // Seed prior run data + cycleHistory
  hNext.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 100, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 1, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603600, age_seconds: 0.2 },
    recent_data: [
      { total_time: 10, ir_temp: 71.0, tc_temp: 68.0, current_lux: 30000, state_code: 2, cycle_num: 1 },
      { total_time: 14, ir_temp: 74.0, tc_temp: 70.0, current_lux: 30000, state_code: 2, cycle_num: 1 },
      { total_time: 15, ir_temp: 73.0, tc_temp: 69.5, current_lux: 0, state_code: 3, cycle_num: 1 },
    ],
  }));
  hNext.c.updateStatus();
  await settle();
  assert.equal(hNext.c.scientificSeries.samples.length, 3);
  assert.equal(hNext.c.cycleHistory.length, 1);

  // Finish run 100, then accept a new start (run 202)
  hNext.c.setUIState('DONE');
  hNext.queueStart(makeResponse(true, 200, { status: 'success', id: 202, mode: 'NORMAL_CYCLIC' }));
  hNext.c.startExperiment({
    operator_name: 'Gerald', sample_name: 'Run-202', duration: 60, cycles: 2,
    max_temp: 100, target_lux: 38000, illumination_mode: 'TARGET_LUX', interval: 1,
  });
  await settle();

  assert.equal(hNext.c.currentExpId, 202);
  assert.equal(hNext.c.isProcessingStart, false);
  assert.equal(hNext.grid.getAttribute('data-ui-state'), 'RUNNING');
  assert.equal(hNext.el('downloadLink').href, '#', 'accepted new start clears prior #downloadLink href');
  assert.equal(hNext.c.startWaitData, true);
  assert.equal(hNext.c.scientificSeries.samples.length, 0, 'accepted new start clears prior samples');
  assert.equal(hNext.c.cycleHistory.length, 0, 'accepted new start clears prior cycleHistory');
  assert.equal(hNext.c.liveHeatingBufferIR.length, 0);

  // Waiting guidance when pre-start stale IDLE sample arrives (total_time=120, state_code=0)
  hNext.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 202, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 2, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603610, age_seconds: 0.2 },
    recent_data: [{ total_time: 120, ir_temp: 25.0, tc_temp: 24.5, current_lux: 0, state_code: 0, cycle_num: 0 }],
  }));
  hNext.c.updateStatus();
  await settle();
  assert.equal(hNext.c.startWaitData, true, 'old IDLE telemetry keeps startWaitData active');
  assert.equal(hNext.el('chartOverlay').hidden, false);
  assert.match(hNext.el('chartOverlay').textContent, /waiting for first experiment sample/i);

  // First real post-start sample arrives (total_time=0, state_code=2) -> exits waiting and records clean point
  hNext.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 202, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 2, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603611, age_seconds: 0.2 },
    recent_data: [{ total_time: 0, ir_temp: 26.5, tc_temp: 25.5, current_lux: 38000, state_code: 2, cycle_num: 1 }],
  }));
  hNext.c.updateStatus();
  await settle();
  assert.equal(hNext.c.startWaitData, false);
  assert.equal(hNext.c.liveHeatingBufferIR.length, 1);
  assert.equal(hNext.c.liveHeatingBufferIR[0].y, 26.5);

  // Subsequent live sample clears waiting overlay completely with ZERO run-100 leakage
  hNext.queueStatus(makeResponse(true, 200, {
    active_experiment: { id: 202, status: 'WAITING', mode: 'NORMAL_CYCLIC', cycles: 2, duration: 60, max_temp: 100 },
    device: { connected: true, last_seen_at: 1767603612, age_seconds: 0.2 },
    recent_data: [
      { total_time: 0, ir_temp: 26.5, tc_temp: 25.5, current_lux: 38000, state_code: 2, cycle_num: 1 },
      { total_time: 1, ir_temp: 27.0, tc_temp: 25.8, current_lux: 38000, state_code: 2, cycle_num: 1 },
    ],
  }));
  hNext.c.updateStatus();
  await settle();
  assert.equal(hNext.el('chartOverlay').hidden, true);
  assert.equal(hNext.c.liveHeatingBufferIR.length, 2);
  assert.ok(!hNext.c.scientificSeries.samples.some(s => s.ir === 71 || s.ir === 74),
    'prior run samples must never leak into next run');
});

test('synchronized bounded samples distinguish real zeros from invalid channels and never backfill guides', () => {
  const { c } = createHarness();

  // 1. Real zero values (0 C, 0 lx) are valid readings, distinct from null / "" / NaN
  const zeroSample = { total_time: 0, ir_temp: 0, tc_temp: 0, current_lux: 0, state_code: 2, cycle_num: 1 };
  assert.equal(c.isValidTelemetrySample(zeroSample), true);
  assert.equal(c.formatSensorValue(0, 1, '°C'), '0.0 °C');
  assert.equal(c.formatSensorValue(0, 0, 'lx'), '0 lx');
  assert.equal(c.getChannelHealth(true, 0.2, 0).state, 'live');

  for (const invalid of [null, undefined, '', NaN]) {
    assert.equal(c.getChannelHealth(true, 0.2, invalid).state, 'invalid', `invalid=${String(invalid)}`);
    assert.equal(c.formatSensorValue(invalid, 1, '°C'), '-- °C');
  }

  const series = c.emptyScientificSeries();
  c.appendScientificSample(series, zeroSample, {}, 'NORMAL_CYCLIC');
  c.appendScientificSample(series, { total_time: 1, ir_temp: 0, tc_temp: null, current_lux: '', state_code: 2, cycle_num: 1 }, {}, 'NORMAL_CYCLIC');
  c.appendScientificSample(series, { total_time: 2, ir_temp: NaN, tc_temp: 0, current_lux: 0, state_code: 2, cycle_num: 1 }, {}, 'NORMAL_CYCLIC');

  assert.equal(series.samples.length, 3);
  assert.deepEqual(
    JSON.parse(JSON.stringify(series.samples.map(s => ({ x: s.x, ir: s.ir, tc: s.tc, lux: s.lux })))),
    [
      { x: 0, ir: 0, tc: 0, lux: 0 },
      { x: 1, ir: 0, tc: null, lux: null },
      { x: 2, ir: null, tc: 0, lux: 0 },
    ],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(c.pointData(series.samples, 'ir'))), [{ x: 0, y: 0 }, { x: 1, y: 0 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.pointData(series.samples, 'tc'))), [{ x: 0, y: 0 }, { x: 2, y: 0 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.pointData(series.samples, 'lux'))), [{ x: 0, y: 0 }, { x: 2, y: 0 }]);

  // 2. Setpoint / tolerance / safety guides never backfill before they exist
  const fixedSeries = c.emptyScientificSeries();
  c.appendScientificSample(fixedSeries, { total_time: 1, ir_temp: 25, tc_temp: 25, current_lux: 100, state_code: 9 }, {}, 'FIXED_TEMPERATURE');
  c.appendScientificSample(fixedSeries, { total_time: 2, ir_temp: 30, tc_temp: 29, current_lux: 200, state_code: 10, temp_setpoint: 60 }, { temperature_tolerance: 1.5, max_temp: 95 }, 'FIXED_TEMPERATURE');
  assert.equal(fixedSeries.samples[0].setpoint, null);
  assert.equal(fixedSeries.samples[0].toleranceLower, null);
  assert.equal(fixedSeries.samples[0].toleranceUpper, null);
  assert.equal(fixedSeries.samples[0].safety, null);
  assert.equal(fixedSeries.samples[1].setpoint, 60);
  assert.equal(fixedSeries.samples[1].toleranceLower, 58.5);
  assert.equal(fixedSeries.samples[1].toleranceUpper, 61.5);
  assert.equal(fixedSeries.samples[1].safety, 95);

  // 3. Plateau guide never backfills before detection
  const platSeries = c.emptyScientificSeries();
  c.appendScientificSample(platSeries, { total_time: 1, ir_temp: 40, tc_temp: 39, current_lux: 12000, state_code: 12 }, {}, 'NATURAL_PLATEAU');
  c.appendScientificSample(platSeries, { total_time: 2, ir_temp: 46, tc_temp: 45, current_lux: 12000, state_code: 13, detected_plateau_temp: 46.2 }, { max_temp: 100 }, 'NATURAL_PLATEAU');
  assert.equal(platSeries.samples[0].plateau, null);
  assert.equal(platSeries.samples[0].safety, null);
  assert.equal(platSeries.samples[1].plateau, 46.2);
  assert.equal(platSeries.samples[1].safety, 100);

  // 4. Bounded buffer enforces MAX_SCIENTIFIC_POINTS
  const bounded = c.emptyScientificSeries();
  const limit = c.MAX_SCIENTIFIC_POINTS;
  for (let i = 0; i < limit + 3; i++) {
    c.appendScientificSample(bounded, { total_time: i, ir_temp: 25, tc_temp: 25, current_lux: 100, state_code: 2 }, {}, 'NORMAL_CYCLIC');
  }
  assert.equal(bounded.samples.length, limit);
  assert.equal(bounded.samples[0].x, 3);
  assert.equal(bounded.samples[limit - 1].x, limit + 2);
});

test('stop confirmation modal markup has bottom-sheet handle and accessible dialog attributes, and index/css remain emoji-free', () => {
  const stopModalMatch = html.match(/<div id="stopModal"[\s\S]*?<div id="reviewModal"/);
  assert.ok(stopModalMatch, '#stopModal markup must exist');
  const stopModalHtml = stopModalMatch[0];
  assert.match(stopModalHtml, /role="dialog"/, '#stopModal must have role="dialog"');
  assert.match(stopModalHtml, /aria-modal="true"/, '#stopModal must have aria-modal="true"');
  assert.match(stopModalHtml, /aria-labelledby="stopModalTitle"/, '#stopModal must set aria-labelledby');
  assert.match(stopModalHtml, /aria-describedby="stopModalDescription"/, '#stopModal must set aria-describedby');
  assert.match(stopModalHtml, /class="modal-handle"/, '#stopModal must include bottom-sheet .modal-handle grabber');
  assert.match(stopModalHtml, /id="cancelStop"/, '#stopModal must include #cancelStop');
  assert.match(stopModalHtml, /id="confirmStop"/, '#stopModal must include #confirmStop');

  for (const id of ['stopBtnLabel', 'runActionNotice', 'terminalResultBanner', 'terminalResultBadge', 'terminalResultTitle', 'terminalResultMeta', 'newExperimentBtn']) {
    assert.match(html, new RegExp(`id="${id}"`), `Phase 2B markup must include #${id}`);
  }
  for (const ch of ['ir', 'tc', 'rate-ir', 'rate-tc', 'lux']) {
    assert.match(html, new RegExp(`data-channel="${ch}"`), `KPI card markup must include data-channel="${ch}"`);
  }

  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(html.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'index.html must remain emoji-free');
  assert.equal(css.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'pt-monitor.css must remain emoji-free');
});

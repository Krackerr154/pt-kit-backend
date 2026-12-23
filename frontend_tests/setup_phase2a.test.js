const fs = require('node:fs');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync('app/static/index.html', 'utf8');
const runDashboard = require('./dashboard_scripts');

function setupHarness() {
  const elements = new Map();
  const requests = [];

  function makeEl(id = '', tag = 'div') {
    const attrs = {};
    const listeners = {};
    const classes = new Set();
    const styleProps = {};
    const node = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      hidden: false,
      disabled: false,
      inert: false,
      innerText: '',
      textContent: '',
      innerHTML: '',
      className: '',
      dataset: {},
      children: [],
      options: [],
      selectedIndex: 0,
      style: {
        display: 'none',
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
      setAttribute(k, v) { attrs[k] = String(v); if (k === 'class') { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); node.className = String(v); } },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      removeAttribute(k) { delete attrs[k]; },
      appendChild(c) { node.children.push(c); return c; },
      append(...cs) { node.children.push(...cs); },
      replaceChildren(...cs) { node.children = [...cs]; },
      querySelector() { return makeEl(); },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() { document.activeElement = node; },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      dispatchEvent(ev) { (listeners[ev.type] || []).forEach(fn => fn(ev)); return true; },
      getContext() { return {}; },
      _attrs: attrs,
      _styleProps: styleProps,
      _listeners: listeners,
    };
    return node;
  }

  const defaults = {
    experimentMode: 'NORMAL_CYCLIC',
    operatorName: 'Gerald',
    sampleName: 'AuNP-050mM',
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
    const e = makeEl(id, id.includes('Sensor') || id.includes('Behavior') || id === 'experimentMode' ? 'select' : 'input');
    e.value = val;
    if (id === 'fixedControlSensor' || id === 'plateauControlSensor') {
      e.options = [{ value: 'TC', textContent: 'TC', selected: true }, { value: 'IR', textContent: 'IR', selected: false }];
      e.selectedIndex = 0;
    } else if (id === 'postPlateauBehavior') {
      e.options = [{ value: 'PASSIVE', textContent: 'Passive (same illumination)', selected: true }, { value: 'REGULATED', textContent: 'Regulated', selected: false }];
      e.selectedIndex = 0;
    }
    elements.set(id, e);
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
      if (sel === '.mode-tabs') return document.getElementById('modeTabs');
      return makeEl();
    },
    querySelectorAll() { return []; },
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

  let startHandler = async () => ({ ok: true, status: 200, json: async () => ({ status: 'success', id: 101 }) });
  let statusHandler = async () => ({ ok: true, status: 200, json: async () => ({ active_experiment: null, recent_data: [], device: { connected: true, age_seconds: 0.2 } }) });

  const fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    requests.push({ method, url, opts });
    if (url === '/api/get_config') return { ok: true, status: 200, json: async () => ({ max_hardware_lux: 94000 }) };
    if (url === '/api/archive/count') return { ok: true, status: 200, json: async () => ({ count: 1 }) };
    if (url === '/api/experiments') return { ok: true, status: 200, json: async () => [] };
    if (method === 'POST' && url === '/api/start_experiment') return startHandler(opts);
    if (method === 'GET' && url === '/api/current_status') return statusHandler(opts);
    return { ok: false, status: 404, json: async () => ({ detail: 'Not found' }) };
  };

  function Event(type) { this.type = type; this.bubbles = true; }

  const context = {
    document, Chart, console, Date, Math, JSON, Number, parseInt, parseFloat, Promise, Event,
    AbortController, fetch,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval() { return 1; }, clearInterval() {},
    setTimeout(fn) { return setImmediate ? setImmediate(fn) : (fn(), 1); },
    clearTimeout() {},
    alert() { throw new Error('alert must not be called'); },
  };
  context.window = context;
  vm.createContext(context);
  runDashboard(html, context);

  return {
    c: context,
    document,
    el: id => document.getElementById(id),
    requests,
    radioTarget,
    radioMax,
    setStartHandler(fn) { startHandler = fn; },
    setStatusHandler(fn) { statusHandler = fn; },
  };
}

const tick = () => new Promise(r => setImmediate(r));

test('Phase 2A markup wires route stylesheet, Planned Profile stage, spring carousel, steppers, and no emojis', () => {
  assert.match(html, /href="\/static\/pt-monitor\.css"/, 'index.html loads pt-monitor.css');
  assert.ok(fs.existsSync('app/static/pt-monitor.css'), 'app/static/pt-monitor.css exists');
  assert.match(html, /id="plannedProfileStage"/, 'Live Planned Profile stage present');
  for (const id of ['plannedProfileTrack', 'plannedSvgNormal', 'plannedSvgFixed', 'plannedSvgPlateau']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /id="modeActiveThumb"/, 'gliding mode segmented thumb present');
  assert.match(html, /id="modeCarouselTrack"/, 'horizontal mode carousel track present');
  for (const field of ['duration', 'cycles', 'targetTemperature', 'rampRate', 'qualifiedHoldMinutes', 'plateauHoldMinutes', 'detectionWindow', 'confirmationDuration', 'targetLux', 'maxTemp']) {
    assert.match(html, new RegExp(`data-step-target="${field}"[^>]*data-step-dir="-1"`), `missing minus stepper for ${field}`);
    assert.match(html, new RegExp(`data-step-target="${field}"[^>]*data-step-dir="1"`), `missing plus stepper for ${field}`);
  }
  for (const mode of ['NORMAL_CYCLIC', 'FIXED_TEMPERATURE', 'NATURAL_PLATEAU']) {
    assert.match(html, new RegExp(`data-reset-mode="${mode}"`), `missing Reset button for ${mode}`);
  }
  assert.match(html, /id="maxOutputOverridePill"/, 'MAX 100% OUTPUT override pill present');
  assert.match(html, /id="safetyCouplingHint"/, 'safety soft-clamping hint present');
  assert.equal(html.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'index.html must remain emoji-free');
  assert.equal(fs.readFileSync('app/static/pt-monitor.css', 'utf8').match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'pt-monitor.css must remain emoji-free');
});

test('buildPlannedProfileModel computes honest reactive geometry for all 3 modes with ghost baseline and safety cutoff', () => {
  const { c } = setupHarness();
  assert.equal(typeof c.buildPlannedProfileModel, 'function', 'buildPlannedProfileModel must exist');

  // 1. Normal Cyclic: cycles, duration, lux intensity, MAX_OUTPUT boost, Max Cutoff
  const normBase = c.buildPlannedProfileModel({
    mode: 'NORMAL_CYCLIC', duration: 60, cycles: 5, target_lux: 38000,
    illumination_mode: 'TARGET_LUX', max_temp: 100,
  });
  const normHigh = c.buildPlannedProfileModel({
    mode: 'NORMAL_CYCLIC', duration: 90, cycles: 7, target_lux: 84000,
    illumination_mode: 'TARGET_LUX', max_temp: 120,
  });
  const normMax = c.buildPlannedProfileModel({
    mode: 'NORMAL_CYCLIC', duration: 60, cycles: 5, target_lux: null,
    illumination_mode: 'MAX_OUTPUT', max_temp: 100,
  });
  assert.equal(normBase.timeLabel, 'Planned total');
  assert.equal(normBase.totalSeconds, 300);
  assert.equal(normHigh.totalSeconds, 630);
  assert.equal(normBase.normal.pulseCount, 5);
  assert.equal(normHigh.normal.pulseCount, 7);
  assert.ok(normHigh.normal.peakTemp > normBase.normal.peakTemp, 'higher target lux increases schematic pulse peak');
  assert.ok(normMax.normal.peakTemp > normBase.normal.peakTemp, 'MAX_OUTPUT boosts schematic pulse peak');
  assert.ok(normMax.normal.peakTemp < 100, 'MAX_OUTPUT schematic peak remains safely below Max Cutoff');
  assert.ok(normBase.cutoffY > normHigh.cutoffY, 'higher Max Cutoff moves red ceiling higher (smaller Y)');
  assert.ok(normBase.normal.ghostPath && normBase.normal.activePath, 'Normal mode emits both ghost and active paths');

  // 2. Fixed Temp: explicitly labelled Qualified hold, ramp & hold widths react
  const fxDefault = c.buildPlannedProfileModel({
    mode: 'FIXED_TEMPERATURE', target_temperature: 60, ramp_rate: 5,
    hold_minutes: 10, tolerance: 1, qualification_dwell_s: 30, control_sensor: 'TC', max_temp: 100,
  });
  const fxFastLong = c.buildPlannedProfileModel({
    mode: 'FIXED_TEMPERATURE', target_temperature: 80, ramp_rate: 15,
    hold_minutes: 30, tolerance: 2, qualification_dwell_s: 30, control_sensor: 'IR', max_temp: 110,
  });
  assert.equal(fxDefault.timeLabel, 'Qualified hold', 'Fixed Temperature must label derived time as Qualified hold');
  assert.ok(fxFastLong.fixed.targetY < fxDefault.fixed.targetY, 'higher target temp moves line upward');
  assert.ok(fxFastLong.fixed.rampW < fxDefault.fixed.rampW, 'faster ramp rate narrows ramp segment');
  assert.ok(fxFastLong.fixed.holdW > fxDefault.fixed.holdW, 'longer hold widens hold segment');
  assert.ok(fxFastLong.fixed.tolHeight > fxDefault.fixed.tolHeight, 'wider tolerance widens band');

  // 3. Natural Plateau: detect/confirm/hold widths + PASSIVE vs REGULATED tail switch
  const plPassive = c.buildPlannedProfileModel({
    mode: 'NATURAL_PLATEAU', window_s: 10, confirmation_s: 30, hold_minutes: 5,
    max_discovery_minutes: 60, post_mode: 'PASSIVE', target_lux: 38000,
    illumination_mode: 'TARGET_LUX', max_temp: 100, control_sensor: 'TC',
  });
  const plReg = c.buildPlannedProfileModel({
    mode: 'NATURAL_PLATEAU', window_s: 30, confirmation_s: 180, hold_minutes: 30,
    max_discovery_minutes: 60, post_mode: 'REGULATED', target_lux: 38000,
    illumination_mode: 'TARGET_LUX', max_temp: 100, control_sensor: 'IR',
  });
  assert.equal(plPassive.timeLabel, 'Upper bound');
  assert.ok(plReg.plateau.detectW > plPassive.plateau.detectW, 'longer detection window widens amber band');
  assert.ok(plReg.plateau.confirmW > plPassive.plateau.confirmW, 'longer confirmation widens blue band');
  assert.ok(plReg.plateau.holdW > plPassive.plateau.holdW, 'longer plateau hold widens emerald band');
  assert.equal(plPassive.plateau.postMode, 'PASSIVE');
  assert.equal(plReg.plateau.postMode, 'REGULATED');
});

test('spring mode carousel synchronizes mode index and keeps non-active panels inert', () => {
  const { c, el } = setupHarness();
  c.switchModeTab('FIXED_TEMPERATURE');
  assert.equal(el('modeCarouselTrack').dataset.modeIndex, '1');
  assert.equal(el('plannedProfileTrack').dataset.modeIndex, '1');
  assert.equal(el('panelFixed').inert, false);
  assert.equal(el('panelFixed').getAttribute('aria-hidden'), 'false');
  assert.equal(el('panelNormal').inert, true);
  assert.equal(el('panelNormal').getAttribute('aria-hidden'), 'true');
  assert.equal(el('panelPlateau').inert, true);
  assert.equal(el('panelPlateau').getAttribute('aria-hidden'), 'true');
  assert.equal(el('timeLabel').textContent, 'Qualified hold');

  c.switchModeTab('NATURAL_PLATEAU');
  assert.equal(el('modeCarouselTrack').dataset.modeIndex, '2');
  assert.equal(el('panelPlateau').inert, false);
  assert.equal(el('panelFixed').inert, true);
  assert.equal(el('timeLabel').textContent, 'Upper bound');

  c.switchModeTab('NORMAL_CYCLIC');
  assert.equal(el('modeCarouselTrack').dataset.modeIndex, '0');
  assert.equal(el('panelNormal').inert, false);
  assert.equal(el('panelPlateau').inert, true);
  assert.equal(el('timeLabel').textContent, 'Planned total');
});

test('steppers, Max Cutoff soft-clamping, MAX_OUTPUT override pill, quick-flip toggles, and mode reset work cleanly', () => {
  const { c, el, radioMax, radioTarget } = setupHarness();

  // Steppers respect bounds & clean steps
  c.stepSetupInput('duration', 1);
  assert.equal(el('duration').value, '75');
  c.stepSetupInput('duration', -1);
  assert.equal(el('duration').value, '60');
  c.stepSetupInput('cycles', 1);
  assert.equal(el('cycles').value, '6');

  // Soft-clamping: stepping Target Temp up stops at maxTemp - 5
  el('maxTemp').value = '70';
  el('targetTemperature').value = '65';
  c.stepSetupInput('targetTemperature', 1);
  assert.equal(Number(el('targetTemperature').value), 65, 'target temperature must stay at least 5 C below Max Cutoff');
  assert.equal(el('safetyCouplingHint').hidden, false, 'soft-clamping displays inline safety hint');

  // Stepping Max Cutoff down soft-clamps Target Temp below maxTemp - 5
  c.stepSetupInput('maxTemp', -1); // 70 -> 65
  assert.equal(Number(el('maxTemp').value), 65);
  assert.equal(Number(el('targetTemperature').value), 60, 'lowering Max Cutoff soft-clamps Target Temp to maxTemp - 5');
  assert.equal(el('safetyCouplingHint').hidden, false);

  // MAX_OUTPUT shows override pill while preserving stored Target Lux
  el('targetLux').value = '42000';
  radioTarget.checked = false;
  radioMax.checked = true;
  c.updateIlluminationFields();
  assert.equal(el('maxOutputOverridePill').hidden, false, 'MAX 100% OUTPUT pill shown when MAX_OUTPUT active');
  assert.equal(el('targetLux').value, '42000', 'stored targetLux value is preserved');
  radioMax.checked = false;
  radioTarget.checked = true;
  c.updateIlluminationFields();
  assert.equal(el('maxOutputOverridePill').hidden, true);
  assert.equal(el('targetLux').value, '42000');

  // Quick-flip toggle flips binary selects cleanly
  c.flipSelectControl('fixedControlSensor');
  assert.equal(el('fixedControlSensor').value, 'IR');
  c.flipSelectControl('postPlateauBehavior');
  assert.equal(el('postPlateauBehavior').value, 'REGULATED');

  // Per-mode Reset restores factory defaults
  c.resetModeDefaults('NORMAL_CYCLIC');
  assert.equal(el('duration').value, '60');
  assert.equal(el('cycles').value, '5');
  assert.equal(el('targetLux').value, '38000');
  assert.equal(el('maxTemp').value, '100');

  c.resetModeDefaults('FIXED_TEMPERATURE');
  assert.equal(el('targetTemperature').value, '60');
  assert.equal(el('rampRate').value, '5');
  assert.equal(el('qualifiedHoldMinutes').value, '10');
  assert.equal(el('fixedControlSensor').value, 'TC');

  c.resetModeDefaults('NATURAL_PLATEAU');
  assert.equal(el('detectionWindow').value, '30');
  assert.equal(el('confirmationDuration').value, '60');
  assert.equal(el('plateauHoldMinutes').value, '10');
  assert.equal(el('postPlateauBehavior').value, 'PASSIVE');
});

test('review confirmation rechecks readiness and run state without rebuilding payload, and timeout reconciles without retrying', async () => {
  const { c, el, requests, setStartHandler, setStatusHandler } = setupHarness();
  await tick();

  // Open review while connected and idle
  c.lastEsp32State = 'connected';
  c.isRunning = false;
  c.openReviewModal();
  const snapBefore = JSON.stringify(c.pendingReviewPayload);
  assert.equal(el('reviewModal').hidden, false);

  // 1. Readiness lost before confirmation -> 0 POSTs, snapshot preserved
  c.lastEsp32State = 'disconnected';
  c.confirmReviewedStart();
  await tick();
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, 'lost readiness must send zero POSTs');
  assert.equal(JSON.stringify(c.pendingReviewPayload), snapBefore, 'payload must not be rebuilt on blocked confirm');
  assert.equal(el('reviewWarning').hidden, false);

  // 2. Intervening run before confirmation -> 0 POSTs
  c.lastEsp32State = 'connected';
  c.isRunning = true;
  c.confirmReviewedStart();
  await tick();
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, 'intervening run must send zero POSTs');
  assert.equal(el('reviewWarning').hidden, false);

  // 3. Server 409 rejection keeps review open and surfaces error in reviewWarning
  c.isRunning = false;
  setStartHandler(async () => ({ ok: false, status: 409, json: async () => ({ detail: 'Device busy' }) }));
  c.confirmReviewedStart();
  await tick(); await tick();
  assert.equal(requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(el('reviewModal').hidden, false, 'rejected start keeps review modal open');
  assert.match(el('reviewWarning').textContent, /Device busy/);
  assert.equal(el('confirmReview').disabled, false);

  // 4. Timeout reconciles via GET /api/current_status and NEVER auto-retries POST
  let statusChecks = 0;
  setStatusHandler(async () => {
    statusChecks += 1;
    return { ok: true, status: 200, json: async () => ({ active_experiment: null, recent_data: [], device: { connected: true, age_seconds: 0.2 } }) };
  });
  setStartHandler(async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  const postsBeforeTimeout = requests.filter(r => r.method === 'POST').length;
  c.confirmReviewedStart();
  await tick(); await tick(); await tick();
  assert.equal(requests.filter(r => r.method === 'POST').length, postsBeforeTimeout + 1, 'timeout must NEVER auto-retry POST');
  assert.equal(statusChecks, 1, 'timeout reconciles status via one read-only GET /api/current_status');
  assert.equal(el('reviewModal').hidden, false);
  assert.equal(el('confirmReview').disabled, false);
});

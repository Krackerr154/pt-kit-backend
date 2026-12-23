const fs = require('fs');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const html = fs.readFileSync(process.env.PTKIT_DASHBOARD_HTML || 'app/static/index.html', 'utf8');
const runDashboard = require('./dashboard_scripts');

function harness(now = () => Date.now()) {
  class ClockDate extends Date { static now() { return now(); } }
  const elements = new Map();
  function el(id='') {
    const queryChild=elLeaf();
    return {id, value: id === 'experimentMode' ? 'NORMAL_CYCLIC' : '', innerText:'', textContent:'', innerHTML:'', hidden:false, disabled:false,
      style:{display:'none'}, className:'', children:[], cells:[elLeaf(),elLeaf(),elLeaf(),elLeaf(),elLeaf()],
      classList:{add(){},remove(){},toggle(){}}, appendChild(c){this.children.push(c);return c}, append(...c){this.children.push(...c)}, replaceChildren(...c){this.children=c},
      querySelector(){return queryChild}, focus(){}, addEventListener(){}, getContext(){return {}}, setAttribute(){}, removeAttribute(){}};
  }
  function elLeaf(){return {innerText:'',textContent:'',innerHTML:'',style:{},className:'',focus(){},getAttribute(){return null},removeAttribute(){},setAttribute(){}}}
  const document = {getElementById(id){if(!elements.has(id)) elements.set(id,el(id)); return elements.get(id)}, querySelector(){return elLeaf()},
    createElement(tag){return el(tag)}, createTextNode(text){return {textContent:text}}, addEventListener(){}};
  class Chart {
    static register() {}
    constructor(_context,config){
      this.data=config.data; this.options=config.options; this.ctx={save(){},restore(){},fillRect(){}};
      this.scales={x:{getPixelForValue:value=>value}}; this.chartArea={top:0,bottom:100};
    }
    update(){} destroy(){} resetZoom(){}
  }
  const fetchQueue=[];
  const context={document,Chart,console,Date:ClockDate,Math,JSON,Number,parseInt,parseFloat,Promise,
    fetch: (...args)=>(args[0]==='/api/get_config'||args[0]==='/api/archive/count'||args[0]==='/api/experiments')?Promise.resolve({ok:true,status:200,json:async()=>args[0]==='/api/experiments'?[]:{}}):(assert.ok(fetchQueue.length,'unexpected fetch '+args[0]),Promise.resolve(fetchQueue.shift())),
    setInterval(){return 1},clearInterval(){},setTimeout(fn){fn();return 1},clearTimeout(){},alert(){}};
  context.window=context;
  vm.createContext(context); runDashboard(html, context);
  return {context,elements,queue(response){fetchQueue.push(response)}, response(ok,status,body){return {ok,status,json:async()=>body}}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('current_status HTTP 500 uses disconnected handling and preserves readings', async()=>{
  const h=harness(), c=h.context;
  c.document.getElementById('valIR').innerText='41.0 °C'; c.document.getElementById('valTC').innerText='40.0 °C';
  h.queue(h.response(false,500,{active_experiment:{status:'WAITING',id:9},recent_data:[{ir_temp:99,tc_temp:99,current_lux:9,total_time:9,state_code:2,cycle_num:1}]}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('connStatus').textContent,'ESP32 disconnected');
  assert.equal(h.elements.get('valIR').innerText,'41.0 °C'); assert.equal(h.elements.get('valTC').innerText,'40.0 °C');
  assert.notEqual(h.elements.get('connStatus').textContent,'ESP32 connected');
});

test('real updateStatus completes an active run when the backend has already cleared active_experiment', async()=>{
  const h=harness(), c=h.context;
  c.currentExpId=91; c.activeMode='FIXED_TEMPERATURE'; c.setUIState('RUNNING');
  h.queue(h.response(true,200,{active_experiment:null,recent_data:[{
    ir_temp:42,tc_temp:41,current_lux:900,total_time:120,state_code:5,cycle_num:3,temp_setpoint:40
  }]}));
  c.updateStatus(); await tick(); await tick();

  assert.equal(c.terminalUiState,'DONE');
  assert.equal(c.isRunning,false);
  assert.equal(h.elements.get('statusBadge').innerText,'COMPLETED');
  assert.equal(h.elements.get('setupForm').style.display,'none','setup must not reopen after completion');
  assert.equal(h.elements.get('finishedPanel').style.display,'block','terminal result actions must be exposed');
  assert.equal(h.elements.get('downloadLink').href,'/api/export/91','completed run retains its export authority');
  assert.match(h.elements.get('cycleInfo').innerText,/Cycle: 3 \| Phase: DONE/);
  assert.match(h.elements.get('modeProgress').textContent,/Mode: FIXED TEMPERATURE.*Phase: DONE/,'terminal summary retains the completed run mode');
  assert.match(h.elements.get('phaseStepper').innerHTML,/Current: Complete/);
  assert.match(html,/id="finishedPanel"[^]*?id="downloadLink"[^]*?NEW EXPERIMENT/,'finished result exposes export and new-run actions');
});

test('DONE keeps the open calibration wizard in sync through disconnect, empty buffer and recovery', async () => {
  const h = harness(), c = h.context;
  const el = id => c.document.getElementById(id);
  const sample = {ir_temp:42,tc_temp:41,current_lux:900,total_time:120,state_code:5,cycle_num:3};
  const requests = [], fetch = c.fetch;
  c.fetch = (...args) => { requests.push(args[0]); return fetch(...args); };
  c.setInterval = () => assert.fail('the wizard must share the dashboard poll');
  el('calWizardModal').hidden = true;
  c.currentExpId = 91;
  c.setUIState('RUNNING');
  async function poll(age, connected, rows = [sample], ok = true) {
    h.queue(h.response(ok, ok ? 200 : 503, {active_experiment:null,
      device:{connected,age_seconds:age}, recent_data:rows}));
    c.updateStatus(); await tick();
    assert.equal(c.terminalUiState, 'DONE');
    assert.equal(c.isWaitingReset, true);
    assert.equal(el('downloadLink').href, '/api/export/91');
    assert.deepEqual(requests.splice(0), ['/api/current_status']);
  }
  function check(state, lux = '--') {
    const ready = state === 'connected';
    assert.equal(el('connStatus').textContent, 'ESP32 ' + state);
    assert.equal(el('calWizNext').disabled, !ready, 'Next must agree with the header: ' + state);
    assert.match(el('calPrepStatus').textContent, ready ? /^Instrument connected/ : /^Waiting for ESP32/);
    for (const id of ['calWizLux','calWizLuxRef']) assert.equal(el(id).innerHTML, lux + ' <small>lx</small>');
    if (!ready) { c.calWizardNext(); assert.equal(c.calWizardState.step, 'prepare'); }
  }
  await poll(0, true);
  c.openCalWizard();
  assert.equal(el('calWizardModal').hidden, false);
  check('connected', '900');
  await poll(12, false); check('disconnected');
  await poll(4, true); check('stale');
  await poll(0, true, [{...sample,current_lux:0}]); check('connected', '0');
  await poll(0, true, []); check('disconnected');
  await poll(0, true, [sample], false); check('disconnected');
  await poll(0, true); check('connected', '900');
  c.calWizardNext();
  assert.equal(c.calWizardState.step, 'zero');
  assert.deepEqual(requests, []);
});

test('real updateStatus keeps abort cycle and mode summary authoritative over cached idle telemetry', async()=>{
  const h=harness(), c=h.context;
  c.currentExpId=92; c.activeMode='FIXED_TEMPERATURE'; c.setUIState('RUNNING');
  h.queue(h.response(true,200,{active_experiment:{id:92,status:'WAITING',mode:'FIXED_TEMPERATURE',target_temperature:40},recent_data:[{
    ir_temp:47,tc_temp:46,current_lux:850,total_time:32,state_code:15,cycle_num:2,temp_setpoint:40
  }]}));
  c.updateStatus(); await tick(); await tick();

  assert.equal(c.terminalUiState,'ABORTED');
  const terminalCycle=h.elements.get('cycleInfo').innerText;
  const terminalMode=h.elements.get('modeProgress').textContent;
  assert.match(terminalCycle,/Cycle: 2 \| Phase: ABORTED/);
  assert.match(terminalMode,/Mode: FIXED TEMPERATURE.*Phase: ABORTED/);

  h.queue(h.response(true,200,{active_experiment:null,recent_data:[{
    ir_temp:30,tc_temp:29,current_lux:0,total_time:0,state_code:0,cycle_num:0,temp_setpoint:0
  }]}));
  c.updateStatus(); await tick(); await tick();

  assert.equal(c.terminalUiState,'ABORTED');
  assert.equal(h.elements.get('cycleInfo').innerText,terminalCycle);
  assert.equal(h.elements.get('modeProgress').textContent,terminalMode);
  assert.doesNotMatch(h.elements.get('cycleInfo').innerText,/Phase: IDLE/);
  assert.doesNotMatch(h.elements.get('modeProgress').textContent,/Phase: IDLE/);
});

test('terminal result survives cached telemetry and state 15 abort is idempotent', async()=>{
  const h=harness(), c=h.context; c.setUIState('ABORTED');
  const title=h.elements.get('finishedPanel').querySelector('div'); // fake returns stable only through state assertions below
  h.queue(h.response(true,200,{active_experiment:null,recent_data:[{ir_temp:41,tc_temp:40,current_lux:900,total_time:12,state_code:2,cycle_num:1}]}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('statusBadge').innerText,'ABORTED');
  assert.equal(h.elements.get('finishedPanel').style.display,'block');
  c.resetUI(); c.setUIState('DONE');
  h.queue(h.response(true,200,{active_experiment:null,recent_data:[{ir_temp:42,tc_temp:41,current_lux:901,total_time:13,state_code:15,cycle_num:1}]}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('statusBadge').innerText,'COMPLETED','later abort telemetry must not replace FINISHED');
  h.queue(h.response(true,200,{active_experiment:null,recent_data:[{ir_temp:42,tc_temp:41,current_lux:901,total_time:13,state_code:15,cycle_num:1}]}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('statusBadge').innerText,'COMPLETED','state 15 must not oscillate terminal result');
});

test('stop failure remains RUNNING; success aborts and exposes export', async()=>{
  const h=harness(), c=h.context; c.currentExpId=77; c.setUIState('RUNNING');
  h.queue(h.response(false,500,{detail:'relay failure'})); c.stopExperiment(); await tick(); await tick();
  assert.equal(c.isRunning,true); assert.equal(h.elements.get('statusBadge').innerText,'RUNNING');
  assert.equal(h.elements.get('finishedPanel').style.display,'none','failure must not imply lamp off/result');
  h.queue(h.response(true,200,{status:'stopped'})); c.stopExperiment(); await tick(); await tick();
  assert.equal(c.isRunning,false); assert.equal(h.elements.get('statusBadge').innerText,'ABORTED');
  assert.equal(h.elements.get('downloadLink').href,'/api/export/77');
});

test('terminal clears only on reset or accepted new start', async()=>{
  const h=harness(), c=h.context; c.setUIState('ABORTED'); c.setUIState('RUNNING');
  assert.equal(h.elements.get('statusBadge').innerText,'ABORTED','generic RUNNING cannot clear terminal');
  c.resetUI(); assert.equal(h.elements.get('statusBadge').innerText,'IDLE');
});

test('cached telemetry is disconnected from the first poll on every page load', async()=>{
  for (let reload=0; reload<2; reload++) {
    const h=harness(), c=h.context;
    h.queue(h.response(true,200,{
      active_experiment:null,
      device:{connected:false,last_seen_at:1794480803,age_seconds:2160000},
      recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]
    }));
    c.updateStatus(); await tick(); await tick();
    assert.equal(h.elements.get('connStatus').textContent,'ESP32 disconnected','old server telemetry must never become connected on reload');
    assert.equal(h.elements.get('reviewStartBtn').disabled,true);
    assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
    assert.match(h.elements.get('healthIR').textContent,/Offline.*2160000s ago/);
    assert.match(h.elements.get('sampleFreshness').textContent,/2160000s ago/);
    assert.match(h.elements.get('phaseReady').textContent,/NOT READY/);
  }
});

test('server disconnect flag overrides a numerically fresh sample age', async()=>{
  const h=harness(), c=h.context;
  h.queue(h.response(true,200,{
    active_experiment:null,
    device:{connected:false,last_seen_at:1794480803,age_seconds:0.1},
    recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]
  }));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('connStatus').textContent,'ESP32 disconnected');
  assert.equal(h.elements.get('reviewStartBtn').disabled,true);
  assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
  assert.notEqual(h.elements.get('healthIR').textContent,'Live');
  assert.equal(h.elements.get('backendStatus').textContent,'Backend online','device disconnection is not a backend outage');
});

test('missing or malformed server age stays locked and never reads zero seconds old', async()=>{
  for (const age of [undefined,null,-1,NaN,Infinity,'0']) {
    const h=harness(), c=h.context;
    h.queue(h.response(true,200,{
      active_experiment:null,
      device:{connected:true,last_seen_at:1794480803,age_seconds:age},
      recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]
    }));
    c.updateStatus(); await tick(); await tick();
    assert.equal(h.elements.get('reviewStartBtn').disabled,true);
    assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
    assert.equal(h.elements.get('connStatus').textContent,'ESP32 disconnected');
    assert.equal(h.elements.get('sampleFreshness').textContent,'Sample: unknown','an unknown age is not a fresh sample');
    assert.notEqual(h.elements.get('healthIR').textContent,'Live');
  }
});

test('identical values stay live when the server continues receiving fresh packets', async()=>{
  let now=2000000;
  const h=harness(()=>now), c=h.context;
  const sample={ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0};
  for (const elapsed of [0,5000,15000]) {
    now=2000000+elapsed;
    h.queue(h.response(true,200,{active_experiment:null,device:{connected:true,last_seen_at:1,age_seconds:0.25},recent_data:[sample]}));
    c.updateStatus(); await tick(); await tick();
    assert.equal(h.elements.get('connStatus').textContent,'ESP32 connected');
    assert.equal(h.elements.get('healthIR').textContent,'Live');
    assert.equal(h.elements.get('sampleFreshness').textContent,'Sample: 0s ago');
    assert.equal(h.elements.get('reviewStartBtn').disabled,false);
    assert.equal(h.elements.get('mobileReviewBtn').disabled,false);
  }
});

test('fresh, stale, disconnected and recovered telemetry share one readiness decision', async()=>{
  const h=harness(), c=h.context;
  for (const [age,connected,state,locked] of [[0.2,true,'connected',false],[5,true,'stale',true],[12,false,'disconnected',true],[0.3,true,'connected',false]]) {
    h.queue(h.response(true,200,{active_experiment:null,device:{connected,last_seen_at:1,age_seconds:age},recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]}));
    c.updateStatus(); await tick(); await tick();
    assert.equal(c.lastEsp32State,state);
    assert.equal(h.elements.get('reviewStartBtn').disabled,locked);
    assert.equal(h.elements.get('mobileReviewBtn').disabled,locked);
    assert.equal(h.elements.get('backendStatus').textContent,'Backend online');
    assert.match(h.elements.get('sampleFreshness').textContent,new RegExp(Math.floor(age)+'s ago'));
  }
});

test('backend failure preserves server-based sample age while locking both review actions', async()=>{
  let now=2000000;
  const h=harness(()=>now), c=h.context;
  h.queue(h.response(true,200,{active_experiment:null,device:{connected:false,last_seen_at:1,age_seconds:120},recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]}));
  c.updateStatus(); await tick(); await tick();
  now+=5000;
  h.queue(h.response(false,503,{}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('backendStatus').textContent,'Backend offline');
  assert.equal(h.elements.get('sampleFreshness').textContent,'Sample: 125s ago');
  assert.equal(h.elements.get('reviewStartBtn').disabled,true);
  assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
});

test('missing device metadata and invalid connected flags fail closed', async()=>{
  for (const device of [undefined,null,{}, {connected:'true',age_seconds:0},{connected:1,age_seconds:0},{age_seconds:0}]) {
    const h=harness(), c=h.context;
    h.queue(h.response(true,200,{active_experiment:null,device,recent_data:[{ir_temp:21.3,tc_temp:23.3,current_lux:6,total_time:0,state_code:0,cycle_num:0}]}));
    c.updateStatus(); await tick(); await tick();
    assert.equal(h.elements.get('reviewStartBtn').disabled,true);
    assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
    assert.notEqual(h.elements.get('healthIR').textContent,'Live');
  }
});

test('an empty telemetry buffer remains locked even with a connected device envelope', async()=>{
  const h=harness(), c=h.context;
  h.queue(h.response(true,200,{active_experiment:null,device:{connected:true,last_seen_at:1,age_seconds:0},recent_data:[]}));
  c.updateStatus(); await tick(); await tick();
  assert.equal(h.elements.get('reviewStartBtn').disabled,true);
  assert.equal(h.elements.get('mobileReviewBtn').disabled,true);
  assert.equal(h.elements.get('sampleFreshness').textContent,'Sample: waiting');
});

test('heating captions track the fit, telemetry loss and recovery without new points', async () => {
  const h = harness(), c = h.context;
  const samples = [0, 1, 2].map(t => ({ total_time:t, state_code:2, cycle_num:1,
    ir_temp:24 + t/2, tc_temp:23 + t/4, current_lux:1200 }));
  const captions = () => ['IR', 'TC'].map(ch => c.document.getElementById('healthRate' + ch).textContent);
  const values = () => ['IR', 'TC'].map(ch => c.document.getElementById('rate' + ch).innerHTML);
  async function poll(rows, age = 0, connected = true, ok = true) {
    h.queue(h.response(ok, ok ? 200 : 503, {active_experiment:{id:54,status:'WAITING',mode:'NORMAL_CYCLIC'},
      device:{age_seconds:age, connected}, recent_data:rows}));
    c.updateStatus(); await tick();
    assert.equal(c.isRunning, true);
    assert.equal(h.elements.get('backendStatus').textContent, ok ? 'Backend online' : 'Backend offline');
  }
  await poll([]);
  assert.deepEqual(captions(), ['Waiting for data', 'Waiting for data']);
  await poll(samples.slice(0, 2));
  assert.deepEqual(captions(), ['Gathering samples', 'Gathering samples']);
  await poll(samples);
  const live = values();
  assert.match(live[0], /^0\.500 .*R²=1\.000/);
  assert.match(live[1], /^0\.250 .*R²=1\.000/);
  assert.deepEqual(captions(), ['Live heating fit', 'Live heating fit']);
  for (const [age, connected, ok, label] of [[4,true,true,'Stale'], [10,true,true,'Offline'],
    [0,false,true,'Offline'], [null,true,true,'Offline'], [0,true,false,'Offline'], [0,true,true,'Live heating fit']]) {
    await poll(samples, age, connected, ok);
    assert.deepEqual(captions(), [label, label]);
    assert.deepEqual(values(), live);
    assert.equal(c.liveHeatingBufferIR.length, 3);
    assert.equal(c.liveHeatingBufferTC.length, 3);
  }
  await poll(samples.slice(0, 2));
  assert.deepEqual(captions(), ['Last heating fit', 'Last heating fit']);
  await poll([{...samples[2], tc_temp:24}]);
  assert.deepEqual(captions(), ['Live heating fit', 'Last heating fit']);
  assert.deepEqual(values(), live);
  await poll([{...samples[2], total_time:3, state_code:3}]);
  assert.deepEqual(captions(), ['Outside heating', 'Outside heating']);
  for (const value of values()) assert.match(value, /^— /);
  c.resetUI();
  assert.deepEqual(captions(), ['Unavailable while idle', 'Unavailable while idle']);
});

test('a failed Stop returns to the last real fit without waiting for another poll', async () => {
  const h = harness(), c = h.context;
  const samples = [0, 1, 2].map(t => ({total_time:t, state_code:2, cycle_num:1,
    ir_temp:24 + t/2, tc_temp:23 + t/4, current_lux:1200}));
  h.queue(h.response(true, 200, {active_experiment:{id:54,status:'WAITING',mode:'NORMAL_CYCLIC'},
    device:{age_seconds:0, connected:true}, recent_data:samples}));
  c.updateStatus(); await tick();
  const labels = () => ['IR','TC'].map(ch => h.elements.get('healthRate' + ch).textContent);
  const live = labels();
  assert.deepEqual(live, ['Live heating fit', 'Live heating fit']);
  h.queue(h.response(false, 500, {detail:'rejected'}));
  c.stopExperiment();
  assert.deepEqual(labels(), ['Stopping', 'Stopping']);
  await tick(); await tick();
  assert.equal(c.isRunning, true);
  assert.deepEqual(labels(), live);
});

test('only the affected channel flags an invalid input retained in the current fit', async () => {
  const h = harness(), c = h.context;
  async function sample(t, ir, tc, state = 2) {
    h.queue(h.response(true, 200, {active_experiment:{id:54,status:'WAITING',mode:'NORMAL_CYCLIC'},
      device:{age_seconds:0, connected:true}, recent_data:[{total_time:t, state_code:state, cycle_num:1,
        ir_temp:ir, tc_temp:tc, current_lux:1200}]}));
    c.updateStatus(); await tick();
    assert.equal(h.elements.get('backendStatus').textContent, 'Backend online');
    return ['IR','TC'].map(ch => h.elements.get('healthRate' + ch).textContent);
  }
  await sample(0,24,23); await sample(1,24.5,23.25);
  assert.deepEqual(await sample(2,null,23.5), ['Invalid reading', 'Live heating fit']);
  assert.deepEqual(await sample(3,25.5,23.75), ['Invalid fit input', 'Live heating fit']);
  assert.deepEqual(await sample(4,26,24,3), ['Outside heating', 'Outside heating']);
  await sample(5,24,23); await sample(6,24.5,23.25);
  assert.deepEqual(await sample(7,25,23.5), ['Live heating fit', 'Live heating fit']);
  assert.deepEqual(await sample(8,25.5,''), ['Live heating fit', 'Invalid reading']);
  assert.deepEqual(await sample(9,26,24), ['Live heating fit', 'Invalid fit input']);
});

// Security/contract checks retained alongside the real-script harness.
test('stop response validation and safe log rendering',()=>{
  const h=harness(), c=h.context;
  assert.doesNotThrow(()=>c.validateStopResponse({ok:true,status:200},{status:'stopped'}));
  assert.throws(()=>c.validateStopResponse({ok:false,status:500},{status:'stopped'}));
  const logFn=html.match(/function log\([^]*?\n\}/)[0]; assert.ok(!/innerHTML/.test(logFn)&&/textContent/.test(logFn));
});

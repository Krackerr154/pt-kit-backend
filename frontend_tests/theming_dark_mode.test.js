const fs = require('node:fs'), assert = require('node:assert/strict'), vm = require('node:vm');
const read = f => fs.readFileSync(`app/static/${f}`, 'utf8');
const html = read('index.html'), css = read('pt-shell.css'), tokens = read('pt-tokens.css');
const [light, dark] = tokens.split(':root[data-theme="dark"]');
for (const role of ['ink','ink-secondary','ink-muted','surface','inset','canvas','border-hairline','action-primary-bg','ch-lux','ch-setpoint']) {
    const pattern = new RegExp(`--pt-${role}: (#[A-F0-9]{6});`);
    const a = light.match(pattern), b = dark.match(pattern);
    assert(a && b, 'both themes supply '+role);
    assert.notEqual(a[1], b[1], 'paired role changes: '+role);
}
for (const name of ['ink','muted','line','surface','surface-soft','navy']) {
    assert.match(css,new RegExp(`--${name}: var\\(--pt-`));
}
for (const sel of ['.modal', '.chart-overlay','.mode-summary','table.cycle-table th','select','input','.utilities-menu']) {
    assert((html+css).includes(sel), 'retained themed surface '+sel);
}
// Use the actual pre-paint module, with no Chart and a real click listener.
for (const saved of [null,'light','dark']) {
    const storage={v:saved};
    let init,click;
    const attrs=()=>({setAttribute(k,v){this[k]=v;},getAttribute(k){return this[k];}});
    const root=attrs(), btn={...attrs(),addEventListener(k,f){assert.equal(k,'click');click=f;}};
    const ctx={localStorage:{getItem:k=>storage.v,setItem:(k,v)=>{storage.v=v;}},
        matchMedia:q=>({matches:q.includes('dark')}),
        document:{documentElement:root,getElementById:id=>id==='themeToggle'?btn:null,
            addEventListener(k,f){if(k==='DOMContentLoaded')init=f;}}};
    ctx.window=ctx;
    vm.runInNewContext(read('pt-shell.js'),ctx);
    const first=saved||'dark', next=first==='dark'?'light':'dark';
    assert.equal(root['data-theme'], first, 'stored beats OS before DOM ready');
    init();
    assert.equal(storage.v,saved,'initialization never writes preference');
    assert.equal(btn['aria-label'],`Switch to ${next} mode`);
    click();
    assert.equal(storage.v,next);
    assert.equal(root['data-theme'], next);
    assert.equal(btn['aria-pressed'],String(next==='dark'));
    assert.equal(btn['aria-label'],`Switch to ${first} mode`);
}
for (const [page, ids] of [['index.html',['chart','luxChart']],['history.html',['chartInstance']],['calibration.html',['chart']]]) {
    const text=read(page);
    for(const id of ids) assert.ok(text.includes(`PTShell.paint(${id})`),`${page} paints ${id} at creation`);
    assert.doesNotMatch(text,/borderColor:\s*['"](?:#|rgba)/,'series use channel metadata, not local palettes');
}
assert.match(read('archive-advanced.js'), /ptSample:/);
console.log('Theming & dark mode: PASS');

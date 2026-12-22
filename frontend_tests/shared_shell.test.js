const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(`app/static/${name}`, 'utf8');
const routes = ['index.html', 'history.html', 'calibration.html'];

test('all three pages resolve ptkit-theme synchronously before styles, vendors and body', () => {
    for (const file of routes) {
        const html = read(file);
        const at = html.indexOf('<script src="/static/pt-shell.js"></script>');
        assert.ok(at > 0 && at === html.indexOf('<script'), `${file}: shared parser-blocking boot`);
        for (const tag of ['<style>', '/static/pt-tokens.css', '/static/pt-shell.css', '<body']) {
            assert.ok(html.indexOf(tag) > at, `${file}: ${tag} follows boot`);
        }
        assert.equal(html.match(/pt-shell\.js/g).length, 1);
    }
});

test('explicit theme wins; denied storage uses system, then light; toggles remain usable', () => {
    for (const [saved, system, initial] of [['light', true, 'light'], ['dark', false, 'dark'],
        ['bad', true, 'dark'], [null, false, 'light'], ['denied', true, 'dark'], ['denied', null, 'light']]) {
        const attrs = {}, writes = [];
        const root = {setAttribute(k,v) { attrs[k]=v; }, getAttribute(k) { return attrs[k]; }};
        const context = {document:{documentElement:root, addEventListener(){}, getElementById(){return null;}},
            localStorage:{ getItem(key){ assert.equal(key, 'ptkit-theme'); if (saved==='denied') throw Error('denied'); return saved; },
                setItem(key,value){ if (saved==='denied') throw Error('denied'); writes.push([key,value]); } }};
        if (system !== null) context.matchMedia = () => ({matches:system});
        context.window = context;
        vm.runInNewContext(read('pt-shell.js'), context);
        assert.equal(attrs['data-theme'], initial);
        assert.deepEqual(writes, []);
        context.PTShell.toggle();
        const other = initial === 'dark' ? 'light' : 'dark';
        assert.equal(attrs['data-theme'], other);
        assert.deepEqual(writes, saved === 'denied' ? [] : [['ptkit-theme', other]]);
    }
});

test('real navigation, unique active page, accessible switch and real state sources', () => {
    const hrefs = ['/', '/history', '/static/calibration.html'];
    routes.forEach((file, i) => {
        const html = read(file);
        const header = html.match(/<header\b[^]*?<\/header>/)?.[0] || '';
        const nav = header.match(/<nav\b[^]*?<\/nav>/)?.[0] || '';
        const links = [...nav.matchAll(/<a\b([^>]+)>/g)].map(m => m[1]);
        assert.deepEqual(links.map(a => a.match(/href="([^"]+)"/)[1]), hrefs, file);
        assert.deepEqual(links.map(a => a.includes('aria-current="page"')), hrefs.map((_, n) => i === n));
        assert.doesNotMatch(nav, /onclick|aria-disabled/);
        assert.match(header, /id="themeToggle"[^>]*aria-label="Switch to dark mode"/);
        assert.match(header, /id="archiveCount"[^>]*hidden/);
        assert.doesNotMatch(header, /Backend online|ESP32 connected/);
        assert.equal((html.match(/id="themeToggle"/g)||[]).length, 1);
        assert.equal((html.match(/setInterval\(updateStatus, 1000\)/g)||[]).length, i === 0 ? 1 : 0);
    });
    assert.doesNotMatch(read('pt-shell.js'), /setInterval\(|fetch\(/);
    assert.doesNotMatch(read('history.html'), /\/api\/current_status/);
});

test('status presentations do not depend on emoji glyphs or hard-coded online states', () => {
    for (const file of [...routes, 'archive-advanced.js', 'pt-shell.js']) {
        const found = read(file).match(/[\p{Extended_Pictographic}\uFE0F]/gu);
        assert.equal(found, null, `${file}: ${found?.join(' ')}`);
    }
    const html = read('index.html');
    assert.match(html, /box\.setAttribute\('data-status',\s*status\.state\)/);
    assert.match(html, /renderHealth\(null,null,null\)/);
    assert.match(html, /content\.hidden=!!isMobileSetup\(\)&&!expanded/);
});

test('archive count and calibration header do not turn missing data into ready telemetry', () => {
    const els = {};
    const context = {document:{documentElement:{setAttribute(){}}, addEventListener(){},
        getElementById(id){return els[id] ||= {setAttribute(k,v){this[k]=v;}};}}};
    context.window=context;
    vm.runInNewContext(read('pt-shell.js'), context);
    for (const n of [null, -1, 1.5, true, 'bad', 0, 12]) {
        context.PTShell.archiveCount(n);
        assert.equal(els.archiveCount.hidden, n !== 12);
        assert.equal(els.archiveCount.textContent, n === 12 ? '12' : '');
        assert.equal(els.archiveCountMenu.hidden, els.archiveCount.hidden);
    }
    for (const [age, connected, expected] of [[0,true,'connected'],[4,true,'stale'],[10,true,'disconnected'],
        [0,false,'disconnected'],[null,true,'unknown'],['0',true,'unknown'],[-1,true,'unknown'],[0,1,'unknown']]) {
        context.PTShell.calibrationStatus({recent_data:[{current_lux:0}],device:{connected,age_seconds:age}});
        assert.equal(els.connStatus.textContent, 'ESP32 ' + expected);
        assert.equal(els.connStatus['data-status'], expected);
    }
    context.PTShell.calibrationStatus({recent_data:[],device:{connected:true,age_seconds:0}});
    assert.equal(els.connStatus.textContent,'ESP32 unknown');
    context.PTShell.calibrationStatus(null);
    assert.equal(els.backendStatus.textContent,'Backend offline');
    assert.equal(els.connStatus.textContent,'ESP32 unknown');
});

test('calibration status expires between steps, ignores old responses and accepts slow ordered reads', async () => {
    const els = {}, requests = [];
    const context = {document:{documentElement:{setAttribute(){}}, addEventListener(){},
        getElementById(id){return els[id] ||= {setAttribute(k,v){this[k]=v;},classList:{add(){},remove(){},toggle(){}},style:{}};},
        querySelectorAll(){return [];}},
        fetch(url){assert.equal(url,'/api/current_status');return new Promise(done=>requests.push(done));},
        setTimeout,clearTimeout,AbortController,AbortSignal};
    context.window=context;
    vm.createContext(context);
    vm.runInContext(read('pt-shell.js'), context);
    const page = read('calibration.html').split('<script>').at(-1).split('</script>')[0];
    vm.runInContext(page.slice(0,page.indexOf("fetch('/api/archive/count')")),context);
    const respond = (i,value) => requests[i]({ok:true,json:async()=>({recent_data:[{current_lux:value}],device:{connected:true,age_seconds:0}})});
    const a=context.refreshLux(false);
    respond(0,0); await a;
    assert.match(els.luxVal.innerHTML, /^0 /);
    const late=context.refreshLux(false);
    context.onBareDone(7);
    assert.equal(els.connStatus.textContent,'ESP32 unknown','do not show a live connection when polling pauses');
    assert.equal(els.backendStatus.textContent,'Backend unknown');
    assert.equal(els.sampleFreshness.textContent,'Sample: waiting');
    respond(1,600); await late;
    assert.equal(els.connStatus.textContent,'ESP32 unknown');
    context.currentPhase='tape';
    const b=context.refreshLux(false), c=context.refreshLux(false);
    respond(2,7); await b;
    assert.match(els.luxVal.innerHTML,/^7 /,'a later pending request must not starve successful polls');
    const d=context.refreshLux(false);
    respond(4,9); await d; respond(3,8); await c;
    assert.match(els.luxVal.innerHTML,/^9 /,'delayed older responses cannot roll back the display');
    const empty=context.refreshLux(false);respond(5,null);await empty;
    assert.match(els.luxVal.innerHTML,/^-- /,'missing lux must not retain a live number');
    context.onTapeDone(8,1.5);
    assert.equal(els.connStatus.textContent,'ESP32 unknown');
});

test('repaint updates every channel, grid, legend and tooltip in place without touching a zoomed domain', () => {
    const values = { 'pt-ink':'#0F172A','pt-surface':'#FFFFFF','pt-ink-secondary':'#334155','pt-grid':'#D5DDE6',
        'pt-ch-ir':'#0369A1','pt-ch-tc':'#C2410C','pt-ch-lux':'#92400E','pt-ch-setpoint':'#6D28D9' };
    const root = {setAttribute(k,v){this[k]=v;},getAttribute(k){return this[k];}};
    const context = {document:{documentElement:root,addEventListener(){},getElementById(){return null;}},
        getComputedStyle:()=>({getPropertyValue:k=>values[k.slice(2)]||''})};
    context.window = context;
    vm.runInNewContext(read('pt-shell.js'), context);
    const points = [{x:2,y:3}];
    const datasets = ['ir','tc','lux','setpoint'].map(ptChannel=>({ptChannel,data:points}));
    datasets[1].hidden = true;
    const x = {min:1,max:4};
    const chart = {data:{datasets},options:{scales:{x,y:{}},plugins:{legend:{labels:{filter:()=>true}}}},
        update(mode){assert.equal(mode,'none');}};
    context.Chart = {instances:{a:chart}};
    context.PTShell.paint(chart);
    assert.deepEqual(datasets.map(d=>d.borderColor),['#0369A1','#C2410C','#92400E','#6D28D9']);
    assert.equal(x.grid.color,values['pt-grid']);
    assert.equal(x.ticks.color,values['pt-ink-secondary']);
    assert.equal(chart.options.plugins.tooltip.bodyColor,values['pt-surface']);
    Object.assign(values,{'pt-ink':'#F1F5F9','pt-surface':'#131B26','pt-ink-secondary':'#CBD5E1','pt-ch-ir':'#38BDF8','pt-grid':'#334155'});
    context.PTShell.toggle();
    assert.equal(x.grid.color,values['pt-grid']);
    assert.equal(x.ticks.color,values['pt-ink-secondary']);
    assert.equal(chart.options.plugins.legend.labels.color,values['pt-ink-secondary']);
    assert.equal(chart.options.plugins.legend.labels.filter(),true);
    assert.equal(chart.options.plugins.tooltip.bodyColor,values['pt-surface']);
    assert.equal(datasets[0].borderColor,'#38BDF8');
    assert.equal(datasets[1].hidden,true);
    assert.equal(datasets[0].data,points);
    assert.deepEqual([x.min,x.max],[1,4]);
});

test('archive comparisons distinguish repeated colors in the traces and legend across theme changes', () => {
    const [light, dark] = read('pt-tokens.css').split(':root[data-theme="dark"]');
    const palette = css => Object.fromEntries([...css.matchAll(/(--pt-[\w-]+):\s*(#[\da-f]{6});/gi)]
        .map(([,key,value]) => [key,value]));
    const colors = {light:palette(light), dark:palette(dark)};
    const root = {setAttribute(k,v){this[k]=v;}, getAttribute(k){return this[k];}};
    const context = {document:{documentElement:root,addEventListener(){},getElementById(){return null;}},
        getComputedStyle:() => ({getPropertyValue:k => colors[root['data-theme']][k] || ''})};
    context.window = context;
    vm.runInNewContext(read('pt-shell.js'), context);
    const datasets = Array.from({length:24}, (_,ptSample) => ({ptSample, pointRadius:0,
        label:`Fixture ${ptSample}`, data:[{x:0,y:ptSample},{x:1,y:ptSample+1}]}));
    const chart = {data:{datasets}, options:{}, update(mode){assert.equal(mode,'none');}};
    context.Chart = {instances:{comparison:chart}};
    const samples = datasets.map(d => d.data);
    const styles = () => datasets.map(d => JSON.stringify([d.borderColor, d.borderDash]));
    context.PTShell.paint(chart);
    const original = styles();
    for (const theme of ['light','dark','light']) {
        if (root['data-theme'] !== theme) context.PTShell.toggle();
        assert.equal(root['data-theme'], theme);
        const current = styles();
        assert.equal(new Set(current.slice(0,7)).size, 7, 'the seventh trace must not duplicate the first');
        assert.equal(new Set(current).size, datasets.length, 'later palette passes must remain distinct');
        datasets.forEach((d,i) => {
            assert.equal(d.data, samples[i]);
            assert.equal(d.pointRadius, 0);
            assert.ok(Object.values(colors[theme]).includes(d.borderColor));
            assert.deepEqual([...d.borderDash], JSON.parse(original[i])[1]);
            assert.equal(current[i] === original[i], theme === 'light');
            if (d.borderDash.length) assert.notEqual(d.backgroundColor, d.borderColor,
                'an opaque legend fill must not mask the dash gaps');
        });
    }
});

test('both surface modes reach existing content, generated controls and calibration text', () => {
    for (const name of ['history.html', 'calibration.html', 'archive-advanced.js']) {
        const html=read(name);
        assert.doesNotMatch(html, /(?:background|color):\s*(?:white\b|#[a-f\d]{3,6}\b)/i);
        if (name.endsWith('html')) assert.match(html, /<meta charset="UTF-8">/);
    }
    assert.match(read('index.html'), /\.c-ir\s*\{\s*color:var\(--pt-ch-ir\)/);
    assert.match(read('index.html'), /\.c-tc\s*\{\s*color:var\(--pt-ch-tc\)/);
    assert.match(read('pt-shell.css'), /::placeholder/);
    assert.match(read('pt-shell.css'), /::view-transition-new\(root\)/);
    assert.match(read('pt-shell.css'), /pt-wipe-to-light/);
});

test('circular theme reveal expands from themeToggle, retracts to light, and respects reduced motion', async () => {
    const classes = new Set();
    const attrs = {};
    const anims = [];
    const root = {
        setAttribute(k, v) { attrs[k] = v; },
        getAttribute(k) { return attrs[k]; },
        classList: {
            toggle(c, force) { force ? classes.add(c) : classes.delete(c); },
            remove(c) { classes.delete(c); },
            contains(c) { return classes.has(c); },
        },
        animate(frames, opts) { anims.push({ frames, opts }); },
    };
    const btn = {
        setAttribute() {},
        getBoundingClientRect() { return { left: 334, top: 4, width: 44, height: 40 }; },
    };
    let reduced = false;
    let vtCalls = 0;
    let finishCur = null;
    const context = {
        innerWidth: 390,
        innerHeight: 844,
        matchMedia: q => ({ matches: q.includes('reduced-motion') ? reduced : false }),
        localStorage: { getItem: () => 'light', setItem() {} },
        document: {
            documentElement: root,
            addEventListener() {},
            getElementById: id => id === 'themeToggle' ? btn : null,
            startViewTransition(cb) {
                vtCalls += 1;
                cb();
                const ready = Promise.resolve();
                const finished = new Promise(resolve => { finishCur = resolve; });
                return { ready, finished, skipTransition() { finishCur?.(); } };
            },
        },
    };
    context.window = context;
    vm.runInNewContext(read('pt-shell.js'), context);
    assert.equal(attrs['data-theme'], 'light');

    // 1. Light -> Dark expands circle(0 -> R) on ::view-transition-new(root) from button center (356, 24)
    context.PTShell.toggle();
    assert.equal(attrs['data-theme'], 'dark');
    assert.equal(vtCalls, 1);
    assert.equal(classes.has('pt-wipe-to-light'), false);
    await Promise.resolve();
    assert.equal(anims.length, 1);
    assert.equal(anims[0].opts.pseudoElement, '::view-transition-new(root)');
    assert.equal(anims[0].opts.duration, 440);
    assert.match(anims[0].frames.clipPath[0], /^circle\(0px at 356px 24px\)$/);
    assert.match(anims[0].frames.clipPath[1], /^circle\(\d+(?:\.\d+)?px at 356px 24px\)$/);
    finishCur();
    await Promise.resolve();

    // 2. Dark -> Light retracts circle(R -> 0) on ::view-transition-old(root) with pt-wipe-to-light cleaned up
    context.PTShell.toggle();
    assert.equal(attrs['data-theme'], 'light');
    assert.equal(vtCalls, 2);
    assert.equal(classes.has('pt-wipe-to-light'), true);
    await Promise.resolve();
    assert.equal(anims.length, 2);
    assert.equal(anims[1].opts.pseudoElement, '::view-transition-old(root)');
    assert.equal(anims[1].opts.duration, 400);
    assert.match(anims[1].frames.clipPath[1], /^circle\(0px at 356px 24px\)$/);
    finishCur();
    await Promise.resolve();
    assert.equal(classes.has('pt-wipe-to-light'), false);

    // 3. prefers-reduced-motion bypasses startViewTransition completely
    reduced = true;
    context.PTShell.toggle();
    assert.equal(attrs['data-theme'], 'dark');
    assert.equal(vtCalls, 2, 'reduced motion must bypass View Transitions');
    assert.equal(classes.has('pt-wipe-to-light'), false);
});

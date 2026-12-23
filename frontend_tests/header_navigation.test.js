const fs=require('fs'),assert=require('assert'),vm=require('vm');
const html=fs.readFileSync('app/static/index.html','utf8');
const py=fs.readFileSync('app/main.py','utf8');
const css=fs.readFileSync('app/static/pt-shell.css','utf8');
const els={};
const ctx={document:{documentElement:{setAttribute(){}},addEventListener(){},getElementById(id){return els[id]||={};}}};
ctx.window=ctx;
vm.runInNewContext(fs.readFileSync('app/static/pt-shell.js','utf8'),ctx);

// Both direct routes and the guided calibration action remain reachable.
const header=html.match(/<header class="instrument-header"[^]*?<\/header>/)[0];
assert(/class="header-grid"/.test(header),'header uses the grid shell');
assert(/class="header-brand"/.test(header),'brand zone exists');
const brand=header.match(/class="header-brand"[^]*?instrument-status/)[0];
assert(brand.includes('instrument-title'),'brand carries the title');
assert(brand.includes('id="healthCluster"'),'brand carries the health pills');
assert(header.indexOf('header-brand')<header.indexOf('instrument-status'),'brand precedes live status');
assert(header.indexOf('instrument-utilities')<header.indexOf('instrument-status'),'navigation precedes live status');
assert(header.indexOf('instrument-status')<header.indexOf('header-utilities'),'status precedes tools');
assert(css.includes('"brand nav status tools"'),'desktop header zones');
assert(css.includes('"brand status tools" "detail detail detail" "nav nav nav"'),'stacked phone header');
assert(/id="utilitiesMenuBtn"[^>]*aria-expanded="false"[^>]*aria-controls="utilitiesMenu"/.test(header),'disclosure controls its panel');
assert(header.includes('aria-label="Instrument utilities and guided calibration"'),'utilities action has a name');
assert(/id="utilitiesMenu"[^>]*hidden/.test(header),'utilities start hidden');
const menu=header.match(/id="utilitiesMenu"[^]*?<\/div>/)[0];
assert(menu.includes('href="/history"')&&menu.includes('href="/static/calibration.html"'),'menu links both utilities');

// 3.2 archive count badge
const badge=c=>{ctx.PTShell.archiveCount(c);assert.deepStrictEqual(els.archiveCountMenu,els.archiveCount);
    return {visible:!els.archiveCount.hidden,text:els.archiveCount.textContent};};
assert.deepStrictEqual(badge(3),{visible:true,text:'3'});
assert.deepStrictEqual(badge(0),{visible:false,text:''});
assert.deepStrictEqual(badge('abc'),{visible:false,text:''});
assert.deepStrictEqual(badge(null),{visible:false,text:''});
assert(/id="archiveCount"[^>]*hidden/.test(header),'header badge starts hidden');
assert(/id="archiveCountMenu"[^>]*hidden/.test(header),'menu badge starts hidden');
assert(html.includes("fetch('/api/archive/count')"),'count fetched on page load');
assert(py.includes('@app.get("/api/archive/count")'),'backend exposes the count endpoint');
console.log('Header navigation (zones + overflow menu + archive badge): PASS');

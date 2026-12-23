"""Offline Phase 1 checks. Run with the pinned assets described in PTKIT_BASELINE.md."""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

if __package__:
    from .verify_ptkit_v05 import ORIGIN, Fixtures, load_assets
    from .verify_running_view import settle
else:
    from verify_ptkit_v05 import ORIGIN, Fixtures, load_assets
    from verify_running_view import settle

ROUTES = {'monitor': '/', 'archive': '/history', 'calibration': '/static/calibration.html'}
SIZES = [(1440, 900), (390, 844), (320, 568), (360, 640), (412, 915), (768, 1024),
         (844, 390), (901, 800), (1024, 768), (1280, 720), (1366, 768), (1536, 864)]
INIT = '''() => {
  window.boot = {intervals:[], themes:[], first:null};
  const install = window.setInterval;
  window.setInterval = (fn, ms, ...args) => {
    boot.intervals.push([fn.name,ms]);
    return install(fn,ms,...args);
  };
  new MutationObserver(records => {
    for(const r of records) boot.themes.push(r.target.getAttribute('data-theme'));
  }).observe(document,{subtree:true,attributes:true,attributeFilter:['data-theme']});
  function first() {
    if (!document.body) return requestAnimationFrame(first);
    boot.first = [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor];
  }
  requestAnimationFrame(first);
}'''
HEADER = '''() => {
  const header=document.querySelector('header');
  const controls=[...header.querySelectorAll('a,button')].filter(e=>e.offsetHeight);
  const rect=e=>e.getBoundingClientRect();
  const overlaps=(a,b)=>a.x<b.right && a.right>b.x && a.y<b.bottom && a.bottom>b.y;
  const rgb=c=>c.match(/[0-9.]+/g).map(Number);
  const lum=c=>rgb(c).slice(0,3).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
      .reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0);
  const contrast=(a,b)=>(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  const background=e=>{
    while(e){const c=getComputedStyle(e).backgroundColor;if(rgb(c)[3]!==0)return c;e=e.parentElement;}
    throw Error('Missing surface');
  };
  const labels=[...header.querySelectorAll('.instrument-title, nav a, .pt-count, .pt-pill, #stateBadge, button')]
      .filter(e=>e.offsetWidth).map(e=>({label:e.id||e.innerText,contrast:contrast(lum(getComputedStyle(e).color),lum(background(e)))}));
  return {boot, height:rect(header).height,width:rect(header).width,overflow:document.documentElement.scrollWidth-innerWidth,
    theme:document.documentElement.dataset.theme,labels,
    errors:[...header.querySelectorAll('*')].filter(e=>e.offsetWidth&&
       (rect(e).left<-.1 || rect(e).right>innerWidth+.1 || e.scrollWidth>e.clientWidth+1)).map(e=>e.id||e.className),
    controls:controls.map((e,i)=>{const b=rect(e);return {id:e.id||e.getAttribute('href'),x:b.x,y:b.y,w:b.width,h:b.height,
      hit:[.1,.5,.9].every(t=>e.contains(document.elementFromPoint(b.x+b.width*t,b.y+b.height/2))),
      overlap:controls.slice(i+1).some(o=>overlaps(b,rect(o)))};}),
    hidden:[...document.querySelectorAll('[hidden]')].filter(e=>e.getClientRects().length).map(e=>e.id||e.className),
    fonts:[...document.fonts].filter(f=>f.status==='loaded').map(f=>f.family.replaceAll('"','')),
    icon:header.querySelector('#themeToggle svg:not([style])')!==null &&
      [...header.querySelectorAll('#themeToggle use')].filter(e=>e.getBoundingClientRect().width>0).length};
}'''


async def page_for(browser, trace, w, h, theme):
    ctx = await browser.new_context(viewport={'width': w, 'height': h}, color_scheme=theme,
                                    locale='en-US', timezone_id='UTC', reduced_motion='reduce',
                                    offline=True, service_workers='block', is_mobile=w <= 900, has_touch=w <= 900)
    await ctx.route('**/*', trace.route)
    page = await ctx.new_page()
    page.set_default_timeout(5000)
    await page.add_init_script(f'({INIT})();')
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    return ctx, page, errors


async def ready(page, route, theme):
    await expect(page.locator('html')).to_have_attribute('data-theme', theme)
    await expect(page.locator('nav a[aria-current="page"]')).to_have_attribute('href', ROUTES[route])
    await expect(page.locator('#themeToggle')).to_have_accessible_name(
        'Switch to light mode' if theme == 'dark' else 'Switch to dark mode')
    await expect(page.locator('#archiveCount')).to_have_text('1')
    if route == 'archive':
        await expect(page.locator('#archiveStatus')).to_have_text('Archive loaded')
        await expect(page.locator('#sampleList')).to_contain_text('Fixture 41')
    else:
        await expect(page.locator('#connStatus')).to_have_text('ESP32 connected')
        await expect(page.locator('#backendStatus')).to_have_text('Backend online')
        await expect(page.locator('#sampleFreshness')).to_have_text('Sample: 0s ago')
    await settle(page)


async def layout(browser, assets, out, w, h, theme, route):
    trace = Fixtures(assets, 'setup')
    ctx, page, errors = await page_for(browser, trace, w, h, theme)
    name = f'{w}x{h}-{route}-{theme}'
    try:
        await page.goto(ORIGIN + ROUTES[route])
        await ready(page, route, theme)
        result = await page.evaluate(HEADER)
        result['calls'] = trace.calls
        result['errors_console'] = errors
        result['blocked'] = trace.blocked
        shot = await page.screenshot(path=out / f'{name}.png', animations='disabled')
        result['sha256'] = hashlib.sha256(shot).hexdigest()
        (out / f'{name}.json').write_text(json.dumps(result, indent=2))
        assert result['overflow'] == 0 and not result['errors'] and not result['hidden'], name
        assert not errors and not trace.blocked and all(c[0] == 'GET' for c in trace.calls), name
        assert result['icon'] == 1 and {'Inter', 'Cascadia Mono'} <= set(result['fonts']), result['fonts']
        assert [x['id'] for x in result['controls'][:3]] == list(ROUTES.values())
        for x in result['controls']:
            assert x['hit'] and not x['overlap'] and min(x['w'], x['h']) >= (44 if w <= 900 else 36), x
        assert min(x['contrast'] for x in result['labels']) >= 4.5, result['labels']
        boot = result['boot']
        bg = 'rgb(11, 16, 23)' if theme == 'dark' else 'rgb(245, 247, 250)'
        assert boot['first'] == [theme, bg] and set(boot['themes']) == {theme}, boot
        assert [i[1] for i in boot['intervals']] == {'monitor': [1000], 'archive': [], 'calibration': [2000]}[route], boot
        if route == 'archive':
            assert not any(c[1] in ('/api/current_status', '/api/archive/count') for c in trace.calls)
        else:
            assert sum(c[1] == '/api/archive/count' for c in trace.calls) == 1
        await page.keyboard.press('Tab')
        await expect(page.locator('nav a').first).to_be_focused()
        assert await page.evaluate('parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2')
        print('PASS', name, result['height'], flush=True)
    finally:
        await ctx.close()


async def main(out, sizes):
    out.mkdir(parents=True, exist_ok=False)
    assets = load_assets()
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
            '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'])
        try:
            for w, h in sizes:
                for theme in ['light', 'dark']:
                    for route in ROUTES:
                        await layout(browser, assets, out, w, h, theme, route)
        finally:
            await browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('sizes', nargs='*', help='WIDTHxHEIGHT')
    args = parser.parse_args()
    asyncio.run(main(args.out, [tuple(map(int, s.split('x'))) for s in args.sizes] or SIZES))

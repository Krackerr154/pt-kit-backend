const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'app', 'static');
const readRepo = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readStatic = name => fs.readFileSync(path.join(STATIC_DIR, name), 'utf8');

const ACTIVE_APP_FILES = [
  'index.html',
  'history.html',
  'calibration.html',
  'pt-tokens.css',
  'pt-shell.css',
  'pt-monitor.css',
  'pt-archive.css',
  'pt-calibration.css',
  'pt-shell.js',
  'archive-advanced.js',
];

const NON_TOKEN_ACTIVE_FILES = ACTIVE_APP_FILES.filter(f => f !== 'pt-tokens.css');

const EXPECTED_PT_STATS_EXPORTS = [
  'isPlottableRow',
  'isHeatingRow',
  'filterPlottable',
  'filterHeating',
  'groupDataByCycle',
  'interpolateToGrid',
  'buildCommonTimeGrid',
  'calculateSlopeStats',
  'calculateLinearRegression',
  'calculateStatistics',
  'slopeCI95',
  'welchTTest',
];

// ---------------------------------------------------------------------------
// WCAG 2.1 color math helpers
// ---------------------------------------------------------------------------
function parseHexRgb(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  assert.ok(m, `Expected 6-digit hex color, got: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance(hex) {
  const [r, g, b] = parseHexRgb(hex)
    .map(c => c / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHsl(hex) {
  const [r, g, b] = parseHexRgb(hex).map(v => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s, l };
}

function parseTokenThemes() {
  const css = readStatic('pt-tokens.css');
  const parts = css.split(':root[data-theme="dark"]');
  assert.equal(parts.length, 2, 'pt-tokens.css must define :root and :root[data-theme="dark"]');

  const extractVars = block => {
    const map = {};
    for (const [, name, value] of block.matchAll(/(--pt-[\w-]+)\s*:\s*([^;]+);/g)) {
      map[name] = value.trim();
    }
    return map;
  };

  const resolveAliases = raw => {
    const resolved = { ...raw };
    for (let pass = 0; pass < 5; pass++) {
      for (const [k, v] of Object.entries(resolved)) {
        const ref = v.match(/^var\((--pt-[\w-]+)\)$/);
        if (ref && resolved[ref[1]]) resolved[k] = resolved[ref[1]];
      }
    }
    return resolved;
  };

  const lightRaw = extractVars(parts[0]);
  const darkRaw = { ...lightRaw, ...extractVars(parts[1]) };
  return {
    light: resolveAliases(lightRaw),
    dark: resolveAliases(darkRaw),
    lightRaw,
    darkRaw,
  };
}

function findHardcodedCssColors(cssText, sourceLabel) {
  const findings = [];
  const cleaned = cssText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\([^)]*\)/gi, 'url()');
  // Match property declarations `prop: value` inside CSS blocks (excluding selectors)
  const declRe = /(?:^|[{;])\s*([a-z-]+)\s*:\s*([^;{}]+)/gi;
  let match;
  while ((match = declRe.exec(cleaned)) !== null) {
    const prop = match[1].toLowerCase();
    const val = match[2].trim();
    if (prop === 'content') continue;
    const hexHit = val.match(/#[0-9a-f]{3,8}\b/i);
    if (hexHit) findings.push(`${sourceLabel}: hex color "${hexHit[0]}" in "${prop}: ${val}"`);
    if (/\brgba?\s*\(/i.test(val)) {
      findings.push(`${sourceLabel}: rgb/rgba color in "${prop}: ${val}"`);
    }
    if (/^(?:color|background|background-color|border|border-color|border-top-color|border-right-color|border-bottom-color|border-left-color|outline|outline-color|fill|stroke|stop-color|box-shadow)$/.test(prop)) {
      if (/(?<![\w-])white(?![\w-])/i.test(val)) {
        findings.push(`${sourceLabel}: hardcoded "white" in "${prop}: ${val}"`);
      }
    }
  }
  return findings;
}

function findHardcodedScriptColors(jsText, sourceLabel) {
  const findings = [];
  const cleaned = jsText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  for (const m of cleaned.matchAll(/\brgba?\s*\(/gi)) {
    findings.push(`${sourceLabel}: hardcoded "${m[0]}" at offset ${m.index}`);
  }
  for (const m of cleaned.matchAll(/(?:color|background|backgroundColor|borderColor|fill|stroke)\s*[:=]\s*['"]\s*(?:#[0-9a-f]{3,8}|white)\s*['"]/gi)) {
    findings.push(`${sourceLabel}: hardcoded color "${m[0]}"`);
  }
  // Check CSS strings injected via style.textContent or template literals
  for (const m of cleaned.matchAll(/textContent\s*=\s*(['"`])([\s\S]*?)\1/g)) {
    if (m[2].includes('{') && m[2].includes(':')) {
      findings.push(...findHardcodedCssColors(m[2], `${sourceLabel} (injected CSS)`));
    }
  }
  return findings;
}

function findHardcodedHtmlColors(htmlText, sourceLabel) {
  const findings = [];
  // 1. Inspect <style> blocks
  let idx = 0;
  for (const m of htmlText.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    idx += 1;
    findings.push(...findHardcodedCssColors(m[1], `${sourceLabel}<style#${idx}>`));
  }
  // 2. Inspect <script> blocks
  let sIdx = 0;
  for (const m of htmlText.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (!m[1].trim()) continue;
    sIdx += 1;
    findings.push(...findHardcodedScriptColors(m[1], `${sourceLabel}<script#${sIdx}>`));
  }
  // 3. Inspect markup outside <style>/<script> for inline style="" and SVG color attributes
  const markup = htmlText
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  for (const m of markup.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) {
    findings.push(...findHardcodedCssColors(`x{${m[1]}}`, `${sourceLabel}[inline style]`));
  }
  for (const m of markup.matchAll(/\b(?:fill|stroke|color|stop-color)\s*=\s*"([^"]*)"/gi)) {
    const val = m[1].trim();
    if (/^#[0-9a-f]{3,8}$/i.test(val) || /^white$/i.test(val) || /\brgba?\s*\(/i.test(val)) {
      findings.push(`${sourceLabel}: hardcoded attribute "${m[0]}"`);
    }
  }
  return findings;
}

// =========================================================================
// 1. Route & asset integrity
// =========================================================================
test('app/main.py preserves exact routes and does not invent /calibration; static assets and pt-stats.js intact', () => {
  const mainPy = readRepo('app/main.py');

  assert.match(mainPy, /app\.mount\(["']\/static["'],\s*StaticFiles\(directory=["']app\/static["']\)/,
    'app/main.py must mount /static -> app/static');
  assert.match(mainPy, /@app\.get\(["']\/["']\)/, 'must preserve GET /');
  assert.match(mainPy, /@app\.get\(["']\/history["']\)/, 'must preserve GET /history');
  assert.match(mainPy, /@app\.get\(["']\/preview["']\)/, 'must preserve GET /preview');
  assert.match(mainPy, /@app\.get\(["']\/device-preview["']\)/, 'must preserve GET /device-preview');
  assert.doesNotMatch(mainPy, /@app\.(?:get|post|put|delete|patch)\(["']\/calibration["']\)/i,
    'app/main.py must NOT invent /calibration route');

  // Verify static route targets & preserved files exist
  for (const rel of [
    'app/static/index.html',
    'app/static/history.html',
    'app/static/calibration.html',
    'app/static/device-preview.html',
    'app/static/history.html.bak',
    'app/static/pt-icons.svg',
    'app/static/pt-stats.js',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing required static file: ${rel}`);
  }

  // Verify pt-stats.js exact reference exports & cleanliness
  const statsSrc = readStatic('pt-stats.js');
  assert.equal((statsSrc.match(/\r/g) || []).length, 0, 'pt-stats.js must be pure LF');
  assert.equal(statsSrc.match(/[\p{Extended_Pictographic}\uFE0F]/gu), null, 'pt-stats.js must contain zero emojis');
  assert.doesNotMatch(statsSrc, /\/api\/(?:check_command|insert_data)/, 'pt-stats.js must not reference prohibited APIs');

  const PTStats = require(path.join(STATIC_DIR, 'pt-stats.js'));
  assert.deepEqual(Object.keys(PTStats).sort(), [...EXPECTED_PT_STATS_EXPORTS].sort(),
    'pt-stats.js must expose its exact 12 reference exports');
  for (const fnName of EXPECTED_PT_STATS_EXPORTS) {
    assert.equal(typeof PTStats[fnName], 'function', `PTStats.${fnName} must be a function`);
  }
});

// =========================================================================
// 2. Active static asset hygiene (pure LF, zero emojis, zero hardcoded colors, zero prohibited APIs)
// =========================================================================
test('all active redesigned app/static files are pure LF, emoji-free, token-only (no hardcoded hex/white/rgb), and free of prohibited APIs', () => {
  const colorFindings = [];

  for (const file of ACTIVE_APP_FILES) {
    const content = readStatic(file);
    assert.equal((content.match(/\r/g) || []).length, 0, `${file} must use pure LF (cr: 0)`);
    const emojis = content.match(/[\p{Extended_Pictographic}\uFE0F]/gu);
    assert.equal(emojis, null, `${file} must contain zero emoji glyphs (found: ${emojis?.join(' ')})`);
    assert.doesNotMatch(content, /\/api\/check_command/, `${file} must never reference /api/check_command`);
    assert.doesNotMatch(content, /\/api\/insert_data/, `${file} must never reference /api/insert_data`);
  }

  // Legacy un-redesigned previews must also never touch prohibited endpoints
  for (const legacy of ['device-preview.html', 'setup-mockup.html']) {
    if (!fs.existsSync(path.join(STATIC_DIR, legacy))) continue;
    const content = readStatic(legacy);
    assert.doesNotMatch(content, /\/api\/check_command/, `${legacy} must never reference /api/check_command`);
    assert.doesNotMatch(content, /\/api\/insert_data/, `${legacy} must never reference /api/insert_data`);
  }

  for (const file of NON_TOKEN_ACTIVE_FILES) {
    const content = readStatic(file);
    if (file.endsWith('.css')) {
      colorFindings.push(...findHardcodedCssColors(content, file));
    } else if (file.endsWith('.html')) {
      colorFindings.push(...findHardcodedHtmlColors(content, file));
    } else if (file.endsWith('.js')) {
      colorFindings.push(...findHardcodedScriptColors(content, file));
    }
  }

  assert.deepEqual(
    colorFindings,
    [],
    `Hardcoded hex/white/rgb colors found outside pt-tokens.css:\n  - ${colorFindings.join('\n  - ')}`,
  );
});

// =========================================================================
// 3. WCAG 2.1 Token Contrast Math (Light & Dark)
// =========================================================================
test('WCAG 2.1 token contrast ratios in app/static/pt-tokens.css pass >=4.5:1 text and >=3.0:1 graphical/borders in Light and Dark', () => {
  const { light, dark } = parseTokenThemes();
  const failures = [];

  for (const [themeName, tokens] of [['light', light], ['dark', dark]]) {
    const surfaces = ['--pt-canvas', '--pt-surface', '--pt-inset'];

    // Primary, secondary, muted (--pt-subtle -> --muted), accent, and semantic ink tokens >= 4.5:1 on all 3 surfaces
    const textTokens = [
      '--pt-ink',
      '--pt-ink-secondary',
      '--pt-subtle',
      '--pt-accent',
      '--pt-ok-ink',
      '--pt-warn-ink',
      '--pt-err-ink',
    ];
    for (const fg of textTokens) {
      for (const bg of surfaces) {
        const cr = contrastRatio(tokens[fg], tokens[bg]);
        if (cr < 4.5) {
          failures.push(`${themeName}: ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) = ${cr.toFixed(2)}:1 (< 4.5:1)`);
        }
      }
    }

    // --pt-ink-muted on canvas & surface >= 4.5:1 (inset text uses --pt-subtle / --muted)
    for (const bg of ['--pt-canvas', '--pt-surface']) {
      const cr = contrastRatio(tokens['--pt-ink-muted'], tokens[bg]);
      if (cr < 4.5) {
        failures.push(`${themeName}: --pt-ink-muted (${tokens['--pt-ink-muted']}) on ${bg} (${tokens[bg]}) = ${cr.toFixed(2)}:1 (< 4.5:1)`);
      }
    }

    // Soft tint background pairs & action button pairs >= 4.5:1
    const pairedText = [
      ['--pt-ok-ink', '--pt-ok-bg'],
      ['--pt-warn-ink', '--pt-warn-bg'],
      ['--pt-err-ink', '--pt-err-bg'],
      ['--pt-accent', '--pt-accent-soft'],
      ['--pt-action-primary-ink', '--pt-action-primary-bg'],
      ['--pt-danger-ink', '--pt-danger-bg'],
    ];
    for (const [fg, bg] of pairedText) {
      const cr = contrastRatio(tokens[fg], tokens[bg]);
      if (cr < 4.5) {
        failures.push(`${themeName}: ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}) = ${cr.toFixed(2)}:1 (< 4.5:1)`);
      }
    }

    // Graphical / control border / channel tokens >= 3.0:1 on surface & canvas
    const graphicalTokens = [
      '--pt-border-control',
      '--pt-edge',
      '--pt-ch-ir',
      '--pt-ch-tc',
      '--pt-ch-lux',
      '--pt-ch-setpoint',
      '--pt-ch-plateau',
      '--pt-ch-safety',
    ];
    for (const gr of graphicalTokens) {
      for (const bg of ['--pt-surface', '--pt-canvas']) {
        const cr = contrastRatio(tokens[gr], tokens[bg]);
        if (cr < 3.0) {
          failures.push(`${themeName}: graphical ${gr} (${tokens[gr]}) on ${bg} (${tokens[bg]}) = ${cr.toFixed(2)}:1 (< 3.0:1)`);
        }
      }
    }

    // Edge & channel strokes on --pt-inset >= 3.0:1
    for (const gr of ['--pt-edge', '--pt-ch-ir', '--pt-ch-tc', '--pt-ch-lux', '--pt-ch-setpoint', '--pt-ch-plateau', '--pt-ch-safety']) {
      const cr = contrastRatio(tokens[gr], tokens['--pt-inset']);
      if (cr < 3.0) {
        failures.push(`${themeName}: graphical ${gr} (${tokens[gr]}) on --pt-inset (${tokens['--pt-inset']}) = ${cr.toFixed(2)}:1 (< 3.0:1)`);
      }
    }
  }

  // Ensure no active CSS/HTML rule uses var(--pt-ink-muted) directly for text color (small type on dark insets must use --pt-subtle / --muted)
  for (const file of NON_TOKEN_ACTIVE_FILES) {
    const content = readStatic(file);
    assert.doesNotMatch(
      content,
      /(?:^|[{;\s])color\s*:\s*var\(--pt-ink-muted\)/i,
      `${file}: text color must use var(--pt-subtle) / var(--muted), never raw var(--pt-ink-muted)`,
    );
  }
  assert.match(readStatic('pt-shell.css'), /--muted\s*:\s*var\(--pt-subtle\)/,
    'pt-shell.css must alias --muted to var(--pt-subtle)');

  assert.deepEqual(failures, [], `WCAG 2.1 token contrast failures:\n  - ${failures.join('\n  - ')}`);
});

// =========================================================================
// 4. Semantic Channel Lock (hues, dashes, and TC exclusion from compare palette)
// =========================================================================
test('semantic channel hues stay locked across Light & Dark, line styles stay distinct, and TC color is never reused in compare palettes', () => {
  const { light, dark } = parseTokenThemes();

  for (const [themeName, tokens] of [['light', light], ['dark', dark]]) {
    const ir = rgbToHsl(tokens['--pt-ch-ir']);
    const tc = rgbToHsl(tokens['--pt-ch-tc']);
    const lux = rgbToHsl(tokens['--pt-ch-lux']);
    const sp = rgbToHsl(tokens['--pt-ch-setpoint']);
    const pl = rgbToHsl(tokens['--pt-ch-plateau']);
    const sf = rgbToHsl(tokens['--pt-ch-safety']);

    assert.ok(ir.h >= 185 && ir.h <= 215, `${themeName}: IR must stay cyan/sky blue (got hue ${ir.h.toFixed(1)})`);
    assert.ok(tc.h >= 12 && tc.h <= 34, `${themeName}: TC must stay orange (got hue ${tc.h.toFixed(1)})`);
    assert.ok(lux.h >= 20 && lux.h <= 52 && lux.h > tc.h, `${themeName}: Lux must stay amber/warmer than TC (got lux=${lux.h.toFixed(1)}, tc=${tc.h.toFixed(1)})`);
    assert.ok(sp.h >= 245 && sp.h <= 285, `${themeName}: Setpoint must stay violet (got hue ${sp.h.toFixed(1)})`);
    assert.ok(pl.h >= 145 && pl.h <= 175, `${themeName}: Plateau must stay emerald (got hue ${pl.h.toFixed(1)})`);
    assert.ok(sf.h <= 10 || sf.h >= 345, `${themeName}: Safety cutoff must stay crimson (got hue ${sf.h.toFixed(1)})`);

    const uniqueHex = new Set([
      tokens['--pt-ch-ir'],
      tokens['--pt-ch-tc'],
      tokens['--pt-ch-lux'],
      tokens['--pt-ch-setpoint'],
      tokens['--pt-ch-plateau'],
      tokens['--pt-ch-safety'],
    ].map(h => h.toLowerCase()));
    assert.equal(uniqueHex.size, 6, `${themeName}: all 6 semantic channel colors must be mutually distinct`);
  }

  // Verify line-dash contracts: IR solid, TC dashed [5, 5], Lux dotted [2, 4]
  const indexHtml = readStatic('index.html');
  const historyHtml = readStatic('history.html');
  const shellJs = readStatic('pt-shell.js');

  assert.match(indexHtml, /label:\s*'IR Temp',\s*ptChannel:\s*'ir'(?![^}]*borderDash)/,
    'Monitor IR Temp trace must be solid (no borderDash)');
  assert.match(indexHtml, /label:\s*'TC Temp',\s*ptChannel:\s*'tc'[^}]*borderDash:\s*\[5,\s*5\]/,
    'Monitor TC Temp trace must be dashed [5, 5]');
  assert.match(historyHtml, /label:\s*'IR Temp'[^}]*ptChannel:\s*'ir'(?![^}]*borderDash)/,
    'Archive IR Temp trace must be solid');
  assert.match(historyHtml, /label:\s*'TC Temp'[^}]*ptChannel:\s*'tc'[^}]*borderDash:\s*\[5,\s*5\]/,
    'Archive TC Temp trace must be dashed [5, 5]');
  assert.match(shellJs, /if\s*\(channel\s*===\s*'lux'\s*&&\s*ds\.ptSample\s*==\s*null\)\s*ds\.borderDash\s*=\s*\[2,\s*4\]/,
    'pt-shell.js must lock Lux trace to dotted [2, 4]');

  // Verify TC channel is NEVER reused in multi-run IR compare palettes across Light & Dark
  assert.doesNotMatch(shellJs, /const\s+comparisons\s*=\s*\[[^\]]*'tc'/,
    'pt-shell.js comparisons palette must never include tc');

  const root = {
    attrs: { 'data-theme': 'light' },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
  };
  const ctx = {
    document: { documentElement: root, addEventListener() {}, getElementById() { return null; } },
    getComputedStyle: () => ({
      getPropertyValue: prop => (root.attrs['data-theme'] === 'dark' ? dark[prop] : light[prop]) || '',
    }),
  };
  ctx.window = ctx;
  vm.runInNewContext(shellJs, ctx);

  for (const theme of ['light', 'dark']) {
    root.setAttribute('data-theme', theme);
    const tcHex = (theme === 'dark' ? dark : light)['--pt-ch-tc'].toLowerCase();
    const datasets = Array.from({ length: 24 }, (_, ptSample) => ({
      ptSample,
      label: `Run ${ptSample + 1}`,
      data: [{ x: 0, y: 25 }, { x: 10, y: 40 }],
    }));
    const chart = { data: { datasets }, options: {}, update() {} };
    ctx.PTShell.paint(chart);
    for (const ds of datasets) {
      assert.notEqual(
        String(ds.borderColor).toLowerCase(),
        tcHex,
        `${theme}: multi-run compare sample "${ds.label}" must NEVER reuse TC orange (${tcHex})`,
      );
    }
  }
});

// =========================================================================
// 5. Cross-route script & stylesheet order + local OFL fonts
// =========================================================================
test('all 3 routes load pt-shell.js pre-paint, follow exact CSS cascade order, and bundle local OFL fonts', () => {
  const routes = [
    ['index.html', '/static/pt-monitor.css', '/'],
    ['history.html', '/static/pt-archive.css', '/history'],
    ['calibration.html', '/static/pt-calibration.css', '/static/calibration.html'],
  ];

  for (const [file, routeCss, currentHref] of routes) {
    const html = readStatic(file);
    const shellJsPos = html.indexOf('<script src="/static/pt-shell.js"></script>');
    const firstScriptPos = html.indexOf('<script');
    const tokensPos = html.indexOf('href="/static/pt-tokens.css"');
    const shellCssPos = html.indexOf('href="/static/pt-shell.css"');
    const routeCssPos = html.indexOf(`href="${routeCss}"`);
    const bodyPos = html.indexOf('<body');

    assert.ok(shellJsPos > 0 && shellJsPos === firstScriptPos, `${file}: pt-shell.js must be the first parser-blocking <script>`);
    assert.ok(tokensPos > shellJsPos, `${file}: pt-tokens.css must follow pt-shell.js`);
    assert.ok(shellCssPos > tokensPos, `${file}: pt-shell.css must follow pt-tokens.css`);
    assert.ok(routeCssPos > shellCssPos, `${file}: ${routeCss} must follow pt-shell.css`);
    assert.ok(bodyPos > routeCssPos, `${file}: <body> must follow ${routeCss}`);
    assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/i,
      `${file}: must not depend on external Google Fonts CDN`);

    // Active nav link matches route
    const header = html.match(/<header\b[\s\S]*?<\/header>/)?.[0] || '';
    const nav = header.match(/<nav\b[\s\S]*?<\/nav>/)?.[0] || '';
    const activeLinks = [...nav.matchAll(/<a\b[^>]*aria-current="page"[^>]*>/g)];
    assert.equal(activeLinks.length, 1, `${file}: exactly one nav link has aria-current="page"`);
    assert.ok(activeLinks[0][0].includes(`href="${currentHref}"`), `${file}: active nav link must point to ${currentHref}`);
  }

  // History route must never poll live status or archive count endpoint
  const historyHtml = readStatic('history.html');
  assert.doesNotMatch(historyHtml, /\/api\/current_status/, 'history.html must never call /api/current_status');
  assert.doesNotMatch(historyHtml, /\/api\/archive\/count/, 'history.html must never call /api/archive/count');

  // Local OFL WOFF2 font binaries and license notices exist
  const tokensCss = readStatic('pt-tokens.css');
  assert.match(tokensCss, /font-family:\s*"Inter"[\s\S]*?url\("\/static\/fonts\/inter\.woff2"\)/);
  assert.match(tokensCss, /font-family:\s*"Cascadia Mono"[\s\S]*?url\("\/static\/fonts\/cascadia-mono\.woff2"\)/);

  for (const woff of ['inter.woff2', 'cascadia-mono.woff2']) {
    const buf = fs.readFileSync(path.join(STATIC_DIR, 'fonts', woff));
    assert.ok(buf.length > 1024, `${woff} must be a valid non-empty WOFF2 font`);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `${woff} must have valid WOFF2 signature`);
  }
  for (const ofl of ['inter-OFL.txt', 'cascadia-mono-OFL.txt']) {
    const txt = fs.readFileSync(path.join(STATIC_DIR, 'fonts', ofl), 'utf8');
    assert.match(txt, /SIL OPEN FONT LICENSE/i, `${ofl} must contain SIL Open Font License notice`);
  }

  // Reduced-motion fallbacks present across shared & route stylesheets
  for (const cssFile of ['pt-tokens.css', 'pt-shell.css', 'pt-monitor.css', 'pt-calibration.css']) {
    assert.match(readStatic(cssFile), /prefers-reduced-motion:\s*reduce/,
      `${cssFile} must include prefers-reduced-motion: reduce fallback`);
  }
});

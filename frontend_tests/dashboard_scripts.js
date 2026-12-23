// Run local page scripts in parser order. Vendor globals (Chart etc.) are
// supplied by each VM. Never execute a URL or a path from the HTML directly.
const fs = require('node:fs');
const vm = require('node:vm');

module.exports = function runDashboard(html, context) {
    // The pre-paint script runs before the page script, even in a minimal DOM.
    context.document.documentElement ??= {
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
    };
    let ranPage = false;
    for (const [, attrs, body] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const src = attrs.match(/\bsrc="([^"]+)"/)?.[1];
        if (src?.startsWith('https://')) continue;
        if (src && src !== '/static/pt-shell.js') throw new Error(`Unexpected local script: ${src}`);
        const code = src ? fs.readFileSync('app/static/pt-shell.js', 'utf8') : body;
        vm.runInContext(code, context, { filename: src || 'index.inline.js' });
        if (!src && body.includes('function updateStatus(')) ranPage = true;
    }
    if (!ranPage) throw new Error('Dashboard script was not exercised');
};

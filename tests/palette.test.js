'use strict';
/* Predefined theme palettes, custom color overrides, auto-adaptation and
   Appearance Colors tab behaviour. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const THEME_CSS = fs.readFileSync(path.join(ROOT, 'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css'), 'utf8');
const PALETTE_JS = fs.readFileSync(path.join(ROOT, 'luci-theme-vantage/htdocs/luci-static/vantage/palette.js'), 'utf8');
const MENU_JS = fs.readFileSync(path.join(ROOT, 'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js'), 'utf8');

function runPalette(opts) {
	const attrs = Object.assign({ 'data-darkmode': 'true', 'data-theme': 'auto' }, opts && opts.attrs);
	const store = Object.assign({}, opts && opts.store);
	const props = Object.create(null);
	const meta = { content: '#0d0e10', getAttribute: k => k === 'content' ? meta.content : null, setAttribute: (k, v) => { if (k === 'content') meta.content = v; } };
	const mqListeners = [];
	let mqMatches = !!(opts && opts.sysDark);
	const root = {
		getAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null,
		setAttribute: (k, v) => { attrs[k] = String(v); },
		removeAttribute: k => { delete attrs[k]; },
		style: {
			setProperty: (k, v) => { props[k] = String(v); },
			removeProperty: k => { delete props[k]; }
		}
	};
	const doc = {
		documentElement: root,
		querySelector: sel => sel === 'meta[name="theme-color"]' ? meta : null
	};
	const win = {
		localStorage: {
			getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
			setItem: (k, v) => { store[k] = String(v); },
			removeItem: k => { delete store[k]; }
		},
		matchMedia: () => ({
			get matches() { return mqMatches; },
			addEventListener: (type, fn) => { if (type === 'change') mqListeners.push(fn); }
		})
	};
	new Function('window', 'document', PALETTE_JS)(win, doc);
	return {
		vp: win.vantagePalette, attrs, props, meta, store, root,
		flipSystem(dark) { mqMatches = dark; for (const fn of mqListeners) fn(); }
	};
}

function cssBlock(selector) {
	const stripped = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
	const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const m = new RegExp('(?:^|\\})\\s*' + esc + '\\s*\\{([^}]*)\\}').exec(stripped);
	assert.ok(m, 'found CSS block ' + selector);
	const out = {};
	for (const d of m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim();
	return out;
}

function parseColor(tokens, v) {
	for (let i = 0; i < 5; i++) {
		const m = /^var\((--[\w-]+)\)$/.exec(v);
		if (!m) break;
		v = tokens[m[1]];
	}
	let m = /^#([0-9a-f]{6})$/i.exec(v);
	if (m) return [ 0, 2, 4 ].map(i => parseInt(m[1].slice(i, i + 2), 16)).concat(1);
	m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(v);
	assert.ok(m, 'unexpected colour format: ' + v);
	return [ +m[1], +m[2], +m[3], +m[4] ];
}

function over(fg, bg) {
	return [ 0, 1, 2 ].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
}

test('predefined palettes: vantage.css and palette.js PRESETS stay in sync and keep >= 4.5:1 contrast in both modes', () => {
	const { vp } = runPalette();
	const baseLight = cssBlock(':root');
	const baseDark = Object.assign({}, baseLight, cssBlock('html[data-darkmode="true"]'));

	for (const id of vp.PALETTES) {
		for (const mode of [ 'light', 'dark' ]) {
			const base = mode === 'dark' ? baseDark : baseLight;
			const block = id === 'vantage'
				? base
				: Object.assign({}, base, cssBlock(mode === 'dark' ? `html[data-vt-palette="${id}"][data-darkmode="true"]` : `html[data-vt-palette="${id}"]`));
			const p = vp.PRESETS[id][mode];
			for (const [ k, tok ] of [ [ 'bg', '--bg' ], [ 's1', '--s1' ], [ 's2', '--s2' ], [ 's3', '--s3' ], [ 'accent', '--accent' ], [ 'ok', '--ok' ], [ 'warn', '--warn' ], [ 'err', '--err' ], [ 'info', '--info' ] ])
				assert.equal('#' + p[k], block[tok].toLowerCase(), `${id}.${mode} PRESETS.${k} matches vantage.css ${tok}`);

			const card = parseColor(block, 'var(--s1)');
			const s2 = parseColor(block, 'var(--s2)');
			const s3 = parseColor(block, 'var(--s3)');
			const hover = over(s3.slice(0, 3).concat(0.55), card);
			const check = (label, fg, bg, min) => {
				const r = vp.ratio(fg, bg);
				assert.ok(r >= min, `${id}.${mode} ${label}: ${r.toFixed(2)} < ${min}`);
			};
			check('text on s1', parseColor(block, 'var(--text)'), card, 7.0);
			check('text-2 on s1', parseColor(block, 'var(--text-2)'), card, 4.5);
			check('text-3 on s1', parseColor(block, 'var(--text-3)'), card, 4.5);
			check('accent-ink on accent', parseColor(block, 'var(--accent-ink)'), parseColor(block, 'var(--accent)'), 4.5);
			check('accent-ink on accent-hover', parseColor(block, 'var(--accent-ink)'), parseColor(block, 'var(--accent-hover)'), 4.5);
			check('accent-text on s1', parseColor(block, 'var(--accent-text)'), card, 4.5);
			check('accent-text on s2', parseColor(block, 'var(--accent-text)'), s2, 4.5);
			check('accent-text on s3', parseColor(block, 'var(--accent-text)'), s3, 4.5);
			check('accent-text on accent-soft/hover', parseColor(block, 'var(--accent-text)'), over(parseColor(block, 'var(--accent-soft)'), hover), 4.5);
			check('warn-ink on warn', parseColor(block, 'var(--warn-ink)'), parseColor(block, 'var(--warn)'), 4.5);
			check('err-ink on err', parseColor(block, 'var(--err-ink)'), parseColor(block, 'var(--err)'), 4.5);
			check('info-ink on info', parseColor(block, 'var(--info-ink)'), parseColor(block, 'var(--info)'), 4.5);
			for (const k of [ 'ok', 'warn', 'err', 'info' ]) {
				const fg = parseColor(block, `var(--${k}-text)`), soft = parseColor(block, `var(--${k}-soft)`);
				check(`${k}-text on ${k}-soft/card`, fg, over(soft, card), 4.5);
				check(`${k}-text on ${k}-soft/hover`, fg, over(soft, hover), 4.5);
			}
			if (id !== 'vantage')
				check('chart-1 on s1', parseColor(block, 'var(--v-chart-1)'), card, 3.0);
		}
	}
});

/* every declaration of a selector, over all its blocks */
function cssAll(selector) {
	const out = {};
	for (const m of THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<=^|[{}])\s*([^{}@]+?)\s*\{([^{}]*)\}/g))
		if (m[1].trim() === selector)
			for (const d of m[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim();
	return out;
}

/* CSS color-mix(in oklab, a p, b) */
function mixOklab(a, p, b) {
	const lin = x => (x /= 255) <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
	const gam = x => 255 * ((x = Math.min(1, Math.max(0, x))) <= .0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - .055);
	const mul = (m, v) => m.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
	const to = c => mul([ [ .4122214708, .5363325363, .0514459929 ], [ .2119034982, .6806995451, .1073969566 ], [ .0883024619, .2817188376, .6299787005 ] ], c.slice(0, 3).map(lin)).map(Math.cbrt);
	const x = to(a), y = to(b);   /* oklab is linear in these, so they can be mixed directly */
	return mul([ [ 4.0767416621, -3.3077115913, .2309699292 ], [ -1.2684380046, 2.6097574011, -.3413193965 ], [ -.0041960863, -.7034186147, 1.707614701 ] ],
		x.map((v, i) => (v * p + y[i] * (1 - p)) ** 3)).map(gam).concat(1);
}

test('palettes: text, status words, chart colours and band tags hold on every surface they are used on', () => {
	const { vp } = runPalette(), missed = [];
	const light = cssAll(':root'), dark = Object.assign({}, light, cssAll('html[data-darkmode="true"]'));
	const app = fs.readFileSync(path.join(ROOT, 'luci-app-vantage/htdocs/luci-static/resources/vantage/app.css'), 'utf8');
	const ink = [ ...app.matchAll(/--vt-band-ink: (\d+)%/g) ].map(m => m[1] / 100);
	assert.equal(ink.length, 2, 'the band tag mix, light then dark');
	for (const id of vp.PALETTES)
		[ light, dark ].forEach((base, i) => {
			const own = `html[data-vt-palette="${id}"]`;
			const t = id === 'vantage' ? base : Object.assign({}, base, cssAll(i ? own + '[data-darkmode="true"]' : own));
			const c = k => parseColor(t, `var(--${k})`);
			const need = (what, fg, bg, min) => {
				const r = vp.ratio(fg, bg);
				if (r < min) missed.push(`${id}.${i ? 'dark' : 'light'} ${what}: ${r.toFixed(2)} < ${min}`);
			};
			for (const g of [ 'bg', 's1', 's2', 's3' ])
				for (const k of [ 'text-2', 'text-3', 'accent-text' ]) need(`${k} on ${g}`, c(k), c(g), 4.5);
			for (const k of [ 'text-2', 'accent-text', 'ok-text', 'warn-text', 'err-text', 'info-text' ]) need(`${k} on s4`, c(k), c('s4'), 4.5);
			for (const k of [ 'ok', 'warn', 'err', 'info' ]) need(`${k}-text on its tint over bg`, c(k + '-text'), over(c(k + '-soft'), c('bg')), 4.5);
			for (let n = 1; n <= 6; n++) need(`chart-${n} on s1`, c('v-chart-' + n), c('s1'), 3);
			for (const n of [ 2, 3, 4 ])
				for (const g of [ 'bg', 's1', 's2' ]) {
					const band = c('v-chart-' + n);
					need(`band tag ${n} over ${g}`, mixOklab(band, ink[i], c('text')), over(band.slice(0, 3).concat(.14), c(g)), 4.5);
				}
		});
	assert.deepEqual(missed, []);
});

/* CIEDE2000: how different two colours look, 0 is the same */
function difference(one, two) {
	const lab = c => {
		const l = c.slice(0, 3).map(x => (x /= 255) <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
		const [ x, y, z ] = [ [ .4124, .3576, .1805, .95047 ], [ .2126, .7152, .0722, 1 ], [ .0193, .1192, .9505, 1.08883 ] ]
			.map(r => (r[0] * l[0] + r[1] * l[1] + r[2] * l[2]) / r[3]).map(v => v > .008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
		return [ 116 * y - 16, 500 * (x - y), 200 * (y - z) ];
	};
	const rad = Math.PI / 180, cos = d => Math.cos(d * rad), sin = d => Math.sin(d * rad), far = c => Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7));
	let [ [ L1, a1, b1 ], [ L2, a2, b2 ] ] = [ lab(one), lab(two) ];
	const G = .5 * (1 - far((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2));
	a1 *= 1 + G; a2 *= 1 + G;
	const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), hue = (a, b) => (Math.atan2(b, a) / rad + 360) % 360, h1 = hue(a1, b1), h2 = hue(a2, b2);
	let dh = h2 - h1;
	if (Math.abs(dh) > 180) dh -= 360 * Math.sign(dh);
	const L = (L1 + L2) / 2, C = (C1 + C2) / 2, h = Math.abs(h1 - h2) <= 180 ? (h1 + h2) / 2 : ((h1 + h2 + 360) / 2) % 360;
	const T = 1 - .17 * cos(h - 30) + .24 * cos(2 * h) + .32 * cos(3 * h + 6) - .2 * cos(4 * h - 63);
	const l = (L2 - L1) / (1 + .015 * (L - 50) ** 2 / Math.sqrt(20 + (L - 50) ** 2)), c = (C2 - C1) / (1 + .045 * C), d = 2 * Math.sqrt(C1 * C2) * sin(dh / 2) / (1 + .015 * C * T);
	return Math.sqrt(l * l + c * c + d * d - 2 * far(C) * sin(60 * Math.exp(-(((h - 275) / 25) ** 2))) * c * d);
}

test('palettes: colours that mean different things look different', () => {
	const light = cssAll(':root'), close = [];
	for (const [ id, pairs ] of Object.entries({
		rosepine: [ [ 'accent', 'err', 15 ], [ 'accent-text', 'err-text', 12 ] ],
		nord: [ [ 'accent', 'info', 15 ], [ 'accent-text', 'info-text', 12 ] ],
		gruvbox: [ [ 'accent', 'warn', 15 ], [ 'accent-text', 'warn-text', 12 ], [ 'warn', 'err', 15 ], [ 'warn-text', 'err-text', 12 ] ],
		oled: [ [ 'v-chart-1', 'v-chart-2', 15 ], [ 'v-chart-2', 'v-chart-5', 15 ] ],
		catppuccin: [ [ 'v-chart-1', 'v-chart-5', 15 ] ]
	})) {
		const own = cssAll(`html[data-vt-palette="${id}"]`), t = Object.assign({}, light, own);
		for (const [ a, b, min ] of pairs) {
			const d = difference(parseColor(t, `var(--${a})`), parseColor(t, `var(--${b})`));
			if (d < min) close.push(`${id} ${a} and ${b}: ${d.toFixed(1)} < ${min}`);
		}
	}
	assert.deepEqual(close, []);
});

test('palettes: what a palette sets for light, it sets for dark too', () => {
	/* its light block is as specific as the base's dark one and comes later, so a value left out of its dark block would be the light one */
	for (const id of runPalette().vp.PALETTES.filter(p => p !== 'vantage')) {
		const own = `html[data-vt-palette="${id}"]`, dark = cssAll(own + '[data-darkmode="true"]');
		assert.deepEqual(Object.keys(cssAll(own)).filter(k => !(k in dark)), [], id);
	}
});

test('palette.js: strict parsing, validation and canonical serialization', () => {
	const { vp } = runPalette();
	assert.equal(vp.validColors('-'), true);
	assert.equal(vp.validColors('accent:38bdf8 ok:10b981 d.surface:0b1020 l.warn:9a5b00'), true);
	for (const bad of [ '', ' ', 'accent:#38bdf8', 'accent:38BDF8', 'accent:12345', 'accent:1234567',
		'foo:123456', 'x.accent:123456', 'accent:123456 accent:654321', 'accent:url(x)', null, 42 ])
		assert.equal(vp.validColors(bad), false, 'rejects ' + JSON.stringify(bad));
	const parsed = vp.parse('l.info:112233 accent:38bdf8 d.surface:0b1020');
	assert.deepEqual(parsed, { 'l.info': '112233', accent: '38bdf8', 'd.surface': '0b1020' });
	assert.equal(vp.serialize(parsed), 'accent:38bdf8 d.surface:0b1020 l.info:112233');
	assert.equal(vp.serialize({}), '-');
	assert.equal(vp.serialize({ accent: '#AABBCC', bogus: '112233', ok: 'nope' }), 'accent:aabbcc');
});

test('palette.js: auto-adapted and per-mode custom colours keep >= 4.5:1 contrast even on extreme inputs', () => {
	const { vp } = runPalette();
	const extremes = [ '000000', 'ffffff', 'ffff00', '00ff00', 'ff0000', '0000ff', 'ff00ff', '00ffff', '808080', 'c8f031', '38bdf8', '112233', 'f5f0e6' ];
	for (const hex of extremes) {
		for (const dark of [ true, false ]) {
			for (const scoped of [ false, true ]) {
				const p = scoped ? (dark ? 'd.' : 'l.') : '';
				const map = {
					[p + 'surface']: hex,
					[p + 'accent']: hex,
					[p + 'ok']: hex,
					[p + 'warn']: hex,
					[p + 'err']: hex,
					[p + 'info']: hex
				};
				const { tokens } = vp.derive('vantage', map, dark);
				const sf = tokens.surface;
				const hover = vp.blend(sf.s3, sf.s1, 0.55);
				const minText = scoped ? 4.5 : 7.0;
				assert.ok(vp.ratio(sf.text, sf.s1) >= minText, `${hex} dark=${dark} scoped=${scoped} text`);
				assert.ok(vp.ratio(sf.text2, sf.s1) >= 4.5, `${hex} dark=${dark} scoped=${scoped} text2`);
				assert.ok(vp.ratio(sf.text3, sf.s1) >= 4.5, `${hex} dark=${dark} scoped=${scoped} text3`);
				const ac = tokens.accent;
				assert.ok(vp.ratio(ac.accentInk, ac.accent) >= 4.5, `${hex} dark=${dark} scoped=${scoped} accentInk/accent`);
				assert.ok(vp.ratio(ac.accentInk, ac.accentHover) >= 4.5, `${hex} dark=${dark} scoped=${scoped} accentInk/hover`);
				assert.ok(vp.ratio(ac.vAccentInk, ac.vAccent) >= 4.5, `${hex} dark=${dark} scoped=${scoped} vAccentInk/vAccent`);
				for (const bg of [ sf.s1, sf.s2, sf.s3, vp.blend(ac.accentSoftRgb, hover, ac.accentSoftA) ])
					assert.ok(vp.ratio(ac.accentText, bg) >= 4.5, `${hex} dark=${dark} scoped=${scoped} accentText`);
				for (const role of [ 'ok', 'warn', 'err', 'info' ]) {
					const st = tokens[role];
					for (const bg of [ sf.s1, sf.s2, sf.s3, vp.blend(st.softRgb, sf.s1, st.softA), vp.blend(st.softRgb, hover, st.softA) ])
						assert.ok(vp.ratio(st.text, bg) >= 4.5, `${hex} dark=${dark} scoped=${scoped} ${role}.text`);
					if (role !== 'ok')
						assert.ok(vp.ratio(st.ink, st.fill) >= 4.5, `${hex} dark=${dark} scoped=${scoped} ${role}.ink`);
				}
			}
		}
	}
	/* Per-mode overrides win over shared auto-adapt in their own mode only */
	const map = { accent: '38bdf8', 'd.accent': 'f43f5e', 'l.accent': '10b981' };
	assert.equal(vp.rgbToHex(vp.derive('vantage', map, true).tokens.accent.accent), 'f43f5e');
	assert.equal(vp.rgbToHex(vp.derive('vantage', map, false).tokens.accent.accent), '10b981');
	/* Flipped per-mode surface (bright white in dark mode) still adapts default preset accent/status */
	const flipped = vp.derive('vantage', { 'd.surface': 'ffffff' }, true).tokens;
	assert.ok(flipped.accent && flipped.err, 're-derives default accent and status when surface flips polarity');
	assert.ok(vp.ratio(flipped.accent.accentText, flipped.surface.s1) >= 4.5);
	assert.ok(vp.ratio(flipped.err.text, flipped.surface.s1) >= 4.5);
});

test('palette.js: boot precedence, inline property cleanup, theme-color meta and Auto system switch', () => {
	/* Admin session (save=yes): router value wins over local own key; per-mode d.surface keeps exact hex */
	const admin = runPalette({
		attrs: { 'data-vt-look-save': 'yes', 'data-vt-look-palette': 'nord', 'data-vt-look-colors': 'accent:38bdf8 d.surface:0b1020', 'data-darkmode': 'true', 'data-theme': 'auto' },
		store: { 'vantage.palette.own': 'gruvbox', 'vantage.colors.own': 'accent:ff0000' }
	});
	assert.equal(admin.attrs['data-vt-palette'], 'nord');
	assert.equal(admin.props['--accent'], 'rgb(56, 189, 248)');
	assert.equal(admin.meta.content, '#0b1020');

	/* Non-admin session (save=no): local own key wins over router */
	const viewer = runPalette({
		attrs: { 'data-vt-look-save': 'no', 'data-vt-look-palette': 'nord', 'data-vt-look-colors': 'accent:38bdf8', 'data-darkmode': 'true', 'data-theme': 'auto' },
		store: { 'vantage.palette.own': 'oled', 'vantage.colors.own': 'accent:f43f5e' }
	});
	assert.equal(viewer.attrs['data-vt-palette'], 'oled');
	assert.equal(viewer.props['--accent'], 'rgb(244, 63, 94)');
	assert.equal(viewer.meta.content, '#000000');

	/* System switches from dark to light under Theme=Auto (login page too) */
	viewer.flipSystem(false);
	assert.equal(viewer.attrs['data-darkmode'], 'false');
	assert.equal(viewer.meta.content, '#f2f4f7');

	/* Resetting to default vantage + '-' clears every inline override */
	viewer.vp.apply({ palette: 'vantage', colors: '-' });
	assert.equal(viewer.attrs['data-vt-palette'], undefined);
	assert.deepEqual(Object.keys(viewer.props), []);
	assert.equal(viewer.meta.content, '#e9ecef');
});

test('Appearance Colors tab: live preview on input writes no UCI, commit on change writes once, Reset clears', async () => {
	require('./luci-stub');
	const { FNode, append } = require('./dom-stub');
	const E = (tag, attrs, content) => {
		const el = new FNode(tag);
		if (attrs) for (const [ k, v ] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
		if (Array.isArray(content)) append(el, content);
		return el;
	};
	const writes = [];
	const store = {};
	const root = E('html', { 'data-darkmode': 'true', 'data-theme': 'dark', 'data-vt-look-save': 'yes' });
	const props = Object.create(null);
	root.style = { setProperty: (k, v) => { props[k] = String(v); }, removeProperty: k => { delete props[k]; } };
	const meta = { content: '#0d0e10', getAttribute: k => k === 'content' ? meta.content : null, setAttribute: (k, v) => { if (k === 'content') meta.content = v; } };
	const doc = {
		documentElement: root,
		body: E('body', { 'class': 'vt-auth' }),
		activeElement: null,
		addEventListener() {},
		querySelector: sel => sel === 'meta[name="theme-color"]' ? meta : null,
		getElementById: () => null,
		createElement: t => new FNode(t),
		createElementNS: (_, t) => new FNode(t),
		createTextNode: s => String(s)
	};
	const win = {
		localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
		matchMedia: () => ({ matches: true, addEventListener() {} }),
		getComputedStyle: () => ({ getPropertyValue: () => '', fontSize: '16px', direction: 'ltr' }),
		addEventListener() {},
		dispatchEvent() {},
		innerWidth: 1280, innerHeight: 900,
		setTimeout, clearTimeout
	};
	new Function('window', 'document', PALETTE_JS)(win, doc);
	const rpc = {
		declare: ({ method }) => async (c, sec, vals) => {
			if (method === 'set') writes.push([ c, sec, vals ]);
			return {};
		}
	};
	const mod = new Function('L', 'ui', 'rpc', 'host', 'E', 'window', 'document', 'localStorage', 'navigator', '_', 'setTimeout', 'clearTimeout',
		MENU_JS.replace(/^\s*'require\s+[^']+';\s*$/gm, '').replace(/return baseclass\.extend\(/, 'return (') + '\n')(
		{ env: {}, url: (...p) => '/' + p.join('/') },
		{ menu: { getChildren: () => [] } },
		rpc, {}, E, win, doc, win.localStorage, {}, s => s, setTimeout, clearTimeout
	);
	const shell = Object.assign(Object.create(mod), { root, hasDashboard: () => false });
	const gear = E('button');
	gear.getBoundingClientRect = () => ({ top: 0, bottom: 40, left: 0, right: 40, width: 40, height: 40 });
	shell.openAppearance(gear);

	/* Switch to Colors tab */
	const colorsTab = shell.appearTabs.find(t => t.tab.getAttribute('id') === 'vt-tab-colors');
	assert.ok(colorsTab, 'Colors tab exists');
	colorsTab.tab.on.click();

	/* Pick Nord predefined palette -> persists to vantage_theme.appearance */
	const all = n => [ n ].concat(...(n.children || []).map(all));
	const nord = all(shell.appear).find(e => e.tagName === 'INPUT' && e.attrs.name === 'vt-palette' && e.attrs.value === 'nord');
	nord.checked = true;
	nord.on.change();
	await shell.lookChain;
	assert.equal(root.getAttribute('data-vt-palette'), 'nord');
	assert.deepEqual(writes[0], [ 'vantage_theme', 'appearance', { palette: 'nord' } ]);

	/* Drag Accent picker (input): live preview updates root style, zero UCI writes */
	const acRow = shell.colorRows.accent;
	acRow.pick.value = '#38bdf8';
	acRow.pick.on.input();
	assert.equal(props['--accent'], 'rgb(56, 189, 248)');
	assert.equal(writes.length, 1, 'live drag does not write router flash');

	/* Release Accent picker (change): commits once */
	acRow.pick.on.change();
	await shell.lookChain;
	assert.equal(writes.length, 2);
	assert.deepEqual(writes[1], [ 'vantage_theme', 'appearance', { colors: 'accent:38bdf8' } ]);

	/* Switch scope to Light -> note warns about editing light while viewing dark, writes l.warn */
	const lightScope = all(shell.appear).find(e => e.tagName === 'INPUT' && e.attrs.name === 'vt-clr-scope' && e.attrs.value === 'light');
	lightScope.checked = true;
	lightScope.on.change();
	assert.match(shell.colorNote.textContent, /light mode overrides while dark mode is active/);
	shell.colorRows.warn.pick.value = '#d97706';
	shell.colorRows.warn.pick.on.change();
	await shell.lookChain;
	assert.deepEqual(writes[2], [ 'vantage_theme', 'appearance', { colors: 'accent:38bdf8 l.warn:d97706' } ]);

	/* Reset clears active scope first, then clears all */
	shell.colorResetBtn.on.click();
	await shell.lookChain;
	assert.deepEqual(writes[3], [ 'vantage_theme', 'appearance', { colors: 'accent:38bdf8' } ]);
	shell.colorResetBtn.on.click();
	await shell.lookChain;
	assert.deepEqual(writes[4], [ 'vantage_theme', 'appearance', { colors: '-' } ]);
	assert.equal(props['--accent'], undefined);

	/* Switch back to Auto scope: typing a valid hex live-previews and closing Appearance flushes it */
	const autoScope = all(shell.appear).find(e => e.tagName === 'INPUT' && e.attrs.name === 'vt-clr-scope' && e.attrs.value === 'auto');
	autoScope.checked = true;
	autoScope.on.change();
	acRow.hex.value = '#f43f5e';
	acRow.hex.on.input();
	assert.equal(props['--accent'], 'rgb(244, 63, 94)');
	assert.equal(writes.length, 5, 'debounced hex input waits before writing');
	shell.closeAppearance(false);
	await shell.lookChain;
	assert.equal(writes.length, 6, 'closing Appearance flushes pending custom color');
	assert.deepEqual(writes[5], [ 'vantage_theme', 'appearance', { colors: 'accent:f43f5e' } ]);
});

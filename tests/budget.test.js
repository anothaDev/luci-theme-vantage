'use strict';
/* Performance budgets for SPEC goal 5 ("works on a 128 MB device, first
   paint under 1 s on the device's own web server"): byte ceilings per
   shipped file, whole-package ceilings for what a browser may fetch, a
   compile-cost proxy for every shipped script, and the poll-request
   shapes asserted from the source (what one poll of the dashboard and of
   the access-points page asks, and the caps that keep them bounded).
   The numbers, how they were set and how to tighten them: docs/DEV-TOOLS.md.
   Plain node, no dependencies, no browser: the runtime measurements
   (DOM size, request counts on a real page) need the visual harness the
   same note describes and does not build yet. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const KiB = 1024;

/* ---------------------------------------------------------- the budgets */

/* Bytes as committed. The CSS ships unminified (LUCI_MINIFY_CSS:=0,
   modern syntax); the JS may go through LuCI's jsmin in builds but is
   measured as committed, so a budget never depends on the build. Set
   from 2026-12 sizes with headroom for work in flight; ratchet them
   down after a cleanup that removes real code, and raise one only in a
   commit saying what the feature costs (docs/DEV-TOOLS.md). */
const FILE_BUDGETS = {
	/* theme */
	'luci-theme-vantage/htdocs/luci-static/vantage/vantage.css': 220 * KiB,
	'luci-theme-vantage/htdocs/luci-static/vantage/icons.css': 12 * KiB,
	'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js': 165 * KiB,
	'luci-theme-vantage/htdocs/luci-static/resources/vantage-theme/nftflow.js': 30 * KiB,
	'luci-theme-vantage/htdocs/luci-static/resources/vantage-theme/nftmodel.js': 16 * KiB,
	'luci-theme-vantage/htdocs/luci-static/resources/vantage-theme/host.js': 8 * KiB,
	'luci-theme-vantage/htdocs/luci-static/vantage/login.js': 14 * KiB,
	/* dashboard */
	'luci-app-vantage/htdocs/luci-static/resources/view/vantage/overview.js': 400 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/view/vantage/firewall.js': 28 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/model.js': 140 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/app.css': 150 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/fwglance.js': 60 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/insight.js': 26 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/backdrop.js': 24 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/names.js': 20 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/layout.js': 20 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/series.js': 16 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/fmt.js': 12 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/wifi.js': 12 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/wires.js': 12 * KiB,
	'luci-app-vantage/htdocs/luci-static/resources/vantage/oui.js': 12 * KiB,
	/* access points add-on */
	'luci-app-vantage-aps/htdocs/luci-static/resources/view/vantage/aps.js': 48 * KiB,
	'luci-app-vantage-aps/htdocs/luci-static/resources/vantage/aps.css': 10 * KiB
};

/* Everything a browser may have to fetch from a package's htdocs,
   counted together: the theme's includes the generated icon set (both
   colour modes) and the two woff2 files, which only a page showing a
   fixed-width text loads. */
const PACKAGE_BUDGETS = {
	'luci-theme-vantage/htdocs': 700 * KiB,
	'luci-app-vantage/htdocs': 900 * KiB,
	'luci-app-vantage-aps/htdocs': 60 * KiB
};

/* Parsing every shipped script with V8 must stay under this, averaged
   over five runs of the whole set. Workstation V8, not a router's: a
   tripwire against an order-of-magnitude change (a bundle, a vendored
   library), not a device measurement (docs/DEV-TOOLS.md). Today's set
   parses in well under 10 ms cold; the budget leaves room for slow CI
   machines and for growth, and fails only on an order of magnitude. */
const COMPILE_BUDGET_MS = 100;

/* ------------------------------------------------------------- helpers */

function walkJs(dir, out) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walkJs(p, out);
		else if (e.name.endsWith('.js')) out.push(p);
	}
	return out;
}

function dirBytes(dir) {
	let total = 0;
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		total += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
	}
	return total;
}

const rel = p => path.relative(ROOT, p);

/* ------------------------------------------------------- byte budgets */

test('every shipped CSS/JS file is under its byte budget', () => {
	const over = [];
	for (const [ f, budget ] of Object.entries(FILE_BUDGETS)) {
		const size = fs.statSync(path.join(ROOT, f)).size;
		if (size > budget) over.push(`${f}: ${(size / KiB).toFixed(0)} KiB > ${(budget / KiB).toFixed(0)} KiB`);
	}
	assert.deepEqual(over, [], 'shipped files over budget');
	/* a file with no budget is a file nobody is watching: every shipped
	   script and stylesheet must be in the list */
	const shipped = [];
	for (const pkg of [ 'luci-theme-vantage', 'luci-app-vantage', 'luci-app-vantage-aps' ]) {
		const dir = path.join(ROOT, pkg, 'htdocs');
		if (fs.existsSync(dir)) walkJs(dir, shipped);
		(function findCss(d) {
			for (const e of fs.readdirSync(d, { withFileTypes: true })) {
				const p = path.join(d, e.name);
				if (e.isDirectory()) findCss(p);
				else if (e.name.endsWith('.css')) shipped.push(p);
			}
		})(dir);
	}
	const unwatched = shipped.map(rel).filter(f => !Object.prototype.hasOwnProperty.call(FILE_BUDGETS, f));
	assert.deepEqual(unwatched, [], 'shipped files without a budget (add one, or list why not)');
});

test('each package\'s htdocs is under its whole-package byte budget', () => {
	const over = [];
	for (const [ dir, budget ] of Object.entries(PACKAGE_BUDGETS)) {
		const size = dirBytes(path.join(ROOT, dir));
		if (size > budget) over.push(`${dir}: ${(size / KiB).toFixed(0)} KiB > ${(budget / KiB).toFixed(0)} KiB`);
	}
	assert.deepEqual(over, []);
});

/* ------------------------------------------- compile cost (the proxy) */

test('every shipped script parses (vm), and the whole set stays under the compile budget', () => {
	const files = [];
	for (const pkg of [ 'luci-theme-vantage', 'luci-app-vantage', 'luci-app-vantage-aps' ]) {
		const dir = path.join(ROOT, pkg, 'htdocs');
		if (fs.existsSync(dir)) walkJs(dir, files);
	}
	assert.ok(files.length >= 19, `found the shipped scripts (${files.length})`);
	/* LuCI hands each file to the browser as a script of its own; the
	   app's files are wrapped like a module body, where a top-level
	   return is legal (view.extend at the end of overview.js) */
	const scripts = files.map(f => ({ f, src: fs.readFileSync(f, 'utf8') }));
	for (const { f, src } of scripts) {
		const wrapped = `(function(){'use strict';\n${src}\n})`;
		assert.doesNotThrow(() => new vm.Script(wrapped, { filename: rel(f) }), `${rel(f)} parses`);
	}
	const runs = 5;
	const start = process.hrtime.bigint();
	for (let i = 0; i < runs; i++)
		for (const { f, src } of scripts)
			new vm.Script(`(function(){'use strict';\n${src}\n})`, { filename: f });
	const ms = Number(process.hrtime.bigint() - start) / 1e6 / runs;
	assert.ok(ms < COMPILE_BUDGET_MS, `parsing all shipped scripts took ${ms.toFixed(1)} ms (budget ${COMPILE_BUDGET_MS})`);
});

/* ------------------------------------------------- poll shapes (source) */

const VIEW = fs.readFileSync(path.join(ROOT, 'luci-app-vantage/htdocs/luci-static/resources/view/vantage/overview.js'), 'utf8');
const APS = fs.readFileSync(path.join(ROOT, 'luci-app-vantage-aps/htdocs/luci-static/resources/view/vantage/aps.js'), 'utf8');
const SHELL = fs.readFileSync(path.join(ROOT, 'luci-theme-vantage/htdocs/luci-static/resources/menu-vantage.js'), 'utf8');

test('the dashboard\'s full poll asks the same calls it asks today', () => {
	/* fetch(): one Promise.all of the poll's own calls. The shape is
	   pinned so a new call in the loop is a decision (AGENTS.md rule 6's
	   way), not a surprise on a 128 MB device. Nine calls: system info,
	   /proc/stat, the interface dump, the device status, and (slow poll)
	   the Wi-Fi state, the host hints, the temperatures, the wired hosts
	   and the routes. Everything else is conditional or its own request:
	   askCollector, askWireguard, askUpnp, askTiles, takeTraffic,
	   askSwitch, and the per-interface loop below. */
	const fetchBody = VIEW.slice(VIEW.indexOf('\tfetch: function()'), VIEW.indexOf('\tinitState: function('));
	const asked = [ ...fetchBody.slice(0, fetchBody.indexOf(']).then(')).matchAll(/L\.resolveDefault\((call[A-Z]\w*)\(/g) ].map(m => m[1]);
	assert.deepEqual([ ...new Set(asked) ].sort(), [
		'callDevs', 'callHints', 'callIfDump', 'callInfo', 'callRead', 'callRoutes', 'callThermal', 'callWired', 'callWifi'
	].sort(), 'the full poll\'s calls changed: update the test with the commit that adds them, saying what each costs');
	/* the per-interface loop: assoclist every poll, hostapd's status
	   every poll, its client list and the radios' iwinfo/survey only with
	   the slow part and only where due */
	assert.match(fetchBody, /per\.push\(L\.resolveDefault\(callAssoc\(ifn\)/, 'the poll still asks each interface\'s assoclist');
	assert.match(fetchBody, /if \(slow\) per\.push\(hostapd\(ifn, 'get_clients'\)/, 'hostapd\'s client list still rides the slow poll');
	assert.match(fetchBody, /per\.push\(hostapd\(ifn, 'get_status'\)/, 'hostapd\'s status still goes every poll');
	assert.match(fetchBody, /if \(slow && \(radioFirst\[ifn\] \|\| !hapdKnown\[ifn\]\) && iwDue\(ifn\)\)/, 'iwinfo still asks only when due, on the slow poll');
	assert.match(fetchBody, /if \(slow && surveyFor\[ifn\]\)/, 'the survey still rides the slow poll, once per radio');
	/* the swconfig state: at most four switches, at most every SWITCH_MS */
	assert.match(VIEW, /due\.slice\(0, 4\)\.forEach/, 'the poll still caps the swconfig state calls at four');
});

test('the dashboard\'s lanes keep their caps and their rates', () => {
	assert.match(VIEW, /var POLL_S = 5;/, 'the full poll is every 5 s');
	assert.match(VIEW, /var FAST_S = 2;/, 'the fast lane is every 2 s');
	/* the fast lane: two small reads, /proc/stat and the uplink
	   device's counters, and nothing else */
	const fast = VIEW.slice(VIEW.indexOf('\tfastSample: function()'), VIEW.indexOf('\trefreshRates: function()'));
	assert.match(fast, /L\.resolveDefault\(callRead\('\/proc\/stat'\), ''\)/, 'the fast lane still reads /proc/stat');
	assert.match(fast, /L\.resolveDefault\(callDev\(n\), null\)/, 'the fast lane still reads the uplink device\'s counters');
	assert.equal((fast.match(/call[A-Z]\w*\(/g) || []).length, 2, 'the fast lane asks nothing else');
	/* the client-rates lane: RATES_MAX calls at most, and it asks
	   nothing unless Client rates is picked */
	assert.match(VIEW, /var RATES_MAX = 16;/, 'the rates lane still caps itself at 16 calls');
	const rates = VIEW.slice(VIEW.indexOf('\tratesWant: function('), VIEW.indexOf('\toverRates: function('));
	assert.match(rates, /ifs = ifs\.slice\(0, RATES_MAX\);/, 'the rates lane still cuts its interfaces at RATES_MAX');
	assert.match(rates, /ports\.slice\(0, RATES_MAX - ifs\.length\)/, 'the rates lane still cuts its ports at what is left');
	/* the lanes: exactly three poll.add, the two fast ones and the full
	   poll; a fourth lane is a new request every few seconds */
	const lanes = [ ...VIEW.matchAll(/poll\.add\(/g) ];
	assert.equal(lanes.length, 3, 'the dashboard still runs three poll lanes');
	/* the slow parts keep their 30 s floors */
	for (const m of [ 'LOW_SLOW_MS', 'IWINFO_MS', 'HINTS_MS', 'SWITCH_MS', 'UPNP_MS' ])
		assert.match(VIEW, new RegExp(`var ${m} = 30 \\* 1000;`), `${m} still 30 s`);
	/* no poll at all in a hidden tab: refresh() returns at once */
	const refresh = VIEW.slice(VIEW.indexOf('\trefresh: function()'), VIEW.indexOf('\tidle: function()'));
	assert.match(refresh, /if \(document\.hidden\) \{ this\.st\.paused = true;/, 'a hidden tab still polls nothing');
});

test('the access-points page polls two calls every 5 s and nothing else', () => {
	assert.match(APS, /poll\.add\(L\.bind\(this\.refresh, this\), 5\);/, 'the page still polls every 5 s');
	const refresh = APS.slice(APS.indexOf('\trefresh: function()'), APS.indexOf('\tpaint: function()'));
	const asked = [ ...refresh.matchAll(/L\.resolveDefault\((call[A-Z]\w*)\(/g) ].map(m => m[1]);
	assert.deepEqual([ ...new Set(asked) ].sort(), [ 'callReport', 'callStatus' ], 'the poll asks the pairing state and the report only');
	assert.equal((refresh.match(/call[A-Z]\w*\(/g) || []).length, 2, 'and nothing else');
});

test('the theme\'s shell asks nothing per poll: no poll loop in menu-vantage.js', () => {
	/* the shell fetches the menu (served by the device), system board
	   once for the host chip, and the update list only when the option
	   is on and a day is old; it has no poll of its own. A poll.add or a
	   repeating setInterval here would run on every page of the router. */
	assert.equal((SHELL.match(/poll\.add\(/g) || []).length, 0, 'the shell adds no poll lane');
	const repeating = [ ...SHELL.matchAll(/setInterval\(/g) ];
	assert.equal(repeating.length, 0, 'the shell starts no repeating timer');
	/* the update check stays behind its option and its once-a-day gate */
	assert.match(SHELL, /vantage\.update\.auto/, 'the daily update check is still the option it is');
});

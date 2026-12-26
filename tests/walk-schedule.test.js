'use strict';
/* The Wi-Fi walk test (#306) on the dashboard's own schedule: the full
   poll every 5 s, the 2 s lanes (Client rates' or the walk's own), and
   the access points' reports, one clock driving the same callbacks in
   the order the view adds them to LuCI's poll. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');
const { handleUbus } = require('../dev/e2e/harness');

const MAC = '00:00:5e:00:53:03', IFN = 'phy1-ap0', AP = '0123456789abcdef', start = 1800000000000;

/* c.rates: Client rates every 2 s or 5 s; c.reports: [ s ] when the
   access point made one, listing the client from c.moved on */
async function dashboard(c, run) {
	const before = { L: global.L, document: global.document, window: global.window };
	const now = Date.now;
	Object.assign(c, { t: 0, calls: [], hidden: false });
	/* c.drift(s): how many ms late the tick at s runs */
	Date.now = () => start + c.t * 1000 + (c.drift ? c.drift(c.t) : 0);
	const attrs = { 'data-vt-rates': String(c.rates), 'data-vt-power': c.low ? 'low' : null };
	global.document = { get hidden() { return c.hidden; }, documentElement: { getAttribute: k => attrs[k] === undefined ? null : attrs[k] } };
	global.window = { setTimeout: () => 1 };
	global.L = { env: { sessionid: 'abcdabcd12345678' }, resolveDefault: (p, d) => p.catch(() => d) };
	const rpc = { declare: o => async (...args) => {
		const { object, method } = o;
		const params = Object.fromEntries((o.params || []).map((k, i) => [ k, args[i] ]));
		c.calls.push({ object, method, params });
		/* c.down(s): the router answers nothing on that tick */
		if (c.down && c.down(c.t)) throw new Error('timeout');
		if (object === 'session') return params.object === 'luci-app-vantage-aps-view' || !params.object ? (params.object ? true : { ubus: {} }) : false;
		const poll = 1 + Math.floor(c.t / 5);
		const { result } = handleUbus({ params: [ '', object, method, params ] }, { baseS: start / 1000 - 5, tick: poll }, { scenario: 'ap', poll });
		let answer = result.length === 1 ? result[0] : result[1];
		if (object === 'file') answer = { data: 'cpu  ' + (5000 + c.t * 25) + ' 0 0 ' + (8000 + c.t * 75) + ' 0 0 0 0\n' };
		if (object.startsWith('hostapd.')) answer = method === 'get_clients' ? { clients: {} } : { bssid: '02:00:5e:10:00:01' };
		if (object === 'luci.vantage.ports') answer = { v: 1, state: 'none', ports: {} };
		if (method === 'routes') answer = { routes: [ { family: 4, dev: 'eth1', metric: 0 } ] };
		/* this router lists the client all along, also after it left */
		if (method === 'assoclist' && answer && Array.isArray(answer.results))
			answer.results.forEach(s => { if (s.mac.toLowerCase() === MAC) s.connected_time = 3600 + c.t; });
		if (object === 'vantage.collector') {
			const made = (c.reports || []).filter(s => s <= c.t).pop();
			answer.aps = answer.aps.slice(0, 1).map(a => Object.assign({}, a, { age: made == null ? 0 : c.t - made }));
			if (made != null && made >= c.moved)
				answer.aps[0].report = Object.assign({}, answer.aps[0].report, { stations: [ { mac: MAC, ifname: 'phy0-ap0', signal: -60, connected: made - c.moved } ] });
		}
		if (o.expect) {
			const [ key, fallback ] = Object.entries(o.expect)[0];
			if (key) answer = answer?.[key];
			if (answer == null || typeof answer !== typeof fallback) answer = fallback;
		}
		return o.filter ? o.filter(answer) : answer;
	} };
	try {
		const view = load('view.vantage.overview', { rpc, view: { extend: x => x }, ui: { menu: { load: async () => null } }, poll: { active: () => true } });
		const walk = load('vantage.walk');
		const v = c.view = Object.assign(Object.create(view), { paint() {}, paintLive() {}, paintFast() {}, paintRates() {}, resolveMore() {} });
		const raw = await v.fetch();
		v.initState({ raw });
		v.ingest(raw);
		v.el = {};
		v.ui = { drawer: null };
		v.inputAt = v.fullAt = Date.now();
		v.walk = c.walking === false ? null : Object.assign(walk.create(MAC, '12345678', Date.now()), { fast: true });
		c.step = async t => {
			c.t = t;
			c.calls = [];
			const jobs = [];
			/* the order view.vantage.overview adds them in */
			if (t % 2 === 0) jobs.push(v.refreshFast(), v.refreshRates(), v.refreshWalk());
			if (t % 5 === 0) jobs.push(v.refresh());
			await Promise.all(jobs);
			return c.calls;
		};
		return await run(c, v);
	} finally {
		Date.now = now;
		Object.assign(global, before);
	}
}

const lists = calls => calls.filter(r => r.method === 'assoclist' && r.params.device === IFN).length;

for (const rates of [ 2, 5 ]) {
	test('walk schedule, Client rates every ' + rates + ' s: the walk adds no second read of a list on a tick, and its readings are 2 s apart', async () => {
		/* the reads of the client's list on each tick of the second minute,
		   without the walk and with it */
		const reads = walking => dashboard({ rates, walking }, async (c, v) => {
			const out = [];
			for (let s = 1; s <= 120; s++) { const n = lists(await c.step(s)); if (s > 60) out.push(n); }
			return { out, w: v.walk };
		});
		const base = await reads(false), { out, w } = await reads(true);
		out.forEach((n, i) => {
			const s = 61 + i;
			/* a full poll's tick (Client rates may read beside it, as without the walk) */
			if (s % 5 === 0) assert.equal(n, base.out[i], 'tick ' + s);
			else assert.equal(n, s % 2 === 0 ? 1 : 0, 'tick ' + s);
		});
		const t = w.samples.map(x => x[0] / 1000), late = t.filter(x => x > 60);
		assert.ok(t.every((x, i) => !i || x - t[i - 1] >= 2), 'at least 2 s apart: ' + t.join(' '));
		assert.equal(late.length, 30, late.join(' '));
		assert.deepEqual([ w.gaps, w.open ], [ [], null ]);
	});

	test('walk schedule, Client rates every ' + rates + ' s: a client that moves to an access point the router still lists is one change', () => dashboard({ rates, moved: 6, reports: [ 7, 17, 27, 37 ] }, async (c, v) => {
		for (let s = 1; s <= 45; s++) await c.step(s);
		const w = v.walk, moves = load('vantage.walk').summary(w).moves;
		assert.equal(moves.length, 1, JSON.stringify(w.samples));
		assert.deepEqual([ moves[0].from, moves[0].to ], [ '', 'doc-ap-hall' ]);
		/* no reading of this router after the report that says it left */
		assert.ok(w.samples.every(x => w.srcs[x[2]].ap || x[0] <= 10000), JSON.stringify(w.samples));
		assert.ok(w.samples.filter(x => w.srcs[x[2]].ap).length >= 3);
	}));
}

/* Low-power router, nobody touching the page after the walk began: the
   full poll every 30 s from 5 min on, on the first tick after that */
for (const [ name, drift ] of [ [ 'a millisecond late', s => s >= 330 ? 1 : 0 ], [ 'one a millisecond early, so a tick later', s => s === 330 ? -1 : 0 ] ]) {
	test('walk schedule, Low-power router going idle, its polls ' + name + ': no gap', () => dashboard({ rates: 5, low: true, drift }, async (c, v) => {
		for (let s = 1; s <= 380; s++) await c.step(s);
		assert.ok(v.idle(), 'idle by then');
		const t = v.walk.samples.map(x => x[0]);
		assert.ok(t.some(x => x > 330000), 'polled while idle: ' + t.slice(-5).join(' '));
		assert.deepEqual([ v.walk.gaps, v.walk.open ], [ [], null ]);
	}));
}

/* Input wakes the view between the early tick and its retry. The wait
   was idle even though the view is active when the reading arrives. */
test('walk schedule: waking after an early idle tick keeps a continuous trace', () =>
	dashboard({ rates: 5, low: true, drift: s => s === 330 ? -1 : 0 }, async (c, v) => {
		for (let s = 1; s <= 331; s++) await c.step(s);
		assert.ok(v.idle());
		v.noteInput();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(v.idle(), false);
		assert.ifError(v.st.lastErr);
		assert.deepEqual(v.walk.samples.slice(-2).map(p => p[0]), [ 300000, 331000 ]);
		assert.deepEqual([ v.walk.gaps, v.walk.open ], [ [], null ]);
		assert.equal(load('vantage.walk').runs(v.walk).length, 1);
	}));

/* The chart and export must agree on both ends of a missing interval. */
function checkOutage(w, last, back) {
	const walk = load('vantage.walk'), runs = walk.runs(w);
	assert.equal(w.open, null);
	assert.equal(runs.length, 2, 'no line across the outage');
	assert.equal(runs[0].pts.at(-1)[0], last * 1000);
	assert.equal(runs[1].pts[0][0], back * 1000);
	assert.deepEqual(walk.exported(w, false).gaps, [ { from: last, to: back, why: 'missing' } ]);
}

/* in use, every full poll failing for half a minute: three missed
   polls are a gap, as without Low-power */
for (const back of [ 65, 70 ]) test('walk schedule, Low-power router in use: polls failing from 35 s and back at ' + back + ' s are a gap', () => dashboard({ rates: 5, low: true, down: s => s >= 35 && s < back }, async (c, v) => {
	const failed = [];
	for (let s = 1; s <= back + 5; s++) {
		if (s % 10 === 0) v.inputAt = Date.now();
		const calls = await c.step(s);
		if (c.down(s) && calls.length) {
			assert.equal(v.st.lastErr?.message, 'no answer');
			failed.push(s);
		}
	}
	assert.deepEqual(failed, back === 65 ? [ 35, 40, 45, 50, 55, 60 ] : [ 35, 40, 45, 50, 55, 60, 65 ]);
	assert.ifError(v.st.lastErr);
	assert.ok(!v.idle());
	assert.deepEqual(v.walk.gaps, [ [ 30000, back * 1000, 'missing' ] ]);
	checkOutage(v.walk, 30, back);
}));

test('walk schedule, Low-power router idle: one failed read breaks the trace and export', () =>
	dashboard({ rates: 5, low: true, down: s => s > 330 && s < 390 }, async (c, v) => {
		for (let s = 1; s <= 330; s++) await c.step(s);
		assert.ok(v.idle());
		assert.ifError(v.st.lastErr);
		for (let s = 331; s < 390; s++) {
			const calls = await c.step(s);
			if (s === 360) {
				assert.ok(calls.some(r => r.object === 'system' && r.method === 'info'));
				assert.equal(v.st.lastErr?.message, 'no answer');
			}
			else assert.deepEqual(calls, [], 'idle tick ' + s);
		}
		await c.step(390);
		assert.ifError(v.st.lastErr);
		checkOutage(v.walk, 330, 390);
	}));

test('walk schedule, Low-power router idle: a poll that really did not come is still a gap', () => dashboard({ rates: 5, low: true }, async (c, v) => {
	for (let s = 1; s <= 330; s++) await c.step(s);
	/* the timers stop for a minute */
	for (let s = 391; s <= 430; s++) await c.step(s);
	assert.equal(v.walk.gaps.length, 1, JSON.stringify(v.walk.gaps));
	assert.equal(v.walk.gaps[0][2], 'missing');
}));

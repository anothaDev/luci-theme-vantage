'use strict';
/* Count the dashboard's steady-state calls with the E2E fixtures, one
   minute after load. The clock drives the same callbacks as LuCI. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');
const { handleUbus } = require('../dev/e2e/harness');

async function dashboard(scenario, low, run, setup) {
	const before = { L: global.L, document: global.document, window: global.window };
	const now = Date.now, start = 1800000000000;
	const c = { t: 0, low, calls: [], change() {} };
	if (setup) setup(c);
	Date.now = () => start + c.t * 1000;
	global.document = { hidden: false, documentElement: { getAttribute: k => k === 'data-vt-power' && c.low ? 'low' : null } };
	global.window = { setTimeout: () => 1 };
	global.L = { env: {}, resolveDefault: (p, d) => p.catch(() => d) };
	const rpc = { declare: o => async (...args) => {
		const { object, method } = o;
		const params = Object.fromEntries((o.params || []).map((k, i) => [ k, args[i] ]));
		c.calls.push({ object, method, params });
		/* No add-ons, an AP with two radios and three networks, or a
		   router with a switch and a second WAN. */
		if (object === 'session') return params.object ? false : { ubus: {} };
		const req = { params: [ '', object, method, params ] };
		const poll = 1 + c.t / 5;
		const state = { baseS: start / 1000 - 5, tick: poll };
		const { result } = handleUbus(req, state, { scenario, poll });
		let answer = result.length === 1 ? result[0] : result[1];
		if (object === 'file') answer = { data: 'cpu  ' + (5000 + c.t * 25) + ' 0 0 ' + (8000 + c.t * 75) + ' 0 0 0 0\n' };
		if (object.startsWith('hostapd.'))
			answer = method === 'get_clients' ? { clients: {} } : { bssid: '02:00:5e:10:00:01' };
		if (scenario === 'ap' && method === 'wireless') {
			answer.radio0.interfaces.push(answer.radio2.interfaces[0]);
			delete answer.radio2;
		}
		if (object === 'luci.vantage.ports') answer = { v: 1, state: 'none', ports: {} };
		if (method === 'routes' && scenario !== 'weighted') answer = { routes: [ { family: 4, dev: 'eth1', metric: 0 } ] };
		await c.change(object, method, answer);
		if (o.expect) {
			const [ key, fallback ] = Object.entries(o.expect)[0];
			if (key) answer = answer?.[key];
			if (answer == null || typeof answer !== typeof fallback) answer = fallback;
		}
		return o.filter ? o.filter(answer) : answer;
	} };
	try {
		const view = load('view.vantage.overview', { rpc, view: { extend: x => x }, ui: { menu: { load: async () => null } }, poll: { active: () => true } });
		const v = c.view = Object.assign(Object.create(view), { paint() {}, paintLive() {}, paintFast() {}, resolveMore() {} });
		const raw = await v.fetch();
		v.initState({ raw });
		v.ingest(raw);
		v.el = {};
		v.inputAt = v.fullAt = Date.now();
		c.step = async t => {
			c.t = t;
			c.calls = [];
			const jobs = [];
			if (t % 2 === 0) jobs.push(v.refreshFast(), v.refreshRates());
			if (t % 5 === 0) jobs.push(v.refresh());
			await Promise.all(jobs);
			assert.ifError(v.st.lastErr);
			return c.calls;
		};
		await run(c, v);
	} finally {
		Date.now = now;
		Object.assign(global, before);
	}
}

test('poll budget: active two-radio dashboard, measured CPU and uplink, no fast calls after warm-up in Low-power', async t => {
	for (const low of [ false, true ]) await dashboard('ap', low, async (c, v) => {
		const calls = [];
		for (let s = 0; s <= 120; s++) {
			const batch = await c.step(s);
			if (s > 60) calls.push(...batch);
		}
		t.diagnostic((low ? 'Low-power' : 'Standard') + ': ' + calls.length + ' RPCs/min');
		assert.equal(v.cpuShown().pct, 25);
		assert.deepEqual(v.st.uplinkRate, { rx: 3520000, tx: 928000 });
		assert.equal(calls.filter(r => r.params.name === 'eth1').length, low ? 0 : 30);
		assert.equal(calls.length, low ? 106 : 264);
	});
});

test('Low-power: flapping addresses use the same three reads once and stay within the five-second budget', () => dashboard('ap', true, async (c, v) => {
	c.change = (object, method, reply) => {
		if (method === 'dump') reply.interface[0]['ipv4-address'][0].address = c.t % 10 ? '203.0.113.11' : '203.0.113.10';
	};
	let count = 0;
	for (let s = 0; s <= 120; s++) {
		const calls = await c.step(s);
		if (s <= 60) continue;
		count += calls.length;
		if (s % 5) continue;
		assert.equal(v.m.uplink.ipv4[0], s % 10 ? '203.0.113.11/24' : '203.0.113.10/24');
		for (const obj of [ 'network.interface', 'network.device', 'system' ])
			assert.equal(calls.filter(r => r.object === obj).length, 1, obj);
		assert.equal(calls.filter(r => r.method === 'routes').length, 1);
	}
	assert.equal(count, 154);
}));

test('Low-power: losing carrier alone on either WAN invalidates weights even with a healthy DSA conduit', () => dashboard('weighted', true, async (c, v) => {
	let fault;
	c.change = (object, method, data) => {
		if (object !== 'network.device') return;
		data.eth0 = { ...data.eth1, carrier: true };
		Object.assign(data.eth1, { devtype: 'dsa', 'hw-tc-offload': true, conduit: 'eth0' });
		if (fault === 'secondary') data['eth2.30'].carrier = false;
		if (fault === 'primary') data.eth1.carrier = false;
		if (fault === 'duplex') data.eth1.speed = '100H';
	};
	const weights = () => v.m.uplinks.map(x => x.routeWeight);
	const health = () => v.st.health.find(x => x.id === 'uplink').value;
	await c.step(10);
	assert.equal(v.m.uplink.statsDev, 'eth0');
	assert.deepEqual(weights(), [ 2, 1 ]);
	fault = 'secondary';
	await c.step(15);
	assert.deepEqual(weights(), [ undefined, undefined ]);
	fault = null;
	await c.step(20);
	assert.deepEqual(weights(), [ 2, 1 ]);
	fault = 'primary';
	await c.step(25);
	assert.equal(health(), 'No link');
	fault = null;
	await c.step(30);
	fault = 'duplex';
	await c.step(35);
	assert.equal(health(), 'Half duplex');
}));

test('Low-power: ignore lease clocks but update a route change on the intermediate tick', () => dashboard('multiwan', true, async (c, v) => {
	let backup = false;
	c.change = (object, method, data) => {
		if (method === 'dump') {
			const first = data.interface[0];
			first['ipv4-address'][0].valid = 1000 - c.t;
			first.route[0].valid = 2000 - c.t;
			if (backup) first.metric = first.route[0].metric = 30;
		}
		if (method === 'routes' && backup) data.routes = [ { family: 4, dev: 'eth2.30', metric: 20 } ];
	};
	await c.step(10);
	assert.equal((await c.step(15)).length, 3);
	await c.step(20);
	backup = true;
	await c.step(25);
	assert.equal(v.m.uplink.statsDev, 'eth2.30');
	backup = false;
	await c.step(30);
	assert.equal(v.m.uplink.statsDev, 'eth1');
}));

test('Low-power: DNS and a change of counter source reach the dashboard on the next check', () => dashboard('router', true, async (c, v) => {
	c.change = (object, method, data) => {
		if (method === 'dump') data.interface[0]['dns-server'] = [ c.t >= 15 ? '192.0.2.2' : '192.0.2.1' ];
		if (object !== 'network.device') return;
		data.eth0 = { ...data.eth1, statistics: c.t >= 25 ? { rx_bytes: 300000 * c.t, tx_bytes: 90000 * c.t } : null };
		Object.assign(data.eth1, { devtype: 'dsa', 'hw-tc-offload': c.t >= 25, conduit: 'eth0' });
	};
	await c.step(10);
	assert.deepEqual(v.m.uplink.dns, [ '192.0.2.1' ]);
	await c.step(15);
	assert.deepEqual(v.m.uplink.dns, [ '192.0.2.2' ]);
	await c.step(20);
	assert.equal(v.m.uplink.statsDev, 'eth1');
	await c.step(25);
	assert.equal(v.m.uplink.statsDev, 'eth0');
	assert.equal(v.st.uplinkRate, null, 'no rate spanning different counter sources');
	await c.step(30);
	assert.deepEqual(v.st.uplinkRate, { rx: 2400000, tx: 720000 });
}));

test('Low-power: carrier outages over every whole-second start offset, with routes unchanged', async () => {
	for (const duration of [ 2, 8 ]) {
		let detected = 0;
		for (let start = 1; start <= 10; start++) await dashboard('router', true, async (c, v) => {
			c.change = (o, m, data) => {
				if (o === 'network.device') data.eth1.carrier = !(c.t >= start && c.t < start + duration);
			};
			let seen = false;
			for (let t = 5; t <= 20; t += 5) {
				await c.step(t);
				const down = v.st.health.some(x => x.id === 'uplink' && x.value === 'No link');
				assert.equal(down, t >= start && t < start + duration, 'carrier at ' + t);
				seen = seen || down;
			}
			if (seen) detected++;
		});
		assert.equal(detected, duration === 2 ? 4 : 10);
	}
});

test('Low-power: a failed check falls back to a sample, a hidden tab makes no calls, resume refreshes', () => dashboard('ap', true, async (c, v) => {
	let calls = 0;
	c.change = (o, m) => { if (m === 'dump' && !calls++) throw new Error('test timeout'); };
	await c.step(5);
	assert.equal(calls, 2, 'retry the failed part');
	assert.equal(v.lastRaw.started, Date.now());
	global.document.hidden = true;
	assert.deepEqual(await c.step(10), []);
	global.document.hidden = false;
	assert.ok((await c.step(15)).some(r => r.method === 'assoclist'));
	c.low = false;
	assert.ok((await c.step(20)).some(r => r.params.name === 'eth1'));
}));

test('Low-power: one check in flight, switching to Standard during it completes the sample', () => dashboard('ap', true, async (c, v) => {
	let release;
	c.change = (o, m) => { if (m === 'dump') return new Promise(resolve => { release = resolve; }); };
	c.calls = [];
	c.t = 5;
	const busy = v.refresh();
	assert.equal(c.calls.length, 3);
	c.t = 10;
	await v.refresh();
	assert.equal(c.calls.length, 3, 'no parallel reads');
	c.low = false;
	release();
	await busy;
	assert.ifError(v.st.lastErr);
	assert.equal(c.calls.filter(r => r.method === 'dump').length, 1);
	assert.ok(c.calls.some(r => r.method === 'assoclist'));
	assert.equal(v.lastRaw.at, Date.now());
}));

test('Low-power: a missing CPU counter cannot keep the two-second lane running', () => dashboard('ap', true, async c => {
	c.change = (o, m, reply) => { if (o === 'file') reply.data = ''; };
	for (let s = 0; s <= 30; s++) {
		const calls = await c.step(s);
		if (s > 2 && s % 5) assert.equal(calls.length, 0);
	}
}));

test('switch polling: DSA and swconfig retain their own counters, and retry a missed sample after five seconds', async t => {
	for (const type of [ 'dsa', 'swconfig' ]) for (const low of [ false, true ]) {
		const sw = type === 'swconfig';
		const setup = c => {
			c.change = (object, method, data) => {
				if (method === 'wired' && sw)
					data.switches = { eth1: { name: 'switch0', vlan: 2, ports: [ { num: 1, role: 'wan', vlans: 1 } ] } };
				if (object !== 'luci.vantage.ports') return;
				data.state = 'ok';
				const port = { at: 10000 + c.t * 1000, rx_bytes: 2000000 * c.t, tx_bytes: 100000 * c.t };
				if (sw) data.switches = { switch0: { 1: port } };
				else data.ports = { lan1: port };
				if (c.t === 130) data.state = 'busy';
			};
		};
		await dashboard('router', low, async (c, v) => {
			let total = 0, counters = 0;
			for (let s = 0; s <= 120; s++) {
				const batch = await c.step(s);
				if (s <= 60) continue;
				total += batch.length;
				counters += batch.filter(r => r.method === 'counters').length;
				assert.equal((sw ? v.st.uplinkRate : v.st.devRates.lan1)?.rx, 16e6);
			}
			t.diagnostic(type + (low ? ' Low-power' : ' Standard') + ': ' + total + ' RPCs/min, ' + counters + ' switch reads');
			assert.equal(counters, low ? 6 : 12);
			await c.step(130);
			if (sw) assert.equal(v.st.uplinkRate.rx, 16e6, 'hold a missed reading');
			const retry = await c.step(135);
			assert.ok(retry.some(r => r.method === 'counters'), 'retry before the hold expires');
		}, setup);
	}
});

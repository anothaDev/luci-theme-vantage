'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');
const { withFakeDom } = require('./dom-stub');
const insight = load('vantage.insight');
const model = load('vantage.model');

const T = 1800000000000;
const counters = { rx_errors: 40, tx_errors: 0, rx_dropped: 12, tx_dropped: 4, collisions: 0 };

function portPoll(seconds, counts, device, uptime = 200 + seconds) {
	const devs = { lan1: { devtype: 'dsa', carrier: true, speed: '1000F', ifindex: 4,
		statistics: { ...counters, ...counts }, ...device } };
	return { at: T + seconds * 1000, info: { uptime }, devs };
}

function observe(prev, raw) {
	const port = model.ports(raw.devs, raw.switches, raw.switchState)[0];
	return insight.portWatch(prev, port, raw, 17500);
}

test('port watch starts at the last reading, measures changes only and never clears a counter', () => {
	const raw = portPoll(0), first = observe(null, raw);
	assert.equal(first.delta, null);
	assert.equal(first.changes, null);
	const second = observe(first, portPoll(5, { rx_errors: 44, tx_dropped: 5 }, { speed: '100F' }));
	assert.deepEqual(second.delta, { rx_errors: 4, tx_errors: 0, rx_dropped: 0, tx_dropped: 1, collisions: 0 });
	assert.equal(second.changes, 1);
	assert.deepEqual([ second.change.from, second.change.to ], [ 1000, 100 ]);
	const third = observe(second, portPoll(10, { rx_errors: 44, tx_dropped: 5 }, { carrier: false }));
	assert.equal(third.changes, 2);
	assert.deepEqual([ third.change.from, third.change.to ], [ 100, 0 ]);
	assert.equal(third.delta.rx_errors, 4);
	assert.equal(third.since, T);
	assert.deepEqual(raw.devs.lan1.statistics, counters);
	assert.equal(first.delta, null, 'earlier snapshots are immutable');
});

test('port watch distinguishes missing, invalid and steady counters and skips unknown link transitions', () => {
	for (const missing of [ undefined, null, -1, false, '0', 2.5, Infinity, NaN, 2 ** 53 ]) {
		const sample = (t, carrier) => portPoll(t, { tx_errors: missing }, { carrier });
		const a = observe(null, sample(0, true));
		const b = observe(a, sample(5, undefined));
		assert.equal(b.delta.tx_errors, null);
		assert.equal(b.delta.rx_errors, 0);
		const c = observe(b, sample(10, false));
		assert.equal(c.changes, null, 'no complete link interval');
		assert.equal(observe(c, sample(15, false)).changes, 0);
	}
	const a = observe(null, portPoll(0));
	const unknown = observe(a, portPoll(5, null, { speed: null }));
	assert.equal(unknown.changes, 0, 'link is still up');
	assert.equal(observe(unknown, portPoll(10, null, { speed: '100F' })).changes, 0);
});

test('port watch restarts on a decrease since the last poll, source change, reboot or gap', () => {
	const a = observe(null, portPoll(0));
	const b = observe(a, portPoll(5, { rx_errors: 100 }));
	for (const raw of [
		portPoll(10, { rx_errors: 99 }), portPoll(10, { rx_errors: 100, tx_dropped: undefined }),
		portPoll(10, { rx_errors: 101 }, { ifindex: 5 }), portPoll(10, { rx_errors: 101 }, {}, 1),
		portPoll(4, { rx_errors: 101 }), portPoll(30, { rx_errors: 101 })
	]) {
		const w = observe(b, raw);
		assert.equal(w.since, raw.at);
		assert.equal(w.delta, null);
		assert.equal(w.reset, true);
	}
	const absent = observe(b, { at: T + 10000, devs: {} });
	assert.equal(observe(absent, portPoll(15, { rx_errors: 130 })).delta, null);
});

test('switch watch ignores VLAN counters, cached replies and omitted ports', () => {
	function read(t, readAt, ports) {
		return { ...portPoll(t), devs: { 'eth0.1': { statistics: counters } },
			switches: { 'eth0.1': { name: 'switch0', vlan: 1, ports: [ { num: 3 } ] } },
			switchState: { switch0: ports }, switchRead: { switch0: T + readAt * 1000 } };
	}
	const up = [ { port: 3, link: true, speed: 1000 } ];
	let w = observe(null, read(0, 0, up));
	for (let t = 5; t < 30; t += 5) w = observe(w, read(t, 0, up));
	assert.equal(w.changes, null);
	w = observe(w, read(30, 30, [ { port: 3, link: true, speed: 100 } ]));
	assert.equal(w.delta, null);
	assert.equal(w.changes, 1);
	w = observe(w, read(35, 35, [ { port: 2, link: true } ]));
	assert.equal(w.changes, null, 'a missing port does not mean link down');
});

/* Use the full ingest path. Nothing in these controls needs a call of
   its own, storage, state from the Vantage theme or write privileges. */
function dashboard(run) {
	return withFakeDom(() => {
		const now = Date.now, writes = [];
		let clock = T;
		Date.now = () => clock;
		global.L.env = {};
		window.sessionStorage = { getItem() { return null; }, setItem(k, v) { writes.push([ k, v ]); } };
		const view = load('view.vantage.overview', {
			view: { extend: proto => proto },
			/* LuCI shares one formatter across the view and its modules. */
			'vantage.fmt': load('vantage.fmt'),
			rpc: { declare: o => () => assert.fail(o.object + ' ' + o.method) },
			poll: { active: () => true }, ui: {}
		});
		const v = Object.create(view);
		v.initState({});
		v.st.oui = { lookup() { return null; } };
		v.el = {};
		v.buildDrawer();
		const read = raw => {
			clock = raw.at;
			v.ingest({ ifaces: [], devs: {}, assoc: {}, hints: {}, hapd: {}, hapdStatus: {},
				thermal: [], fdb: [], iwinfo: {}, ...raw, info: { localtime: raw.at / 1000, ...raw.info } });
			v.paintDrawer();
		};
		const show = (kind, id) => {
			v.ui.drawer = { kind, id };
			v.el.drawer.hidden = false;
			v.paintDrawer();
			return v.el.drawerBody;
		};
		try { return run({ v, read, show, writes }); }
		finally { Date.now = now; load('vantage.fmt').setSpeedUnits('bits'); }
	});
}

const button = (node, text) => node.querySelectorAll('button').find(n => n.textContent === text);
const click = (node, text) => {
	const b = button(node, text);
	assert.ok(b, text + ' in ' + node.textContent);
	b.focus();
	b.on.click();
};

test('a read-only port drawer starts, restarts and stops a watch without requests or persistent state', () => dashboard(({ v, read, show, writes }) => {
	read(portPoll(0));
	const body = show('port', 'lan1');
	const saved = writes.length;
	click(body, 'Watch port');
	assert.equal(writes.length, saved);
	const panel = () => body.querySelector('.vt-port-watch');
	assert.match(panel().textContent, /Waiting for the next reading/);
	assert.doesNotMatch(panel().textContent, /\+0/);
	read(portPoll(5, { rx_errors: 42 }));
	assert.match(panel().textContent, /\+2 in · \+0 out/);
	assert.match(panel().textContent, /5s/);
	assert.equal(document.activeElement, button(body, 'Stop watching'));
	click(body, 'Restart watch');
	assert.doesNotMatch(panel().textContent, /\+2/);
	read(portPoll(10, { rx_errors: 43 }));
	assert.match(panel().textContent, /\+1 in · \+0 out/);
	assert.match(body.textContent, /Errors: 43 in · 0 out/, 'lifetime totals still shown');
	v.interruptReadings();
	read(portPoll(15, { rx_errors: 65 }));
	assert.doesNotMatch(panel().textContent, /\+2[23]/);
	assert.match(panel().textContent, /New baseline/);
	click(body, 'Stop watching');
	assert.equal(panel(), null);
	assert.equal(document.activeElement, button(body, 'Watch port'));
	click(body, 'Watch port');
	show('port', 'lan1');
	assert.equal(panel(), null, 'opening another drawer discards the watch');
	assert.ok(writes.every(([ k, value ]) => !/rx_errors|portWatch/.test(k + value)));
}));

test('a repeated system sample cannot turn waiting into zero and an idle Low-power interval can be measured', () => dashboard(({ v, read, show }) => {
	document.documentElement.getAttribute = k => k === 'data-vt-power' ? 'low' : null;
	read(portPoll(0));
	const body = show('port', 'lan1');
	click(body, 'Watch port');
	const held = portPoll(3);
	held.info = { uptime: 200, localtime: T / 1000 };
	read(held);
	assert.doesNotMatch(body.querySelector('.vt-port-watch').textContent, /\+0/);
	read(portPoll(30, { rx_errors: 42 }));
	assert.match(body.querySelector('.vt-port-watch').textContent, /30s.*\+2 in/);
	assert.equal(v.ui.drawer.watch.since, T);
}));

test('the watch reserves its readings while it waits without inventing measured zeroes', () => dashboard(({ read, show }) => {
	read(portPoll(0, { tx_errors: undefined }));
	const body = show('port', 'lan1');
	click(body, 'Watch port');
	const watch = () => body.querySelector('.vt-port-watch');
	assert.equal(watch().find('vt-kv').length, 4);
	assert.doesNotMatch(watch().textContent, /\+0/);
	read(portPoll(5, { rx_errors: 43, tx_errors: undefined }));
	assert.match(watch().textContent, /\+3 in · — out/);
	assert.equal(watch().find('vt-kv').length, 4);
}));

test('an active port watch never spans a hidden tab or a reply already in flight when the page paused', () => dashboard(({ v, read, show }) => {
	read(portPoll(0));
	const body = show('port', 'lan1');
	click(body, 'Watch port');
	Date.now = () => T + 3000;
	v.interruptReadings();
	read({ ...portPoll(5, { rx_errors: 45 }), started: T + 2000 });
	read({ ...portPoll(10, { rx_errors: 50 }), started: T + 9000 });
	assert.doesNotMatch(body.querySelector('.vt-port-watch').textContent, /\+5/);
	read({ ...portPoll(15, { rx_errors: 51 }), started: T + 14000 });
	assert.match(body.querySelector('.vt-port-watch').textContent, /\+1 in/);
}));

function switchPoll(t, report, speed) {
	const raw = portPoll(t);
	raw.devs = { 'eth0.1': { devtype: 'vlan' } };
	raw.switches = { 'eth0.1': { name: 'switch0', vlan: 1, ports: [ { num: 3 } ] } };
	raw.switchRead = { switch0: T + report * 1000 };
	raw.switchState = { switch0: [ { port: 3, link: true, speed } ] };
	return raw;
}

test('a click between dashboard polls cannot sample an earlier switch reply immediately', () => dashboard(({ v, read, show }) => {
	const sample = (t, report, speed) => read(switchPoll(t, report, speed));
	sample(10, 0, 1000);
	const body = show('port', 'switch0 3');
	const now = Date.now;
	Date.now = () => T + 12000;
	click(body, 'Watch port');
	Date.now = now;
	assert.equal(v.ui.drawer.watch.since, undefined);
	sample(15, 0, 1000);
	sample(30, 30, 100);
	assert.equal(v.ui.drawer.watch.since, T + 30000);
	assert.equal(v.ui.drawer.watch.changes, null);
}));

test('a switch report from before a pause cannot become the new baseline', () => dashboard(({ v, read, show }) => {
	read(switchPoll(0, 0, 1000));
	const body = show('port', 'switch0 3');
	click(body, 'Watch port');
	read(switchPoll(5, 0, 1000));
	v.interruptReadings();
	for (let t = 10; t < 30; t += 5) read(switchPoll(t, 0, 1000));
	read(switchPoll(30, 30, 100));
	assert.equal(v.ui.drawer.watch.changes, null, 'the first new report only establishes the baseline');
	assert.equal(v.ui.drawer.watch.since, T + 30000);
	for (let t = 35; t < 60; t += 5) read(switchPoll(t, 30, 100));
	read(switchPoll(60, 60, 1000));
	assert.equal(v.ui.drawer.watch.changes, 1);
	assert.match(body.querySelector('.vt-port-watch').textContent, /100 Mbit\/s → 1 Gbit\/s/);
}));

test('starting or restarting between switch reports ignores the cached speed', () => dashboard(({ v, read, show }) => {
	const sample = (t, report, speed) => read(switchPoll(t, report, speed));
	sample(10, 0, 1000);
	const body = show('port', 'switch0 3');
	click(body, 'Watch port');
	for (let t = 15; t < 30; t += 5) sample(t, 0, 1000);
	sample(30, 30, 100);
	assert.equal(v.ui.drawer.watch.since, T + 30000);
	assert.equal(v.ui.drawer.watch.changes, null);
	sample(35, 30, 100);
	click(body, 'Restart watch');
	for (let t = 40; t < 60; t += 5) sample(t, 30, 100);
	sample(60, 60, 1000);
	assert.equal(v.ui.drawer.watch.since, T + 60000);
	assert.equal(v.ui.drawer.watch.changes, null);
	for (let t = 65; t < 90; t += 5) sample(t, 60, 1000);
	sample(90, 90, 100);
	assert.equal(v.ui.drawer.watch.changes, 1);
}));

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

const mac = n => '00:00:5e:00:53:' + n.toString(16).padStart(2, '0');
const sta = (id, signal, data) => ({ mac: mac(id), signal, inactive: 10, ...data });

function wifiPoll(t, rows, patch = {}) {
	const wifi = {};
	const assoc = {};
	for (const [ifname, stations] of Object.entries(rows)) {
		const r = ifname.startsWith('b') ? 'radio1' : 'radio0';
		wifi[r] ||= { up: true, config: { band: '5g', channel: '36' }, interfaces: [] };
		wifi[r].interfaces.push({ ifname, config: { mode: ifname === 'mesh' ? 'mesh' : 'ap', ssid: 'Lab' } });
		assoc[ifname] = stations.map(s => ({ connected_time: 60 + t, ...s }));
	}
	return { at: T + t * 1000, info: { uptime: 1000 + t }, wifi, assoc, ...patch };
}

const AP = '0123456789abcdef';
function paired(t, stations, patch = {}, second = []) {
	const age = patch.age || 0;
	const report = {
		ssids: [ 'w0', 'w1' ].map((ifname, i) => ({ ifname, band: '5g', bssid: mac(50 + i), channel: 36, ssid: 'Lab' })),
		stations: stations.map(s => ({ ifname: 'w0', rx: 1000, tx: 0, connected: 60 + t - age, ...s }))
	};
	const aps = [ { id: AP, state: 'ok', age: 0, report, ...patch } ].concat(second);
	return wifiPoll(t, {}, { collector: { aps }, collectorAt: T + t * 1000, collectorAsked: T + t * 1000 - 20 });
}

function compare(v) {
	return insight.compareSignal(mac(1), v.st.signals, v.st.clientHist);
}

test('signal comparison gives each active client one vote, across SSIDs on the same radio only', () => dashboard(({ v, read }) => {
	const rows = (t, a, b) => ({
		w0: [ sta(1, a), sta(2, b), sta(5, -30, { inactive: 10000 }), sta(6, null), sta(7, -78, { authorized: false }) ],
		w1: [ sta(3, -75), ...(t === 10 ? [ sta(4, -78) ] : []) ],
		b0: [ sta(8, -90), sta(9, -99) ], mesh: [ sta(10, -95) ]
	});
	read(wifiPoll(0, rows(0, -89, -53)));
	read(wifiPoll(5, rows(5, -80, -55)));
	read(wifiPoll(10, rows(10, -59, -58)));
	const x = compare(v);
	assert.equal(x.mine, -80);
	assert.equal(x.median, -75);
	assert.equal(x.weak, 1, 'strictly below −75 dBm');
	assert.equal(x.peers, 3);
	assert.equal(x.excluded, 3);
	assert.equal(x.remote, false);
	assert.equal(x.span, 10000);
}));

test('clients of a Wi-Fi network that no network holds are compared like any others', () => dashboard(({ v, read }) => {
	/* netifd of 25.12 calls its interface down, though it serves clients */
	const at = t => wifiPoll(t, { w0: [ sta(1, -80), sta(2, -60) ], w1: [ sta(3, -66) ] },
		{ devs: { w0: { up: false }, w1: { up: false } } });
	read(at(0));
	read(at(5));
	const ssid = name => v.m.ssids.find(s => s.ifname === name);
	assert.equal(ssid('w0').up, true);
	assert.equal(compare(v).reason || null, null);
	assert.equal(compare(v).median, -63);
	assert.equal(compare(v).peers, 2);
	/* without a client nothing says that it is on the air */
	read(wifiPoll(10, { w0: [ sta(1, -80) ], w1: [] }, { devs: { w0: { up: false }, w1: { up: false } } }));
	assert.equal(ssid('w1').up, false);
}));

test('comparison withholds the group on one peer, ambiguous Wi-Fi links, missing lists or stale activity', () => dashboard(({ v, read }) => {
	const group = [ sta(1, -82), sta(2, -60), sta(3, -66) ];
	read(wifiPoll(0, { w0: group.slice(0, 2) }));
	assert.equal(compare(v).median, null);
	assert.equal(compare(v).reason, 'few');
	read(wifiPoll(5, { w0: group, b0: [ sta(1, -59) ] }));
	assert.equal(compare(v).reason, 'ambiguous');
	read(wifiPoll(10, { w0: group, b0: [ sta(3, -80) ] }));
	assert.equal(compare(v).reason, 'few');
	read(wifiPoll(15, { w0: group }, { wifiMissing: true }));
	assert.equal(compare(v).reason, 'partial');
	read(wifiPoll(20, { w0: [ sta(1, -81, { inactive: null }), ...group.slice(1) ] }));
	assert.equal(compare(v).reason, 'inactive', 'an association alone does not establish activity');
	read(wifiPoll(25, { w0: [ sta(1, -127), ...group.slice(1) ] }));
	assert.equal(compare(v).reason, 'missing');
}));

test('only recent measurements of the same association count, including after a roam back to the same radio', () => dashboard(({ v, read }) => {
	const group = (signal, overrides) => [ sta(1, signal, overrides), sta(2, -60), sta(3, -66) ];
	for (let t = 0; t <= 125; t += 5) read(wifiPoll(t, { w0: group(t <= 60 ? -82 : -56) }));
	assert.equal(compare(v).mine, -56);
	assert.equal(compare(v).span, 60000);
	read(wifiPoll(130, { b0: group(-90) }));
	assert.equal(compare(v).mine, -90);
	read(wifiPoll(135, { w0: group(-54) }));
	assert.equal(compare(v).mine, -54);
	read(wifiPoll(140, { w0: group(-86, { connected_time: 1 }) }));
	assert.equal(compare(v).mine, -86, 'reassociated');
	v.interruptReadings();
	read(wifiPoll(145, { w0: group(-60) }));
	assert.equal(compare(v).mine, -60);
	assert.equal(compare(v).span, 0);
}));

test('paired AP comparisons isolate one BSS, deduplicate reports and withhold stale, partial or idle readings', () => dashboard(({ v, read }) => {
	const group = (signal = -83) => [ sta(1, signal), sta(2, -57), sta(3, -61), sta(4, -79, { ifname: 'w1' }), sta(5, -50, { rx: 0 }) ];
	const other = { id: 'abcdef0123456789', state: 'offline' };
	read(paired(0, group(), {}, [ other ]));
	assert.deepEqual([ compare(v).remote, compare(v).median, compare(v).peers, compare(v).excluded ], [ true, -59, 2, 1 ]);
	assert.deepEqual([ v.st.signals.reporting, v.st.signals.total ], [ 1, 2 ]);
	read(paired(5, group(), { age: 5 }));
	assert.equal(compare(v).span, 0);
	read(paired(10, group(-63)));
	assert.equal(compare(v).mine, -73, 'two distinct observations');
	read(paired(15, group(-61), { age: 5, error: 'unreachable' }));
	assert.equal(compare(v).reason, 'partial');
	const partial = paired(20, group());
	partial.collector.aps[0].report.incomplete = true;
	read(partial);
	assert.equal(compare(v).reason, 'partial');
	read(paired(25, group()));
	read(paired(55, group(), { age: 0 }));
	assert.equal(compare(v).span, 0, 'long gap');
	const cached = paired(55, group());
	cached.at += 26000;
	read(cached);
	assert.equal(compare(v).reason, 'partial', 'the age on a cached collector answer does not advance');
	read(paired(85, group(), {}, [ { ...other, state: 'ok', age: 0, report: paired(85, [ sta(1, -61) ]).collector.aps[0].report } ]));
	assert.equal(compare(v).reason, 'ambiguous');
}));

test('the client drawer compares medians, keeps names out and explains why it cannot compare', () => dashboard(({ v, read, show }) => {
	const stations = [ sta(1, -82), sta(2, -60), sta(3, -64), sta(4, -80, { inactive: 30000 }) ];
	read(wifiPoll(0, { w0: stations }));
	const body = show('client', mac(1));
	assert.equal(button(body, 'Compare signal').getAttribute('aria-expanded'), 'false');
	assert.ok(button(body, 'Walk test'));
	click(body, 'Compare signal');
	const panel = () => body.querySelector('.vt-comparison');
	assert.equal(button(body, 'Compare signal').getAttribute('aria-expanded'), 'true');
	assert.match(panel().textContent, /Same radio/);
	assert.match(panel().textContent, /−82 dBm.*−62 dBm/);
	assert.match(panel().textContent, /0 of 2.*−75 dBm/);
	assert.match(panel().textContent, /Idle or unavailable.*1/);
	assert.equal(panel().find('vt-bar-fill').length, 2);
	assert.doesNotMatch(panel().textContent, /00:00:5e|\bLab\b/i);
	read(wifiPoll(5, { w0: [ ...stations.slice(0, 2), sta(3, -94) ] }));
	assert.match(panel().textContent, /1 of 2.*−75 dBm/);
	assert.equal(document.activeElement, button(body, 'Compare signal'));
	read(wifiPoll(10, { w0: stations.slice(0, 2) }));
	assert.match(panel().textContent, /two other active clients/);
	assert.equal(panel().find('vt-bar-fill').length, 0);
	v.interruptReadings();
	assert.match(panel().textContent, /Waiting/);
	click(body, 'Compare signal');
	assert.equal(panel(), null);
}));

test('the paired comparison names its narrower scope and counts complete AP reports separately', () => dashboard(({ read, show }) => {
	const group = [ sta(1, -81), sta(2, -74), sta(3, -65) ];
	const other = { id: 'abcdef0123456789', state: 'offline' };
	read(paired(0, group, {}, [ other ]));
	const body = show('client', mac(1));
	click(body, 'Compare signal');
	const panel = () => body.querySelector('.vt-comparison');
	assert.match(panel().textContent, /Same access point and wireless interface/);
	assert.match(panel().textContent, /1 of 2 access points reporting/);
	read(paired(5, group, { error: 'unreachable' }, [ other ]));
	assert.match(panel().textContent, /incomplete or stale/);
	assert.equal(panel().find('vt-bar-fill').length, 0);
}));

test('a late opening of the drawer rechecks the actual AP report age during the slow cadence', () => dashboard(({ v, read, show }) => {
	document.documentElement.getAttribute = k => k === 'data-vt-power' ? 'low' : null;
	read(paired(25, [ sta(1, -64), sta(2, -60), sta(3, -50) ], { age: 20 }));
	/* seen at T + 5 s: the page asks again 30 s after it asked, so until
	   then this is the newest report there can be */
	Date.now = () => T + 59000;
	const body = show('client', mac(1));
	click(body, 'Compare signal');
	const panel = () => body.querySelector('.vt-comparison');
	assert.doesNotMatch(panel().textContent, /incomplete or stale/);
	assert.match(panel().textContent, /1 of 1 access points reporting/);
	Date.now = () => T + 61000;
	v.paintDrawer();
	assert.match(panel().textContent, /incomplete or stale/);
	assert.equal(panel().find('vt-bar-fill').length, 0);
	assert.doesNotMatch(panel().textContent, /1 of 1 access points reporting/);
}));

test('Low-power router: an access point keeps reporting between two slow polls, and no longer', () => dashboard(({ v, read }) => {
	document.documentElement.getAttribute = k => k === 'data-vt-power' ? 'low' : null;
	const first = paired(30, [ sta(1, -64) ], { age: 11 });
	read(first);
	const after = s => { read({ ...wifiPoll(30 + s, {}), collector: first.collector, collectorAt: first.collectorAt, collectorAsked: first.collectorAsked }); return v.st.signals.reporting; };
	assert.deepEqual([ 10, 20, 30, 40, 50 ].map(after), [ 1, 1, 1, 1, 0 ]);
}));

test('an AP reporting an earlier observation after a roam cannot pull the local signal into its median', () => dashboard(({ v, read }) => {
	const group = [ sta(1, -87), sta(2, -60), sta(3, -64) ];
	read(wifiPoll(0, { w0: [ sta(1, -35) ] }));
	read(paired(5, group, { age: 8 }));
	assert.equal(compare(v).median, null);
	read(paired(15, group, { age: 5 }));
	assert.equal(compare(v).mine, -87, 'the local reading is newer than the first AP report');
	assert.equal(compare(v).span, 0);
}));

test('a channel change on a paired AP starts a new signal window on the same BSS', () => dashboard(({ v, read }) => {
	const group = signal => [ sta(1, signal), sta(2, -64), sta(3, -70) ];
	read(paired(0, group(-90)));
	const next = paired(10, group(-54));
	next.collector.aps[0].report.ssids[0].channel = 44;
	read(next);
	assert.equal(compare(v).mine, -54);
	assert.equal(compare(v).span, 0);
}));

test('unknown idle time needs a valid counter interval before the client can be called active', () => dashboard(({ v, read }) => {
	const group = (t, bytes) => wifiPoll(t, { w0: [
		sta(1, -87, { inactive: null, rx: { bytes }, tx: { bytes } }), sta(2, -64), sta(3, -70)
	] });
	read(group(0, undefined));
	read(group(5, 800));
	assert.equal(compare(v).reason, 'inactive', 'restoring missing totals is not new traffic');
	read(group(10, 850));
	assert.equal(compare(v).mine, -87);
}));

function traffic(t, bytes = [], primary = 'wan', patch = {}) {
	const ifaces = [ 'wan', 'wan2' ].map((name, i) => ({
		interface: name, up: true, device: 'eth' + i, l3_device: 'eth' + i, proto: 'dhcp',
		route: [ { target: '0.0.0.0', mask: 0, metric: primary === name ? 10 : 20, nexthop: i ? '203.0.113.1' : '198.51.100.1' } ]
	}));
	const dev = n => ({ devtype: 'ethernet', up: true, carrier: true, statistics: { rx_bytes: n, tx_bytes: n * 2 } });
	const devs = { eth0: dev(1000 * t), eth1: dev(500 * t), w0: dev(100 * t) };
	const hints = Object.fromEntries(bytes.map((b, i) => [ mac(i + 1), { name: 'device-' + (i + 1) } ]));
	const w0 = bytes.map((b, i) => sta(i + 1, -60, { rx: { bytes: b }, tx: { bytes: b == null ? b : b * 3 } }));
	const stat = 'cpu  ' + (100 + 10 * t) + ' 0 0 ' + (900 + 30 * t) + ' 0 0 0 0 0 0\n';
	return wifiPoll(t, { w0 }, { ifaces, devs, stat, hints, ...patch });
}

const lastActivity = v => v.st.activity.at(-1)[1];
test('inspect a spike keeps the busiest three measured client links, the original times and a change of primary WAN', () => dashboard(({ v, read, writes }) => {
	read(traffic(0, [ 0, 0, 0, 0 ]));
	read(traffic(5, [ 500, 300, 400, 200 ], 'wan2'));
	assert.equal(v.m.uplink.iface, 'wan2');
	const earlier = lastActivity(v);
	assert.equal(earlier.primary, 'wan2');
	assert.equal(earlier.was, 'wan');
	assert.equal(earlier.measured, 4);
	assert.deepEqual(earlier.links, [
		{ name: 'device-1', down: 2400, up: 800, at: T + 5000 },
		{ name: 'device-3', down: 1920, up: 640, at: T + 5000 },
		{ name: 'device-2', down: 1440, up: 480, at: T + 5000 }
	]);
	read(traffic(10, [ 500, 311, 400, 4200 ], 'wan2'));
	assert.equal(lastActivity(v).links[0].name, 'device-4');
	assert.equal(lastActivity(v).was, null);
	assert.equal(earlier.links[0].name, 'device-1');
	assert.equal(v.st.activity[1][1], earlier);
	assert.ok(writes.every(([ k, value ]) => !/device-1|activity|measured/.test(k + value)), 'no historical ranking persisted');
}));

test('the history respects a real zero and omits reset, missing, held and discontinuous rates', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 500, 500, 500 ]));
	read(traffic(5, [ 0, null, 500 ]));
	assert.equal(lastActivity(v).measured, 1, 'only the idle station has a valid delta');
	assert.deepEqual(lastActivity(v).links, []);
	read(traffic(10, [ 10, 5000000, 500 ]));
	assert.deepEqual(lastActivity(v).links.map(x => x.name), [ 'device-1' ], 'missing bytes never become a zero baseline');
	read(traffic(45, [ 10000000 ], 'wan2'));
	assert.equal(lastActivity(v).was, null);
	assert.deepEqual(lastActivity(v).links, []);
	read(traffic(50, [ 10000100 ], 'wan', { info: { uptime: 1 } }));
	assert.equal(lastActivity(v).was, null);
	assert.deepEqual(lastActivity(v).links, []);
	v.interruptReadings();
	read(traffic(55, [ 20000100 ], 'wan2'));
	assert.equal(lastActivity(v).was, null);
	assert.deepEqual(lastActivity(v).links, []);
	read(traffic(60, [ 20000200 ], 'wan2'));
	assert.equal(lastActivity(v).links[0].up, 160);
	const n = v.st.activity.length;
	read(traffic(60, [ 100000000 ], 'wan'));
	assert.equal(v.st.activity.length, n, 'a repeated clock reading is not another observation');
}));

test('a paired report only contributes on arrival and keeps its time, even if the same answer is polled repeatedly', () => dashboard(({ v, read }) => {
	const group = [ sta(1, -80, { rx: 10000, tx: 2000 }) ];
	read(paired(0, group));
	read(paired(5, group, { age: 5 }));
	assert.equal(lastActivity(v).links.length, 0);
	read(paired(10, group, { age: 1 }));
	assert.equal(lastActivity(v).links[0].at, T + 9000);
	read(paired(15, group, { age: 6 }));
	assert.equal(lastActivity(v).links.length, 0);
	read(paired(20, group, { error: 'unreachable' }));
	assert.equal(lastActivity(v).links.length, 0);
}));

test('shared, newly reassigned and upstream ports never stand in for per-device traffic', () => dashboard(({ v, read }) => {
	function wired(t, ids) {
		const raw = traffic(t);
		const ports = [ 'lan1', 'lan1', 'lan2', 'eth0' ];
		raw.devs['br-lan'] = { devtype: 'bridge', 'bridge-members': [ 'lan1', 'lan2' ] };
		for (const n of [ 'lan1', 'lan2' ]) raw.devs[n] = { devtype: 'dsa', up: true, carrier: true, statistics: { rx_bytes: 1000 * t, tx_bytes: 100 * t } };
		raw.fdb = ids.map(i => ({ mac: mac(i), port: ports[i - 1], bridge: 'br-lan', seen: 1 }));
		for (const i of ids) raw.hints[mac(i)] = { name: 'host-' + i };
		return raw;
	}
	read(wired(0, [ 1, 2, 3, 4 ]));
	read(wired(5, [ 1, 2, 3, 4 ]));
	assert.equal(v.m.wiredHosts.find(c => c.mac === mac(1)).shared, true);
	assert.deepEqual(lastActivity(v).links.map(x => x.name), [ 'host-3' ]);
	read(wired(10, [ 1, 3, 4 ]));
	assert.deepEqual(lastActivity(v).links.map(x => x.name), [ 'host-3' ], 'first poll after losing a shared neighbour');
	read(wired(15, [ 1, 3, 4 ]));
	assert.deepEqual(lastActivity(v).links.map(x => x.name).sort(), [ 'host-1', 'host-3' ]);
}));

test('spike history stays within the chart window and does not grow on live name changes', () => dashboard(({ v, read }) => {
	for (let t = 0; t <= 420; t += 5) read(traffic(t, [ t ]));
	assert.ok(v.st.activity.length >= 60 && v.st.activity.length <= 61);
	assert.ok(v.st.activity[0][0] >= T + 120000);
	const held = structuredClone(v.st.activity);
	v.paint = () => {};
	v.rerender();
	assert.deepEqual(v.st.activity, held);
}));

function makeChart(v) {
	const tile = v.buildChart();
	v.paintChart();
	v.el.chartOver.getBoundingClientRect = () => ({ left: 20, width: 300, top: 0, bottom: 200 });
	const plot = v.el.plot;
	const key = key => plot.on.keydown({ key, preventDefault() {}, stopPropagation() {} });
	const pick = x => plot.on.click({ clientX: x, clientY: 100, detail: 1 });
	return { tile, plot, key, pick, panel: tile.querySelector('.vt-inspection') };
}

test('click or tap pins the selected measurements across redraws until Back to live, including unit changes', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0, 0 ]));
	read(traffic(5, [ 10000, 0 ], 'wan2'));
	read(traffic(10, [ 10000, 30000 ], 'wan2'));
	const { panel, tile, pick, plot } = makeChart(v);
	assert.ok(panel.hidden);
	pick(315);
	assert.equal(panel.hidden, false);
	assert.ok(v.el.chartTip.hidden);
	assert.match(panel.textContent, /25%/);
	assert.match(panel.textContent, /wan → wan2/);
	assert.match(panel.textContent, /device-1/);
	assert.doesNotMatch(panel.textContent, /device-2/);
	assert.ok(panel.find('vt-sens').some(n => n.textContent === 'device-1'));
	assert.doesNotMatch(v.el.chartLive.textContent, /device-1/);
	const snapshot = panel.textContent;
	plot.on.pointermove({ clientX: 320 });
	plot.on.pointerleave();
	plot.on.blur();
	read(traffic(15, [ 10000, 70000 ]));
	v.paintChart();
	assert.equal(panel.textContent, snapshot, 'no late restamping or substitution');
	assert.equal(v.el.chartCursor.style.left, '96.67%');
	assert.ok(!v.el.chartCursor.hidden);
	document.documentElement.getAttribute = k => k === 'data-vt-units' ? 'bytes' : null;
	v.applyUnits();
	v.paintChart();
	assert.match(panel.textContent, /kB\/s/);
	assert.match(panel.textContent, /device-1/);
	click(tile, 'Back to live');
	assert.ok(panel.hidden && v.el.chartCursor.hidden);
	assert.equal(document.activeElement, plot);
	assert.doesNotMatch(panel.textContent, /device-1/, 'sensitive text released');
}));

test('keyboard walks the chart, Escape closes and a gap never borrows CPU or clients', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0 ]));
	read(traffic(5, [ 50 ]));
	read(traffic(10, [ 300 ]));
	read(traffic(65, [ 900 ]));
	const { panel, plot, key, pick } = makeChart(v);
	plot.focus();
	key('Home');
	assert.equal(v.ui.inspect.t, T + 5000);
	assert.match(panel.textContent, /device-1/);
	key('ArrowRight');
	assert.equal(v.ui.inspect.t, T + 10000);
	key('End');
	assert.equal(v.ui.inspect.t, T + 65000);
	key('Escape');
	assert.ok(panel.hidden);
	key('Enter');
	assert.equal(v.ui.inspect.t, T + 65000);
	key('ArrowLeft');
	assert.equal(v.ui.inspect.t, T + 10000);
	pick(290);
	assert.match(panel.textContent, /No samples/);
	assert.doesNotMatch(panel.textContent, /device-1|25%/);
	key('Escape');
	assert.equal(v.ui.inspect, null);
	key(' ');
	assert.ok(!panel.hidden);
	read(traffic(400, [ 50000 ]));
	v.paintChart();
	assert.ok(panel.hidden && v.el.chartCursor.hidden, 'expired point returns to live instead of jumping to the next sample');
}));

test('the inspector never reconstructs past clients from current rankings or invents a measurement on a missing direction', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0 ]));
	read(traffic(5, [ 500 ]));
	const prev = T - 5000;
	v.st.hist.net['up:wan'].unshift([ prev, null, 123000 ]);
	v.st.hist.cpu.unshift([ prev, 0 ]);
	const { panel, key } = makeChart(v);
	key('Home');
	assert.equal(v.ui.inspect.t, prev);
	assert.match(panel.textContent, /0%/);
	assert.match(panel.textContent, /123 kbit\/s/);
	assert.match(panel.textContent, /—/);
	assert.doesNotMatch(panel.textContent, /device-1/);
	assert.match(panel.textContent, /No individual link readings/);
}));

test('a partial wired list cannot establish that the current interval belongs to one host', () => dashboard(({ v, read }) => {
	function wired(t, partial) {
		const raw = traffic(t);
		raw.wiredPartial = partial;
		raw.devs['br-lan'] = { devtype: 'bridge', 'bridge-members': [ 'lan1' ] };
		raw.devs.lan1 = { devtype: 'dsa', up: true, carrier: true, statistics: { rx_bytes: 1000 * t, tx_bytes: 100 * t } };
		raw.fdb = [ { mac: mac(1), port: 'lan1', bridge: 'br-lan', seen: 1 } ];
		return raw;
	}
	read(wired(0, false));
	read(wired(5, true));
	assert.equal(lastActivity(v).measured, 0);
	read(wired(10, false));
	assert.equal(lastActivity(v).measured, 0, 'both ends of a delta need a complete list');
	read(wired(15, false));
	assert.equal(lastActivity(v).measured, 1);
}));

test('two radios in the same band are distinguishable in the chart and its inspection', () => dashboard(({ v, read }) => {
	const make = t => {
		const raw = traffic(t, [ 0 ]);
		const b = wifiPoll(t, { b0: [ sta(8, -81) ] });
		raw.wifi.radio1 = b.wifi.radio1;
		raw.wifi.radio1.config.channel = '149';
		raw.assoc.b0 = b.assoc.b0;
		raw.devs.b0 = { devtype: 'wlan', up: true, statistics: { rx_bytes: 100 * t, tx_bytes: 500 * t } };
		return raw;
	};
	read(make(0));
	read(make(5));
	const { panel, tile, key } = makeChart(v);
	key('End');
	const labels = tile.find('vt-mult-name').map(n => n.textContent).filter(t => t.includes('5 GHz'));
	assert.equal(new Set(labels).size, 2);
	assert.ok(labels.every(t => panel.textContent.includes(t)));
}));

test('a keyboard step from a gap visits its immediate neighbour in either direction', () => dashboard(({ v, read }) => {
	for (const t of [ 0, 5, 10, 70, 75 ]) read(traffic(t, [ 500 * t ]));
	const { pick, key } = makeChart(v);
	pick(263);
	key('ArrowLeft');
	assert.equal(v.ui.inspect.t, T + 10000);
	pick(301);
	key('ArrowRight');
	assert.equal(v.ui.inspect.t, T + 70000);
}));

test('the inspector names the primary at the time of a sample even when it later becomes the backup', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0 ]));
	read(traffic(5, [ 100 ]));
	read(traffic(10, [ 200 ], 'wan2'));
	const { panel, key } = makeChart(v);
	key('Home');
	assert.equal(v.m.uplink.iface, 'wan2');
	assert.equal(panel.querySelector('.vt-inspect-switch').querySelector('.vt-sens').textContent, 'wan');
	key('End');
	assert.match(panel.querySelector('.vt-inspect-switch').textContent, /wan → wan2/);
}));

test('a new connection shorter than the poll interval starts fresh even if the duration increased', () => dashboard(({ v, read }) => {
	const sample = (t, connected, signal) => {
		const raw = traffic(t, [ 1000 * t, 0, 0 ]);
		Object.assign(raw.assoc.w0[0], { connected_time: connected, signal });
		return raw;
	};
	read(sample(0, 1, -84));
	read(sample(5, 2, -46));
	assert.equal(compare(v).mine, -46);
	assert.equal(compare(v).span, 0);
	assert.equal(lastActivity(v).links.length, 0, 'a new association cannot inherit the last counter baseline');
	read(sample(10, 7, -50));
	assert.equal(compare(v).mine, -48);
	assert.equal(lastActivity(v).links.length, 1);
}));

test('hover and click agree on a gap just beyond the nearest observation', () => dashboard(({ v, read }) => {
	for (const t of [ 0, 5, 10, 70 ]) read(traffic(t, [ t * 100 ]));
	const { pick, panel } = makeChart(v);
	v.chartShow({ clientX: 265 });
	assert.ok(v.el.chartTip.hidden, 'do not preview a sample where a click would find none');
	pick(265);
	assert.match(panel.textContent, /No samples/);
}));

test('a fast sample before failover cannot borrow a later WAN change, CPU or client ranking', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0, 0 ]));
	read(traffic(5, [ 500, 0 ]));
	read(traffic(10, [ 500, 900 ], 'wan2'));
	v.st.hist.net['up:wan'].splice(1, 0, [ T + 8000, 13000, 7000 ]);
	v.st.hist.cpu = [ [ T + 5000, 8 ], [ T + 10000, 45 ] ];
	const { key, panel } = makeChart(v);
	key('Home');
	key('ArrowRight');
	assert.equal(v.ui.inspect.t, T + 8000);
	assert.equal(panel.querySelector('.vt-inspect-switch').querySelector('.vt-sens').textContent, 'wan');
	assert.doesNotMatch(panel.textContent, /wan2|device-2|45%/);
	assert.match(panel.textContent, /8%/);
	assert.match(panel.textContent, /device-1/);
	key('End');
	assert.match(panel.textContent, /wan → wan2/);
	assert.match(panel.textContent, /device-2/);
}));

test('markers on another link stay above their own samples during hover and inspection', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0 ]));
	read(traffic(5, [ 100 ]));
	const { key } = makeChart(v);
	const radio = v.chartMeta.rows.find(r => r.s.key === 'radio0');
	radio.d = [ [ T + 3000, 1000, 2000 ] ];
	v.chartShow({ t: T + 5000 });
	assert.equal(radio.dotD.style.left, '99.33%');
	key('End');
	assert.equal(radio.dotD.style.left, '99.33%');
	assert.equal(v.el.chartCursor.style.left, '100.00%');
}));

test('the radios are read at every stop of a faster uplink, and idle Low-power readings have no dead ground between them', () => dashboard(({ v, read }) => {
	for (let t = 0; t <= 20; t += 5) read(traffic(t, [ t * 100 ]));
	const { pick, panel } = makeChart(v);
	v.st.hist.net['up:wan'] = Array.from({ length: 11 }, (_, i) => [ T + i * 2000, 1000, 2000 ]);
	v.paintChart();
	const radio = v.chartMeta.rows.findIndex(r => r.s.key === 'radio0');
	for (const p of v.chartRef().filter(p => p[0] >= T + 5000)) {
		v.chartShow({ t: p[0] });
		assert.notEqual(v.el.chartValues.rows[radio].dn.textContent, '—', 'at ' + (p[0] - T) + ' ms');
	}
	/* idle on a Low-power router: a reading every 30 s, one unbroken line */
	document.documentElement.getAttribute = k => k === 'data-vt-power' ? 'low' : null;
	for (const t of [ 50, 80, 110 ]) read(traffic(t, [ t * 100 ]));
	v.paintChart();
	for (let x = 210; x <= 320; x += 5) {      /* a second each: 0 to 110 s */
		v.chartHide();
		v.chartShow({ clientX: x });
		assert.equal(v.el.chartTip.hidden, false, 'at ' + x);
	}
	pick(245);
	assert.doesNotMatch(panel.textContent, /No samples/);
}));

test('the inspection that ends by itself hands the focus to the chart, and takes none from elsewhere', () => dashboard(({ v, read }) => {
	read(traffic(0, [ 0 ]));
	read(traffic(5, [ 500 ]));
	const { key, panel, plot } = makeChart(v);
	key('End');
	button(panel, 'Back to live').focus();
	read(traffic(400, [ 900 ]));
	v.paintChart();
	assert.equal(panel.hidden, true, 'past the five minutes');
	assert.equal(document.activeElement, plot);
}));

test('the inspector says that devices sharing a port are not listed', () => dashboard(({ v, read }) => {
	const poll = (t, port) => {
		const raw = traffic(t);
		raw.devs['br-lan'] = { devtype: 'bridge', 'bridge-members': [ 'lan1', 'lan2' ] };
		for (const n of [ 'lan1', 'lan2' ]) raw.devs[n] = { devtype: 'dsa', up: true, carrier: true, statistics: { rx_bytes: 1000 * t, tx_bytes: 100 * t } };
		raw.fdb = [ 1, 2 ].map(i => ({ mac: mac(i), port: i === 1 ? 'lan1' : port, bridge: 'br-lan', seen: 1 }));
		return raw;
	};
	read(poll(0, 'lan1')); read(poll(5, 'lan1'));
	const { key, panel } = makeChart(v);
	key('End');
	assert.match(panel.textContent, /No individual link readings/);
	assert.match(panel.textContent, /Devices that share a port are not listed/);
	read(poll(10, 'lan2')); read(poll(15, 'lan2'));
	v.paintChart();
	key('End');
	assert.doesNotMatch(panel.textContent, /share a port/);
}));

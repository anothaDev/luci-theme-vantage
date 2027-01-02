'use strict';
/* Radio airtime breakdown (TX / RX / interference), DFS CAC countdown &
   radar fallback, and per-client recent-window retry/failure scoring. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');

const model = load('vantage.model');
const insight = load('vantage.insight');
const drawerMod = load('vantage.drawer');

function radioRaw(extra) {
	return Object.assign({
		board: { hostname: 'test-ap', model: 'Test Router' },
		info: { uptime: 3600, localtime: 1700000000, load: [ 0, 0, 0 ], memory: { total: 100, free: 50, buffered: 0, cached: 0 } },
		ifaces: [ { interface: 'lan', up: true, device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.0.2.1', mask: 24 } ] } ],
		devs: { 'br-lan': { up: true, carrier: true }, 'phy0-ap0': { up: true }, 'phy1-ap0': { up: true } },
		wifi: {
			radio0: {
				up: true, disabled: false,
				config: { band: '2g', channel: '6', htmode: 'HE40', country: 'US' },
				interfaces: [ { ifname: 'phy0-ap0', section: 'wifinet0', config: { mode: 'ap', ssid: 'Home-2G', network: [ 'lan' ] } } ]
			},
			radio1: {
				up: true, disabled: false,
				config: { band: '5g', channel: '100', htmode: 'HE80', country: 'US' },
				interfaces: [ { ifname: 'phy1-ap0', section: 'wifinet1', config: { mode: 'ap', ssid: 'Home-5G', network: [ 'lan' ] } } ]
			}
		},
		iwinfo: {
			'phy0-ap0': { channel: 6, frequency: 2437, htmode: 'HE40', txpower: 20, noise: -92 },
			'phy1-ap0': { channel: 100, frequency: 5500, htmode: 'HE80', txpower: 23, noise: -95 }
		},
		hapdStatus: {
			'phy0-ap0': { status: 'ENABLED', freq: 2437, channel: 6, dfs: { cac_seconds: 0, cac_active: false, cac_seconds_left: 0 } },
			'phy1-ap0': { status: 'ENABLED', freq: 5500, channel: 100, dfs: { cac_seconds: 0, cac_active: false, cac_seconds_left: 0 } }
		},
		assoc: {}, hapd: {}, survey: {}
	}, extra || {});
}

test('airtimeDelta: computes TX, RX, interference (other), free and extBusy accurately and handles resets', () => {
	const prev = { mhz: 5500, active: 10000, busy: 2000, tx: 500, rx: 1000, ext_busy: 200 };
	const cur = { mhz: 5500, active: 20000, busy: 6500, tx: 1500, rx: 3000, ext_busy: 700 };
	const d = model.airtimeDelta(prev, cur);
	assert.ok(d);
	assert.equal(d.busy, 45);
	assert.equal(d.tx, 10);
	assert.equal(d.rx, 20);
	assert.equal(d.other, 15);
	assert.equal(d.free, 55);
	assert.equal(d.extBusy, 5);

	/* channel change or counter reset/stagnation returns null */
	assert.equal(model.airtimeDelta(prev, Object.assign({}, cur, { mhz: 5180 })), null);
	assert.equal(model.airtimeDelta(prev, Object.assign({}, cur, { active: 10000 })), null);
	assert.equal(model.airtimeDelta(prev, Object.assign({}, cur, { active: 5000 })), null);
	assert.equal(model.airtimeDelta(prev, Object.assign({}, cur, { busy: 1000 })), null);

	/* tx + rx slightly exceeding busy due to non-atomic reads stays clamped cleanly */
	const skew = model.airtimeDelta(
		{ mhz: 2437, active: 1000, busy: 100, tx: 50, rx: 50 },
		{ mhz: 2437, active: 2000, busy: 300, tx: 200, rx: 250 }
	);
	assert.equal(skew.tx, 15);
	assert.equal(skew.rx, 20);
	assert.equal(skew.busy, 35);
	assert.equal(skew.other, 0);
	assert.equal(skew.free, 65);
});

test('model.build: survey delta populates radio.airtimeDetail and backfills radio.airtime when hostapd omits it', () => {
	const r1 = radioRaw({
		survey: {
			'phy0-ap0': [ { mhz: 2437, active: 10000, busy: 2000, tx: 400, rx: 800, ext_busy: 100 } ]
		}
	});
	const s1 = model.surveySamples(r1);
	assert.equal(s1.radio0.active, 10000);
	const m1 = model.build(r1);
	assert.equal(m1.radios[0].airtimeDetail, null, 'no delta on first sample');
	assert.equal(m1.radios[0].airtime, null);

	const r2 = radioRaw({
		survey: {
			'phy0-ap0': [ { mhz: 2437, active: 20000, busy: 6000, tx: 1400, rx: 2800, ext_busy: 600 } ]
		},
		surveyPrev: s1
	});
	const m2 = model.build(r2);
	const r0 = m2.radios[0];
	assert.equal(r0.airtime, 40, 'backfills airtime from survey busy %');
	assert.equal(r0.airtimeDetail.tx, 10);
	assert.equal(r0.airtimeDetail.rx, 20);
	assert.equal(r0.airtimeDetail.other, 10);
	assert.equal(r0.airtimeDetail.free, 60);
	assert.equal(r0.airtimeDetail.extBusy, 5);

	/* hostapd's figure (153 of 255) only where there is no split: the card and the details never disagree */
	const hapdStatus = { 'phy0-ap0': { status: 'ENABLED', airtime: { time: 1, utilization: 153 } } };
	assert.equal(model.build(Object.assign({}, r2, { hapdStatus })).radios[0].airtime, 40);
	assert.equal(Math.round(model.build(Object.assign({}, r1, { hapdStatus })).radios[0].airtime), 60);
});

test('DFS CAC & radar fallback: calm info health check and radio notes instead of false radio-down error', () => {
	const cacRaw = radioRaw({
		wifi: {
			radio0: {
				up: true, disabled: false,
				config: { band: '2g', channel: '6', htmode: 'HE20' },
				interfaces: [ { ifname: 'phy0-ap0', section: 'wifinet0', config: { mode: 'ap', ssid: 'Home-2G', network: [ 'lan' ] } } ]
			},
			radio1: {
				up: false, disabled: false,
				config: { band: '5g', channel: '100', htmode: 'HE80' },
				interfaces: [ { ifname: 'phy1-ap0', section: 'wifinet1', config: { mode: 'ap', ssid: 'Home-5G', network: [ 'lan' ] } } ]
			}
		},
		hapdStatus: {
			'phy0-ap0': { status: 'ENABLED', freq: 2437, channel: 6, dfs: { cac_seconds: 0, cac_active: false, cac_seconds_left: 0 } },
			'phy1-ap0': { status: 'DFS', freq: 5500, channel: 100, dfs: { cac_seconds: 60, cac_active: true, cac_seconds_left: 42 } }
		}
	});
	const m = model.build(cacRaw);
	const r5 = m.radios.find(r => r.id === 'radio1');
	assert.deepEqual(r5.dfs, { active: true, time: 60, left: 42, radarFallback: false, configuredChannel: 100 });

	const checks = insight.health(m, {});
	const wifiCheck = checks.find(c => c.id === 'radios');
	assert.equal(wifiCheck.level, 'info', 'DFS CAC is calm info, not red error');
	assert.equal(wifiCheck.value, 'DFS check');
	assert.match(wifiCheck.reason, /5 GHz.*42s left/);

	const ri = insight.radioInsights(m.radios, {});
	assert.equal(ri.radio1.notes.some(n => n.level === 'err'), false, 'no false radio-down error note');
	assert.match(ri.radio1.notes[0].text, /Checking DFS channel for radar.*42s left/);

	/* radar fallback: configured on DFS ch 100, operating on non-DFS ch 36 */
	const fbRaw = radioRaw({
		iwinfo: {
			'phy0-ap0': { channel: 6, frequency: 2437, htmode: 'HE20', txpower: 20 },
			'phy1-ap0': { channel: 36, frequency: 5180, htmode: 'HE80', txpower: 23 }
		},
		hapdStatus: {
			'phy0-ap0': { status: 'ENABLED', freq: 2437, channel: 6, dfs: { cac_seconds: 0, cac_active: false, cac_seconds_left: 0 } },
			'phy1-ap0': { status: 'ENABLED', freq: 5180, channel: 36, dfs: { cac_seconds: 0, cac_active: false, cac_seconds_left: 0 } }
		}
	});
	const mFb = model.build(fbRaw);
	const rFb = mFb.radios.find(r => r.id === 'radio1');
	assert.equal(rFb.dfs.active, false);
	assert.equal(rFb.dfs.radarFallback, true);
	assert.equal(rFb.dfs.configuredChannel, 100);
	const riFb = insight.radioInsights(mFb.radios, {});
	assert.match(riFb.radio1.notes[0].text, /channel 36.*configured channel 100.*radar fallback/);
});

test('delta-retry experience score: reacts to recent retry/failure bursts and recovers when traffic clears', () => {
	const baseSta = {
		mac: '00:00:5e:00:53:21',
		signal: -55,
		rx: { rate: 866700, bytes: 100000, packets: 500, he: true },
		tx: { rate: 866700, bytes: 200000, packets: 10000, retries: 100, failed: 5, he: true },
		connected_time: 7200, inactive: 100
	};
	const prev = model.stationRetryCounters({ assoc: { 'phy1-ap0': [ baseSta ] } });

	/* burst: 100 new packets, 35 retries (35% >= 30%) -> costs 20 even though cumulative retry is only 1.3% */
	const burstSta = Object.assign({}, baseSta, {
		tx: { rate: 866700, bytes: 250000, packets: 10100, retries: 135, failed: 5, he: true }
	});
	const mBurst = model.build(radioRaw({ assoc: { 'phy1-ap0': [ burstSta ] }, staRetryPrev: prev }));
	const cBurst = mBurst.clients[0];
	assert.deepEqual(cBurst.txDelta, { packets: 100, retries: 35, failed: 0 });
	const expBurst = insight.experience(cBurst);
	assert.equal(expBurst.score, 80);
	assert.match(expBurst.reason, /High recent Wi-Fi retries/);

	/* recovery: next poll has 100 clean packets (0 retries, 0 fails) -> score returns to 100 immediately */
	const prev2 = model.stationRetryCounters({ assoc: { 'phy1-ap0': [ burstSta ] } });
	const cleanSta = Object.assign({}, baseSta, {
		tx: { rate: 866700, bytes: 300000, packets: 10200, retries: 135, failed: 5, he: true }
	});
	const mClean = model.build(radioRaw({ assoc: { 'phy1-ap0': [ cleanSta ] }, staRetryPrev: prev2 }));
	const expClean = insight.experience(mClean.clients[0]);
	assert.equal(expClean.score, 100);

	/* interface roam / counter reset clears txDelta cleanly */
	const roamSta = Object.assign({}, baseSta, {
		tx: { rate: 866700, bytes: 1000, packets: 50, retries: 0, failed: 0 }
	});
	const mRoam = model.build(radioRaw({ assoc: { 'phy1-ap0': [ roamSta ] }, staRetryPrev: prev2 }));
	assert.equal(mRoam.clients[0].txDelta, null);
});

test('drawerRadio: renders native .vt-seg Channel airtime breakdown and DFS status', () => {
	const mk = (tag, attrs, kids) => {
		const n = {
			tag, attrs: attrs || {}, style: {}, children: [],
			classList: { add() {}, toggle() {}, remove() {} },
			setAttribute(k, v) { this.attrs[k] = v; },
			appendChild(c) { this.children.push(c); return c; }
		};
		for (const c of [].concat(kids == null ? [] : kids)) if (c !== '' && c != null) n.children.push(c);
		return n;
	};
	global.E = mk;
	global.document = { createElementNS: (ns, tag) => mk(tag) };
	const collect = (n, pred, out = []) => {
		if (!n || typeof n !== 'object') return out;
		if (pred(n)) out.push(n);
		(n.children || []).forEach(c => collect(c, pred, out));
		return out;
	};
	const textOf = n => typeof n === 'string' ? n : (n && n.children ? n.children.map(textOf).join(' ') : '');

	const r = {
		id: 'radio1', band: '5g', bandLabel: '5 GHz', gen: 'Wi-Fi 6', htmode: 'HE80',
		up: false, disabled: false, channel: 100, width: 80, freq: 5500, txpower: 23,
		noise: -95, country: 'US', airtime: 45,
		airtimeDetail: { busy: 45, tx: 10, rx: 20, other: 15, free: 55, extBusy: 5 },
		dfs: { active: true, time: 60, left: 30, radarFallback: false, configuredChannel: 100 }
	};
	const ctx = Object.assign({
		m: { radios: [ r ], clients: [] },
		st: { radioRates: {}, radioInsights: { radio1: { notes: [] } }, hist: { net: {} } },
		pageLink: () => '',
		section: (title, body) => mk('section', { 'data-title': title }, body)
	}, drawerMod.methods);

	const out = ctx.drawerRadio('radio1');
	const root = mk('div', {}, out.body);
	const segs = collect(root, n => /\bvt-seg-part\b/.test(n.attrs['class'] || ''));
	assert.deepEqual(segs.map(s => [ s.attrs['class'], s.style.width ]), [
		[ 'vt-seg-part vt-seg-tx', '10.0%' ],
		[ 'vt-seg-part vt-seg-rx', '20.0%' ],
		[ 'vt-seg-part vt-seg-other', '15.0%' ],
		[ 'vt-seg-part vt-seg-free', '55.0%' ]
	]);
	const fullText = textOf(root);
	assert.match(fullText, /DFS channel check \(30s left\)/);
	assert.match(fullText, /Extension channel busy: 5%/);
});

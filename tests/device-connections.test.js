'use strict';
/* How many connections each device has, from the traffic add-on's read to
   the device's details. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');

const model = load('vantage.model');
const drawerMod = load('vantage.drawer');

test('model.trafficHosts + drawers: parses bounded per-host conns and renders Active connections row', () => {
	const mac = '00:00:5e:00:53:10';
	const t = model.trafficHosts({
		at: 10000, every: 5000, acct: true,
		hosts: [
			{ mac, rx: 1000, tx: 2000, conns: 17 },
			{ mac: '00:00:5e:00:53:11', rx: 500, tx: 600, conns: -5 },
			{ mac: '00:00:5e:00:53:12', rx: 500, tx: 600, conns: 99999 },
			{ mac: '00:00:5e:00:53:13', rx: 500, tx: 600 }
		]
	});
	assert.equal(t.conns[mac], 17);
	assert.equal(t.conns['00:00:5e:00:53:11'], undefined, 'negative conns rejected');
	assert.equal(t.conns['00:00:5e:00:53:12'], undefined, 'out-of-range conns rejected');
	assert.equal(t.conns['00:00:5e:00:53:13'], undefined, 'missing conns omitted');

	const mk = (tag, attrs, kids) => {
		const n = {
			tag, attrs: attrs || {}, style: { setProperty(k, v) { this[k] = v; } }, children: [],
			classList: { add() {}, toggle() {}, remove() {} },
			setAttribute(k, v) { this.attrs[k] = v; },
			appendChild(c) { this.children.push(c); return c; }
		};
		for (const c of [].concat(kids == null ? [] : kids)) if (c !== '' && c != null) n.children.push(c);
		return n;
	};
	global.E = mk;
	global.document = { createElementNS: (ns, tag) => mk(tag) };
	const textOf = n => typeof n === 'string' ? n : (n && n.children ? n.children.map(textOf).join(' ') : '');

	const wifiClient = {
		mac, macLabel: mac, name: 'laptop', radio: 'radio0', band: '5g', ssid: 'Home',
		signal: -55, level: { level: 'good', word: 'Good' }, connected: 120, inactive: 50,
		tx: { label: '866 Mbit/s', rate: 866700 }, rx: { label: '866 Mbit/s', rate: 866700 },
		txBytes: 1000, rxBytes: 500, txPackets: 100, txRetries: 0, txFailed: 0,
		ips: [ '192.0.2.10' ], isPrivate: false
	};
	const ctx = Object.assign({
		m: { radios: [], clients: [ wifiClient ], wiredHosts: [], offline: [], apMoves: null },
		st: { traffic: t, devRates: {}, staRates: {}, clientHist: {}, gone: [] },
		el: {}, ui: {}, canWrite: false,
		drawerWho: () => [], pageLink: () => '', listRate: () => null, theirs: () => null,
		portRef: p => p, trafficEvery: () => '', trafficNotes: () => [], copyLine: v => v,
		addrLine: v => v, sourceText: () => '', recentMovesSection: () => '', walkButton: () => '',
		section: (title, body) => mk('section', { 'data-title': title }, body)
	}, drawerMod.methods);

	const wiredOut = ctx.drawerWired({
		mac, macLabel: mac, name: 'nas-box', port: 'lan1', network: 'lan', seen: 5,
		ips: [ '192.0.2.10' ], isPrivate: false, speed: { mbps: 1000, duplex: 'full' }
	});
	assert.match(textOf(mk('div', {}, wiredOut.body)), /Active connections\s+17/);

	const wifiOut = ctx.drawerClient(mac);
	assert.match(textOf(mk('div', {}, wifiOut.body)), /Active connections\s+17/);

	/* a read that was cut short saw only some of them */
	ctx.st.traffic = Object.assign({}, t, { partial: true });
	assert.match(textOf(mk('div', {}, ctx.drawerClient(mac).body)), /Active connections\s+at least 17\s+From part of the connection table/);
});

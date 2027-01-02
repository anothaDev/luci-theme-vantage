'use strict';
/* Branch controls in the Network path: fold individual radios and paired
   access points while keeping client counts, weak links and traffic
   visible, with a two-action keyboard jump to affected weak clients and
   no change to the saved dashboard layout. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { load, RES } = require('./luci-stub');
const { FNode, append, fdom } = require('./dom-stub');

const SRC = fs.readFileSync(path.join(RES, 'view/vantage/overview.js'), 'utf8');
function loadView() {
	const stubs = { view: { extend: p => p }, rpc: { declare: () => () => Promise.resolve(null) }, poll: {}, ui: {}, dom: fdom };
	const params = [], values = [];
	for (const m of SRC.matchAll(/^'require ([\w.-]+)(?: as (\w+))?';$/gm)) {
		params.push(m[2] || m[1]);
		values.push(Object.prototype.hasOwnProperty.call(stubs, m[1]) ? stubs[m[1]] : load(m[1]));
	}
	return new Function(...params, SRC)(...values);
}
const view = loadView();

function withPage(fn) {
	const saved = { E: global.E, document: global.document, window: global.window, L: global.L };
	const store = Object.create(null);
	global.E = (tag, a, children) => {
		const n = new FNode(tag);
		for (const [ k, v ] of Object.entries(a || {})) if (typeof v === 'function') n.on[k] = v; else if (v != null) n.setAttribute(k, v);
		if (Array.isArray(children)) append(n, children);
		else if (children != null) n.innerHTML = String(children);
		return n;
	};
	global.document = {
		createElementNS: (ns, tag) => new FNode(tag),
		documentElement: { getAttribute: () => null },
		addEventListener: () => {}
	};
	global.window = {
		matchMedia: () => ({ matches: true }),
		localStorage: { getItem: k => (k in store ? store[k] : null), setItem(k, v) { store[k] = String(v); }, removeItem(k) { delete store[k]; } },
		dispatchEvent() { return true; },
		setTimeout: () => 0,
		clearTimeout: () => {}
	};
	global.L = { url: (...a) => '/' + a.join('/'), bind: (f, ctx) => f.bind(ctx) };
	try { return fn(store); }
	finally {
		for (const k of Object.keys(saved)) {
			if (saved[k] === undefined) delete global[k];
			else global[k] = saved[k];
		}
	}
}

const AP_ID = '0123456789abcdef';
function routerModel(withAp) {
	const model = load('vantage.model');
	const ap = {
		id: AP_ID, name: 'ap-hall', addr: '192.0.2.10', state: 'ok', error: null, age: 4,
		report: {
			name: 'OpenWrt', model: 'Example AP', uptime: 3600, mac: '02:00:5e:10:00:01',
			ssids: [
				{ ifname: 'phy1-ap0', bssid: '02:00:5e:10:00:11', ssid: 'Hall-5G', freq: 5180, channel: 36, band: '5g' },
				{ ifname: 'phy0-ap0', bssid: '02:00:5e:10:00:12', ssid: 'Hall-IoT', freq: 2437, channel: 6, band: '2g' }
			],
			stations: [
				{ mac: '00:00:5e:00:53:21', ifname: 'phy1-ap0', signal: -86, rx: 8000, tx: 64000, connected: 60 },
				{ mac: '00:00:5e:00:53:22', ifname: 'phy1-ap0', signal: -52, rx: 2000, tx: 900000, connected: 60 }
			],
			wired: [ { mac: '00:00:5e:00:53:41', port: 'lan3', speed: 1000, rx: 4000, tx: 16000 } ]
		}
	};
	const m = model.build({
		ifaces: [
			{ interface: 'lan', up: true, l3_device: 'br-lan', device: 'br-lan', 'ipv4-address': [ { address: '192.0.2.1', mask: 24 } ], route: [] },
			{ interface: 'wan', up: true, l3_device: 'wan', device: 'wan', 'ipv4-address': [ { address: '203.0.113.2', mask: 24 } ],
				route: [ { target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1' } ] }
		],
		devs: {
			'br-lan': { devtype: 'bridge', 'bridge-members': [ 'lan1', 'phy0-ap0', 'phy0-ap1' ] },
			lan1: { devtype: 'ethernet', carrier: true, speed: '1000F' },
			wan: { devtype: 'ethernet', carrier: true, speed: '1000F' },
			'phy0-ap0': { devtype: 'wlan' }, 'phy0-ap1': { devtype: 'wlan' }
		},
		wifi: {
			radio0: {
				up: true, config: { band: '5g', channel: '36', htmode: 'HE80' },
				interfaces: [
					{ ifname: 'phy0-ap0', config: { ssid: 'Home', mode: 'ap', network: [ 'lan' ] } },
					{ ifname: 'phy0-ap1', config: { ssid: 'Guest', mode: 'ap', network: [ 'lan' ] } }
				]
			},
			radio1: { up: false, disabled: true, config: { band: '2g', channel: '6', htmode: 'HE20', disabled: '1' }, interfaces: [] }
		},
		assoc: {
			'phy0-ap0': [ { mac: '00:00:5E:00:53:01', signal: -50 }, { mac: '00:00:5E:00:53:02', signal: -82 } ],
			'phy0-ap1': [ { mac: '00:00:5E:00:53:03', signal: -65 } ]
		},
		fdb: [ { mac: '02:00:5e:10:00:01', port: 'lan1', bridge: 'br-lan', seen: 1 } ],
		collector: withAp ? { aps: [ ap ] } : null
	});
	m.wired = false;
	return m;
}

function makeHero(m, form) {
	const self = Object.create(view);
	self.m = m;
	self.pathForm = form || 'full';
	self.st = {
		devRates: { lan1: { rx: 1000, tx: 500000 } },
		radioRates: { radio0: { rx: 4000, tx: 2400000 } },
		ssidRates: { 'phy0-ap0': { rx: 4000, tx: 2400000 } },
		staRates: {},
		uplinkRate: null
	};
	self.el = { path: new FNode('div'), wires: new FNode('svg'), flows: new FNode('div') };
	self.el.path.appendChild(self.el.wires);
	self.el.path.appendChild(self.el.flows);
	self.paintWireState = () => {};
	self.wiresScheduled = 0;
	self.layoutScheduled = 0;
	self.scheduleWires = () => { self.wiresScheduled++; };
	self.scheduleLayout = () => { self.layoutScheduled++; };
	self.paintHero();
	return self;
}

test('branch controls: folding a radio hides its SSIDs and child wires while keeping client count, weak links and traffic visible', () => withPage((store) => {
	const self = makeHero(routerModel(true), 'full');
	const radio0 = self.hero.radios.find(b => b.id === 'radio0');
	const radio1 = self.hero.radios.find(b => b.id === 'radio1');
	assert.ok(radio0 && radio0.ctrl, 'radio with SSIDs gets branch controls');
	assert.equal(radio1.ctrl, undefined, 'disabled radio without SSIDs has no fold control');

	/* initially expanded: child SSIDs visible, wires present, weak-link jump already ready */
	assert.equal(radio0.foldBtn.getAttribute('aria-expanded'), 'true');
	assert.equal(radio0.ssids.every(sn => !sn.el.hidden), true);
	assert.equal(radio0.sumClients.hidden, true);
	assert.equal(radio0.weakBtn.hidden, false);
	assert.equal(radio0.weakText.textContent, '1 weak');
	assert.equal(radio0.weakBtn.textContent, '1 weak (5 GHz)');
	assert.ok(self.wireList().some(w => w.key === 's:radio0:phy0-ap0'));

	/* fold the radio: the tile is not held at its old height, the others are */
	self.held = { hero: { h: 500, since: null }, talk: { h: 200, since: null } };
	radio0.foldBtn.on.click();
	assert.deepEqual(Object.keys(self.held), [ 'talk' ]);
	assert.equal(self.isBranchFolded('radio0'), true);
	assert.equal(radio0.foldBtn.getAttribute('aria-expanded'), 'false');
	assert.equal(radio0.foldLabel.textContent, 'Show 2 SSIDs');
	assert.equal(radio0.wrap.classList.contains('vt-branch-folded'), true);
	assert.equal(radio0.ssids.every(sn => sn.el.hidden === true), true, 'child SSIDs hidden');
	assert.equal(radio0.sumClients.hidden, false, 'client count stays visible when folded');
	assert.equal(radio0.sumClients.textContent, '3 clients');
	assert.equal(radio0.weakBtn.hidden, false, 'weak link stays visible when folded');
	assert.match(radio0.sub.textContent, /2\.4 Mbit\/s/, 'traffic stays visible on the radio node');
	assert.equal(self.wireList().some(w => w.key.startsWith('s:radio0:')), false, 'wires to hidden SSIDs omitted');
	assert.equal(self.wireList().some(w => w.key === 'r:radio0'), true, 'wire to radio stays drawn');
	assert.equal(self.wiresScheduled, 1);
	assert.equal(self.layoutScheduled, 1);
	assert.deepEqual(Object.keys(store), [], 'saved layout and localStorage untouched');

	/* fold persists across polls and rebuilds, and unfolds cleanly */
	self.updateHero();
	assert.equal(radio0.ssids.every(sn => sn.el.hidden === true), true);
	radio0.foldBtn.on.click();
	assert.equal(self.isBranchFolded('radio0'), false);
	assert.equal(radio0.ssids.every(sn => sn.el.hidden === false), true);
	assert.ok(self.wireList().some(w => w.key === 's:radio0:phy0-ap0'));
}));

test('branch controls: folding a paired AP works in full and compact modes and marks AP tooltips sensitive', () => withPage(() => {
	for (const form of [ 'full', 'compact' ]) {
		const self = makeHero(routerModel(true), form);
		const ap = self.hero.radios.find(b => b.ap);
		assert.ok(ap && ap.ctrl, form + ': paired AP gets branch controls');
		assert.equal(ap.foldBtn.getAttribute('data-vt-tip'), 'sens');
		assert.equal(ap.weakBtn.getAttribute('data-vt-tip'), 'sens');
		assert.equal(ap.weakBtn.hidden, false);
		assert.equal(ap.weakText.textContent, '1 weak');
		assert.equal(ap.weakBtn.textContent, '1 weak (ap-hall)');

		ap.foldBtn.on.click();
		assert.equal(ap.foldBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(ap.foldLabel.textContent, 'Show 3 items');
		assert.equal(ap.sumClients.hidden, true, 'AP card itself already carries client & wired counts');
		assert.equal(ap.ssids.every(sn => sn.el.hidden === true), true);
		assert.equal(self.wireList().some(w => w.key.startsWith('s:' + ap.id + ':')), false);
		assert.equal(self.wireList().some(w => w.key === 'r:' + ap.id), true);
		/* quiet clients drop out of the weak jump badge */
		self.quiet = { '00:00:5e:00:53:21': true };
		self.updateHero();
		assert.equal(ap.weakBtn.hidden, true, form + ': quiet weak client clears badge');
	}
}));

test('branch controls: keyboard jump reaches the affected weak client in two actions without changing saved layout', () => withPage((store) => {
	const self = makeHero(routerModel(true), 'full');
	const focused = [];
	const mkRow = (mac) => {
		const tr = new FNode('tr');
		tr.setAttribute('class', 'vt-row');
		tr.setAttribute('data-mac', mac);
		tr.focus = (opts) => focused.push({ mac, opts });
		return tr;
	};
	const tbody = new FNode('tbody');
	const rLocal = mkRow('00:00:5e:00:53:02');
	const rAp = mkRow('00:00:5e:00:53:21');
	tbody.appendChild(rLocal);
	tbody.appendChild(rAp);
	tbody.querySelectorAll = (sel) => sel === 'tr.vt-row' ? [ rLocal, rAp ] : [];
	self.el.tbody = tbody;

	const calls = [];
	self.showClients = (chip) => { calls.push(chip); };

	/* Action 1 on paired AP's weak button lists that AP's clients (the weak
	   filter is this device's own) and focuses its weak client's row */
	const ap = self.hero.radios.find(b => b.ap);
	ap.foldBtn.on.click();
	ap.weakBtn.on.click();
	assert.deepEqual(calls, [ 'ap:' + AP_ID ]);
	assert.deepEqual(focused, [ { mac: '00:00:5e:00:53:21', opts: { preventScroll: true } } ]);

	/* Action 1 on radio0's weak button focuses radio0's weak client row */
	const radio0 = self.hero.radios.find(b => b.id === 'radio0');
	radio0.weakBtn.on.click();
	assert.deepEqual(calls, [ 'ap:' + AP_ID, 'weak' ]);
	assert.equal(focused[1].mac, '00:00:5e:00:53:02');
	assert.deepEqual(Object.keys(store), [], 'no saved layout written');

	/* the list shown really holds the clients the button counted */
	for (const b of [ ap, radio0 ]) {
		self.ui = { kind: 'wifi', chip: calls[b.ap ? 0 : 1], filter: '' };
		self.branchSummary(b).weak.forEach(c => assert.equal(self.matches(c), true, b.id));
	}
	/* never another client when the weak one is not in the list */
	tbody.querySelectorAll = () => [ rLocal ];
	assert.equal(self.focusWeakClient([ '00:00:5e:00:53:21' ]), false);
}));

test('branch controls: a folded radio counts a network\'s clients on several radios, and no mesh peers', () => withPage(() => {
	const m = routerModel(false), self = makeHero(m, 'full');
	const c = m.clients.find(x => x.ssidId === 'phy0-ap0' && x.signal === -82);
	c.radio = null;      /* MLO: on no one radio */
	m.clients.push(Object.assign({}, m.clients[0], { mac: '00:00:5e:00:53:09', peer: true, signal: -90 }));
	const b = self.hero.radios.find(x => x.id === 'radio0'), sum = self.branchSummary(b);
	assert.equal(sum.clients, 3);
	assert.deepEqual(sum.weak.map(x => x.mac), [ c.mac ]);
}));

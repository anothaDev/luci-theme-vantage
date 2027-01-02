'use strict';
/* Active SQM / CAKE detection and the check for hardware flow offloading,
   which bypasses it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./luci-stub');
const shim = require('../dev/replay/vantage-plugin');

const model = load('vantage.model');
const insight = load('vantage.insight');

function baseRaw(extra) {
	return Object.assign({
		board: { hostname: 'test-gw', model: 'Test Gateway' },
		info: { uptime: 3600, localtime: 1700000000, load: [ 0, 0, 0 ], memory: { total: 100, free: 50, buffered: 0, cached: 0 } },
		ifaces: [
			{ interface: 'wan', up: true, device: 'eth1', l3_device: 'eth1', route: [ { target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1' } ], 'ipv4-address': [ { address: '203.0.113.2', mask: 24 } ] },
			{ interface: 'lan', up: true, device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.0.2.1', mask: 24 } ] }
		],
		devs: { eth1: { up: true, carrier: true, speed: 1000 }, 'br-lan': { up: true, carrier: true } },
		wifi: {}, iwinfo: {}, assoc: {}, hapd: {}, hapdStatus: {}, survey: {}
	}, extra || {});
}

test('shim.sqm: detects active SQM queues and live sch_cake without false-positiving on stopped or disabled queues', () => {
	/* no sqm config and no cake module -> null */
	assert.equal(shim.sqm(null, null), null);
	assert.equal(shim.sqm([], '0\n'), null);

	/* disabled queue -> null */
	assert.equal(shim.sqm([ { '.type': 'queue', enabled: '0', interface: 'eth1', qdisc: 'cake' } ], '0\n'), null);

	/* enabled cake queue when sch_cake refcnt is explicitly 0 (service stopped) -> null */
	assert.equal(shim.sqm([ { '.type': 'queue', enabled: '1', interface: 'eth1', qdisc: 'cake' } ], '0\n'), null);

	/* enabled cake queue with live sch_cake refcnt > 0 -> active */
	assert.deepEqual(
		shim.sqm([ { '.type': 'queue', enabled: '1', interface: 'eth1', qdisc: 'cake' } ], '2\n'),
		{ active: true, cake: true, queues: [ { dev: 'eth1', qdisc: 'cake' } ] }
	);

	/* live sch_cake without /etc/config/sqm (qosify / qosmate / custom tc) -> active */
	assert.deepEqual(shim.sqm(null, '1\n'), { active: true, cake: true, queues: [] });

	/* at most 16 queues */
	assert.equal(shim.sqm(Array.from({ length: 17 }, (_, i) => ({ '.type': 'queue', enabled: '1', interface: 'eth1.' + (i + 1), qdisc: 'cake' })), '17\n').queues.length, 16);

	/* enabled fq_codel queue with bad interface filtered out */
	assert.deepEqual(
		shim.sqm([
			{ '.type': 'queue', enabled: '1', interface: '../bad', qdisc: 'fq_codel' },
			{ '.type': 'queue', enabled: '1', interface: 'pppoe-wan', qdisc: 'fq_codel' }
		], null),
		{ active: true, cake: false, queues: [ { dev: 'pppoe-wan', qdisc: 'fq_codel' } ] }
	);
});

test('insight.health: warns on hardware flow offloading + active SQM/CAKE, stays quiet on software or none', () => {
	const activeSqm = { active: true, cake: true, queues: [ { dev: 'eth1', qdisc: 'cake' } ] };

	/* hw offload + active SQM -> warning chip linking to Firewall */
	const mHw = model.build(baseRaw({ offload: 'hw', sqm: activeSqm }));
	const hwChecks = insight.health(mHw, {});
	const warn = hwChecks.find(c => c.id === 'sqm-offload');
	assert.ok(warn, 'sqm-offload warning present');
	assert.equal(warn.level, 'warn');
	assert.equal(warn.value, 'May be bypassed', 'not every device can offload in hardware, and a queue may be stopped');
	assert.match(warn.detail, /cake.*eth1/);
	assert.deepEqual(warn.page, insight.PAGES.firewall);

	/* hw offload + CAKE without UCI queue (qosify/custom tc) -> clean generic CAKE wording */
	const mCake = model.build(baseRaw({ offload: 'hw', sqm: { active: true, cake: true, queues: [] } }));
	const cakeWarn = insight.health(mCake, {}).find(c => c.id === 'sqm-offload');
	assert.ok(cakeWarn);
	assert.match(cakeWarn.detail, /CAKE traffic shaping/);

	/* sw offload or none or no SQM -> no warning */
	for (const extra of [
		{ offload: 'sw', sqm: activeSqm },
		{ offload: 'none', sqm: activeSqm },
		{ offload: null, sqm: activeSqm },
		{ offload: 'hw', sqm: null }
	]) {
		const m = model.build(baseRaw(extra));
		assert.equal(insight.health(m, {}).find(c => c.id === 'sqm-offload'), undefined);
	}
});

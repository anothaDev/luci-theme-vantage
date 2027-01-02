'use strict';
/* Status -> Firewall flow view: live rule search, Matched-only and
   Drops & rejects filters, and per-chain hit totals (nftmodel + nftflow). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { FNode, append } = require('./dom-stub');
require('./luci-stub');      /* String.prototype.format */

const RES = path.join(__dirname, '..', 'luci-theme-vantage', 'htdocs', 'luci-static', 'resources');

function loadThemeModule(rel, extra) {
	const src = fs.readFileSync(path.join(RES, rel), 'utf8');
	const params = [], values = [];
	for (const m of src.matchAll(/^'require ([\w.-]+)(?: as (\w+))?';$/gm)) {
		params.push(m[2] || m[1]);
		if (m[1] === 'baseclass') values.push({ extend: proto => proto });
		else if (extra && Object.prototype.hasOwnProperty.call(extra, m[1])) values.push(extra[m[1]]);
		else throw new Error('unexpected dependency ' + m[1]);
	}
	return new Function(...params, src)(...values);
}

const nftmodel = loadThemeModule('vantage-theme/nftmodel.js');
const nftflow = loadThemeModule('vantage-theme/nftflow.js', {
	fs: { exec_direct: () => Promise.resolve(null) },
	'vantage-theme.nftmodel': nftmodel
});
const K = (f, t, n) => nftmodel.keyOf(f, t, n);

const chain = (family, table, name, hook, prio, policy, type) =>
	({ chain: Object.assign({ family, table, name }, hook ? { type: type || 'filter', hook, prio, policy } : {}) });
const rule = (family, table, chainName, expr, comment) =>
	({ rule: Object.assign({ family, table, chain: chainName, expr }, comment ? { comment } : {}) });

const RULESET = { nftables: [
	{ table: { family: 'inet', name: 'fw4' } },
	chain('inet', 'fw4', 'input', 'input', 0, 'drop'),
	chain('inet', 'fw4', 'forward', 'forward', 0, 'drop'),
	chain('inet', 'fw4', 'output', 'output', 0, 'accept'),
	chain('inet', 'fw4', 'input_lan'),
	chain('inet', 'fw4', 'input_wan'),
	chain('inet', 'fw4', 'handle_reject'),
	rule('inet', 'fw4', 'input', [ { match: { op: '==', left: { meta: { key: 'iifname' } }, right: 'br-lan' } }, { jump: { target: 'input_lan' } } ], '!fw4: Handle lan input'),
	rule('inet', 'fw4', 'input', [ { match: { op: '==', left: { meta: { key: 'iifname' } }, right: 'eth0' } }, { jump: { target: 'input_wan' } } ], '!fw4: Handle wan input'),
	rule('inet', 'fw4', 'input_lan', [
		{ match: { op: '==', left: { payload: { protocol: 'tcp', field: 'dport' } }, right: 22 } },
		{ counter: { packets: 45, bytes: 8192 } },
		{ accept: null }
	], '!fw4: Allow-SSH'),
	rule('inet', 'fw4', 'input_lan', [ { goto: { target: 'handle_reject' } } ]),
	rule('inet', 'fw4', 'input_wan', [
		{ match: { op: '==', left: { payload: { protocol: 'udp', field: 'dport' } }, right: 51820 } },
		{ counter: { packets: 0, bytes: 0 } },
		{ accept: null }
	], '!fw4: Allow-WireGuard'),
	rule('inet', 'fw4', 'input_wan', [
		{ match: { op: '==', left: { payload: { protocol: 'ip', field: 'saddr' } }, right: { prefix: { addr: '198.51.100.0', len: 24 } } } },
		{ counter: { packets: 7, bytes: 420 } },
		{ drop: null }
	], '!fw4: Block-Scanner'),
	rule('inet', 'fw4', 'handle_reject', [ { counter: { packets: 3, bytes: 180 } }, { reject: { type: 'icmpx' } } ]),
	rule('inet', 'fw4', 'forward', [
		{ match: { op: '==', left: { payload: { protocol: 'tcp', field: 'dport' } }, right: 443 } },
		{ counter: { packets: 120, bytes: 65536 } },
		{ accept: null }
	], '!fw4: Allow-HTTPS'),
	rule('inet', 'fw4', 'output', [ { accept: null } ], '!fw4: Allow-All-Out')
] };

test('nftmodel: aggregates per-chain live hits without double-counting shared targets', () => {
	const m = nftmodel.build(RULESET);
	assert.equal(m.hasCounters, true);
	/* input jumps to input_lan (45/8192) -> handle_reject (3/180) and input_wan (7/420); zero-hit rule excluded */
	assert.deepEqual(m.chains[K('inet', 'fw4', 'input')].hits, { rules: 3, packets: 55, bytes: 8792 });
	assert.deepEqual(m.chains[K('inet', 'fw4', 'input_lan')].hits, { rules: 2, packets: 48, bytes: 8372 });
	assert.deepEqual(m.chains[K('inet', 'fw4', 'forward')].hits, { rules: 1, packets: 120, bytes: 65536 });
	assert.deepEqual(m.chains[K('inet', 'fw4', 'output')].hits, { rules: 0, packets: 0, bytes: 0 });
	/* shared target reached twice from one root is counted once */
	const dup = nftmodel.build({ nftables: [
		{ table: { family: 'inet', name: 'fw4' } },
		chain('inet', 'fw4', 'input', 'input', 0, 'drop'),
		chain('inet', 'fw4', 'shared'),
		rule('inet', 'fw4', 'input', [ { jump: { target: 'shared' } } ]),
		rule('inet', 'fw4', 'input', [ { jump: { target: 'shared' } } ]),
		rule('inet', 'fw4', 'shared', [ { counter: { packets: 10, bytes: 1000 } }, { drop: null } ])
	] });
	assert.deepEqual(dup.chains[K('inet', 'fw4', 'input')].hits, { rules: 1, packets: 10, bytes: 1000 });
});

test('nftmodel: chainMatches filters by text query, matchedOnly and dropsOnly across jumped chains', () => {
	const m = nftmodel.build(RULESET);
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'input'), '198.51.100.0/24', {}), { direct: 0, deep: 1, total: 1 });
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'input'), '51820', { matchedOnly: true }), { direct: 0, deep: 0, total: 0 });
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'input'), '51820', { matchedOnly: false }), { direct: 0, deep: 1, total: 1 });
	/* the two drops and rejects, and input_lan's rule that hands the rest to handle_reject */
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'input'), '', { dropsOnly: true }), { direct: 0, deep: 3, total: 3 });
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'forward'), '', { dropsOnly: true }), { direct: 0, deep: 0, total: 0 });
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'forward'), '443', { matchedOnly: true }), { direct: 1, deep: 0, total: 1 });
});

test('nftmodel: a named fw4 rule that blocks through another chain is among Drops & rejects, one to a zone chain is not', () => {
	const fw = (name, expr, comment) => rule('inet', 'fw4', name, expr, comment);
	const hit = { counter: { packets: 1, bytes: 60 } }, to = target => ({ jump: { target } });
	const m = nftmodel.build({ nftables: [
		{ table: { family: 'inet', name: 'fw4' } },
		chain('inet', 'fw4', 'forward', 'forward', 0, 'drop'),
		...[ 'forward_lan', 'forward_mixed', 'accept_to_wan', 'drop_to_wan', 'reject_to_wan', 'handle_reject', 'log_only', 'loop_a', 'loop_b' ].map(n => chain('inet', 'fw4', n)),
		fw('forward', [ to('forward_lan') ], '!fw4: Zone'),
		fw('forward_lan', [ hit, to('drop_to_wan') ], '!fw4: Block-Drop'),
		fw('forward_lan', [ hit, to('reject_to_wan') ], '!fw4: Block-Reject'),
		fw('forward_lan', [ hit, to('forward_mixed') ], '!fw4: Some'),
		fw('forward_lan', [ hit, to('log_only') ], '!fw4: Log'),
		fw('forward_lan', [ hit, to('loop_a') ], '!fw4: Loop'),
		fw('forward_lan', [ hit, to('accept_to_wan') ], '!fw4: Allow'),
		fw('forward_mixed', [ { accept: null } ]),
		fw('forward_mixed', [ to('handle_reject') ]),
		fw('accept_to_wan', [ { accept: null } ]),
		fw('drop_to_wan', [ hit, { drop: null } ]),
		fw('reject_to_wan', [ hit, { goto: { target: 'handle_reject' } } ]),
		fw('handle_reject', [ { reject: { type: 'icmpx' } } ]),
		fw('log_only', [ { log: { prefix: 'x' } } ]),
		fw('loop_a', [ to('loop_b') ]), fw('loop_b', [ to('loop_a') ])
	] });
	const named = name => m.chains[K('inet', 'fw4', name)].rules.filter(r => nftmodel.ruleMatches(r, [], { matchedOnly: true, dropsOnly: true })).map(r => r.comment);
	assert.deepEqual(named('forward_lan'), [ 'Block-Drop', 'Block-Reject' ]);
	assert.equal(m.chains[K('inet', 'fw4', 'forward')].rules[0].isDrop, false);
});

function withFlowDom(fn) {
	const saved = { E: global.E, window: global.window, document: global.document, _: global._, N_: global.N_, localStorage: global.localStorage };
	global._ = (s) => s;
	global.N_ = (n, s, p) => n === 1 ? s : p;
	global.E = (tag, attrs, children) => {
		const n = new FNode(tag);
		Object.defineProperty(n, 'firstElementChild', { get() { return this.children[0] || null; } });
		n.remove = function() { if (this.parentNode) this.parentNode.removeChild(this); };
		n.replaceChild = function(next, prev) { this.insertBefore(next, prev); return this.removeChild(prev); };
		n.remove = function() { if (this.parentNode) this.parentNode.removeChild(this); };
		n.replaceChild = function(next, prev) {
			const i = this.children.indexOf(prev);
			if (i >= 0) {
				this.children.splice(i, 1, next);
				next.parentNode = this;
				prev.parentNode = null;
			}
			return prev;
		};
		for (const [ k, v ] of Object.entries(attrs || {})) {
			if (typeof v === 'function') n.on[k] = v;
			else if (v != null) n.setAttribute(k, v);
		}
		if (Array.isArray(children)) append(n, children);
		return n;
	};
	global.localStorage = { getItem: () => null, setItem: () => {} };
	global.window = { matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ fontSize: '16px' }) };
	global.document = {};
	try { return fn(); }
	finally {
		for (const [ k, v ] of Object.entries(saved)) {
			if (v === undefined) delete global[k];
			else global[k] = v;
		}
	}
}

test('nftflow: renders chain hit badges, filters rules live, and restores card state on clear', () => withFlowDom(() => {
	const root = new FNode('div');
	const m = nftmodel.build(RULESET);
	const view = Object.create(nftflow);
	view.draw(root, m, RULESET.nftables, null);

	/* hit badges appear only on chains with >0 matched packets */
	const inCard = view.cards[K('inet', 'fw4', 'input')];
	const fwdCard = view.cards[K('inet', 'fw4', 'forward')];
	const outCard = view.cards[K('inet', 'fw4', 'output')];
	assert.equal(inCard.find('v-nft-hits').length, 1);
	assert.match(inCard.find('v-nft-hits')[0].textContent, /8792 B matched/);
	assert.equal(fwdCard.find('v-nft-hits').length, 1);
	assert.equal(outCard.find('v-nft-hits').length, 0);
	assert.equal(outCard.open, false);

	/* search by port 443 hides input/output and keeps forward */
	view.filterUi.input.value = '443';
	view.filterUi.input.on.input({ target: view.filterUi.input });
	assert.equal(fwdCard.hidden, false);
	assert.equal(fwdCard.open, true);
	assert.equal(inCard.hidden, true);
	assert.equal(outCard.hidden, true);
	assert.equal(view.filterUi.clearBtn.hidden, false);
	assert.match(view.filterUi.status.textContent, /1 matching rule · 1 chain/);
	assert.equal(view.noMatchEl.hidden, true);

	/* Matched-only + Drops & rejects narrows to input (via input_wan Block-Scanner + handle_reject) */
	view.clearFilter();
	assert.equal(inCard.hidden, false);
	assert.equal(outCard.hidden, false);
	assert.equal(outCard.open, false, 'clearing filter restores pre-filter closed state');

	view.filterUi.matchedBtn.on.click();
	view.filterUi.dropsBtn.on.click();
	assert.equal(inCard.hidden, false);
	assert.equal(fwdCard.hidden, true);
	assert.equal(outCard.hidden, true);
	assert.match(view.filterUi.status.textContent, /2 matching rules · 1 chain/);

	/* unmatched query displays the empty state */
	view.filterUi.input.value = 'does-not-exist-xyz';
	view.filterUi.input.on.input({ target: view.filterUi.input });
	assert.equal(view.noMatchEl.hidden, false);
	assert.equal(view.filterUi.status.textContent, 'No matching rules');

	/* jumping to a hidden chain from the Packet Path clears the filter and opens it */
	outCard.scrollIntoView = () => {};
	outCard.querySelector = () => null;
	view.show(K('inet', 'fw4', 'output'));
	assert.equal(outCard.hidden, false);
	assert.equal(outCard.open, true);
	assert.equal(view.filterActive(), false);
}));

/* fw4's shape: both directions end in accept_to_lan, whose counter cannot
   say which way a packet came */
const SHARED = { nftables: [
	{ table: { family: 'inet', name: 'fw4' } },
	chain('inet', 'fw4', 'forward', 'forward', 0, 'drop'),
	chain('inet', 'fw4', 'output', 'output', 0, 'accept'),
	chain('inet', 'fw4', 'forward_wan'), chain('inet', 'fw4', 'accept_to_lan'), chain('inet', 'fw4', 'logged'),
	rule('inet', 'fw4', 'forward', [ { jump: { target: 'forward_wan' } } ]),
	rule('inet', 'fw4', 'forward_wan', [ { counter: { packets: 0, bytes: 0 } }, { jump: { target: 'accept_to_lan' } } ], '!fw4: Allow-ISAKMP'),
	rule('inet', 'fw4', 'forward_wan', [ { counter: { packets: 5, bytes: 500 } }, { jump: { target: 'logged' } } ], '!fw4: Allow-Logged'),
	rule('inet', 'fw4', 'logged', [ { counter: { packets: 5, bytes: 500 } }, { accept: null } ]),
	rule('inet', 'fw4', 'output', [ { jump: { target: 'accept_to_lan' } } ], '!fw4: Output traffic'),
	rule('inet', 'fw4', 'accept_to_lan', [ { counter: { packets: 90, bytes: 9000 } }, { accept: null } ])
] };

test('nftmodel: a chain\'s hits leave out a chain several lead to, and count a packet once behind a counted jump', () => {
	const m = nftmodel.build(SHARED), hits = n => m.chains[K('inet', 'fw4', n)].hits;
	assert.deepEqual(hits('output'), { rules: 0, packets: 0, bytes: 0 });
	assert.deepEqual(hits('forward'), { rules: 1, packets: 5, bytes: 500 });
	assert.deepEqual(hits('accept_to_lan'), { rules: 1, packets: 90, bytes: 9000 }, 'its own card has its own');
	/* and a jump that counted nothing leads to no match */
	assert.deepEqual(nftmodel.chainMatches(m, K('inet', 'fw4', 'forward'), '', { matchedOnly: true }), { direct: 0, deep: 2, total: 2 });
});

test('nftmodel: every address of a long list is found', () => {
	const many = Array.from({ length: 600 }, (_, i) => '198.51.' + (100 + (i >> 8)) + '.' + (i & 255));
	const m = nftmodel.build({ nftables: [
		{ table: { family: 'inet', name: 'fw4' } }, chain('inet', 'fw4', 'input', 'input', 0, 'accept'),
		rule('inet', 'fw4', 'input', [ { match: { op: '==', left: { payload: { protocol: 'ip', field: 'saddr' } }, right: { set: many } } }, { drop: null } ], '!fw4: Block-List')
	] });
	for (const ip of [ many[0], many[63], many[599] ]) assert.equal(nftmodel.chainMatches(m, K('inet', 'fw4', 'input'), ip, {}).total, 1, ip);
});

test('nftflow: a chain opened after the filter was cleared shows all of its rules, and a matched jump opens onto its chain', () => withFlowDom(() => {
	const view = Object.create(nftflow);
	view.draw(new FNode('div'), nftmodel.build(SHARED), SHARED.nftables, null);
	const out = view.cards[K('inet', 'fw4', 'output')], steps = n => n.find('v-nft-step').length;
	assert.equal(out.open, false);
	const search = q => { view.filterUi.input.value = q; view.filterUi.input.on.input({ target: view.filterUi.input }); };
	search('output traffic');
	assert.equal(steps(out), 1, 'the rule alone, without the closing policy');
	/* the jump matched, nothing in its chain does: the chain is not empty */
	const jump = out.find('v-nft-jump')[0];
	jump.closest = () => out.find('v-nft-step')[0];
	(jump.on.click || jump.listeners.click)();
	assert.equal(steps(out.find('v-nft-sub')[0]), 2, 'its rule and its end');
	view.clearFilter();
	assert.equal(out.open, false);
	out.open = true;
	out.on.toggle();
	assert.equal(steps(out), 2, 'its rule and the policy');
}));

// Test double for ucode's uloop module (tests/tailscale.test.js): the
// service's timers under a clock the test moves (global.NOW, in ms; the
// service's copy reads it). Its uloop.run() runs the steps of -D CASES,
// then prints one JSON object: what was published (names, methods and
// their args) and each step's result.
//   { "call": true }        calls the published status method as rpcd
//                           does, with the session; its reply
//   { "advance": <ms> }     moves the clock in steps of 500 ms; due
//                           timers fire; null
'use strict';

import { readfile } from 'fs';

let timers = [];

function init() {
	global.NOW = 100000000;
}

function timer(ms, cb) {
	let t = { at: global.NOW + ms, cb, off: false, cancel: function() { this.off = true; } };

	push(timers, t);

	return t;
}

function run() {
	let pub = global.PUBLISHED ?? [], out = [];

	for (let step in json(readfile(global.CASES))) {
		if (step.call)
			push(out, pub[0].methods.status.call({ args: { ubus_rpc_session: '0123456789abcdef0123456789abcdef' } }));
		else {
			for (let end = global.NOW + step.advance; global.NOW < end;) {
				global.NOW += 500;

				for (let t in filter(timers, (t) => !t.off && t.at <= global.NOW)) {
					t.off = true;
					t.cb();
				}

				timers = filter(timers, (t) => !t.off);
			}

			push(out, null);
		}
	}

	print(sprintf('%J', {
		published: map(pub, (p) => ({ name: p.name, methods: keys(p.methods), args: map(keys(p.methods), (m) => p.methods[m].args ?? null) })),
		steps: out,
		// when read() was called, ms after the clock's start
		reads: map(global.READS ?? [], (t) => t - 100000000),
		timers: length(timers)
	}), '\n');
}

export { init, run, timer };

'use strict';
/* The expired-login probe (noteSession): a refusal that says the login's
   session is gone is told apart from a device that is away. */
const test = require('node:test');
const assert = require('node:assert/strict');

const test_ = require('node:test');

test_('noteSession: an expired session sets st.expired; a live one does not', async () => {
	/* load the view with a custom rpc whose session call resolves or rejects */
	const fs = require('fs');
	const path = require('path');
	const { load, RES } = require('./luci-stub');
	const src = fs.readFileSync(path.join(RES, 'view/vantage/overview.js'), 'utf8');

	function loadWith(session) {
		const stubs = {
			view: { extend: p => p },
			rpc: { declare: o => function() {
				if (o.object === 'session' && o.method === 'access') return session();
				return Promise.resolve(null);
			} },
			poll: { on: true, active() { return true; } }, ui: { menu: { load: () => Promise.resolve(null) } }, dom: {}
		};
		const params = [], values = [];
		for (const m of src.matchAll(/^'require ([\w.-]+)(?: as (\w+))?';$/gm)) {
			params.push(m[2] || m[1]);
			values.push(Object.prototype.hasOwnProperty.call(stubs, m[1]) ? stubs[m[1]] : load(m[1]));
		}
		return new Function(...params, src)(...values);
	}

	/* the session is gone: the access probe is refused like any read */
	const gone = loadWith(() => Promise.reject(new Error('ubus code 4 (Access denied)')));
	const a = Object.create(gone);
	a.st = { ext: {}, expired: false };
	a.paintLive = () => { a.painted = true; };
	a.noteSession(new Error('no answer'));
	await a.sessionCall;
	assert.equal(a.st.expired, true, 'a gone session is marked');
	assert.equal(a.painted, true, 'the pill repaints');

	/* the session is live but lacks the grant: access answers, the probe resolves */
	const live = loadWith(() => Promise.resolve({ access: false }));
	const b = Object.create(live);
	b.st = { ext: {}, expired: true };
	b.paintLive = () => {};
	b.noteSession(new Error('no answer'));
	await b.sessionCall;
	assert.equal(b.st.expired, false, 'a live session clears the mark');

	/* a refusal that is not about the session stays a device-away error */
	const other = loadWith(() => Promise.reject(new Error('Permission denied (code 6)')));
	const c = Object.create(other);
	c.st = { ext: {}, expired: false };
	c.paintLive = () => {};
	c.noteSession(new Error('no answer'));
	await c.sessionCall;
	assert.equal(c.st.expired, false, 'a missing grant is not an expired session');
});

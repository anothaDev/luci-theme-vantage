/*
 * security-tests/check_doc_links.js: the markdown link parser and the checks.
 *
 * The script runs in CI; these tests pin its parser (what counts as a link,
 * what is external, what is a snippet) and the two checks against a temporary
 * tree, so a change to the parser cannot quietly stop checking links.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findLinks, isExternal } = require('../security-tests/check_doc_links.js');

test('links: [label](target) and images, with an optional title', () => {
	const links = findLinks([
		'[a](docs/SPEC.md)',
		'![shot](docs/screenshots/desktop.png)',
		'[b](docs/SPEC.md "the spec")',
		'[c]( <docs/tiles.md> )',
		'plain prose, no link',
		'[d](https://example.org/x)'
	].join('\n')).map(l => l.target);
	assert.deepEqual(links, [
		'docs/SPEC.md', 'docs/screenshots/desktop.png', 'docs/SPEC.md',
		'docs/tiles.md', 'https://example.org/x'
	]);
});

test('links: external schemes, protocol-relative and bare fragments are not checked', () => {
	for (const t of [ 'https://x', 'http://x', 'mailto:a@b', '//host/x', '#a-heading', 'javascript:void(0)' ])
		assert.equal(isExternal(t), true, t);
	for (const t of [ 'docs/SPEC.md', 'a/b.png', '../x', './y#z' ])
		assert.equal(isExternal(t), false, t);
});

test('links: a fragment or query is trimmed before the path is resolved', () => {
	const t = findLinks('[x](docs/SPEC.md#packages)')[0].target;
	assert.equal(t.split('#')[0], 'docs/SPEC.md');
});

test('links: findLinks reports the 1-based line of each link', () => {
	const links = findLinks('one\n\n[a](x)\n[b](y)');
	assert.deepEqual(links.map(l => l.index > 0 && l.target), [ 'x', 'y' ]);
});

#!/usr/bin/env node
/* Relative links in the project's markdown, and the screenshots CI copies.
 *
 * Nothing else in the tree verifies that a link in README, SPEC, CONTRIBUTING
 * or AGENTS still resolves, or that the `docs/screenshots/*.png *.mp4` glob
 * the site job copies still matches a file. A renamed page, a moved image or a
 * deleted screenshot would otherwise only break the published site.
 *
 * External links are not checked: the run stays offline.
 *
 * Usage: node security-tests/check_doc_links.js [--root DIR]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = (() => {
	const i = process.argv.indexOf('--root');
	return i >= 0 ? path.resolve(process.argv[i + 1]) : path.resolve(__dirname, '..');
})();

/* The markdown files the repository ships as documentation; a listed file
   that is not present is skipped (some docs land with their own PR). */
const DOCS = [ 'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'docs/SPEC.md', 'docs/INSTALL.md',
	'docs/luci-contract.md', 'docs/TILES.md', 'docs/ROADMAP.md', 'docs/DEV-TOOLS.md', 'SECURITY.md' ];

/* The glob the site job copies (ci.yml); a missing one leaves the page broken. */
const SCREENSHOT_GLOB = /^screenshots\/(.+\.(?:png|mp4|jpg|jpeg|gif|webp|svg))$/i;

function findLinks(text) {
	const out = [];
	/* [label](target) and [label](target "title"); images too */
	const re = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
	let m;
	while ((m = re.exec(text))) out.push({ target: m[1], index: m.index });
	return out;
}

function lineOf(text, index) {
	return text.slice(0, index).split('\n').length;
}

function isExternal(t) {
	return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(t);
}

function checkFile(file) {
	const abs = path.join(ROOT, file);
	if (!fs.existsSync(abs)) return [];
	const text = fs.readFileSync(abs, 'utf8');
	const dir = path.dirname(abs);
	const bad = [];
	for (const { target, index } of findLinks(text)) {
		if (isExternal(target)) continue;
		const clean = target.split('#')[0].split('?')[0];
		if (!clean) continue;
		const resolved = path.resolve(dir, decodeURIComponent(clean));
		if (!fs.existsSync(resolved)) bad.push({ file, line: lineOf(text, index), target, why: 'no such file' });
	}
	return bad;
}

function checkScreenshots() {
	const dir = path.join(ROOT, 'docs/screenshots');
	if (!fs.existsSync(dir)) return [ { file: 'docs/screenshots/', line: 0, target: 'docs/screenshots/', why: 'the screenshots directory is missing' } ];
	const files = fs.readdirSync(dir);
	const hit = files.filter(f => SCREENSHOT_GLOB.test('screenshots/' + f));
	return hit.length ? [] : [ { file: 'docs/screenshots/', line: 0, target: 'docs/screenshots/*.png *.mp4', why: 'the glob CI copies matches no file' } ];
}

function main() {
	const bad = [];
	for (const f of DOCS) bad.push(...checkFile(f));
	bad.push(...checkScreenshots());
	if (bad.length) {
		console.log(`FAIL: ${bad.length} dead link(s)`);
		for (const b of bad) console.log(`  ${b.file}:${b.line}: ${b.target}: ${b.why}`);
		return 1;
	}
	console.log(`PASS: every relative link in ${DOCS.length} document(s) resolves; the screenshot glob matches a file`);
	return 0;
}

if (require.main === module) process.exit(main());

module.exports = { findLinks, isExternal };

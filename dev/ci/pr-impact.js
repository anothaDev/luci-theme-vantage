'use strict';

/* Advisory PR summary. Compare the merge tree with its first parent, the
   same base used for the package comparison. Never load a package or test. */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [ base, head, artifacts ] = process.argv.slice(2);
if (![ base, head ].every(s => /^[a-f0-9]{40}$/.test(s))) throw new Error('Expected base and merge SHAs');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const diff = (...args) => git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', ...args);
const files = diff('--name-status', '-z', base, head, '--').split('\0');
const changes = [];
for (let i = 0; i + 1 < files.length; i += 2) changes.push({ status: files[i], file: files[i + 1] });

const lines = [ '## PR impact', '', 'Base `' + base.slice(0, 10) + '` → merge `' + head.slice(0, 10) + '`' ];
// Paths and grants come from contributors. Keep them inside a single Markdown cell.
const code = s => '`' + s.slice(0, 200).replace(/[^a-zA-Z0-9._/*:+ @-]/g, '?') + '`';
function section(title, rows, empty) {
	lines.push('', '### ' + title, '');
	if (!rows.length) lines.push(empty);
	else lines.push(...rows.slice(0, 50));
	if (rows.length > 50) lines.push('', (rows.length - 50) + ' more rows omitted.');
}

function grants(ref, file) {
	const entries = new Set();
	function walk(value, keys) {
		if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item !== 'string') throw new Error('Unexpected ACL entry');
				entries.add(JSON.stringify([ ...keys, item ]));
			}
		} else {
			if (!value || typeof value !== 'object') throw new Error('Unexpected ACL scope');
			for (const [ key, child ] of Object.entries(value)) walk(child, [ ...keys, key ]);
		}
	}
	const acl = JSON.parse(git('show', ref + ':' + file));
	for (const [ group, rule ] of Object.entries(acl))
		for (const access of [ 'read', 'write' ])
			if (Object.hasOwn(rule, access)) walk(rule[access], [ group, access ]);
	return entries;
}

function permissions() {
	const rows = [];
	for (const { status, file } of changes) {
		if (!/^luci-[^/]+\/root\/usr\/share\/rpcd\/acl\.d\/[^/]+\.json$/.test(file)) continue;
		try {
			const before = status === 'A' ? new Set() : grants(base, file);
			const after = status === 'D' ? new Set() : grants(head, file);
			const show = item => JSON.parse(item).map(code).join(' ') + ' in ' + code(file);
			for (const item of before) if (!after.has(item)) rows.push('- Removed ' + show(item));
			for (const item of after) if (!before.has(item)) rows.push('- Added ' + show(item));
		} catch {
			rows.push('- Could not compare ' + code(file));
		}
	}
	section('RPC permissions', rows, 'No changes to package ACL grants.');
	const workflows = changes.filter(c => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(c.file));
	for (const { file } of workflows.slice(0, 10)) lines.push('', 'Review workflow permissions in ' + code(file) + '.');
}

// Line counts are prompts for review, not a judgment about test strength.
function testEdits(file) {
	const patch = diff('-U0', base, head, '--', ':(literal)' + file);
	const assertions = [ 0, 0 ], skips = [ 0, 0 ], all = [ 0, 0 ], removed = [];
	let oldLine;
	for (const line of patch.split('\n')) {
		const hunk = /^@@ -(\d+)/.exec(line);
		if (hunk) { oldLine = Number(hunk[1]); continue; }
		if (oldLine == null) continue;
		if (line[0] === ' ') { oldLine++; continue; }
		if (line[0] !== '-' && line[0] !== '+') continue;
		const side = line[0] === '-' ? 0 : 1;
		all[side]++;
		// A test may contain another test as fixture text.
		const source = line.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\/.*$/g, ' ');
		if (/\bassert(?:\.\w+)?\s*\(/.test(source)) {
			assertions[side]++;
			if (!side) removed.push('L' + oldLine);
		}
		if (/\b(?:skip|todo|only)\s*[:(]/.test(source)) skips[side]++;
		if (!side) oldLine++;
	}
	const pair = ([ before, after ]) => '-' + before + ' / +' + after;
	const refs = removed.slice(0, 5).join(', ') + (removed.length > 5 ? ', …' : '');
	return '| ' + [ code(file), pair(assertions), pair(skips), pair(all), refs ].join(' | ') + ' |';
}

function tests() {
	const rows = changes.filter(c => /^(tests|security-tests|dev\/e2e)\//.test(c.file)).map(c => testEdits(c.file));
	section('Tests', rows.length ? [
		'Changed lines (removed / added). Inspect the diff for changes to expectations.',
		'', '| File | Assertions | Skip, TODO or only | All edits | Removed assertions in base |',
		'| --- | ---: | ---: | ---: | --- |', ...rows
	] : [], 'No test files changed.');
}

function sizes(side, sdk) {
	const dir = path.join(artifacts, side, 'vantage-' + sdk);
	const record = path.join(dir, 'BUILDINFO');
	if (!fs.existsSync(record) || !fs.lstatSync(record).isFile()) return null;
	const info = fs.readFileSync(record, 'utf8').split('\n');
	if (!info.includes('rev=' + (side === 'base' ? base : head)) || !info.includes('sdk_release=' + sdk)) return null;
	const sizes = new Map();
	const format = sdk === process.env.SDK_APK ? '.apk' : '.ipk';
	for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!/\.(apk|ipk)$/.test(file.name)) continue;
		const match = /^(luci-(?:app|theme|i18n)-vantage[-\w]*?)(?:-[\d.]+-r\d+\.apk|_[\d.]+-r?\d+_all\.ipk)$/.exec(file.name);
		if (!match || !file.isFile() || !file.name.endsWith(format) || sizes.has(match[1])) return null;
		sizes.set(match[1], fs.statSync(path.join(dir, file.name)).size);
	}
	if (!sizes.size) return null;
	sizes.set('Total', Array.from(sizes.values()).reduce((a, b) => a + b, 0));
	return sizes;
}

function downloads() {
	const sdks = [ process.env.SDK_APK, process.env.SDK_IPK ];
	const builds = sdks.map(sdk => [ sizes('base', sdk), sizes('pr', sdk) ]);
	if (builds.every(([, after ]) => !after)) {
		section('Download bytes', [], 'PR packages unavailable. No size comparison.');
		return;
	}
	function cell(name, [ before, after ]) {
		if (!after) return 'unavailable';
		const a = before?.get(name), b = after.get(name);
		if (!before) return b == null ? '—' : b + ' (no baseline)';
		if (b == null) return a == null ? '—' : 'removed';
		if (a == null) return b + ' (new)';
		const delta = b - a;
		return b + ' (' + (delta > 0 ? '+' : '') + delta + ')';
	}
	const names = new Set(builds.flat().filter(Boolean).flatMap(map => Array.from(map.keys())));
	const labels = sdks.map((sdk, i) => sdk + (builds[i][1] ? '' : ' unavailable'));
	const rows = [ '| Package | ' + labels.join(' | ') + ' |', '| --- | ---: | ---: |' ];
	for (const name of Array.from(names).sort()) {
		if (name.startsWith('luci-i18n-') && builds.every(([ a, b ]) => a?.get(name) === b?.get(name))) continue;
		rows.push('| ' + code(name) + ' | ' + builds.map(pair => cell(name, pair)).join(' | ') + ' |');
	}
	section('Download bytes (change from base)', rows);
	lines.push('', 'Total includes all packages. Unchanged translations are hidden.');
}

permissions();
tests();
if (artifacts) downloads();
console.log(lines.join('\n'));

#!/usr/bin/env node
// Thin proxy in front of @intlayer/lsp:
// - patches the upstream Windows URI bug on every launch
// - advertises inlayHintProvider and answers textDocument/inlayHint itself
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const UPSTREAM = join(HERE, 'node_modules', '@intlayer', 'lsp', 'dist', 'esm', 'index.mjs');
const URI_FIX = `const uriToPath = (uri) => {
	const path = decodeURIComponent(new URL(uri).pathname);
	return /^\\/[A-Za-z]:\\//.test(path) ? path.slice(1) : path;
};`;
const LOG_LINE = 'const log = (message) => connection.console.log(`[Intlayer LSP] ${message}`);';

function patchUpstream() {
	let source = readFileSync(UPSTREAM, 'utf8');
	if (source.includes('const uriToPath = (uri) =>')) return;
	// Replace first so the injected helper keeps the original expression.
	source = source.replaceAll('decodeURIComponent(new URL(uri).pathname)', 'uriToPath(uri)');
	source = source.replace(
		'decodeURIComponent(new URL(parameters.workspaceFolders[0].uri).pathname)',
		'uriToPath(parameters.workspaceFolders[0].uri)',
	);
	source = source.replace(LOG_LINE, `${LOG_LINE}\n${URI_FIX}`);
	writeFileSync(UPSTREAM, source, 'utf8');
}
patchUpstream();

const upstream = spawn(process.execPath, [UPSTREAM, '--stdio'], {
	cwd: HERE,
	stdio: ['pipe', 'pipe', 'inherit'],
});

const documents = new Map();
const uriToPath = (uri) => {
	const path = decodeURIComponent(new URL(uri).pathname);
	return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
};
let workspaceRoot = '';
let cachedLocale;

function frame(msg) {
	const body = Buffer.from(JSON.stringify(msg), 'utf8');
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}
function write(stream, msg) {
	stream.write(frame(msg));
}
function parser(stream, onMessage) {
	let buffered = Buffer.alloc(0);
	stream.on('data', (chunk) => {
		buffered = Buffer.concat([buffered, chunk]);
		for (;;) {
			const end = buffered.indexOf('\r\n\r\n');
			if (end < 0) return;
			const header = buffered.slice(0, end).toString();
			const match = /Content-Length: (\d+)/i.exec(header);
			if (!match) {
				buffered = buffered.slice(end + 4);
				continue;
			}
			const length = Number(match[1]);
			if (buffered.length < end + 4 + length) return;
			const body = buffered.slice(end + 4, end + 4 + length).toString();
			buffered = buffered.slice(end + 4 + length);
			try {
				onMessage(JSON.parse(body));
			} catch {
				// Ignore malformed frames rather than killing both processes.
			}
		}
	});
}

const clientToServer = new Map();
const serverToClient = new Map();
let nextServerId = 1_000_000;
let nextClientId = 2_000_000;

function offsetAt(text, position) {
	const lines = text.split(/\r?\n/);
	let offset = 0;
	for (let i = 0; i < position.line && i < lines.length; i++) offset += lines[i].length + 1;
	return offset + position.character;
}
function positionAt(text, offset) {
	const before = text.slice(0, offset);
	const lines = before.split(/\r?\n/);
	return { line: lines.length - 1, character: lines[lines.length - 1].length };
}
function applyChange(text, change) {
	if (!change.range) return change.text;
	const start = offsetAt(text, change.range.start);
	const end = offsetAt(text, change.range.end);
	return text.slice(0, start) + change.text + text.slice(end);
}
async function defaultLocale() {
	if (cachedLocale) return cachedLocale;
	cachedLocale = 'en';
	try {
		const { getConfiguration } = await import('@intlayer/config/node');
		const config = getConfiguration({ baseDir: workspaceRoot || HERE });
		cachedLocale = config.internationalization?.defaultLocale || 'en';
	} catch {
		// Fall back to English when the project config cannot be loaded.
	}
	return cachedLocale;
}
function localeValue(body, locale) {
	const expression = new RegExp(`(?:^|[,{\\s])${locale}\\s*:\\s*(['"\`])([\\s\\S]*?)\\1`);
	return expression.exec(body)?.[2];
}
function truncate(value, max) {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const dictionaryCache = new Map();
async function dictionary(key) {
	if (dictionaryCache.has(key)) return dictionaryCache.get(key);
	let result = null;
	try {
		const { getConfiguration } = await import('@intlayer/config/node');
		const config = getConfiguration({ baseDir: workspaceRoot || HERE });
		const data = JSON.parse(readFileSync(join(config.system.unmergedDictionariesDir, `${key}.json`), 'utf8'));
		result = Array.isArray(data) ? data[0] : data;
	} catch {
		// No built dictionary for this key yet.
	}
	dictionaryCache.set(key, result);
	return result;
}
function valueOf(node, locale) {
	if (typeof node === 'string') return node;
	if (!node || typeof node !== 'object') return null;
	if (node.translation && typeof node.translation === 'object') {
		return node.translation[locale] ?? node.translation.en ?? Object.values(node.translation)[0];
	}
	if (typeof node.value === 'string') return node.value;
	return null;
}
// ponytail: regex parser — destructured/aliased usages aren't resolved; add AST when needed.
async function usageHints(text, locale) {
	const variables = new Map();
	const caller = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:useIntlayer|getIntlayer|useDictionary|getDictionary)\s*(?:<[^>]*>)?\s*\(\s*['"`]([^'"`]+)['"`]/g;
	for (const match of text.matchAll(caller)) variables.set(match[1], match[2]);

	const hints = [];
	for (const [name, key] of variables) {
		const dict = await dictionary(key);
		if (!dict?.content) continue;
		const usage = new RegExp(`\\b${escapeRegExp(name)}((?:\\.[A-Za-z_$][\\w$]*)+)`, 'g');
		for (const match of text.matchAll(usage)) {
			const path = match[1].slice(1).split('.');
			let node = dict.content;
			for (const segment of path) {
				node = node?.[segment];
				if (!node) break;
			}
			const value = valueOf(node, locale);
			if (!value) continue;
			hints.push({
				position: positionAt(text, match.index + match[0].length),
				label: truncate(value, 80),
				kind: 1,
				tooltip: `Intlayer · ${key}.${path.join('.')} (${locale})`,
			});
		}
	}
	return hints;
}
async function computeHints(params) {
	const uri = params.textDocument?.uri || '';
	const text = documents.get(uri);
	if (!text) return [];
	const locale = await defaultLocale();
	// ponytail: regex parser — nested objects inside t({}) may truncate hints.
	if (/\.content\.(?:ts|tsx|js|jsx|mjs|cjs|json|json5|jsonc|md)$/.test(uri)) {
		const hints = [];
		for (const match of text.matchAll(/\bt\s*\(\s*\{([\s\S]*?)\}\s*\)/g)) {
			const value = localeValue(match[1], locale) ?? localeValue(match[1], 'en');
			if (!value) continue;
			hints.push({
				position: positionAt(text, match.index + match[0].length),
				label: `${locale}: ${truncate(value, 60)}`,
				kind: 2,
				tooltip: `Intlayer translation (${locale})`,
			});
		}
		return hints;
	}
	if (/\.(?:ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro)$/.test(uri)) return usageHints(text, locale);
	return [];
}

parser(process.stdin, async (msg) => {
	if (msg.method === 'initialize') {
		workspaceRoot = msg.params?.rootPath || (msg.params?.workspaceFolders?.[0]?.uri
			? uriToPath(msg.params.workspaceFolders[0].uri)
			: '');
	}
	if (msg.method === 'textDocument/inlayHint' && msg.id !== undefined) {
		write(process.stdout, { jsonrpc: '2.0', id: msg.id, result: await computeHints(msg.params) });
		return;
	}
	if (msg.id !== undefined && msg.method === undefined) {
		const serverId = serverToClient.get(msg.id);
		serverToClient.delete(msg.id);
		if (serverId !== undefined) write(upstream.stdin, { ...msg, id: serverId });
		return;
	}
	if (msg.id !== undefined) {
		const serverId = nextServerId++;
		clientToServer.set(serverId, { id: msg.id, method: msg.method });
		write(upstream.stdin, { ...msg, id: serverId });
		return;
	}
	switch (msg.method) {
		case 'textDocument/didOpen':
			documents.set(msg.params.textDocument.uri, msg.params.textDocument.text);
			break;
		case 'textDocument/didChange': {
			const uri = msg.params.textDocument.uri;
			let text = documents.get(uri) ?? '';
			for (const change of msg.params.contentChanges) text = applyChange(text, change);
			documents.set(uri, text);
			break;
		}
		case 'textDocument/didClose':
			documents.delete(msg.params.textDocument.uri);
			break;
		case 'workspace/didChangeWatchedFiles':
			dictionaryCache.clear();
			break;
	}
	write(upstream.stdin, msg);
});

parser(upstream.stdout, (msg) => {
	if (msg.id !== undefined && msg.method === undefined) {
		const info = clientToServer.get(msg.id);
		if (!info) return;
		clientToServer.delete(msg.id);
		if (info.method === 'initialize' && msg.result?.capabilities) {
			msg.result.capabilities.inlayHintProvider = true;
		}
		write(process.stdout, { ...msg, id: info.id });
		return;
	}
	if (msg.id !== undefined) {
		const clientId = nextClientId++;
		serverToClient.set(clientId, msg.id);
		write(process.stdout, { ...msg, id: clientId });
		return;
	}
	write(process.stdout, msg);
});

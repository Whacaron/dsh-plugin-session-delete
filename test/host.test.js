import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { apply, inject } from '../index.js';
import { DELETE_ROUTE } from '../engine.js';

let root;
before(async () => { root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-host-')); });
after(async () => { if (root !== undefined) await rm(root, { recursive: true, force: true }); });

async function setup({ liveAgents = [], include = ['session-a'] } = {}) {
	const snapshots = [];
	for (const id of include) {
		const directory = join(root, 'sessions', '--proj--', id);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'log');
		snapshots.push({ header: { id }, location: { kind: 'jsonl', path: join(directory, 'session.v4.jsonl.zstd') } });
	}
	const routes = [];
	const detached = [];
	const cacheDeleted = [];
	const unarchived = [];
	const unpinned = [];
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		effect(fn) { return fn(); },
		webServer: { register(route) { routes.push(route); return () => {}; } },
		sessionPersistence: { list: async () => snapshots },
		workspaceRegistry: {
			list: () => [{
				sessionIds: ['session-a', 'session-kept'],
				async detachSession(id) { detached.push(id); },
			}],
			async unarchiveSession(id) { unarchived.push(id); },
			async unpinSession(id) { unpinned.push(id); },
		},
		get(name) {
			if (name === 'agents') return { list: () => liveAgents.map((id) => ({ id })) };
			if (name === 'sessions') return { list: () => [] };
			if (name === 'storageDomain') {
				return { get: (domain) => domain === 'session_projcache' ? { table: () => ({ delete: async (id) => { cacheDeleted.push(id); return true; } }) } : undefined };
			}
			return undefined;
		},
	};
	apply(ctx);
	return { routes, detached, cacheDeleted, unarchived, unpinned, snapshots };
}

function request(method, body) {
	const payload = Buffer.from(body === undefined ? '' : body, 'utf8');
	return {
		method,
		async *[Symbol.asyncIterator]() { if (payload.byteLength > 0) yield payload; },
	};
}
function response() {
	return {
		status: undefined,
		headers: undefined,
		body: undefined,
		writeHead(status, headers) { this.status = status; this.headers = headers; },
		end(payload) { this.body = payload; },
	};
}
async function call(routes, path, req) {
	const route = routes.find((r) => r.path === path);
	assert.ok(route, `route ${path} registered`);
	const res = response();
	await route.handler(req, res);
	return { res, json: res.body === undefined ? undefined : JSON.parse(res.body.toString('utf8')) };
}

describe('host plugin', () => {
	it('declares its required services and registers only the authenticated delete route', async () => {
		assert.deepEqual([...inject], ['webServer', 'sessionPersistence', 'workspaceRegistry']);
		const h = await setup();
		assert.equal(h.routes.length, 1);
		const del = h.routes[0];
		assert.equal(del.path, DELETE_ROUTE);
		assert.equal(del.kind, 'exact');
		assert.equal(del.auth, 'required');
	});

	it('deletes one cold Session and reports its workspace/cache bookkeeping', async () => {
		const h = await setup();
		const { res, json } = await call(h.routes, DELETE_ROUTE, request('POST', JSON.stringify({ sessionId: 'session-a' })));
		assert.equal(res.status, 200);
		assert.equal(json.ok, true);
		assert.deepEqual(json.removedSessionIds, ['session-a']);
		assert.deepEqual(h.detached, ['session-a']);
		assert.deepEqual(h.unarchived, ['session-a']);
		assert.deepEqual(h.unpinned, ['session-a']);
		assert.deepEqual(h.cacheDeleted, ['session-a']);
		assert.equal(await stat(join(root, 'sessions', '--proj--', 'session-a')).catch(() => undefined), undefined);
	});

	it('refuses a non-POST method with Allow: POST', async () => {
		const h = await setup();
		const { res, json } = await call(h.routes, DELETE_ROUTE, request('GET'));
		assert.equal(res.status, 405);
		assert.equal(res.headers.allow, 'POST');
		assert.equal(json, undefined);
	});

	it('answers malformed JSON and an oversized body with invalid-id', async () => {
		const h = await setup();
		for (const bad of ['{', JSON.stringify({ sessionId: 'session-a', pad: 'x'.repeat(5000) })]) {
			const { res, json } = await call(h.routes, DELETE_ROUTE, request('POST', bad));
			assert.equal(res.status, 400);
			assert.equal(json.code, 'invalid-id');
		}
		assert.deepEqual(h.detached, []);
	});

	it('reports a missing Session as not-found', async () => {
		const h = await setup();
		const { res, json } = await call(h.routes, DELETE_ROUTE, request('POST', JSON.stringify({ sessionId: 'session-missing' })));
		assert.equal(res.status, 404);
		assert.equal(json.code, 'not-found');
	});

	it('reports a live Session as busy without touching files or bookkeeping', async () => {
		const h = await setup({ liveAgents: ['session-a'] });
		const { res, json } = await call(h.routes, DELETE_ROUTE, request('POST', JSON.stringify({ sessionId: 'session-a' })));
		assert.equal(res.status, 409);
		assert.equal(json.code, 'busy');
		assert.deepEqual(json.details.sessionIds, ['session-a']);
		assert.deepEqual(h.detached, []);
		assert.equal(await stat(join(root, 'sessions', '--proj--', 'session-a')).then(() => true), true);
	});
});

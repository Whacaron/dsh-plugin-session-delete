/**
 * DeepSeek Harness Host half of the Session delete plugin.
 *
 * The browser cannot touch `$DSH_HOME`, so the Client posts one Session id to
 * this exact Web route and this half performs the deletion through
 * `./engine.js`. Routes registered on `ctx.webServer` default to the `required`
 * authentication policy, so only an admitted browser Peer reaches the handler.
 */

import { lstat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	DELETE_ROUTE, SessionDeleteError, deleteSession, deleteSessionViaRegistry, isSessionDeleteError,
} from './engine.js';

/** Host services the plugin cannot work without. */
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry'];

/** Largest accepted request body. */
const BODY_LIMIT_BYTES = 4096;

/** Stable DSH home fallback for the default storage-json layout. */
function dshHome() {
	const configured = process.env.DSH_HOME;
	if (typeof configured === 'string' && configured.trim() !== '') return configured;
	return join(homedir(), '.dsh');
}

/** Read one UTF-8 JSON object from a Node request. */
async function readJson(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
		total += bytes;
		if (total > BODY_LIMIT_BYTES) throw new SessionDeleteError('invalid-id', 'request body is too large');
		chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
	}
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
		if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
		return value;
	} catch {
		throw new SessionDeleteError('invalid-id', 'request body is not a JSON object');
	}
}

/** Write a JSON response. */
function sendJson(res, status, body) {
	const payload = Buffer.from(JSON.stringify(body), 'utf8');
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': String(payload.byteLength),
		'cache-control': 'no-store',
	});
	res.end(payload);
}

/** Status for one known refusal code. */
function statusOf(code) {
	switch (code) {
		case 'invalid-id':
			return 400;
		case 'not-found':
			return 404;
		case 'busy':
			return 409;
		case 'unsupported-storage':
			return 501;
		case 'artifact-missing':
		case 'subagent':
			return 409;
		default:
			return 500;
	}
}

/** Remove the derived projection-cache record through the Storage domain, with a file fallback. */
async function deleteProjectionCache(ctx, sessionId) {
	const domain = ctx.get('storageDomain')?.get?.('session_projcache');
	const table = domain?.table?.('sessions');
	if (typeof table?.delete === 'function') return (await table.delete(sessionId)) === true;

	const file = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
	const info = await lstat(file).catch(() => undefined);
	if (info === undefined) return false;
	await rm(file, { force: true });
	return true;
}

/**
 * Build the engine's dependency seam from the live Host services.
 * @param ctx - plugin context with webServer, sessionPersistence and workspaceRegistry.
 */
function createDeps(ctx) {
	const registry = ctx.workspaceRegistry;
	return {
		// dsh >= 0.4 ships an official permanent-delete API on the registry.
		// When present it owns live-session stopping, locks, artifact removal
		// and all Workspace bookkeeping; the legacy out-of-band engine below is
		// the fallback for dsh 0.3.x.
		registryDelete: typeof registry.deleteSession === 'function'
			? (sessionId) => registry.deleteSession(sessionId)
			: undefined,
		listSnapshots: () => ctx.sessionPersistence.list(),
		liveAgentIds: () => (ctx.get('agents')?.list() ?? []).map((agent) => agent.id),
		liveSessionIds: () => (ctx.get('sessions')?.list() ?? []).map((session) => session.id),
		async forgetSession(sessionId) {
			for (const workspace of registry.list()) {
				if (typeof workspace.detachSession === 'function' && workspace.sessionIds.includes(sessionId)) {
					await workspace.detachSession(sessionId);
				}
			}
			await registry.unarchiveSession(sessionId);
			await registry.unpinSession(sessionId);
		},
		deleteProjectionCache: (sessionId) => deleteProjectionCache(ctx, sessionId),
		lstat,
		async removeDirectory(directory) {
			await rm(directory, { recursive: true, force: true });
		},
	};
}

/**
 * Register the Host routes.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: DELETE_ROUTE,
		auth: 'required',
		handler: async (req, res) => {
			if (req.method !== 'POST') {
				res.writeHead(405, { allow: 'POST' });
				res.end();
				return;
			}
			try {
				const body = await readJson(req);
				const deps = createDeps(ctx);
				const report = deps.registryDelete !== undefined
					? await deleteSessionViaRegistry(deps, body.sessionId)
					: await deleteSession(deps, body.sessionId);
				ctx.logger.info(`session-delete: removed ${report.removedSessionIds.length} session(s) via ${report.mode ?? 'out-of-band'}: ${report.removedSessionIds.join(', ')}`);
				sendJson(res, 200, { ok: true, ...report });
			} catch (error) {
				if (isSessionDeleteError(error)) {
					sendJson(res, statusOf(error.code), { ok: false, code: error.code, details: error.details });
					return;
				}
				ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
				sendJson(res, 500, { ok: false, code: 'failed' });
			}
		},
	}), 'session-delete: POST ' + DELETE_ROUTE);

}

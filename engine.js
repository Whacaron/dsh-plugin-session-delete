/**
 * Session deletion engine for DSH 0.3.x and 0.4.x.
 *
 * On dsh >= 0.4 the Host offers the official
 * `ctx.workspaceRegistry.deleteSession(id)`: it stops live holders, takes the
 * persistence write locks, removes the stored artifacts and every Workspace
 * bookkeeping entry, and announces `workspace/session-deleted`.
 * {@link deleteSessionViaRegistry} adapts that path to this plugin's stable
 * report/error contract.
 *
 * On dsh 0.3.x the harness has no deletion API: Session persistence is
 * append-only and its backend resolves each stored Session's artifact for
 * diagnostics/export (`SessionPersistenceSnapshot.location`).
 * {@link deleteSession} performs the out-of-band cleanup as one small,
 * testable operation:
 *
 *   1. plan: the target plus its `origin: 'subagent'` descendants;
 *   2. refuse while any of them is live / writing;
 *   3. detach them from Workspace accounting (membership, archive, pin);
 *   4. remove their projection-cache records (derived, best effort);
 *   5. remove each Session's artifact directory (subagents first, target last).
 *
 * Both paths take every side effect as a dependency, so the same code runs
 * under the Host plugin and under plain `node --test` without a harness
 * composition.
 */

import { basename, dirname } from 'node:path';

/** Stable refusal codes; the Client turns each into localized wording. */
export const REFUSAL_CODES = Object.freeze([
	'invalid-id', 'not-found', 'subagent', 'busy', 'unsupported-storage', 'artifact-missing', 'failed',
]);

/** Session ids are opaque tokens. Refuse anything path-hostile before it reaches a path. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A materialized JSONL generation the shipped backend owns. */
const ARTIFACT_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;

/** One refusal with a machine-readable code and optional details. */
export class SessionDeleteError extends Error {
	/**
	 * @param code - stable refusal code.
	 * @param message - technical explanation for logs and tests.
	 * @param details - optional structured context.
	 */
	constructor(code, message, details) {
		super(message);
		this.name = 'SessionDeleteError';
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

/**
 * Recognize this module's refusal even when the error crossed a module-identity boundary.
 * @param value - caught value.
 * @returns whether `value` is a SessionDeleteError-shaped refusal.
 */
export function isSessionDeleteError(value) {
	if (value instanceof SessionDeleteError) return true;
	if (value === null || typeof value !== 'object') return false;
	return value.name === 'SessionDeleteError'
		&& typeof value.message === 'string'
		&& REFUSAL_CODES.includes(value.code);
}

/** Validate one session id without touching the filesystem. */
export function assertSessionId(value) {
	if (typeof value !== 'string' || !SESSION_ID.test(value)) {
		throw new SessionDeleteError('invalid-id', 'the request did not carry a valid session id');
	}
	return value;
}

/**
 * Plan a deletion from persistence snapshots.
 *
 * A subagent (`origin: 'subagent'`) cannot outlive the Session that owns it, so
 * deleting an ordinary Session cascades through its subagent descendants only.
 * Ordinary forks, side conversations and rewind children are independent and
 * are never included.
 *
 * @param snapshots - `sessionPersistence.list()` snapshots.
 * @param sessionId - the clicked Session.
 * @returns the target snapshot, its subagent descendants and the snapshots to remove.
 */
export function planSessionDeletion(snapshots, sessionId) {
	assertSessionId(sessionId);
	/** @type {Map<string, { header: any, location?: any }>} */
	const byId = new Map();
	for (const snapshot of snapshots) {
		const id = snapshot?.header?.id;
		if (typeof id === 'string') byId.set(id, snapshot);
	}
	const target = byId.get(sessionId);
	if (target === undefined) {
		throw new SessionDeleteError('not-found', `session "${sessionId}" is not stored`);
	}
	if (target.header.origin === 'subagent') {
		throw new SessionDeleteError('subagent', `session "${sessionId}" is a subagent; delete its owner session instead`);
	}

	const childrenOf = new Map();
	for (const snapshot of byId.values()) {
		const header = snapshot.header;
		if (header.origin !== 'subagent' || typeof header.parentSession !== 'string') continue;
		const list = childrenOf.get(header.parentSession);
		if (list === undefined) childrenOf.set(header.parentSession, [header.id]);
		else list.push(header.id);
	}

	const descendants = [];
	const seen = new Set([sessionId]);
	const queue = [sessionId];
	while (queue.length > 0) {
		const current = queue.shift();
		for (const childId of childrenOf.get(current) ?? []) {
			if (seen.has(childId)) continue;
			seen.add(childId);
			descendants.push(childId);
			queue.push(childId);
		}
	}

	const toDelete = [target, ...descendants.map((id) => byId.get(id))];
	return { target, descendants, toDelete };
}

/**
 * Resolve the directory that holds one Session's backend artifacts.
 * @param snapshot - a persistence snapshot with `header` and `location`.
 * @returns the absolute directory owned exclusively by this Session.
 * @throws {SessionDeleteError} when the backend/layout is not one this engine can safely remove.
 */
export function artifactDirectoryOf(snapshot) {
	const id = snapshot.header.id;
	const location = snapshot.location;
	if (location === null || typeof location !== 'object'
		|| location.kind !== 'jsonl' || typeof location.path !== 'string') {
		throw new SessionDeleteError('unsupported-storage', `session "${id}" is not stored in a per-session JSONL directory`);
	}
	const file = location.path;
	if (!ARTIFACT_FILE.test(basename(file))) {
		throw new SessionDeleteError('unsupported-storage', `session "${id}" has an unrecognized artifact file name`);
	}
	const directory = dirname(file);
	if (basename(directory) !== id) {
		throw new SessionDeleteError('unsupported-storage', `session "${id}" has an unrecognized artifact directory name`);
	}
	return directory;
}

/**
 * Remove one Session and its subagent descendants.
 *
 * @param deps - filesystem, persistence, registry, cache and liveness seams.
 * @param sessionId - the requested Session id.
 * @returns a path-free report of what was removed.
 * @throws {SessionDeleteError} for every predicted refusal; other errors are unexpected I/O failures.
 */
export async function deleteSession(deps, sessionId) {
	assertSessionId(sessionId);
	const snapshots = await deps.listSnapshots();
	const plan = planSessionDeletion(snapshots, sessionId);

	const artifacts = [];
	for (const snapshot of plan.toDelete) {
		const directory = artifactDirectoryOf(snapshot);
		const info = await deps.lstat(directory).catch(() => undefined);
		if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
			throw new SessionDeleteError('artifact-missing', `session "${snapshot.header.id}" has no removable artifact directory`);
		}
		artifacts.push({ id: snapshot.header.id, directory });
	}

	const liveAgents = new Set(await deps.liveAgentIds());
	const liveSessions = new Set(await deps.liveSessionIds());
	const busyIds = plan.toDelete.map((snapshot) => snapshot.header.id)
		.filter((id) => liveAgents.has(id) || liveSessions.has(id));
	if (busyIds.length > 0) {
		throw new SessionDeleteError('busy', 'one or more target sessions are still live in this process', { sessionIds: busyIds });
	}

	// Bookkeeping first: if the process stops during the byte removal, no Workspace
	// points at a half-removed Session and a retry still finds the target header.
	for (const snapshot of plan.toDelete) {
		await deps.forgetSession(snapshot.header.id);
	}

	const clearedProjectionCache = [];
	for (const snapshot of plan.toDelete) {
		try {
			if (await deps.deleteProjectionCache(snapshot.header.id)) clearedProjectionCache.push(snapshot.header.id);
		} catch {
			// The projection cache is a fold shortcut, never an authority. A leftover
			// record is unusable without its header and cannot resurrect the Session.
		}
	}

	const removed = [];
	const removeOrder = [...artifacts.slice(1).reverse(), artifacts[0]];
	for (const artifact of removeOrder) {
		await deps.removeDirectory(artifact.directory);
		removed.push(artifact.id);
	}

	return {
		sessionId,
		removedSessionIds: plan.toDelete.map((snapshot) => snapshot.header.id),
		subagentCount: plan.descendants.length,
		removed,
		clearedProjectionCache,
	};
}

/**
 * Translate the typed refusals of `WorkspaceRegistry.deleteSession` (dsh >= 0.4)
 * into this plugin's stable {@link SessionDeleteError} codes.
 *
 * The Host package ships plain Error subclasses whose `name` is stable, so
 * matching by name also works across module/realms and bundled copies. Errors
 * this function does not recognize pass through untouched for the route to
 * answer as an unexpected failure.
 *
 * @param {unknown} error - error thrown by the Workspace registry.
 * @param {string} sessionId - the requested Session id, for fallback context.
 * @returns {unknown} a SessionDeleteError-shaped refusal, or the original error.
 */
export function mapRegistryDeleteError(error, sessionId) {
	if (isSessionDeleteError(error)) return error;
	if (error === null || typeof error !== 'object' || typeof error.name !== 'string') return error;
	const name = error.name;
	const lockDetails = Array.isArray(error.sessionIds) ? { sessionIds: error.sessionIds } : undefined;
	if (name === 'WorkspaceUnknownSessionError') {
		return new SessionDeleteError('not-found', `session "${sessionId}" is not stored`);
	}
	if (name === 'WorkspaceSessionDeleteOriginError') {
		return new SessionDeleteError('subagent', `session "${sessionId}" is a subagent; delete its owner session instead`);
	}
	if (name === 'WorkspaceSessionDeleteUnsupportedError') {
		return new SessionDeleteError('unsupported-storage', `session "${sessionId}" cannot be deleted by the session persistence backend`);
	}
	if (name === 'WorkspaceSessionReleaseTimeoutError' || name === 'SessionAlreadyOwnedError') {
		return new SessionDeleteError(
			'busy',
			'one or more target sessions could not be released for deletion',
			lockDetails ?? { sessionIds: [sessionId] },
		);
	}
	if (name === 'WorkspaceSessionDeleteFailedError') {
		return new SessionDeleteError(
			'failed',
			error instanceof Error ? error.message : 'workspace registry deletion failed',
			Array.isArray(error.remainingSessionIds) ? { remainingSessionIds: error.remainingSessionIds } : undefined,
		);
	}
	return error;
}

/**
 * Delete through the official dsh >= 0.4 `workspaceRegistry.deleteSession`.
 *
 * The registry owns stopping live holders, persistence write locks, artifact
 * removal and all Workspace bookkeeping; this adapter only validates the id,
 * maps refusals and best-effort removes the derived projection-cache records
 * of every removed member (the cache does not listen to
 * `workspace/session-deleted`).
 *
 * @param {object} deps
 * @param {(sessionId: string) => Promise<readonly string[]>} deps.registryDelete - bound `workspaceRegistry.deleteSession`.
 * @param {(sessionId: string) => Promise<boolean>} deps.deleteProjectionCache - derived-cache cleanup seam.
 * @param {string} sessionId - the requested Session id.
 * @returns {Promise<object>} the same report shape as {@link deleteSession}, plus `mode`.
 */
export async function deleteSessionViaRegistry(deps, sessionId) {
	assertSessionId(sessionId);
	let removedIds;
	try {
		removedIds = await deps.registryDelete(sessionId);
	} catch (error) {
		throw mapRegistryDeleteError(error, sessionId);
	}
	const ids = Array.isArray(removedIds) && removedIds.length > 0
		? [...new Set(removedIds.map((id) => String(id)))]
		: [sessionId];

	const clearedProjectionCache = [];
	for (const id of ids) {
		try {
			if (await deps.deleteProjectionCache(id)) clearedProjectionCache.push(id);
		} catch {
			// The projection cache is a fold shortcut, never an authority, matching the legacy engine.
		}
	}

	return {
		sessionId,
		removedSessionIds: ids,
		subagentCount: Math.max(0, ids.length - 1),
		removed: ids,
		clearedProjectionCache,
		mode: 'workspace-registry',
	};
}

/** Route shared by the Host route and the Client fetch. */
export const DELETE_ROUTE = '/dsh-session-delete/delete';

import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
	artifactDirectoryOf, assertSessionId, deleteSession, deleteSessionViaRegistry,
	isSessionDeleteError, mapRegistryDeleteError,
	planSessionDeletion, SessionDeleteError,
} from '../engine.js';

let root;

before(async () => {
	root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'));
});
after(async () => {
	if (root !== undefined) await rm(root, { recursive: true, force: true });
});

function entry(name) {
	const directory = join(root, 'sessions', '--proj--', name);
	return {
		directory,
		header: { id: name, isSeeded: false },
		location: { kind: 'jsonl', path: join(directory, 'session.v4.jsonl.zstd') },
	};
}

async function materialize(...names) {
	for (const name of names) {
		const e = entry(name);
		await mkdir(e.directory, { recursive: true });
		await writeFile(e.location.path, 'log');
	}
}

function makeDeps(snapshots, options = {}) {
	const calls = [];
	const removedDirs = [];
	return {
		calls,
		removedDirs,
		listSnapshots: async () => snapshots,
		liveAgentIds: () => options.liveAgents ?? [],
		liveSessionIds: () => options.liveSessions ?? [],
		async forgetSession(id) { calls.push(['forget', id]); },
		async deleteProjectionCache(id) { calls.push(['cache', id]); return true; },
		lstat,
		async removeDirectory(directory) {
			calls.push(['remove', directory]);
			removedDirs.push(directory);
			await rm(directory, { recursive: true, force: true });
		},
	};
}

describe('planSessionDeletion', () => {
	it('accepts a stored ordinary Session', () => {
		const plan = planSessionDeletion([entry('session-a')], 'session-a');
		assert.equal(plan.target.header.id, 'session-a');
		assert.deepEqual(plan.descendants, []);
		assert.deepEqual(plan.toDelete.map((s) => s.header.id), ['session-a']);
	});

	it('refuses an unknown id and a directly clicked subagent', () => {
		const sub = entry('session-kid');
		sub.header.origin = 'subagent';
		sub.header.parentSession = 'session-parent';
		assert.throws(() => planSessionDeletion([], 'session-missing'), (error) => error.code === 'not-found');
		assert.throws(() => planSessionDeletion([entry('session-parent'), sub], 'session-kid'), (error) => error.code === 'subagent');
	});

	it('cascades through subagent descendants only, not side conversations or ordinary forks', () => {
		const parent = entry('session-parent');
		const child = entry('session-child');
		child.header.origin = 'subagent';
		child.header.parentSession = 'session-parent';
		const grandchild = entry('session-grandchild');
		grandchild.header.origin = 'subagent';
		grandchild.header.parentSession = 'session-child';
		const side = entry('session-side');
		side.header.origin = 'side';
		side.header.parentSession = 'session-parent';
		const fork = entry('session-fork');
		fork.header.parentSession = 'session-parent';

		const plan = planSessionDeletion([parent, child, grandchild, side, fork], 'session-parent');
		assert.deepEqual(plan.descendants, ['session-child', 'session-grandchild']);
		assert.deepEqual(plan.toDelete.map((s) => s.header.id), ['session-parent', 'session-child', 'session-grandchild']);
	});

	it('refuses path-hostile ids before any lookup', () => {
		for (const id of ['..', '../../etc', 'a/b', 'a\\b', '', 'has space', 'x'.repeat(200)]) {
			assert.throws(() => assertSessionId(id), (error) => error instanceof SessionDeleteError && error.code === 'invalid-id');
		}
	});
});

describe('artifactDirectoryOf', () => {
	it('returns the Session-owned directory for a JSONL artifact', () => {
		const e = entry('session-a');
		assert.equal(artifactDirectoryOf(e), e.directory);
		assert.equal(basename(dirname(e.location.path)), 'session-a');
	});

	it('refuses a backend/layout it cannot safely remove', () => {
		const base = entry('session-a');
		assert.throws(() => artifactDirectoryOf({ ...base, location: undefined }), (error) => error.code === 'unsupported-storage');
		assert.throws(() => artifactDirectoryOf({ ...base, location: { kind: 'sqlite', path: join(root, 'db.sqlite') } }), (error) => error.code === 'unsupported-storage');
		assert.throws(() => artifactDirectoryOf({ ...base, location: { kind: 'jsonl', path: join(base.directory, 'random.jsonl') } }), (error) => error.code === 'unsupported-storage');
		assert.throws(() => artifactDirectoryOf({ ...base, location: { kind: 'jsonl', path: join(root, 'elsewhere', 'session.v4.jsonl.zstd') } }), (error) => error.code === 'unsupported-storage');
	});

	it('recognizes a refusal copied across module identity without instanceof', () => {
		const foreign = Object.assign(new Error('nope'), { name: 'SessionDeleteError', code: 'not-found' });
		assert.equal(foreign instanceof SessionDeleteError, false);
		assert.equal(isSessionDeleteError(foreign), true);
		assert.equal(isSessionDeleteError(new Error('plain')), false);
		assert.equal(isSessionDeleteError(null), false);
	});
});

describe('deleteSession', () => {
	it('clears bookkeeping and cache, then removes subagent directories before the target directory', async () => {
		const saved = root;
		root = await mkdtemp(join(saved, 'happy-'));
		try {
			await materialize('session-parent', 'session-child', 'session-grandchild', 'session-side');
			const parent = entry('session-parent');
			const child = entry('session-child');
			child.header.origin = 'subagent';
			child.header.parentSession = 'session-parent';
			const grandchild = entry('session-grandchild');
			grandchild.header.origin = 'subagent';
			grandchild.header.parentSession = 'session-child';
			const side = entry('session-side');
			side.header.origin = 'side';
			side.header.parentSession = 'session-parent';
			const deps = makeDeps([parent, child, grandchild, side]);

			const report = await deleteSession(deps, 'session-parent');

			assert.deepEqual(report.removedSessionIds, ['session-parent', 'session-child', 'session-grandchild']);
			assert.equal(report.subagentCount, 2);
			assert.deepEqual(report.clearedProjectionCache, ['session-parent', 'session-child', 'session-grandchild']);
			const forgetting = deps.calls.filter(([kind]) => kind === 'forget').map(([, id]) => id);
			assert.deepEqual(forgetting, ['session-parent', 'session-child', 'session-grandchild']);
			const removalOrder = deps.calls.filter(([kind]) => kind === 'remove').map(([, dir]) => basename(dir));
			assert.equal(removalOrder[removalOrder.length - 1], 'session-parent');
			assert.deepEqual(new Set(removalOrder.slice(0, 2)), new Set(['session-child', 'session-grandchild']));
			for (const name of ['session-parent', 'session-child', 'session-grandchild']) {
				assert.equal(await stat(join(root, 'sessions', '--proj--', name)).catch(() => undefined), undefined);
			}
			assert.equal(await stat(side.directory).then(() => true), true, 'side conversation is untouched');
		} finally {
			root = saved;
		}
	});

	it('refuses without side effects while any target member is live', async () => {
		const saved = root;
		root = await mkdtemp(join(saved, 'busy-'));
		try {
			await materialize('session-a', 'session-child');
			const a = entry('session-a');
			const child = entry('session-child');
			child.header.origin = 'subagent';
			child.header.parentSession = 'session-a';
			const deps = makeDeps([a, child], { liveAgents: ['session-child'] });

			await assert.rejects(deleteSession(deps, 'session-a'), (error) => {
				assert.equal(error.code, 'busy');
				assert.deepEqual(error.details.sessionIds, ['session-child']);
				return true;
			});
			assert.deepEqual(deps.calls, []);
			assert.equal(await stat(child.directory).then(() => true), true);
		} finally {
			root = saved;
		}
	});

	it('refuses a missing or non-directory artifact before changing bookkeeping', async () => {
		const saved = root;
		root = await mkdtemp(join(saved, 'missing-'));
		try {
			const absent = entry('session-absent');
			const deps = makeDeps([absent]);
			await assert.rejects(deleteSession(deps, 'session-absent'), (error) => error.code === 'artifact-missing');
			assert.deepEqual(deps.calls, []);
		} finally {
			root = saved;
		}
	});

	it('refuses unsupported storage before touching workspace bookkeeping', async () => {
		const saved = root;
		root = await mkdtemp(join(saved, 'unsupported-'));
		try {
			const target = entry('session-a');
			target.location = { kind: 'sqlite', path: join(root, 'sessions.db') };
			const deps = makeDeps([target]);
			await assert.rejects(deleteSession(deps, 'session-a'), (error) => error.code === 'unsupported-storage');
			assert.deepEqual(deps.calls, []);
		} finally {
			root = saved;
		}
	});

	it('continues past a cache failure because the projection cache is derived', async () => {
		const saved = root;
		root = await mkdtemp(join(saved, 'cache-fail-'));
		try {
			await materialize('session-a');
			const deps = makeDeps([entry('session-a')]);
			deps.deleteProjectionCache = async () => { throw new Error('cache unavailable'); };
			const report = await deleteSession(deps, 'session-a');
			assert.deepEqual(report.removedSessionIds, ['session-a']);
			assert.deepEqual(report.clearedProjectionCache, []);
			assert.equal(await stat(entry('session-a').directory).catch(() => undefined), undefined);
		} finally {
			root = saved;
		}
	});
});

describe('deleteSessionViaRegistry (dsh >= 0.4 official API)', () => {
	function registryDeps(registryDelete, cacheDelete) {
		const cacheCalls = [];
		return {
			cacheCalls,
			registryDelete,
			async deleteProjectionCache(id) {
				cacheCalls.push(id);
				if (cacheDelete !== undefined) return cacheDelete(id);
				return true;
			},
		};
	}

	it('uses the ids returned by WorkspaceRegistry.deleteSession and sweeps their cache records', async () => {
		const deps = registryDeps(async (id) => {
			assert.equal(id, 'session-parent');
			return ['session-parent', 'session-child'];
		});
		const report = await deleteSessionViaRegistry(deps, 'session-parent');
		assert.equal(report.mode, 'workspace-registry');
		assert.deepEqual(report.removedSessionIds, ['session-parent', 'session-child']);
		assert.equal(report.subagentCount, 1);
		assert.deepEqual(report.clearedProjectionCache, ['session-parent', 'session-child']);
		assert.deepEqual(deps.cacheCalls, ['session-parent', 'session-child']);
	});

	it('falls back to the requested id when the registry returns an empty list', async () => {
		const deps = registryDeps(async () => []);
		const report = await deleteSessionViaRegistry(deps, 'session-a');
		assert.deepEqual(report.removedSessionIds, ['session-a']);
		assert.deepEqual(report.clearedProjectionCache, ['session-a']);
	});

	it('refuses path-hostile ids before touching the registry', async () => {
		const deps = registryDeps(async () => { throw new Error('must not be called'); });
		await assert.rejects(deleteSessionViaRegistry(deps, '../etc'), (error) => error.code === 'invalid-id');
	});

	it('keeps going when projection-cache cleanup fails', async () => {
		const deps = registryDeps(async () => ['session-a'], async () => { throw new Error('cache down'); });
		const report = await deleteSessionViaRegistry(deps, 'session-a');
		assert.deepEqual(report.removedSessionIds, ['session-a']);
		assert.deepEqual(report.clearedProjectionCache, []);
	});

	it('maps every typed registry refusal to a stable plugin code', () => {
		const cases = [
			['WorkspaceUnknownSessionError', 'not-found'],
			['WorkspaceSessionDeleteOriginError', 'subagent'],
			['WorkspaceSessionDeleteUnsupportedError', 'unsupported-storage'],
			['WorkspaceSessionReleaseTimeoutError', 'busy'],
			['SessionAlreadyOwnedError', 'busy'],
			['WorkspaceSessionDeleteFailedError', 'failed'],
		];
		for (const [name, code] of cases) {
			const mapped = mapRegistryDeleteError(Object.assign(new Error(name), {
				name,
				sessionIds: ['session-a'],
				remainingSessionIds: ['session-a'],
			}), 'session-a');
			assert.ok(mapped instanceof SessionDeleteError, `${name} maps to a SessionDeleteError`);
			assert.equal(mapped.code, code, `${name} -> ${code}`);
		}
		const timeout = mapRegistryDeleteError(
			Object.assign(new Error('timeout'), { name: 'WorkspaceSessionReleaseTimeoutError', sessionIds: ['a', 'b'] }),
			'a',
		);
		assert.deepEqual(timeout.details.sessionIds, ['a', 'b']);
	});

	it('passes unrecognized errors through untouched', () => {
		const plain = new Error('boom');
		assert.equal(mapRegistryDeleteError(plain, 'session-a'), plain);
		assert.equal(mapRegistryDeleteError(null, 'session-a'), null);
		const own = new SessionDeleteError('busy', 'already mapped');
		assert.equal(mapRegistryDeleteError(own, 'session-a'), own);
	});
});

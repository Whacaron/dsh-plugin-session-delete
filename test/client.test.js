import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'client.js');

const React = {
	createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
	useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
	useEffect: () => {},
	useRef: (value) => ({ current: value }),
	useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
};

async function loadClient() {
	const source = await readFile(clientPath, 'utf8');
	let registered;
	const sandbox = {
		window: { __ModuleLoader__: { load(options) { registered = options; } } },
		document: undefined,
		fetch: async () => { throw new Error('fetch must be stubbed when exercising the dialog'); },
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox, { filename: 'client.js' });
	assert.ok(registered, 'client registers a lazy module');
	assert.equal(registered.id, 'dsh-plugin-session-delete');
	return registered.factory((specifier) => {
		if (specifier === 'react') return React;
		throw new Error(`unexpected require(${specifier})`);
	});
}

function makeContext(rows) {
	const registrations = [];
	const contributions = [];
	const dicts = {};
	const ctx = {
		locale: {
			register(ns, dictionaries) { dicts[ns] = dictionaries; return () => {}; },
			bind(ns) {
				return (key, params = {}) => {
					let text = dicts[ns].zh[key];
					for (const [name, value] of Object.entries(params)) text = text.replace(`{${name}}`, String(value));
					return text;
				};
			},
		},
		effect(fn) { return fn(); },
		contextMenus: {
			register(contribution) { contributions.push(contribution); return () => {}; },
			notify() {},
		},
		sessions: {
			list: {
				getSnapshot: () => ({ ids: Object.keys(rows), byId: rows }),
				subscribe: () => () => {},
			},
			refresh: async () => {},
		},
		slots: {
			inject(name, factory) { return factory(); },
			register(options, component) { registrations.push({ options, component }); return () => {}; },
		},
	};
	return { ctx, registrations, contributions, dicts };
}

describe('client bundle', () => {
	it('registers a right-click session contribution after the built-in Archive at order 600', async () => {
		const plugin = await loadClient();
		assert.deepEqual([...plugin.inject], ['contextMenus', 'locale', 'sessions', 'slots']);
		const { ctx, registrations, contributions } = makeContext({});
		plugin.apply(ctx);
		assert.equal(contributions.length, 1);
		const c = contributions[0];
		assert.equal(c.target, 'session');
		assert.equal(c.order, 700);
		assert.equal(typeof c.resolve, 'function');
		assert.ok(registrations.some((r) => r.options.name === 'contextMenu.icon' && r.options.key === 'session-delete.trash'));
		assert.ok(registrations.some((r) => r.options.name === 'shell.overlay' && r.options.id === 'session-delete-dialog'));
	});

	it('returns an enabled red footer action labeled 删除会话 for an idle Session', async () => {
		const plugin = await loadClient();
		const { ctx, contributions } = makeContext({ 'session-a': { id: 'session-a', running: false } });
		plugin.apply(ctx);
		const actions = contributions[0].resolve({ sessionId: 'session-a', displayTitle: '示例会话' });
		assert.equal(actions.length, 1);
		const action = actions[0];
		assert.equal(action.id, 'delete');
		assert.equal(action.label, '删除会话');
		assert.equal(action.danger, true);
		assert.equal(action.afterContent, true);
		assert.equal(action.separatorBefore, true);
		assert.equal(action.disabled, false);
		assert.equal(action.icon.key, 'session-delete.trash');
		assert.equal(typeof action.run, 'function');
	});

	it('disables the action while the Session is running', async () => {
		const plugin = await loadClient();
		const { ctx, contributions } = makeContext({ 'session-a': { id: 'session-a', running: true } });
		plugin.apply(ctx);
		const [action] = contributions[0].resolve({ sessionId: 'session-a', displayTitle: '示例会话' });
		assert.equal(action.disabled, true);
		assert.equal(action.label, '删除会话（运行中）');
	});

	it('opens a confirmation request when the action runs (no fetch yet)', async () => {
		const plugin = await loadClient();
		const { ctx, contributions } = makeContext({ 'session-a': { id: 'session-a', running: false } });
		plugin.apply(ctx);
		const [action] = contributions[0].resolve({ sessionId: 'session-a', displayTitle: '示例会话' });
		assert.doesNotThrow(() => action.run());
	});

	it('registers localized wording including the destructive confirmation', async () => {
		const plugin = await loadClient();
		const { ctx, dicts } = makeContext({});
		plugin.apply(ctx);
		assert.equal(dicts.sessionDelete.zh['menu.delete'], '删除会话');
		assert.ok(dicts.sessionDelete.zh['dialog.body'].includes('无法撤销'));
		assert.equal(dicts.sessionDelete.zh['dialog.hold'], '长按删除');
		assert.equal(dicts.sessionDelete.zh['dialog.holdHint'], undefined);
		assert.equal(dicts.sessionDelete.en['dialog.holdHint'], undefined);
		assert.equal(dicts.sessionDelete.zh['dialog.ack'], undefined);
		assert.equal(dicts.sessionDelete.en['menu.delete'], 'Delete session');
		assert.equal(dicts.sessionDelete.en['dialog.hold'], 'Hold to delete');
	});

	it('replaces the checkbox with a 2-second hold and a non-linear in-button progress bar', async () => {
		const source = await readFile(clientPath, 'utf8');
		assert.ok(source.includes('const HOLD_MS = 2000;'));
		assert.ok(source.includes('function easeInOutCubic(t)'));
		assert.ok(source.includes('setProgress(easeInOutCubic(elapsed));'));
		assert.ok(source.includes('role: "progressbar"'));
		assert.ok(source.includes('onPointerDown: beginHold'));
		assert.ok(source.includes('onPointerUp: finishHold'));
		assert.ok(source.includes('onPointerCancel: cancelHold'));
		assert.ok(source.includes('onPointerLeave: finishHold'));
		assert.ok(source.includes('onKeyDown: onHoldKeyDown'));
		assert.ok(source.includes('onKeyUp: onHoldKeyUp'));
		assert.ok(source.includes('className: "dsh-sdel-progress"'));
		assert.equal(source.includes('type: "checkbox"'), false);
		assert.equal(source.includes('acknowledged'), false);
		assert.equal(source.includes('"dialog.ack"'), false);
		assert.equal(source.includes('holdHint'), false);
		assert.equal(source.includes('dsh-sdel-hold-hint'), false);
		assert.equal(source.includes('aria-describedby'), false);
	});
});

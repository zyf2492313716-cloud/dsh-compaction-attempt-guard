/**
 * 插件装配测试：验证真实 waterfall 形状下的放行、短路、路由切换和命令。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/index.js';
import { GUARD_FAILURE_CODE } from '../lib/guard.js';

async function collect(stream) {
	const out = [];
	for await (const chunk of stream) out.push(chunk);
	return out;
}

async function* streamOf(chunks) {
	for (const chunk of chunks) yield chunk;
}

function makeContext() {
	const handlers = new Map();
	const logs = [];
	const commands = {
		registered: undefined,
		register(definition) {
			commands.registered = definition;
			return () => {};
		},
	};
	const ctx = {
		on(event, handler) {
			handlers.set(event, handler);
		},
		effect(fn) {
			fn();
		},
		get(name) {
			return name === 'commands' ? commands : undefined;
		},
		logger: {
			info: (message) => logs.push(['info', message]),
			warn: (message) => logs.push(['warn', message]),
			debug: (message) => logs.push(['debug', message]),
		},
	};
	return { ctx, handlers, commands, logs };
}

const request = (overrides = {}) => ({
	purpose: 'compaction',
	sessionId: 'session-a',
	provider: 'deepseek',
	model: 'small',
	...overrides,
});

const finishOk = { type: 'finish', reason: { kind: 'stop' } };
const finishWindow = {
	type: 'finish',
	reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' } },
};

test('non-compaction requests pass straight through', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const out = await collect(handler(request({ purpose: 'title' }), () => {
		calls += 1;
		return streamOf([finishOk]);
	}));
	assert.equal(calls, 1);
	assert.equal(out[0].reason.kind, 'stop');
});

test('the first compaction attempt is real, the second is local', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const next = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};

	const first = await collect(handler(request(), next));
	assert.equal(first[0].reason.kind, 'error');
	assert.equal(calls, 1);

	const second = await collect(handler(request(), next));
	assert.equal(calls, 1, 'the real adapter must not be called again');
	assert.equal(second[0].reason.failure.code, GUARD_FAILURE_CODE);
});

test('a different model route is allowed again', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const next = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};
	await collect(handler(request(), next));
	await collect(handler(request({ model: 'large' }), next));
	assert.equal(calls, 2, 'switching route must reach the adapter');
});

test('successful compaction clears the account', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const failing = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};
	const succeeding = () => {
		calls += 1;
		return streamOf([finishOk]);
	};
	await collect(handler(request(), failing));
	await collect(handler(request({ model: 'large' }), succeeding));
	await collect(handler(request({ model: 'large' }), failing));
	assert.equal(calls, 3, 'route large had no debt, so its success and later attempt are real');
});

test('budget two allows one retry before short-circuiting', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, { budget: 2 });
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const next = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};
	await collect(handler(request(), next));
	await collect(handler(request(), next));
	assert.equal(calls, 2);
	const blocked = await collect(handler(request(), next));
	assert.equal(calls, 2);
	assert.equal(blocked[0].reason.failure.code, GUARD_FAILURE_CODE);
});

test('the status command reports and resets this session', async () => {
	const { ctx, handlers, commands } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	await collect(handler(request(), () => streamOf([finishWindow])));

	assert.equal(commands.registered.name, 'compaction-guard');
	const status = commands.registered.handler({ rawInput: '', agent: { session: { id: 'session-a' } } });
	assert.equal(status.kind, 'success');
	assert.match(status.text, /deepseek\/small: 1\/1 failures/);

	const reset = commands.registered.handler({ rawInput: ' reset ', agent: { session: { id: 'session-a' } } });
	assert.equal(reset.kind, 'success');
	assert.match(reset.text, /Cleared 1/);
	assert.equal(commands.registered.handler({ rawInput: 'bogus', agent: { session: { id: 'session-a' } } }).kind, 'error');
});

test('disabling the guard restores unaudited pass-through', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, { enabled: false });
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const next = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};
	await collect(handler(request(), next));
	await collect(handler(request(), next));
	assert.equal(calls, 2);
});

test('anonymous compaction calls are never blocked', async () => {
	const { ctx, handlers } = makeContext();
	apply(ctx, {});
	const handler = handlers.get('llm/stream');
	let calls = 0;
	const next = () => {
		calls += 1;
		return streamOf([finishWindow]);
	};
	await collect(handler(request({ sessionId: undefined }), next));
	await collect(handler(request({ sessionId: undefined }), next));
	assert.equal(calls, 2);
});

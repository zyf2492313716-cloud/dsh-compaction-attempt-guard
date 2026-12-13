/**
 * 账本与流包装的单元测试。
 *
 * 重点不是“能拦住”，而是“只拦该拦的”：瞬时错误不计数、路由变化放行、
 * 成功才清账、取消不算成功也不算失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	CompactionAttemptGuard,
	GUARD_FAILURE_CODE,
	attemptKey,
	refusalStream,
	resolveConfig,
	trackCompactionStream,
} from '../lib/guard.js';

async function collect(stream) {
	const out = [];
	for await (const chunk of stream) out.push(chunk);
	return out;
}

async function* streamOf(chunks) {
	for (const chunk of chunks) yield chunk;
}

const request = (overrides = {}) => ({
	sessionId: 'session-a',
	provider: 'deepseek',
	model: 'small',
	...overrides,
});

const finishError = (code, message = '') => ({
	type: 'finish',
	reason: { kind: 'error', failure: { code, message } },
});

test('attemptKey separates sessions and routes, and rejects anonymous calls', () => {
	assert.equal(attemptKey(request()), 'session-a\u0000deepseek/small');
	assert.notEqual(attemptKey(request()), attemptKey(request({ model: 'large' })));
	assert.notEqual(attemptKey(request()), attemptKey(request({ sessionId: 'session-b' })));
	assert.equal(attemptKey({ provider: 'deepseek', model: 'small' }), null);
	assert.equal(attemptKey({ sessionId: '', provider: 'deepseek', model: 'small' }), null);
});

test('resolveConfig fills defaults and rejects invalid values', () => {
	const config = resolveConfig(undefined);
	assert.equal(config.enabled, true);
	assert.equal(config.budget, 1);
	assert.ok(config.countCodes.includes('CONTEXT_WINDOW_EXCEEDED'));
	assert.throws(() => resolveConfig({ budget: 0 }), /positive integer/);
	assert.throws(() => resolveConfig({ budget: 1.5 }), /positive integer/);
	assert.throws(() => resolveConfig({ enabled: 'yes' }), /boolean/);
	assert.throws(() => resolveConfig({ countCodes: [''] }), /non-empty strings/);
	assert.throws(() => resolveConfig([]), /must be an object/);
});

test('one deterministic failure exhausts the default budget', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	assert.equal(guard.inspect(request()).allow, true);
	guard.recordFailure(attemptKey(request()), { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' });
	const decision = guard.inspect(request());
	assert.equal(decision.allow, false);
	assert.equal(decision.reason, 'budget-exhausted');
	assert.equal(decision.entry.failures, 1);
	assert.equal(decision.firstRefusal, true);
	guard.markWarned(decision.key);
	assert.equal(guard.inspect(request()).firstRefusal, false);
});

test('transient failures never exhaust the budget', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	guard.recordFailure(key, { code: 'RATE_LIMIT', message: '429 too many requests' });
	guard.recordFailure(key, { code: 'TIMEOUT', message: 'request timed out' });
	guard.recordFailure(key, { code: 'TRANSPORT', message: 'socket hang up' });
	assert.equal(guard.inspect(request()).allow, true);
	assert.equal(guard.entries().length, 0);
});

test('a generic 400 is counted when its message names the context limit', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	const entry = guard.recordFailure(key, {
		code: 'UNKNOWN',
		message: 'This model maximum context length is 200000 tokens, however you requested 260000 tokens',
	});
	assert.equal(entry.failures, 1);
	assert.equal(guard.inspect(request()).allow, false);
});

test('a different route is a different account and stays allowed', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	guard.recordFailure(attemptKey(request()), { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	assert.equal(guard.inspect(request()).allow, false);
	assert.equal(guard.inspect(request({ model: 'large' })).allow, true);
});

test('success clears the account and cancellation changes nothing', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	guard.recordFailure(key, { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	guard.recordSuccess(key);
	assert.equal(guard.inspect(request()).allow, true);
	assert.equal(guard.entries().length, 0);

	guard.recordFailure(key, { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	guard.recordFailure(key, { code: 'ABORTED', message: '' });
	assert.equal(guard.entries()[0].failures, 1);
});

test('reset can target one session or everything', () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	guard.recordFailure(attemptKey(request()), { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	guard.recordFailure(attemptKey(request({ sessionId: 'session-b' })), { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	assert.equal(guard.entries().length, 2);
	assert.equal(guard.reset('session-a'), 1);
	assert.equal(guard.entries().length, 1);
	assert.equal(guard.reset(), 1);
	assert.equal(guard.entries().length, 0);
});

test('trackCompactionStream counts a terminal error and clears on success', async () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());

	const failed = await collect(trackCompactionStream(streamOf([finishError('CONTEXT_WINDOW_EXCEEDED')]), guard, key));
	assert.equal(failed[0].type, 'finish');
	assert.equal(guard.inspect(request()).allow, false);

	guard.reset();
	const succeeded = await collect(trackCompactionStream(streamOf([{ type: 'finish', reason: { kind: 'stop' } }]), guard, key));
	assert.equal(succeeded[0].reason.kind, 'stop');
	assert.equal(guard.inspect(request()).allow, true);
	assert.equal(guard.entries().length, 0);
});

test('max-tokens is treated as a deterministic failure', async () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	await collect(trackCompactionStream(streamOf([{ type: 'finish', reason: { kind: 'max-tokens' } }]), guard, key));
	assert.equal(guard.entries()[0].lastCode, 'MAX_TOKENS');
});

test('aborted streams neither count nor clear', async () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	guard.recordFailure(key, { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	await collect(trackCompactionStream(streamOf([{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '' } } }]), guard, key));
	assert.equal(guard.entries()[0].failures, 1);
});

test('a consumer that stops early does not clear the account', async () => {
	const guard = new CompactionAttemptGuard(resolveConfig(undefined));
	const key = attemptKey(request());
	guard.recordFailure(key, { code: 'CONTEXT_WINDOW_EXCEEDED', message: '' });
	const stream = trackCompactionStream(streamOf([{ type: 'text-delta', index: 0, text: 'partial' }]), guard, key);
	for await (const chunk of stream) {
		assert.equal(chunk.type, 'text-delta');
		break;
	}
	assert.equal(guard.entries()[0].failures, 1);
});

test('refusalStream has the adapter-shaped terminal error', async () => {
	const chunks = await collect(refusalStream('blocked'));
	assert.equal(chunks.length, 1);
	assert.equal(chunks[0].type, 'finish');
	assert.equal(chunks[0].reason.kind, 'error');
	assert.equal(chunks[0].reason.failure.code, GUARD_FAILURE_CODE);
	assert.match(chunks[0].reason.failure.message, /blocked/);
});

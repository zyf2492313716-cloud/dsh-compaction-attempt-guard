/**
 * 风暴的离线复现：按 dsh-compaction-basic 的真实调用形状，对比开启守卫前后的
 * 真实摘要请求次数与累计耗时。
 *
 * 这不是 DSH 端到端实测，只是把源码里的循环结构（每个 step 先尝试压缩，
 * 单次最多 compactionRetries + 1 次 attempt，失败不跨 step 记忆）如实跑一遍。
 *
 * 用法：node tools/simulate-storm.mjs
 */
import { CompactionAttemptGuard, attemptKey, resolveConfig } from '../lib/guard.js';

const REAL_REQUEST_MS = 41_400;
const LOCAL_REFUSAL_MS = 0.05;

const request = {
	sessionId: 'simulated-session',
	provider: 'deepseek',
	model: 'small-window',
};

/**
 * @param {{ steps: number, attemptsPerStep: number, guarded: boolean }} options
 */
function run({ steps, attemptsPerStep, guarded }) {
	const guard = new CompactionAttemptGuard(resolveConfig({ budget: 1 }));
	const key = attemptKey(request);
	let real = 0;
	let refused = 0;
	let elapsed = 0;

	for (let step = 1; step <= steps; step += 1) {
		for (let attempt = 0; attempt < attemptsPerStep; attempt += 1) {
			if (guarded) {
				const decision = guard.inspect(request);
				if (!decision.allow) {
					refused += 1;
					elapsed += LOCAL_REFUSAL_MS;
					continue;
				}
			}
			real += 1;
			elapsed += REAL_REQUEST_MS;
			if (guarded) guard.recordFailure(key, { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'simulated' });
		}
	}
	return { real, refused, elapsed };
}

/**
 * @param {number} ms
 * @returns {string}
 */
function seconds(ms) {
	return `${(ms / 1000).toFixed(1)}s`;
}

const scenarios = [
	{ label: '每 step 1 次 attempt（贴近 #9888 的 103 次失败）', steps: 104, attemptsPerStep: 1 },
	{ label: '每 step 2 次 attempt（compactionRetries 默认 1）', steps: 104, attemptsPerStep: 2 },
];

for (const scenario of scenarios) {
	const before = run({ ...scenario, guarded: false });
	const after = run({ ...scenario, guarded: true });
	console.log(`\n${scenario.label}`);
	console.log(`  without guard: real=${before.real} refused=${before.refused} elapsed=${seconds(before.elapsed)}`);
	console.log(`  with guard:    real=${after.real} refused=${after.refused} elapsed=${seconds(after.elapsed)}`);
	const saved = before.elapsed - after.elapsed;
	console.log(`  saved:         ${seconds(saved)} (${((saved / before.elapsed) * 100).toFixed(1)}%)`);
}

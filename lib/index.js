/**
 * @dsh-local/dsh-compaction-attempt-guard
 *
 * DSH 压缩重试守卫。
 *
 * 背景：`dsh-compaction-basic` 在 `agent/pre-step` 每个 step 都会尝试压缩，
 * 失败只 warn 不落状态。会话一旦超过当前路由的上下文窗口，摘要请求本身会先超窗，
 * 于是同一个必然失败的请求会在一个 turn 里被重复几十上百次。
 *
 * 本插件在 `llm/stream` 上只拦 `purpose === 'compaction'` 的请求：
 * 同一会话、同一路由出现确定性失败后，直接本地返回终止失败，不再发真实请求。
 * 成功即清账；路由变化自动放行；另提供 `/compaction-guard` 查看和重置。
 *
 * 权限边界：纯内存判定与流包装，零文件读写、零网络请求、零命令执行、不读取凭据。
 *
 * @module @dsh-local/dsh-compaction-attempt-guard
 */
import {
	CompactionAttemptGuard,
	GUARD_FAILURE_CODE,
	refusalStream,
	resolveConfig,
	trackCompactionStream,
} from './guard.js';

/** Cordis 插件标识 */
export const name = 'dsh-compaction-attempt-guard';

/**
 * 注册守卫。
 *
 * @param {import('cordis').Context} ctx
 * @param {unknown} [rawConfig] - cordis.yml 中该插件行的 config
 */
export function apply(ctx, rawConfig) {
	const config = resolveConfig(rawConfig);
	const guard = new CompactionAttemptGuard(config);

	ctx.on(
		'llm/stream',
		(options, next) => {
			if (!config.enabled) return next();
			if (options?.purpose !== 'compaction') return next();

			const decision = guard.inspect(options);
			if (decision.allow) {
				return trackCompactionStream(next(), guard, decision.key);
			}

			if (config.logFirstRefusal && decision.firstRefusal) {
				guard.markWarned(decision.key);
				const route = readRoute(options);
				const entry = decision.entry;
				safeLog(
					ctx,
					'warn',
					`[${name}] short-circuiting compaction on ${route}: `
					+ `${entry?.failures ?? config.budget} deterministic failure(s), last ${entry?.lastCode ?? 'UNKNOWN'}. `
					+ 'No real request was sent. Switch to a larger-context route or run /compaction-guard reset to retry.',
				);
			}

			return refusalStream(
				`Compaction attempt suppressed by ${name}: this session already failed `
				+ `${decision.entry?.failures ?? config.budget} time(s) on ${readRoute(options)} `
				+ `with ${decision.entry?.lastCode ?? 'UNKNOWN'}. `
				+ 'No request was sent. Switch to a larger-context route or run /compaction-guard reset.',
			);
		},
		{ global: true },
	);

	registerStatusCommand(ctx, guard, config);

	safeLog(ctx, 'info', `[${name}] mounted: guarding compaction streams with budget=${config.budget}`);
}

/**
 * 注册 `/compaction-guard` 状态与重置命令。
 *
 * @param {import('cordis').Context} ctx
 * @param {CompactionAttemptGuard} guard
 * @param {ReturnType<typeof resolveConfig>} config
 */
function registerStatusCommand(ctx, guard, config) {
	let commands;
	try {
		commands = typeof ctx.get === 'function' ? ctx.get('commands') : ctx.commands;
	} catch {
		commands = undefined;
	}
	if (commands === undefined || typeof commands.register !== 'function') {
		safeLog(ctx, 'debug', `[${name}] commands service unavailable; status command not registered`);
		return;
	}

	try {
		ctx.effect(
			() => commands.register({
				name: 'compaction-guard',
				description: 'Show or reset compaction attempt guard records',
				handler: (invocation) => {
					const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : '';
					const sessionId = readSessionId(invocation?.agent);
					if (raw === '' || raw === 'status') {
						return { kind: 'success', text: formatStatus(guard, config, sessionId) };
					}
					if (raw === 'reset') {
						const cleared = guard.reset(sessionId);
						return { kind: 'success', text: `Cleared ${cleared} compaction attempt record(s) for this session.` };
					}
					if (raw === 'reset all') {
						const cleared = guard.reset();
						return { kind: 'success', text: `Cleared ${cleared} compaction attempt record(s) across all sessions.` };
					}
					return { kind: 'error', text: 'Usage: /compaction-guard [status|reset|reset all]' };
				},
			}),
			'compaction-attempt-guard command',
		);
	} catch (error) {
		// 命令名冲突不应该拖垮守卫本身。
		const message = error instanceof Error ? error.message : String(error);
		safeLog(ctx, 'warn', `[${name}] command registration failed: ${message}; compaction guard stays active`);
	}
}

/**
 * @param {CompactionAttemptGuard} guard
 * @param {ReturnType<typeof resolveConfig>} config
 * @param {string | undefined} sessionId
 * @returns {string}
 */
function formatStatus(guard, config, sessionId) {
	const entries = guard.entries(sessionId);
	if (entries.length === 0) {
		return `Compaction guard is active (budget ${config.budget}). No recorded failures${sessionId === undefined ? '' : ' for this session'}.`;
	}
	const lines = [
		`Compaction guard: budget ${config.budget}, ${entries.length} record(s).`,
		...entries.slice(0, 10).map((entry) => {
			const when = entry.lastAt > 0 ? new Date(entry.lastAt).toISOString() : 'unknown';
			return `${entry.route}: ${entry.failures}/${entry.budget} failures, last ${entry.lastCode} at ${when}`;
		}),
	];
	if (entries.length > 10) lines.push(`... and ${entries.length - 10} more.`);
	return lines.join('\n');
}

/**
 * @param {unknown} agent
 * @returns {string | undefined}
 */
function readSessionId(agent) {
	const id = agent?.session?.id;
	return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * @param {{ provider?: unknown, model?: unknown }} options
 * @returns {string}
 */
function readRoute(options) {
	const provider = typeof options?.provider === 'string' ? options.provider : 'unknown';
	const model = typeof options?.model === 'string' ? options.model : 'unknown';
	return `${provider}/${model}`;
}

/**
 * 日志永不反向影响守卫本身。
 *
 * @param {import('cordis').Context} ctx
 * @param {'info' | 'warn' | 'debug'} level
 * @param {string} message
 */
function safeLog(ctx, level, message) {
	try {
		const logger = ctx?.logger;
		const write = logger?.[level];
		if (typeof write === 'function') write.call(logger, message);
	} catch {
		// 日志失败不能影响模型调用。
	}
}

export { GUARD_FAILURE_CODE };

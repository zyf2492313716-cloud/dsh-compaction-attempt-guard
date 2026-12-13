/**
 * 压缩尝试账本：决定一次 compaction 摘要请求该不该打到真实模型。
 *
 * 设计约束来自 DSH 0.2.2-rc.5 的实际行为：
 * - `agent/pre-step` 每个 step 都会调用一次压缩，失败只 warn，不写状态；
 * - 下一个 step 从零开始，同一份输入会被重新送进摘要模型；
 * - 模型切换本身会先压缩，压缩失败会阻止切换并保留旧模型。
 *
 * 因此这里不做“按时间限流”，只做“同一个会话、同一条路由、同一类确定性失败
 * 不重复烧钱”。路由一变就放行，因为新模型的窗口可能够用。
 *
 * @module dsh-compaction-attempt-guard/guard
 */

/** 默认计入账本的确定性失败码。瞬时错误（RATE_LIMIT、TIMEOUT、TRANSPORT）故意不在其中。 */
export const DEFAULT_COUNT_CODES = Object.freeze([
	'CONTEXT_WINDOW_EXCEEDED',
	'MAX_TOKENS',
	'UNSUPPORTED_CONTENT',
	'INVALID_REQUEST',
	'HTTP_400',
	'HTTP_413',
]);

/** 默认计入账本的失败文案特征，用来兜住把超窗报成通用 400 的供应商。 */
export const DEFAULT_COUNT_MESSAGE_PATTERNS = Object.freeze([
	'context window',
	'context length',
	'maximum context',
	'prompt is too long',
	'input is too long',
	'too many tokens',
	'exceeds the maximum',
]);

/** 短路时返回给压缩调用方的失败码。刻意不复用 CONTEXT_WINDOW_EXCEEDED，避免触发 overflow 恢复路径。 */
export const GUARD_FAILURE_CODE = 'COMPACTION_ATTEMPT_GUARD_EXHAUSTED';

/** 默认配置。 */
export const DEFAULT_CONFIG = Object.freeze({
	enabled: true,
	budget: 1,
	countCodes: DEFAULT_COUNT_CODES,
	countMessagePatterns: DEFAULT_COUNT_MESSAGE_PATTERNS,
	logFirstRefusal: true,
});

/**
 * 校验外部配置并补齐默认值。配置错误在加载阶段直接抛，不做静默降级。
 *
 * @param {unknown} raw - cordis.yml 中该插件行传入的 config
 * @returns {{ enabled: boolean, budget: number, countCodes: readonly string[], countMessagePatterns: readonly RegExp[], logFirstRefusal: boolean }}
 */
export function resolveConfig(raw) {
	const config = raw === undefined || raw === null ? {} : raw;
	if (typeof config !== 'object' || Array.isArray(config)) {
		throw new TypeError('compaction-attempt-guard: config must be an object');
	}
	const enabled = config.enabled ?? DEFAULT_CONFIG.enabled;
	if (typeof enabled !== 'boolean') {
		throw new TypeError('compaction-attempt-guard: config.enabled must be a boolean');
	}
	const budget = config.budget ?? DEFAULT_CONFIG.budget;
	if (!Number.isSafeInteger(budget) || budget < 1) {
		throw new TypeError('compaction-attempt-guard: config.budget must be a positive integer');
	}
	const logFirstRefusal = config.logFirstRefusal ?? DEFAULT_CONFIG.logFirstRefusal;
	if (typeof logFirstRefusal !== 'boolean') {
		throw new TypeError('compaction-attempt-guard: config.logFirstRefusal must be a boolean');
	}
	const countCodes = readStringList(config.countCodes, 'countCodes', DEFAULT_COUNT_CODES);
	const patterns = readStringList(config.countMessagePatterns, 'countMessagePatterns', DEFAULT_COUNT_MESSAGE_PATTERNS);
	return Object.freeze({
		enabled,
		budget,
		countCodes: Object.freeze(countCodes),
		countMessagePatterns: Object.freeze(patterns.map((pattern) => new RegExp(escapeRegExp(pattern), 'i'))),
		logFirstRefusal,
	});
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {readonly string[]} fallback
 * @returns {string[]}
 */
function readStringList(value, field, fallback) {
	if (value === undefined) return [...fallback];
	if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
		throw new TypeError(`compaction-attempt-guard: config.${field} must be an array of non-empty strings`);
	}
	return [...value];
}

/** @param {string} value @returns {string} */
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 账本键。sessionId 是请求归属，provider/model 是路由；任何一项变化都换一条账。
 *
 * @param {{ sessionId?: unknown, provider?: unknown, model?: unknown }} request
 * @returns {string | null} 无法归属的请求返回 null
 */
export function attemptKey(request) {
	const sessionId = request?.sessionId;
	const provider = request?.provider;
	const model = request?.model;
	if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
	const route = `${typeof provider === 'string' ? provider : ''}/${typeof model === 'string' ? model : ''}`;
	return `${sessionId}\u0000${route}`;
}

/**
 * 一条账：连续确定性失败次数，以及最后一次失败的证据。
 *
 * @typedef {object} AttemptEntry
 * @property {number} failures
 * @property {string} lastCode
 * @property {string} lastMessage
 * @property {number} lastAt
 * @property {boolean} warned
 */

/**
 * 进程内账本。按会话与路由隔离，成功即清，路由变化自然换账。
 */
export class CompactionAttemptGuard {
	/** @type {Map<string, AttemptEntry>} */
	#entries = new Map();

	/** @type {ReturnType<typeof resolveConfig>} */
	#config;

	/** @type {() => number} */
	#now;

	/**
	 * @param {ReturnType<typeof resolveConfig>} config - 已校验配置
	 * @param {{ now?: () => number }} [hooks] - 测试用时钟
	 */
	constructor(config, hooks = {}) {
		this.#config = config;
		this.#now = typeof hooks.now === 'function' ? hooks.now : () => Date.now();
	}

	/**
	 * 判定一次压缩请求能否打到真实模型。
	 *
	 * @param {{ sessionId?: unknown, provider?: unknown, model?: unknown }} request
	 * @returns {{ allow: boolean, key: string | null, reason: string, entry?: AttemptEntry, firstRefusal?: boolean }}
	 */
	inspect(request) {
		if (!this.#config.enabled) return { allow: true, key: null, reason: 'disabled' };
		const key = attemptKey(request);
		if (key === null) return { allow: true, key: null, reason: 'no-session' };
		const entry = this.#entries.get(key);
		if (entry === undefined || entry.failures < this.#config.budget) {
			return { allow: true, key, reason: 'under-budget', entry };
		}
		return { allow: false, key, reason: 'budget-exhausted', entry, firstRefusal: !entry.warned };
	}

	/**
	 * 标记已经为这条账发过人类可读的告警，避免每个 step 重复刷屏。
	 *
	 * @param {string | null} key
	 */
	markWarned(key) {
		if (key === null) return;
		const entry = this.#entries.get(key);
		if (entry !== undefined) entry.warned = true;
	}

	/**
	 * 记录一次真实请求的失败。只有确定性失败才计数。
	 *
	 * @param {string | null} key
	 * @param {{ code?: unknown, message?: unknown }} failure
	 * @returns {AttemptEntry | null} 计数后的账；未计数返回 null
	 */
	recordFailure(key, failure) {
		if (key === null) return null;
		const code = typeof failure?.code === 'string' && failure.code.length > 0 ? failure.code : 'UNKNOWN';
		const message = typeof failure?.message === 'string' ? failure.message : '';
		if (!this.#counts(code, message)) return null;
		const previous = this.#entries.get(key);
		const entry = previous ?? { failures: 0, lastCode: code, lastMessage: message, lastAt: 0, warned: false };
		entry.failures += 1;
		entry.lastCode = code;
		entry.lastMessage = message;
		entry.lastAt = this.#now();
		entry.warned = false;
		this.#entries.set(key, entry);
		return entry;
	}

	/**
	 * 真实请求成功，账清零。只有模型确实产出摘要才算成功。
	 *
	 * @param {string | null} key
	 */
	recordSuccess(key) {
		if (key !== null) this.#entries.delete(key);
	}

	/**
	 * 清账。传 sessionId 只清该会话，不传清全部。
	 *
	 * @param {string} [sessionId]
	 * @returns {number} 清掉的条数
	 */
	reset(sessionId) {
		if (sessionId === undefined) {
			const count = this.#entries.size;
			this.#entries.clear();
			return count;
		}
		let count = 0;
		for (const key of this.#entries.keys()) {
			if (key.startsWith(`${sessionId}\u0000`)) {
				this.#entries.delete(key);
				count += 1;
			}
		}
		return count;
	}

	/**
	 * 当前账本快照，供状态命令展示。
	 *
	 * @param {string} [sessionId]
	 * @returns {{ route: string, failures: number, budget: number, lastCode: string, lastMessage: string, lastAt: number }[]}
	 */
	entries(sessionId) {
		const out = [];
		for (const [key, entry] of this.#entries) {
			const separator = key.indexOf('\u0000');
			const owner = key.slice(0, separator);
			if (sessionId !== undefined && owner !== sessionId) continue;
			out.push({
				route: key.slice(separator + 1),
				failures: entry.failures,
				budget: this.#config.budget,
				lastCode: entry.lastCode,
				lastMessage: entry.lastMessage,
				lastAt: entry.lastAt,
			});
		}
		return out;
	}

	/**
	 * @param {string} code
	 * @param {string} message
	 * @returns {boolean}
	 */
	#counts(code, message) {
		if (this.#config.countCodes.includes(code)) return true;
		return this.#config.countMessagePatterns.some((pattern) => pattern.test(message));
	}
}

/**
 * 把一个真实的压缩流包成可观察流：失败计数，成功清账。
 *
 * 只有终止分片为成功时才清账；消费方中途取消不视为成功，避免把未完成的
 * 压缩误记成“已恢复”。
 *
 * @param {AsyncIterable<any>} source
 * @param {CompactionAttemptGuard} guard
 * @param {string | null} key
 * @param {{ onFailure?: (entry: AttemptEntry, failure: { code: string, message: string }) => void }} [hooks]
 * @returns {AsyncIterable<any>}
 */
export async function* trackCompactionStream(source, guard, key, hooks = {}) {
	let succeeded = false;
	for await (const chunk of source) {
		if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') {
			const reason = chunk.reason ?? {};
			if (reason.kind === 'error') {
				const failure = {
					code: typeof reason.failure?.code === 'string' ? reason.failure.code : 'UNKNOWN',
					message: typeof reason.failure?.message === 'string' ? reason.failure.message : '',
				};
				const entry = guard.recordFailure(key, failure);
				if (entry !== null) hooks.onFailure?.(entry, failure);
			} else if (reason.kind === 'max-tokens') {
				const failure = { code: 'MAX_TOKENS', message: 'compaction summary truncated at the token cap' };
				const entry = guard.recordFailure(key, failure);
				if (entry !== null) hooks.onFailure?.(entry, failure);
			} else if (reason.kind !== 'aborted') {
				succeeded = true;
			}
		}
		yield chunk;
	}
	if (succeeded) guard.recordSuccess(key);
}

/**
 * 本地拒答流。形状与真实适配器一致：一个终止 finish，reason.kind = error。
 *
 * @param {string} message
 * @returns {AsyncIterable<any>}
 */
export async function* refusalStream(message) {
	yield {
		type: 'finish',
		reason: {
			kind: 'error',
			failure: {
				code: GUARD_FAILURE_CODE,
				message,
			},
		},
	};
}

'use strict';

const { BatchRequestError, request, isTransientStatus, parseServiceAccountJson } = require('./batch-jobs.cjs');

const VERTEX_DEFERRED = 'vertex-gemini-deferred';
const VERTEX_DEFERRED_TIMEOUT_MS = (24 * 60 + 10) * 60_000;
const MAX_BODY_BYTES = 9.75 * 1024 * 1024;
const JOBS_URL_RE = /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9.:-]*)\/locations\/global\/interactions$/;
const INTERACTION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
// Same Deferred model allowlist as src/ts/process/request/vertexGeminiDeferred.ts.
const MODELS = new Set([
    'gemini-helium', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon',
    'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite',
    'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
]);

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function check(condition, message) {
    if (!condition) throw new Error(`Gemini Deferred: ${message}`);
}

function validInteractionId(id) {
    return typeof id === 'string' && INTERACTION_ID_RE.test(id);
}

function validateDeferredTarget(adapterKind, jobsUrl, model) {
    check(adapterKind === VERTEX_DEFERRED, 'invalid adapter');
    const match = typeof jobsUrl === 'string' && JOBS_URL_RE.exec(jobsUrl);
    check(match && !match[1].includes('..'), 'the canonical Vertex AI global endpoint is required');
    check(MODELS.has(model), 'the selected model does not support Deferred');
}

function validateGenerationConfig(config, model) {
    check(isRecord(config), 'invalid generation_config');
    const canSample = model.startsWith('gemini-3.1-') || model === 'gemini-3.5-flash';
    const validators = {
        max_output_tokens: (v) => Number.isSafeInteger(v) && v > 0,
        seed: Number.isSafeInteger,
        temperature: (v) => canSample && Number.isFinite(v) && v >= 0 && v <= 2,
        top_p: (v) => canSample && Number.isFinite(v) && v >= 0 && v <= 1,
        stop_sequences: (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
        thinking_level: (v) => ['minimal', 'low', 'medium', 'high'].includes(v),
        thinking_summaries: (v) => v === 'auto' || v === 'none',
    };
    check(Object.entries(config).every(([key, value]) => Object.hasOwn(validators, key) && validators[key](value)),
        'unsupported generation setting');
}

function onlyKeys(record, keys) {
    return isRecord(record) && Object.keys(record).every((key) => keys.includes(key));
}

function validateDeferredPayload(arg) {
    validateDeferredTarget(arg.adapterKind, arg.jobsUrl, arg.model);
    const body = arg.body;
    check(onlyKeys(body, ['model', 'input', 'system_instruction', 'generation_config', 'service_tier', 'background', 'store', 'stream']),
        'only text chat and mapped generation settings are supported');
    check(body.model === arg.model, 'model does not match the request');
    check(body.service_tier === 'deferred' && body.background === true && body.store === true
        && (body.stream === undefined || body.stream === false), 'invalid service_tier, background, store or stream flag');
    check(Array.isArray(body.input) && body.input.at(-1)?.type === 'user_input' && body.input.every((step) =>
        onlyKeys(step, ['type', 'content']) && (step.type === 'user_input' || step.type === 'model_output')
        && Array.isArray(step.content) && step.content.length > 0 && step.content.every((part) =>
            onlyKeys(part, ['type', 'text']) && part.type === 'text' && typeof part.text === 'string')),
    'input must contain only text user and assistant turns and end with a user turn');
    check(body.system_instruction === undefined || typeof body.system_instruction === 'string', 'invalid system_instruction');
    if (body.generation_config !== undefined) validateGenerationConfig(body.generation_config, arg.model);
    const serialized = JSON.stringify(body);
    check(Buffer.byteLength(serialized, 'utf8') <= MAX_BODY_BYTES, 'request exceeds the 9.75 MiB limit');
    parseServiceAccountJson(arg.serviceAccountJson);
    return {
        adapterKind: VERTEX_DEFERRED,
        targetOrigin: arg.jobsUrl,
        meta: { jobsUrl: arg.jobsUrl },
        credential: { serviceAccountJson: arg.serviceAccountJson },
        submitPayload: { body: serialized },
    };
}

function validateDeferredResume(row, meta) {
    validateDeferredTarget(row.adapter_kind, meta.jobsUrl, row.model);
    check(meta.provider === VERTEX_DEFERRED && meta.jobsUrl === row.target_origin, 'stored endpoint does not match');
    check(validInteractionId(meta.ref?.interactionId), 'invalid stored interaction id');
}

function textParts(value) {
    return Array.isArray(value) ? value.flatMap((part) => isRecord(part) && part.type === 'text'
        && typeof part.text === 'string' ? [{ type: 'text', text: part.text }] : []) : [];
}

function journalPayload(payload) {
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    // GET may return the conversation, including assistant messages supplied
    // as model_output input. The last user step is the submitted final turn;
    // only the steps after it can be generated by this interaction.
    const afterInput = steps.findLastIndex((step) => step?.type === 'user_input') + 1;
    const output = [];
    let hasAnswer = false;
    for (const step of steps.slice(afterInput)) {
        if (step?.type === 'model_output') {
            const content = textParts(step.content);
            if (content.some((part) => part.text.trim())) hasAnswer = true;
            if (content.length) output.push({ type: 'model_output', content });
        } else if (step?.type === 'thought') {
            const summary = textParts(step.summary);
            if (summary.length) output.push({ type: 'thought', summary });
        }
    }
    if (!hasAnswer) return undefined;

    const result = { status: payload.status, steps: output };
    if (isRecord(payload.usage)) {
        const usage = {};
        for (const key of ['total_input_tokens', 'total_output_tokens', 'total_tokens', 'total_cached_tokens', 'total_thought_tokens']) {
            const value = payload.usage[key];
            if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
        }
        result.usage = usage;
    }
    return JSON.stringify(result);
}

function retryAfterMs(value, now) {
    if (value == null) return 0;
    const delay = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now();
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

const HTTP_HINTS = {
    400: 'check the model, generation settings, and whether the project permits API state storage',
    401: 'check the service account credentials',
    403: 'check that the service account has Vertex AI access in this project',
    404: 'the interaction was not found or has expired',
    429: 'the project exceeded a Gemini quota',
};

const TERMINAL_HINTS = new Map([
    ['invalid_request', HTTP_HINTS[400]],
    ['authentication', HTTP_HINTS[401]],
    ['permission_denied', HTTP_HINTS[403]],
    ['not_found', HTTP_HINTS[404]],
    ['too_many_requests', HTTP_HINTS[429]],
    ['deadline_exceeded', 'the interaction exceeded its execution deadline'],
]);

function httpFailure(prefix, status) {
    const hint = HTTP_HINTS[status];
    return `${prefix} HTTP ${status}${hint ? `: ${hint}` : ''}`;
}

function createVertexDeferredAdapter({ jobsUrl, body, fetchImpl, now, getToken, invalidate, initialPollMs = 5000 }) {
    let nextPollMs = initialPollMs;

    async function call(url, method, signal, body, cancel = false) {
        let token;
        try {
            token = await getToken(signal);
        } catch (error) {
            const status = error?.status;
            const hint = status >= 300 && status < 400 ? ': redirect rejected'
                : [400, 401, 403].includes(status) ? ': check the service account key and server clock'
                    : status === 429 ? `: ${HTTP_HINTS[429]}` : '';
            throw new BatchRequestError(`Gemini Deferred OAuth request failed${status ? ` (HTTP ${status})` : ''}${hint}`, {
                status, transient: error?.transient,
            });
        }
        let result;
        const startedAt = now();
        try {
            result = await request(fetchImpl, url, {
                method, signal, body, redirect: 'manual',
                headers: {
                    Authorization: `Bearer ${token}`,
                    ...(method === 'POST' && { 'Content-Type': 'application/json; charset=utf-8' }),
                },
            });
        } catch {
            // Do not persist errors from user-supplied fetch wrappers or raw
            // provider bodies, which can echo request or credential data.
            throw new BatchRequestError('Gemini Deferred network request failed', { transient: true });
        }
        const { response, text } = result;
        const { status } = response;
        const log = { url, method, status, startedAt, durationMs: Math.max(0, now() - startedAt) };
        const retryAfter = retryAfterMs(response.headers.get('retry-after'), now);
        if (response.redirected || (status >= 300 && status < 400)) {
            throw new BatchRequestError(`Gemini Deferred HTTP ${status}: redirect rejected`, { status, log });
        }
        if (cancel && status === 409) return { log };
        if (!response.ok) {
            if (status === 401) invalidate();
            const error = new BatchRequestError(httpFailure('Gemini Deferred', status), {
                status, transient: status === 401 || isTransientStatus(status), log,
            });
            error.retryAfterMs = retryAfter;
            throw error;
        }
        try {
            const payload = JSON.parse(text);
            if (!isRecord(payload)) throw new Error('invalid object');
            return { payload, log, retryAfter };
        } catch {
            if (cancel) return { log }; // A successful cancel may return no representation; poll once more.
            throw new BatchRequestError('Invalid Gemini Deferred response', { status, log });
        }
    }

    return {
        provider: VERTEX_DEFERRED,
        timeoutMessage: 'Gemini Deferred request timed out',

        pollDelayMs(retryAfter = 0) {
            const delay = Math.max(nextPollMs, retryAfter);
            nextPollMs = Math.min(30_000, nextPollMs * 2);
            return delay;
        },

        async submit(signal) {
            if (body === undefined) throw new BatchRequestError('No Gemini Deferred submit payload');
            const payloadBody = body;
            body = undefined;
            const { payload, log } = await call(jobsUrl, 'POST', signal, payloadBody);
            if (!validInteractionId(payload.id)) {
                throw new BatchRequestError('No valid interaction id returned from Gemini Deferred', { log });
            }
            return { ref: { interactionId: payload.id }, log };
        },

        async poll(ref, signal) {
            const { payload, log, retryAfter } = await call(`${jobsUrl}/${ref.interactionId}`, 'GET', signal);
            if (payload.id !== undefined && payload.id !== ref.interactionId) {
                return { kind: 'failed', message: 'Gemini Deferred returned a mismatched interaction id', log };
            }
            switch (payload.status) {
                case 'queued':
                    return { kind: 'queued', log, retryAfter };
                case 'in_progress':
                    return { kind: 'running', log, retryAfter };
                case 'completed':
                case 'incomplete':
                case 'requires_continuation': {
                    const body = journalPayload(payload);
                    return body === undefined
                        ? { kind: 'failed', message: 'Gemini Deferred response contained no answer text', log }
                        : { kind: 'succeeded', payload: { body, log }, log };
                }
                case 'cancelled':
                    return { kind: 'canceled', log };
                case 'requires_action':
                    return { kind: 'failed', message: 'Gemini Deferred requires an unsupported tool action', log };
                case 'failed': {
                    const hint = TERMINAL_HINTS.get(payload.error?.code);
                    const message = `Gemini Deferred interaction failed${hint ? `: ${hint}` : ''}`;
                    return { kind: 'failed', message, log };
                }
                default:
                    return { kind: 'failed', message: 'Invalid Gemini Deferred interaction status', log };
            }
        },

        async readResult(_ref, result) {
            return { kind: 'success', ...result };
        },

        async cancel(ref, signal) {
            const { payload, log } = await call(`${jobsUrl}/${ref.interactionId}/cancel`, 'POST', signal, '', true);
            if (payload?.status === 'cancelled' && (payload.id === undefined || payload.id === ref.interactionId)) {
                return { kind: 'canceled', log };
            }
        },
    };
}

module.exports = {
    VERTEX_DEFERRED,
    VERTEX_DEFERRED_TIMEOUT_MS,
    validateDeferredPayload,
    validateDeferredResume,
    createVertexDeferredAdapter,
};

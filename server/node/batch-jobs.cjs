'use strict';

// Provider adapters for durable server-side batch jobs (Anthropic Message
// Batches and Vertex AI batch prediction).
//
// model-jobs.cjs owns the job row, polling loop, cancellation state and
// journal; this module owns only the provider wire protocol: submit, poll,
// read the final result, and cancel. Adapters never touch the database and
// never hold the provider credential beyond the call that needs it — the
// caller passes the already-validated credential in, and the token provider
// keeps only a short-lived access token in memory.
//
// Errors: every provider/network failure is a BatchRequestError. `transient`
// means the caller may retry the same step on the next poll tick (network
// error, 401/408/429/5xx); `transient: false` is a definitive answer. Submit
// is never retried by the caller: a lost create response could have accepted
// (and billed) a batch whose id we never learned.

const nodeCrypto = require('crypto');
const { normalizeForwardHeaders } = require('./utils.cjs');

const BATCH_POLL_MS = 10_000;
const DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000 + 10 * 60 * 1000;
const DEFAULT_VERTEX_BATCH_TIMEOUT_MS = (72 + 24) * 60 * 60 * 1000 + 10 * 60 * 1000;
// 401 is NOT transient for a static credential (Anthropic x-api-key) and
// triggers a token-cache invalidation for Vertex (see the adapter below).
const TRANSIENT_STATUSES = new Set([408, 429]);
const GCS_UPLOAD_ROOT = 'https://storage.googleapis.com/upload/storage/v1';
const GCS_JSON_API_ROOT = 'https://storage.googleapis.com/storage/v1';
const MAX_LIST_PAGES = 20;
const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const JOB_NAME_RE = /^projects\/([A-Za-z0-9._-]+)\/locations\/([A-Za-z0-9._-]+)\/batchPredictionJobs\/([A-Za-z0-9._-]+)$/;
const PREDICTIONS_FILE_RE = /^predictions.*\.jsonl$/;
const QUOTA_PROJECT_RE = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})$/;
const USER_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_USER_HEADERS = 64;
const MAX_USER_HEADER_NAME = 128;
const MAX_USER_HEADER_VALUE = 8192;
const MAX_USER_HEADER_BYTES = 32 * 1024;
const USER_HEADER_DENY = new Set([
    'authorization', 'proxy-authorization', 'x-goog-api-key', 'x-api-key', 'api-key',
    'cookie', 'set-cookie', 'host', 'connection', 'keep-alive', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'content-length', 'content-type',
    'x-vertex-ai-llm-shared-request-type', 'x-vertex-ai-llm-request-type', 'x-goog-request-params',
    '__proto__', 'constructor', 'prototype',
]);
const USER_HEADER_DENY_PREFIXES = ['proxy-', 'risu-'];
// The batch id is interpolated into every later poll/results/cancel URL, all
// sent with the x-api-key. encodeURIComponent leaves '.' and '..' intact, and
// fetch() would resolve those as dot segments, so only an opaque id token is
// accepted (Anthropic ids look like `msgbatch_01Hk...`).
const ANTHROPIC_BATCH_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

class BatchRequestError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = options.name || 'BatchRequestError';
        this.transient = options.transient === true;
        this.status = options.status;
        this.url = options.url;
        this.body = options.body;
        this.type = options.type;
        this.log = options.log;
    }
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Ordinary caller-supplied gateway headers. Values are private and must live
// only in the job credential until terminal; never put them in batch_meta,
// request logs or error messages. Authentication and transport headers are
// owned by the adapters, so caller-supplied copies are rejected.
function normalizeUserHeaders(input) {
    if (input === undefined) return {};
    if (!isRecord(input)) throw new Error('headers must be an object of string values');
    const entries = Object.entries(input);
    if (entries.length > MAX_USER_HEADERS) throw new Error('headers exceed the supported count');
    const normalized = {};
    let total = 0;
    for (const [name, value] of entries) {
        if (typeof value !== 'string') throw new Error('headers must be an object of string values');
        if (name.length === 0 || name.length > MAX_USER_HEADER_NAME || !USER_HEADER_NAME_RE.test(name)) {
            throw new Error('headers contain an invalid header name');
        }
        const lower = name.toLowerCase();
        if (USER_HEADER_DENY.has(lower) || USER_HEADER_DENY_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
            throw new Error('headers contain an unsupported header');
        }
        if (value.length > MAX_USER_HEADER_VALUE || /[^\x20-\x7e]/.test(value)) {
            throw new Error('headers contain an invalid header value');
        }
        if (Object.prototype.hasOwnProperty.call(normalized, lower)) {
            throw new Error('headers contain a duplicate header');
        }
        total += name.length + value.length;
        if (total > MAX_USER_HEADER_BYTES) throw new Error('headers exceed the supported size');
        normalized[lower] = value;
    }
    if (Object.prototype.hasOwnProperty.call(normalized, 'x-goog-user-project')
        && !QUOTA_PROJECT_RE.test(normalized['x-goog-user-project'])) {
        throw new Error('invalid headers.x-goog-user-project');
    }
    return normalized;
}

function errorText(error) {
    if (error instanceof Error) return error.message;
    return String(error);
}

function trimBody(text) {
    return typeof text === 'string' && text.trim().length > 0 ? text : undefined;
}

function isTransientStatus(status) {
    return TRANSIENT_STATUSES.has(status) || status >= 500;
}

// One HTTP exchange: buffers the body (provider batch payloads are small
// JSON/JSONL documents) and normalizes transport failures to transient. The
// runner's signal bounds both awaits, even if a fetch wrapper ignores abort.
async function request(fetchImpl, url, init) {
    const signal = init.signal;
    let response;
    let onAbort;
    async function exchange() {
        response = await fetchImpl(url, init);
        signal?.throwIfAborted();
        return response.text();
    }
    let text;
    try {
        signal?.throwIfAborted();
        if (signal) {
            const aborted = new Promise((_, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
            });
            text = await Promise.race([exchange(), aborted]);
        } else {
            text = await exchange();
        }
    } catch (error) {
        const stage = response ? 'response read' : 'request';
        throw new BatchRequestError(`Batch ${stage} failed: ${errorText(error)}`, {
            transient: true,
            url,
            status: response?.status,
        });
    } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    return {
        response,
        text,
        log: {
            url,
            method: init && init.method ? String(init.method).toUpperCase() : 'GET',
            status: response.status,
            responseBody: trimBody(text),
            responseType: response.headers.get('content-type') || undefined,
        },
    };
}

function httpError(url, response, text) {
    const message = text.trim().length > 0 ? text : `HTTP ${response.status}`;
    return new BatchRequestError(message, {
        transient: isTransientStatus(response.status),
        status: response.status,
        url,
        body: text,
        type: response.headers.get('content-type') || undefined,
        log: {
            url,
            status: response.status,
            responseBody: trimBody(text),
            responseType: response.headers.get('content-type') || undefined,
        },
    });
}

// `log` is the request log of the exchange that produced `text`, so a parse
// failure still records the status/body it choked on.
function parseJson(text, url, log) {
    try {
        return JSON.parse(text);
    } catch {
        throw new BatchRequestError('Invalid JSON from provider', {
            transient: false,
            url,
            body: text,
            log,
        });
    }
}

// --- Anthropic Message Batches ---------------------------------------------

function anthropicBatchBaseUrl(messagesUrl) {
    const clean = String(messagesUrl || '').replace(/\/?$/, '');
    if (clean.endsWith('/batches')) return clean;
    return clean.endsWith('/messages') ? `${clean}/batches` : `${clean}/messages/batches`;
}

function createAnthropicBatchAdapter(config) {
    const batchBase = anthropicBatchBaseUrl(config.batchUrl);
    const headers = normalizeForwardHeaders({ ...config.headers, 'content-type': 'application/json' });
    const fetchImpl = config.fetchImpl;
    const now = config.now;
    let customId = config.customId;

    function statusUrl(ref) {
        return `${batchBase}/${encodeURIComponent(ref.batchId)}`;
    }

    return {
        provider: 'anthropic',
        timeoutMessage: 'Anthropic batch request timed out',

        async submit(signal) {
            const startedAt = now();
            const result = await request(fetchImpl, batchBase, {
                method: 'POST',
                headers,
                body: config.body,
                signal,
            });
            const log = {
                ...result.log,
                startedAt,
                durationMs: Math.max(0, now() - startedAt),
            };
            if (!result.response.ok) {
                const error = httpError(batchBase, result.response, result.text);
                error.log = log;
                throw error;
            }
            const payload = parseJson(result.text, batchBase, log);
            if (!isRecord(payload) || typeof payload.id !== 'string' || !ANTHROPIC_BATCH_ID_RE.test(payload.id)) {
                throw new BatchRequestError('No batch id returned from Anthropic batch request', {
                    transient: false,
                    url: batchBase,
                    body: result.text,
                    log,
                });
            }
            try {
                const requestBody = JSON.parse(config.body);
                const entry = Array.isArray(requestBody?.requests) ? requestBody.requests[0] : undefined;
                if (typeof entry?.custom_id === 'string' && entry.custom_id.length > 0) {
                    customId = entry.custom_id;
                }
            } catch { /* validated by the caller; id fallback is only for matching */ }
            return { ref: { batchId: payload.id }, log };
        },

        async poll(ref, signal) {
            const url = statusUrl(ref);
            const result = await request(fetchImpl, url, { method: 'GET', headers, signal });
            if (!result.response.ok) throw httpError(url, result.response, result.text);
            const payload = parseJson(result.text, url, result.log);
            if (!isRecord(payload) || typeof payload.processing_status !== 'string') {
                throw new BatchRequestError('Invalid Anthropic batch status response', {
                    transient: false,
                    url,
                    body: result.text,
                    log: result.log,
                });
            }
            const status = payload.processing_status;
            if (status === 'ended') {
                return { kind: 'succeeded', payload, log: result.log };
            }
            if (status === 'canceling') {
                return { kind: 'running', message: 'Anthropic batch canceling', log: result.log };
            }
            return { kind: 'running', message: `Anthropic batch ${status}`, log: result.log };
        },

        async readResult(ref, _payload, signal) {
            const url = `${statusUrl(ref)}/results`;
            const result = await request(fetchImpl, url, { method: 'GET', headers, signal });
            if (!result.response.ok) throw httpError(url, result.response, result.text);
            const log = { ...result.log };
            // The body is the answer, which the caller stores in the journal —
            // do not duplicate it into the job metadata that the client reads.
            delete log.responseBody;
            for (const line of result.text.split('\n')) {
                if (line.trim().length === 0) continue;
                let record;
                try {
                    record = JSON.parse(line);
                } catch {
                    continue;
                }
                if (!isRecord(record) || !isRecord(record.result)) continue;
                if (customId && typeof record.custom_id === 'string' && record.custom_id !== customId) continue;
                switch (record.result.type) {
                    case 'succeeded':
                        if (!isRecord(record.result.message)) {
                            return { kind: 'failed', message: 'Anthropic batch result is malformed', log };
                        }
                        return { kind: 'success', body: JSON.stringify(record.result.message), log };
                    case 'errored': {
                        const error = isRecord(record.result.error) ? record.result.error : undefined;
                        const inner = error && isRecord(error.error) ? error.error : undefined;
                        const message = typeof inner?.message === 'string'
                            ? `${typeof inner.type === 'string' ? `${inner.type}: ` : ''}${inner.message}`
                            : error ? JSON.stringify(error) : 'Anthropic batch errored';
                        return { kind: 'failed', message, log };
                    }
                    case 'canceled':
                        return { kind: 'canceled', log };
                    case 'expired':
                        return { kind: 'failed', message: 'Anthropic batch request expired', log };
                }
            }
            return { kind: 'failed', message: 'No Anthropic batch result found', log };
        },

        async cancel(ref, signal) {
            const url = `${statusUrl(ref)}/cancel`;
            const result = await request(fetchImpl, url, {
                method: 'POST',
                headers,
                body: '{}',
                signal,
            });
            if (result.response.ok || result.response.status === 400
                || result.response.status === 404 || result.response.status === 409) {
                return;
            }
            throw httpError(url, result.response, result.text);
        },
    };
}

// --- Vertex AI batch prediction --------------------------------------------

function joinGcsPath(...parts) {
    return parts
        .map((part) => String(part || '').replace(/^\/+|\/+$/g, ''))
        .filter((part) => part.length > 0)
        .join('/');
}

function gcsUri(bucket, path) {
    const clean = String(path || '').replace(/^\/+/, '');
    return clean.length > 0 ? `gs://${bucket}/${clean}` : `gs://${bucket}`;
}

function uploadObjectUrl(bucket, name) {
    const query = new URLSearchParams({
        uploadType: 'media',
        name,
        ifGenerationMatch: '0',
    });
    return `${GCS_UPLOAD_ROOT}/b/${encodeURIComponent(bucket)}/o?${query.toString()}`;
}

function listObjectsUrl(bucket, prefix, pageToken) {
    const query = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken' });
    if (pageToken) query.set('pageToken', pageToken);
    return `${GCS_JSON_API_ROOT}/b/${encodeURIComponent(bucket)}/o?${query.toString()}`;
}

function downloadObjectUrl(bucket, name) {
    return `${GCS_JSON_API_ROOT}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`;
}

function isPredictionsFile(name) {
    return PREDICTIONS_FILE_RE.test(name.slice(name.lastIndexOf('/') + 1));
}

function comparePredictionFiles(a, b) {
    const aDefault = a.slice(a.lastIndexOf('/') + 1) === 'predictions.jsonl';
    const bDefault = b.slice(b.lastIndexOf('/') + 1) === 'predictions.jsonl';
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
}

function isDotSegment(segment) {
    return segment === '.' || segment === '..';
}

function hasRejectedGcsPrefix(prefix) {
    return /[?#[\]*\x00-\x1f\x7f]/.test(prefix) || prefix.split('/').some(isDotSegment);
}

function isValidVertexJobName(name) {
    const match = typeof name === 'string' ? JOB_NAME_RE.exec(name) : null;
    return match !== null
        && !isDotSegment(match[1])
        && !isDotSegment(match[2])
        && !isDotSegment(match[3]);
}

function jobErrorMessage(error) {
    if (isRecord(error) && typeof error.message === 'string' && error.message.length > 0) {
        return error.message;
    }
    if (typeof error === 'string' && error.length > 0) return error;
    return '';
}

function vertexBatchCreateBody(config) {
    const objectBase = joinGcsPath(config.output.prefix, config.customId);
    return {
        displayName: `risu-${config.customId}`,
        model: config.modelPath,
        inputConfig: {
            instancesFormat: 'jsonl',
            gcsSource: { uris: [gcsUri(config.output.bucket, joinGcsPath(objectBase, 'input.jsonl'))] },
        },
        outputConfig: {
            predictionsFormat: 'jsonl',
            gcsDestination: { outputUriPrefix: gcsUri(config.output.bucket, joinGcsPath(objectBase, 'output')) },
        },
    };
}

function vertexBatchInputLine(body) {
    const request = structuredClone(body && typeof body === 'object' ? body : {});
    delete request.cachedContent;
    delete request.model;
    return `${JSON.stringify({ request })}\n`;
}

// A row-level failure is reported in `status` (a JSON string on the wire, or
// an object on some API versions) and/or `error`; the HTTP response itself is
// 200. Same normalization as the browser-side batch path.
function predictionRowError(record) {
    const status = record.status;
    if (typeof status === 'string') {
        if (status.trim().length > 0) {
            let parsed;
            try {
                parsed = JSON.parse(status);
            } catch { /* raw status text */ }
            if (!isRecord(parsed)) return truncate(status, 2000);
            const code = parsed.code;
            const message = typeof parsed.message === 'string' ? parsed.message : '';
            if (message.trim().length > 0) {
                return `Vertex batch request failed: ${cleanRowErrorMessage(message)}`
                    + (typeof code === 'number' ? ` (code ${code})` : '');
            }
            // A google.rpc.Status of code 0 (OK) with no message, e.g.
            // '{"code":0}', is not a failure; fall through to `error`.
            if (typeof code === 'number' && code !== 0) return truncate(status, 2000);
        }
    } else if (isRecord(status)) {
        const code = status.code;
        const message = typeof status.message === 'string' ? status.message : undefined;
        if ((typeof code === 'number' && code !== 0) || (message !== undefined && message.trim().length > 0)) {
            if (message !== undefined && message.trim().length > 0) return truncate(message, 2000);
            return truncate(JSON.stringify(status), 2000);
        }
    }
    if (record.error !== undefined && record.error !== null) {
        const error = record.error;
        if (typeof error === 'string') return error.trim().length > 0 ? truncate(error, 2000) : 'Vertex batch request failed';
        if (isRecord(error)) {
            if (typeof error.message === 'string' && error.message.length > 0) return truncate(error.message, 2000);
            return truncate(JSON.stringify(error), 2000);
        }
        return truncate(String(error), 2000);
    }
    return undefined;
}

function cleanRowErrorMessage(message) {
    const firstLine = message.split('\n')[0];
    const cleaned = firstLine.replace(/;\s*Error raised from operator.*$/, '').trim();
    return truncate(cleaned.length > 0 ? cleaned : message, 2000);
}

function truncate(value, max) {
    return value.length > max ? value.slice(0, max) : value;
}

function parsePredictionLines(body) {
    for (const line of body.split('\n')) {
        if (line.trim().length === 0) continue;
        let record;
        try {
            record = JSON.parse(line);
        } catch {
            continue;
        }
        if (!isRecord(record)) continue;
        const rowError = predictionRowError(record);
        if (rowError !== undefined) return { kind: 'failed', message: rowError };
        const response = record.response;
        if (isRecord(response) && (Array.isArray(response.candidates) || response.promptFeedback !== undefined)) {
            return { kind: 'success', body: JSON.stringify(response) };
        }
    }
    return undefined;
}

function createVertexBatchAdapter(config) {
    const apiRoot = String(config.apiRoot).replace(/\/+$/, '');
    const jobsUrl = config.jobsUrl;
    const output = config.output;
    // Validated caller headers for the configured Vertex gateway only; never
    // attached to OAuth or GCS storage requests.
    const customHeaders = isRecord(config.headers) ? config.headers : {};
    // A gateway can echo request headers in a response. Keep raw response
    // bodies for parsing, but strip the caller's header values from every
    // persisted log and error surface.
    const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headerSecrets = [...new Set(Object.values(customHeaders)
        .filter((value) => typeof value === 'string' && value.length > 0))]
        .sort((a, b) => b.length - a.length);
    // normalizeUserHeaders bounds this set (64 headers / 32 KiB total). One
    // alternation pass avoids rescanning replacement markers and exponential
    // growth when short values are prefixes of [REDACTED].
    const redactionPattern = headerSecrets.length > 0
        ? new RegExp(headerSecrets.map(escapeRegExp).join('|'), 'g')
        : null;
    const redactSecrets = (text) => {
        if (typeof text !== 'string' || text.length === 0 || redactionPattern === null) return text;
        return text.replace(redactionPattern, '[REDACTED]');
    };
    const redactLog = (log) => log && typeof log.responseBody === 'string'
        ? { ...log, responseBody: redactSecrets(log.responseBody) }
        : log;
    const redactErrorMessage = (error) => {
        if (!error || typeof error !== 'object') return error;
        if (typeof error.message === 'string') error.message = redactSecrets(error.message);
        if (typeof error.body === 'string') error.body = redactSecrets(error.body);
        return error;
    };
    const vertexHttpError = (url, response, text) => httpError(url, response, redactSecrets(text));
    const vertexParseJson = (text, url, log) => {
        try {
            return parseJson(text, url, log);
        } catch (error) {
            throw redactErrorMessage(error);
        }
    };
    const objectBase = joinGcsPath(output.prefix, config.customId);
    const createBody = vertexBatchCreateBody(config);
    const inputName = joinGcsPath(objectBase, 'input.jsonl');
    const fetchImpl = config.fetchImpl;
    const now = config.now;
    const getToken = config.getToken;
    const invalidateToken = typeof config.invalidateToken === 'function' ? config.invalidateToken : () => {};

    async function authHeaders(signal, extra, gateway = false) {
        const token = await getToken(signal);
        return { ...(gateway ? customHeaders : {}), Authorization: `Bearer ${token}`, ...extra };
    }

    // A 401 means the cached access token was rejected. Drop it and retry as a
    // transient failure so the next tick mints a fresh token; without this the
    // cache would keep serving the same rejected token until its nominal
    // expiry.
    async function vertexRequest(url, init, gateway = false) {
        let result;
        try {
            result = await request(fetchImpl, url, {
                ...init,
                // The custom gateway is caller-selected; never let a redirect
                // re-forward Authorization or caller headers to another host.
                ...(gateway ? { redirect: 'manual' } : {}),
            });
        } catch (error) {
            throw redactErrorMessage(error);
        }
        result.log = redactLog(result.log);
        if (gateway && (result.response.redirected
            || (result.response.status >= 300 && result.response.status < 400))) {
            throw new BatchRequestError('Vertex batch HTTP redirect rejected', {
                transient: false,
                status: result.response.status,
                url,
                log: result.log,
            });
        }
        if (result.response.status === 401) {
            invalidateToken();
            throw new BatchRequestError(redactSecrets(result.text.trim().length > 0 ? result.text : 'HTTP 401'), {
                transient: true,
                status: 401,
                url,
                log: result.log,
            });
        }
        return result;
    }

    function statusUrl(ref) {
        return `${apiRoot}/${ref.jobName}`;
    }

    const adapter = {
        provider: 'vertex-gemini',
        timeoutMessage: 'Vertex batch request timed out',

        async submit(signal) {
            const startedAt = now();
            const uploadHeaders = await authHeaders(signal, { 'Content-Type': 'application/jsonl' });
            const upload = await vertexRequest(uploadObjectUrl(output.bucket, inputName), {
                method: 'POST',
                headers: uploadHeaders,
                body: vertexBatchInputLine(config.body),
                signal,
            });
            if (!upload.response.ok) throw vertexHttpError(upload.log.url, upload.response, upload.text);

            const createHeaders = await authHeaders(signal, { 'Content-Type': 'application/json' }, true);
            const created = await vertexRequest(jobsUrl, {
                method: 'POST',
                headers: createHeaders,
                body: JSON.stringify(createBody),
                signal,
            }, true);
            const log = {
                ...created.log,
                startedAt,
                durationMs: Math.max(0, now() - startedAt),
            };
            if (!created.response.ok) {
                const error = vertexHttpError(jobsUrl, created.response, created.text);
                error.log = log;
                throw error;
            }
            const payload = vertexParseJson(created.text, jobsUrl, log);
            const jobName = isRecord(payload) && typeof payload.name === 'string' ? payload.name : '';
            if (!isValidVertexJobName(jobName)) {
                throw new BatchRequestError('No valid job name returned from Vertex batch request', {
                    transient: false,
                    url: jobsUrl,
                    body: redactSecrets(created.text),
                    log,
                });
            }
            return { ref: { jobName }, log };
        },

        async poll(ref, signal) {
            const url = statusUrl(ref);
            const headers = await authHeaders(signal, undefined, true);
            const result = await vertexRequest(url, { method: 'GET', headers, signal }, true);
            if (!result.response.ok) throw vertexHttpError(url, result.response, result.text);
            const payload = vertexParseJson(result.text, url, result.log);
            if (!isRecord(payload)) {
                throw new BatchRequestError('Invalid Vertex batch job response', {
                    transient: false,
                    url,
                    body: redactSecrets(result.text),
                    log: result.log,
                });
            }
            const state = typeof payload.state === 'string' ? payload.state : '';
            switch (state) {
                case 'JOB_STATE_SUCCEEDED':
                case 'JOB_STATE_PARTIALLY_SUCCEEDED':
                    return { kind: 'succeeded', payload, log: result.log };
                case 'JOB_STATE_FAILED': {
                    // Vertex may only report the useful error in the output
                    // row. Never replace the original failure with a probe
                    // error, missing row, or even a successful prediction.
                    try {
                        const output = await adapter.readResult(ref, payload, signal);
                        if (output.kind === 'failed') return output;
                    } catch { /* best effort, no retry */ }
                    return {
                        kind: 'failed',
                        message: redactSecrets(jobErrorMessage(payload.error) || 'Vertex batch job failed'),
                        log: result.log,
                    };
                }
                case 'JOB_STATE_CANCELLED':
                    return { kind: 'canceled', log: result.log };
                case 'JOB_STATE_EXPIRED': {
                    const detail = jobErrorMessage(payload.error);
                    return {
                        kind: 'failed',
                        message: `Vertex batch expired${detail ? `: ${redactSecrets(detail)}` : ''}`,
                        log: result.log,
                    };
                }
                case 'JOB_STATE_CANCELLING':
                    return { kind: 'running', message: 'Vertex batch cancelling', log: result.log };
                case 'JOB_STATE_QUEUED':
                case 'JOB_STATE_PENDING':
                    return { kind: 'queued', message: 'Vertex batch queued', log: result.log };
                default:
                    return { kind: 'running', message: 'Vertex batch running', log: result.log };
            }
        },

        async readResult(ref, payload, signal) {
            const startedAt = now();
            const fallback = joinGcsPath(objectBase, 'output');
            let directory = fallback;
            const info = isRecord(payload.outputInfo) && typeof payload.outputInfo.gcsOutputDirectory === 'string'
                ? payload.outputInfo.gcsOutputDirectory
                : undefined;
            if (info) {
                const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(info.trim());
                if (match && match[1] === output.bucket) {
                    const reported = match[2].replace(/\/$/, '');
                    if (!hasRejectedGcsPrefix(reported)
                        && (reported === fallback || reported.startsWith(`${fallback}/`))) directory = reported;
                }
            }

            const names = [];
            let pageToken;
            for (let page = 0; page < MAX_LIST_PAGES; page++) {
                const url = listObjectsUrl(output.bucket, `${directory}/`, pageToken);
                const headers = await authHeaders(signal);
                const listed = await vertexRequest(url, { method: 'GET', headers, signal });
                if (!listed.response.ok) throw vertexHttpError(url, listed.response, listed.text);
                const listPayload = vertexParseJson(listed.text, url, listed.log);
                const items = isRecord(listPayload) && Array.isArray(listPayload.items) ? listPayload.items : [];
                for (const item of items) {
                    if (!isRecord(item) || typeof item.name !== 'string') continue;
                    // Defense in depth: never download outside the prefix.
                    if (!item.name.startsWith(`${directory}/`)) continue;
                    if (isPredictionsFile(item.name)) names.push(item.name);
                }
                const next = isRecord(listPayload) ? listPayload.nextPageToken : undefined;
                if (typeof next !== 'string' || next.length === 0) break;
                pageToken = next;
            }

            for (const name of names.sort(comparePredictionFiles)) {
                const url = downloadObjectUrl(output.bucket, name);
                const headers = await authHeaders(signal);
                const downloaded = await vertexRequest(url, { method: 'GET', headers, signal });
                if (!downloaded.response.ok) throw vertexHttpError(url, downloaded.response, downloaded.text);
                const parsed = parsePredictionLines(downloaded.text);
                if (parsed) {
                    const safe = parsed.kind === 'failed'
                        ? { ...parsed, message: redactSecrets(parsed.message) }
                        : parsed;
                    return {
                        ...safe,
                        log: {
                            url,
                            method: 'GET',
                            status: downloaded.response.status,
                            responseType: downloaded.response.headers.get('content-type') || undefined,
                            startedAt,
                            durationMs: Math.max(0, now() - startedAt),
                        },
                    };
                }
            }
            return {
                kind: 'missing',
                message: 'No Vertex batch result found',
                log: {
                    url: statusUrl(ref),
                    method: 'GET',
                    startedAt,
                    durationMs: Math.max(0, now() - startedAt),
                },
            };
        },

        async cancel(ref, signal) {
            const url = `${statusUrl(ref)}:cancel`;
            const headers = await authHeaders(signal, { 'Content-Type': 'application/json' }, true);
            const result = await vertexRequest(url, { method: 'POST', headers, body: '{}', signal }, true);
            if (result.response.ok || result.response.status === 400
                || result.response.status === 404 || result.response.status === 409) {
                return;
            }
            throw vertexHttpError(url, result.response, result.text);
        },
    };
    return adapter;
}

// --- Google service-account access tokens ----------------------------------

function parseServiceAccountJson(source) {
    let parsed;
    try {
        parsed = JSON.parse(source);
    } catch {
        throw new BatchRequestError('Service account JSON is not valid JSON', { transient: false });
    }
    if (!isRecord(parsed)) {
        throw new BatchRequestError('Service account JSON must be a JSON object', { transient: false });
    }
    if (parsed.type !== 'service_account') {
        throw new BatchRequestError('Service account JSON has unsupported type', { transient: false });
    }
    const clientEmail = parsed.client_email;
    const privateKey = parsed.private_key;
    if (typeof clientEmail !== 'string' || clientEmail.length === 0) {
        throw new BatchRequestError("Service account JSON is missing 'client_email'", { transient: false });
    }
    if (typeof privateKey !== 'string' || privateKey.length === 0) {
        throw new BatchRequestError("Service account JSON is missing 'private_key'", { transient: false });
    }
    if (!privateKey.includes('BEGIN PRIVATE KEY') || !privateKey.includes('END PRIVATE KEY')) {
        throw new BatchRequestError('Service account private_key is not a PEM-formatted PKCS#8 key', { transient: false });
    }
    const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri.length > 0
        ? parsed.token_uri
        : GOOGLE_TOKEN_URI;
    // SSRF / signed-JWT exfiltration guard: only Google's documented endpoint.
    if (tokenUri !== GOOGLE_TOKEN_URI) {
        throw new BatchRequestError('Service account token_uri is not allowed', { transient: false });
    }
    return {
        clientEmail,
        privateKey,
        privateKeyId: typeof parsed.private_key_id === 'string' && parsed.private_key_id.length > 0
            ? parsed.private_key_id
            : undefined,
        tokenUri,
        scope: DEFAULT_SCOPE,
    };
}

// Returns a token getter + invalidator with the same refresh policy the
// browser's service-account cache uses: reuse until shortly before expiry, and
// refresh once for concurrent callers. Kept in memory only.
function createGoogleTokenProvider(config) {
    const serviceAccount = parseServiceAccountJson(config.serviceAccountJson);
    const fetchImpl = config.fetchImpl;
    const now = config.now;
    let cached;
    let inflight;

    async function exchange(signal) {
        signal?.throwIfAborted();
        const nowSec = Math.floor(now() / 1000);
        const header = { alg: 'RS256', typ: 'JWT' };
        if (serviceAccount.privateKeyId) header.kid = serviceAccount.privateKeyId;
        const payload = {
            iss: serviceAccount.clientEmail,
            scope: serviceAccount.scope,
            aud: serviceAccount.tokenUri,
            iat: nowSec,
            exp: nowSec + 3600,
        };
        const signingInput =
            `${Buffer.from(JSON.stringify(header)).toString('base64url')}.` +
            `${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
        let signature;
        try {
            const signer = nodeCrypto.createSign('RSA-SHA256');
            signer.update(signingInput);
            signer.end();
            signature = signer.sign(serviceAccount.privateKey).toString('base64url');
        } catch {
            throw new BatchRequestError('Failed to sign with the provided service account key', {
                transient: false,
            });
        }
        const result = await request(fetchImpl, serviceAccount.tokenUri, {
            method: 'POST',
            signal,
            ...(config.rejectRedirects && { redirect: 'manual' }),
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion: `${signingInput}.${signature}`,
            }).toString(),
        });
        if (!result.response.ok) {
            const error = httpError(serviceAccount.tokenUri, result.response, result.text);
            // A rejected assertion is not retried by refreshing again; a 5xx,
            // 429 or 408 is.
            throw new BatchRequestError(`Google OAuth token request failed: ${error.message}`, {
                transient: error.transient,
                status: error.status,
            });
        }
        // Not parseJson(): its error keeps the raw body, and a malformed token
        // response may still contain an access token.
        let payloadJson;
        try {
            payloadJson = JSON.parse(result.text);
        } catch {
            throw new BatchRequestError('Google OAuth token response is not valid JSON', {
                transient: false,
            });
        }
        if (!isRecord(payloadJson) || typeof payloadJson.access_token !== 'string'
            || payloadJson.access_token.length === 0) {
            throw new BatchRequestError('Google OAuth token response is missing access_token', {
                transient: false,
            });
        }
        const expiresIn = Number(payloadJson.expires_in);
        cached = {
            token: payloadJson.access_token,
            expiresAtMs: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
        };
        return cached.token;
    }

    async function getToken(signal) {
        if (cached && cached.expiresAtMs - now() > 60_000) return cached.token;
        if (!inflight) {
            inflight = exchange(signal).finally(() => {
                inflight = undefined;
            });
        }
        return inflight;
    }

    return {
        getToken,
        invalidate() {
            cached = undefined;
        },
    };
}

module.exports = {
    BATCH_POLL_MS,
    DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS,
    DEFAULT_VERTEX_BATCH_TIMEOUT_MS,
    BatchRequestError,
    createAnthropicBatchAdapter,
    createVertexBatchAdapter,
    createGoogleTokenProvider,
    hasRejectedGcsPrefix,
    isValidVertexJobName,
    isTransientStatus,
    normalizeUserHeaders,
    parseServiceAccountJson,
    request,
};

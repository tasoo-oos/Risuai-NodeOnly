'use strict';

// Model jobs: durable server-side relay for model-preset LLM requests.
// The server is a RECORDER — it makes the upstream HTTP request, streams the
// response bytes to the client unchanged, and appends the same bytes to an
// append-only on-disk journal. It never parses SSE/JSON response content;
// interpretation always happens in the client's existing parsers. A client
// that disconnects mid-generation can later replay the journal from byte 0
// (+ live tail while the job is still running) to recover the response.
// See .agent/notes/model-preset-server-side-requests.md (v2 design).

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const https = require('https');
const nodeCrypto = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { once } = require('events');
const { normalizeForwardHeaders } = require('./utils.cjs');
const {
    BATCH_POLL_MS,
    BatchRequestError,
    DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS,
    DEFAULT_VERTEX_BATCH_TIMEOUT_MS,
    createAnthropicBatchAdapter,
    createVertexBatchAdapter,
    createGoogleTokenProvider,
    hasRejectedGcsPrefix,
    isValidVertexJobName,
    normalizeUserHeaders,
    parseServiceAccountJson,
} = require('./batch-jobs.cjs');
const {
    VERTEX_DEFERRED,
    VERTEX_DEFERRED_TIMEOUT_MS,
    validateDeferredPayload,
    validateDeferredResume,
    bindDeferredContinuation,
    createVertexDeferredAdapter,
} = require('./deferred-jobs.cjs');

const MODEL_JOB_DEFAULT_TIMEOUT_MS = 600000;
const MODEL_JOB_MAX_TIMEOUT_MS = 3600000;
// Server-side batch jobs run at the provider, not on our socket, so they may
// live for days. This cap only guards a corrupt/hostile timeoutMs.
const MODEL_BATCH_MAX_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
// Retry window for transient provider/GCS failures while polling or reading
// the result. Mirrors the browser batch path.
const MODEL_BATCH_TRANSIENT_WINDOW_MS = 10 * 60 * 1000;
const MODEL_BATCH_STEP_TIMEOUT_MS = 60_000;
// Submit can include a JSONL upload, an OAuth exchange and a create POST.
const MODEL_BATCH_SUBMIT_TIMEOUT_MS = 120_000;
const BATCH_STEP_WAKE = Symbol('batch step interrupted for Stop');
const BATCH_STEP_DEADLINE = Symbol('batch deadline reached');
// Fallback wake-up for tail readers; normally the per-job notify list wakes
// them immediately after each journal write, so this only guards edge races.
const MODEL_JOB_TAIL_FALLBACK_MS = 1000;
const MODEL_JOB_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const MODEL_JOB_MAX_RETAINED_TERMINAL = 50;
const MODEL_JOB_MAX_RETAINED_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const TERMINAL_STATUSES = ['done', 'failed', 'aborted'];
const VERTEX_DEFERRED_SHARED_REQUEST_TYPE_HEADER = 'x-vertex-ai-llm-shared-request-type';
const VERTEX_DEFERRED_RELAY_REJECTION = 'Gemini Deferred requests must use the batch job endpoint. Refresh this client and retry; no provider request was made.';

function normalizeTimeoutMs(timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return MODEL_JOB_DEFAULT_TIMEOUT_MS;
    }
    return Math.min(MODEL_JOB_MAX_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs)));
}

function normalizeBatchTimeoutMs(provider, timeoutMs) {
    if (provider === VERTEX_DEFERRED) return VERTEX_DEFERRED_TIMEOUT_MS;
    const fallback = provider === 'vertex-gemini'
        ? DEFAULT_VERTEX_BATCH_TIMEOUT_MS
        : DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fallback;
    return Math.min(MODEL_BATCH_MAX_TIMEOUT_MS, Math.max(60_000, Math.floor(timeoutMs)));
}

// --- batch payload validation ----------------------------------------------

const CUSTOM_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const VERTEX_MODEL_PATH_RE = /^publishers\/google\/models\/[^/?#\\:%\s\x00-\x1f\x7f]+$/;

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidArg(message) {
    return { error: message, httpStatus: 400 };
}

// A stale client can put a Gemini Deferred request on the ordinary relay with
// the shared-request-type header still set. That could be a normal billed
// GenerateContent call; reject it before any upstream work.
function isDeferredRelayRequest(parsedTarget, headers) {
    if (!isRecord(headers)) return false;
    let pathname = parsedTarget.pathname;
    try {
        pathname = decodeURIComponent(pathname);
    } catch { /* keep the raw path; the provider would reject malformed escapes too */ }
    if (!/:(?:stream)?generateContent$/i.test(pathname)) return false;
    for (const [name, value] of Object.entries(headers)) {
        if (name.trim().toLowerCase() !== VERTEX_DEFERRED_SHARED_REQUEST_TYPE_HEADER) continue;
        if (typeof value !== 'string') continue;
        if (value.split(',').some((token) => token.trim().toLowerCase() === 'deferred')) return true;
    }
    return false;
}

function hasUnsafeUrlChars(value) {
    return /[\\%\s\x00-\x1f\x7f]/.test(value);
}

// Checked on the RAW input: WHATWG URL parsing already resolves `/./` and
// `/../`, so the parsed pathname can never show them. Percent-encoded dots
// never get here (`%` is rejected by hasUnsafeUrlChars).
function hasDotSegment(raw) {
    const beforeQuery = raw.split(/[?#]/, 1)[0];
    return beforeQuery.split('/').some((segment) => segment === '.' || segment === '..');
}

// Same-origin, no credentials in the URL, no query/fragment (query strings are
// where several providers carry API keys). An http URL is accepted so a local
// gateway/test double works; the two fixed Google roots stay https.
function parseSafeHttpUrl(value, label, stored = false) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} is required`);
    }
    const input = value.trim();
    let trimmed = input;
    if (stored && input.includes('%')) {
        // Create stores URL.toString(). Legitimate gateway path text (e.g.
        // Unicode) can be encoded by that serialization, unlike raw input.
        try { trimmed = decodeURI(input); } catch { throw new Error(`${label} contains invalid characters`); }
    }
    if (hasUnsafeUrlChars(trimmed)) {
        throw new Error(`${label} contains invalid characters`);
    }
    if (hasDotSegment(trimmed)) {
        throw new Error(`${label} must not contain dot segments`);
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`${label} is not a valid URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${label} must be an http(s) URL`);
    }
    if (parsed.username || parsed.password) {
        throw new Error(`${label} must not contain credentials`);
    }
    if (/[?#]/.test(trimmed)) {
        throw new Error(`${label} must not contain a query string or fragment`);
    }
    if (trimmed !== input && parsed.toString() !== input) {
        throw new Error(`${label} contains invalid characters`);
    }
    return parsed;
}

function normalizeBatchHeaders(value) {
    if (!isRecord(value)) throw new Error('Batch headers must be an object');
    const strings = {};
    for (const [key, headerValue] of Object.entries(value)) {
        if (typeof headerValue !== 'string') continue;
        strings[key] = headerValue;
    }
    if (Object.keys(strings).length === 0) throw new Error('Batch headers are required');
    return normalizeUpstreamHeaders(strings);
}

function validateAnthropicBatchPayload(arg, customId) {
    if (arg.adapterKind !== 'anthropic-messages') {
        throw new Error('Anthropic batch jobs need the anthropic-messages adapter');
    }
    const batchUrl = parseSafeHttpUrl(arg.batchUrl, 'Anthropic batch URL');
    const headers = normalizeBatchHeaders(arg.headers);
    if (typeof arg.body !== 'string' || arg.body.length === 0) {
        throw new Error('Anthropic batch body is required');
    }
    let payload;
    try {
        payload = JSON.parse(arg.body);
    } catch {
        throw new Error('Anthropic batch body is not valid JSON');
    }
    if (!isRecord(payload) || !Array.isArray(payload.requests) || payload.requests.length !== 1) {
        throw new Error('Anthropic batch body must contain exactly one request');
    }
    const entry = payload.requests[0];
    if (!isRecord(entry) || entry.custom_id !== customId) {
        throw new Error('Anthropic batch custom id does not match its request');
    }
    return {
        adapterKind: 'anthropic-messages',
        targetOrigin: batchUrl.origin + batchUrl.pathname,
        meta: { batchUrl: batchUrl.toString() },
        credential: { headers },
        submitPayload: { headers, body: arg.body },
    };
}

function validateVertexBatchMetadata(arg, adapterKind, customId, stored = false, requireHttps = false) {
    if (adapterKind !== 'google-gemini') {
        throw new Error('Vertex batch jobs need the google-gemini adapter');
    }
    if (typeof customId !== 'string' || !CUSTOM_ID_RE.test(customId)) {
        throw new Error('Invalid batch custom id');
    }
    const apiRoot = parseSafeHttpUrl(arg.apiRoot, 'Vertex batch API root', stored);
    const jobsUrl = parseSafeHttpUrl(arg.jobsUrl, 'Vertex batch jobs URL', stored);
    if (apiRoot.origin !== jobsUrl.origin) {
        throw new Error('Vertex batch URL and API root must share an origin');
    }
    if (requireHttps && (apiRoot.protocol !== 'https:' || jobsUrl.protocol !== 'https:')) {
        throw new Error('Vertex batch gateway must use HTTPS when custom headers are supplied');
    }
    if (!/\/v1(?:beta1)?$/.test(apiRoot.pathname.replace(/\/+$/, ''))) {
        throw new Error('Vertex batch API root must end in /v1 or /v1beta1');
    }
    const parentPath = apiRoot.pathname.replace(/\/+$/, '');
    const expectedPrefix = `${parentPath}/projects/`;
    if (!jobsUrl.pathname.startsWith(expectedPrefix)) {
        throw new Error('Vertex batch jobs URL is not under its API root');
    }
    const resourcePath = jobsUrl.pathname.slice(parentPath.length).replace(/^\//, '');
    const resourceMatch = /^projects\/([A-Za-z0-9][A-Za-z0-9.:-]*)\/locations\/([a-z0-9][a-z0-9-]*)\/batchPredictionJobs$/.exec(
        resourcePath,
    );
    if (!resourceMatch || resourceMatch[1].includes('..')) {
        throw new Error('Vertex batch jobs URL has an invalid resource name');
    }
    if (typeof arg.modelPath !== 'string' || !VERTEX_MODEL_PATH_RE.test(arg.modelPath)) {
        throw new Error('Vertex batch model path is invalid');
    }
    if (!isRecord(arg.output)) throw new Error('Vertex batch output is required');
    const bucket = arg.output.bucket;
    const prefix = typeof arg.output.prefix === 'string' ? arg.output.prefix.replace(/^\/+|\/+$/g, '') : '';
    if (typeof bucket !== 'string' || !GCS_BUCKET_RE.test(bucket)) {
        throw new Error('Vertex batch output bucket is invalid');
    }
    if (hasRejectedGcsPrefix(prefix)) {
        throw new Error('Vertex batch output prefix is invalid');
    }
    return {
        targetOrigin: jobsUrl.origin + jobsUrl.pathname,
        meta: {
            apiRoot: apiRoot.toString().replace(/\/+$/, ''),
            jobsUrl: jobsUrl.toString(),
            modelPath: arg.modelPath,
            output: { bucket, prefix },
        },
    };
}

function validateVertexBatchPayload(arg, customId) {
    const headers = normalizeUserHeaders(arg.headers);
    const validated = validateVertexBatchMetadata(arg, arg.adapterKind, customId, false, Object.keys(headers).length > 0);
    if (!isRecord(arg.body)) throw new Error('Vertex batch request body is required');
    if (typeof arg.serviceAccountJson !== 'string' || arg.serviceAccountJson.length === 0) {
        throw new Error('Vertex batch needs a service account credential');
    }
    // Parse now so a malformed key or a disallowed token_uri is a 400 before
    // the journal, the credential-bearing row and the pending-send deletion.
    // The error messages never echo key material.
    parseServiceAccountJson(arg.serviceAccountJson);
    return {
        ...validated,
        adapterKind: 'google-gemini',
        credential: { serviceAccountJson: arg.serviceAccountJson, headers },
        submitPayload: { body: arg.body },
    };
}

// Shared strip-list from utils.cjs normalizeForwardHeaders (risu-auth and
// hop-by-hop headers), plus two model-job extras: keys are lowercased BEFORE
// stripping (so e.g. `Risu-Auth` cannot slip past the lowercase strip-set),
// and `accept-encoding: identity` is forced so upstream sends plain bytes —
// the journal must be replayable without a decompression step, and the
// recorder never transforms what it records.
function normalizeUpstreamHeaders(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        input = {};
    }
    const lowered = {};
    for (const [key, value] of Object.entries(input)) {
        if (typeof key !== 'string') continue;
        if (typeof value === 'string') {
            lowered[key.toLowerCase()] = value;
        }
    }
    const normalized = normalizeForwardHeaders(lowered);
    normalized['accept-encoding'] = 'identity';
    return normalized;
}

// Native http/https request with abort support — mirrors the approach of
// requestLocalTargetStream in server.cjs (native client so the body arrives
// as raw bytes, no implicit decompression like Node's fetch).
function requestUpstreamStream(targetUrl, arg) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(targetUrl);
        const client = parsedUrl.protocol === 'https:' ? https : http;
        const headers = { ...arg.headers };
        if (!headers['host']) {
            headers['host'] = parsedUrl.host;
        }
        if (arg.bodyBuffer) {
            headers['content-length'] = String(arg.bodyBuffer.length);
        }

        let settled = false;
        let upstreamRes = null;
        const finishReject = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };

        const req = client.request(parsedUrl, {
            method: arg.method,
            headers
        }, (res) => {
            if (settled) {
                res.destroy();
                return;
            }
            settled = true;
            upstreamRes = res;
            resolve({
                status: res.statusCode || 502,
                headers: res.headers,
                body: res
            });
        });

        // Native Node.js HTTP agents may enable TCP keepalive with a very
        // short probe interval (1s / 10 retries). If an intermediary stops
        // answering probes while a model is thinking, Linux can terminate the
        // connection with read ETIMEDOUT well before the request timeout.
        // Keep this upstream model-job socket alive via the request timeout
        // instead of aggressive TCP keepalive probes.
        req.on('socket', (socket) => {
            socket.setKeepAlive(false);
        });

        req.on('error', (error) => {
            finishReject(error);
        });

        req.setTimeout(arg.timeoutMs, () => {
            req.destroy(new Error(`Upstream request timed out after ${arg.timeoutMs}ms`));
        });

        if (arg.signal) {
            // Stays registered for the whole request lifetime (not removed at
            // header time) so an abort also tears down a mid-stream body. The
            // signal's own lifetime is the job's, so no listener leak.
            const onAbort = () => {
                const abortError = new Error('Model job aborted');
                abortError.name = 'AbortError';
                if (upstreamRes) upstreamRes.destroy(abortError);
                req.destroy(abortError);
            };
            if (arg.signal.aborted) {
                onAbort();
                return;
            }
            arg.signal.addEventListener('abort', onAbort, { once: true });
        }

        if (arg.bodyBuffer) {
            req.write(arg.bodyBuffer);
        }
        req.end();
    });
}

// Factory bound to a save directory. server.cjs wires the real save/ path;
// tests wire a temp dir. Metadata lives in its own SQLite file
// (save/model-jobs.db) rather than logs.db — the logs module opens its DB at
// module load against process.cwd(), and job metadata has a different
// lifecycle (rotation by job, not by row count), so a dedicated file keeps
// the two domains independent and testable.
function createModelJobs(opts = {}) {
    const saveDir = opts.saveDir || path.join(process.cwd(), 'save');
    const journalDir = path.join(saveDir, 'model-jobs');
    fs.mkdirSync(journalDir, { recursive: true });
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const batchPollMs = Number.isFinite(opts.batchPollMs) && opts.batchPollMs > 0
        ? Math.floor(opts.batchPollMs)
        : BATCH_POLL_MS;
    const batchStepTimeoutMs = normalizeTimeoutMs(opts.batchStepTimeoutMs ?? MODEL_BATCH_STEP_TIMEOUT_MS);
    const batchSubmitTimeoutMs = normalizeTimeoutMs(opts.batchStepTimeoutMs ?? MODEL_BATCH_SUBMIT_TIMEOUT_MS);
    const batchClose = new AbortController();
    const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
    const logger = opts.logger;

    const db = new Database(path.join(saveDir, 'model-jobs.db'));
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    // Batch credentials are cleared when a job turns terminal; make SQLite
    // overwrite the freed bytes so the key does not linger in unused pages.
    db.pragma('secure_delete = ON');

    // SECURITY: no target URL, no request headers, no request body in this
    // schema for RELAY jobs — auth material lives only in memory for the
    // lifetime of the upstream request. Only non-sensitive job metadata is
    // persisted.
    //
    // Server-side BATCH jobs are the deliberate exception: the provider job
    // outlives the browser tab (up to ~4 days), so the credential needed to
    // poll/cancel it must survive in `batch_credential` until the job is
    // terminal. That column is cleared the moment the job ends, is never
    // returned by the HTTP API, and never logged. This is the same trust level
    // as the app's own risuai.db, which already holds provider keys.
    //
    // `kind`: 'main' = a chat generation. Its journal decodes to a chat message,
    // so it participates in boot recovery and the per-chat single-job guard.
    // 'aux' = a pipeline side request (translate / memory summarization / …).
    // Excluded from chat recovery lists and the per-chat guard: its journal
    // is for the calling pipeline, not a chat message.
    db.exec(`
        CREATE TABLE IF NOT EXISTS model_jobs (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            generation_id TEXT,
            adapter_kind TEXT,
            model TEXT,
            model_label TEXT,
            target_origin TEXT,
            kind TEXT NOT NULL DEFAULT 'main',
            streaming INTEGER NOT NULL DEFAULT 0,
            escape_output INTEGER,
            decoupled_streaming INTEGER,
            is_continue INTEGER,
            input_tokens INTEGER,
            output_tokens INTEGER,
            max_context INTEGER,
            status TEXT NOT NULL,
            upstream_status INTEGER,
            content_type TEXT,
            error TEXT,
            created_at INTEGER NOT NULL,
            ended_at INTEGER,
            bytes INTEGER NOT NULL DEFAULT 0,
            claimed INTEGER NOT NULL DEFAULT 0,
            job_type TEXT NOT NULL DEFAULT 'relay',
            batch_provider TEXT,
            batch_state TEXT,
            batch_message TEXT,
            batch_meta TEXT,
            batch_credential TEXT,
            batch_cancel_requested_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_model_jobs_chat ON model_jobs(chat_id, status);
    `);
    // Batch-job columns (feature-branch builds only; never shipped): add in
    // place. Errors mean the column already exists.
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN job_type TEXT NOT NULL DEFAULT 'relay'`);
    } catch { /* column already present */ }
    for (const column of [
        'batch_provider TEXT',
        'batch_state TEXT',
        'batch_message TEXT',
        'batch_meta TEXT',
        'batch_credential TEXT',
        'batch_cancel_requested_at INTEGER',
    ]) {
        try {
            db.exec(`ALTER TABLE model_jobs ADD COLUMN ${column}`);
        } catch { /* column already present */ }
    }
    // Pre-`kind` databases (feature-branch builds only; never shipped): add the
    // column in place. Errors mean it already exists.
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'main'`);
    } catch { /* column already present */ }
    // Added for request-log parity on recovered jobs. `target_origin` is
    // origin+pathname ONLY — the query string is dropped because that is where
    // Gemini and query-auth profiles carry the API key, so the SECURITY rule
    // above (no credentials at rest) still holds.
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN model TEXT`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN target_origin TEXT`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN model_label TEXT`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN input_tokens INTEGER`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN output_tokens INTEGER`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN max_context INTEGER`);
    } catch { /* column already present */ }
    // Snapshot client post-processing and continuation facts for recovery.
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN escape_output INTEGER`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN decoupled_streaming INTEGER`);
    } catch { /* column already present */ }
    try {
        db.exec(`ALTER TABLE model_jobs ADD COLUMN is_continue INTEGER`);
    } catch { /* column already present */ }
    // Earlier batch-capable builds made these two columns NOT NULL and used
    // false for an omitted flag. Keep accepting jobs against those databases;
    // on the upstream schema an omitted flag must remain unknown, not false.
    const requiredFlags = new Set(db.pragma('table_info(model_jobs)').filter((column) => column.notnull).map((column) => column.name));
    function storedFlag(value, column) {
        return typeof value === 'boolean' ? Number(value) : (requiredFlags.has(column) ? 0 : null);
    }

    // Resumable sends: one tombstone per chat marking "a send was started here
    // and has not concluded". Holds NO pipeline state — the send's durable
    // ingredients live elsewhere (user message in chat data, hypa partials in
    // hypaV3Data, the main response in the job journal). A returning client
    // lists these, applies its idempotency checks, and re-runs the send when
    // the response truly never made it. See the design note §C.
    db.exec(`
        CREATE TABLE IF NOT EXISTS pending_sends (
            chat_id TEXT PRIMARY KEY,
            generation_id TEXT,
            created_at INTEGER NOT NULL
        );
    `);

    const stmtInsert = db.prepare(`
        INSERT INTO model_jobs (id, chat_id, generation_id, adapter_kind, model, model_label, target_origin, kind, streaming, escape_output, decoupled_streaming, is_continue, input_tokens, output_tokens, max_context, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `);
    const stmtInsertBatch = db.prepare(`
        INSERT INTO model_jobs (
            id, chat_id, generation_id, adapter_kind, model, model_label, target_origin,
            kind, streaming, input_tokens, output_tokens, max_context, escape_output, is_continue, status, created_at,
            job_type, batch_provider, batch_state, batch_message, batch_meta, batch_credential,
            batch_cancel_requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'running', ?, 'batch', ?, ?, ?, ?, ?, ?)
    `);
    const stmtGet = db.prepare(`SELECT * FROM model_jobs WHERE id = ?`);
    const stmtRunningForChat = db.prepare(`SELECT id, generation_id FROM model_jobs WHERE chat_id = ? AND status = 'running' AND kind = 'main' LIMIT 1`);
    const stmtAuxBatchForGeneration = db.prepare(`SELECT id, generation_id FROM model_jobs WHERE chat_id = ? AND generation_id = ? AND kind = 'aux' AND job_type = 'batch' LIMIT 1`);
    const stmtSetUpstream = db.prepare(`UPDATE model_jobs SET upstream_status = ?, content_type = ? WHERE id = ?`);
    const stmtFinalize = db.prepare(`UPDATE model_jobs SET status = ?, error = ?, ended_at = ?, bytes = ? WHERE id = ?`);
    // The whole terminal transition is ONE statement: status, meta (final
    // logs/ref) and the credential wipe commit together, so a crash can never
    // leave a terminal row that still holds the credential. `status =
    // 'running'` makes it a compare-and-swap: exactly one finalizer wins.
    const stmtFinalizeBatch = db.prepare(`
        UPDATE model_jobs
        SET status = ?, error = ?, ended_at = ?, bytes = ?, upstream_status = ?, content_type = ?,
            batch_state = ?, batch_message = ?, claimed = ?,
            batch_meta = COALESCE(?, batch_meta), batch_credential = NULL
        WHERE id = ? AND status = 'running'
    `);
    const stmtSetBatchState = db.prepare(`UPDATE model_jobs SET batch_state = ?, batch_message = ? WHERE id = ?`);
    const stmtSetBatchMeta = db.prepare(`UPDATE model_jobs SET batch_meta = ? WHERE id = ?`);
    const stmtSetBatchCancel = db.prepare(`UPDATE model_jobs SET batch_cancel_requested_at = COALESCE(batch_cancel_requested_at, ?) WHERE id = ?`);
    // A requires_action journal is an intermediate tool step, not a final chat
    // answer: it must not keep a chat's archive guard alive or crowd out
    // recoverable finals during retention.
    const toolActionSql = `(job_type = 'batch' AND batch_provider = '${VERTEX_DEFERRED}' AND batch_meta IS NOT NULL
        AND CASE WHEN json_valid(batch_meta) THEN json_extract(batch_meta, '$.tool.action') IS NOT NULL ELSE 0 END)`;
    // Claiming a Deferred tool action authorizes side effects, so the CAS must
    // also refuse a row that Stop/cancel closed after the client's GET. The
    // predicate lives in the same statement so cancel cannot interleave. Normal
    // final-answer claims keep their original cleanup behavior.
    const stmtClaim = db.prepare(`UPDATE model_jobs SET claimed = 1
        WHERE id = ? AND claimed = 0
            AND (NOT ${toolActionSql} OR (status = 'done' AND batch_cancel_requested_at IS NULL))`);
    const stmtDelete = db.prepare(`DELETE FROM model_jobs WHERE id = ?`);
    // Recovery views are MAIN-only: an aux journal is not a chat message, so
    // recovering it would insert garbage into a chat (the failure mode the
    // Gemini-cache fetch split fixed — see the design note §8-2).
    const stmtListActive = db.prepare(`SELECT * FROM model_jobs WHERE status = 'running' AND kind = 'main' ORDER BY created_at DESC`);
    // Batch jobs resume after a restart: the provider keeps running and the
    // credential is stored for exactly this reason.
    const stmtListActiveBatch = db.prepare(`SELECT * FROM model_jobs WHERE status = 'running' AND job_type = 'batch' ORDER BY created_at ASC`);
    // Oldest first: recovery appends each job's message to the chat in the order
    // returned, so newest-first would insert a later reply above an earlier one
    // when more than one unclaimed job piled up for the same chat.
    const stmtListUnclaimed = db.prepare(`
        SELECT * FROM model_jobs WHERE status IN ('done', 'failed') AND claimed = 0 AND kind = 'main' ORDER BY created_at ASC
    `);
    // Relay jobs cannot be resumed after a process restart (their upstream
    // socket is gone); batch jobs are deliberately spared because the provider
    // job is still alive and resumeBatchJobs() reattaches to it.
    const stmtMarkRunningFailed = db.prepare(`
        UPDATE model_jobs SET status = 'failed', error = ?, ended_at = ?
        WHERE status = 'running' AND (job_type IS NULL OR job_type != 'batch')
    `);
    // Rotation candidates: terminal jobs beyond the retention cap. Keep order
    // is unclaimed-MAIN-first then newest, so OFFSET skips the keepers and
    // returns the eviction set — aux jobs, claimed jobs and the oldest go
    // first. (An unclaimed aux job — client died mid-request — is worthless:
    // nothing ever recovers it, so it must not crowd out unrecovered mains.)
    // An aborted job is never recovered either (the client recovers 'done'
    // and reports 'failed'; the user stopped it), so it gets no priority.
    const stmtTerminalOverflow = db.prepare(`
        SELECT id FROM model_jobs WHERE status IN ('done', 'failed', 'aborted')
        ORDER BY (CASE WHEN claimed = 0 AND kind = 'main' AND status != 'aborted' AND NOT ${toolActionSql} THEN 0 ELSE 1 END) ASC, ended_at DESC
        LIMIT -1 OFFSET ?
    `);
    // Age expiry only spares unclaimed MAIN rows — a response no client has
    // recovered yet (e.g. offline for a week) is kept until the overflow cap
    // evicts it. Claimed rows, aux jobs and aborted jobs expire by age.
    const stmtTerminalExpired = db.prepare(`
        SELECT id FROM model_jobs WHERE status IN ('done', 'failed', 'aborted')
            AND (claimed = 1 OR kind = 'aux' OR status = 'aborted' OR ${toolActionSql}) AND ended_at < ?
    `);
    const stmtPendingUpsert = db.prepare(`
        INSERT INTO pending_sends (chat_id, generation_id, created_at) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET generation_id = excluded.generation_id, created_at = excluded.created_at
    `);
    const stmtDeferredMainForGeneration = db.prepare(`SELECT 1 FROM model_jobs
        WHERE chat_id = ? AND generation_id = ? AND kind = 'main' AND job_type = 'batch' AND batch_provider = ?
        LIMIT 1`);
    // Keep in sync with the active and unclaimed lists. Only main jobs
    // can be recovered into a chat.
    const stmtPendingForArchive = db.prepare(`
        SELECT 1 FROM pending_sends WHERE chat_id = ?
        UNION ALL
        SELECT 1 FROM model_jobs WHERE chat_id = ? AND kind = 'main'
            AND (status = 'running' OR (status IN ('done', 'failed') AND claimed = 0 AND NOT ${toolActionSql}))
        LIMIT 1
    `);
    const stmtPendingDelete = db.prepare(`DELETE FROM pending_sends WHERE chat_id = ?`);
    const stmtPendingList = db.prepare(`SELECT * FROM pending_sends ORDER BY created_at ASC`);
    // A pending send this old is noise (the one-shot resume window has long
    // passed); swept by the same out-of-band cleanup timer as terminal jobs.
    const stmtPendingExpired = db.prepare(`DELETE FROM pending_sends WHERE created_at < ?`);
    const PENDING_SEND_MAX_AGE_MS = 48 * 60 * 60 * 1000;

    // In-memory state for running jobs: abort controller + live byte counter
    // (the DB `bytes` column is only finalized at job end) + a notify list of
    // waiting tail readers. Keyed by job id.
    const activeJobs = new Map();
    // Running server-side batch jobs. Unlike relay jobs these survive a
    // restart (resumeBatchJobs re-creates the runner from the stored row) and
    // are never aborted locally: `cancelRequested` only asks the provider to
    // stop, and the poll loop keeps running until it confirms.
    const activeBatchRunners = new Map();
    // Set by close() so an in-flight poll loop stops before it touches the
    // closed SQLite handle (tests/dev hot-reload close stores mid-batch).
    let closed = false;

    // Wake every tail reader waiting on this job (new journal bytes, or the
    // job went terminal). Same-process signaling — no polling on the hot path.
    function notifyJobWaiters(job) {
        const waiters = job.waiters;
        job.waiters = [];
        for (const wake of waiters) wake();
    }

    // Resolves when the job emits (write/terminal) or after a fallback timeout.
    // If the job is already gone (terminal), resolves immediately.
    function waitForJobEvent(jobId, timeoutMs = MODEL_JOB_TAIL_FALLBACK_MS) {
        const job = activeJobs.get(jobId);
        if (!job) return Promise.resolve();
        return new Promise((resolve) => {
            const wake = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                const idx = job.waiters.indexOf(wake);
                if (idx !== -1) job.waiters.splice(idx, 1);
                resolve();
            }, timeoutMs);
            job.waiters.push(wake);
            // The job may have gone terminal between the get() above and the
            // push — its final notify would have missed us, so re-check.
            if (!activeJobs.has(jobId)) notifyJobWaiters(job);
        });
    }

    function journalPath(jobId) {
        return path.join(journalDir, `${jobId}.journal`);
    }

    function rowToJson(row, active) {
        let batchMeta;
        if (row.job_type === 'batch' && typeof row.batch_meta === 'string') {
            try {
                batchMeta = JSON.parse(row.batch_meta);
            } catch {
                batchMeta = undefined;
            }
        }
        return {
            id: row.id,
            chatId: row.chat_id,
            generationId: row.generation_id,
            adapterKind: row.adapter_kind,
            model: row.model ?? undefined,
            modelLabel: row.model_label ?? undefined,
            targetOrigin: row.target_origin ?? undefined,
            kind: row.kind,
            streaming: !!row.streaming,
            escapeOutput: row.escape_output == null ? undefined : !!row.escape_output,
            decoupledStreaming: row.decoupled_streaming == null ? undefined : !!row.decoupled_streaming,
            isContinue: row.is_continue == null ? undefined : !!row.is_continue,
            status: row.status,
            upstreamStatus: row.upstream_status,
            contentType: row.content_type,
            error: row.error ?? undefined,
            createdAt: row.created_at,
            endedAt: row.ended_at ?? undefined,
            bytes: active ? active.bytesWritten : row.bytes,
            inputTokens: row.input_tokens ?? undefined,
            outputTokens: row.output_tokens ?? undefined,
            maxContext: row.max_context ?? undefined,
            claimed: !!row.claimed,
            jobType: row.job_type ?? 'relay',
            batchProvider: row.batch_provider ?? undefined,
            batchState: row.batch_state ?? undefined,
            batchMessage: row.batch_message ?? undefined,
            batchCancelRequested: row.batch_cancel_requested_at != null,
            batchDeadlineAt: batchMeta?.deadlineAt,
            extractJson: row.batch_provider === VERTEX_DEFERRED && row.kind === 'main' ? batchMeta?.extractJson : undefined,
            requiresAction: row.batch_provider === VERTEX_DEFERRED && batchMeta?.tool?.action !== undefined ? true : undefined,
            // Log summaries are non-secret: submit carries the provider's
            // acknowledgement/status, result carries only the URL/status the
            // answer was read from (the body lives in the journal).
            batchSubmit: batchMeta?.log?.submit,
            batchResult: batchMeta?.log?.result,
        };
    }

    function getJob(jobId) {
        const row = stmtGet.get(jobId);
        if (!row) return null;
        return rowToJson(row, activeJobs.get(jobId));
    }

    // Only the two recovery views exist — there is no list-all (no client needs
    // it, and it would enumerate every retained job).
    function listJobs(filter) {
        if (filter !== 'active' && filter !== 'unclaimed') {
            return null;
        }
        const rows = filter === 'active' ? stmtListActive.all() : stmtListUnclaimed.all();
        return rows.map((row) => rowToJson(row, activeJobs.get(row.id)));
    }

    function deleteJobFiles(jobId) {
        try { fs.unlinkSync(journalPath(jobId)); } catch { /* already gone */ }
    }

    function cleanupTerminalJobs() {
        const expired = stmtTerminalExpired.all(Date.now() - MODEL_JOB_MAX_RETAINED_AGE_MS);
        const overflow = stmtTerminalOverflow.all(MODEL_JOB_MAX_RETAINED_TERMINAL);
        const ids = new Set([...expired, ...overflow].map((r) => r.id));
        for (const id of ids) {
            stmtDelete.run(id);
            deleteJobFiles(id);
        }
        stmtPendingExpired.run(Date.now() - PENDING_SEND_MAX_AGE_MS);
    }

    // --- pending sends ------------------------------------------------------

    function registerPendingSend(arg) {
        const chatId = typeof arg?.chatId === 'string' ? arg.chatId : '';
        if (!chatId) return { error: 'chatId is required', httpStatus: 400 };
        const generationId = typeof arg.generationId === 'string' ? arg.generationId : null;
        // A main Deferred job for this exact generation already owns the send.
        // A late register (e.g. a raced retry from another tab) must not
        // recreate the tombstone that the main submit cleared.
        if (generationId && stmtDeferredMainForGeneration.get(chatId, generationId, VERTEX_DEFERRED)) {
            return { success: true };
        }
        stmtPendingUpsert.run(
            chatId,
            generationId,
            Date.now()
        );
        return { success: true };
    }

    function clearPendingSend(chatId) {
        stmtPendingDelete.run(chatId);
        return { success: true };
    }

    // Atomic take: delete-and-report in one statement, so among concurrent
    // claimers exactly one sees claimed=true — the cross-device at-most-once
    // guarantee for resuming an interrupted send.
    function claimPendingSend(chatId) {
        const info = stmtPendingDelete.run(chatId);
        return { claimed: info.changes > 0 };
    }

    function listPendingSends() {
        return stmtPendingList.all().map((row) => ({
            chatId: row.chat_id,
            generationId: row.generation_id,
            createdAt: row.created_at,
        }));
    }

    // Server restart: upstream connections cannot be resumed, so any job that
    // was 'running' when the process died is failed on boot. (Auth headers
    // were memory-only by design, so a restart also loses them — correct.)
    function markRunningJobsFailed(reason = 'server restart') {
        stmtMarkRunningFailed.run(reason, Date.now());
    }

    // Upstream consume loop. Journal writes go through a buffered write stream
    // so upstream reads are not serialized on disk latency; `bytesWritten`
    // counts bytes handed to the stream (readers read the FILE and stop at its
    // real EOF, so the counter is display-only). Status flips to terminal only
    // AFTER end() has fully flushed and closed the file — readers that observe
    // a terminal status at EOF know the file is complete (they still do one
    // more read pass, see stream()).
    async function runJob(job, arg) {
        const ws = fs.createWriteStream(journalPath(job.id), { flags: 'a' });
        let writeError = null;
        ws.on('error', (err) => { writeError = writeError || err; });
        let error = null;
        try {
            const upstream = await requestUpstreamStream(arg.targetUrl, {
                method: arg.method,
                headers: arg.headers,
                bodyBuffer: arg.bodyBuffer,
                timeoutMs: arg.timeoutMs,
                signal: job.controller.signal
            });
            const contentType = upstream.headers['content-type'] || null;
            stmtSetUpstream.run(upstream.status, contentType, job.id);
            for await (const chunk of upstream.body) {
                if (job.controller.signal.aborted) break;
                if (!chunk || chunk.length === 0) continue;
                if (writeError) throw writeError;
                const ok = ws.write(chunk);
                job.bytesWritten += chunk.length;
                notifyJobWaiters(job);
                if (!ok) await once(ws, 'drain');
            }
            if (writeError) throw writeError;
            if (job.controller.signal.aborted) {
                const abortError = new Error('Model job aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }
        } catch (err) {
            error = err;
        } finally {
            // Flush + close before flipping status terminal; resolve even if
            // the stream already errored/destroyed (end() still calls back).
            await new Promise((resolve) => ws.end(resolve));
            if (!error && writeError) error = writeError;
            const status = !error ? 'done'
                : (error.name === 'AbortError' || job.controller.signal.aborted) ? 'aborted'
                : 'failed';
            const message = status === 'failed' ? String(error?.message || error) : null;
            stmtFinalize.run(status, message, Date.now(), job.bytesWritten, job.id);
            activeJobs.delete(job.id);
            notifyJobWaiters(job);
        }
    }

    // Create a job and fire the upstream request immediately. `arg.headers`
    // (which carry the provider auth) are consumed here and never persisted.
    // Returns { jobId } or throws { httpStatus, message } style errors are
    // left to the route layer — this returns { error, status } instead.
    function createJob(arg) {
        const targetUrl = typeof arg.targetUrl === 'string' ? arg.targetUrl.trim() : '';
        let parsedTarget;
        try {
            parsedTarget = new URL(targetUrl);
        } catch {
            return { error: 'Invalid target URL', httpStatus: 400 };
        }
        if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
            return { error: 'Invalid target URL', httpStatus: 400 };
        }
        // A deferred header on the ordinary relay is always a stale-client
        // misroute. 409 with no jobId/generationId makes the old makeJobFetch
        // treat it as a busy conflict and fail closed instead of falling back
        // to a direct provider request.  The new client can use the code and
        // the actionable error to distinguish this from a real busy chat.
        if (isDeferredRelayRequest(parsedTarget, arg.headers)) {
            return {
                error: VERTEX_DEFERRED_RELAY_REJECTION,
                httpStatus: 409,
                code: 'deferred_misroute',
                retryable: false,
            };
        }
        const chatId = typeof arg.chatId === 'string' ? arg.chatId : '';
        if (!chatId) {
            return { error: 'chatId is required', httpStatus: 400 };
        }
        // LLM generation requests are always POST with an optional pre-serialized
        // string body (jobFetch stringifies before sending) — reject anything else.
        const method = typeof arg.method === 'string' ? arg.method.toUpperCase() : 'POST';
        if (method !== 'POST') {
            return { error: 'Invalid method', httpStatus: 400 };
        }
        if (arg.body !== undefined && arg.body !== null && typeof arg.body !== 'string') {
            return { error: 'Body must be a string', httpStatus: 400 };
        }
        const kind = arg.kind === 'aux' ? 'aux' : 'main';
        // Per-chat single-job guard — one active generation per chat, enforced
        // server-side at creation time (design §3 "중단"). Main jobs only: aux
        // side requests share the send's chat but are not generations.
        if (kind === 'main') {
            const running = stmtRunningForChat.get(chatId);
            if (running) {
                // jobId + generationId let the client tell "my own job from a
                // retried send — reattach" apart from a real conflict.
                return { error: 'A job is already running for this chat', httpStatus: 409, jobId: running.id, generationId: running.generation_id };
            }
        }

        let bodyBuffer;
        if (typeof arg.body === 'string') {
            bodyBuffer = Buffer.from(arg.body, 'utf-8');
        }

        const jobId = nodeCrypto.randomUUID();
        const job = {
            id: jobId,
            controller: new AbortController(),
            bytesWritten: 0,
            waiters: []
        };
        stmtInsert.run(
            jobId,
            chatId,
            typeof arg.generationId === 'string' ? arg.generationId : null,
            typeof arg.adapterKind === 'string' ? arg.adapterKind : null,
            typeof arg.model === 'string' ? arg.model.slice(0, 128) : null,
            typeof arg.modelLabel === 'string' ? arg.modelLabel.slice(0, 128) : null,
            parsedTarget.origin + parsedTarget.pathname,
            kind,
            arg.streaming ? 1 : 0,
            storedFlag(arg.escapeOutput, 'escape_output'),
            storedFlag(arg.decoupledStreaming, 'decoupled_streaming'),
            storedFlag(arg.isContinue, 'is_continue'),
            Number.isFinite(arg.inputTokens) ? Math.max(0, Math.round(arg.inputTokens)) : null,
            Number.isFinite(arg.outputTokens) ? Math.max(0, Math.round(arg.outputTokens)) : null,
            Number.isFinite(arg.maxContext) ? Math.max(0, Math.round(arg.maxContext)) : null,
            Date.now()
        );
        activeJobs.set(jobId, job);
        // Touch the journal synchronously so a stream reader attaching right
        // after the POST returns never races the async open in runJob().
        fs.closeSync(fs.openSync(journalPath(jobId), 'w'));

        const runPromise = runJob(job, {
            targetUrl,
            method,
            headers: normalizeUpstreamHeaders(arg.headers),
            bodyBuffer,
            timeoutMs: normalizeTimeoutMs(Number(arg.timeoutMs))
        }).catch((err) => {
            // runJob finalizes its own errors; this only guards the guard.
            if (opts.logger) opts.logger.error('[model-jobs] runJob crashed', err);
        });
        return { jobId, runPromise };
    }

    // --- server-side batch jobs ---------------------------------------------

    function readBatchMeta(row) {
        if (!row || typeof row.batch_meta !== 'string') return {};
        try {
            const parsed = JSON.parse(row.batch_meta);
            return isRecord(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }

    function writeBatchMeta(jobId, meta) {
        stmtSetBatchMeta.run(JSON.stringify(meta), jobId);
    }

    function setBatchState(jobId, state, message) {
        stmtSetBatchState.run(state, message ?? null, jobId);
    }

    function createBatchAdapter(row, meta, credential, submitPayload, continuation) {
        if (row.batch_provider === 'anthropic') {
            return createAnthropicBatchAdapter({
                batchUrl: meta.batchUrl,
                headers: credential?.headers,
                body: submitPayload?.body,
                customId: meta.customId,
                fetchImpl,
                now,
            });
        }
        if (row.batch_provider === 'vertex-gemini' || row.batch_provider === VERTEX_DEFERRED) {
            if (typeof credential?.serviceAccountJson !== 'string') {
                throw new Error('Vertex batch credential is missing');
            }
            const tokenProvider = createGoogleTokenProvider({
                serviceAccountJson: credential.serviceAccountJson,
                fetchImpl,
                now,
                rejectRedirects: row.batch_provider === VERTEX_DEFERRED,
            });
            if (row.batch_provider === VERTEX_DEFERRED) {
                let headers;
                if (!submitPayload) {
                    if (typeof meta.customId !== 'string' || !CUSTOM_ID_RE.test(meta.customId)) {
                        throw new Error('Invalid batch custom id');
                    }
                    headers = validateDeferredResume(row, meta, credential);
                } else {
                    headers = normalizeUserHeaders(credential.headers);
                }
                return createVertexDeferredAdapter({
                    jobsUrl: meta.jobsUrl,
                    headers,
                    body: submitPayload?.body,
                    tool: meta.tool,
                    previousInteractionId: continuation?.interactionId,
                    initialPollMs: opts.batchPollMs !== undefined ? batchPollMs : undefined,
                    retryDelayMs: opts.deferredRetryDelayMs,
                    maxAttempts: opts.deferredMaxAttempts,
                    ...tokenProvider,
                    fetchImpl,
                    now,
                });
            }
            const headers = normalizeUserHeaders(credential.headers);
            if (!submitPayload) {
                const validated = validateVertexBatchMetadata(meta, row.adapter_kind, meta.customId, true,
                    Object.keys(headers).length > 0);
                // Older rows may predate target_origin. When recorded, it
                // must agree with the endpoint selected at submission.
                if (row.target_origin != null && row.target_origin !== validated.targetOrigin) {
                    throw new Error('Vertex batch jobs URL does not match the stored target');
                }
                if (!isValidVertexJobName(meta.ref?.jobName)) {
                    throw new Error('Invalid stored Vertex batch job name');
                }
                meta = { ...meta, ...validated.meta };
            }
            return createVertexBatchAdapter({
                jobsUrl: meta.jobsUrl,
                apiRoot: meta.apiRoot,
                modelPath: meta.modelPath,
                output: meta.output,
                headers,
                body: submitPayload?.body,
                customId: meta.customId,
                getToken: tokenProvider.getToken,
                invalidateToken: tokenProvider.invalidate,
                fetchImpl,
                now,
            });
        }
        throw new Error(`Unsupported batch provider '${String(row.batch_provider)}'`);
    }

    function finalizeBatch(jobId, status, error, options = {}) {
        if (closed) return false;
        const row = stmtGet.get(jobId);
        if (!row || row.status !== 'running') return false;
        // A copy: if this UPDATE throws, the caller's retry (e.g. the crash
        // handler finalizing as failed) must not inherit this attempt's log.
        const meta = { ...(options.meta ?? readBatchMeta(row)) };
        if (options.resultLog) {
            meta.log = { ...(meta.log ?? {}), result: options.resultLog };
        }
        const batchState = status === 'done' ? 'done' : status === 'aborted' ? 'canceled' : 'failed';
        const batchMessage = status === 'done'
            ? 'Batch completed'
            : (error || (status === 'aborted' ? 'Batch canceled' : 'Batch failed'));
        // The credential is only needed while the provider job can still be
        // polled/cancelled, so the terminal UPDATE clears it (the row's
        // journal is deleted at rotation time as before).
        const info = stmtFinalizeBatch.run(
            status,
            error ?? null,
            now(),
            options.bytes ?? row.bytes ?? 0,
            options.upstreamStatus ?? row.upstream_status,
            options.contentType ?? row.content_type,
            batchState,
            batchMessage,
            options.claimed === true ? 1 : (row.claimed ? 1 : 0),
            meta.ref || meta.log ? JSON.stringify(meta) : null,
            jobId,
        );
        activeBatchRunners.delete(jobId);
        if (info.changes === 0) return false;
        // secure_delete zeroes the page in the main DB, but the previous
        // credential bytes can still sit in a WAL frame. Checkpoint+truncate
        // once, after the terminal UPDATE committed (batches are rare).
        if (row.batch_credential != null) {
            try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* busy */ }
        }
        return true;
    }

    // Bound a whole provider step, including any OAuth exchange and response
    // bodies. Only poll and result reads are interruptible by Stop: aborting
    // submit could lose the provider id needed to send the cancel.
    async function batchStep(invoke, { runner, deadlineAt, timeoutMs = batchStepTimeoutMs } = {}) {
        const remaining = deadlineAt == null ? Infinity : deadlineAt - now();
        if (remaining <= 0) throw BATCH_STEP_DEADLINE;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, batchClose.signal]);
        if (runner) runner.wake = controller;
        const timer = setTimeout(() => {
            controller.abort(remaining <= timeoutMs
                ? BATCH_STEP_DEADLINE
                : new BatchRequestError('Batch provider request timed out', { transient: true }));
        }, Math.min(remaining, timeoutMs));
        timer.unref();
        try {
            return await invoke(signal);
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            throw error;
        } finally {
            clearTimeout(timer);
            if (runner?.wake === controller) runner.wake = undefined;
        }
    }

    // The next poll delay can be cut short by Stop, close, or the deadline.
    // A wake between steps skips exactly one sleep rather than being lost.
    async function sleepRunner(runner, deadlineAt, delayMs = batchPollMs) {
        if (closed) return;
        if (runner.wakePending) {
            runner.wakePending = false;
            return;
        }
        const delay = Math.min(delayMs, deadlineAt - now());
        if (delay <= 0) return;
        const controller = new AbortController();
        runner.wake = controller;
        try {
            await sleep(delay, undefined, { signal: controller.signal, ref: false });
        } catch (error) {
            if (error?.name !== 'AbortError') throw error;
        } finally {
            if (runner.wake === controller) runner.wake = undefined;
        }
    }

    function wakeRunner(runner) {
        if (runner.wake) runner.wake.abort(BATCH_STEP_WAKE);
        else runner.wakePending = true;
    }

    function recordSubmission(jobId, meta, submitted) {
        meta.ref = submitted.ref;
        // The last poll of an earlier, exhausted interaction is not a result
        // for its replacement. Persist the new reference before polling it.
        meta.log = { submit: { ...submitted.log, success: !submitted.retry } };
        if (!closed) writeBatchMeta(jobId, meta);
    }

    async function runBatchLoop(jobId, meta, adapter, runner, retry) {
        // Poll and result-read failures have separate windows. Sharing one
        // counter let a successful poll on the next tick erase a result-read
        // failure, so a permanently failing GCS/results read retried until the
        // provider timeout (24 h–96 h) instead of 10 minutes.
        let pollTransientSince = null;
        let readTransientSince = null;

        const recordPollTransient = () => {
            if (pollTransientSince == null) pollTransientSince = now();
            return now() - pollTransientSince <= MODEL_BATCH_TRANSIENT_WINDOW_MS;
        };
        const failAfterPollTransient = (jobIdForError, message, resultLog) => {
            if (recordPollTransient()) return true;
            finalizeBatch(
                jobIdForError,
                runner.cancelRequested ? 'aborted' : 'failed',
                runner.cancelRequested ? 'Batch canceled' : message,
                { meta, resultLog },
            );
            return false;
        };
        const recordReadTransient = () => {
            if (readTransientSince == null) readTransientSince = now();
            return now() - readTransientSince <= MODEL_BATCH_TRANSIENT_WINDOW_MS;
        };

        try {
            while (true) {
                if (closed) return;
                const row = stmtGet.get(jobId);
                if (!row || row.status !== 'running') return;
                const deadlineAt = row.created_at + normalizeBatchTimeoutMs(row.batch_provider, meta.timeoutMs);
                if (row.batch_cancel_requested_at != null) {
                    runner.cancelRequested = true;
                    if (runner.cancelRequestedAt == null) {
                        runner.cancelRequestedAt = row.batch_cancel_requested_at;
                    }
                }
                if (retry) {
                    // Either the POST was rejected or the old interaction is
                    // already terminal. There is nothing to cancel while waiting.
                    if (!runner.cancelRequested) {
                        setBatchState(jobId, 'running', retry.message);
                        await sleepRunner(runner, deadlineAt, retry.delayMs);
                    }
                    if (closed) return;
                    const latest = stmtGet.get(jobId);
                    if (!latest || latest.status !== 'running') return;
                    const canceled = runner.cancelRequested || latest.batch_cancel_requested_at != null;
                    if (canceled || now() >= deadlineAt) {
                        finalizeBatch(jobId, canceled ? 'aborted' : 'failed', canceled ? 'Batch canceled' : adapter.timeoutMessage,
                            { meta, resultLog: meta.log?.last });
                        return;
                    }
                    let submitted;
                    try {
                        // Like the initial POST, let an in-flight create return
                        // its ID so Stop can cancel the correct interaction.
                        submitted = await batchStep((signal) => adapter.submit(signal), { deadlineAt, timeoutMs: batchSubmitTimeoutMs });
                    } catch (error) {
                        if (closed) return;
                        const message = error === BATCH_STEP_DEADLINE ? adapter.timeoutMessage
                            : error instanceof Error ? error.message : String(error);
                        if (error?.log) meta.log = { submit: { ...error.log, success: false, error: message } };
                        finalizeBatch(jobId, runner.cancelRequested ? 'aborted' : 'failed',
                            runner.cancelRequested ? 'Batch canceled' : message, { meta, resultLog: error?.log });
                        return;
                    }
                    if (closed) return;
                    recordSubmission(jobId, meta, submitted);
                    retry = submitted.retry;
                    continue;
                }
                const cancel = (signal) => adapter.cancel(meta.ref, signal);
                const canCancel = !runner.cancelDelivered && (runner.cancelRetryAt == null || now() >= runner.cancelRetryAt);
                if (now() >= deadlineAt) {
                    if (canCancel) {
                        try { await batchStep(cancel); } catch { /* best effort */ }
                    }
                    finalizeBatch(
                        jobId,
                        runner.cancelRequested ? 'aborted' : 'failed',
                        runner.cancelRequested ? 'Batch canceled' : adapter.timeoutMessage,
                        { meta, resultLog: meta.log?.last },
                    );
                    return;
                }
                if (runner.cancelRequested && canCancel) {
                    let canceled;
                    try {
                        canceled = await batchStep(cancel, { deadlineAt });
                        runner.cancelDelivered = true;
                    } catch (error) {
                        if (error === BATCH_STEP_DEADLINE) continue;
                        // A transient failure is retried on the next tick; a
                        // definitive one (403, gone) will never succeed, so stop
                        // retrying it — the loop still waits for the provider's
                        // terminal state and discards the result.
                        if (!error?.transient) runner.cancelDelivered = true;
                        if (error?.retryAfterMs) runner.cancelRetryAt = now() + error.retryAfterMs;
                    }
                    if (closed) return;
                    if (canceled?.kind === 'canceled') {
                        finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: canceled.log });
                        return;
                    }
                    setBatchState(jobId, 'cancel-requested', 'Cancel requested; waiting for the provider');
                }

                let poll;
                try {
                    poll = await batchStep((signal) => adapter.poll(meta.ref, signal), { runner, deadlineAt });
                } catch (error) {
                    if (closed) return;
                    if (error === BATCH_STEP_WAKE || error === BATCH_STEP_DEADLINE) continue;
                    const message = error instanceof Error ? error.message : String(error);
                    if (error?.transient && failAfterPollTransient(jobId, message, error?.log)) {
                        await sleepRunner(runner, deadlineAt, adapter.pollDelayMs?.(error.retryAfterMs));
                        continue;
                    }
                    if (error?.transient) return;
                    finalizeBatch(
                        jobId,
                        runner.cancelRequested ? 'aborted' : 'failed',
                        runner.cancelRequested ? 'Batch canceled' : message,
                        { meta, resultLog: error?.log },
                    );
                    return;
                }
                if (closed) return;
                pollTransientSince = null;
                if (poll.log) {
                    // Kept in memory only: the finalize step persists it. A
                    // multi-day batch must not rewrite the row every poll tick.
                    meta.log = { ...(meta.log ?? {}), last: poll.log };
                }

                if (poll.kind === 'running' || poll.kind === 'queued') {
                    setBatchState(
                        jobId,
                        runner.cancelRequested ? 'cancel-requested' : (poll.kind === 'queued' ? 'queued' : 'running'),
                        runner.cancelRequested
                            ? 'Cancel requested; waiting for the provider'
                            // Deferred's normal badges use the client's locale.
                            : (poll.message ?? (adapter.provider === VERTEX_DEFERRED ? null : 'Batch running')),
                    );
                    await sleepRunner(runner, deadlineAt, adapter.pollDelayMs?.(poll.retryAfter));
                    continue;
                }

                if (poll.kind === 'failed') {
                    if (poll.retry && !runner.cancelRequested) {
                        retry = poll.retry;
                        continue;
                    }
                    finalizeBatch(
                        jobId,
                        runner.cancelRequested ? 'aborted' : 'failed',
                        runner.cancelRequested ? 'Batch canceled' : poll.message,
                        { meta, resultLog: poll.log },
                    );
                    return;
                }
                if (poll.kind === 'canceled') {
                    finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: poll.log });
                    return;
                }
                if (poll.kind !== 'succeeded') {
                    await sleepRunner(runner, deadlineAt);
                    continue;
                }

                // Stop wins over a race: a batch that completed after the user
                // pressed Stop is discarded (the documented default).
                if (runner.cancelRequested) {
                    finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: poll.log });
                    return;
                }

                let result;
                try {
                    result = await batchStep((signal) => adapter.readResult(meta.ref, poll.payload, signal), { runner, deadlineAt });
                } catch (error) {
                    if (closed) return;
                    if (runner.cancelRequested) {
                        // The poll already confirmed that the provider job is
                        // terminal; there is no remote work left to cancel.
                        finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: poll.log });
                        return;
                    }
                    if (error === BATCH_STEP_DEADLINE) continue;
                    const message = error instanceof Error ? error.message : String(error);
                    if (error?.transient && recordReadTransient()) {
                        await sleepRunner(runner, deadlineAt);
                        continue;
                    }
                    finalizeBatch(
                        jobId,
                        runner.cancelRequested ? 'aborted' : 'failed',
                        runner.cancelRequested ? 'Batch canceled' : message,
                        { meta, resultLog: error?.log },
                    );
                    return;
                }
                readTransientSince = null;

                // A cancel can arrive while the result download is in flight.
                // Check it (and the DB flag, for a cancel from another process)
                // before writing the answer or finalizing as done.
                if (closed) return;
                const latest = stmtGet.get(jobId);
                if (runner.cancelRequested || latest?.batch_cancel_requested_at != null) {
                    runner.cancelRequested = true;
                    finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: result.log });
                    return;
                }

                if (result.kind === 'success') {
                    const body = Buffer.from(result.body, 'utf-8');
                    fs.writeFileSync(journalPath(jobId), body);
                    if (meta.tool && result.action) meta.tool.action = result.action;
                    finalizeBatch(jobId, 'done', null, {
                        meta,
                        bytes: body.length,
                        upstreamStatus: 200,
                        contentType: 'application/json',
                        resultLog: result.log,
                    });
                    return;
                }
                if (result.kind === 'canceled') {
                    finalizeBatch(jobId, 'aborted', 'Batch canceled', { meta, resultLog: result.log });
                    return;
                }
                finalizeBatch(jobId, 'failed', result.message, { meta, resultLog: result.log });
                return;
            }
        } catch (error) {
            if (closed) return;
            finalizeBatch(
                jobId,
                runner.cancelRequested ? 'aborted' : 'failed',
                runner.cancelRequested
                    ? 'Batch canceled'
                    : (error instanceof Error ? error.message : String(error)),
                { meta },
            );
        } finally {
            // Also covers exits that do not finalize (row finalized or deleted
            // elsewhere), so a dead runner never swallows a later cancel.
            if (activeBatchRunners.get(jobId) === runner) activeBatchRunners.delete(jobId);
        }
    }

    function startBatchRunner(jobId, meta, adapter, cancelRequested, retry) {
        if (activeBatchRunners.has(jobId)) return;
        const runner = {
            cancelRequested: cancelRequested === true,
            cancelRequestedAt: cancelRequested === true ? now() : undefined,
            cancelDelivered: false,
            wake: undefined,
            wakePending: false,
        };
        activeBatchRunners.set(jobId, runner);
        void runBatchLoop(jobId, meta, adapter, runner, retry).catch((error) => {
            if (logger) logger.error('[model-jobs] batch runner crashed', error);
            // A throw here would be an unhandled rejection (process crash).
            try {
                finalizeBatch(
                    jobId,
                    runner.cancelRequested ? 'aborted' : 'failed',
                    runner.cancelRequested ? 'Batch canceled' : (error instanceof Error ? error.message : String(error)),
                    { meta },
                );
            } catch (finalizeError) {
                if (logger) logger.error('[model-jobs] batch finalize failed', finalizeError);
            }
        });
    }

    // Reserve the continuation and consume its previous action together. A
    // failed local insert rolls both back; a lost create response never can.
    const insertBatchJob = db.transaction((args, meta, continuation, chatId, model, kind, generationId) => {
        if (continuation) {
            const previousRow = stmtGet.get(continuation.jobId);
            let consumed;
            try {
                consumed = bindDeferredContinuation(previousRow, readBatchMeta(previousRow), meta, continuation,
                    chatId, model, kind, generationId);
            } catch {
                throw new BatchRequestError('Previous Gemini Deferred tool action is unavailable or does not match this continuation', { status: 409 });
            }
            writeBatchMeta(continuation.jobId, consumed);
        }
        stmtInsertBatch.run(...args);
    });

    // Validate, insert the row, submit to the provider and start the poll loop.
    // Return the first submission's acknowledgement synchronously. Polling and
    // retries of explicitly rate-limited Deferred requests run in the background.
    async function createBatchJob(arg) {
        const chatId = typeof arg.chatId === 'string' ? arg.chatId : '';
        if (!chatId) return invalidArg('chatId is required');
        const provider = arg.provider;
        if (provider !== 'anthropic' && provider !== 'vertex-gemini' && provider !== VERTEX_DEFERRED) {
            return invalidArg('Unsupported batch provider');
        }
        const kind = arg.kind === undefined ? 'main' : arg.kind;
        if (kind !== 'main' && kind !== 'aux') return invalidArg('Invalid batch job kind');
        if (provider !== VERTEX_DEFERRED && (arg.toolUse !== undefined || arg.previousJobId !== undefined)) {
            return invalidArg('Only Gemini Deferred supports tool jobs');
        }
        const generationId = typeof arg.generationId === 'string' ? arg.generationId : null;
        if (kind === 'aux') {
            if (provider !== VERTEX_DEFERRED) return invalidArg('Only Gemini Deferred supports auxiliary batch jobs');
            if (!generationId || !CUSTOM_ID_RE.test(generationId)) return invalidArg('Invalid auxiliary batch generation id');
        }
        if (kind === 'main' && arg.toolUse === true && (!generationId || !CUSTOM_ID_RE.test(generationId))) {
            return invalidArg('Invalid main tool batch generation id');
        }
        const customId = typeof arg.customId === 'string' ? arg.customId : '';
        if (!CUSTOM_ID_RE.test(customId)) return invalidArg('Invalid batch custom id');
        let validated;
        try {
            if (provider === 'anthropic') validated = validateAnthropicBatchPayload(arg, customId);
            else if (provider === 'vertex-gemini') validated = validateVertexBatchPayload(arg, customId);
            else validated = validateDeferredPayload(arg, kind);
        } catch (error) {
            return invalidArg(error instanceof Error ? error.message : String(error));
        }

        const existing = kind === 'main' ? stmtRunningForChat.get(chatId) : stmtAuxBatchForGeneration.get(chatId, generationId);
        if (existing) {
            return {
                error: kind === 'main' ? 'A job is already running for this chat' : 'A job already exists for this auxiliary generation',
                httpStatus: 409,
                jobId: existing.id,
                generationId: existing.generation_id,
            };
        }

        const jobId = nodeCrypto.randomUUID();
        const createdAt = now();
        const timeoutMs = normalizeBatchTimeoutMs(provider, Number(arg.timeoutMs));
        const meta = {
            provider,
            customId,
            timeoutMs,
            deadlineAt: createdAt + timeoutMs,
            ...validated.meta,
            log: {},
        };
        const credential = validated.credential;

        // Touch the journal before inserting the row. If the filesystem is
        // unusable, no job/credential must be left behind (which would hold
        // the per-chat guard forever).
        try {
            fs.closeSync(fs.openSync(journalPath(jobId), 'w'));
        } catch (error) {
            return {
                error: `Could not create the batch result file: ${error instanceof Error ? error.message : String(error)}`,
                httpStatus: 500,
            };
        }

        try {
            insertBatchJob.immediate([
                jobId,
                chatId,
                generationId,
                validated.adapterKind,
                typeof arg.model === 'string' ? arg.model.slice(0, 128) : null,
                typeof arg.modelLabel === 'string' ? arg.modelLabel.slice(0, 128) : null,
                validated.targetOrigin,
                kind,
                Number.isFinite(arg.inputTokens) ? Math.max(0, Math.round(arg.inputTokens)) : null,
                Number.isFinite(arg.outputTokens) ? Math.max(0, Math.round(arg.outputTokens)) : null,
                Number.isFinite(arg.maxContext) ? Math.max(0, Math.round(arg.maxContext)) : null,
                storedFlag(arg.escapeOutput, 'escape_output'),
                storedFlag(arg.isContinue, 'is_continue'),
                createdAt,
                provider,
                'submitted',
                'Batch submitted',
                JSON.stringify(meta),
                JSON.stringify(credential),
                null,
            ], meta, validated.continuation, chatId, arg.model, kind, generationId);
        } catch (error) {
            try { fs.unlinkSync(journalPath(jobId)); } catch { /* already gone */ }
            if (error instanceof BatchRequestError && error.status === 409) return { error: error.message, httpStatus: 409 };
            return {
                error: `Could not record the batch job: ${error instanceof Error ? error.message : String(error)}`,
                httpStatus: 500,
            };
        }

        // Once a durable main job exists, job recovery owns this send. Clearing
        // the resumable-send tombstone here is what prevents the 3-minute
        // auto-resend from starting a second billed batch after a cancel or a
        // toast-only failure.
        if (kind === 'main') stmtPendingDelete.run(chatId);

        const row = stmtGet.get(jobId);
        let adapter;
        try {
            adapter = createBatchAdapter(row, meta, credential, validated.submitPayload, validated.continuation);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            finalizeBatch(jobId, 'failed', message, { meta, claimed: true });
            return { error: message, httpStatus: 400, jobId };
        }

        let submitted;
        try {
            submitted = await batchStep((signal) => adapter.submit(signal), { timeoutMs: batchSubmitTimeoutMs });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const log = error?.log ? { ...error.log, success: false, error: message } : undefined;
            if (log) meta.log = { ...(meta.log ?? {}), submit: log };
            finalizeBatch(jobId, 'failed', message, { meta, claimed: true });
            return { error: message, httpStatus: 502, jobId, submit: log };
        }

        recordSubmission(jobId, meta, submitted);
        if (closed) {
            // The process is shutting down and the DB handle is gone. Report
            // the accepted provider job; the next boot cannot reattach it, so
            // it will be failed rather than silently blocking.
            return { jobId, submit: meta.log.submit };
        }
        // A cancel from another tab/device can land while submit() is in
        // flight. Preserve it instead of overwriting the state back to
        // 'submitted' and starting the runner as if nothing happened.
        const latest = stmtGet.get(jobId);
        const cancelRequested = latest?.batch_cancel_requested_at != null;
        setBatchState(
            jobId,
            cancelRequested ? 'cancel-requested' : 'submitted',
            cancelRequested ? 'Cancel requested; waiting for the provider' : 'Batch submitted',
        );
        // A rejected Deferred POST may be waiting for capacity. Return the
        // local job now so the client can observe and stop that wait.
        startBatchRunner(jobId, meta, adapter, cancelRequested, submitted.retry);
        return { jobId, submit: meta.log.submit };
    }

    // Stop asks the provider to cancel; the row (and the result) stay alive
    // until the provider confirms, so a refresh during cancellation can still
    // reattach and report the confirmed state.
    function cancelBatchJob(jobId) {
        const row = stmtGet.get(jobId);
        if (!row) return { error: 'Job not found', httpStatus: 404 };
        if (row.job_type !== 'batch') return { error: 'Not a batch job', httpStatus: 400 };
        if (row.status !== 'running') {
            // The live tool caller claims the action journal before execution.
            // Stop must still close an unconsumed action to any follow-up POST.
            const tool = row.batch_provider === VERTEX_DEFERRED ? readBatchMeta(row).tool : null;
            // The provider finished just before Stop arrived. Nobody has
            // collected the answer yet, so record the cancel on the row: every
            // observer (another tab's poller, boot recovery) then discards it
            // instead of slotting an answer the user stopped.
            if ((!row.claimed || (tool?.action && !tool.consumed)) && (row.status === 'done' || row.status === 'failed')) {
                stmtSetBatchCancel.run(now(), jobId);
            }
            return { success: true, status: row.status };
        }
        const at = now();
        stmtSetBatchCancel.run(at, jobId);
        const runner = activeBatchRunners.get(jobId);
        if (runner && !runner.cancelRequested) {
            runner.cancelRequested = true;
            if (runner.cancelRequestedAt == null) runner.cancelRequestedAt = at;
            // Deliver the cancel now rather than after the poll interval.
            // Only on the first request: a repeated Stop must not bypass the
            // retry interval of a failing cancel or force extra polls.
            wakeRunner(runner);
        }
        setBatchState(jobId, 'cancel-requested', 'Cancel requested; waiting for the provider');
        return { success: true, cancelling: true };
    }

    // Restart recovery: relay sockets are gone, but a batch job is still alive
    // at the provider. Recreate its poll loop from the stored row (the
    // credential was persisted for exactly this case). A row with no stored
    // provider reference died during submit — it cannot be reattached safely.
    function resumeBatchJobs() {
        let rows;
        try {
            rows = stmtListActiveBatch.all();
        } catch {
            return;
        }
        for (const row of rows) {
            const meta = readBatchMeta(row);
            let credential;
            try {
                credential = JSON.parse(row.batch_credential ?? 'null');
            } catch {
                credential = null;
            }
            if (!meta.ref || !credential) {
                finalizeBatch(row.id, 'failed', 'Batch could not be resumed after a server restart', {
                    meta,
                    claimed: false,
                });
                continue;
            }
            let adapter;
            try {
                if (row.kind !== 'main' && (row.kind !== 'aux' || row.batch_provider !== VERTEX_DEFERRED
                    || typeof row.generation_id !== 'string' || !CUSTOM_ID_RE.test(row.generation_id))) {
                    throw new Error('Invalid stored batch job kind or auxiliary generation id');
                }
                if (row.kind === 'main' && meta.tool !== undefined
                    && (typeof row.generation_id !== 'string' || !CUSTOM_ID_RE.test(row.generation_id))) {
                    throw new Error('Invalid stored main tool generation id');
                }
                adapter = createBatchAdapter(row, meta, credential);
            } catch (error) {
                finalizeBatch(row.id, 'failed', error instanceof Error ? error.message : String(error), {
                    meta,
                    claimed: false,
                });
                continue;
            }
            startBatchRunner(row.id, meta, adapter, row.batch_cancel_requested_at != null);
        }
    }

    function claimJob(jobId) {
        const row = stmtGet.get(jobId);
        if (!row) return { error: 'Job not found', httpStatus: 404 };
        if (row.status === 'running') return { error: 'Job is still running', httpStatus: 409 };
        // Compare-and-swap: `claimed` tells the caller whether THIS call
        // collected the job, so two observers (a live tab and another tab's
        // recovery poller) can tell which one owns the answer.
        const info = stmtClaim.run(jobId);
        return { success: true, claimed: info.changes > 0 };
    }

    // Abort if running (the run loop finalizes status to 'aborted'); delete
    // record + journal if already terminal. A running BATCH job is cancelled
    // through the provider instead of being dropped: deleting its only record
    // would orphan a billing job and lose the cancellation confirmation.
    function deleteJob(jobId) {
        const row = stmtGet.get(jobId);
        if (!row) return { error: 'Job not found', httpStatus: 404 };
        if (row.job_type === 'batch') {
            if (row.status === 'running') return cancelBatchJob(jobId);
            stmtDelete.run(jobId);
            deleteJobFiles(jobId);
            return { success: true, deleted: true };
        }
        const active = activeJobs.get(jobId);
        if (active) {
            active.controller.abort();
            return { success: true, aborted: true };
        }
        stmtDelete.run(jobId);
        deleteJobFiles(jobId);
        return { success: true, deleted: true };
    }

    // Journal replay + live tail as one plain HTTP streaming response.
    // Loop: read until EOF → if job terminal, re-stat once and drain any bytes
    // appended between the EOF read and the terminal check → end. If still
    // running, sleep and read again. Race-free because runJob() only flips the
    // status to terminal after its final write, so once we observe terminal
    // the file size is final.
    async function streamJob(jobId, res) {
        let row = stmtGet.get(jobId);
        if (!row) {
            res.status(404).send({ error: 'Job not found' });
            return;
        }
        // A batch job has no live journal: its result is written once the
        // provider reaches a terminal state. Only a completed batch is
        // readable; running/failed/aborted have no answer to replay.
        if (row.job_type === 'batch' && row.status !== 'done') {
            res.status(409).send({ error: `Batch job is ${row.status}` });
            return;
        }
        let clientGone = false;
        res.on('close', () => { clientGone = true; });
        res.on('error', () => { clientGone = true; });

        function waitForDrainOrClose(res) {
            return new Promise((resolve) => {
                if (res.destroyed || res.writableEnded) { resolve(); return; }
                const onDone = () => {
                    res.off('drain', onDone);
                    res.off('close', onDone);
                    res.off('error', onDone);
                    resolve();
                };
                res.once('drain', onDone);
                res.once('close', onDone);
                res.once('error', onDone);
            });
        }

        // Wait for the upstream response headers before sending ours, so the
        // client can mirror status/content-type — same as a fetch awaiting
        // headers. Bounded: the job goes terminal on upstream failure/timeout.
        while (!clientGone && row && row.status === 'running' && row.upstream_status == null && activeJobs.has(jobId)) {
            await sleep(25);
            row = stmtGet.get(jobId);
        }
        if (clientGone) return;
        if (!row) {
            res.status(404).send({ error: 'Job not found' });
            return;
        }
        res.status(200);
        res.set('content-type', row.content_type || 'application/octet-stream');
        // no-transform keeps the compression middleware (and any proxy) from
        // buffering/recoding the stream — journal bytes must pass unchanged.
        res.set('cache-control', 'no-store, no-transform');
        res.set('x-accel-buffering', 'no');
        res.set('x-model-job-id', row.id);
        res.set('x-model-job-status', row.status);
        if (row.upstream_status != null) {
            res.set('x-model-job-upstream-status', String(row.upstream_status));
        }
        res.flushHeaders();

        const filePath = journalPath(jobId);
        let fh;
        try {
            fh = await fsp.open(filePath, 'r');
        } catch {
            // Journal may not exist yet (job failed before the upstream
            // connected, or was created microseconds ago) — treat as empty.
            res.end();
            return;
        }
        try {
            let offset = 0;
            let sawTerminal = false;
            while (!clientGone) {
                // Fresh buffer per read: res.write() retains the buffer until
                // the socket flushes it, so a shared scratch buffer would be
                // corrupted by the next read. Not reused → subarray is safe.
                const buf = Buffer.allocUnsafe(64 * 1024);
                const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
                if (bytesRead > 0) {
                    offset += bytesRead;
                    const ok = res.write(buf.subarray(0, bytesRead));
                    if (!ok && !clientGone) {
                        // 'drain' never fires if the client disconnects mid-wait;
                        // clean up all listeners on settlement so repeated
                        // backpressure cycles never leak close/error handlers.
                        await waitForDrainOrClose(res);
                    }
                    continue;
                }
                if (sawTerminal) break;
                if (!activeJobs.has(jobId)) {
                    // Terminal — one more read pass catches bytes appended
                    // between our EOF read and this status check.
                    sawTerminal = true;
                    continue;
                }
                // Wait for the writer's notify (journal bytes or terminal);
                // the fallback timeout is only a safety net.
                await waitForJobEvent(jobId);
            }
        } finally {
            await fh.close();
        }
        if (!clientGone && !res.writableEnded) res.end();
    }

    // Express wiring. `auth(req, res)` must behave like server.cjs
    // checkProxyAuth: send its own error response and return false on failure.
    function registerRoutes(app, { auth }) {
        // Express 4 does not catch rejected promises returned by async handlers.
        const wrap = (fn) => (req, res, next) => {
            Promise.resolve(fn(req, res, next)).catch((err) => {
                if (!res.headersSent) next(err);
                else if (!res.destroyed) res.destroy(err);
            });
        };

        // Status/result/list responses must never be served stale by a
        // browser or intermediary cache: a cached "running" row is what makes
        // a completed batch appear to need a refresh.
        app.use('/api/model-jobs', (req, res, next) => {
            res.set('cache-control', 'no-store');
            next();
        });

        app.post('/api/model-jobs', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const result = createJob({
                targetUrl: req.body?.targetUrl,
                method: req.body?.method,
                headers: req.body?.headers,
                body: req.body?.body,
                chatId: req.body?.chatId,
                generationId: req.body?.generationId,
                adapterKind: req.body?.adapterKind,
                model: req.body?.model,
                modelLabel: req.body?.modelLabel,
                inputTokens: req.body?.inputTokens,
                outputTokens: req.body?.outputTokens,
                maxContext: req.body?.maxContext,
                kind: req.body?.kind,
                streaming: !!req.body?.streaming,
                escapeOutput: req.body?.escapeOutput,
                decoupledStreaming: req.body?.decoupledStreaming,
                isContinue: req.body?.isContinue,
                timeoutMs: req.body?.timeoutMs
            });
            if (result.error) {
                res.status(result.httpStatus).send({
                    error: result.error,
                    ...(result.code !== undefined && { code: result.code }),
                    ...(result.retryable !== undefined && { retryable: result.retryable }),
                    ...(result.jobId !== undefined && { jobId: result.jobId }),
                    ...(result.generationId !== undefined && { generationId: result.generationId }),
                });
                return;
            }
            res.send({ jobId: result.jobId });
        }));

        app.get('/api/model-jobs', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const filter = req.query.active ? 'active' : req.query.unclaimed ? 'unclaimed' : null;
            const jobs = listJobs(filter);
            if (!jobs) {
                res.status(400).send({ error: 'active=1 or unclaimed=1 filter is required' });
                return;
            }
            res.send({ jobs });
        }));

        // Durable job creation (Anthropic Message Batches / Vertex Batch and
        // Deferred). A retryable Deferred rejection also returns a live job ID.
        app.post('/api/model-jobs/batch', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            try {
                const result = await createBatchJob({
                    provider: req.body?.provider,
                    chatId: req.body?.chatId,
                    generationId: req.body?.generationId,
                    kind: req.body?.kind,
                    toolUse: req.body?.toolUse,
                    previousJobId: req.body?.previousJobId,
                    adapterKind: req.body?.adapterKind,
                    model: req.body?.model,
                    modelLabel: req.body?.modelLabel,
                    inputTokens: req.body?.inputTokens,
                    outputTokens: req.body?.outputTokens,
                    maxContext: req.body?.maxContext,
                    escapeOutput: req.body?.escapeOutput,
                    isContinue: req.body?.isContinue,
                    extractJson: req.body?.extractJson,
                    timeoutMs: req.body?.timeoutMs,
                    customId: req.body?.customId,
                    batchUrl: req.body?.batchUrl,
                    headers: req.body?.headers,
                    body: req.body?.body,
                    apiRoot: req.body?.apiRoot,
                    jobsUrl: req.body?.jobsUrl,
                    modelPath: req.body?.modelPath,
                    output: req.body?.output,
                    serviceAccountJson: req.body?.serviceAccountJson,
                });
                if (result.error) {
                    res.status(result.httpStatus).send({
                        error: result.error,
                        jobId: result.jobId,
                        generationId: result.generationId,
                        submit: result.submit,
                    });
                    return;
                }
                res.send({ jobId: result.jobId, submit: result.submit });
            } catch (error) {
                // Express 4 does not forward rejected async handlers.
                if (logger) logger.error('[model-jobs] batch create crashed', error);
                if (!res.headersSent) {
                    res.status(500).send({ error: 'Batch job creation failed' });
                }
            }
        }));

        app.get('/api/model-jobs/:id/stream', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            await streamJob(req.params.id, res);
        }));

        app.get('/api/model-jobs/:id', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const job = getJob(req.params.id);
            if (!job) {
                res.status(404).send({ error: 'Job not found' });
                return;
            }
            res.send(job);
        }));

        // Stop on a live/recovered batch: ask the provider to cancel and keep
        // the record (and poll loop) until it confirms. Idempotent.
        app.post('/api/model-jobs/:id/cancel', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const result = cancelBatchJob(req.params.id);
            if (result.error) {
                res.status(result.httpStatus).send({ error: result.error });
                return;
            }
            res.send(result);
        }));

        app.post('/api/model-jobs/:id/claim', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const result = claimJob(req.params.id);
            if (result.error) {
                res.status(result.httpStatus).send({ error: result.error });
                return;
            }
            res.send(result);
        }));

        app.delete('/api/model-jobs/:id', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const result = deleteJob(req.params.id);
            if (result.error) {
                res.status(result.httpStatus).send({ error: result.error });
                return;
            }
            res.send(result);
        }));

        app.post('/api/pending-sends', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            const result = registerPendingSend({
                chatId: req.body?.chatId,
                generationId: req.body?.generationId,
            });
            if (result.error) {
                res.status(result.httpStatus).send({ error: result.error });
                return;
            }
            res.send(result);
        }));

        app.get('/api/pending-sends', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            res.send({ pendingSends: listPendingSends() });
        }));

        app.delete('/api/pending-sends/:chatId', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            res.send(clearPendingSend(req.params.chatId));
        }));

        app.post('/api/pending-sends/:chatId/claim', wrap(async (req, res) => {
            if (!await auth(req, res)) return;
            res.send(claimPendingSend(req.params.chatId));
        }));
    }

    // Boot: fail any RELAY jobs left 'running' by a previous process (their
    // upstream socket is gone), then reattach server-side batch jobs, whose
    // provider job is still alive and whose credential was persisted for this.
    markRunningJobsFailed();
    resumeBatchJobs();

    // Rotation runs out-of-band (boot + a modest interval) rather than on the
    // createJob hot path — the two full-scan queries don't belong per-insert.
    cleanupTerminalJobs();
    const cleanupTimer = setInterval(cleanupTerminalJobs, MODEL_JOB_CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();

    return {
        registerRoutes,
        createJob,
        createBatchJob,
        cancelBatchJob,
        resumeBatchJobs,
        getJob,
        listJobs,
        claimJob,
        deleteJob,
        streamJob,
        registerPendingSend,
        clearPendingSend,
        claimPendingSend,
        listPendingSends,
        hasPendingChatWork: (chatId) => !!stmtPendingForArchive.get(chatId, chatId),
        markRunningJobsFailed,
        cleanupTerminalJobs,
        journalPath,
        close: () => {
            closed = true;
            batchClose.abort();
            for (const runner of activeBatchRunners.values()) wakeRunner(runner);
            activeBatchRunners.clear();
            clearInterval(cleanupTimer);
            db.close();
        }
    };
}

module.exports = { createModelJobs, normalizeUpstreamHeaders, requestUpstreamStream };

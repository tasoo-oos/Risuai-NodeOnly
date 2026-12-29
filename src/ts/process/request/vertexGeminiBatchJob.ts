// Vertex AI Gemini batch prediction job for a single Model Preset request.
//
// The wire contract was verified live (docs-local/plans/vertex-gemini-batch/
// wire-test-2026-12-07): input must be a JSONL object in Cloud Storage, the job
// is created under projects/{number}/locations/{location}, and a row-level
// failure does not fail the job — it shows up in the predictions file's
// `status` field. Downloads are plain GCS object reads.
import {
    parseGeminiResponse,
    type AdapterChatResponse,
    type AdapterCredential,
    type AdapterPreparedRequest,
    type AdapterUsage,
} from 'src/ts/preset/adapter'
import { ModelPresetAdapterError } from 'src/ts/preset/adapter/error'
import { formatReasoningParts } from 'src/ts/preset/adapter/reasoning'
import { resolveAdapterCredential } from 'src/ts/preset/adapter/resolveCredential'
import { getDefaultServiceAccountTokenCache } from 'src/ts/preset/adapter/googleServiceAccount/cache'
import {
    pickCustomRequestHeaders, redactHeaderValues, redactHeaderValuesFromText, REDACTED_REQUEST_HEADER,
} from 'src/ts/preset/adapter/buildRequest'
import {
    vertexBatchEndpointFromChatUrl,
    vertexBatchModelPath,
    type VertexBatchEndpoint,
} from 'src/ts/preset/adapter/vertexEndpoint'
import type { ModelPreset } from 'src/ts/preset/types'
import {
    emitBatchRequestLog,
    safeResponseText,
    type BatchRequestLog,
} from './batchRequestLog'
import type {
    ProviderBatchJob,
    ProviderBatchMessageResult,
    ProviderJobResult,
    ProviderJobStatus,
    ProviderJobWaitOptions,
} from './providerJob'

export const DEFAULT_VERTEX_BATCH_TIMEOUT_MS = (72 + 24) * 60 * 60 * 1000 + 10 * 60 * 1000
export const VERTEX_BATCH_TRANSIENT_FAILURE_WINDOW_MS = 10 * 60 * 1000
export const VERTEX_BATCH_CANCEL_GRACE_MS = 2 * 60 * 1000

const GCS_UPLOAD_ROOT = 'https://storage.googleapis.com/upload/storage/v1'
const GCS_JSON_API_ROOT = 'https://storage.googleapis.com/storage/v1'
const MAX_LIST_PAGES = 20
const INVALID_BATCH_OUTPUT_URI = 'Vertex batch needs a valid Batch Output URI (gs://BUCKET/PREFIX) in the preset'

const JOB_NAME_RE = /^projects\/([A-Za-z0-9._-]+)\/locations\/([A-Za-z0-9._-]+)\/batchPredictionJobs\/([A-Za-z0-9._-]+)$/
const CUSTOM_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const PREDICTIONS_FILE_RE = /^predictions.*\.jsonl$/
const TIMEOUT_MESSAGE = 'Vertex batch request timed out'
const ROW_ERROR_MESSAGE = 'Vertex batch request failed'

// The job name is interpolated into the status/cancel URL, so it must stay a
// plain resource name: no dot segments or URL-significant characters.
function isValidVertexBatchJobName(name: unknown): name is string {
    if (typeof name !== 'string') return false
    const match = JOB_NAME_RE.exec(name)
    return match !== null
        && !isDotSegment(match[1])
        && !isDotSegment(match[2])
        && !isDotSegment(match[3])
}

function isDotSegment(segment: string): boolean {
    return segment === '.' || segment === '..'
}

/**
 * Poll interval after submit: CONSTANT. A long-running batch is polled at the
 * same cadence as a short one (no growing backoff), which keeps status
 * transitions and cancellation confirmation latency predictable.
 */
export const VERTEX_BATCH_POLL_MS = 10_000
export function vertexBatchPollDelayMs(_elapsedMs: number): number {
    return VERTEX_BATCH_POLL_MS
}

export interface GcsLocation {
    bucket: string
    prefix: string
}

// Bucket names are DNS-like; reject the whole URI (not just the prefix) when it
// cannot be one, so a bad value fails before any request is made.
const GCS_URI_RE = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220}[a-z0-9])(?:\/(.*))?$/

export function parseGcsUri(uri: unknown): GcsLocation {
    if (typeof uri !== 'string') throw invalidBatchOutputUri()
    const match = GCS_URI_RE.exec(uri.trim())
    if (!match) throw invalidBatchOutputUri()
    const prefix = normalizePrefix(match[2] ?? '')
    if (hasRejectedGcsPrefix(prefix)) throw invalidBatchOutputUri()
    return { bucket: match[1], prefix }
}

function normalizePrefix(raw: string): string {
    return raw
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
        .replace(/\/{2,}/g, '/')
}

function hasRejectedGcsPrefix(prefix: string): boolean {
    // GCS accepts these in some contexts, but they are invalid in a URL query
    // and would make the list/download URL ambiguous or unsafe.
    if (/[?#[\]*\x00-\x1f\x7f]/.test(prefix)) return true
    return prefix.split('/').some((segment) => segment === '.' || segment === '..')
}

function invalidBatchOutputUri(): ModelPresetAdapterError {
    return new ModelPresetAdapterError('invalid-request', INVALID_BATCH_OUTPUT_URI, {
        retryable: false,
        fallbackEligible: false,
    })
}

export function joinGcsPath(...parts: string[]): string {
    return parts
        .map((part) => part.replace(/^\/+|\/+$/g, ''))
        .filter((part) => part.length > 0)
        .join('/')
}

export function gcsUri(bucket: string, path: string): string {
    const clean = path.replace(/^\/+/, '')
    return clean.length > 0 ? `gs://${bucket}/${clean}` : `gs://${bucket}`
}

export type VertexBatchAuthHeaders = (() => Promise<Record<string, string>>) & {
    /** Drop a cached token Google rejected (HTTP 401), so the retry gets a new one. */
    invalidate?: () => void
}

/**
 * Fresh bearer token per call: the token cache refreshes shortly before expiry,
 * so long polling runs keep working past the ~1 h access-token lifetime. A
 * 401 invalidates the cache (a revoked or clock-skewed token would otherwise
 * be reused until its nominal expiry).
 */
export function createVertexBatchAuthHeaders(
    preset: ModelPreset,
    credential: AdapterCredential | undefined,
): VertexBatchAuthHeaders {
    const headers: VertexBatchAuthHeaders = async () => {
        if (preset.profileSnapshot.auth.kind !== 'google-service-account') {
            throw new ModelPresetAdapterError(
                'auth',
                'Vertex batch jobs need a preset with google-service-account auth',
                { retryable: false, fallbackEligible: false },
            )
        }
        const resolved = await resolveAdapterCredential({ preset, credential })
        const token = resolved?.apiKey
        if (typeof token !== 'string' || token.length === 0) {
            throw new ModelPresetAdapterError('auth', 'Vertex batch could not resolve an access token', {
                retryable: false,
                fallbackEligible: false,
            })
        }
        return { Authorization: `Bearer ${token}` }
    }
    // resolveAdapterCredential uses the default token cache. It has no
    // per-token eviction, so clear it: the next call exchanges a new token.
    headers.invalidate = () => getDefaultServiceAccountTokenCache().clear()
    return headers
}

export interface VertexGeminiBatchTarget {
    endpoint: VertexBatchEndpoint
    modelPath: string
    output: GcsLocation
}

export function resolveVertexGeminiBatchTarget(
    chatUrl: string,
    modelId: string,
    batchOutputUri: unknown,
): VertexGeminiBatchTarget {
    return {
        endpoint: vertexBatchEndpointFromChatUrl(chatUrl),
        modelPath: vertexBatchModelPath(modelId),
        output: parseGcsUri(batchOutputUri),
    }
}

export function assertVertexBatchCustomId(id: string): void {
    if (typeof id !== 'string' || !CUSTOM_ID_RE.test(id)) {
        throw new ModelPresetAdapterError('invalid-request', `Invalid Vertex batch request id '${String(id)}'`, {
            retryable: false,
            fallbackEligible: false,
        })
    }
}

// The batch instance carries the same generation body as a live call, minus the
// two fields that only make sense on the online endpoint (Vertex rejects the
// model inside the batch instance; cachedContent is unsupported in batch).
export function toVertexBatchRequest(body: Record<string, unknown>): Record<string, unknown> {
    const request = structuredClone(body)
    delete request.cachedContent
    delete request.model
    return request
}

export function vertexBatchInputLine(body: Record<string, unknown>): string {
    // Idempotent: submit already strips, but direct callers may pass the raw
    // prepared body and Vertex rejects model/cachedContent inside an instance.
    return `${JSON.stringify({ request: toVertexBatchRequest(body) })}\n`
}

export function vertexBatchCreateBody(
    target: VertexGeminiBatchTarget,
    customId: string,
): Record<string, unknown> {
    const objectBase = joinGcsPath(target.output.prefix, customId)
    return {
        displayName: `risu-${customId}`,
        model: target.modelPath,
        inputConfig: {
            instancesFormat: 'jsonl',
            gcsSource: { uris: [gcsUri(target.output.bucket, joinGcsPath(objectBase, 'input.jsonl'))] },
        },
        outputConfig: {
            predictionsFormat: 'jsonl',
            gcsDestination: { outputUriPrefix: gcsUri(target.output.bucket, joinGcsPath(objectBase, 'output')) },
        },
    }
}

export interface VertexBatchPreviewRequest {
    url: string
    body: Record<string, unknown>
    headers: Record<string, string>
    input: { uri: string; line: { request: Record<string, unknown> } }
}

export function previewVertexGeminiBatchRequest(
    prepared: AdapterPreparedRequest,
    target: VertexGeminiBatchTarget,
    customId = 'preview',
): VertexBatchPreviewRequest {
    assertVertexBatchCustomId(customId)
    const request = toVertexBatchRequest(prepared.body)
    return {
        url: target.endpoint.jobsUrl,
        body: vertexBatchCreateBody(target, customId),
        headers: previewHeaders(prepared.headers),
        input: {
            uri: gcsUri(target.output.bucket, joinGcsPath(target.output.prefix, customId, 'input.jsonl')),
            line: { request },
        },
    }
}

// The preview shows header names but never credentials or custom header values.
function previewHeaders(headers: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {}
    for (const name of Object.keys(pickCustomRequestHeaders(headers))) {
        result[name] = REDACTED_REQUEST_HEADER
    }
    for (const name of Object.keys(headers ?? {})) {
        if (name.toLowerCase() === 'authorization') {
            result.Authorization = REDACTED_REQUEST_HEADER
            break
        }
    }
    result['Content-Type'] = 'application/json'
    return result
}

export interface VertexGeminiBatchJobOptions {
    pollMs?: number
    timeoutMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    onRequestLog?: (entry: BatchRequestLog) => void
    /** When the create-job request was sent; defaults to job construction. */
    submittedAt?: number
    /** The submit row's request body, repeated on the result row. */
    requestBody?: string
    /** Headers of the last call submit made. */
    requestHeaders?: Record<string, string>
    /** Safe custom headers forwarded on Vertex gateway calls only. */
    headers?: Record<string, string>
    /** Redirect-safe transport for Vertex gateway calls; GCS keeps fetchImpl. */
    gatewayFetchImpl?: typeof fetch
}

export interface VertexGeminiBatchSubmitOptions {
    body: Record<string, unknown>
    target: VertexGeminiBatchTarget
    authHeaders: VertexBatchAuthHeaders
    fetchImpl: typeof fetch
    customId: string
    /** Safe custom headers forwarded on Vertex gateway calls only (never GCS/OAuth). */
    headers?: Record<string, string>
    /** Redirect-safe transport for Vertex gateway calls; GCS keeps fetchImpl. */
    gatewayFetchImpl?: typeof fetch
    onRequestLog?: (entry: BatchRequestLog) => void
    pollMs?: number
    timeoutMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError'
}

// 401 means Google rejected the cached access token (revoked, clock skew);
// drop it so the next call exchanges a fresh one.
function invalidateRejectedToken(authHeaders: VertexBatchAuthHeaders, status: number): void {
    if (status !== 401) return
    try {
        authHeaders.invalidate?.()
    } catch (e) {
        console.error('[ModelPreset] Vertex batch token invalidation failed', e)
    }
}

function isTransientStatus(status: number): boolean {
    return status === 401 || status === 408 || status === 429 || status >= 500
}

// Non-OK bodies only carry an error message; an AbortError still has to reach
// callWithTransient (a caller abort mid-body is not a job failure). The raw
// body is kept for the request log; nonOkErrorText() supplies the fallback for
// blank bodies.
async function nonOkResponseText(response: Response): Promise<string> {
    let body = ''
    try {
        body = await response.text()
    } catch (e) {
        if (isAbortError(e)) throw e
        body = errorText(e)
    }
    return body
}

// An empty non-OK body would otherwise become a blank failure message.
function nonOkErrorText(status: number, body: string): string {
    return body.trim().length > 0 ? body : `HTTP ${status}`
}

function uploadObjectUrl(bucket: string, name: string): string {
    const query = new URLSearchParams({
        uploadType: 'media',
        name,
        ifGenerationMatch: '0',
    })
    return `${GCS_UPLOAD_ROOT}/b/${encodeURIComponent(bucket)}/o?${query.toString()}`
}

function listObjectsUrl(bucket: string, prefix: string, pageToken?: string): string {
    const query = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken' })
    if (pageToken) query.set('pageToken', pageToken)
    return `${GCS_JSON_API_ROOT}/b/${encodeURIComponent(bucket)}/o?${query.toString()}`
}

function downloadObjectUrl(bucket: string, name: string): string {
    return `${GCS_JSON_API_ROOT}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`
}

function pageItems(payload: unknown): unknown[] {
    return isRecord(payload) && Array.isArray(payload.items) ? payload.items : []
}

function isPredictionsFile(name: string): boolean {
    return PREDICTIONS_FILE_RE.test(name.slice(name.lastIndexOf('/') + 1))
}

function comparePredictionFiles(a: string, b: string): number {
    const aDefault = a.slice(a.lastIndexOf('/') + 1) === 'predictions.jsonl'
    const bDefault = b.slice(b.lastIndexOf('/') + 1) === 'predictions.jsonl'
    if (aDefault !== bDefault) return aDefault ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
}

type VertexBatchOutputResult =
    | { kind: 'success'; response: AdapterChatResponse }
    | { kind: 'row-error'; message: string }
    | { kind: 'fail'; message: string }
    | { kind: 'canceled' }
    | { kind: 'timed-out' }
    | { kind: 'none' }

type TransientOutcome<T> =
    | { ok: true; value: T }
    | { ok: false; error: string; transient: boolean }

type TransientBailReason = 'canceled' | 'timed-out'

type TransientCallResult<T> =
    | { ok: true; value: T }
    | { ok: false; error: string; bail?: TransientBailReason }

type GcsListResult =
    | { ok: true; names: string[] }
    | { ok: false; message: string; bail?: TransientBailReason }

type GcsDownloadResult =
    | { ok: true; body: string }
    | { ok: false; message: string; bail?: TransientBailReason }

export class VertexGeminiBatchJob implements ProviderBatchJob {
    readonly provider = 'vertex-gemini'
    readonly kind = 'batch-prediction-job'
    readonly createdAt: number
    private status: ProviderJobStatus = { state: 'submitted', message: 'Vertex batch submitted' }
    private cancelRequested = false
    private cancelDelivered = false
    private cancelRequestedAt?: number
    private cancelInFlight?: Promise<void>
    private readonly pollMs?: number
    private readonly timeoutMs: number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly now: () => number
    private readonly onRequestLog?: (entry: BatchRequestLog) => void
    private readonly submittedAt: number
    private readonly submitRequestBody: string
    private readonly gatewayHeaders: Record<string, string>
    private readonly redactedGatewayHeaders: Record<string, string>
    private readonly gatewayFetchImpl: typeof fetch
    private lastHeaders: Record<string, string>
    private transientSince?: number
    private abortRetried = false
    // True once the local timeout gave up on the job. Kept separate from the
    // user-cancel path so the result log does not report abort: true.
    private timedOut = false
    // Set as soon as a poll reports Vertex finished (SUCCEEDED/FAILED/…), so an
    // abort during the output read does not :cancel an already-finished job.
    private remoteTerminal = false
    // A failed :cancel is only redelivered after an actual retry sleep, never
    // twice back-to-back in the same tick.
    private cancelRetryReady = true
    // onStatus of the wait currently polling, so cancel() can publish its
    // cancel-requested status to the same toast without taking an options arg.
    private activeOnStatus?: (status: ProviderJobStatus) => void
    private requestLogged = false
    // HTTP details of the response that decided the outcome (a poll failure, or
    // the predictions file), for the request log.
    private finalResponse?: { url: string; status: number; body: string; type?: string }
    private finalUsage?: AdapterUsage

    constructor(
        readonly id: string,
        readonly jobName: string,
        private readonly target: VertexGeminiBatchTarget,
        private readonly authHeaders: VertexBatchAuthHeaders,
        private readonly fetchImpl: typeof fetch,
        options: VertexGeminiBatchJobOptions = {},
    ) {
        // Both values are interpolated into request URLs/GCS paths later, and
        // the class is exported, so validate them here as well as at submit.
        assertVertexBatchCustomId(id)
        if (!isValidVertexBatchJobName(jobName)) {
            throw new ModelPresetAdapterError('invalid-request', 'Invalid Vertex batch job name', {
                retryable: false,
                fallbackEligible: false,
            })
        }
        this.pollMs = options.pollMs
        this.timeoutMs = options.timeoutMs ?? DEFAULT_VERTEX_BATCH_TIMEOUT_MS
        this.sleep = options.sleep ?? defaultSleep
        this.now = options.now ?? Date.now
        this.onRequestLog = options.onRequestLog
        this.createdAt = this.now()
        this.submittedAt = options.submittedAt ?? this.createdAt
        this.submitRequestBody = options.requestBody ?? ''
        this.lastHeaders = options.requestHeaders ?? {}
        this.gatewayHeaders = pickCustomRequestHeaders(options.headers)
        this.redactedGatewayHeaders = redactHeaderValues(this.gatewayHeaders)
        this.gatewayFetchImpl = options.gatewayFetchImpl ?? fetchImpl
    }

    // Custom headers belong only on Vertex gateway calls (create/poll/cancel),
    // never on OAuth token exchanges or GCS upload/list/download. Provider
    // headers win over any custom name, and logs see names without values.
    private gatewayCallHeaders(base: Record<string, string>): {
        headers: Record<string, string>
        logHeaders: Record<string, string>
    } {
        return {
            headers: { ...this.gatewayHeaders, ...base },
            logHeaders: { ...this.redactedGatewayHeaders, ...base },
        }
    }

    private redactGatewayText(text: string): string {
        return redactHeaderValuesFromText(text, this.gatewayHeaders)
    }

    getStatus(): ProviderJobStatus {
        return this.status
    }

    private setStatus(status: ProviderJobStatus, onStatus?: (status: ProviderJobStatus) => void): void {
        this.status = status
        if (!onStatus) return
        try {
            onStatus(status)
        } catch (e) {
            // A throwing status listener must never skip :cancel delivery or
            // fail an otherwise successful job.
            console.error('[ModelPreset] Vertex batch status callback failed', e)
        }
    }

    async cancel(): Promise<void> {
        // A terminal job has nothing to cancel; cancelling it would regress the
        // status badge and burn a pointless :cancel call.
        if (this.isTerminalState()) return
        this.cancelRequested = true
        if (this.cancelRequestedAt === undefined) this.cancelRequestedAt = this.now()
        if (this.status.state !== 'cancel-requested') {
            this.setStatus(
                { state: 'cancel-requested', message: 'Vertex batch cancelling' },
                this.activeOnStatus,
            )
        }
        if (this.cancelDelivered) return
        // Concurrent cancel() calls share one HTTP attempt.
        if (this.cancelInFlight) return this.cancelInFlight
        const attempt = this.sendCancelRequest()
        this.cancelInFlight = attempt
        try {
            await attempt
        } finally {
            if (this.cancelInFlight === attempt) this.cancelInFlight = undefined
        }
    }

    private isTerminalState(): boolean {
        if (this.remoteTerminal) return true
        switch (this.status.state) {
            case 'succeeded':
            case 'failed':
            case 'canceled':
            case 'expired':
                return true
            default:
                return false
        }
    }

    // trackHeaders=false is the timeout's best-effort stop: it must not touch
    // the cancel state or the last-sent headers that the result log reports.
    private async sendCancelRequest(trackHeaders = true): Promise<void> {
        if (trackHeaders) {
            // Any delivery attempt (including one started by the abort handler)
            // consumes the current tick; a retry must wait for the next sleep.
            this.cancelRetryReady = false
        }
        try {
            const { headers, logHeaders } = this.gatewayCallHeaders({
                ...(await this.authHeaders()), 'Content-Type': 'application/json',
            })
            if (trackHeaders) this.lastHeaders = logHeaders
            const response = await this.gatewayFetchImpl(`${this.statusUrl()}:cancel`, {
                method: 'POST',
                headers,
                body: '{}',
            })
            // 2xx means accepted; 400/404/409 mean the job is already terminal
            // or gone, which is just as good. Anything else stays undelivered
            // and is retried by the poll loop until the cancel grace runs out.
            if (response.ok || response.status === 400 || response.status === 404 || response.status === 409) {
                this.cancelDelivered = true
            }
            this.invalidateRejectedToken(response.status)
        } catch (e) {
            console.error('[ModelPreset] Vertex batch cancel failed', e)
        }
    }

    async wait(options: ProviderJobWaitOptions = {}): Promise<ProviderJobResult> {
        const response = await this.waitForResponse(options)
        if (response.type !== 'success') return response
        return { type: 'success', result: formatReasoningParts(response.response.reasoning) + response.response.text }
    }

    async waitForResponse(options: {
        signal?: AbortSignal | null
        onStatus?: (status: ProviderJobStatus) => void
    } = {}): Promise<ProviderBatchMessageResult> {
        let result: ProviderBatchMessageResult
        try {
            result = await this.pollForResponse(options)
        } catch (e) {
            result = { type: 'fail', result: errorText(e) }
        }
        try {
            this.recordRequestLog(result, options.signal)
        } catch (e) {
            // Logging must never turn a job outcome into a rejection.
            console.error('[ModelPreset] Vertex batch result logging failed', e)
        }
        return result
    }

    private recordRequestLog(result: ProviderBatchMessageResult, signal?: AbortSignal | null): void {
        if (this.requestLogged) return
        this.requestLogged = true
        const success = result.type === 'success'
        emitBatchRequestLog(this.onRequestLog, {
            phase: 'result',
            startedAt: this.submittedAt,
            durationMs: Math.max(0, this.now() - this.submittedAt),
            url: this.finalResponse?.url ?? this.statusUrl(),
            method: 'GET',
            requestHeaders: this.lastHeaders,
            requestBody: this.submitRequestBody,
            status: this.finalResponse?.status,
            success,
            aborted: result.type === 'canceled'
                || (!success && !this.timedOut && (this.cancelRequested || signal?.aborted === true)),
            responseBody: this.finalResponse?.body,
            responseType: this.finalResponse?.type,
            errorMessage: success ? undefined : result.result,
            usage: success ? this.finalUsage : undefined,
        })
    }

    private pollDelay(): number {
        return this.pollMs ?? vertexBatchPollDelayMs(this.now() - this.submittedAt)
    }

    private statusUrl(): string {
        return `${this.target.endpoint.apiRoot}/${this.jobName}`
    }

    private recordResponse(url: string, response: Response, body: string): void {
        this.finalResponse = {
            url,
            status: response.status,
            body,
            type: response.headers.get('content-type') ?? undefined,
        }
    }

    // Transient errors recover by retrying the same step after the poll delay;
    // only a window with no successful call at all gives up. A caller-signal
    // AbortError is retried once (the abort handler switches to the cancel path
    // and later requests no longer carry the signal); every other error counts
    // toward the window even after an abort, so an aborted offline job cannot
    // spin forever. While a cancel is pending the loop hands control back once
    // the cancel grace (or our own timeout) has run out (`bail`), so the poll
    // loop can resolve the job as canceled / timed out. `retryTransient: false`
    // is the FAILED-state best-effort probe: exactly one attempt, no sleeping.
    private async callWithTransient<T>(
        run: () => Promise<TransientOutcome<T>>,
        signal?: AbortSignal | null,
        retryTransient = true,
    ): Promise<TransientCallResult<T>> {
        if (!retryTransient) {
            try {
                const outcome = await run()
                return outcome.ok === true ? outcome : { ok: false, error: outcome.error }
            } catch (e) {
                return { ok: false, error: errorText(e) }
            }
        }
        while (true) {
            if (this.jobTimedOut()) return { ok: false, error: TIMEOUT_MESSAGE, bail: 'timed-out' }
            let outcome: TransientOutcome<T>
            try {
                outcome = await run()
            } catch (e) {
                // Only the caller's own abort is the "abort path". An internal
                // AbortError (e.g. a per-request timeout in a proxy) is just a
                // transient failure and must not consume the single abort retry.
                if (isAbortError(e) && signal?.aborted === true && !this.abortRetried) {
                    this.abortRetried = true
                    // Let the cancel POST that the abort handler started settle
                    // before polling again, so the new GET cannot race it.
                    if (this.cancelInFlight) await this.cancelInFlight
                    continue
                }
                outcome = { ok: false, error: errorText(e), transient: true }
            }
            if (outcome.ok === true) {
                this.transientSince = undefined
                return outcome
            }
            if (outcome.transient === false) return { ok: false, error: outcome.error }
            const now = this.now()
            // The cancel grace wins over the transient window: a user cancel
            // must never surface as a transient failure.
            if (this.cancelRequested && this.cancelGraceExpired()) {
                return { ok: false, error: outcome.error, bail: 'canceled' }
            }
            if (this.jobTimedOut()) return { ok: false, error: TIMEOUT_MESSAGE, bail: 'timed-out' }
            if (this.transientSince === undefined) {
                this.transientSince = now
            } else if (now - this.transientSince >= VERTEX_BATCH_TRANSIENT_FAILURE_WINDOW_MS) {
                this.transientSince = undefined
                return this.cancelRequested
                    ? { ok: false, error: outcome.error, bail: 'canceled' }
                    : { ok: false, error: outcome.error }
            }
            // A failed :cancel is only redelivered after an actual retry sleep
            // (never twice in the same tick). When the sleep woke because of an
            // abort, sleepUntilNextStep already awaited the in-flight cancel.
            const wokeForAbort = await this.sleepUntilNextStep(signal)
            if (!wokeForAbort) {
                this.cancelRetryReady = true
                if (this.cancelRequested && !this.cancelDelivered) {
                    this.cancelRetryReady = false
                    await this.cancel()
                }
            }
        }
    }

    // 401 is retried as transient (an expired token); make sure the retry
    // does not reuse the token Google just rejected.
    private invalidateRejectedToken(status: number): void {
        invalidateRejectedToken(this.authHeaders, status)
    }

    private jobTimedOut(): boolean {
        return this.now() - this.submittedAt > this.timeoutMs
    }

    // Wake a poll sleep early when the caller aborts (Vertex cancels in ~3 s,
    // and waiting out a 60 s interval would delay the UI). Once the signal is
    // already aborted, later sleeps run normally so a failed cancel delivery is
    // still retried on the regular tick instead of spinning.
    private async sleepUntilNextStep(signal?: AbortSignal | null): Promise<boolean> {
        const delay = this.pollDelay()
        if (!signal || signal.aborted) {
            await this.sleep(delay)
            return false
        }
        let onAbort: (() => void) | undefined
        let wokeForAbort = false
        const aborted = new Promise<void>((resolve) => {
            onAbort = () => {
                wokeForAbort = true
                resolve()
            }
            signal.addEventListener('abort', onAbort, { once: true })
        })
        try {
            await Promise.race([this.sleep(delay), aborted])
        } finally {
            if (onAbort) signal.removeEventListener('abort', onAbort)
            if (wokeForAbort && this.cancelInFlight) {
                // Do not poll again while the cancel POST is still in flight.
                await this.cancelInFlight
            }
        }
        return wokeForAbort
    }

    // Timeout is a failure, not a user abort: enter the terminal failed state
    // first (so an abort can no longer regress the status or fire a second
    // :cancel), then make one best-effort stop.
    private async resolveTimeout(options: {
        signal?: AbortSignal | null
        onStatus?: (status: ProviderJobStatus) => void
    }): Promise<ProviderBatchMessageResult> {
        this.timedOut = true
        this.setStatus({ state: 'failed', message: TIMEOUT_MESSAGE }, options.onStatus)
        if (this.cancelInFlight) {
            await this.cancelInFlight
        } else if (!this.cancelDelivered) {
            await this.sendCancelRequest(false)
        }
        return { type: 'fail', result: TIMEOUT_MESSAGE }
    }

    private async pollForResponse(options: {
        signal?: AbortSignal | null
        onStatus?: (status: ProviderJobStatus) => void
    }): Promise<ProviderBatchMessageResult> {
        this.activeOnStatus = options.onStatus
        const abortHandler = () => {
            // cancel() guards terminal states and publishes via activeOnStatus.
            void this.cancel()
        }
        options.signal?.addEventListener('abort', abortHandler, { once: true })
        try {
            // An already-aborted signal only marks the cancel; the loop head
            // sends it exactly once and retries it on later ticks.
            if (options.signal?.aborted && !this.cancelRequested) {
                this.cancelRequested = true
                if (this.cancelRequestedAt === undefined) this.cancelRequestedAt = this.now()
                this.setStatus(
                    { state: 'cancel-requested', message: 'Vertex batch cancelling' },
                    options.onStatus,
                )
            }
            while (true) {
                if (this.jobTimedOut()) return await this.resolveTimeout(options)
                // Grace before delivery retry: no extra :cancel after the grace.
                if (this.cancelRequested && this.cancelGraceExpired()) {
                    const message = 'Vertex batch canceled'
                    this.setStatus({ state: 'canceled', message }, options.onStatus)
                    return { type: 'canceled', result: message }
                }
                // Redeliver a failed cancel only on a tick where a retry sleep
                // has happened (cancelRetryReady), never back-to-back.
                if (this.cancelRequested && !this.cancelDelivered && this.cancelRetryReady) {
                    this.cancelRetryReady = false
                    await this.cancel()
                }

                const poll = await this.callWithTransient(async () => {
                    const url = this.statusUrl()
                    const { headers, logHeaders } = this.gatewayCallHeaders(await this.authHeaders())
                    this.lastHeaders = logHeaders
                    const response = await this.gatewayFetchImpl(url, {
                        method: 'GET',
                        headers,
                        signal: this.cancelRequested ? undefined : options.signal ?? undefined,
                    })
                    if (!response.ok) {
                        this.invalidateRejectedToken(response.status)
                        const body = await nonOkResponseText(response)
                        const safeBody = this.redactGatewayText(body)
                        this.recordResponse(url, response, safeBody)
                        return {
                            ok: false,
                            error: nonOkErrorText(response.status, safeBody),
                            transient: isTransientStatus(response.status),
                        } as const
                    }
                    // Read 2xx bodies directly: an AbortError or a mid-body
                    // network reset must throw into callWithTransient instead of
                    // becoming an invalid-response failure.
                    const body = await response.text()
                    this.recordResponse(url, response, this.redactGatewayText(body))
                    let payload: unknown
                    try {
                        payload = JSON.parse(body)
                    } catch {
                        payload = undefined
                    }
                    if (!isRecord(payload)) {
                        return { ok: false, error: 'Invalid Vertex batch job response', transient: false } as const
                    }
                    return { ok: true, value: payload } as const
                }, options.signal)
                if (poll.ok === false) {
                    if (poll.bail === 'canceled') {
                        const message = 'Vertex batch canceled'
                        this.setStatus({ state: 'canceled', message }, options.onStatus)
                        return { type: 'canceled', result: message }
                    }
                    if (poll.bail === 'timed-out') return await this.resolveTimeout(options)
                    this.setStatus({ state: 'failed', message: poll.error }, options.onStatus)
                    return { type: 'fail', result: poll.error }
                }

                const payload = poll.value
                const state = typeof payload.state === 'string' ? payload.state : ''
                switch (state) {
                    case 'JOB_STATE_SUCCEEDED':
                    case 'JOB_STATE_PARTIALLY_SUCCEEDED':
                        // Vertex is done: an abort during the output read must
                        // not :cancel the finished job or regress its status.
                        this.remoteTerminal = true
                        return await this.finishSucceeded(payload, options)
                    case 'JOB_STATE_FAILED':
                        this.remoteTerminal = true
                        return await this.finishFailed(payload, options)
                    case 'JOB_STATE_CANCELLED': {
                        this.remoteTerminal = true
                        const message = 'Vertex batch canceled'
                        this.setStatus({ state: 'canceled', message }, options.onStatus)
                        return { type: 'canceled', result: message }
                    }
                    case 'JOB_STATE_EXPIRED': {
                        this.remoteTerminal = true
                        const detail = this.redactGatewayText(jobErrorMessage(payload.error))
                        const message = `Vertex batch expired${detail ? `: ${detail}` : ''}`
                        this.setStatus({ state: 'expired', message }, options.onStatus)
                        return { type: 'fail', result: message }
                    }
                    case 'JOB_STATE_CANCELLING':
                        this.setStatus({ state: 'cancel-requested', message: 'Vertex batch cancelling' }, options.onStatus)
                        break
                    case 'JOB_STATE_QUEUED':
                    case 'JOB_STATE_PENDING':
                        this.setStatus(
                            this.cancelRequested
                                ? { state: 'cancel-requested', message: 'Vertex batch cancelling' }
                                : { state: 'queued', message: 'Vertex batch queued' },
                            options.onStatus,
                        )
                        break
                    default:
                        // RUNNING / UPDATING / PAUSED / UNSPECIFIED and unknown
                        // states all keep polling.
                        this.setStatus(
                            this.cancelRequested
                                ? { state: 'cancel-requested', message: 'Vertex batch cancelling' }
                                : { state: 'running', message: 'Vertex batch running' },
                            options.onStatus,
                        )
                }
                const wokeForAbort = await this.sleepUntilNextStep(options.signal)
                if (!wokeForAbort) this.cancelRetryReady = true
            }
        } finally {
            options.signal?.removeEventListener('abort', abortHandler)
            // Never return (and log) while a :cancel started by the abort
            // handler is still in flight.
            if (this.cancelInFlight) {
                try {
                    await this.cancelInFlight
                } catch {
                    // sendCancelRequest never rejects; nothing to do.
                }
            }
            this.activeOnStatus = undefined
        }
    }

    private cancelGraceExpired(): boolean {
        return this.cancelRequestedAt !== undefined
            && this.now() - this.cancelRequestedAt >= VERTEX_BATCH_CANCEL_GRACE_MS
    }

    private async finishSucceeded(
        payload: Record<string, unknown>,
        options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void },
    ): Promise<ProviderBatchMessageResult> {
        const read = await this.readOutput(payload, options)
        if (read.kind === 'success') {
            this.finalUsage = read.response.usage
            this.setStatus({ state: 'succeeded', message: 'Vertex batch completed' }, options.onStatus)
            return { type: 'success', response: read.response }
        }
        if (read.kind === 'timed-out') {
            this.timedOut = true
            this.setStatus({ state: 'failed', message: TIMEOUT_MESSAGE }, options.onStatus)
            return { type: 'fail', result: TIMEOUT_MESSAGE }
        }
        if (read.kind === 'canceled') {
            const message = 'Vertex batch canceled'
            this.setStatus({ state: 'canceled', message }, options.onStatus)
            return { type: 'canceled', result: message }
        }
        if (read.kind === 'row-error' || read.kind === 'fail') {
            this.setStatus({ state: 'failed', message: read.message }, options.onStatus)
            return { type: 'fail', result: read.message }
        }
        const message = 'No Vertex batch result found'
        this.setStatus({ state: 'failed', message }, options.onStatus)
        return { type: 'fail', result: message }
    }

    private async finishFailed(
        payload: Record<string, unknown>,
        options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void },
    ): Promise<ProviderBatchMessageResult> {
        // The failing poll response stays the logged response (and headers)
        // unless a row-level failure line in the output overrides it.
        const pollResponse = this.finalResponse
        const pollHeaders = this.lastHeaders
        const fallback = this.redactGatewayText(jobErrorMessage(payload.error)) || 'Vertex batch job failed'
        let override: string | undefined
        try {
            // Best effort only: a failed job must not stall 10 minutes on a
            // transient GCS error just to discard it.
            const read = await this.readOutput(payload, options, false)
            if (read.kind === 'row-error') override = read.message
        } catch {
            // The job's own error is the answer.
        }
        if (override === undefined) {
            this.finalResponse = pollResponse
            this.lastHeaders = pollHeaders
        }
        const message = override ?? fallback
        this.setStatus({ state: 'failed', message }, options.onStatus)
        return { type: 'fail', result: message }
    }

    private objectBase(): string {
        return joinGcsPath(this.target.output.prefix, this.id)
    }

    /**
     * The submitted output directory, unless the job reports one that is still
     * inside it (same bucket, under {objectBase}/output/): a bucket lifecycle
     * rule or a redirected job must never make us read arbitrary objects.
     */
    private outputDirectory(payload: Record<string, unknown>): string {
        const fallback = joinGcsPath(this.objectBase(), 'output')
        const info = isRecord(payload.outputInfo) && typeof payload.outputInfo.gcsOutputDirectory === 'string'
            ? payload.outputInfo.gcsOutputDirectory
            : undefined
        if (!info) return fallback
        // Parse directly instead of via parseGcsUri: GCS keys are flat strings,
        // so internal '//' must not be collapsed. Spec §1.4: strip only a
        // trailing '/'.
        const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(info.trim())
        if (!match || match[1] !== this.target.output.bucket) return fallback
        const directory = match[2].replace(/\/$/, '')
        if (hasRejectedGcsPrefix(directory)) return fallback
        if (directory !== fallback && !directory.startsWith(`${fallback}/`)) return fallback
        return directory
    }

    private async readOutput(
        payload: Record<string, unknown>,
        options: { signal?: AbortSignal | null },
        retryTransient = true,
    ): Promise<VertexBatchOutputResult> {
        const directory = this.outputDirectory(payload)
        const listing = await this.listPredictionFiles(directory, options, retryTransient)
        if (listing.ok === false) {
            if (listing.bail) return { kind: listing.bail }
            return { kind: 'fail', message: listing.message }
        }
        for (const name of listing.names) {
            const download = await this.downloadPredictionFile(name, options, retryTransient)
            if (download.ok === false) {
                if (download.bail) return { kind: download.bail }
                return { kind: 'fail', message: download.message }
            }
            const parsed = parsePredictionLines(download.body)
            if (parsed) return parsed
        }
        return { kind: 'none' }
    }

    private async listPredictionFiles(
        directory: string,
        options: { signal?: AbortSignal | null },
        retryTransient = true,
    ): Promise<GcsListResult> {
        const names: string[] = []
        let pageToken: string | undefined
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
            const url = listObjectsUrl(this.target.output.bucket, `${directory}/`, pageToken)
            const result = await this.callWithTransient(async () => {
                const headers = await this.authHeaders()
                this.lastHeaders = headers
                const response = await this.fetchImpl(url, {
                    method: 'GET',
                    headers,
                    // Once Vertex reported a terminal state the job is finishing;
                    // a caller abort must not break the output read.
                    signal: this.cancelRequested || this.remoteTerminal ? undefined : options.signal ?? undefined,
                })
                if (!response.ok) {
                    this.invalidateRejectedToken(response.status)
                    const body = await nonOkResponseText(response)
                    this.recordResponse(url, response, body)
                    return {
                        ok: false,
                        error: nonOkErrorText(response.status, body),
                        transient: isTransientStatus(response.status),
                    } as const
                }
                // Direct read so an abort / mid-body reset is retried (or routed
                // to the cancel path) by callWithTransient.
                const body = await response.text()
                this.recordResponse(url, response, body)
                let payload: unknown
                try {
                    payload = JSON.parse(body)
                } catch {
                    payload = undefined
                }
                if (!isRecord(payload)) {
                    return {
                        ok: false,
                        error: body.trim().length > 0 ? body : 'Invalid Cloud Storage list response',
                        transient: false,
                    } as const
                }
                return { ok: true, value: payload } as const
            }, options.signal, retryTransient)
            if (result.ok === false) {
                return result.bail
                    ? { ok: false, message: result.error, bail: result.bail }
                    : { ok: false, message: result.error }
            }

            const items = pageItems(result.value)
            for (const item of items) {
                if (!isRecord(item) || typeof item.name !== 'string') continue
                // Defense in depth: never download an object outside the prefix
                // we asked for, whatever a proxy or the API returns.
                if (!item.name.startsWith(`${directory}/`)) continue
                if (isPredictionsFile(item.name)) names.push(item.name)
            }
            const nextPageToken = isRecord(result.value) ? result.value.nextPageToken : undefined
            if (typeof nextPageToken !== 'string' || nextPageToken.length === 0) break
            pageToken = nextPageToken
        }
        return { ok: true, names: names.sort(comparePredictionFiles) }
    }

    private async downloadPredictionFile(
        name: string,
        options: { signal?: AbortSignal | null },
        retryTransient = true,
    ): Promise<GcsDownloadResult> {
        const url = downloadObjectUrl(this.target.output.bucket, name)
        const result = await this.callWithTransient(async () => {
            const headers = await this.authHeaders()
            this.lastHeaders = headers
            const response = await this.fetchImpl(url, {
                method: 'GET',
                headers,
                signal: this.cancelRequested || this.remoteTerminal ? undefined : options.signal ?? undefined,
            })
            if (!response.ok) {
                this.invalidateRejectedToken(response.status)
                const body = await nonOkResponseText(response)
                this.recordResponse(url, response, body)
                return {
                    ok: false,
                    error: nonOkErrorText(response.status, body),
                    transient: isTransientStatus(response.status),
                } as const
            }
            // Direct read: a mid-body reset on a large predictions file must be
            // retried transiently, not parsed as an empty result.
            const body = await response.text()
            this.recordResponse(url, response, body)
            return { ok: true, value: body } as const
        }, options.signal, retryTransient)
        if (result.ok === false) {
            return result.bail
                ? { ok: false, message: result.error, bail: result.bail }
                : { ok: false, message: result.error }
        }
        return { ok: true, body: result.value }
    }
}

function jobErrorMessage(error: unknown): string {
    if (isRecord(error)) {
        if (typeof error.message === 'string' && error.message.length > 0) return error.message
        return ''
    }
    if (typeof error === 'string' && error.length > 0) return error
    return ''
}

function parsePredictionLines(body: string): VertexBatchOutputResult | undefined {
    for (const line of body.split('\n')) {
        if (line.trim().length === 0) continue
        let record: unknown
        try {
            record = JSON.parse(line)
        } catch {
            continue
        }
        if (!isRecord(record)) continue

        const rowError = predictionRowError(record)
        if (rowError !== undefined) return { kind: 'row-error', message: rowError }

        const response = record.response
        if (isRecord(response) && (Array.isArray(response.candidates) || response.promptFeedback !== undefined)) {
            try {
                return { kind: 'success', response: parseGeminiResponse(response) }
            } catch (e) {
                return { kind: 'fail', message: errorText(e) }
            }
        }
    }
    return undefined
}

// A row-level failure is reported in `status` (a JSON string on the wire, or an
// object on some API versions) and/or `error`; the HTTP response itself is 200.
function predictionRowError(record: Record<string, unknown>): string | undefined {
    const status = record.status
    if (typeof status === 'string') {
        if (status.trim().length === 0) {
            // No row error; fall through to `error`.
        } else {
            let parsed: unknown
            try {
                parsed = JSON.parse(status)
            } catch {
                // Not JSON: use the raw status text below.
            }
            const code = isRecord(parsed) ? parsed.code : undefined
            const message = isRecord(parsed) && typeof parsed.message === 'string' ? parsed.message : ''
            if (isRecord(parsed) && message.trim().length > 0) {
                return `Vertex batch request failed: ${cleanRowErrorMessage(message)}`
                    + (typeof code === 'number' ? ` (code ${code})` : '')
            }
            // gRPC OK ('{"code":0}', '{"code":0,"message":""}') is no row
            // error, as in the object branch; fall through to `error`. Any
            // other status keeps its raw text.
            const grpcOk = isRecord(parsed)
                && (code === 0 || code === undefined)
                && Object.keys(parsed).every((key) => key === 'code' || key === 'message')
            if (!grpcOk) return truncate(status, 2000)
        }
    } else if (isRecord(status)) {
        const code = status.code
        const message = typeof status.message === 'string' ? status.message : undefined
        if ((typeof code === 'number' && code !== 0) || (message !== undefined && message.trim().length > 0)) {
            if (message !== undefined && message.trim().length > 0) return truncate(message, 2000)
            return truncate(JSON.stringify(status), 2000)
        }
        // A status object without an error still leaves `error` to check below.
    }

    if (record.error !== undefined && record.error !== null) {
        const error = record.error
        if (typeof error === 'string') {
            return error.trim().length > 0 ? truncate(error, 2000) : ROW_ERROR_MESSAGE
        }
        if (isRecord(error)) {
            if (typeof error.message === 'string' && error.message.length > 0) return truncate(error.message, 2000)
            return truncate(JSON.stringify(error), 2000)
        }
        return truncate(String(error), 2000)
    }
    return undefined
}

// Row errors carry the backend's debug trail after the user-facing sentence
// ("…; Error raised from operator …\nSource Locations: …"); keep the sentence.
function cleanRowErrorMessage(message: string): string {
    const firstLine = message.split('\n')[0]
    const cleaned = firstLine.replace(/;\s*Error raised from operator.*$/, '').trim()
    return truncate(cleaned.length > 0 ? cleaned : message, 2000)
}

function truncate(value: string, max: number): string {
    return value.length > max ? value.slice(0, max) : value
}

export async function submitVertexGeminiBatchJob(
    options: VertexGeminiBatchSubmitOptions,
): Promise<{ ok: true; job: VertexGeminiBatchJob } | { ok: false; error: string }> {
    const now = options.now ?? Date.now
    const submittedAt = now()
    const target = options.target
    let createBody: Record<string, unknown>
    let batchBody: Record<string, unknown>
    let customHeaders: Record<string, string>
    try {
        assertVertexBatchCustomId(options.customId)
        batchBody = toVertexBatchRequest(options.body)
        createBody = vertexBatchCreateBody(target, options.customId)
        customHeaders = pickCustomRequestHeaders(options.headers)
    } catch (e) {
        const error = errorText(e)
        emitBatchRequestLog(options.onRequestLog, {
            phase: 'submit',
            startedAt: submittedAt,
            durationMs: Math.max(0, now() - submittedAt),
            url: target.endpoint.jobsUrl,
            method: 'POST',
            requestHeaders: {},
            requestBody: '',
            success: false,
            aborted: false,
            errorMessage: error,
        })
        return { ok: false, error }
    }
    // Only once the id is known-safe: a non-string id used to crash the GCS
    // path join before validation ran.
    const objectBase = joinGcsPath(target.output.prefix, options.customId)
    const inputUri = gcsUri(target.output.bucket, joinGcsPath(objectBase, 'input.jsonl'))
    const uploadUrl = uploadObjectUrl(target.output.bucket, joinGcsPath(objectBase, 'input.jsonl'))
    const requestBody = JSON.stringify({ job: createBody, input: { uri: inputUri, request: batchBody } })
    const logSubmit = (outcome: {
        url: string
        headers: Record<string, string>
        success: boolean
        status?: number
        body?: string
        type?: string
        error?: string
        aborted?: boolean
    }): void => {
        emitBatchRequestLog(options.onRequestLog, {
            phase: 'submit',
            startedAt: submittedAt,
            durationMs: Math.max(0, now() - submittedAt),
            url: outcome.url,
            method: 'POST',
            requestHeaders: outcome.headers,
            requestBody,
            status: outcome.status,
            success: outcome.success,
            aborted: outcome.aborted === true,
            responseBody: outcome.body,
            responseType: outcome.type,
            errorMessage: outcome.error,
        })
    }

    // Submit is deliberately not retried: a lost create response could leave a
    // billing job we cannot cancel, so the caller decides what to do instead.
    let uploadHeaders: Record<string, string>
    try {
        uploadHeaders = { ...(await options.authHeaders()), 'Content-Type': 'application/jsonl' }
    } catch (e) {
        const error = errorText(e)
        logSubmit({ url: target.endpoint.jobsUrl, headers: {}, success: false, error })
        return { ok: false, error }
    }
    let uploadResponse: Response
    try {
        uploadResponse = await options.fetchImpl(uploadUrl, {
            method: 'POST',
            headers: uploadHeaders,
            body: vertexBatchInputLine(batchBody),
        })
    } catch (e) {
        const error = errorText(e)
        logSubmit({ url: uploadUrl, headers: uploadHeaders, success: false, error, aborted: isAbortError(e) })
        return { ok: false, error }
    }
    invalidateRejectedToken(options.authHeaders, uploadResponse.status)
    const uploadBody = await safeResponseText(uploadResponse)
    if (!uploadResponse.ok) {
        const error = uploadBody.trim().length > 0
            ? `Vertex batch input upload failed (HTTP ${uploadResponse.status}): ${uploadBody}`
            : `Vertex batch input upload failed (HTTP ${uploadResponse.status})`
        logSubmit({
            url: uploadUrl,
            headers: uploadHeaders,
            success: false,
            status: uploadResponse.status,
            body: uploadBody,
            type: uploadResponse.headers.get('content-type') ?? undefined,
            error,
        })
        return { ok: false, error }
    }

    let createHeaders: Record<string, string>
    let createLogHeaders: Record<string, string>
    try {
        const providerHeaders = { ...(await options.authHeaders()), 'Content-Type': 'application/json' }
        createHeaders = { ...customHeaders, ...providerHeaders }
        createLogHeaders = { ...redactHeaderValues(customHeaders), ...providerHeaders }
    } catch (e) {
        const error = errorText(e)
        logSubmit({ url: target.endpoint.jobsUrl, headers: {}, success: false, error })
        return { ok: false, error }
    }
    const gatewayFetch = options.gatewayFetchImpl ?? options.fetchImpl
    let createResponse: Response
    try {
        createResponse = await gatewayFetch(target.endpoint.jobsUrl, {
            method: 'POST',
            headers: createHeaders,
            body: JSON.stringify(createBody),
        })
    } catch (e) {
        const error = redactHeaderValuesFromText(errorText(e), customHeaders)
        logSubmit({
            url: target.endpoint.jobsUrl,
            headers: createLogHeaders,
            success: false,
            error,
            aborted: isAbortError(e),
        })
        return { ok: false, error }
    }
    invalidateRejectedToken(options.authHeaders, createResponse.status)
    const createResponseBody = await safeResponseText(createResponse)
    const safeCreateResponseBody = redactHeaderValuesFromText(createResponseBody, customHeaders)
    const createResponseType = createResponse.headers.get('content-type') ?? undefined
    if (!createResponse.ok) {
        const error = safeCreateResponseBody.trim().length > 0
            ? safeCreateResponseBody
            : `HTTP ${createResponse.status}`
        logSubmit({
            url: target.endpoint.jobsUrl,
            headers: createLogHeaders,
            success: false,
            status: createResponse.status,
            body: safeCreateResponseBody,
            type: createResponseType,
            error,
        })
        return { ok: false, error }
    }
    let payload: unknown
    try {
        payload = JSON.parse(createResponseBody)
    } catch {
        payload = undefined
    }
    const jobName = isRecord(payload) && typeof payload.name === 'string' ? payload.name : ''
    if (!isValidVertexBatchJobName(jobName)) {
        const error = 'No valid job name returned from Vertex batch request'
        logSubmit({
            url: target.endpoint.jobsUrl,
            headers: createLogHeaders,
            success: false,
            status: createResponse.status,
            body: safeCreateResponseBody,
            type: createResponseType,
            error,
        })
        return { ok: false, error }
    }
    logSubmit({
        url: target.endpoint.jobsUrl,
        headers: createLogHeaders,
        success: true,
        status: createResponse.status,
        body: safeCreateResponseBody,
        type: createResponseType,
    })
    return {
        ok: true,
        job: new VertexGeminiBatchJob(
            options.customId,
            jobName,
            target,
            options.authHeaders,
            options.fetchImpl,
            {
                pollMs: options.pollMs,
                timeoutMs: options.timeoutMs,
                sleep: options.sleep,
                now: options.now,
                onRequestLog: options.onRequestLog,
                submittedAt,
                requestBody,
                requestHeaders: createLogHeaders,
                headers: customHeaders,
                gatewayFetchImpl: options.gatewayFetchImpl,
            },
        ),
    }
}

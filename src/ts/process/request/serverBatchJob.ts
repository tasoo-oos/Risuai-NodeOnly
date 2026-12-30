import { parseAnthropicMessage, parseGeminiResponse, type AdapterChatResponse } from 'src/ts/preset/adapter'
import { formatReasoningParts } from 'src/ts/preset/adapter/reasoning'
import { emitBatchRequestLog, type BatchRequestLog } from './batchRequestLog'
import { authHeader } from './jobFetch'
import { parseVertexDeferredResponse, VERTEX_GEMINI_DEFERRED } from './vertexGeminiDeferred'
import {
    TransientOutage,
    type ProviderBatchJob,
    type ProviderBatchMessageResult,
    type ProviderJobResult,
    type ProviderJobStatus,
    type ProviderJobWaitOptions,
} from './providerJob'

// Client half of a durable server-side batch job (model-jobs.cjs).
//
// The browser still resolves the preset and builds the provider batch payload,
// but the server submits it, polls it, cancels it and stores the final answer.
// The browser only watches `/api/model-jobs/:id`: refreshing the tab (or
// opening another device) no longer loses a batch that is already running —
// recovery reattaches to the same server row, and the answer is slotted into
// the chat when it lands.
//
// The provider wire protocol lives on the server (server/node/batch-jobs.cjs);
// this class is a thin status/result observer. It intentionally keeps polling
// after its AbortSignal fires: Stop asks the server to cancel, and the batch
// stays in 'cancel-requested' until the provider confirms — never an 8-second
// force-release.

export const SERVER_BATCH_POLL_MS = 3_000
// Bounded per-request reads: a hung status/claim/cancel call must release the
// wait promise; a large result download gets a longer budget. Injectable for
// fast tests.
export const SERVER_BATCH_STATUS_TIMEOUT_MS = 15_000
export const SERVER_BATCH_RESULT_TIMEOUT_MS = 120_000
export const SERVER_BATCH_CLAIM_TIMEOUT_MS = 15_000
export const SERVER_BATCH_CANCEL_TIMEOUT_MS = 15_000
// If the local server cannot be reached for this long, release the send
// (silently for a cancellation) instead of holding the chat busy forever. The
// durable job keeps running server-side and recovery collects the answer.
// The window is measured in active time (TransientOutage), not wall-clock
// time: a suspended tab (screen lock, backgrounded mobile browser) freezes the
// loop, and on resume the first read usually fails because the network is
// still coming back. Measuring from the last success would then give up on
// that single failure, although the batch finished normally and recovery slots
// the answer in seconds later. Slow failures still count in full, so the bound
// stays about ten minutes even when every read hangs on a proxy timeout.
export const SERVER_BATCH_STATUS_LOST_MS = 10 * 60 * 1000
const SERVER_BATCH_MAX_RESULT_BYTES = 32 * 1024 * 1024
const SERVER_BATCH_JOB_STATUSES: ReadonlySet<unknown> = new Set(['running', 'done', 'failed', 'aborted'])

export interface ServerBatchSubmitLog {
    url: string
    method?: string
    status?: number
    success: boolean
    responseBody?: string
    responseType?: string
    error?: string
    startedAt?: number
    durationMs?: number
}

export interface ServerBatchResultLog {
    url?: string
    method?: string
    status?: number
    responseType?: string
    startedAt?: number
    durationMs?: number
    aborted?: boolean
    error?: string
}

export interface ServerBatchJobRecord {
    id: string
    chatId: string
    generationId?: string | null
    adapterKind?: string | null
    model?: string | null
    modelLabel?: string | null
    status: 'running' | 'done' | 'failed' | 'aborted'
    error?: string
    batchProvider?: string
    batchState?: string
    batchMessage?: string
    batchCancelRequested?: boolean
    batchDeadlineAt?: number
    batchSubmit?: ServerBatchSubmitLog
    batchResult?: ServerBatchResultLog
    createdAt?: number
    endedAt?: number
}

export interface ServerBatchJobOptions {
    provider: string
    adapterKind: string
    createdAt?: number
    /** Constant poll cadence while waiting; injectable for tests. */
    pollMs?: number
    statusTimeoutMs?: number
    resultTimeoutMs?: number
    claimTimeoutMs?: number
    cancelTimeoutMs?: number
    sleep?: (ms: number) => Promise<void>
    fetchImpl?: typeof fetch
    onRequestLog?: (entry: BatchRequestLog) => void
    auxiliary?: boolean
    extractText?: (text: string) => string
    parseToolAction?: (journal: unknown) => AdapterChatResponse
    /** Request/log context from the submitted batch (headers + body are
     *  client-side only and are repeated on the result row). */
    requestLog?: {
        batchUrl: string
        requestHeaders: Record<string, string>
        requestBody: string
    }
}

export interface ServerBatchCreateRequest {
    provider: 'anthropic' | 'vertex-gemini' | typeof VERTEX_GEMINI_DEFERRED
    chatId: string
    generationId: string
    kind?: 'main' | 'aux'
    extractJson?: string
    toolUse?: true
    previousJobId?: string
    adapterKind: string
    model?: string
    modelLabel?: string
    inputTokens?: number
    outputTokens?: number
    maxContext?: number
    /** The live run risuEscape()s the answer (chat escapeOutput); recorded
     *  so a recovered answer is escaped the same way. */
    escapeOutput?: boolean
    /** The batch result is a continuation of a previous assistant message. */
    isContinue?: boolean
    timeoutMs?: number
    customId: string
    // Anthropic
    batchUrl?: string
    headers?: Record<string, string>
    body?: string | Record<string, unknown>
    // Vertex
    apiRoot?: string
    jobsUrl?: string
    modelPath?: string
    output?: { bucket: string; prefix: string }
    serviceAccountJson?: string
}

export type ServerBatchCreateOutcome =
    | { kind: 'created'; jobId: string; submit?: ServerBatchSubmitLog }
    | { kind: 'unavailable' }
    | { kind: 'error'; error: string; jobId?: string; submit?: ServerBatchSubmitLog }

function sleepDefault(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

// A read failure the poll loop must not retry: the job is gone, or the server
// answered with a definitive client error / an oversized result.
class ServerBatchReadError extends Error {
    constructor(message: string, readonly permanent: boolean) {
        super(message)
        this.name = 'ServerBatchReadError'
    }
}

function isTerminalStatus(status: ProviderJobStatus): boolean {
    return status.state === 'succeeded' || status.state === 'failed'
        || status.state === 'canceled' || status.state === 'expired'
}

function batchStatusFromRecord(job: ServerBatchJobRecord): ProviderJobStatus {
    switch (job.batchState) {
        case 'submitted':
            return { state: 'submitted', message: job.batchMessage }
        case 'queued':
            return { state: 'queued', message: job.batchMessage }
        case 'cancel-requested':
            return { state: 'cancel-requested', message: job.batchMessage }
        case 'running':
            return { state: 'running', message: job.batchMessage }
        default:
            return { state: 'running', message: job.batchMessage }
    }
}

export class ServerBatchJob implements ProviderBatchJob {
    readonly provider: string
    readonly kind = 'server-batch'
    readonly createdAt: number
    private status: ProviderJobStatus
    private readonly label: 'Batch' | 'Deferred'
    private resultPromise?: Promise<ProviderBatchMessageResult>
    private readonly pollMs: number
    private readonly statusTimeoutMs: number
    private readonly resultTimeoutMs: number
    private readonly claimTimeoutMs: number
    private readonly cancelTimeoutMs: number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly fetchImpl: typeof fetch
    private readonly onRequestLog?: (entry: BatchRequestLog) => void
    private readonly requestLog?: ServerBatchJobOptions['requestLog']
    private readonly auxiliary: boolean
    private readonly extractText?: (text: string) => string
    private readonly parseToolAction?: (journal: unknown) => AdapterChatResponse
    private cancelRequested = false
    private cancelSent = false
    private settled = false
    private resultLogged = false

    constructor(
        readonly id: string,
        private readonly adapterKind: string,
        options: ServerBatchJobOptions,
    ) {
        this.provider = options.provider
        this.label = adapterKind === VERTEX_GEMINI_DEFERRED ? 'Deferred' : 'Batch'
        this.status = { state: 'submitted', message: `${this.label} submitted` }
        this.createdAt = options.createdAt ?? Date.now()
        this.pollMs = options.pollMs ?? SERVER_BATCH_POLL_MS
        this.statusTimeoutMs = options.statusTimeoutMs ?? SERVER_BATCH_STATUS_TIMEOUT_MS
        this.resultTimeoutMs = options.resultTimeoutMs ?? SERVER_BATCH_RESULT_TIMEOUT_MS
        this.claimTimeoutMs = options.claimTimeoutMs ?? SERVER_BATCH_CLAIM_TIMEOUT_MS
        this.cancelTimeoutMs = options.cancelTimeoutMs ?? SERVER_BATCH_CANCEL_TIMEOUT_MS
        this.sleep = options.sleep ?? sleepDefault
        // Calling an unbound Window.fetch as this.fetchImpl() passes the job
        // as its receiver, so browsers reject every poll before it reaches Node.
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
        this.onRequestLog = options.onRequestLog
        this.requestLog = options.requestLog
        this.auxiliary = options.auxiliary === true
        this.extractText = options.extractText
        this.parseToolAction = options.parseToolAction
    }

    getStatus(): ProviderJobStatus {
        return this.status
    }

    private setStatus(status: ProviderJobStatus, onStatus?: (status: ProviderJobStatus) => void): void {
        this.status = status
        try {
            onStatus?.(status)
        } catch (error) {
            // A throwing status listener must never fail the job.
            console.error('[ModelPreset] server batch status callback failed', error)
        }
    }

    async cancel(): Promise<void> {
        if (this.settled || isTerminalStatus(this.status)) return
        this.cancelRequested = true
        this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the provider' })
        await this.requestCancel()
    }

    private async requestCancel(): Promise<void> {
        if (this.cancelSent) return
        this.cancelSent = true
        try {
            const res = await this.withRequestTimeout('cancel', this.cancelTimeoutMs, async (signal) => {
                return this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/cancel`, {
                    method: 'POST',
                    headers: await authHeader(),
                    signal,
                })
            })
            if (!res.ok) this.cancelSent = false
        } catch {
            // Retried on the next poll tick while the job is still running.
            this.cancelSent = false
        }
    }

    private async withRequestTimeout<T>(
        label: string,
        timeoutMs: number,
        run: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                controller.abort()
                reject(new Error(`${this.label} ${label} request timed out`))
            }, timeoutMs)
        })
        const operation = run(controller.signal)
        // The race observes an early rejection; also mark it handled so a
        // late rejection after the timeout cannot become unhandled.
        operation.catch(() => {})
        try {
            return await Promise.race([operation, timeout])
        } finally {
            if (timer !== undefined) clearTimeout(timer)
        }
    }

    async wait(options: ProviderJobWaitOptions = {}): Promise<ProviderJobResult> {
        const response = await this.waitForResponse(options)
        if (response.type !== 'success') return response
        return {
            type: 'success',
            result: formatReasoningParts(response.response.reasoning) + response.response.text,
            ...(this.adapterKind === VERTEX_GEMINI_DEFERRED && {
                finishReason: response.response.finishReason,
                usage: response.response.usage,
            }),
        }
    }

    waitForResponse(options: ProviderJobWaitOptions = {}): Promise<ProviderBatchMessageResult> {
        // Concurrent/repeated callers share one poll loop: two loops would
        // clobber status and both fetch the result.
        if (!this.resultPromise) this.resultPromise = this.pollUntilDone(options)
        return this.resultPromise
    }

    private async pollUntilDone(options: ProviderJobWaitOptions): Promise<ProviderBatchMessageResult> {
        const canceled = `${this.label} canceled`
        const signal = options.signal ?? undefined
        const onStatus = options.onStatus
        const statusFailures = new TransientOutage(SERVER_BATCH_STATUS_LOST_MS)
        const resultFailures = new TransientOutage(SERVER_BATCH_STATUS_LOST_MS)
        if (signal?.aborted) {
            this.cancelRequested = true
            this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the provider' }, onStatus)
            void this.requestCancel()
        }
        const abortHandler = () => {
            // A Stop that lands while a finished result is being claimed must
            // not regress the terminal status or cancel a completed job.
            if (isTerminalStatus(this.status)) return
            this.cancelRequested = true
            this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the provider' }, onStatus)
            void this.requestCancel()
        }
        signal?.addEventListener('abort', abortHandler, { once: true })
        try {
            while (true) {
                if (signal?.aborted) this.cancelRequested = true
                // One delivery attempt per tick (also for a standalone
                // cancel() whose request failed during a status outage).
                if (this.cancelRequested && !this.cancelSent) await this.requestCancel()
                let job: ServerBatchJobRecord
                try {
                    job = await this.fetchJob()
                    statusFailures.reset()
                } catch (error) {
                    if (error instanceof ServerBatchReadError && error.permanent) {
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                            return { type: 'canceled', result: canceled }
                        }
                        this.setStatus({ state: 'failed', message: error.message }, onStatus)
                        this.emitResultLog({} as ServerBatchJobRecord, { success: false, aborted: false, error: error.message })
                        return { type: 'fail', result: error.message }
                    }
                    if (this.cancelRequested) {
                        this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the server' }, onStatus)
                    }
                    // A status blip must not lose the batch: the server owns it
                    // and recovery can still collect the answer, so keep polling.
                    console.warn('[ModelPreset] server batch status unavailable', errorText(error))
                    statusFailures.fail(Date.now())
                    if (statusFailures.lost()) {
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: 'Cancel requested; the server will finish it' }, onStatus)
                            return { type: 'canceled', result: canceled }
                        }
                        const message = this.auxiliary ? `${this.label} status unavailable` : `${this.label} status unavailable; the answer will be recovered when the server is reachable`
                        this.setStatus({ state: 'failed', message }, onStatus)
                        return { type: 'fail', result: message }
                    }
                    await this.sleep(this.pollMs)
                    continue
                }

                // A cancel from another tab/device is authoritative too.
                if (job.batchCancelRequested === true || job.batchState === 'cancel-requested') {
                    this.cancelRequested = true
                }

                if (job.status === 'running') {
                    const mapped = batchStatusFromRecord(job)
                    if (!this.cancelRequested) this.setStatus(mapped, onStatus)
                    else if (mapped.state === 'cancel-requested') this.setStatus(mapped, onStatus)
                    await this.sleep(this.pollMs)
                    continue
                }

                // Stop wins over a completion race: discard the answer, as the
                // server does for a batch that finished after the request.
                if (job.status === 'done' && !this.cancelRequested) {
                    let text: string
                    try {
                        text = await this.fetchResult()
                        resultFailures.reset()
                    } catch (error) {
                        console.warn('[ModelPreset] server batch result unavailable', errorText(error))
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                            this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                            await this.claim()
                            return { type: 'canceled', result: canceled }
                        }
                        if (error instanceof ServerBatchReadError && error.permanent) {
                            this.setStatus({ state: 'failed', message: error.message }, onStatus)
                            this.emitResultLog(job, { success: false, aborted: false, error: error.message })
                            await this.claim()
                            return { type: 'fail', result: error.message }
                        }
                        resultFailures.fail(Date.now())
                        if (resultFailures.lost()) {
                            const message = this.auxiliary ? `${this.label} result unavailable` : `${this.label} result unavailable; it will be recovered when the server is reachable`
                            this.setStatus({ state: 'failed', message }, onStatus)
                            return { type: 'fail', result: message }
                        }
                        await this.sleep(this.pollMs)
                        continue
                    }
                    // Stop may have landed while the result was downloading.
                    if (this.cancelRequested) {
                        this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                        await this.claim()
                        return { type: 'canceled', result: canceled }
                    }
                    let response: AdapterChatResponse
                    try {
                        const journal = this.parseToolAction ? JSON.parse(text) : undefined
                        response = this.parseToolAction && journal?.status === 'requires_action'
                            ? this.parseToolAction(journal) : parseServerBatchResult(this.adapterKind, text)
                        if (this.extractText && !response.toolCalls?.length) response.text = this.extractText(response.text)
                    } catch (error) {
                        const message = this.parseToolAction ? 'Gemini Deferred: invalid tool job result' : errorText(error)
                        this.setStatus({ state: 'failed', message }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: false, error: message })
                        await this.claim()
                        return { type: 'fail', result: message }
                    }
                    // Terminal before the claim, so the abort handler does not
                    // regress the status while the claim is in flight.
                    this.setStatus({ state: 'succeeded', message: `${this.label} completed` }, onStatus)
                    // Tool calls are side effects: the live caller must win the
                    // exclusive server claim BEFORE any MCP tool runs. A stale
                    // or already-collected action fails closed; it is never
                    // retried and never handed to the tool loop.
                    const claimsAction = !!response.toolCalls?.length
                    const claimResult = claimsAction ? await this.claimExclusive() : undefined
                    if (!claimsAction) await this.claim()
                    if (signal?.aborted) {
                        // Stop landed during the claim. Stop wins (the send
                        // discards the answer), so also record the cancel: if
                        // the claim request failed, the server then marks the
                        // unclaimed row canceled and boot recovery does not
                        // slot the stopped answer in later.
                        this.cancelRequested = true
                        await this.requestCancel()
                        this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                        return { type: 'canceled', result: canceled }
                    }
                    if (claimResult !== undefined && claimResult !== 'claimed') {
                        const message = claimResult === 'not-claimed'
                            ? 'Gemini Deferred tool action is no longer available'
                            : 'Gemini Deferred tool action claim failed'
                        this.setStatus({ state: 'failed', message }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: false, error: message })
                        return { type: 'fail', result: message }
                    }
                    this.emitResultLog(job, { success: true, aborted: false,
                        // Deferred tool-enabled final answers keep the raw
                        // enriched provider journal JSON (metadata + steps);
                        // intermediate tool journals must never be exposed.
                        responseBody: this.parseToolAction && response.toolCalls?.length ? '[tool actions omitted]' : text,
                        usage: response.usage })
                    return { type: 'success', response }
                }

                if (job.status === 'done' && this.cancelRequested) {
                    // Cancelled before we collected it: do not surface the
                    // answer. Claim so boot recovery does not slot it in later.
                    this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                    this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                    await this.claim()
                    return { type: 'canceled', result: canceled }
                }

                if (job.status === 'aborted') {
                    this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                    this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                    return { type: 'canceled', result: canceled }
                }

                // A failure after Stop is still the cancellation the user asked
                // for, as in every other terminal branch.
                if (this.cancelRequested) {
                    this.setStatus({ state: 'canceled', message: canceled }, onStatus)
                    this.emitResultLog(job, { success: false, aborted: true, error: canceled })
                    await this.claim()
                    return { type: 'canceled', result: canceled }
                }
                const message = job.error || `${this.label} job failed`
                this.setStatus({ state: 'failed', message }, onStatus)
                this.emitResultLog(job, { success: false, aborted: false, error: message })
                await this.claim()
                return { type: 'fail', result: message }
            }
        } finally {
            this.settled = true
            signal?.removeEventListener('abort', abortHandler)
        }
    }

    private async fetchJob(): Promise<ServerBatchJobRecord> {
        return this.withRequestTimeout('status', this.statusTimeoutMs, async (signal) => {
            const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}`, {
                headers: await authHeader(),
                cache: 'no-store',
                signal,
            })
            if (res.status === 404) throw new ServerBatchReadError(`${this.label} job not found`, true)
            if (!res.ok) {
                throw new ServerBatchReadError(
                    `${this.label.toLowerCase()} status HTTP ${res.status}`,
                    res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
                )
            }
            // A proxy/login page can answer 200 with something that is not a job
            // row (`null`, `{"error":...}`, HTML): retry it like any status blip
            // instead of crashing on it or failing a running batch.
            let payload: unknown
            try {
                payload = await res.json()
            } catch (error) {
                throw new ServerBatchReadError(`Invalid ${this.label.toLowerCase()} status response: ${errorText(error)}`, false)
            }
            if (
                payload === null || typeof payload !== 'object' || Array.isArray(payload)
                || !SERVER_BATCH_JOB_STATUSES.has((payload as { status?: unknown }).status)
            ) {
                throw new ServerBatchReadError(`Invalid ${this.label.toLowerCase()} status response`, false)
            }
            return payload as ServerBatchJobRecord
        })
    }

    private async fetchResult(): Promise<string> {
        return this.withRequestTimeout('result', this.resultTimeoutMs, async (signal) => {
            const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/stream`, {
                headers: await authHeader(),
                cache: 'no-store',
                signal,
            })
            if (!res.ok) {
                throw new ServerBatchReadError(
                    `${this.label.toLowerCase()} result HTTP ${res.status}`,
                    res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
                )
            }
            const text = await res.text()
            if (text.length > SERVER_BATCH_MAX_RESULT_BYTES) {
                throw new ServerBatchReadError(`${this.label} result is too large`, true)
            }
            return text
        })
    }

    // Deliberately ignores the server's compare-and-swap result for ordinary
    // final answers: even when another tab already collected the job, this
    // live send still delivers its answer. A claim by a tab that never slotted
    // it (a stale tab that did not know the chat) would otherwise lose the
    // reply; a duplicate is the lesser failure, and the recovery hand-off
    // grace makes it rare. Tool actions use claimExclusive() instead because
    // executing their side effects twice is unacceptable.
    private async claim(): Promise<void> {
        await this.claimExclusive()
    }

    private async claimExclusive(): Promise<'claimed' | 'not-claimed' | 'error'> {
        try {
            return await this.withRequestTimeout('claim', this.claimTimeoutMs, async (signal) => {
                const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/claim`, {
                    method: 'POST',
                    headers: await authHeader(),
                    signal,
                })
                if (!res.ok) return 'error' as const
                let payload: unknown
                try {
                    payload = await res.json()
                } catch {
                    return 'error' as const
                }
                return (payload as { claimed?: unknown } | null)?.claimed === true ? 'claimed' as const : 'not-claimed' as const
            })
        } catch {
            return 'error'
        }
    }

    private emitResultLog(
        job: ServerBatchJobRecord,
        outcome: { success: boolean; aborted: boolean; responseBody?: string; error?: string; usage?: AdapterChatResponse['usage'] },
    ): void {
        if (this.resultLogged) return
        this.resultLogged = true
        const server = job.batchResult
        const log: BatchRequestLog = {
            phase: 'result',
            startedAt: this.createdAt,
            // The row's endedAt covers the whole provider job; the stored
            // result log's duration is only the download step.
            durationMs: typeof job.endedAt === 'number' && typeof job.createdAt === 'number'
                ? Math.max(0, job.endedAt - job.createdAt)
                : (server?.durationMs ?? Math.max(0, Date.now() - this.createdAt)),
            url: server?.url ?? this.requestLog?.batchUrl ?? '',
            method: 'GET',
            requestHeaders: this.requestLog?.requestHeaders ?? {},
            requestBody: this.requestLog?.requestBody ?? '',
            status: server?.status,
            success: outcome.success,
            aborted: outcome.aborted,
            responseBody: outcome.responseBody,
            responseType: server?.responseType,
            errorMessage: outcome.error,
            usage: outcome.usage,
        }
        emitBatchRequestLog(this.onRequestLog, log)
    }
}

function parseServerBatchResult(adapterKind: string, text: string): AdapterChatResponse {
    const raw: unknown = JSON.parse(text)
    if (adapterKind === 'anthropic-messages') return parseAnthropicMessage(raw)
    if (adapterKind === 'google-gemini') return parseGeminiResponse(raw)
    if (adapterKind === VERTEX_GEMINI_DEFERRED) return parseVertexDeferredResponse(raw)
    throw new Error(`Cannot read a batch result for adapter '${adapterKind}'`)
}

// Create a durable batch job. A missing endpoint (older server) is reported as
// 'unavailable' so the caller can fall back to the browser-side path; every
// other failure surfaces to the user, because falling back after a lost
// response could submit a second billed batch.
export async function createServerBatchJob(request: ServerBatchCreateRequest): Promise<ServerBatchCreateOutcome> {
    let res: Response
    try {
        res = await fetch('/api/model-jobs/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...await authHeader() },
            body: JSON.stringify(request),
        })
    } catch (error) {
        return { kind: 'error', error: errorText(error) }
    }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
        return { kind: 'unavailable' }
    }
    let payload: { jobId?: unknown; submit?: ServerBatchSubmitLog; error?: unknown } | undefined
    try {
        payload = await res.json()
    } catch {
        payload = undefined
    }
    if (!res.ok) {
        return {
            kind: 'error',
            error: typeof payload?.error === 'string' ? payload.error : `HTTP ${res.status}`,
            jobId: typeof payload?.jobId === 'string' ? payload.jobId : undefined,
            submit: payload?.submit,
        }
    }
    if (typeof payload?.jobId !== 'string' || payload.jobId.length === 0) {
        return { kind: 'error', error: 'No job id returned from the server' }
    }
    return { kind: 'created', jobId: payload.jobId, submit: payload.submit }
}

export function serverBatchJobFromCreate(
    outcome: Extract<ServerBatchCreateOutcome, { kind: 'created' }>,
    options: ServerBatchJobOptions,
): ServerBatchJob {
    return new ServerBatchJob(outcome.jobId, options.adapterKind, options)
}

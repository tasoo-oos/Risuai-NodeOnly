import { parseAnthropicMessage, parseGeminiResponse, type AdapterChatResponse } from 'src/ts/preset/adapter'
import { formatReasoningParts } from 'src/ts/preset/adapter/reasoning'
import { emitBatchRequestLog, type BatchRequestLog } from './batchRequestLog'
import { authHeader } from './jobFetch'
import type {
    ProviderBatchJob,
    ProviderBatchMessageResult,
    ProviderJobResult,
    ProviderJobStatus,
    ProviderJobWaitOptions,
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

export const SERVER_BATCH_POLL_MS = 5_000
// If the local server cannot be reached for this long, release the send
// (silently for a cancellation) instead of holding the chat busy forever. The
// durable job keeps running server-side and recovery collects the answer.
const SERVER_BATCH_STATUS_LOST_MS = 10 * 60 * 1000
const SERVER_BATCH_MAX_RESULT_BYTES = 32 * 1024 * 1024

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
    sleep?: (ms: number) => Promise<void>
    fetchImpl?: typeof fetch
    onRequestLog?: (entry: BatchRequestLog) => void
    /** Request/log context from the submitted batch (headers + body are
     *  client-side only and are repeated on the result row). */
    requestLog?: {
        batchUrl: string
        requestHeaders: Record<string, string>
        requestBody: string
    }
}

export interface ServerBatchCreateRequest {
    provider: 'anthropic' | 'vertex-gemini'
    chatId: string
    generationId: string
    adapterKind: string
    model?: string
    modelLabel?: string
    inputTokens?: number
    outputTokens?: number
    maxContext?: number
    /** The live run risuEscape()s the answer (chat escapeOutput); recorded
     *  so a recovered answer is escaped the same way. */
    escapeOutput?: boolean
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
    private status: ProviderJobStatus = { state: 'submitted', message: 'Batch submitted' }
    private resultPromise?: Promise<ProviderBatchMessageResult>
    private readonly pollMs: number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly fetchImpl: typeof fetch
    private readonly onRequestLog?: (entry: BatchRequestLog) => void
    private readonly requestLog?: ServerBatchJobOptions['requestLog']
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
        this.createdAt = options.createdAt ?? Date.now()
        this.pollMs = options.pollMs ?? SERVER_BATCH_POLL_MS
        this.sleep = options.sleep ?? sleepDefault
        this.fetchImpl = options.fetchImpl ?? fetch
        this.onRequestLog = options.onRequestLog
        this.requestLog = options.requestLog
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
        if (this.settled) return
        this.cancelRequested = true
        this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the provider' })
        await this.requestCancel()
    }

    private async requestCancel(): Promise<void> {
        if (this.cancelSent) return
        this.cancelSent = true
        try {
            const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/cancel`, {
                method: 'POST',
                headers: await authHeader(),
            })
            if (!res.ok) this.cancelSent = false
        } catch {
            // Retried on the next poll tick while the job is still running.
            this.cancelSent = false
        }
    }

    async wait(options: ProviderJobWaitOptions = {}): Promise<ProviderJobResult> {
        const response = await this.waitForResponse(options)
        if (response.type !== 'success') return response
        return {
            type: 'success',
            result: formatReasoningParts(response.response.reasoning) + response.response.text,
        }
    }

    waitForResponse(options: ProviderJobWaitOptions = {}): Promise<ProviderBatchMessageResult> {
        // Concurrent/repeated callers share one poll loop: two loops would
        // clobber status and both fetch the result.
        if (!this.resultPromise) this.resultPromise = this.pollUntilDone(options)
        return this.resultPromise
    }

    private async pollUntilDone(options: ProviderJobWaitOptions): Promise<ProviderBatchMessageResult> {
        const signal = options.signal ?? undefined
        const onStatus = options.onStatus
        let lastStatusAt = Date.now()
        let resultFailedSince: number | null = null
        if (signal?.aborted) {
            this.cancelRequested = true
            this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for the provider' }, onStatus)
            void this.requestCancel()
        }
        const abortHandler = () => {
            this.cancelRequested = true
            void this.requestCancel()
        }
        signal?.addEventListener('abort', abortHandler, { once: true })
        try {
            while (true) {
                if (signal?.aborted) {
                    this.cancelRequested = true
                    if (!this.cancelSent) await this.requestCancel()
                }
                let job: ServerBatchJobRecord
                try {
                    job = await this.fetchJob()
                    lastStatusAt = Date.now()
                } catch (error) {
                    if (error instanceof ServerBatchReadError && error.permanent) {
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: 'Batch canceled' }, onStatus)
                            return { type: 'canceled', result: 'Batch canceled' }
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
                    if (Date.now() - lastStatusAt > SERVER_BATCH_STATUS_LOST_MS) {
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: 'Cancel requested; the server will finish it' }, onStatus)
                            return { type: 'canceled', result: 'Batch canceled' }
                        }
                        const message = 'Batch status unavailable; the answer will be recovered when the server is reachable'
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
                    if (this.cancelRequested && !this.cancelSent) await this.requestCancel()
                    await this.sleep(this.pollMs)
                    continue
                }

                // Stop wins over a completion race: discard the answer, as the
                // server does for a batch that finished after the request.
                if (job.status === 'done' && !this.cancelRequested) {
                    let text: string
                    try {
                        text = await this.fetchResult()
                        resultFailedSince = null
                    } catch (error) {
                        console.warn('[ModelPreset] server batch result unavailable', errorText(error))
                        if (this.cancelRequested) {
                            this.setStatus({ state: 'canceled', message: 'Batch canceled' }, onStatus)
                            this.emitResultLog(job, { success: false, aborted: true, error: 'Batch canceled' })
                            await this.claim()
                            return { type: 'canceled', result: 'Batch canceled' }
                        }
                        if (error instanceof ServerBatchReadError && error.permanent) {
                            this.setStatus({ state: 'failed', message: error.message }, onStatus)
                            this.emitResultLog(job, { success: false, aborted: false, error: error.message })
                            await this.claim()
                            return { type: 'fail', result: error.message }
                        }
                        if (resultFailedSince == null) resultFailedSince = Date.now()
                        if (Date.now() - resultFailedSince > SERVER_BATCH_STATUS_LOST_MS) {
                            const message = 'Batch result unavailable; it will be recovered when the server is reachable'
                            this.setStatus({ state: 'failed', message }, onStatus)
                            return { type: 'fail', result: message }
                        }
                        await this.sleep(this.pollMs)
                        continue
                    }
                    // Stop may have landed while the result was downloading.
                    if (this.cancelRequested) {
                        this.setStatus({ state: 'canceled', message: 'Batch canceled' }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: true, error: 'Batch canceled' })
                        await this.claim()
                        return { type: 'canceled', result: 'Batch canceled' }
                    }
                    let response: AdapterChatResponse
                    try {
                        response = parseServerBatchResult(this.adapterKind, text)
                    } catch (error) {
                        this.setStatus({ state: 'failed', message: errorText(error) }, onStatus)
                        this.emitResultLog(job, { success: false, aborted: false, error: errorText(error) })
                        await this.claim()
                        return { type: 'fail', result: errorText(error) }
                    }
                    this.setStatus({ state: 'succeeded', message: 'Batch completed' }, onStatus)
                    this.emitResultLog(job, { success: true, aborted: false, responseBody: text, usage: response.usage })
                    await this.claim()
                    return { type: 'success', response }
                }

                if (job.status === 'done' && this.cancelRequested) {
                    // Cancelled before we collected it: do not surface the
                    // answer. Claim so boot recovery does not slot it in later.
                    this.setStatus({ state: 'canceled', message: 'Batch canceled' }, onStatus)
                    this.emitResultLog(job, { success: false, aborted: true, error: 'Batch canceled' })
                    await this.claim()
                    return { type: 'canceled', result: 'Batch canceled' }
                }

                if (job.status === 'aborted') {
                    this.setStatus({ state: 'canceled', message: 'Batch canceled' }, onStatus)
                    this.emitResultLog(job, { success: false, aborted: true, error: 'Batch canceled' })
                    return { type: 'canceled', result: 'Batch canceled' }
                }

                const message = job.error || 'Batch job failed'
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
        const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}`, {
            headers: await authHeader(),
        })
        if (res.status === 404) throw new ServerBatchReadError('Batch job not found', true)
        if (!res.ok) {
            throw new ServerBatchReadError(
                `batch status HTTP ${res.status}`,
                res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
            )
        }
        return await res.json() as ServerBatchJobRecord
    }

    private async fetchResult(): Promise<string> {
        const res = await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/stream`, {
            headers: await authHeader(),
        })
        if (!res.ok) {
            throw new ServerBatchReadError(
                `batch result HTTP ${res.status}`,
                res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
            )
        }
        const text = await res.text()
        if (text.length > SERVER_BATCH_MAX_RESULT_BYTES) {
            throw new ServerBatchReadError('Batch result is too large', true)
        }
        return text
    }

    private async claim(): Promise<void> {
        try {
            await this.fetchImpl(`/api/model-jobs/${encodeURIComponent(this.id)}/claim`, {
                method: 'POST',
                headers: await authHeader(),
            })
        } catch {
            // Best effort: idempotent recovery covers a missed claim.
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

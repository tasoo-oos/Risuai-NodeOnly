import { parseAnthropicMessage, type AdapterChatResponse, type AdapterPreparedRequest, type AdapterUsage } from 'src/ts/preset/adapter'
import { TransientOutage, type ProviderBatchJob, type ProviderBatchMessageResult, type ProviderJobResult, type ProviderJobStatus } from './providerJob'
import { formatReasoningParts } from 'src/ts/preset/adapter/reasoning'
import { createBatchRequestLogger, emitBatchRequestLog, safeJson, safeResponseText, type BatchRequestLog, type BatchRequestLoggerInit } from './batchRequestLog'

export const DEFAULT_ANTHROPIC_BATCH_POLL_MS = 3_000
export const DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000 + 10 * 60 * 1000
// Transient read failures (network errors, 408/429/5xx) are retried for this
// much active time without a successful read before the job gives up.
export const ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS = 10 * 60 * 1000

interface AnthropicBatchJobOptions {
    pollMs?: number
    timeoutMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    /** Receives the batch's request-log rows (see AnthropicBatchRequestLog). */
    onRequestLog?: (entry: AnthropicBatchRequestLog) => void
    /** When the create-batch request was sent; defaults to job construction. */
    submittedAt?: number
}

export interface AnthropicBatchSubmitOptions extends AnthropicBatchJobOptions {
    prepared: AdapterPreparedRequest
    fetchImpl: typeof fetch
    signal?: AbortSignal
    customId: string
}

export type AnthropicBatchSubmitResult =
    | { ok: true; job: AnthropicBatchJob }
    | { ok: false; error: string }

export type AnthropicBatchMessageResult = ProviderBatchMessageResult

// Request-log rows: see batchRequestLog.ts. The Anthropic names stay exported
// as aliases for existing callers.
export type AnthropicBatchRequestLog = BatchRequestLog
export type AnthropicBatchRequestLoggerInit = BatchRequestLoggerInit
export const createAnthropicBatchRequestLogger = createBatchRequestLogger
export { safeJson, safeResponseText }

export interface AnthropicBatchPreviewRequest {
    url: string
    body: { requests: { custom_id: string; params: AdapterPreparedRequest['body'] }[] }
    headers: Record<string, string>
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatAnthropicResponse(response: AdapterChatResponse): string {
    return formatReasoningParts(response.reasoning) + response.text
}

export function anthropicBatchBaseUrl(messagesUrl: string): string {
    const clean = messagesUrl.replace(/\/?$/, '')
    return clean.endsWith('/messages') ? `${clean}/batches` : `${clean}/messages/batches`
}

export function toAnthropicBatchParams(body: AdapterPreparedRequest['body']): AdapterPreparedRequest['body'] {
    const params = { ...body }
    delete params.service_tier
    delete params.stream
    return params
}

export function anthropicBatchSubmitBody(prepared: AdapterPreparedRequest, customId: string): string {
    return JSON.stringify({
        requests: [{ custom_id: customId, params: toAnthropicBatchParams(prepared.body) }],
    })
}

export function previewAnthropicBatchRequest(
    prepared: AdapterPreparedRequest,
    customId = 'preview',
): AnthropicBatchPreviewRequest {
    const params = toAnthropicBatchParams(prepared.body)
    return {
        url: anthropicBatchBaseUrl(prepared.url),
        body: { requests: [{ custom_id: customId, params }] },
        headers: prepared.headers,
    }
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

// 529 (overloaded) is covered by >= 500.
function isTransientStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500
}

// One poll-loop step: a status or results read.
type AnthropicBatchStep =
    | { kind: 'done'; result: AnthropicBatchMessageResult }
    | { kind: 'running'; processingStatus: string }
    | { kind: 'ended' }
    | { kind: 'transient'; error: string }
    | { kind: 'aborted' }

function parseBatchStatus(payload: unknown): string | undefined {
    if (!isRecord(payload)) return undefined
    return typeof payload.processing_status === 'string' ? payload.processing_status : undefined
}

export class AnthropicBatchJob implements ProviderBatchJob {
    readonly provider = 'anthropic'
    readonly kind = 'message-batch'
    readonly createdAt: number
    private status: ProviderJobStatus = { state: 'submitted', message: 'Batch submitted' }
    private cancelRequested = false
    // Anthropic accepted the cancel (or the batch is already ended/gone). An
    // undelivered cancel is retried on later poll ticks.
    private cancelDelivered = false
    private cancelInFlight?: Promise<void>
    // A failed cancel is redelivered only after a poll sleep, never twice in
    // the same tick.
    private cancelRetryReady = true
    // processing_status reached 'ended': nothing is left to cancel, and only
    // the results read remains.
    private remoteEnded = false
    private settled = false
    private resultPromise?: Promise<AnthropicBatchMessageResult>
    // onStatus of the wait currently polling, so cancel() can publish its
    // cancel-requested status to the same watcher.
    private activeOnStatus?: (status: ProviderJobStatus) => void
    private readonly pollMs: number
    private readonly timeoutMs: number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly now: () => number
    private readonly onRequestLog?: (entry: AnthropicBatchRequestLog) => void
    private readonly submittedAt: number
    private requestLogged = false
    // HTTP details of the response that decided the outcome (results, or a
    // failed status poll), for the request log.
    private finalResponse?: { url: string; status: number; body: string; type?: string }
    private finalUsage?: AdapterUsage

    constructor(
        readonly id: string,
        private readonly prepared: AdapterPreparedRequest,
        private readonly batchId: string,
        private readonly fetchImpl: typeof fetch,
        options: AnthropicBatchJobOptions = {},
    ) {
        this.pollMs = options.pollMs ?? DEFAULT_ANTHROPIC_BATCH_POLL_MS
        this.timeoutMs = options.timeoutMs ?? DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS
        this.sleep = options.sleep ?? defaultSleep
        this.now = options.now ?? Date.now
        this.onRequestLog = options.onRequestLog
        this.createdAt = this.now()
        this.submittedAt = options.submittedAt ?? this.createdAt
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
            // A throwing status listener must never fail the batch or skip
            // the cancel request.
            console.error('[ModelPreset] Anthropic batch status callback failed', e)
        }
    }

    private isTerminal(): boolean {
        if (this.settled || this.remoteEnded) return true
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

    async cancel(): Promise<void> {
        // A finished batch has nothing to cancel; cancelling it would regress
        // its status and burn a pointless request.
        if (this.isTerminal()) return
        this.cancelRequested = true
        if (this.status.state !== 'cancel-requested') {
            this.setStatus(
                { state: 'cancel-requested', message: 'Cancel requested; waiting for final batch state' },
                this.activeOnStatus,
            )
        }
        if (this.cancelDelivered) return
        // Concurrent cancel() calls share one request.
        if (this.cancelInFlight) return this.cancelInFlight
        const attempt = this.sendCancelRequest()
        this.cancelInFlight = attempt
        try {
            await attempt
        } finally {
            if (this.cancelInFlight === attempt) this.cancelInFlight = undefined
        }
    }

    private async sendCancelRequest(): Promise<void> {
        this.cancelRetryReady = false
        try {
            const response = await this.fetchImpl(this.cancelUrl(), {
                method: 'POST',
                headers: this.prepared.headers,
                body: '{}',
            })
            // 2xx means accepted; 400/404/409 mean the batch already ended or
            // is gone, which is just as good. Anything else is retried.
            if (response.ok || response.status === 400 || response.status === 404 || response.status === 409) {
                this.cancelDelivered = true
            } else {
                console.error('[ModelPreset] Anthropic batch cancel failed', response.status)
            }
        } catch (e) {
            console.error('[ModelPreset] Anthropic batch cancel failed', e)
        }
    }

    async wait(options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void } = {}): Promise<ProviderJobResult> {
        const response = await this.waitForResponse(options)
        if (response.type !== 'success') return response
        return { type: 'success', result: formatAnthropicResponse(response.response) }
    }

    waitForResponse(options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void } = {}): Promise<AnthropicBatchMessageResult> {
        // Repeated/concurrent callers share one poll loop: two loops would
        // clobber the shared cancel/status state.
        if (!this.resultPromise) this.resultPromise = this.runWait(options)
        return this.resultPromise
    }

    private async runWait(options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void }): Promise<AnthropicBatchMessageResult> {
        let result: AnthropicBatchMessageResult
        try {
            result = await this.pollForResponse(options)
        } catch (e) {
            this.recordRequestLog({ type: 'fail', result: e instanceof Error ? e.message : String(e) }, options.signal)
            throw e
        }
        this.recordRequestLog(result, options.signal)
        return result
    }

    private recordRequestLog(result: AnthropicBatchMessageResult, signal?: AbortSignal | null): void {
        if (this.requestLogged) return
        this.requestLogged = true
        const success = result.type === 'success'
        emitBatchRequestLog(this.onRequestLog, {
            phase: 'result',
            startedAt: this.submittedAt,
            durationMs: Math.max(0, this.now() - this.submittedAt),
            url: this.finalResponse?.url ?? this.statusUrl(),
            method: 'GET',
            requestHeaders: this.prepared.headers,
            requestBody: anthropicBatchSubmitBody(this.prepared, this.id),
            status: this.finalResponse?.status,
            success,
            aborted: result.type === 'canceled' || (!success && (this.cancelRequested || signal?.aborted === true)),
            responseBody: this.finalResponse?.body,
            responseType: this.finalResponse?.type,
            errorMessage: success ? undefined : result.result,
            usage: success ? this.finalUsage : undefined,
        })
    }

    private fail(message: string, onStatus?: (status: ProviderJobStatus) => void): AnthropicBatchMessageResult {
        this.setStatus({ state: 'failed', message }, onStatus)
        return { type: 'fail', result: message }
    }

    // Transient failures (network errors, 408/429/5xx, a body cut off mid-read)
    // are retried on the poll cadence until TransientOutage gives up: an
    // accepted batch is billed and may run for up to 24 h, so one blip must
    // not throw it away. The outage is measured in active time, so a tab
    // suspended across a screen lock does not count as an outage. After a
    // cancel the same bound applies, ending as canceled.
    private async pollForResponse(options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void }): Promise<AnthropicBatchMessageResult> {
        const startedAt = this.now()
        const outage = new TransientOutage(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS)
        this.activeOnStatus = options.onStatus
        const abortHandler = () => {
            // cancel() guards terminal states and publishes via activeOnStatus.
            void this.cancel()
        }
        options.signal?.addEventListener('abort', abortHandler, { once: true })
        try {
            // An already-aborted signal (or an earlier cancel()) only marks the
            // cancel here; the loop head delivers it and retries it later.
            if (options.signal?.aborted || this.cancelRequested) {
                this.cancelRequested = true
                this.setStatus({ state: 'cancel-requested', message: 'Cancel requested; waiting for final batch state' }, options.onStatus)
            }
            while (true) {
                if (this.now() - startedAt > this.timeoutMs) {
                    return this.fail('Anthropic batch request timed out', options.onStatus)
                }
                // Never poll while a cancel request is still in flight.
                if (this.cancelInFlight) await this.cancelInFlight
                if (this.cancelRequested && !this.cancelDelivered && this.cancelRetryReady && !this.remoteEnded) {
                    await this.cancel()
                }

                const step = this.remoteEnded
                    ? await this.readResponseResult(options.onStatus)
                    : await this.pollStatus(options)
                switch (step.kind) {
                    case 'done':
                        return step.result
                    case 'aborted':
                        // Our own signal cut the status read; the abort handler
                        // switched to the cancel path. Poll again without the
                        // signal once its cancel request has settled.
                        if (this.cancelInFlight) await this.cancelInFlight
                        continue
                    case 'ended':
                        outage.reset()
                        // A recovered earlier error is not this outcome's response.
                        this.finalResponse = undefined
                        this.remoteEnded = true
                        continue
                    case 'running':
                        outage.reset()
                        this.finalResponse = undefined
                        this.setStatus({
                            state: this.cancelRequested ? 'cancel-requested' : 'running',
                            message: `Anthropic batch ${step.processingStatus}`,
                        }, options.onStatus)
                        break
                    case 'transient':
                        console.warn('[ModelPreset] Anthropic batch read failed; retrying', step.error)
                        outage.fail(this.now())
                        if (outage.lost()) {
                            if (this.cancelRequested) {
                                const message = 'Anthropic batch canceled'
                                this.setStatus({ state: 'canceled', message }, options.onStatus)
                                return { type: 'canceled', result: message }
                            }
                            return this.fail(step.error, options.onStatus)
                        }
                        break
                }
                await this.sleep(this.pollMs)
                this.cancelRetryReady = true
            }
        } finally {
            options.signal?.removeEventListener('abort', abortHandler)
            // Never settle while a cancel request is still in flight.
            if (this.cancelInFlight) await this.cancelInFlight
            this.activeOnStatus = undefined
            this.settled = true
        }
    }

    private async pollStatus(options: { signal?: AbortSignal | null; onStatus?: (status: ProviderJobStatus) => void }): Promise<AnthropicBatchStep> {
        const url = this.statusUrl()
        // After a cancel, reads no longer carry the signal: the batch keeps
        // being watched until Anthropic reports its final state.
        const signal = this.cancelRequested ? undefined : options.signal ?? undefined
        let response: Response
        try {
            response = await this.fetchImpl(url, {
                method: 'GET',
                headers: this.prepared.headers,
                signal,
            })
        } catch (e) {
            if (signal?.aborted && isAbortError(e)) return { kind: 'aborted' }
            this.finalResponse = undefined
            return { kind: 'transient', error: errorText(e) }
        }
        if (!response.ok) return await this.nonOkStep(url, response, options.onStatus)
        let body: string
        try {
            // Read directly: a body cut off mid-read is a transport error to
            // retry, not an invalid status.
            body = await response.text()
        } catch (e) {
            if (signal?.aborted && isAbortError(e)) return { kind: 'aborted' }
            this.finalResponse = undefined
            return { kind: 'transient', error: errorText(e) }
        }
        let payload: unknown
        try {
            payload = JSON.parse(body)
        } catch {
            payload = undefined
        }
        const processingStatus = parseBatchStatus(payload)
        if (!processingStatus) {
            this.recordResponse(url, response, body)
            return { kind: 'done', result: this.fail('Invalid Anthropic batch status response', options.onStatus) }
        }
        if (processingStatus === 'ended') return { kind: 'ended' }
        return { kind: 'running', processingStatus }
    }

    private async nonOkStep(
        url: string,
        response: Response,
        onStatus?: (status: ProviderJobStatus) => void,
    ): Promise<AnthropicBatchStep> {
        const body = await safeResponseText(response)
        this.recordResponse(url, response, body)
        const message = body.trim().length > 0 ? body : `HTTP ${response.status}`
        if (isTransientStatus(response.status)) return { kind: 'transient', error: message }
        return { kind: 'done', result: this.fail(message, onStatus) }
    }

    private recordResponse(url: string, response: Response, body: string): void {
        this.finalResponse = {
            url,
            status: response.status,
            body,
            type: response.headers.get('content-type') ?? undefined,
        }
    }

    private async readResponseResult(onStatus?: (status: ProviderJobStatus) => void): Promise<AnthropicBatchStep> {
        const url = this.resultsUrl()
        let batchRes: Response
        try {
            batchRes = await this.fetchImpl(url, {
                method: 'GET',
                headers: this.prepared.headers,
            })
        } catch (e) {
            this.finalResponse = undefined
            return { kind: 'transient', error: errorText(e) }
        }
        if (!batchRes.ok) return await this.nonOkStep(url, batchRes, onStatus)
        let body: string
        try {
            // Read directly: a reset mid-download must be retried, not parsed
            // as a results file without the answer.
            body = await batchRes.text()
        } catch (e) {
            this.finalResponse = undefined
            return { kind: 'transient', error: errorText(e) }
        }
        this.recordResponse(url, batchRes, body)
        try {
            return { kind: 'done', result: this.parseResults(body, onStatus) }
        } catch (e) {
            return { kind: 'done', result: this.fail(errorText(e), onStatus) }
        }
    }

    private parseResults(body: string, onStatus?: (status: ProviderJobStatus) => void): AnthropicBatchMessageResult {
        const lines = body.split('\n').filter((line) => line.trim().length > 0)
        for (const line of lines) {
            let batchData: unknown
            try {
                batchData = JSON.parse(line)
            } catch {
                continue
            }
            if (!isRecord(batchData) || !isRecord(batchData.result)) continue
            // Single-request batches: skip a line that names another request.
            if (typeof batchData.custom_id === 'string' && batchData.custom_id !== this.id) continue
            const result = batchData.result
            const resultType = typeof result.type === 'string' ? result.type : undefined
            switch (resultType) {
                case 'succeeded': {
                    const response = parseAnthropicMessage(result.message)
                    this.finalUsage = response.usage
                    this.setStatus({ state: 'succeeded', message: 'Anthropic batch completed' }, onStatus)
                    return { type: 'success', response }
                }
                case 'errored': {
                    const error = isRecord(result.error) ? result.error : undefined
                    const innerError = error && isRecord(error.error) ? error.error : undefined
                    const message = typeof innerError?.message === 'string'
                        ? `${typeof innerError.type === 'string' ? `${innerError.type}: ` : ''}${innerError.message}`
                        : error ? JSON.stringify(error) : 'Anthropic batch errored'
                    return this.fail(message, onStatus)
                }
                case 'canceled':
                    this.setStatus({ state: 'canceled', message: 'Anthropic batch canceled' }, onStatus)
                    return { type: 'canceled', result: 'Anthropic batch canceled' }
                case 'expired':
                    this.setStatus({ state: 'expired', message: 'Anthropic batch expired' }, onStatus)
                    return { type: 'fail', result: 'Anthropic batch request expired' }
            }
        }
        return this.fail('No Anthropic batch result found', onStatus)
    }

    private batchBaseUrl(): string {
        return anthropicBatchBaseUrl(this.prepared.url)
    }

    private statusUrl(): string {
        return `${this.batchBaseUrl()}/${encodeURIComponent(this.batchId)}`
    }

    private resultsUrl(): string {
        return `${this.statusUrl()}/results`
    }

    private cancelUrl(): string {
        return `${this.statusUrl()}/cancel`
    }
}

export async function submitAnthropicBatchJob(options: AnthropicBatchSubmitOptions): Promise<AnthropicBatchSubmitResult> {
    const batchUrl = anthropicBatchBaseUrl(options.prepared.url)
    const requestBody = anthropicBatchSubmitBody(options.prepared, options.customId)
    const now = options.now ?? Date.now
    const submittedAt = now()
    // Logged on every outcome: an accepted batch is billed even if nothing
    // ever waits for it, and a rejected one shows Anthropic's error.
    const logSubmit = (outcome: { success: boolean; error?: string; status?: number; body?: string; type?: string; aborted?: boolean }) => {
        emitBatchRequestLog(options.onRequestLog, {
            phase: 'submit',
            startedAt: submittedAt,
            durationMs: Math.max(0, now() - submittedAt),
            url: batchUrl,
            method: 'POST',
            requestHeaders: options.prepared.headers,
            requestBody,
            status: outcome.status,
            success: outcome.success,
            aborted: outcome.aborted === true,
            responseBody: outcome.body,
            responseType: outcome.type,
            errorMessage: outcome.error,
        })
    }
    let response: Response
    try {
        response = await options.fetchImpl(batchUrl, {
            method: 'POST',
            headers: options.prepared.headers,
            body: requestBody,
            signal: options.signal,
        })
    } catch (e) {
        const error = e instanceof Error ? e.message : String(e)
        logSubmit({ success: false, error, aborted: (e as Error)?.name === 'AbortError' })
        return { ok: false, error }
    }
    const responseText = await safeResponseText(response)
    const responseType = response.headers.get('content-type') ?? undefined
    if (!response.ok) {
        logSubmit({ success: false, error: responseText, status: response.status, body: responseText, type: responseType })
        return { ok: false, error: responseText }
    }
    let payload: unknown
    try {
        payload = JSON.parse(responseText)
    } catch {
        payload = undefined
    }
    if (!isRecord(payload) || typeof payload.id !== 'string' || payload.id.length === 0) {
        const error = 'No batch id returned from Anthropic batch request'
        logSubmit({ success: false, error, status: response.status, body: responseText, type: responseType })
        return { ok: false, error }
    }
    logSubmit({ success: true, status: response.status, body: responseText, type: responseType })
    const jobOptions: AnthropicBatchJobOptions = {
        pollMs: options.pollMs,
        timeoutMs: options.timeoutMs,
        sleep: options.sleep,
        now: options.now,
        onRequestLog: options.onRequestLog,
        submittedAt,
    }
    return {
        ok: true,
        job: new AnthropicBatchJob(options.customId, options.prepared, payload.id, options.fetchImpl, jobOptions),
    }
}

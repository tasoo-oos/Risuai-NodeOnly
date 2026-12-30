import type { AdapterChatResponse } from 'src/ts/preset/adapter'
import type { requestDataResponse } from './request'

export type ProviderJobState =
    | 'submitted'
    | 'queued'
    | 'running'
    | 'cancel-requested'
    | 'succeeded'
    | 'failed'
    | 'canceled'
    | 'expired'

export interface ProviderJobStatus {
    state: ProviderJobState
    message?: string
}

export type ProviderJobResult =
    | { type: 'success'; result: string; finishReason?: string; usage?: AdapterChatResponse['usage'] }
    | { type: 'fail'; result: string }
    | { type: 'canceled'; result?: string }

export interface ProviderJobWaitOptions {
    signal?: AbortSignal | null
    onStatus?: (status: ProviderJobStatus) => void
    deferSuccessStatus?: boolean
}

export interface ProviderRequestJob {
    id: string
    provider: string
    kind: string
    createdAt: number
    getStatus(): ProviderJobStatus
    cancel(): Promise<void>
    wait(options?: ProviderJobWaitOptions): Promise<ProviderJobResult>
    finishMappedResult?(result: ProviderJobResult): void
}

/** One message's outcome from a provider batch (Anthropic, Vertex). */
export type ProviderBatchMessageResult =
    | { type: 'success'; response: AdapterChatResponse }
    | { type: 'fail'; result: string }
    | { type: 'canceled'; result?: string }

/**
 * A provider job that batches a single chat request. waitForResponse exposes
 * the structured response (tool calls, reasoning, usage) so the batch tool
 * loop can continue the conversation; wait() returns the formatted text.
 */
export interface ProviderBatchJob extends ProviderRequestJob {
    waitForResponse(options?: {
        signal?: AbortSignal | null
        onStatus?: (status: ProviderJobStatus) => void
    }): Promise<ProviderBatchMessageResult>
}

export function decorateJob(
    base: ProviderRequestJob,
    overrides: Partial<Pick<ProviderRequestJob, 'getStatus' | 'cancel' | 'wait' | 'finishMappedResult'>>,
): ProviderRequestJob {
    return {
        id: base.id,
        provider: base.provider,
        kind: base.kind,
        createdAt: base.createdAt,
        getStatus: overrides.getStatus ?? (() => base.getStatus()),
        cancel: overrides.cancel ?? (() => base.cancel()),
        wait: overrides.wait ?? ((options) => base.wait(options)),
        finishMappedResult: overrides.finishMappedResult ?? base.finishMappedResult,
    }
}

/**
 * Waits out a provider job (an Anthropic batch) and returns the plain
 * success/fail response every non-job-aware caller already handles. Any other
 * response passes through unchanged.
 */
export async function resolveRequestJob(
    res: requestDataResponse,
    signal?: AbortSignal | null,
): Promise<Exclude<requestDataResponse, { type: 'job' }>> {
    if (res.type !== 'job') return res
    let result: ProviderJobResult
    try {
        result = await res.job.wait({ signal })
    } catch (error) {
        // Callers expect requestChatData's { type: 'fail' } shape, never a throw.
        result = { type: 'fail', result: error instanceof Error ? error.message : String(error) }
    }
    if (result.type === 'success') {
        return { type: 'success', result: result.result, special: res.special, model: res.model, modelLabel: res.modelLabel,
            ...(result.finishReason && { finishReason: result.finishReason }) }
    }
    return {
        type: 'fail',
        result: result.result ?? 'Provider job canceled',
        special: res.special,
        model: res.model,
        modelLabel: res.modelLabel,
    }
}

// A run of consecutive transient read failures in a browser-side poll loop,
// measured in "active" time rather than wall-clock time. A suspended tab
// (screen lock, backgrounded mobile browser) freezes the loop, so the gap
// before a failure is not evidence of an outage: the first failure of a run
// counts nothing (time since the last success is not counted) and every later
// gap counts at most stepCapMs. Slow failures (a request hanging 30-60 s on a
// proxy/TCP timeout) still count in full, so the window cannot stretch to
// hours as a "failure count x poll interval" bound would.
export const TRANSIENT_OUTAGE_STEP_CAP_MS = 2 * 60 * 1000
export const TRANSIENT_OUTAGE_MIN_FAILURES = 3

export class TransientOutage {
    private lastFailureAt?: number
    private activeMs = 0
    private failures = 0
    private readonly stepCapMs: number
    private readonly minFailures: number

    constructor(
        private readonly windowMs: number,
        options: { stepCapMs?: number; minFailures?: number } = {},
    ) {
        this.stepCapMs = options.stepCapMs ?? TRANSIENT_OUTAGE_STEP_CAP_MS
        this.minFailures = options.minFailures ?? TRANSIENT_OUTAGE_MIN_FAILURES
    }

    fail(now: number): void {
        if (this.lastFailureAt !== undefined) {
            this.activeMs += Math.min(Math.max(0, now - this.lastFailureAt), this.stepCapMs)
        }
        this.lastFailureAt = now
        this.failures += 1
    }

    reset(): void {
        this.lastFailureAt = undefined
        this.activeMs = 0
        this.failures = 0
    }

    lost(): boolean {
        return this.failures >= this.minFailures && this.activeMs > this.windowMs
    }
}

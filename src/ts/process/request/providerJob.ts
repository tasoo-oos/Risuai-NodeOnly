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
    | { type: 'success'; result: string }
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
    const result = await res.job.wait({ signal })
    if (result.type === 'success') {
        return { type: 'success', result: result.result, special: res.special, model: res.model, modelLabel: res.modelLabel }
    }
    return {
        type: 'fail',
        result: result.result ?? 'Provider job canceled',
        special: res.special,
        model: res.model,
        modelLabel: res.modelLabel,
    }
}

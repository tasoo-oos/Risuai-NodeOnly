import type { AdapterUsage } from 'src/ts/preset/adapter'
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
    // Provider-reported usage rides on a successful result so the status
    // channel can show prompt/cached counts for provider jobs (Anthropic
    // batch), whose usage is only known when the job finishes.
    | { type: 'success'; result: string; usage?: AdapterUsage }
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

import { addBadge, endStatus, markPhase } from 'src/ts/status/requestStatus'
import type { ProviderJobResult, ProviderJobStatus, ProviderRequestJob } from './providerJob'
import { decorateJob } from './providerJob'
import { safeStatus } from './safeStatus'
import { requestStatusText } from './requestStatusText'

// Extra time the status toast keeps a batch job alive past the provider's own
// timeout. Shared by every provider's batch path; the provider's abandonAfterMs
// is its timeout plus this grace.
export const BATCH_STATUS_ABANDON_GRACE_MS = 5 * 60 * 1000

function batchBadgeText(status: ProviderJobStatus): string {
    switch (status.state) {
        case 'submitted':
        case 'queued':
            return requestStatusText('batchSubmitted')
        case 'running':
            return status.message ?? requestStatusText('batchRunning')
        case 'cancel-requested':
            return requestStatusText('batchCancelRequested')
        case 'succeeded':
            return requestStatusText('batchSucceeded')
        case 'failed':
        case 'expired':
            return status.message ?? requestStatusText('batchFailed')
        case 'canceled':
            return status.message ?? requestStatusText('batchCanceled')
    }
}

function publishBatchStatus(genId: string, status: ProviderJobStatus): void {
    const now = Date.now()
    const text = batchBadgeText(status)
    switch (status.state) {
        case 'submitted':
        case 'queued':
        case 'running':
            markPhase(genId, 'waiting', now)
            addBadge(genId, { key: 'batch', text, tone: 'info' })
            return
        case 'cancel-requested':
            markPhase(genId, 'waiting', now)
            addBadge(genId, { key: 'batch', text, tone: 'warn' })
            return
        case 'succeeded':
            addBadge(genId, { key: 'batch', text, tone: 'success' })
            return
        case 'failed':
        case 'expired':
            addBadge(genId, { key: 'batch', text, tone: 'warn' })
            endStatus(genId, 'failed', { now, error: text })
            return
        case 'canceled':
            addBadge(genId, { key: 'batch', text, tone: 'warn' })
            endStatus(genId, 'aborted', { now })
            return
    }
}

export function wrapBatchStatusJob(job: ProviderRequestJob, genId: string): ProviderRequestJob {
    const finishMappedResult = (result: ProviderJobResult) => {
        if (result.type === 'success') {
            safeStatus(() => {
                publishBatchStatus(genId, { state: 'succeeded' })
                endStatus(genId, 'done', { now: Date.now() })
            })
        } else if (result.type === 'canceled') {
            safeStatus(() => publishBatchStatus(genId, { state: 'canceled', message: result.result }))
        } else {
            safeStatus(() => publishBatchStatus(genId, { state: 'failed', message: result.result }))
        }
    }
    // Hoisted so the standalone cancel() is also a no-op once wait() settles.
    let settled = false
    return decorateJob(job, {
        finishMappedResult,
        cancel: async () => {
            if (settled) return
            safeStatus(() => publishBatchStatus(genId, { state: 'cancel-requested' }))
            try {
                await job.cancel()
            } catch (err) {
                console.error('[ModelPreset] batch cancel failed', err)
                return
            }
            if (!settled) safeStatus(() => publishBatchStatus(genId, job.getStatus()))
        },
        wait: async (options) => {
            let cancelStarted = false
            const shouldDeferAbortedTerminalStatus = (status: ProviderJobStatus) => (
                options?.signal?.aborted === true
                && (status.state === 'failed' || status.state === 'expired' || status.state === 'canceled')
            )
            const requestProviderCancel = async () => {
                if (cancelStarted) return
                cancelStarted = true
                if (!settled) safeStatus(() => publishBatchStatus(genId, { state: 'cancel-requested' }))
                try {
                    await job.cancel()
                } catch (err) {
                    // Keep the cancel-requested badge: the job's own wait()
                    // retries delivery, and a stale 'submitted' status must not
                    // overwrite it.
                    console.error('[ModelPreset] batch cancel failed', err)
                    return
                }
                if (settled) return
                const nextStatus = job.getStatus()
                // A cancel that already reached a terminal state (or reports a
                // pre-cancel state) must not end the toast before wait() reads
                // the provider's actual outcome.
                if (shouldDeferAbortedTerminalStatus(nextStatus)) return
                if (nextStatus.state === 'submitted' || nextStatus.state === 'queued' || nextStatus.state === 'running') return
                safeStatus(() => publishBatchStatus(genId, nextStatus))
            }
            const abortHandler = () => {
                void requestProviderCancel().catch((err) => {
                    console.error('[ModelPreset] batch cancel failed', err)
                })
            }
            const forwardStatus = (status: ProviderJobStatus) => {
                if (!settled && !shouldDeferAbortedTerminalStatus(status)) {
                    safeStatus(() => publishBatchStatus(genId, status))
                }
                options?.onStatus?.(status)
            }
            // With an already-aborted signal requestProviderCancel() runs next
            // and publishes cancel-requested; publishing the stale current
            // status first would flash the wrong badge.
            if (!options?.signal?.aborted) {
                const currentStatus = job.getStatus()
                if (!shouldDeferAbortedTerminalStatus(currentStatus)) {
                    safeStatus(() => publishBatchStatus(genId, currentStatus))
                }
            }
            try {
                if (options?.signal?.aborted) {
                    await requestProviderCancel()
                } else {
                    options?.signal?.addEventListener('abort', abortHandler, { once: true })
                }
                const result = await job.wait({ ...options, onStatus: forwardStatus })
                if (result.type === 'success') {
                    if (!options?.deferSuccessStatus) finishMappedResult(result)
                }
                else if (options?.signal?.aborted) {
                    safeStatus(() => {
                        addBadge(genId, { key: 'batch', text: requestStatusText('batchCanceled'), tone: 'warn' })
                        endStatus(genId, 'aborted', { now: Date.now() })
                    })
                    return { type: 'canceled', result: 'Aborted' }
                }
                else if (result.type === 'canceled') {
                    safeStatus(() => publishBatchStatus(genId, { state: 'canceled', message: result.result }))
                }
                else {
                    safeStatus(() => publishBatchStatus(genId, { state: 'failed', message: result.result }))
                }
                return result
            } catch (err) {
                const outcome = options?.signal?.aborted ? 'aborted' : 'failed'
                safeStatus(() => endStatus(genId, outcome, {
                    now: Date.now(),
                    error: outcome === 'failed' ? (err instanceof Error ? err.message : String(err)) : undefined,
                }))
                if (outcome === 'aborted') {
                    return { type: 'canceled', result: 'Aborted' }
                }
                throw err
            } finally {
                settled = true
                options?.signal?.removeEventListener('abort', abortHandler)
            }
        },
    })
}

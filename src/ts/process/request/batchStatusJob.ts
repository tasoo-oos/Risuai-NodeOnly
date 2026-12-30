import { addBadge, endStatus, markPhase, type EndStatusUsage } from 'src/ts/status/requestStatus'
import type { AdapterUsage } from 'src/ts/preset/adapter/types'
import type { ProviderJobResult, ProviderJobStatus, ProviderRequestJob } from './providerJob'
import { decorateJob } from './providerJob'
import { safeStatus } from './safeStatus'
import { asyncRequestStatusText, deferredPartialWarning } from './requestStatusText'

// Extra time the status toast keeps a batch job alive past the provider's own
// timeout. Shared by every provider's batch path; the provider's abandonAfterMs
// is its timeout plus this grace.
export const BATCH_STATUS_ABANDON_GRACE_MS = 5 * 60 * 1000

function batchBadgeText(status: ProviderJobStatus, deferred: boolean): string {
    switch (status.state) {
        case 'submitted':
        case 'queued':
            return asyncRequestStatusText('batchSubmitted', deferred)
        case 'running':
            return status.message ?? asyncRequestStatusText('batchRunning', deferred)
        case 'cancel-requested':
            return asyncRequestStatusText('batchCancelRequested', deferred)
        case 'succeeded':
            return asyncRequestStatusText('batchSucceeded', deferred)
        case 'failed':
        case 'expired':
            return status.message ?? asyncRequestStatusText('batchFailed', deferred)
        case 'canceled':
            return status.message ?? asyncRequestStatusText('batchCanceled', deferred)
    }
}

function publishBatchStatus(genId: string, status: ProviderJobStatus, deferred: boolean): void {
    const now = Date.now()
    const text = batchBadgeText(status, deferred)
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

function isTerminalState(status: ProviderJobStatus): boolean {
    return status.state === 'succeeded' || status.state === 'failed'
        || status.state === 'expired' || status.state === 'canceled'
}

// Only cancel-requested is worth publishing after a cancel call: a pre-cancel
// state would regress the badge, and a terminal state must wait for wait()'s
// actual outcome (a late success, or the tool loop's own mapping).
function isPublishableCancelStatus(status: ProviderJobStatus): boolean {
    return status.state === 'cancel-requested'
}

// Use the provider's prompt count, not the job's pre-submit token estimate.
export function deferredStatusUsage(usage: AdapterUsage | void): EndStatusUsage | undefined {
    if (!usage) return undefined
    return { inputTokens: usage.promptTokens, cachedTokens: usage.cachedTokens, responseTokens: usage.completionTokens }
}

export function wrapBatchStatusJob(job: ProviderRequestJob, genId: string, deferred = false): ProviderRequestJob {
    const publish = (status: ProviderJobStatus) => publishBatchStatus(genId, status, deferred)
    const finishMappedResult = (result: ProviderJobResult) => {
        if (result.type === 'success') {
            safeStatus(() => {
                const warning = deferred ? deferredPartialWarning(result.finishReason) : undefined
                if (warning) addBadge(genId, { key: 'batch', text: warning, tone: 'warn' })
                else publish({ state: 'succeeded' })
                endStatus(genId, 'done', { now: Date.now(), usage: deferred ? deferredStatusUsage(result.usage) : undefined })
            })
        } else if (result.type === 'canceled') {
            safeStatus(() => publish({ state: 'canceled', message: result.result }))
        } else {
            safeStatus(() => publish({ state: 'failed', message: result.result }))
        }
    }
    // Hoisted so the standalone cancel() is also a no-op once wait() settles.
    let settled = false
    // Once a cancel was requested, a pre-cancel progress status (a poll that
    // raced the cancel, or a cancel request that failed) must not regress the
    // cancel-requested badge.
    let cancelPublished = false
    const isPreCancelState = (status: ProviderJobStatus) => (
        status.state === 'submitted' || status.state === 'queued' || status.state === 'running'
    )
    return decorateJob(job, {
        finishMappedResult,
        cancel: async () => {
            if (settled) return
            cancelPublished = true
            safeStatus(() => publish({ state: 'cancel-requested' }))
            try {
                await job.cancel()
            } catch (err) {
                console.error('[ModelPreset] batch cancel failed', err)
                return
            }
            if (settled) return
            const nextStatus = job.getStatus()
            if (isPublishableCancelStatus(nextStatus)) safeStatus(() => publish(nextStatus))
        },
        wait: async (options) => {
            let cancelStarted = false
            const requestProviderCancel = async () => {
                if (cancelStarted) return
                cancelStarted = true
                cancelPublished = true
                if (!settled) safeStatus(() => publish({ state: 'cancel-requested' }))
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
                if (!isPublishableCancelStatus(nextStatus)) return
                safeStatus(() => publish(nextStatus))
            }
            const abortHandler = () => {
                void requestProviderCancel().catch((err) => {
                    console.error('[ModelPreset] batch cancel failed', err)
                })
            }
            // Progress only: wait()'s result (or finishMappedResult) owns the
            // single terminal transition. A job's own terminal status can be
            // remapped by its caller (a batch tool loop turns a failed later
            // turn into a partial success), so ending the toast here would
            // leave a 'failed' toast behind a successful answer.
            const forwardStatus = (status: ProviderJobStatus) => {
                if (!settled && !isTerminalState(status) && !(cancelPublished && isPreCancelState(status))) {
                    safeStatus(() => publish(status))
                }
                options?.onStatus?.(status)
            }
            // With an already-aborted signal requestProviderCancel() runs next
            // and publishes cancel-requested; publishing the stale current
            // status first would flash the wrong badge.
            if (!options?.signal?.aborted) {
                const currentStatus = job.getStatus()
                if (!isTerminalState(currentStatus) && !(cancelPublished && isPreCancelState(currentStatus))) {
                    safeStatus(() => publish(currentStatus))
                }
            }
            try {
                if (options?.signal?.aborted) {
                    await requestProviderCancel()
                } else {
                    options?.signal?.addEventListener('abort', abortHandler, { once: true })
                }
                const result = await job.wait({ ...options, onStatus: forwardStatus })
                // Stop wins, even over a batch that completed before the
                // provider saw the cancel: the send pipeline discards a late
                // answer after Stop, so the toast must not end green either.
                if (options?.signal?.aborted) {
                    safeStatus(() => {
                        addBadge(genId, { key: 'batch', text: asyncRequestStatusText('batchCanceled', deferred), tone: 'warn' })
                        endStatus(genId, 'aborted', { now: Date.now() })
                    })
                    return { type: 'canceled', result: 'Aborted' }
                }
                else if (result.type === 'success') {
                    if (!options?.deferSuccessStatus) finishMappedResult(result)
                }
                else if (result.type === 'canceled') {
                    safeStatus(() => publish({ state: 'canceled', message: result.result }))
                }
                else {
                    safeStatus(() => publish({ state: 'failed', message: result.result }))
                }
                return result
            } catch (err) {
                // Through publishBatchStatus so the batch badge ends too.
                if (options?.signal?.aborted) {
                    safeStatus(() => publish({ state: 'canceled' }))
                    return { type: 'canceled', result: 'Aborted' }
                }
                const message = err instanceof Error ? err.message : String(err)
                safeStatus(() => publish({ state: 'failed', message }))
                throw err
            } finally {
                settled = true
                options?.signal?.removeEventListener('abort', abortHandler)
            }
        },
    })
}

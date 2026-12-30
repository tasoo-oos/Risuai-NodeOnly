import {
    runToolLoop,
    ToolLoopAbortError,
    type AdapterChatMessage,
    type AdapterReasoningPart,
    type AdapterUsage,
    type ToolLoopDeps,
} from 'src/ts/preset/adapter'
import type {
    ProviderBatchJob, ProviderBatchMessageResult, ProviderJobResult, ProviderJobStatus, ProviderRequestJob,
} from './providerJob'
import { decorateJob } from './providerJob'

export interface PresetBatchToolLoopOptions<Prepared = unknown> {
    firstJob: ProviderBatchJob
    /** Provider name shown in status messages ('Anthropic', 'Vertex'). */
    providerLabel: string
    initialMessages: AdapterChatMessage[]
    maxSteps: number
    formatReasoning: (parts: AdapterReasoningPart[] | undefined) => string
    prepareNext: (convo: AdapterChatMessage[], signal?: AbortSignal) => Promise<Prepared>
    submitNext: (prepared: Prepared) => Promise<{ ok: true, job: ProviderBatchJob } | { ok: false, error: string }>
    executeTool: ToolLoopDeps['executeTool']
}

// AbortSignal.any is not available in every supported browser (Safari < 17.4).
// The fallback's listeners live on the caller's (long-lived) signal, so the
// returned cleanup must run once the wait settles even when nothing aborted.
export function combineSignals(
    caller: AbortSignal | null | undefined,
    internal: AbortSignal,
): { signal: AbortSignal, cleanup: () => void } {
    const noop = () => {}
    if (!caller) return { signal: internal, cleanup: noop }
    if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([caller, internal]), cleanup: noop }
    if (caller.aborted) return { signal: caller, cleanup: noop }
    if (internal.aborted) return { signal: internal, cleanup: noop }
    const controller = new AbortController()
    const cleanup = () => {
        caller.removeEventListener('abort', onAbort)
        internal.removeEventListener('abort', onAbort)
    }
    const onAbort = (event: Event) => {
        controller.abort((event.target as AbortSignal).reason)
        cleanup()
    }
    caller.addEventListener('abort', onAbort)
    internal.addEventListener('abort', onAbort)
    return { signal: controller.signal, cleanup }
}

// Batch jobs cannot run tools inside a batch, so each tool turn ends the
// current batch and the continuation is submitted as a NEW batch. This loop is
// provider-neutral: callers inject how a follow-up request is prepared and
// submitted, and how a tool call is executed (and optionally persisted).
export function createPresetBatchToolLoopJob<Prepared>(
    options: PresetBatchToolLoopOptions<Prepared>,
): ProviderRequestJob {
    let currentJob: ProviderBatchJob = options.firstJob
    // True while a turn's tools run and the next batch is being prepared or
    // submitted: there is no provider job to wait on in that gap.
    let betweenTurns = false
    // The combined caller/internal signal of the active wait, for getStatus().
    let waitSignal: AbortSignal | undefined
    // Set when wait() settles, so getStatus() reports the outcome and cancel()
    // cannot reopen a finished job.
    let terminalStatus: ProviderJobStatus | undefined
    // cancel() has no in-flight job.wait() to observe between turns, so it
    // aborts this controller and the loop checks the combined signal instead.
    const cancelController = new AbortController()
    const cancelMessage = () => `${options.providerLabel} batch canceled`

    const loopStatus = (): ProviderJobStatus => {
        if (terminalStatus) return terminalStatus
        const signal = waitSignal ?? cancelController.signal
        if (signal.aborted) return { state: 'cancel-requested' }
        if (betweenTurns) {
            return { state: 'running', message: `${options.providerLabel} batch running tools` }
        }
        return currentJob.getStatus()
    }

    const settle = (result: ProviderJobResult): ProviderJobResult => {
        if (result.type === 'success') terminalStatus = { state: 'succeeded' }
        else if (result.type === 'canceled') terminalStatus = { state: 'canceled', message: result.result }
        else terminalStatus = { state: 'failed', message: result.result }
        return result
    }

    return decorateJob(options.firstJob, {
        getStatus: loopStatus,
        cancel: async () => {
            if (terminalStatus) return
            cancelController.abort()
            try {
                await currentJob.cancel()
            } catch (e) {
                // Cancellation failure must not reject the caller's cancel().
                console.error('[ModelPreset] batch cancel failed', e)
            }
        },
        wait: async (waitOptions = {}): Promise<ProviderJobResult> => {
            const { signal, cleanup: cleanupSignal } = combineSignals(waitOptions.signal, cancelController.signal)
            waitSignal = signal
            let first = true
            let lastFailure: ProviderJobResult | undefined
            // runToolLoop swallows errors raised after tools ran (to avoid
            // replaying side effects), so the loop remembers an abort itself.
            let abortMessage: string | undefined
            // Deferred continuation finish reasons (incomplete/requires_
            // continuation) must survive the tool loop so the main-chat
            // warning is not silently dropped.
            let lastFinishReason: string | undefined
            let lastUsage: AdapterUsage | undefined
            try {
                const result = await runToolLoop(options.initialMessages, {
                    maxSteps: options.maxSteps,
                    formatReasoning: options.formatReasoning,
                    abortSignal: signal,
                    send: async (convo) => {
                        if (!first) {
                            // The first turn's batch was submitted before this job
                            // was built; only follow-up turns can be skipped.
                            if (signal.aborted) {
                                abortMessage = cancelMessage()
                                throw new ToolLoopAbortError(abortMessage)
                            }
                            let prepared: Prepared
                            try {
                                prepared = await options.prepareNext(convo, signal)
                            } catch (err) {
                                // e.g. an OAuth refresh aborted by the caller: a
                                // cancellation, not a request failure.
                                if (signal.aborted) {
                                    abortMessage = err instanceof Error ? err.message : String(err)
                                    throw new ToolLoopAbortError(abortMessage)
                                }
                                throw err
                            }
                            if (signal.aborted) {
                                abortMessage = cancelMessage()
                                throw new ToolLoopAbortError(abortMessage)
                            }
                            const submitted = await options.submitNext(prepared)
                            if (submitted.ok === false) {
                                if (signal.aborted) {
                                    // A cancel during submission wins over the
                                    // provider's submit failure text.
                                    lastFailure = { type: 'canceled', result: submitted.error }
                                    throw new ToolLoopAbortError(submitted.error)
                                }
                                lastFailure = { type: 'fail', result: submitted.error }
                                throw new Error(submitted.error)
                            }
                            currentJob = submitted.job
                            betweenTurns = false
                            if (signal.aborted) {
                                // The provider may have accepted the batch, so
                                // cancel explicitly — but never skip waitForResponse:
                                // it retries an undelivered :cancel and writes the
                                // result log row for the accepted job.
                                try {
                                    await currentJob.cancel()
                                } catch (e) {
                                    console.error('[ModelPreset] batch cancel failed', e)
                                }
                            }
                            // Report the loop's own status: when aborted the
                            // fresh job may still be 'submitted', which would
                            // overwrite the cancel-requested badge.
                            waitOptions.onStatus?.(loopStatus())
                        }
                        first = false
                        let response: ProviderBatchMessageResult
                        try {
                            response = await currentJob.waitForResponse({
                                signal,
                                onStatus: (status: ProviderJobStatus) => waitOptions.onStatus?.(status),
                            })
                        } catch (err) {
                            // A wait torn down by Stop (e.g. an AbortError) is a
                            // cancellation, not a follow-up failure that
                            // runToolLoop would turn into a partial success.
                            if (signal.aborted) {
                                const message = err instanceof Error ? err.message : String(err)
                                lastFailure = { type: 'canceled', result: message }
                                throw new ToolLoopAbortError(message)
                            }
                            throw err
                        }
                        if (response.type !== 'success') {
                            if (response.type === 'fail' && signal.aborted) {
                                // A provider failure seen after Stop (e.g. the
                                // status read died with the abort) is a
                                // cancellation: never let runToolLoop turn it
                                // into a partial success after tools ran.
                                lastFailure = { type: 'canceled', result: response.result }
                                throw new ToolLoopAbortError(response.result ?? cancelMessage())
                            }
                            lastFailure = response
                            if (response.type === 'canceled') {
                                throw new ToolLoopAbortError(response.result ?? cancelMessage())
                            }
                            throw new Error(response.result ?? `${options.providerLabel} batch did not complete successfully`)
                        }
                        lastFinishReason = response.response.finishReason
                        // A Deferred continuation reports the final prompt and its
                        // cached subset. Don't sum overlapping contexts across turns.
                        lastUsage = response.response.usage
                        if (response.response.toolCalls && response.response.toolCalls.length > 0) {
                            if (signal.aborted) {
                                // The next turn can never be submitted, so do
                                // not hand tool calls back: that would run MCP
                                // tools after cancellation.
                                abortMessage = cancelMessage()
                                throw new ToolLoopAbortError(abortMessage)
                            }
                            betweenTurns = true
                            waitOptions.onStatus?.({
                                state: 'running',
                                message: `${options.providerLabel} batch running tools`,
                            })
                        }
                        return response.response
                    },
                    executeTool: options.executeTool,
                })
                // runToolLoop returns partial text after an aborted/failed
                // follow-up send. A canceled outcome (or an abort seen while
                // tools were pending) must still resolve as canceled; other
                // failures after tools ran keep today's partial success.
                if (lastFailure?.type === 'canceled') return settle(lastFailure)
                if (abortMessage || (betweenTurns && signal.aborted)) {
                    return settle({ type: 'canceled', result: abortMessage ?? cancelMessage() })
                }
                return settle({
                    type: 'success', result,
                    ...(lastFinishReason && { finishReason: lastFinishReason }),
                    ...(lastUsage && { usage: lastUsage }),
                })
            } catch (err) {
                if (lastFailure) return settle(lastFailure)
                if (err instanceof ToolLoopAbortError || signal.aborted) {
                    return settle({ type: 'canceled', result: err instanceof Error ? err.message : String(err) })
                }
                terminalStatus = { state: 'failed', message: err instanceof Error ? err.message : String(err) }
                throw err
            } finally {
                betweenTurns = false
                cleanupSignal()
            }
        },
    })
}

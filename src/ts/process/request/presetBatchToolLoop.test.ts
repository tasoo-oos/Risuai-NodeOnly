import { describe, expect, test, vi } from 'vitest'
import { ToolLoopAbortError } from 'src/ts/preset/adapter/toolLoop'
import type { AdapterChatMessage, AdapterToolCall } from 'src/ts/preset/adapter/types'
import type {
    ProviderBatchJob, ProviderBatchMessageResult, ProviderJobResult, ProviderJobStatus, ProviderRequestJob,
} from './providerJob'
import { combineSignals, createPresetBatchToolLoopJob } from './presetBatchToolLoop'

interface FakeBatchJob extends ProviderBatchJob {
    canceled: number
    waitCalls: number
}

function success(text: string, toolCalls?: AdapterToolCall[]): ProviderBatchMessageResult {
    return { type: 'success', response: { text, toolCalls, raw: {} } }
}

function makeJob(
    id: string,
    respond: () => Promise<ProviderBatchMessageResult>,
    onCancel: () => void = () => {},
    emitWaitStatus = true,
): FakeBatchJob {
    let status: ProviderJobStatus = { state: 'submitted', message: `${id} submitted` }
    const job: FakeBatchJob = {
        id,
        provider: 'test',
        kind: 'batch',
        createdAt: 0,
        canceled: 0,
        waitCalls: 0,
        getStatus: () => status,
        cancel: async () => {
            job.canceled++
            onCancel()
            status = { state: 'canceled', message: `${id} canceled` }
        },
        wait: async (): Promise<ProviderJobResult> => {
            const response = await respond()
            return response.type === 'success'
                ? { type: 'success', result: response.response.text }
                : response
        },
        waitForResponse: async (options) => {
            job.waitCalls++
            if (emitWaitStatus) options?.onStatus?.(status)
            return respond()
        },
    }
    return job
}

const initialMessages: AdapterChatMessage[] = [{ role: 'user', content: 'Roll a die' }]
const diceCall: AdapterToolCall = { id: 'toolu_1', name: 'Dice', arguments: '{"sides":6}' }

describe('createPresetBatchToolLoopJob', () => {
    test('continues an Anthropic-style tool turn as a second batch', async () => {
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const second = makeJob('batch-2', async () => success('You rolled a 4.'))
        const prepared = { marker: 'next-request' }
        const prepareNext = vi.fn(async (_convo: AdapterChatMessage[]) => prepared)
        const submitNext = vi.fn(async () => ({ ok: true as const, job: second }))
        const executeTool = vi.fn(async () => ({ text: '4' }))

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext,
            executeTool,
        })
        const statuses: ProviderJobStatus[] = []
        const result = await job.wait({ onStatus: (status) => statuses.push({ ...status }) })

        expect(result).toEqual({ type: 'success', result: 'Rolling.\n\nYou rolled a 4.' })
        // Tool execution and the follow-up upload/create are reported as a
        // running-tools phase, not the finished first batch.
        expect(statuses).toContainEqual({ state: 'running', message: 'Anthropic batch running tools' })
        expect(job.getStatus()).toEqual({ state: 'succeeded' })
        expect(executeTool).toHaveBeenCalledTimes(1)
        expect(executeTool).toHaveBeenCalledWith(diceCall)
        expect(prepareNext).toHaveBeenCalledTimes(1)
        // The follow-up request carries the assistant tool turn and its result.
        const convo = prepareNext.mock.calls[0][0]
        expect(convo).toContainEqual({ role: 'assistant', content: 'Rolling.', toolCalls: [diceCall], reasoning: undefined, providerEcho: undefined })
        expect(convo).toContainEqual({ role: 'tool', content: '4', toolCallId: 'toolu_1', name: 'Dice' })
        expect(submitNext).toHaveBeenCalledWith(prepared)
        expect(second.canceled).toBe(0)
    })

    test('forwards the new job status after submitting a follow-up batch', async () => {
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        const second = makeJob('batch-2', async () => success('done'))
        const statuses: string[] = []

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({}),
            submitNext: async () => ({ ok: true as const, job: second }),
            executeTool: async () => ({ text: '4' }),
        })
        await job.wait({ onStatus: (status) => statuses.push(status.state) })

        expect(statuses).toContain('submitted')
    })

    test('keeps the final turn finish reason so Deferred partial warnings survive the loop', async () => {
        const first = makeJob('batch-1', async () => ({
            type: 'success', response: { text: '', toolCalls: [diceCall], finishReason: 'completed', raw: {} },
        }))
        const second = makeJob('batch-2', async () => ({
            type: 'success', response: { text: 'partial answer', finishReason: 'incomplete', raw: {} },
        }))
        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Gemini Deferred',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({}),
            submitNext: async () => ({ ok: true as const, job: second }),
            executeTool: async () => ({ text: '4' }),
        })
        expect(await job.wait()).toEqual({ type: 'success', result: 'partial answer', finishReason: 'incomplete' })
    })

    test('aborts between prepareNext and submitNext without submitting anything', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        const second = makeJob('batch-2', async () => success('never reached'))
        const prepareNext = vi.fn(async () => {
            controller.abort()
            return { marker: 'prepared' }
        })
        const submitNext = vi.fn(async () => ({ ok: true as const, job: second }))

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext,
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(prepareNext).toHaveBeenCalledTimes(1)
        expect(submitNext).not.toHaveBeenCalled()
        expect(second.canceled).toBe(0)
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
    })

    test('cancel() between turns submits nothing more and resolves canceled', async () => {
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const second = makeJob('batch-2', async () => success('never reached'))
        const submitNext = vi.fn(async () => ({ ok: true as const, job: second }))
        let statusDuringTool: ProviderJobStatus | undefined
        let statusAfterCancel: ProviderJobStatus | undefined
        let loopJob: ProviderRequestJob
        const executeTool = vi.fn(async () => {
            statusDuringTool = loopJob.getStatus()
            await loopJob.cancel()
            statusAfterCancel = loopJob.getStatus()
            return { text: '4' }
        })

        loopJob = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: vi.fn(),
            submitNext,
            executeTool,
        })
        const result = await loopJob.wait()

        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(submitNext).not.toHaveBeenCalled()
        expect(first.canceled).toBe(1)
        // Between turns the job reports tool progress, then cancellation.
        expect(statusDuringTool).toEqual({ state: 'running', message: 'Anthropic batch running tools' })
        expect(statusAfterCancel).toEqual({ state: 'cancel-requested' })
        // After settling it reports the terminal state, and cancel() is a no-op.
        expect(loopJob.getStatus()).toEqual({ state: 'canceled', message: 'Anthropic batch canceled' })
        await loopJob.cancel()
        expect(first.canceled).toBe(1)
    })

    test('does not run tools when a turn returns tool calls after cancellation', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => {
            controller.abort()
            return success('', [diceCall])
        })
        const executeTool = vi.fn()
        const submitNext = vi.fn()

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: vi.fn(),
            submitNext,
            executeTool,
        })
        const result = await job.wait({ signal: controller.signal })

        expect(executeTool).not.toHaveBeenCalled()
        expect(submitNext).not.toHaveBeenCalled()
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
    })

    test('stops the rest of a parallel tool batch when canceled mid-execution', async () => {
        const controller = new AbortController()
        const secondCall: AdapterToolCall = { id: 'toolu_2', name: 'Dice', arguments: '{}' }
        const first = makeJob('batch-1', async () => success('', [diceCall, secondCall]))
        let loopJob: ProviderRequestJob
        const executeTool = vi.fn(async () => {
            await loopJob.cancel()
            return { text: '4' }
        })

        loopJob = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: vi.fn(),
            submitNext: vi.fn(),
            executeTool,
        })
        const result = await loopJob.wait({ signal: controller.signal })

        expect(executeTool).toHaveBeenCalledTimes(1)
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(loopJob.getStatus()).toEqual({ state: 'canceled', message: 'Anthropic batch canceled' })
    })

    test('reports cancel-requested even when the post-submit cancel fails', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        // cancel() throws before updating its status: no stale 'submitted'
        // status should be published after submit.
        const second = makeJob(
            'batch-2',
            async () => ({ type: 'canceled', result: 'Anthropic batch canceled' }),
            () => { throw new Error('cancel down') },
            false,
        )
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const statuses: ProviderJobStatus[] = []
        const submitNext = vi.fn(async () => {
            controller.abort()
            return { ok: true as const, job: second }
        })

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext,
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({
            signal: controller.signal,
            onStatus: (status) => statuses.push({ ...status }),
        })

        expect(errorSpy).toHaveBeenCalled()
        expect(statuses).toContainEqual({ state: 'cancel-requested' })
        expect(second.getStatus()).toEqual({ state: 'submitted', message: 'batch-2 submitted' })
        expect(second.waitCalls).toBe(1)
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        errorSpy.mockRestore()
    })

    test('aborts right after submitNext but still waits on the fresh job', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        const second = makeJob('batch-2', async () => ({ type: 'canceled', result: 'Anthropic batch canceled' }))
        const submitNext = vi.fn(async () => {
            controller.abort()
            return { ok: true as const, job: second }
        })

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext,
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        // waitForResponse is what retries an undelivered :cancel and writes the
        // accepted job's result log row, so it must be called even though the
        // signal is already aborted.
        expect(second.waitCalls).toBe(1)
        expect(second.canceled).toBe(1)
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
    })

    test('returns canceled when prepareNext raises an AbortError after the caller aborted', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        const prepareNext = vi.fn(async () => {
            controller.abort()
            throw new DOMException('The operation was aborted.', 'AbortError')
        })
        const submitNext = vi.fn()

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext,
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(submitNext).not.toHaveBeenCalled()
        expect(result).toEqual({ type: 'canceled', result: 'The operation was aborted.' })
    })

    test('treats a submit failure during an abort as canceled, not failed', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('', [diceCall]))
        const submitNext = vi.fn(async () => {
            controller.abort()
            return { ok: false as const, error: 'submit failed' }
        })

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext,
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'submit failed' })
    })

    test('returns canceled when the loop aborts with no provider failure recorded', async () => {
        const controller = new AbortController()
        controller.abort()
        // A first-turn typed abort (nothing executed yet) rethrows out of
        // runToolLoop, so the job reports a cancellation rather than a failure.
        const first = makeJob('batch-1', async () => {
            throw new ToolLoopAbortError('Anthropic batch canceled')
        })
        const prepareNext = vi.fn()

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext: vi.fn(),
            executeTool: vi.fn(),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(prepareNext).not.toHaveBeenCalled()
    })

    test('propagates a first-turn provider failure as the job result', async () => {
        const first = makeJob('batch-1', async () => ({ type: 'fail', result: 'Anthropic batch failed' }))
        const prepareNext = vi.fn()

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext: vi.fn(),
            executeTool: vi.fn(),
        })
        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Anthropic batch failed' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Anthropic batch failed' })
        expect(prepareNext).not.toHaveBeenCalled()
    })

    test('a follow-up failure seen after Stop is a cancellation, not a partial success', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        // The follow-up batch's status read dies with the abort: the provider
        // job reports 'fail' while the caller's signal is already aborted.
        const second = makeJob('batch-2', async () => {
            controller.abort()
            return { type: 'fail', result: 'status read aborted' }
        })

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext: async () => ({ ok: true as const, job: second }),
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'status read aborted' })
        expect(job.getStatus()).toEqual({ state: 'canceled', message: 'status read aborted' })
    })

    test('a follow-up wait that throws after Stop is a cancellation, not a partial success', async () => {
        const controller = new AbortController()
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const second = makeJob('batch-2', async () => {
            controller.abort()
            throw new DOMException('The operation was aborted.', 'AbortError')
        })

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext: async () => ({ ok: true as const, job: second }),
            executeTool: async () => ({ text: '4' }),
        })
        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'The operation was aborted.' })
    })

    test('a follow-up failure after tools ran (no abort) keeps the partial text as success', async () => {
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const second = makeJob('batch-2', async () => ({ type: 'fail', result: 'batch expired' }))
        const executeTool = vi.fn(async () => ({ text: '4' }))

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext: async () => ({ ok: true as const, job: second }),
            executeTool,
        })
        const result = await job.wait()

        // The tool already ran: the answer must not be retried (it would re-run
        // the tool), so the partial text is returned with a marker.
        expect(executeTool).toHaveBeenCalledTimes(1)
        expect(result).toEqual({
            type: 'success',
            result: 'Rolling.\n\n[ModelPreset: follow-up request failed after tool execution]',
        })
    })

    test('a throwing tool ends the loop with partial text and submits no follow-up', async () => {
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const submitNext = vi.fn()
        const prepareNext = vi.fn()

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 8,
            formatReasoning: () => '',
            prepareNext,
            submitNext,
            executeTool: async () => { throw new Error('tool exploded') },
        })
        const result = await job.wait()

        expect(result).toEqual({ type: 'success', result: 'Rolling.\n\n[ModelPreset: tool execution failed]' })
        expect(prepareNext).not.toHaveBeenCalled()
        expect(submitNext).not.toHaveBeenCalled()
    })

    test('hitting maxSteps with pending tool calls stops with a marker instead of another batch', async () => {
        const first = makeJob('batch-1', async () => success('Rolling.', [diceCall]))
        const second = makeJob('batch-2', async () => success('Again.', [diceCall]))
        const submitNext = vi.fn(async () => ({ ok: true as const, job: second }))
        const executeTool = vi.fn(async () => ({ text: '4' }))

        const job = createPresetBatchToolLoopJob({
            firstJob: first,
            providerLabel: 'Anthropic',
            initialMessages,
            maxSteps: 1,
            formatReasoning: () => '',
            prepareNext: async () => ({ marker: 'prepared' }),
            submitNext,
            executeTool,
        })
        const result = await job.wait()

        expect(submitNext).toHaveBeenCalledTimes(1)
        expect(executeTool).toHaveBeenCalledTimes(1)
        expect(result).toEqual({
            type: 'success',
            result: 'Rolling.\n\nAgain.\n\n[ModelPreset: maximum tool steps (1) reached]',
        })
        expect(job.getStatus()).toEqual({ state: 'succeeded' })
    })
})

describe('combineSignals fallback (no AbortSignal.any)', () => {
    test('removes its listeners on cleanup when nothing aborted', () => {
        const any = AbortSignal.any
        // Simulate an older browser without AbortSignal.any.
        ;(AbortSignal as { any?: unknown }).any = undefined
        try {
            const caller = new AbortController()
            const internal = new AbortController()
            const callerRemove = vi.spyOn(caller.signal, 'removeEventListener')
            const internalRemove = vi.spyOn(internal.signal, 'removeEventListener')
            const { signal, cleanup } = combineSignals(caller.signal, internal.signal)
            expect(signal).not.toBe(caller.signal)
            cleanup()
            expect(callerRemove).toHaveBeenCalledWith('abort', expect.any(Function))
            expect(internalRemove).toHaveBeenCalledWith('abort', expect.any(Function))
            // Detached: a later abort of the caller no longer reaches it.
            caller.abort()
            expect(signal.aborted).toBe(false)
        } finally {
            AbortSignal.any = any
        }
    })

    test('still forwards an abort from either side', () => {
        const any = AbortSignal.any
        // Simulate an older browser without AbortSignal.any.
        ;(AbortSignal as { any?: unknown }).any = undefined
        try {
            const caller = new AbortController()
            const internal = new AbortController()
            const { signal } = combineSignals(caller.signal, internal.signal)
            internal.abort('stop')
            expect(signal.aborted).toBe(true)
            expect(signal.reason).toBe('stop')
        } finally {
            AbortSignal.any = any
        }
    })

    test('the loop job detaches from the caller signal once wait() settles', async () => {
        const any = AbortSignal.any
        // Simulate an older browser without AbortSignal.any.
        ;(AbortSignal as { any?: unknown }).any = undefined
        try {
            const caller = new AbortController()
            const remove = vi.spyOn(caller.signal, 'removeEventListener')
            const job = createPresetBatchToolLoopJob({
                firstJob: makeJob('batch-1', async () => success('done')),
                providerLabel: 'Anthropic',
                initialMessages,
                maxSteps: 8,
                formatReasoning: () => '',
                prepareNext: vi.fn(),
                submitNext: vi.fn(),
                executeTool: vi.fn(),
            })
            const result = await job.wait({ signal: caller.signal })
            expect(result).toEqual({ type: 'success', result: 'done' })
            expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
        } finally {
            AbortSignal.any = any
        }
    })
})

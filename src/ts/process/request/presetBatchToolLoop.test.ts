import { describe, expect, test, vi } from 'vitest'
import { ToolLoopAbortError } from 'src/ts/preset/adapter/toolLoop'
import type { AdapterChatMessage, AdapterToolCall } from 'src/ts/preset/adapter/types'
import type {
    ProviderBatchJob, ProviderBatchMessageResult, ProviderJobResult, ProviderJobStatus, ProviderRequestJob,
} from './providerJob'
import { createPresetBatchToolLoopJob } from './presetBatchToolLoop'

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
})

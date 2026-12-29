import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { get } from 'svelte/store'
import { requestStatuses, startStatus, stopStatusTimer } from 'src/ts/status/requestStatus'
import { wrapAnthropicBatchStatusJob } from './anthropicBatchStatusJob'
import type { ProviderJobResult, ProviderJobStatus, ProviderJobWaitOptions, ProviderRequestJob } from './providerJob'

function makeJob(
    initialStatus: ProviderJobStatus,
    waitImpl: (options?: ProviderJobWaitOptions) => Promise<ProviderJobResult>,
    onCancel: () => void = () => {},
): ProviderRequestJob {
    let status = initialStatus
    return {
        id: 'batch_123',
        provider: 'anthropic',
        kind: 'message-batch',
        createdAt: 0,
        getStatus: () => status,
        cancel: async () => { onCancel(); status = { state: 'cancel-requested' } },
        wait: async (options) => waitImpl({
            ...options,
            onStatus: (next) => {
                status = next
                options?.onStatus?.(next)
            },
        }),
    }
}

describe('wrapAnthropicBatchStatusJob', () => {
    beforeEach(() => {
        requestStatuses.set(new Map())
    })

    afterEach(() => {
        requestStatuses.set(new Map())
        stopStatusTimer()
        vi.restoreAllMocks()
    })

    // Stop wins: the send pipeline discards an answer that lands after Stop
    // (as the server-side batch path does), so the wrapper reports the late
    // success as canceled and must not end the toast green.
    test('reports a late successful batch result after abort as canceled', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const forwarded: string[] = []
        const job = makeJob({ state: 'cancel-requested' }, async (options) => {
            options?.onStatus?.({ state: 'succeeded' })
            return { type: 'success', result: 'Late success' }
        })

        const result = await wrapAnthropicBatchStatusJob(job, 'g1').wait({
            signal: controller.signal,
            onStatus: (status) => forwarded.push(status.state),
        })

        const entry = get(requestStatuses).get('g1')!
        expect(result).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(forwarded).toEqual(['succeeded'])
        expect(entry.phase).toBe('aborted')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch canceled', tone: 'warn' })
        expect(entry.badges).not.toContainEqual({ key: 'batch', text: 'Batch completed', tone: 'success' })
    })

    test('defers aborted terminal non-success statuses until abort reclassification', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const forwarded: string[] = []
        const job = makeJob({ state: 'failed', message: 'Provider failed after abort' }, async (options) => {
            options?.onStatus?.({ state: 'expired', message: 'Provider expired after abort' })
            return { type: 'fail', result: 'Provider expired after abort' }
        })

        const result = await wrapAnthropicBatchStatusJob(job, 'g1').wait({
            signal: controller.signal,
            onStatus: (status) => forwarded.push(status.state),
        })

        const entry = get(requestStatuses).get('g1')!
        expect(result).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(forwarded).toEqual(['expired'])
        expect(entry.phase).toBe('aborted')
        expect(entry.error).toBeUndefined()
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch canceled', tone: 'warn' })
    })

    test('requests provider cancellation when wait starts with an aborted signal', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        let cancelCalls = 0
        const job = makeJob(
            { state: 'submitted' },
            async () => ({ type: 'canceled', result: 'Aborted' }),
            () => { cancelCalls++ },
        )

        const result = await wrapAnthropicBatchStatusJob(job, 'g1').wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(cancelCalls).toBe(1)
        expect(get(requestStatuses).get('g1')!.badges).toContainEqual({
            key: 'batch',
            text: 'Batch canceled',
            tone: 'warn',
        })
    })

    test('defers success terminal status until mapped result is finished', async () => {
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const job = makeJob({ state: 'submitted' }, async (options) => {
            options?.onStatus?.({ state: 'succeeded' })
            return { type: 'success', result: 'raw' }
        })
        const wrapped = wrapAnthropicBatchStatusJob(job, 'g1')

        const result = await wrapped.wait({ deferSuccessStatus: true })

        expect(result).toEqual({ type: 'success', result: 'raw' })
        expect(get(requestStatuses).get('g1')!.phase).toBe('waiting')

        wrapped.finishMappedResult?.({ type: 'fail', result: 'after-request failed' })

        const entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('failed')
        expect(entry.error).toBe('after-request failed')
    })

    test('publishes normal success lifecycle', async () => {
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const job = makeJob({ state: 'submitted' }, async (options) => {
            options?.onStatus?.({ state: 'running', message: 'Anthropic batch in_progress' })
            return { type: 'success', result: 'done' }
        })

        const result = await wrapAnthropicBatchStatusJob(job, 'g1').wait()

        const entry = get(requestStatuses).get('g1')!
        expect(result).toEqual({ type: 'success', result: 'done' })
        expect(entry.phase).toBe('done')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch completed', tone: 'success' })
    })

    test('keeps wait() resolving when the provider cancel rejects', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        let cancelCalls = 0
        const job = makeJob(
            { state: 'submitted' },
            async () => ({ type: 'canceled', result: 'Aborted' }),
            () => { cancelCalls++; throw new Error('cancel down') },
        )

        const result = await wrapAnthropicBatchStatusJob(job, 'g1').wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(cancelCalls).toBe(1)
        expect(errorSpy).toHaveBeenCalled()
        const entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('aborted')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch canceled', tone: 'warn' })
    })

    test('ignores status published after wait() settled', async () => {
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        let lateStatus: ((status: ProviderJobStatus) => void) | undefined
        const job = makeJob({ state: 'submitted' }, async (options) => {
            lateStatus = options?.onStatus
            options?.onStatus?.({ state: 'running', message: 'Anthropic batch in_progress' })
            return { type: 'success', result: 'done' }
        })
        const wrapped = wrapAnthropicBatchStatusJob(job, 'g1')

        await wrapped.wait()

        const settled = get(requestStatuses).get('g1')!
        expect(settled.phase).toBe('done')
        const badgesAfterSettle = settled.badges.map((badge) => ({ ...badge }))
        const phaseAfterSettle = settled.phase

        lateStatus?.({ state: 'failed', message: 'late failure' })

        const after = get(requestStatuses).get('g1')!
        expect(after.phase).toBe(phaseAfterSettle)
        expect(after.badges).toEqual(badgesAfterSettle)
    })

    test('keeps cancel-requested when the provider cancel throws', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        let resolveWait: ((result: ProviderJobResult) => void) | undefined
        let cancelCalls = 0
        const job = makeJob(
            { state: 'submitted' },
            () => new Promise<ProviderJobResult>((resolve) => { resolveWait = resolve }),
            () => { cancelCalls++; throw new Error('cancel down') },
        )

        const waiting = wrapAnthropicBatchStatusJob(job, 'g1').wait({ signal: controller.signal })
        await new Promise((resolve) => setTimeout(resolve, 0))

        let entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('waiting')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })
        expect(entry.badges).not.toContainEqual({ key: 'batch', text: 'Batch submitted', tone: 'info' })
        expect(errorSpy).toHaveBeenCalled()
        expect(cancelCalls).toBe(1)

        resolveWait?.({ type: 'canceled', result: 'Aborted' })
        await waiting
        entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('aborted')
    })

    test('skips stale submitted status when wait() starts already aborted', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        let resolveWait: ((result: ProviderJobResult) => void) | undefined
        let cancelCalls = 0
        let status: ProviderJobStatus = { state: 'submitted' }
        const job: ProviderRequestJob = {
            id: 'batch_1',
            provider: 'anthropic',
            kind: 'message-batch',
            createdAt: 0,
            getStatus: () => status,
            // A successful cancel that leaves a pre-cancel status must not be
            // published either.
            cancel: async () => { cancelCalls++ },
            wait: () => new Promise<ProviderJobResult>((resolve) => { resolveWait = resolve }),
        }

        const waiting = wrapAnthropicBatchStatusJob(job, 'g1').wait({ signal: controller.signal })
        await new Promise((resolve) => setTimeout(resolve, 0))

        let entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('waiting')
        expect(cancelCalls).toBe(1)
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })
        expect(entry.badges).not.toContainEqual({ key: 'batch', text: 'Batch submitted', tone: 'info' })

        resolveWait?.({ type: 'canceled', result: 'Aborted' })
        await waiting
        entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('aborted')
    })

    test('does not end the toast when cancel reports a terminal state early', async () => {
        const controller = new AbortController()
        controller.abort()
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        let resolveWait: ((result: ProviderJobResult) => void) | undefined
        let status: ProviderJobStatus = { state: 'submitted' }
        const job: ProviderRequestJob = {
            id: 'batch_1',
            provider: 'anthropic',
            kind: 'message-batch',
            createdAt: 0,
            getStatus: () => status,
            cancel: async () => { status = { state: 'canceled', message: 'provider canceled' } },
            wait: () => new Promise<ProviderJobResult>((resolve) => { resolveWait = resolve }),
        }

        const waiting = wrapAnthropicBatchStatusJob(job, 'g1').wait({ signal: controller.signal })
        await new Promise((resolve) => setTimeout(resolve, 0))

        // The cancel response says canceled, but the provider's final state is
        // not known yet, so the toast must stay in cancel-requested until
        // wait() settles.
        let entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('waiting')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })

        resolveWait?.({ type: 'success', result: 'late success' })
        expect(await waiting).toEqual({ type: 'canceled', result: 'Aborted' })
        entry = get(requestStatuses).get('g1')!
        expect(entry.phase).toBe('aborted')
        expect(entry.badges).toContainEqual({ key: 'batch', text: 'Batch canceled', tone: 'warn' })
    })

    test('ignores standalone cancel() after wait() settled', async () => {
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
        let cancelCalls = 0
        const job = makeJob(
            { state: 'submitted' },
            async () => ({ type: 'success', result: 'done' }),
            () => { cancelCalls++ },
        )
        const wrapped = wrapAnthropicBatchStatusJob(job, 'g1')

        await wrapped.wait()
        expect(get(requestStatuses).get('g1')!.phase).toBe('done')

        await wrapped.cancel()
        expect(cancelCalls).toBe(0)
        expect(get(requestStatuses).get('g1')!.phase).toBe('done')
    })
})

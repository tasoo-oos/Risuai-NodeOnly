import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { get } from 'svelte/store'
import { requestStatuses, startStatus, stopStatusTimer } from 'src/ts/status/requestStatus'
import { wrapBatchStatusJob } from './batchStatusJob'
import type { ProviderJobResult, ProviderJobStatus, ProviderJobWaitOptions, ProviderRequestJob } from './providerJob'

interface ControlledJob {
    job: ProviderRequestJob
    resolve: (result: ProviderJobResult) => void
    reject: (error: unknown) => void
    emit: (status: ProviderJobStatus) => void
    cancelCalls: () => number
    setStatus: (status: ProviderJobStatus) => void
    started: Promise<void>
}

function controlledJob(options: { cancelStatus?: ProviderJobStatus } = {}): ControlledJob {
    let status: ProviderJobStatus = { state: 'submitted' }
    let onStatus: ((status: ProviderJobStatus) => void) | undefined
    let resolve!: (result: ProviderJobResult) => void
    let reject!: (error: unknown) => void
    let markStarted!: () => void
    const started = new Promise<void>((r) => { markStarted = r })
    let cancels = 0
    const job: ProviderRequestJob = {
        id: 'batch_1',
        provider: 'anthropic',
        kind: 'message-batch',
        createdAt: 0,
        getStatus: () => status,
        cancel: async () => {
            cancels += 1
            status = options.cancelStatus ?? { state: 'cancel-requested' }
        },
        wait: (waitOptions?: ProviderJobWaitOptions) => new Promise<ProviderJobResult>((res, rej) => {
            onStatus = waitOptions?.onStatus
            resolve = res
            reject = rej
            markStarted()
        }),
    }
    return {
        job,
        resolve: (result) => resolve(result),
        reject: (error) => reject(error),
        emit: (next) => {
            status = next
            onStatus?.(next)
        },
        cancelCalls: () => cancels,
        setStatus: (next) => { status = next },
        started,
    }
}

const entry = () => get(requestStatuses).get('g1')!

describe('wrapBatchStatusJob', () => {
    beforeEach(() => {
        requestStatuses.set(new Map())
        startStatus('g1', { kind: 'main', label: 'preset', phase: 'waiting', now: 0 })
    })

    afterEach(() => {
        requestStatuses.set(new Map())
        stopStatusTimer()
        vi.restoreAllMocks()
    })

    test('a terminal status forwarded by the job does not end the toast before wait() resolves', async () => {
        // Batch tool loop: turn 2 fails, but the loop maps it to a partial
        // success with turn 1's answer.
        const c = controlledJob()
        const forwarded: string[] = []
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait({ onStatus: (status) => forwarded.push(status.state) })
        await c.started
        c.emit({ state: 'running', message: 'turn 2' })
        c.emit({ state: 'failed', message: 'turn 2 failed' })
        expect(entry().phase).toBe('waiting')
        expect(entry().error).toBeUndefined()

        c.resolve({ type: 'success', result: 'partial answer' })
        expect(await waiting).toEqual({ type: 'success', result: 'partial answer' })
        expect(forwarded).toEqual(['running', 'failed'])
        expect(entry().phase).toBe('done')
        expect(entry().error).toBeUndefined()
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch completed', tone: 'success' })
    })

    test.each([
        [{ type: 'fail', result: 'provider failed' } as ProviderJobResult, 'failed'],
        [{ type: 'canceled', result: 'Batch canceled' } as ProviderJobResult, 'aborted'],
    ])('wait() still publishes the terminal outcome %#', async (result, phase) => {
        const c = controlledJob()
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait()
        await c.started
        c.emit({ state: result.type === 'fail' ? 'failed' : 'canceled', message: result.result })
        expect(entry().phase).toBe('waiting')
        c.resolve(result)
        expect(await waiting).toEqual(result)
        expect(entry().phase).toBe(phase)
        if (phase === 'failed') expect(entry().error).toBe('provider failed')
    })

    test('an abort mid-wait requests cancel and maps a failure to canceled', async () => {
        const c = controlledJob()
        const controller = new AbortController()
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait({ signal: controller.signal })
        await c.started
        c.emit({ state: 'running', message: 'in progress' })
        controller.abort()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(c.cancelCalls()).toBe(1)
        expect(entry().phase).toBe('waiting')
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })

        c.resolve({ type: 'fail', result: 'canceled upstream' })
        expect(await waiting).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(entry().phase).toBe('aborted')
        expect(entry().error).toBeUndefined()
    })

    test('a rejecting job.wait() fails the toast and rethrows', async () => {
        const c = controlledJob()
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait()
        await c.started
        c.reject(new Error('poll loop crashed'))
        await expect(waiting).rejects.toThrow('poll loop crashed')
        expect(entry().phase).toBe('failed')
        expect(entry().error).toBe('poll loop crashed')
        // The batch badge ends too instead of staying 'Batch submitted'.
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'poll loop crashed', tone: 'warn' })
    })

    test('a rejecting job.wait() after abort resolves as canceled', async () => {
        const c = controlledJob()
        const controller = new AbortController()
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait({ signal: controller.signal })
        await c.started
        controller.abort()
        c.reject(new Error('aborted fetch'))
        expect(await waiting).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(entry().phase).toBe('aborted')
        expect(entry().error).toBeUndefined()
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch canceled', tone: 'warn' })
    })

    test('standalone cancel() during wait publishes cancel-requested without ending the toast', async () => {
        const c = controlledJob({ cancelStatus: { state: 'canceled', message: 'provider canceled' } })
        const wrapped = wrapBatchStatusJob(c.job, 'g1')
        const waiting = wrapped.wait()
        await c.started
        await wrapped.cancel()
        expect(c.cancelCalls()).toBe(1)
        // The job reports canceled already, but only wait() may end the toast
        // (the batch can still finish with a late success).
        expect(entry().phase).toBe('waiting')
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })

        c.resolve({ type: 'success', result: 'late success' })
        await waiting
        expect(entry().phase).toBe('done')
    })

    test('a pre-cancel progress status after Stop keeps the cancel-requested badge', async () => {
        const c = controlledJob()
        const controller = new AbortController()
        const waiting = wrapBatchStatusJob(c.job, 'g1').wait({ signal: controller.signal })
        await c.started
        controller.abort()
        await new Promise((resolve) => setTimeout(resolve, 0))
        // A poll that raced the cancel still reports running.
        c.emit({ state: 'running', message: 'still running' })
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })
        c.resolve({ type: 'canceled', result: 'Batch canceled' })
        await waiting
        expect(entry().phase).toBe('aborted')
    })

    test('standalone cancel() does not publish a stale pre-cancel status', async () => {
        const c = controlledJob({ cancelStatus: { state: 'running', message: 'still running' } })
        const wrapped = wrapBatchStatusJob(c.job, 'g1')
        const waiting = wrapped.wait()
        await c.started
        await wrapped.cancel()
        expect(entry().badges).toContainEqual({ key: 'batch', text: 'Batch cancel requested', tone: 'warn' })
        expect(entry().badges).not.toContainEqual({ key: 'batch', text: 'still running', tone: 'info' })
        c.resolve({ type: 'canceled', result: 'Batch canceled' })
        await waiting
        expect(entry().phase).toBe('aborted')
    })
})

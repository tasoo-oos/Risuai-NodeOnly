import { describe, expect, test, vi } from 'vitest'
import {
    TRANSIENT_OUTAGE_STEP_CAP_MS,
    TransientOutage,
    decorateJob,
    resolveRequestJob,
    type ProviderJobResult,
    type ProviderRequestJob,
} from './providerJob'
import type { requestDataResponse } from './request'

function fakeJob(wait: ProviderRequestJob['wait']): ProviderRequestJob {
    return {
        id: 'job-1',
        provider: 'anthropic',
        kind: 'message-batch',
        createdAt: 42,
        getStatus: () => ({ state: 'running' }),
        cancel: async () => {},
        wait,
    }
}

function jobResponse(job: ProviderRequestJob): requestDataResponse {
    return {
        type: 'job',
        job,
        special: { emotion: 'happy' },
        model: 'claude-test',
        modelLabel: 'Claude Test',
    } as requestDataResponse
}

const extras = { special: { emotion: 'happy' }, model: 'claude-test', modelLabel: 'Claude Test' }

describe('resolveRequestJob', () => {
    test('passes non-job responses through unchanged', async () => {
        const res: requestDataResponse = { type: 'success', result: 'plain', model: 'm' }
        expect(await resolveRequestJob(res)).toBe(res)
        const fail: requestDataResponse = { type: 'fail', result: 'nope' }
        expect(await resolveRequestJob(fail)).toBe(fail)
    })

    test('waits for the job with the caller signal and keeps special/model/modelLabel', async () => {
        const controller = new AbortController()
        const wait = vi.fn(async (): Promise<ProviderJobResult> => ({ type: 'success', result: 'answer' }))
        const resolved = await resolveRequestJob(jobResponse(fakeJob(wait)), controller.signal)
        expect(wait).toHaveBeenCalledWith({ signal: controller.signal })
        expect(resolved).toEqual({ type: 'success', result: 'answer', ...extras })
    })

    test('maps a failed job to fail', async () => {
        const resolved = await resolveRequestJob(jobResponse(fakeJob(async () => ({ type: 'fail', result: 'provider error' }))))
        expect(resolved).toEqual({ type: 'fail', result: 'provider error', ...extras })
    })

    test('maps a canceled job to fail with a fallback message', async () => {
        expect(await resolveRequestJob(jobResponse(fakeJob(async () => ({ type: 'canceled' })))))
            .toEqual({ type: 'fail', result: 'Provider job canceled', ...extras })
        expect(await resolveRequestJob(jobResponse(fakeJob(async () => ({ type: 'canceled', result: 'Batch canceled' })))))
            .toEqual({ type: 'fail', result: 'Batch canceled', ...extras })
    })

    test('turns a rejecting wait() into a fail response instead of throwing', async () => {
        const resolved = await resolveRequestJob(jobResponse(fakeJob(async () => { throw new Error('poll crashed') })))
        expect(resolved).toEqual({ type: 'fail', result: 'poll crashed', ...extras })
        const nonError = await resolveRequestJob(jobResponse(fakeJob(async () => { throw 'boom' })))
        expect(nonError).toEqual({ type: 'fail', result: 'boom', ...extras })
    })
})

describe('decorateJob', () => {
    test('delegates to the base job unless overridden', async () => {
        const finishMappedResult = vi.fn()
        const cancel = vi.fn(async () => {})
        const wait = vi.fn(async (): Promise<ProviderJobResult> => ({ type: 'success', result: 'base' }))
        const base: ProviderRequestJob = {
            ...fakeJob(wait),
            cancel,
            finishMappedResult,
        }
        const decorated = decorateJob(base, {})
        expect(decorated).toMatchObject({ id: 'job-1', provider: 'anthropic', kind: 'message-batch', createdAt: 42 })
        expect(decorated.getStatus()).toEqual({ state: 'running' })
        await decorated.cancel()
        expect(cancel).toHaveBeenCalledTimes(1)
        const options = { deferSuccessStatus: true }
        expect(await decorated.wait(options)).toEqual({ type: 'success', result: 'base' })
        expect(wait).toHaveBeenCalledWith(options)
        expect(decorated.finishMappedResult).toBe(finishMappedResult)
    })

    test('uses the overrides when given', async () => {
        const baseCancel = vi.fn(async () => {})
        const base = { ...fakeJob(async () => ({ type: 'fail', result: 'base' })), cancel: baseCancel }
        const cancel = vi.fn(async () => {})
        const finishMappedResult = vi.fn()
        const decorated = decorateJob(base, {
            getStatus: () => ({ state: 'queued' }),
            cancel,
            wait: async () => ({ type: 'success', result: 'override' }),
            finishMappedResult,
        })
        expect(decorated.getStatus()).toEqual({ state: 'queued' })
        await decorated.cancel()
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(baseCancel).not.toHaveBeenCalled()
        expect(await decorated.wait()).toEqual({ type: 'success', result: 'override' })
        expect(decorated.finishMappedResult).toBe(finishMappedResult)
    })
})

describe('TransientOutage', () => {
    test('a single failure after a long gap is never lost', () => {
        const outage = new TransientOutage(10 * 60 * 1000)
        outage.fail(60 * 60 * 1000)
        expect(outage.lost()).toBe(false)
    })

    test('counts real gaps between failures until the window is exceeded', () => {
        const outage = new TransientOutage(60_000)
        let now = 0
        for (let i = 0; i < 12; i++) {
            outage.fail(now)
            now += 5_000
        }
        // 11 gaps of 5 s = 55 s
        expect(outage.lost()).toBe(false)
        outage.fail(now)
        outage.fail(now + 5_000)
        expect(outage.lost()).toBe(true)
        outage.reset()
        expect(outage.lost()).toBe(false)
    })

    test('a suspension between failures counts at most one capped step', () => {
        const outage = new TransientOutage(10 * 60 * 1000)
        outage.fail(0)
        outage.fail(5 * 60 * 60 * 1000)
        outage.fail(5 * 60 * 60 * 1000 + 1_000)
        expect(outage.lost()).toBe(false)
        // Each suspension adds only the cap.
        let now = 5 * 60 * 60 * 1000 + 1_000
        for (let i = 0; i < 4; i++) {
            now += 60 * 60 * 1000
            outage.fail(now)
        }
        // 2 min + 1 s + 4 x 2 min > 10 min
        expect(outage.lost()).toBe(true)
        expect(TRANSIENT_OUTAGE_STEP_CAP_MS).toBe(2 * 60 * 1000)
    })

    test('needs a minimum number of failures', () => {
        const outage = new TransientOutage(1_000, { stepCapMs: 10_000, minFailures: 3 })
        outage.fail(0)
        outage.fail(5_000)
        expect(outage.lost()).toBe(false)
        outage.fail(6_000)
        expect(outage.lost()).toBe(true)
    })

    test('a clock that goes backwards adds nothing', () => {
        const outage = new TransientOutage(1_000, { minFailures: 1 })
        outage.fail(10_000)
        outage.fail(0)
        expect(outage.lost()).toBe(false)
    })
})

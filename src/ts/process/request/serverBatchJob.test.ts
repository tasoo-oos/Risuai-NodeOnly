import { afterEach, describe, expect, test, vi } from 'vitest'
import { get } from 'svelte/store'
import { clearStatus, requestStatuses, startStatus, stopStatusTimer } from 'src/ts/status/requestStatus'
import { wrapBatchStatusJob } from './batchStatusJob'

vi.mock('src/ts/globalApi.svelte', () => ({
    forageStorage: { createAuth: async () => 'test-auth' },
}))
// serverBatchJob -> batchRequestLog -> requestLog pulls in the app database;
// the logger's output is asserted through the injected onRequestLog callback,
// so the database-backed collector is irrelevant here.
vi.mock('src/ts/requestLog', () => ({
    recordRequestLog: vi.fn(),
    stripInlineMedia: (value: string) => value,
}))

const {
    ServerBatchJob,
    createServerBatchJob,
    SERVER_BATCH_POLL_MS,
    SERVER_BATCH_STATUS_LOST_MS,
} = await import('./serverBatchJob')

interface Call {
    url: string
    init: RequestInit
}

function fakeFetch(responder: (call: Call) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
    const calls: Call[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input)
        calls.push({ url, init })
        return responder({ url, init })
    }) as typeof fetch
    return { fetchImpl, calls }
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    })
}

function text(body: string, status = 200): Response {
    return new Response(body, {
        status,
        headers: { 'content-type': 'text/plain' },
    })
}

const ANTHROPIC_MESSAGE = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'batch answer' }],
    usage: { input_tokens: 5, output_tokens: 2 },
}

function jobRecord(overrides: Record<string, unknown> = {}) {
    return {
        id: 'job-1',
        chatId: 'chat-1',
        generationId: 'gen-1',
        adapterKind: 'anthropic-messages',
        status: 'running',
        batchProvider: 'anthropic',
        batchState: 'running',
        batchMessage: 'Anthropic batch in_progress',
        ...overrides,
    }
}

function makeJob(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
    return new ServerBatchJob('job-1', 'anthropic-messages', {
        provider: 'anthropic',
        adapterKind: 'anthropic-messages',
        fetchImpl,
        sleep: async () => {},
        pollMs: 1,
        ...extra,
    })
}

afterEach(() => {
    vi.clearAllMocks()
})

describe('ServerBatchJob', () => {
    test.each([132242, 0, undefined])('publishes reported Deferred cache usage (%s) only on mapped success', async (cached) => {
        const provider = 'vertex-gemini-deferred'
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url.endsWith('/stream')) return json({
                status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Reply' }] }],
                usage: { total_input_tokens: 134291, total_cached_tokens: cached, total_output_tokens: 2, total_thought_tokens: 1 },
            })
            if (url.endsWith('/claim')) return json({ success: true, claimed: true })
            return json(jobRecord({ adapterKind: provider, batchProvider: provider, status: 'done', inputTokens: 141165 }))
        })
        const server = new ServerBatchJob('job-1', provider, { provider, adapterKind: provider, fetchImpl })
        const job = wrapBatchStatusJob(server, 'gen-1', true)
        startStatus('gen-1', { kind: 'main', label: 'Gemini', phase: 'waiting', now: Date.now() })
        try {
            const result = await job.wait({ deferSuccessStatus: true })
            expect(get(requestStatuses).get('gen-1')?.inputTokens).toBeUndefined()
            job.finishMappedResult?.(result)
            const entry = get(requestStatuses).get('gen-1')!
            expect(entry).toMatchObject({ phase: 'done', inputTokens: 134291, responseTokens: 3 })
            expect(entry.cachedTokens).toBe(cached)
            if (cached) expect(Math.round(entry.cachedTokens! / entry.inputTokens! * 100)).toBe(98)
        } finally {
            clearStatus('gen-1')
            stopStatusTimer()
        }
    })

    test('the default browser fetch can poll, read, claim and cancel Deferred jobs without a reload', async () => {
        const provider = 'vertex-gemini-deferred'
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({
                adapterKind: provider, batchProvider: provider, status: 'done', batchState: 'done',
            }))
            if (url.endsWith('/stream')) return json({
                status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Reply' }] }],
            })
            if (url.endsWith('/claim')) return json({ success: true, claimed: true })
            if (url.endsWith('/cancel')) return json({ success: true, cancelling: true })
            throw new Error(`unexpected ${url}`)
        })
        // Arrow mocks don't enforce Window.fetch's receiver check. A method
        // call on the job itself fails before the browser sends any request.
        const originalFetch = globalThis.fetch
        globalThis.fetch = function (this: unknown, input, init) {
            if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
            return fetchImpl(input, init)
        }
        try {
            const options = {
                provider, adapterKind: provider,
                sleep: async () => { throw new Error('a finished job should not need a retry') },
            }
            const job = new ServerBatchJob('job-1', provider, options)
            expect(await job.wait()).toEqual({ type: 'success', result: 'Reply', finishReason: 'completed' })
            await new ServerBatchJob('job-2', provider, options).cancel()
            expect(calls.map(({ url, init }) => `${init.method ?? 'GET'} ${url}`)).toEqual([
                'GET /api/model-jobs/job-1',
                'GET /api/model-jobs/job-1/stream',
                'POST /api/model-jobs/job-1/claim',
                'POST /api/model-jobs/job-2/cancel',
            ])
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test('polls the server job, reads the stored result and logs the outcome', async () => {
        const logs: any[] = []
        let polls = 0
        const { fetchImpl, calls } = fakeFetch(({ url, init }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                return json(polls < 2 ? jobRecord() : jobRecord({
                    status: 'done',
                    batchState: 'done',
                    batchMessage: 'Batch completed',
                    batchResult: { url: 'https://provider/results', status: 200, durationMs: 1234 },
                }))
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url} ${init.method ?? ''}`)
        })
        const statuses: string[] = []
        const job = makeJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })
        const response = await job.waitForResponse({ onStatus: (status) => statuses.push(status.state) })
        expect(response.type).toBe('success')
        if (response.type !== 'success') return
        expect(response.response.text).toBe('batch answer')
        expect(statuses).toContain('running')
        expect(statuses).toContain('succeeded')
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
            phase: 'result',
            success: true,
            aborted: false,
            url: 'https://provider/results',
            status: 200,
            usage: { promptTokens: 5, completionTokens: 2 },
        })
        expect(logs[0].responseBody).toContain('batch answer')
    })

    test('waits for the provider to confirm cancellation instead of resolving on abort', async () => {
        let cancelled = false
        let polls = 0
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') {
                cancelled = true
                return json({ success: true, cancelling: true })
            }
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (!cancelled) return json(jobRecord())
                return json(jobRecord({
                    status: 'aborted',
                    batchState: 'canceled',
                    batchMessage: 'Batch canceled',
                }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const controller = new AbortController()
        const job = makeJob(fetchImpl)
        const waiting = job.waitForResponse({ signal: controller.signal })
        // Let the first poll attach, then press Stop.
        await Promise.resolve()
        controller.abort()
        const result = await waiting
        expect(result.type).toBe('canceled')
        expect(cancelled).toBe(true)
        expect(polls).toBeGreaterThan(0)
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/cancel')).toBe(true)
        // The result endpoint is never read after a cancel.
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/stream')).toBe(false)
    })

    test('a batch that finished after Stop is discarded and claimed', async () => {
        let done = false
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') {
                done = true
                return json({ success: true, cancelling: true })
            }
            if (url === '/api/model-jobs/job-1') {
                return json(done
                    ? jobRecord({ status: 'done', batchState: 'done', batchMessage: 'Batch completed' })
                    : jobRecord())
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const controller = new AbortController()
        const job = makeJob(fetchImpl)
        const waiting = job.waitForResponse({ signal: controller.signal })
        controller.abort()
        const result = await waiting
        expect(result.type).toBe('canceled')
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/stream')).toBe(false)
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
    })

    test('a 404 status is definitive (no 10-minute retry loop)', async () => {
        const { fetchImpl, calls } = fakeFetch(() => json({ error: 'Job not found' }, 404))
        const job = makeJob(fetchImpl)
        const result = await job.waitForResponse()
        expect(result).toEqual({ type: 'fail', result: 'Batch job not found' })
        expect(calls.filter((call) => call.url === '/api/model-jobs/job-1')).toHaveLength(1)
    })

    test('a permanent result-read error fails instead of retrying forever', async () => {
        let streams = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                return json(jobRecord({ status: 'done', batchState: 'done', batchMessage: 'Batch completed' }))
            }
            if (url === '/api/model-jobs/job-1/stream') {
                streams += 1
                return text('result gone', 404)
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl)
        const result = await job.waitForResponse()
        expect(result).toEqual({ type: 'fail', result: 'batch result HTTP 404' })
        expect(streams).toBe(1)
    })

    test('Stop during the result read discards the answer', async () => {
        let streamStarted!: () => void
        const started = new Promise<void>((resolve) => { streamStarted = resolve })
        let resolveStream!: (value: Response) => void
        const streamResponse = new Promise<Response>((resolve) => { resolveStream = resolve })
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                return json(jobRecord({ status: 'done', batchState: 'done', batchMessage: 'Batch completed' }))
            }
            if (url === '/api/model-jobs/job-1/stream') {
                streamStarted()
                return streamResponse
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            if (url === '/api/model-jobs/job-1/cancel') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const controller = new AbortController()
        const job = makeJob(fetchImpl)
        const waiting = job.waitForResponse({ signal: controller.signal })
        await started
        controller.abort()
        resolveStream(new Response(JSON.stringify(ANTHROPIC_MESSAGE)))
        const result = await waiting
        expect(result.type).toBe('canceled')
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
    })

    test('adopts a cancel requested by another tab', async () => {
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls === 1) {
                    return json(jobRecord({ batchState: 'cancel-requested', batchCancelRequested: true }))
                }
                return json(jobRecord({ status: 'aborted', batchState: 'canceled', batchMessage: 'Batch canceled' }))
            }
            if (url === '/api/model-jobs/job-1/cancel') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl)
        const result = await job.waitForResponse()
        expect(result.type).toBe('canceled')
    })

    test('polls at a constant interval (no exponential backoff)', async () => {
        expect(SERVER_BATCH_POLL_MS).toBe(3_000)
        const sleeps: number[] = []
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls < 4) return json(jobRecord())
                return json(jobRecord({ status: 'aborted', batchState: 'canceled' }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: SERVER_BATCH_POLL_MS,
            sleep: async (ms: number) => { sleeps.push(ms) },
        })
        expect((await job.waitForResponse()).type).toBe('canceled')
        expect(sleeps).toEqual([SERVER_BATCH_POLL_MS, SERVER_BATCH_POLL_MS, SERVER_BATCH_POLL_MS])
    })

    test('a hung status request times out as transient and the poll continues to the result', async () => {
        let polls = 0
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls === 1) return new Promise<Response>(() => {})
                if (polls === 2) return json(jobRecord({ status: 'running' }))
                return json(jobRecord({ status: 'done', batchState: 'done' }))
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, { pollMs: 1, statusTimeoutMs: 10 })
        const result = await job.waitForResponse()
        expect(result.type).toBe('success')
        expect(polls).toBeGreaterThanOrEqual(3)
        const statusCalls = calls.filter((call) => call.url === '/api/model-jobs/job-1')
        expect(statusCalls.every((call) => call.init.cache === 'no-store')).toBe(true)
        const resultCall = calls.find((call) => call.url === '/api/model-jobs/job-1/stream')
        expect(resultCall?.init.cache).toBe('no-store')
    })

    test('a hung result download times out and is retried as transient', async () => {
        let results = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') {
                results += 1
                if (results === 1) return new Promise<Response>(() => {})
                return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, { pollMs: 1, resultTimeoutMs: 10 })
        expect((await job.waitForResponse()).type).toBe('success')
        expect(results).toBe(2)
    })

    test('a hung cancel request times out and remains retryable', async () => {
        let cancels = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') {
                cancels += 1
                return new Promise<Response>(() => {})
            }
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, { cancelTimeoutMs: 10 })
        await job.cancel()
        expect(cancels).toBe(1)
        await job.cancel()
        expect(cancels).toBe(2)
    })

    test('waitForResponse is memoized: concurrent callers share one poll loop', async () => {
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                return json(jobRecord({ status: 'aborted', batchState: 'canceled' }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl)
        const [a, b] = await Promise.all([job.waitForResponse(), job.waitForResponse()])
        expect(a.type).toBe('canceled')
        expect(b.type).toBe('canceled')
        expect(calls.filter((call) => call.url === '/api/model-jobs/job-1')).toHaveLength(1)
    })

    test('a read failure right after a long suspension does not fail the batch', async () => {
        // Screen lock / backgrounded tab: the loop freezes in sleep, the batch
        // finishes meanwhile, and the first read after resume fails because
        // the network is still reconnecting.
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls === 1) return json(jobRecord())
                if (polls === 2) throw new TypeError('Failed to fetch')
                return json(jobRecord({ status: 'done', batchState: 'done' }))
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, {
            sleep: async (ms: number) => {
                // The first sleep spans a 30-minute suspension.
                now += polls === 1 ? 30 * 60 * 1000 : ms
            },
        })
        try {
            const response = await job.waitForResponse()
            expect(response.type).toBe('success')
        } finally {
            vi.restoreAllMocks()
        }
    })

    test('a sustained status outage still releases the send', async () => {
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                throw new TypeError('Failed to fetch')
            }
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: SERVER_BATCH_POLL_MS,
            sleep: async (ms: number) => { now += ms },
        })
        try {
            const response = await job.waitForResponse()
            expect(response.type).toBe('fail')
            if (response.type !== 'fail') return
            expect(response.result).toContain('Batch status unavailable')
            expect(polls).toBeGreaterThanOrEqual(Math.ceil(SERVER_BATCH_STATUS_LOST_MS / SERVER_BATCH_POLL_MS))
        } finally {
            vi.restoreAllMocks()
        }
    })

    test('slow failing reads give up after about ten minutes, not hours', async () => {
        // Every read hangs 60 s on a proxy/TCP timeout before failing.
        const start = 1_000_000
        let now = start
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                now += 60_000
                throw new TypeError('Failed to fetch')
            }
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: SERVER_BATCH_POLL_MS,
            sleep: async (ms: number) => { now += ms },
        })
        try {
            const response = await job.waitForResponse()
            expect(response.type).toBe('fail')
            const elapsed = now - start
            expect(elapsed).toBeGreaterThan(SERVER_BATCH_STATUS_LOST_MS)
            expect(elapsed).toBeLessThan(SERVER_BATCH_STATUS_LOST_MS + 3 * 60_000)
            expect(polls).toBeLessThan(15)
        } finally {
            vi.restoreAllMocks()
        }
    })

    test('suspensions between failed reads count at most a capped step', async () => {
        // Each failed read is followed by a 30-minute screen lock; three
        // failures span an hour of wall clock but only minutes of activity.
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls <= 3) throw new TypeError('Failed to fetch')
                return json(jobRecord({ status: 'done', batchState: 'done' }))
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl, {
            sleep: async () => { now += 30 * 60 * 1000 },
        })
        try {
            expect((await job.waitForResponse()).type).toBe('success')
        } finally {
            vi.restoreAllMocks()
        }
    })

    test('a server failure after Stop reports canceled and claims the row', async () => {
        const logs: any[] = []
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') return json({ success: true })
            if (url === '/api/model-jobs/job-1') {
                return json(jobRecord({ status: 'failed', error: 'provider exploded', batchCancelRequested: true }))
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const controller = new AbortController()
        controller.abort()
        const statuses: string[] = []
        const job = makeJob(fetchImpl, { onRequestLog: (entry: unknown) => logs.push(entry) })
        const result = await job.waitForResponse({
            signal: controller.signal,
            onStatus: (status) => statuses.push(status.state),
        })
        expect(result).toEqual({ type: 'canceled', result: 'Batch canceled' })
        expect(job.getStatus().state).toBe('canceled')
        expect(statuses).not.toContain('failed')
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ success: false, aborted: true })
    })

    test('a server failure without Stop still fails', async () => {
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'failed', error: 'provider exploded' }))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const result = await makeJob(fetchImpl).waitForResponse()
        expect(result).toEqual({ type: 'fail', result: 'provider exploded' })
    })

    test.each([
        ['null', 'null'],
        ['an error object', '{"error":"login required"}'],
        ['an unknown status', '{"status":"weird"}'],
        ['an array', '[]'],
        ['HTML', '<html>proxy</html>'],
    ])('a 200 status body that is %s is retried, not fatal', async (_case, body) => {
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls === 1) return text(body)
                return json(jobRecord({ status: 'done', batchState: 'done' }))
            }
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const result = await makeJob(fetchImpl).waitForResponse()
            expect(result.type).toBe('success')
            expect(polls).toBe(2)
        } finally {
            warn.mockRestore()
        }
    })

    test('Stop publishes cancel-requested at once, before the next poll', async () => {
        let releaseSleep!: () => void
        const sleeping = new Promise<void>((resolve) => { releaseSleep = resolve })
        let sleepStarted!: () => void
        const started = new Promise<void>((resolve) => { sleepStarted = resolve })
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') return json({ success: true })
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                return json(polls === 1 ? jobRecord() : jobRecord({ status: 'aborted', batchState: 'canceled' }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const statuses: string[] = []
        const controller = new AbortController()
        const job = makeJob(fetchImpl, {
            sleep: async () => {
                sleepStarted()
                await sleeping
            },
        })
        const waiting = job.waitForResponse({ signal: controller.signal, onStatus: (status) => statuses.push(status.state) })
        await started
        controller.abort()
        expect(statuses.at(-1)).toBe('cancel-requested')
        expect(job.getStatus().state).toBe('cancel-requested')
        releaseSleep()
        expect((await waiting).type).toBe('canceled')
    })

    // Stop wins over a completion race (the send pipeline discards a late
    // answer). The status is not regressed while the claim is in flight, and
    // the cancel is still recorded so that, if the claim request was lost,
    // the server marks the unclaimed row canceled and boot recovery does not
    // resurrect the stopped answer.
    test('Stop while a finished result is being claimed ends canceled and records the cancel', async () => {
        const controller = new AbortController()
        const statuses: string[] = []
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            if (url === '/api/model-jobs/job-1/claim') {
                controller.abort()
                throw new TypeError('Failed to fetch')
            }
            if (url === '/api/model-jobs/job-1/cancel') return json({ success: true, status: 'done' })
            throw new Error(`unexpected ${url}`)
        })
        const job = makeJob(fetchImpl)
        const result = await job.waitForResponse({ signal: controller.signal, onStatus: (status) => statuses.push(status.state) })
        expect(result).toEqual({ type: 'canceled', result: 'Batch canceled' })
        expect(job.getStatus().state).toBe('canceled')
        // succeeded -> canceled, never back to cancel-requested mid-claim.
        expect(statuses.slice(-2)).toEqual(['succeeded', 'canceled'])
        expect(calls.filter((call) => call.url === '/api/model-jobs/job-1/cancel')).toHaveLength(1)
    })

    test('a failed cancel is retried once per poll tick', async () => {
        let cancels = 0
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') {
                cancels += 1
                return cancels < 3 ? text('busy', 503) : json({ success: true })
            }
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                return json(polls < 5 ? jobRecord() : jobRecord({ status: 'aborted', batchState: 'canceled' }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const controller = new AbortController()
        controller.abort()
        const result = await makeJob(fetchImpl).waitForResponse({ signal: controller.signal })
        expect(result.type).toBe('canceled')
        // Pre-abort attempt + one retry per tick until delivered, never two
        // back-to-back in the same tick.
        expect(cancels).toBe(3)
        expect(polls).toBe(5)
    })

    test('a standalone cancel() that failed is retried during a status outage', async () => {
        let cancels = 0
        let polls = 0
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1/cancel') {
                cancels += 1
                if (cancels === 1) throw new TypeError('Failed to fetch')
                return json({ success: true })
            }
            if (url === '/api/model-jobs/job-1') {
                polls += 1
                if (polls < 3) throw new TypeError('Failed to fetch')
                return json(jobRecord({ status: 'aborted', batchState: 'canceled' }))
            }
            throw new Error(`unexpected ${url}`)
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const job = makeJob(fetchImpl)
            await job.cancel()
            expect(cancels).toBe(1)
            expect((await job.waitForResponse()).type).toBe('canceled')
            expect(cancels).toBe(2)
        } finally {
            warn.mockRestore()
        }
    })

    test('a transient /stream failure is retried and recovers', async () => {
        let streams = 0
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') {
                streams += 1
                if (streams === 1) throw new TypeError('Failed to fetch')
                if (streams === 2) return text('bad gateway', 502)
                return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const result = await makeJob(fetchImpl).waitForResponse()
            expect(result.type).toBe('success')
            expect(streams).toBe(3)
            expect(calls.filter((call) => call.url === '/api/model-jobs/job-1/claim')).toHaveLength(1)
        } finally {
            warn.mockRestore()
        }
    })

    test('a lost result read releases the send but leaves the row unclaimed for recovery', async () => {
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') return text('unavailable', 503)
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const logs: unknown[] = []
        const job = makeJob(fetchImpl, {
            pollMs: SERVER_BATCH_POLL_MS,
            sleep: async (ms: number) => { now += ms },
            onRequestLog: (entry: unknown) => logs.push(entry),
        })
        try {
            const result = await job.waitForResponse()
            expect(result.type).toBe('fail')
            if (result.type !== 'fail') return
            expect(result.result).toContain('Batch result unavailable')
            expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(false)
        } finally {
            vi.restoreAllMocks()
        }
    })

    test('an oversized result is rejected permanently and claimed', async () => {
        const huge = 'x'.repeat(32 * 1024 * 1024 + 1)
        let streams = 0
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') {
                streams += 1
                return new Response(huge)
            }
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const result = await makeJob(fetchImpl).waitForResponse()
            expect(result).toEqual({ type: 'fail', result: 'Batch result is too large' })
            expect(streams).toBe(1)
            expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
        } finally {
            warn.mockRestore()
        }
    })

    test('an unparseable result fails and is claimed', async () => {
        const logs: any[] = []
        const { fetchImpl, calls } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') return new Response('{not json')
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const result = await makeJob(fetchImpl, { onRequestLog: (entry: unknown) => logs.push(entry) }).waitForResponse()
        expect(result.type).toBe('fail')
        expect(calls.some((call) => call.url === '/api/model-jobs/job-1/claim')).toBe(true)
        expect(logs[0]).toMatchObject({ success: false, aborted: false })
    })

    test('parses a google-gemini result', async () => {
        const gemini = {
            candidates: [{ content: { role: 'model', parts: [{ text: 'gemini answer' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3 },
        }
        const { fetchImpl } = fakeFetch(({ url }) => {
            if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
            if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(gemini))
            if (url === '/api/model-jobs/job-1/claim') return json({ success: true })
            throw new Error(`unexpected ${url}`)
        })
        const job = new ServerBatchJob('job-1', 'google-gemini', {
            provider: 'vertex-gemini',
            adapterKind: 'google-gemini',
            fetchImpl,
            sleep: async () => {},
            pollMs: 1,
        })
        const result = await job.waitForResponse()
        expect(result.type).toBe('success')
        if (result.type !== 'success') return
        expect(result.response.text).toBe('gemini answer')
        expect(await job.wait()).toEqual({ type: 'success', result: 'gemini answer' })
    })

    // Another tab can claim a finished batch first. The live send still
    // delivers its answer: the claimer may be a stale tab that never slotted
    // it (it did not know the chat), and losing the reply is worse than the
    // rare duplicate the recovery hand-off grace leaves.
    describe('a batch already claimed by another tab', () => {
        test('a done row that is already claimed still delivers the answer', async () => {
            const { fetchImpl } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done', claimed: true }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: false })
                throw new Error(`unexpected ${url}`)
            })
            const result = await makeJob(fetchImpl).waitForResponse()
            expect(result.type).toBe('success')
            if (result.type !== 'success') return
            expect(result.response.text).toBe('batch answer')
        })

        test('losing the claim race after reading the answer still delivers it', async () => {
            const { fetchImpl } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(ANTHROPIC_MESSAGE))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: false })
                throw new Error(`unexpected ${url}`)
            })
            expect((await makeJob(fetchImpl).waitForResponse()).type).toBe('success')
        })
    })

    describe('Deferred tool actions require an exclusive claim before use', () => {
        const actionJournal = {
            status: 'requires_action',
            id: 'interaction-1',
            steps: [{ type: 'function_call', id: 'call-1', name: 'Dice', arguments: { sides: 6 } }],
        }
        const toolCalls = [{ id: 'call-1', name: 'Dice', arguments: '{"sides":6}' }]
        const deferredJob = (fetchImpl: typeof fetch) => new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
            provider: 'vertex-gemini-deferred',
            adapterKind: 'vertex-gemini-deferred',
            fetchImpl,
            sleep: async () => {},
            pollMs: 1,
            parseToolAction: () => ({ text: '', toolCalls, providerEcho: 'interaction-1', raw: null }),
        })

        test('returns tool calls only after claimed:true', async () => {
            const { fetchImpl, calls } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: true })
                throw new Error(`unexpected ${url}`)
            })
            const result = await deferredJob(fetchImpl).waitForResponse()
            expect(result.type).toBe('success')
            if (result.type !== 'success') return
            expect(result.response.toolCalls).toEqual(toolCalls)
            expect(calls.filter((call) => call.url.endsWith('/claim'))).toHaveLength(1)
        })

        test('a lost claim fails closed and never returns the tool calls', async () => {
            const logs: any[] = []
            const { fetchImpl } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: false })
                throw new Error(`unexpected ${url}`)
            })
            const job = new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
                provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', fetchImpl,
                sleep: async () => {}, pollMs: 1,
                parseToolAction: () => ({ text: '', toolCalls, providerEcho: 'interaction-1', raw: null }),
                onRequestLog: (entry) => logs.push(entry),
            })
            expect(await job.waitForResponse()).toEqual({ type: 'fail', result: 'Gemini Deferred tool action is no longer available' })
            expect(job.getStatus().state).toBe('failed')
            expect(logs[0]).toMatchObject({ success: false, aborted: false })
        })

        test('a cancel that lands between the status read and the claim fails closed with no retry', async () => {
            const { fetchImpl, calls } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                // Another tab/Stop canceled the row after our GET but before
                // the compare-and-swap claim: the server answers 409.
                if (url === '/api/model-jobs/job-1/claim') return json({ error: 'Job was canceled' }, 409)
                throw new Error(`unexpected ${url}`)
            })
            const result = await deferredJob(fetchImpl).waitForResponse()
            expect(result).toEqual({ type: 'fail', result: 'Gemini Deferred tool action claim failed' })
            expect(calls.filter((call) => call.url.endsWith('/claim'))).toHaveLength(1)
        })

        test('a failed claim request fails closed, while Stop during a claim resolves canceled', async () => {
            for (const abort of [false, true]) {
                const controller = new AbortController()
                const { fetchImpl } = fakeFetch(({ url }) => {
                    if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                    if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                    if (url === '/api/model-jobs/job-1/claim') {
                        if (abort) {
                            controller.abort()
                            return json({ success: true, claimed: true })
                        }
                        throw new TypeError('Failed to fetch')
                    }
                    if (url === '/api/model-jobs/job-1/cancel') return json({ success: true })
                    throw new Error(`unexpected ${url}`)
                })
                const job = new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
                    provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', fetchImpl,
                    sleep: async () => {}, pollMs: 1,
                    parseToolAction: () => ({ text: '', toolCalls, providerEcho: 'interaction-1', raw: null }),
                })
                const result = await job.waitForResponse({ signal: controller.signal })
                expect(result).toEqual(abort
                    ? { type: 'canceled', result: 'Deferred canceled' }
                    : { type: 'fail', result: 'Gemini Deferred tool action claim failed' })
            }
        })

        test('tool-enabled final answers log raw enriched provider JSON, not the extracted text', async () => {
            const finalJournal = {
                id: 'interaction-final', model: 'gemini-4-argon', status: 'completed',
                metadata: { kept: true },
                steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"answer":"OK"}' }] }],
                usage: { total_input_tokens: 3, total_output_tokens: 1 },
            }
            const logs: any[] = []
            const { fetchImpl } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(finalJournal))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: true })
                throw new Error(`unexpected ${url}`)
            })
            const job = new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
                provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', fetchImpl,
                sleep: async () => {}, pollMs: 1,
                parseToolAction: () => ({ text: '', toolCalls: [], providerEcho: 'interaction-final', raw: null }),
                extractText: () => 'EXTRACTED',
                onRequestLog: (entry) => logs.push(entry),
            })
            const result = await job.waitForResponse()
            expect(result.type).toBe('success')
            if (result.type !== 'success') return
            expect(result.response.text).toBe('EXTRACTED')
            expect(logs).toHaveLength(1)
            expect(logs[0]).toMatchObject({ success: true, responseBody: JSON.stringify(finalJournal) })
        })

        test('intermediate tool actions are never exposed in the result log', async () => {
            const logs: any[] = []
            const { fetchImpl } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                if (url === '/api/model-jobs/job-1/claim') return json({ success: true, claimed: true })
                throw new Error(`unexpected ${url}`)
            })
            const job = new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
                provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', fetchImpl,
                sleep: async () => {}, pollMs: 1,
                parseToolAction: () => ({ text: '', toolCalls, providerEcho: 'interaction-1', raw: null }),
                onRequestLog: (entry) => logs.push(entry),
            })
            const result = await job.waitForResponse()
            expect(result.type).toBe('success')
            if (result.type !== 'success') return
            expect(result.response.toolCalls).toEqual(toolCalls)
            expect(logs).toHaveLength(1)
            expect(logs[0]).toMatchObject({ success: true, responseBody: '[tool actions omitted]' })
        })

        test('a hung claim times out and fails closed without returning tool calls', async () => {
            const { fetchImpl, calls } = fakeFetch(({ url }) => {
                if (url === '/api/model-jobs/job-1') return json(jobRecord({ status: 'done', batchState: 'done' }))
                if (url === '/api/model-jobs/job-1/stream') return new Response(JSON.stringify(actionJournal))
                if (url === '/api/model-jobs/job-1/claim') return new Promise<Response>(() => {})
                throw new Error(`unexpected ${url}`)
            })
            const job = new ServerBatchJob('job-1', 'vertex-gemini-deferred', {
                provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', fetchImpl,
                sleep: async () => {}, pollMs: 1, claimTimeoutMs: 10,
                parseToolAction: () => ({ text: '', toolCalls, providerEcho: 'interaction-1', raw: null }),
            })
            expect(await job.waitForResponse()).toEqual({
                type: 'fail', result: 'Gemini Deferred tool action claim failed',
            })
            expect(job.getStatus().state).toBe('failed')
            expect(calls.filter((call) => call.url.endsWith('/claim'))).toHaveLength(1)
        })
    })
})

describe('createServerBatchJob', () => {
    test('reports an older server as unavailable so the caller can fall back', async () => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch
        try {
            const outcome = await createServerBatchJob({} as any)
            expect(outcome.kind).toBe('unavailable')
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test.each([405, 501])('reports HTTP %s as unavailable', async (status) => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () => new Response('nope', { status })) as typeof fetch
        try {
            expect(await createServerBatchJob({} as any)).toEqual({ kind: 'unavailable' })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test.each([
        ['a 409 conflict', async () => new Response(JSON.stringify({ error: 'already running' }), { status: 409 }), 'already running'],
        ['a network error', async () => { throw new TypeError('Failed to fetch') }, 'Failed to fetch'],
        ['an empty job id', async () => new Response(JSON.stringify({ jobId: '' }), { status: 200 }), 'No job id returned from the server'],
        ['a non-JSON success', async () => new Response('ok', { status: 200 }), 'No job id returned from the server'],
    ])('reports %s as an error (never a silent fallback)', async (_case, impl, error) => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = impl as typeof fetch
        try {
            const outcome = await createServerBatchJob({} as any)
            expect(outcome).toMatchObject({ kind: 'error', error })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test('returns the created job id', async () => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () => new Response(JSON.stringify({ jobId: 'job-9', submit: { url: 'u', success: true } }), { status: 200 })) as typeof fetch
        try {
            expect(await createServerBatchJob({} as any)).toEqual({ kind: 'created', jobId: 'job-9', submit: { url: 'u', success: true } })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test('does not hide a provider submit failure (no browser fallback)', async () => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () => new Response(JSON.stringify({
            error: 'provider rejected the batch',
            jobId: 'job-1',
            submit: { url: 'https://provider/batches', status: 400, success: false, error: 'bad request' },
        }), { status: 502, headers: { 'content-type': 'application/json' } })) as typeof fetch
        try {
            const outcome = await createServerBatchJob({} as any)
            expect(outcome.kind).toBe('error')
            if (outcome.kind !== 'error') return
            expect(outcome.error).toBe('provider rejected the batch')
            expect(outcome.submit?.success).toBe(false)
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

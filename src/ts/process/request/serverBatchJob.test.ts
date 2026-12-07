import { afterEach, describe, expect, test, vi } from 'vitest'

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

const { ServerBatchJob, createServerBatchJob, SERVER_BATCH_POLL_MS } = await import('./serverBatchJob')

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

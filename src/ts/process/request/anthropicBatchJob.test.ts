import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { prepareAnthropicChatRequest, type AdapterPreparedRequest } from 'src/ts/preset/adapter'
import type { ModelPreset } from 'src/ts/preset/types'

// The request-log sink: keep the real body stripping, capture the POSTed rows.
const recordRequestLog = vi.fn()
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => ({}) }))
vi.mock('src/ts/log', () => ({ getClientId: () => 'test' }))
vi.mock('src/ts/requestLog', async (importOriginal) => ({
    ...(await importOriginal<typeof import('src/ts/requestLog')>()),
    recordRequestLog: (...args: unknown[]) => recordRequestLog(...args),
}))

const {
    ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS,
    AnthropicBatchJob, anthropicBatchBaseUrl, createAnthropicBatchRequestLogger, previewAnthropicBatchRequest, submitAnthropicBatchJob,
} = await import('./anthropicBatchJob')
type AnthropicBatchRequestLog = import('./anthropicBatchJob').AnthropicBatchRequestLog

beforeEach(() => recordRequestLog.mockReset())

interface CapturedCall {
    url: string
    method: string
    headers: Record<string, string>
    body?: unknown
    signal?: AbortSignal | null
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

function textResponse(body: string, status = 200): Response {
    return new Response(body, { status })
}

function prepared(overrides: Partial<AdapterPreparedRequest> = {}): AdapterPreparedRequest {
    return {
        method: 'POST',
        url: 'https://api.anthropic.com/v1/messages',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': 'sk-test',
            'anthropic-version': '2023-06-01',
        },
        body: {
            model: 'claude-test',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
            max_tokens: 100,
        },
        ...overrides,
    }
}

function captureFetch(respond: (call: CapturedCall, calls: CapturedCall[]) => Response): {
    fetchImpl: typeof fetch
    calls: CapturedCall[]
} {
    const calls: CapturedCall[] = []
    const fetchImpl: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const call: CapturedCall = {
            url,
            method: (init?.method ?? 'GET') as string,
            headers: (init?.headers as Record<string, string>) ?? {},
            body: init?.body ? JSON.parse(init.body as string) : undefined,
            signal: init?.signal ?? null,
        }
        calls.push(call)
        return respond(call, calls)
    }
    return { fetchImpl, calls }
}

function successJsonl(text = 'Done'): string {
    return JSON.stringify({
        result: {
            type: 'succeeded',
            message: {
                content: [{ type: 'text', text }],
                stop_reason: 'end_turn',
            },
        },
    }) + '\n'
}

function expiredJsonl(): string {
    return JSON.stringify({ result: { type: 'expired' } }) + '\n'
}

function erroredJsonl(): string {
    return JSON.stringify({ result: { type: 'errored', error: { error: { message: 'Bad request' } } } }) + '\n'
}

function canceledJsonl(): string {
    return JSON.stringify({ result: { type: 'canceled' } }) + '\n'
}

function toolUseJsonl(): string {
    return JSON.stringify({
        result: {
            type: 'succeeded',
            message: {
                content: [{ type: 'tool_use', id: 'toolu_1', name: 'Dice', input: { sides: 6 } }],
                stop_reason: 'tool_use',
            },
        },
    }) + '\n'
}

describe('Anthropic preset batch jobs', () => {
    test('builds batch URLs from messages endpoint URLs', () => {
        expect(anthropicBatchBaseUrl('https://api.anthropic.com/v1/messages'))
            .toBe('https://api.anthropic.com/v1/messages/batches')
        expect(anthropicBatchBaseUrl('https://proxy.test/v1'))
            .toBe('https://proxy.test/v1/messages/batches')
    })

    test('builds preview batch request body from prepared Anthropic messages request', () => {
        const req = prepared({
            body: {
                ...prepared().body,
                service_tier: 'batch',
                stream: true,
            },
        })

        const preview = previewAnthropicBatchRequest(req)

        expect(preview).toEqual({
            url: 'https://api.anthropic.com/v1/messages/batches',
            body: {
                requests: [{
                    custom_id: 'preview',
                    params: {
                        model: 'claude-test',
                        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
                        max_tokens: 100,
                    },
                }],
            },
            headers: req.headers,
        })
        expect(preview.headers).toBe(req.headers)
    })

    test('submits a single-message batch request and returns a job', async () => {
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ id: 'batch_123' }))
        const req = prepared()
        const submitted = await submitAnthropicBatchJob({
            prepared: req,
            fetchImpl,
            customId: 'custom-1',
            sleep: async () => {},
        })

        expect(submitted.ok).toBe(true)
        expect(calls).toHaveLength(1)
        expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages/batches')
        expect(calls[0].method).toBe('POST')
        expect(calls[0].headers['x-api-key']).toBe('sk-test')
        expect(calls[0].body).toEqual({
            requests: [{ custom_id: 'custom-1', params: req.body }],
        })
    })

    test('strips batch service tier from submitted batch params', async () => {
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ id: 'batch_123' }))
        await submitAnthropicBatchJob({
            prepared: prepared({ body: { ...prepared().body, service_tier: 'batch' } }),
            fetchImpl,
            customId: 'custom-1',
        })

        expect(calls[0].body).toEqual({
            requests: [{
                custom_id: 'custom-1',
                params: {
                    model: 'claude-test',
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
                    max_tokens: 100,
                },
            }],
        })
    })

    test('preserves tool fields in submitted batch params', async () => {
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ id: 'batch_123' }))
        await submitAnthropicBatchJob({
            prepared: prepared({
                body: {
                    ...prepared().body,
                    tools: [{ name: 'Dice', input_schema: { type: 'object' } }],
                    tool_choice: { type: 'tool', name: 'Dice' },
                },
            }),
            fetchImpl,
            customId: 'custom-1',
        })

        expect(calls[0].body).toEqual({
            requests: [{
                custom_id: 'custom-1',
                params: {
                    model: 'claude-test',
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
                    max_tokens: 100,
                    tools: [{ name: 'Dice', input_schema: { type: 'object' } }],
                    tool_choice: { type: 'tool', name: 'Dice' },
                },
            }],
        })
    })

    test('carries the preset 1h cache TTL and its beta header into the batch submission', async () => {
        const preset: ModelPreset = {
            id: 'preset-anthropic-batch',
            name: 'Anthropic Batch',
            profileSnapshot: {
                profileId: 'demo:anthropic',
                profileVersion: 1,
                providerBaseId: 'anthropic',
                providerBaseVersion: 1,
                adapterKind: 'anthropic-messages',
                auth: { kind: 'x-api-key', fields: ['apiKey'] },
                endpoint: { kind: 'static', url: 'https://api.anthropic.com/v1/messages' },
                modelId: 'claude-test',
                schema: [],
                uiSchema: { groups: [], fields: [] },
                defaults: { max_tokens: 100, service_tier: 'batch' },
                headerTemplate: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
            },
            userValues: {},
            createdAt: 0,
            updatedAt: 0,
        }
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ id: 'batch_123' }))
        const req = await prepareAnthropicChatRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: 'Be brief.', cachePoint: true },
                    { role: 'user', content: 'Hi', cachePoint: true },
                ],
                fetchImpl,
                anthropicCacheTtl: '1h',
            },
            { apiKey: 'sk-test' },
            false,
        )

        await submitAnthropicBatchJob({ prepared: req, fetchImpl, customId: 'custom-1' })

        const oneHour = { type: 'ephemeral', ttl: '1h' }
        expect(calls[0].headers['anthropic-beta']).toBe('extended-cache-ttl-2025-04-11')
        expect(calls[0].body).toEqual({
            requests: [{
                custom_id: 'custom-1',
                params: {
                    model: 'claude-test',
                    max_tokens: 100,
                    system: [{ type: 'text', text: 'Be brief.', cache_control: oneHour }],
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: oneHour }] }],
                },
            }],
        })
    })

    test("preset cache mode 'off' sends no cache_control in the batch submission", async () => {
        const preset: ModelPreset = {
            id: 'preset-anthropic-batch',
            name: 'Anthropic Batch',
            profileSnapshot: {
                profileId: 'demo:anthropic',
                profileVersion: 1,
                providerBaseId: 'anthropic',
                providerBaseVersion: 1,
                adapterKind: 'anthropic-messages',
                auth: { kind: 'x-api-key', fields: ['apiKey'] },
                endpoint: { kind: 'static', url: 'https://api.anthropic.com/v1/messages' },
                modelId: 'claude-test',
                schema: [],
                uiSchema: { groups: [], fields: [] },
                defaults: { max_tokens: 100, service_tier: 'batch' },
                headerTemplate: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
            },
            userValues: {},
            createdAt: 0,
            updatedAt: 0,
        }
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ id: 'batch_123' }))
        const req = await prepareAnthropicChatRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: 'Be brief.', cachePoint: true },
                    { role: 'user', content: 'Hi', cachePoint: true },
                ],
                fetchImpl,
                anthropicCacheTtl: 'off',
            },
            { apiKey: 'sk-test' },
            false,
        )

        await submitAnthropicBatchJob({ prepared: req, fetchImpl, customId: 'custom-1' })

        expect(calls[0].headers['anthropic-beta']).toBeUndefined()
        expect(JSON.stringify(calls[0].body)).not.toContain('cache_control')
        expect(calls[0].body).toEqual({
            requests: [{
                custom_id: 'custom-1',
                params: {
                    model: 'claude-test',
                    max_tokens: 100,
                    system: 'Be brief.',
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
                },
            }],
        })
    })

    test('polls until ended and parses successful JSONL results', async () => {
        let statusPolls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Final text'))
            statusPolls++
            return jsonResponse({ processing_status: statusPolls === 1 ? 'in_progress' : 'ended' })
        })
        const statuses: string[] = []
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait({ onStatus: (status) => statuses.push(status.state) })

        expect(result).toEqual({ type: 'success', result: 'Final text' })
        expect(statuses).toEqual(['running', 'succeeded'])
        expect(job.getStatus()).toEqual({ state: 'succeeded', message: 'Anthropic batch completed' })
    })

    test('checks status before the first poll sleep', async () => {
        let sleepCalls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Already done'))
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            sleep: async () => { sleepCalls++ },
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'success', result: 'Already done' })
        expect(sleepCalls).toBe(0)
    })

    test('parses tool_use JSONL results for batch follow-ups', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(toolUseJsonl())
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.waitForResponse()

        expect(result.type).toBe('success')
        if (result.type !== 'success') return
        expect(result.response.toolCalls).toEqual([{ id: 'toolu_1', name: 'Dice', arguments: '{"sides":6}' }])
        expect(result.response.providerEcho).toEqual([{ type: 'tool_use', id: 'toolu_1', name: 'Dice', input: { sides: 6 } }])
    })

    test.each([
        ['malformed JSON', () => textResponse('{')],
        ['missing processing_status', () => jsonResponse({ id: 'batch_123' })],
    ])('fails fast when status response has %s', async (_case, responseFactory) => {
        const { fetchImpl, calls } = captureFetch(() => responseFactory())
        const statuses: string[] = []
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait({ onStatus: (status) => statuses.push(status.state) })

        expect(result).toEqual({ type: 'fail', result: 'Invalid Anthropic batch status response' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Invalid Anthropic batch status response' })
        expect(statuses).toEqual(['failed'])
        expect(calls).toHaveLength(1)
        expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages/batches/batch_123')
    })

    test('cancel requests provider cancellation but still accepts late success', async () => {
        const abortController = new AbortController()
        abortController.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) return jsonResponse({ id: 'batch_123', processing_status: 'canceling' })
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Late success'))
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait({ signal: abortController.signal })

        expect(result).toEqual({ type: 'success', result: 'Late success' })
        expect(calls.some((call) => call.url.endsWith('/cancel') && call.method === 'POST')).toBe(true)
        const statusCall = calls.find((call) => call.url.endsWith('/batch_123') && call.method === 'GET')
        expect(statusCall?.signal).toBeNull()
    })

    test('logs the submission at once, then the results JSONL as the response body', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const ack = { id: 'msgbatch_123', type: 'message_batch', processing_status: 'in_progress' }
        const resultsBody = JSON.stringify({
            custom_id: 'custom-1',
            result: {
                type: 'succeeded',
                message: {
                    content: [{ type: 'text', text: 'Logged final text' }],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 11, output_tokens: 7 },
                },
            },
        }) + '\n'
        let clock = 1_000
        const { fetchImpl, calls } = captureFetch((call) => {
            clock += 500
            if (call.url.endsWith('/cancel')) return jsonResponse({ id: 'msgbatch_123', processing_status: 'canceling' })
            if (call.url.endsWith('/results')) {
                return new Response(resultsBody, { status: 200, headers: { 'Content-Type': 'application/binary' } })
            }
            if (call.url.endsWith('/msgbatch_123')) return jsonResponse({ processing_status: 'ended' })
            return jsonResponse(ack)
        })

        const submitted = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl,
            customId: 'custom-1',
            sleep: async () => {},
            now: () => clock,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return
        // The accepted (billed) batch is on record before anything waits on it.
        expect(logs).toHaveLength(1)
        const submitRow = logs[0]
        const expectedBody = { requests: [{ custom_id: 'custom-1', params: prepared().body }] }
        expect(submitRow).toMatchObject({
            phase: 'submit',
            url: 'https://api.anthropic.com/v1/messages/batches',
            method: 'POST',
            status: 200,
            success: true,
            aborted: false,
            startedAt: 1_000,
            durationMs: 500,
        })
        expect(JSON.parse(submitRow.requestBody)).toEqual(expectedBody)
        expect(JSON.parse(submitRow.responseBody ?? '')).toEqual(ack)

        await submitted.job.cancel()
        const result = await submitted.job.wait()
        // A repeated wait must not produce a second result row.
        await submitted.job.wait()

        expect(result).toEqual({ type: 'success', result: 'Logged final text' })
        expect(calls.some((call) => call.url.endsWith('/cancel'))).toBe(true)
        expect(calls.some((call) => call.url.endsWith('/msgbatch_123') && call.method === 'GET')).toBe(true)
        expect(logs).toHaveLength(2)
        const resultRow = logs[1]
        expect(resultRow.phase).toBe('result')
        // The batch id is in the URL, so the row matches the Anthropic console.
        expect(resultRow.url).toBe('https://api.anthropic.com/v1/messages/batches/msgbatch_123/results')
        expect(resultRow.method).toBe('GET')
        expect(resultRow.requestHeaders).toEqual(prepared().headers)
        expect(JSON.parse(resultRow.requestBody)).toEqual(expectedBody)
        expect(resultRow.responseBody).toBe(resultsBody)
        expect(resultRow.responseType).toBe('application/binary')
        expect(resultRow.status).toBe(200)
        expect(resultRow.success).toBe(true)
        expect(resultRow.aborted).toBe(false)
        expect(resultRow.errorMessage).toBeUndefined()
        expect(resultRow.usage).toMatchObject({ promptTokens: 11, completionTokens: 7 })
        expect(resultRow.startedAt).toBe(1_000)
        expect(resultRow.durationMs).toBeGreaterThan(submitRow.durationMs)
    })

    test('logs final expired results without status polling noise', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        let statusPolls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(expiredJsonl())
            if (call.url.endsWith('/batch_123')) {
                statusPolls++
                return jsonResponse({ processing_status: statusPolls < 3 ? 'in_progress' : 'ended' })
            }
            return jsonResponse({ id: 'batch_123' })
        })

        const submitted = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl,
            customId: 'custom-1',
            sleep: async () => {},
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return

        const result = await submitted.job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Anthropic batch request expired' })
        expect(statusPolls).toBe(3)
        expect(logs.map((log) => log.phase)).toEqual(['submit', 'result'])
        expect(logs[1].url).toBe('https://api.anthropic.com/v1/messages/batches/batch_123/results')
        expect(logs[1].responseBody).toBe(expiredJsonl())
        expect(logs[1].success).toBe(false)
        expect(logs[1].aborted).toBe(false)
        expect(logs[1].errorMessage).toBe('Anthropic batch request expired')
        expect(logs[1].usage).toBeUndefined()
    })

    test('logs canceled batch results as aborted', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            sleep: async () => {},
            onRequestLog: (entry) => logs.push(entry),
        })

        await job.wait()

        expect(logs).toHaveLength(1)
        expect(logs[0].responseBody).toBe(canceledJsonl())
        expect(logs[0].success).toBe(false)
        expect(logs[0].aborted).toBe(true)
    })

    test('logs a failed status poll response when the batch cannot finish', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const { fetchImpl } = captureFetch(() => textResponse('{"error":"not found"}', 404))
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            sleep: async () => {},
            onRequestLog: (entry) => logs.push(entry),
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: '{"error":"not found"}' })
        expect(logs).toHaveLength(1)
        expect(logs[0].url).toBe('https://api.anthropic.com/v1/messages/batches/batch_123')
        expect(logs[0].status).toBe(404)
        expect(logs[0].responseBody).toBe('{"error":"not found"}')
        expect(logs[0].success).toBe(false)
    })

    test('logs submit failures with the create-batch response', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const onRequestLog = (entry: AnthropicBatchRequestLog) => logs.push(entry)

        await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl: async () => textResponse('bad key', 401),
            customId: 'custom-1',
            onRequestLog,
        })
        await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl: async () => { throw new Error('network down') },
            customId: 'custom-2',
            onRequestLog,
        })

        expect(logs).toHaveLength(2)
        expect(logs[0]).toMatchObject({
            phase: 'submit',
            url: 'https://api.anthropic.com/v1/messages/batches',
            status: 401,
            success: false,
            responseBody: 'bad key',
            errorMessage: 'bad key',
        })
        expect(logs[0].requestBody).toContain('custom-1')
        expect(logs[1]).toMatchObject({ success: false, errorMessage: 'network down' })
        expect(logs[1].status).toBeUndefined()
        expect(logs[1].responseBody).toBeUndefined()
    })

    test('a batch canceled right after creation is still on record', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) return jsonResponse({ id: 'batch_123', processing_status: 'canceling' })
            return jsonResponse({ id: 'batch_123' })
        })
        const submitted = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl,
            customId: 'custom-1',
            onRequestLog: (entry) => logs.push(entry),
        })
        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return
        // Mirrors the tool loop's abort path: cancel, then throw without waiting.
        await submitted.job.cancel()

        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ phase: 'submit', success: true })
        expect(logs[0].responseBody).toContain('batch_123')
    })

    test('logging failures never affect the batch', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Still fine'))
            if (call.url.endsWith('/batch_123')) return jsonResponse({ processing_status: 'ended' })
            return jsonResponse({ id: 'batch_123' })
        })
        const submitted = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl,
            customId: 'custom-1',
            sleep: async () => {},
            onRequestLog: () => { throw new Error('log sink down') },
        })
        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return
        expect(await submitted.job.wait()).toEqual({ type: 'success', result: 'Still fine' })
    })

    test('formats errored JSONL result without undefined type prefix', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(erroredJsonl())
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Bad request' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Bad request' })
    })

    test('returns canceled result from canceled JSONL result', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait()

        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(job.getStatus()).toEqual({ state: 'canceled', message: 'Anthropic batch canceled' })
    })

    test('fails when results JSONL contains no batch result', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse('{"not_result":true}\n')
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'No Anthropic batch result found' })
    })

    test('fails when timeout is exceeded', async () => {
        let nowCalls = 0
        const { fetchImpl, calls } = captureFetch(() => jsonResponse({ processing_status: 'in_progress' }))
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            timeoutMs: 10,
            now: () => nowCalls++ < 2 ? 0 : 20,
            sleep: async () => {},
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Anthropic batch request timed out' })
        expect(calls).toHaveLength(0)
    })

    test('surfaces submit failures', async () => {
        const transport = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl: async () => { throw new Error('network down') },
            customId: 'custom-1',
        })
        expect(transport).toEqual({ ok: false, error: 'network down' })

        const http = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl: async () => textResponse('bad key', 401),
            customId: 'custom-1',
        })
        expect(http).toEqual({ ok: false, error: 'bad key' })

        const missingId = await submitAnthropicBatchJob({
            prepared: prepared(),
            fetchImpl: async () => jsonResponse({ id: '' }),
            customId: 'custom-1',
        })
        expect(missingId).toEqual({ ok: false, error: 'No batch id returned from Anthropic batch request' })
    })
})

function brokenBodyResponse(): Response {
    return new Response(new ReadableStream({
        start(controller) {
            controller.error(new TypeError('network reset'))
        },
    }))
}

describe('Anthropic batch transient failures', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => vi.restoreAllMocks())

    function clockJob(fetchImpl: typeof fetch, extra: { onRequestLog?: (entry: AnthropicBatchRequestLog) => void; step?: (ms: number) => number } = {}) {
        const clock = { now: 0 }
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            now: () => clock.now,
            sleep: async (ms) => { clock.now += extra.step ? extra.step(ms) : ms },
            onRequestLog: extra.onRequestLog,
        })
        return { job, clock }
    }

    test.each([
        ['a network error', () => { throw new TypeError('Failed to fetch') }],
        ['503', () => textResponse('unavailable', 503)],
        ['529 overloaded', () => textResponse('{"type":"overloaded_error"}', 529)],
        ['429', () => textResponse('slow down', 429)],
        ['408', () => textResponse('timeout', 408)],
        ['a body cut off mid-read', () => brokenBodyResponse()],
    ])('retries a status poll after %s', async (_case, failure) => {
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Recovered'))
            polls += 1
            if (polls === 1) return failure()
            return jsonResponse({ processing_status: 'ended' })
        })
        const { job } = clockJob(fetchImpl)
        expect(await job.wait()).toEqual({ type: 'success', result: 'Recovered' })
        expect(polls).toBe(2)
    })

    test.each([
        ['a network error', () => { throw new TypeError('Failed to fetch') }],
        ['502', () => textResponse('bad gateway', 502)],
        ['a body cut off mid-download', () => brokenBodyResponse()],
    ])('retries the results read after %s without re-polling status', async (_case, failure) => {
        let polls = 0
        let reads = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) {
                reads += 1
                if (reads === 1) return failure()
                return textResponse(successJsonl('Recovered results'))
            }
            polls += 1
            return jsonResponse({ processing_status: 'ended' })
        })
        const { job } = clockJob(fetchImpl)
        expect(await job.wait()).toEqual({ type: 'success', result: 'Recovered results' })
        expect(reads).toBe(2)
        expect(polls).toBe(1)
    })

    test('a non-transient results error fails at once with the response text', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        let reads = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) {
                reads += 1
                return textResponse('{"error":"results gone"}', 404)
            }
            return jsonResponse({ processing_status: 'ended' })
        })
        const statuses: string[] = []
        const { job } = clockJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })
        const result = await job.wait({ onStatus: (status) => statuses.push(status.state) })
        expect(result).toEqual({ type: 'fail', result: '{"error":"results gone"}' })
        expect(reads).toBe(1)
        expect(statuses).toEqual(['failed'])
        expect(logs[0]).toMatchObject({
            url: 'https://api.anthropic.com/v1/messages/batches/batch_123/results',
            status: 404,
            success: false,
        })
    })

    test('a sustained outage fails after the window and reports failed', async () => {
        let polls = 0
        const { fetchImpl } = captureFetch(() => {
            polls += 1
            throw new TypeError('Failed to fetch')
        })
        const statuses: string[] = []
        const { job, clock } = clockJob(fetchImpl)
        const result = await job.wait({ onStatus: (status) => statuses.push(status.state) })
        expect(result).toEqual({ type: 'fail', result: 'Failed to fetch' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Failed to fetch' })
        expect(statuses).toEqual(['failed'])
        expect(clock.now).toBeGreaterThanOrEqual(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS)
        expect(polls).toBeGreaterThan(100)
    })

    test('a suspension between failed polls does not count as outage', async () => {
        // Every sleep spans a 30-minute screen lock; three failed polls span
        // 90 minutes of wall clock.
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('After resume'))
            polls += 1
            if (polls <= 3) throw new TypeError('Failed to fetch')
            return jsonResponse({ processing_status: 'ended' })
        })
        const { job } = clockJob(fetchImpl, { step: () => 30 * 60 * 1000 })
        expect(await job.wait()).toEqual({ type: 'success', result: 'After resume' })
    })

    test('slow failing polls give up after about ten minutes, not hours', async () => {
        const clock = { now: 0 }
        const { fetchImpl } = captureFetch(() => {
            clock.now += 60_000
            throw new TypeError('proxy timeout')
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            now: () => clock.now,
            sleep: async (ms) => { clock.now += ms },
        })
        expect(await job.wait()).toEqual({ type: 'fail', result: 'proxy timeout' })
        expect(clock.now).toBeGreaterThan(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS)
        expect(clock.now).toBeLessThan(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS + 3 * 60_000)
    })

    test('after a cancel, an offline job gives up as canceled instead of spinning', async () => {
        const controller = new AbortController()
        controller.abort()
        const logs: AnthropicBatchRequestLog[] = []
        const { fetchImpl } = captureFetch(() => { throw new TypeError('Failed to fetch') })
        const { job, clock } = clockJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })
        const result = await job.wait({ signal: controller.signal })
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(job.getStatus().state).toBe('canceled')
        expect(clock.now).toBeGreaterThanOrEqual(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS)
        expect(clock.now).toBeLessThan(ANTHROPIC_BATCH_TRANSIENT_FAILURE_WINDOW_MS + 60_000)
        expect(logs[0]).toMatchObject({ success: false, aborted: true })
    })

    test('records the body of a 200 status poll that is not valid JSON', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        const { fetchImpl } = captureFetch(() => textResponse('<html>login</html>'))
        const { job } = clockJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })
        expect(await job.wait()).toEqual({ type: 'fail', result: 'Invalid Anthropic batch status response' })
        expect(logs[0]).toMatchObject({ status: 200, responseBody: '<html>login</html>' })
    })

    test('a recovered transient error is not logged as the final response', async () => {
        const logs: AnthropicBatchRequestLog[] = []
        let polls = 0
        let clock = 0
        const { fetchImpl } = captureFetch(() => {
            polls += 1
            return polls === 1 ? textResponse('overloaded', 529) : jsonResponse({ processing_status: 'in_progress' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            timeoutMs: 60_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
            onRequestLog: (entry) => logs.push(entry),
        })
        expect(await job.wait()).toEqual({ type: 'fail', result: 'Anthropic batch request timed out' })
        expect(logs[0].status).toBeUndefined()
        expect(logs[0].responseBody).toBeUndefined()
    })

    test('a 401 status poll fails at once', async () => {
        const { fetchImpl, calls } = captureFetch(() => textResponse('invalid x-api-key', 401))
        const { job } = clockJob(fetchImpl)
        expect(await job.wait()).toEqual({ type: 'fail', result: 'invalid x-api-key' })
        expect(calls).toHaveLength(1)
    })

    test('picks the result line for this request by custom_id', async () => {
        const other = JSON.stringify({
            custom_id: 'someone-else',
            result: { type: 'errored', error: { error: { message: 'not mine' } } },
        })
        const mine = JSON.stringify({
            custom_id: 'custom-1',
            result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'mine' }], stop_reason: 'end_turn' } },
        })
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(`${other}\n${mine}\n`)
            return jsonResponse({ processing_status: 'ended' })
        })
        const { job } = clockJob(fetchImpl)
        expect(await job.wait()).toEqual({ type: 'success', result: 'mine' })
    })
})

describe('Anthropic batch cancel', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => vi.restoreAllMocks())

    test('an undelivered cancel is retried on a later poll tick', async () => {
        let cancels = 0
        let polls = 0
        const sleeps: number[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) {
                cancels += 1
                return cancels === 1 ? textResponse('overloaded', 529) : jsonResponse({ processing_status: 'canceling' })
            }
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            polls += 1
            return jsonResponse({ processing_status: polls < 4 ? 'canceling' : 'ended' })
        })
        const controller = new AbortController()
        controller.abort()
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, {
            sleep: async (ms) => { sleeps.push(ms) },
        })
        const result = await job.wait({ signal: controller.signal })
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        // First attempt fails, the retry after a sleep is delivered, and no
        // more cancels are sent after that.
        expect(cancels).toBe(2)
    })

    test.each([400, 404, 409])('a %s cancel response counts as delivered', async (status) => {
        let cancels = 0
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) {
                cancels += 1
                return textResponse('already ended', status)
            }
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            polls += 1
            return jsonResponse({ processing_status: polls < 3 ? 'canceling' : 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        await job.cancel()
        await job.wait()
        expect(cancels).toBe(1)
    })

    test('concurrent cancel() calls share one request', async () => {
        let cancels = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) cancels += 1
            return jsonResponse({ processing_status: 'canceling' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        await Promise.all([job.cancel(), job.cancel()])
        await job.cancel()
        expect(cancels).toBe(1)
        expect(job.getStatus().state).toBe('cancel-requested')
    })

    test('cancel() after wait() settled is a no-op', async () => {
        const { fetchImpl, calls } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Finished'))
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        await job.wait()
        await job.cancel()
        expect(calls.some((call) => call.url.endsWith('/cancel'))).toBe(false)
        expect(job.getStatus()).toEqual({ state: 'succeeded', message: 'Anthropic batch completed' })
    })

    test('a pre-aborted signal reports cancel-requested to onStatus', async () => {
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) return jsonResponse({ processing_status: 'canceling' })
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            return jsonResponse({ processing_status: 'ended' })
        })
        const statuses: string[] = []
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        await job.wait({ signal: controller.signal, onStatus: (status) => statuses.push(status.state) })
        expect(statuses[0]).toBe('cancel-requested')
        expect(statuses.at(-1)).toBe('canceled')
    })

    test('an abort during a status read switches to the cancel path', async () => {
        const controller = new AbortController()
        let polls = 0
        const { fetchImpl, calls } = captureFetch((call) => {
            if (call.url.endsWith('/cancel')) return jsonResponse({ processing_status: 'canceling' })
            if (call.url.endsWith('/results')) return textResponse(canceledJsonl())
            polls += 1
            if (polls === 1) {
                controller.abort()
                throw new DOMException('The operation was aborted.', 'AbortError')
            }
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        const result = await job.wait({ signal: controller.signal })
        expect(result).toEqual({ type: 'canceled', result: 'Anthropic batch canceled' })
        expect(calls.filter((call) => call.url.endsWith('/cancel'))).toHaveLength(1)
        // The retried status read no longer carries the aborted signal.
        expect(calls.filter((call) => !call.url.endsWith('/cancel')).at(1)?.signal).toBeNull()
    })

    test('a throwing status listener does not fail the batch', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Fine'))
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        const result = await job.wait({ onStatus: () => { throw new Error('listener down') } })
        expect(result).toEqual({ type: 'success', result: 'Fine' })
    })

    test('concurrent waits share one poll loop', async () => {
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (call.url.endsWith('/results')) return textResponse(successJsonl('Shared'))
            polls += 1
            return jsonResponse({ processing_status: 'ended' })
        })
        const job = new AnthropicBatchJob('custom-1', prepared(), 'batch_123', fetchImpl, { sleep: async () => {} })
        const [a, b] = await Promise.all([job.wait(), job.waitForResponse()])
        expect(a).toEqual({ type: 'success', result: 'Shared' })
        expect(b.type).toBe('success')
        expect(polls).toBe(1)
    })
})

describe('createAnthropicBatchRequestLogger', () => {
    const entry = (overrides: Partial<AnthropicBatchRequestLog> = {}): AnthropicBatchRequestLog => ({
        phase: 'result',
        startedAt: 1_000,
        durationMs: 2_500,
        url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results',
        method: 'GET',
        requestHeaders: { 'x-api-key': 'sk-ant-secret', 'anthropic-version': '2023-06-01' },
        requestBody: '{"requests":[{"custom_id":"c","params":{"img":"data:image/png;base64,AAAAAAAAAAAA"}}]}',
        status: 200,
        success: true,
        aborted: false,
        responseBody: '{"custom_id":"c","result":{"type":"succeeded"}}\n',
        responseType: 'application/binary',
        usage: { promptTokens: 11, completionTokens: 7, cachedTokens: 3, reasoningTokens: 2 },
        ...overrides,
    })

    test('maps a batch row onto the request log under the generation key', () => {
        let route: 'direct' | 'proxy' | undefined
        const log = createAnthropicBatchRequestLogger({
            source: 'main',
            genId: 'gen-1',
            model: 'claude-test',
            provider: 'anthropic',
            route: () => route,
        })
        route = 'proxy'
        log(entry())

        expect(recordRequestLog).toHaveBeenCalledTimes(1)
        const row = recordRequestLog.mock.calls[0][0]
        expect(row).toMatchObject({
            timestamp: 1_000,
            category: 'llm',
            source: 'main',
            chatId: 'gen-1',
            generationId: 'gen-1',
            model: 'claude-test',
            provider: 'anthropic',
            url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results',
            method: 'GET',
            status: 200,
            success: true,
            aborted: false,
            route: 'proxy',
            streaming: false,
            durationMs: 2_500,
            responseType: 'application/binary',
            inputTokens: 11,
            outputTokens: 7,
            cachedTokens: 3,
            reasoningTokens: 2,
        })
        // Headers go through unmasked; the server masks credentials on ingest.
        expect(JSON.parse(row.requestHeaders)).toEqual(entry().requestHeaders)
        expect(row.requestBody).not.toContain('base64')
        expect(row.requestBody).toContain('KB omitted')
        // Trailing JSONL newline is dropped so the viewer can pretty-print it.
        expect(row.responseBody).toBe('{"custom_id":"c","result":{"type":"succeeded"}}')
    })

    test('keeps an absent response body absent and records failures', () => {
        const log = createAnthropicBatchRequestLogger({
            source: 'sub', genId: 'aux-1', model: 'm', provider: 'anthropic', route: () => undefined,
        })
        log(entry({ success: false, responseBody: undefined, status: undefined, errorMessage: 'network down', usage: undefined }))

        const row = recordRequestLog.mock.calls[0][0]
        expect(row).toMatchObject({ success: false, errorMessage: 'network down', source: 'sub' })
        expect(row.responseBody).toBeUndefined()
        expect(row.inputTokens).toBeUndefined()
        expect(row.route).toBeUndefined()
    })
})

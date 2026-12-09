import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { ModelPreset } from 'src/ts/preset/types'
import { get } from 'svelte/store'

// request.ts sits on top of the whole app graph; the preset pipeline only needs
// these seams, so mock the DB/UI/transport modules it imports instead of loading
// their Svelte runtime.
const h = vi.hoisted(() => ({
    fetchNative: vi.fn(),
    recordRequestLog: vi.fn(),
    tokenCalls: 0,
    db: {} as Record<string, unknown>,
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => h.db,
    getCurrentChat: () => undefined,
    getCurrentCharacter: () => undefined,
}))
vi.mock('src/ts/globalApi.svelte', () => ({
    fetchNative: (...args: unknown[]) => h.fetchNative(...args),
    globalFetch: vi.fn(),
    forageStorage: { createAuth: async () => 'test-auth' },
}))
vi.mock('src/ts/requestLog', () => ({
    createRequestLogScope: () => ({
        wrap: (fn: unknown) => fn,
        setRoute() {},
        setUsage() {},
        close: async () => {},
    }),
    recordRequestLog: (...args: unknown[]) => h.recordRequestLog(...args),
    stripInlineMedia: (value: string) => value,
}))
vi.mock('src/ts/status/requestStatus', () => ({
    startStatus: vi.fn(),
    appendText: vi.fn(),
    endStatus: vi.fn(),
    setStatusTokenCounter: vi.fn(),
    addBadge: vi.fn(),
    markPhase: vi.fn(),
    clearStatus: vi.fn(),
}))
vi.mock('src/ts/plugins/plugins.svelte', () => ({
    pluginProcess: {},
    pluginV2: { replacerbeforeRequest: new Map(), replacerafterRequest: new Map() },
}))
vi.mock('../mcp/mcp', () => ({
    getTools: async () => [],
    callTool: vi.fn(),
    encodeToolCall: vi.fn(),
    decodeToolCall: vi.fn(),
}))
const tokenCache = vi.hoisted(() => ({
    getAccessToken: async () => {
        h.tokenCalls += 1
        return {
            accessToken: 'ya29.preset',
            tokenType: 'Bearer',
            expiresAtMs: Date.now() + 3_600_000,
        }
    },
    clear() {},
}))
vi.mock('src/ts/preset/adapter/googleServiceAccount/cache', async (importOriginal) => ({
    ...(await importOriginal<typeof import('src/ts/preset/adapter/googleServiceAccount/cache')>()),
    getDefaultServiceAccountTokenCache: () => tokenCache,
}))

const { requestModelPreset, createPresetBatchJobResponse } = await import('./request')
const genState = await import('src/ts/process/generationState')

beforeEach(() => {
    h.fetchNative.mockReset()
    h.recordRequestLog.mockReset()
    h.tokenCalls = 0
    h.db = {}
})

const SA_JSON = JSON.stringify({
    type: 'service_account',
    project_id: 'demo-proj',
    private_key_id: 'kid-1',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIBVwIB...\n-----END PRIVATE KEY-----\n',
    client_email: 'svc@demo-proj.iam.gserviceaccount.com',
    client_id: '1',
    token_uri: 'https://oauth2.googleapis.com/token',
})

const OK_LINE = "{\"request\":{\"contents\":[{\"parts\":[{\"text\":\"Reply with exactly: batch ok\"}],\"role\":\"user\"}],\"generationConfig\":{\"maxOutputTokens\":256,\"thinkingConfig\":{\"includeThoughts\":true,\"thinkingLevel\":\"low\"}},\"systemInstruction\":{\"parts\":[{\"text\":\"You are terse.\"}]}},\"status\":\"\",\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"batch ok\",\"thoughtSignature\":\"AY89a1/VFPNAZrtPn5GgkNx/uFFDTj4IUy5E4s/7p3C43qrZdF2z2tTQ2W+uxsoatukc48MuATgbPgmIFattIlz1AWBNf3U5FKDO9nIAhhJuV6/aQvDslXz/VpqrH/3o18PtORWsvwkAmayJoSXfxs0mUKey2As0wp+bC2gSCNu4aPZRbgbsfw==\"}],\"role\":\"model\"},\"finishReason\":\"STOP\"}],\"createTime\":\"2026-12-07T12:36:35.381557Z\",\"modelVersion\":\"gemini-3.8-flash\",\"responseId\":\"U6gWa_WkF4HfmLAPqeCr-QM\",\"usageMetadata\":{\"candidatesTokenCount\":2,\"candidatesTokensDetails\":[{\"modality\":\"TEXT\",\"tokenCount\":2}],\"promptTokenCount\":10,\"promptTokensDetails\":[{\"modality\":\"TEXT\",\"tokenCount\":10}],\"totalTokenCount\":12,\"trafficType\":\"ON_DEMAND\"}},\"processed_time\":\"2026-12-07T12:38:53.771859+00:00\"}"
const JOB_NAME = 'projects/314209569812/locations/global/batchPredictionJobs/6237979027190054912'
const JOBS_URL = 'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/batchPredictionJobs'

function vertexPreset(userValues: Record<string, unknown>): ModelPreset {
    return {
        id: 'preset-vertex-batch',
        name: 'Vertex Batch',
        profileSnapshot: {
            profileId: 'vertex-gemini-native:gemini-3-flash',
            profileVersion: 1,
            providerBaseId: 'vertex-gemini-native',
            providerBaseVersion: 8,
            adapterKind: 'google-gemini',
            auth: { kind: 'google-service-account', fields: ['serviceAccountJson'] },
            endpoint: { kind: 'vertex-gemini' },
            modelId: 'gemini-3.8-flash',
            schema: [
                {
                    key: 'serviceAccountJson', type: 'string', label: 'Service Account JSON',
                    secret: true, mapsTo: { target: 'auth', path: 'apiKey' },
                },
                { key: 'projectId', type: 'string', label: 'Project ID', mapsTo: { target: 'custom', path: 'project' } },
                {
                    key: 'location', type: 'string', label: 'Location', default: 'global',
                    mapsTo: { target: 'custom', path: 'location' },
                },
                {
                    key: 'modelId', type: 'string', label: 'Model ID', default: 'gemini-3.8-flash',
                    mapsTo: { target: 'body', path: 'model' },
                },
                {
                    key: 'sharedRequestType', type: 'string', label: 'Shared Request Type',
                    enum: [
                        { value: '', label: 'Standard' },
                        { value: 'flex', label: 'Flex' },
                        { value: 'batch', label: 'Batch' },
                    ],
                    mapsTo: { target: 'header', path: 'X-Vertex-AI-LLM-Shared-Request-Type' },
                },
                {
                    key: 'batchOutputUri', type: 'string', label: 'Batch Output URI',
                    mapsTo: { target: 'custom', path: 'batchOutputUri' },
                },
            ],
            uiSchema: { groups: [], fields: [] },
            defaults: {},
            headerTemplate: { 'Content-Type': 'application/json' },
            capabilities: ['streaming', 'tools'],
        },
        userValues: {
            serviceAccountJson: SA_JSON,
            projectId: 'demo-proj',
            location: 'global',
            sharedRequestType: 'batch',
            batchOutputUri: 'gs://farm-bucket/risu-batch',
            ...userValues,
        },
        createdAt: 0,
        updatedAt: 0,
    }
}

function requestArg(overrides: Record<string, unknown> = {}) {
    return {
        formated: [{ role: 'user' as const, content: 'Reply with exactly: batch ok' }],
        bias: {},
        useStreaming: false,
        chatId: 'gen-vertex-batch',
        ...overrides,
    }
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function textResponse(body: string, status = 200, contentType = 'text/plain'): Response {
    return new Response(body, { status, headers: { 'Content-Type': contentType } })
}

interface NativeCall {
    url: string
    method: string
    headers: Record<string, string>
    body?: string
}

function captureNative(handler: (call: NativeCall) => Response): NativeCall[] {
    const calls: NativeCall[] = []
    h.fetchNative.mockImplementation(async (url: string, arg: Record<string, unknown>) => {
        const call: NativeCall = {
            url,
            method: (arg.method as string) ?? 'GET',
            headers: (arg.headers as Record<string, string>) ?? {},
            body: typeof arg.body === 'string' ? arg.body : undefined,
        }
        calls.push(call)
        return handler(call)
    })
    return calls
}

function isUploadCall(call: NativeCall): boolean {
    return call.url.includes('/upload/storage/v1/')
}

function isCreateCall(call: NativeCall): boolean {
    return call.method === 'POST' && call.url.endsWith('/batchPredictionJobs')
}

function isPollCall(call: NativeCall): boolean {
    return call.method === 'GET' && call.url.includes('/batchPredictionJobs/')
}

function isListCall(call: NativeCall): boolean {
    return call.method === 'GET' && call.url.includes('/storage/v1/b/') && !call.url.includes('?alt=media')
}

function isDownloadCall(call: NativeCall): boolean {
    return call.url.includes('?alt=media')
}

function succeededJob(): Record<string, unknown> {
    return JSON.parse("{\"name\": \"projects/314209569812/locations/global/batchPredictionJobs/6237979027190054912\", \"displayName\": \"risu-ok-1796646857\", \"model\": \"publishers/google/models/gemini-3.8-flash\", \"inputConfig\": {\"instancesFormat\": \"jsonl\", \"gcsSource\": {\"uris\": [\"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/input.jsonl\"]}}, \"outputConfig\": {\"predictionsFormat\": \"jsonl\", \"gcsDestination\": {\"outputUriPrefix\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/output\"}}, \"outputInfo\": {\"gcsOutputDirectory\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/output/prediction-model-2026-12-07T12:34:23.208443Z\"}, \"state\": \"JOB_STATE_SUCCEEDED\", \"completionStats\": {\"successfulCount\": \"1\"}, \"createTime\": \"2026-12-07T12:34:24.399504Z\", \"startTime\": \"2026-12-07T12:35:00.739257Z\", \"endTime\": \"2026-12-07T12:39:30.239267Z\", \"updateTime\": \"2026-12-07T12:39:30.239267Z\", \"encryptionSpec\": {}, \"modelVersionId\": \"1\"}") as Record<string, unknown>
}

describe('requestModelPreset — Vertex batch preview', () => {
    test('returns the batch preview JSON without any network call', async () => {
        const preset = vertexPreset({})

        const res = await requestModelPreset(requestArg({ previewBody: true }), preset)

        expect(res.type).toBe('success')
        if (res.type !== 'success') return
        expect(res.model).toBe('gemini-3.8-flash')
        expect(res.modelLabel).toBe('Vertex Batch')
        const preview = JSON.parse(res.result)
        expect(preview.url).toBe(JOBS_URL)
        expect(preview.body).toEqual({
            displayName: 'risu-preview',
            model: 'publishers/google/models/gemini-3.8-flash',
            inputConfig: {
                instancesFormat: 'jsonl',
                gcsSource: { uris: ['gs://farm-bucket/risu-batch/preview/input.jsonl'] },
            },
            outputConfig: {
                predictionsFormat: 'jsonl',
                gcsDestination: { outputUriPrefix: 'gs://farm-bucket/risu-batch/preview/output' },
            },
        })
        expect(preview.headers).toEqual({
            Authorization: 'Bearer ya29.preset',
            'Content-Type': 'application/json',
        })
        expect(preview.input.uri).toBe('gs://farm-bucket/risu-batch/preview/input.jsonl')
        expect(preview.input.line.request).not.toHaveProperty('model')
        expect(preview.input.line.request).not.toHaveProperty('cachedContent')
        expect(preview.input.line.request.contents).toHaveLength(1)
        expect(h.fetchNative).not.toHaveBeenCalled()
        // Exactly one preparation: no double work for batch candidates.
        expect(h.tokenCalls).toBe(1)
    })

    test('a non-batch Vertex preset keeps the ordinary Gemini preview', async () => {
        const preset = vertexPreset({ sharedRequestType: 'flex' })

        const res = await requestModelPreset(requestArg({ previewBody: true }), preset)

        expect(res.type).toBe('success')
        if (res.type !== 'success') return
        const preview = JSON.parse(res.result)
        expect(preview.url).toBe(
            'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
        )
        expect(preview.headers['X-Vertex-AI-LLM-Shared-Request-Type']).toBe('flex')
        expect(preview.body.contents).toHaveLength(1)
        expect(preview.body).not.toHaveProperty('displayName')
        expect(preview).not.toHaveProperty('input')
        expect(h.fetchNative).not.toHaveBeenCalled()
        // A non-batch Vertex preset is prepared exactly once (B6): the batch
        // pre-check skips the extra prepareGoogleChatRequest call.
        expect(h.tokenCalls).toBe(1)
    })

    test('a non-batch Vertex preset sends online without batch or storage calls', async () => {
        const preset = vertexPreset({ sharedRequestType: 'flex' })
        const calls = captureNative(() => jsonResponse({
            candidates: [{ content: { parts: [{ text: 'online ok' }] }, finishReason: 'STOP' }],
        }))

        const res = await requestModelPreset(requestArg(), preset)

        expect(res).toMatchObject({ type: 'success', result: 'online ok' })
        expect(calls).toHaveLength(1)
        expect(calls[0].url).toContain('/publishers/google/models/gemini-3.8-flash:generateContent')
        expect(calls[0].url).not.toContain('batchPredictionJobs')
        expect(calls[0].url).not.toContain('storage.googleapis.com')
        expect(calls[0].headers['X-Vertex-AI-LLM-Shared-Request-Type']).toBe('flex')
    })

    test('a batch preview without an output URI fails with the spec message', async () => {
        const preset = vertexPreset({ batchOutputUri: undefined })

        const res = await requestModelPreset(requestArg({ previewBody: true }), preset)

        expect(res).toMatchObject({
            type: 'fail',
            result: 'Vertex batch needs a valid Batch Output URI (gs://BUCKET/PREFIX) in the preset',
        })
        expect(h.fetchNative).not.toHaveBeenCalled()
    })
})

describe('requestModelPreset — Vertex batch send', () => {
    test('returns a job and resolves it through upload, create, poll, list and download', async () => {
        const preset = vertexPreset({})
        let createBody: Record<string, unknown> | undefined
        const calls = captureNative((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ignored' })
            if (isCreateCall(call)) {
                createBody = JSON.parse(call.body ?? '{}')
                return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
            }
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                const prefix = new URL(call.url).searchParams.get('prefix') ?? ''
                return jsonResponse({ items: [{ name: `${prefix}prediction-model-x/predictions.jsonl` }] })
            }
            if (isDownloadCall(call)) return textResponse(OK_LINE, 200, 'application/octet-stream')
            throw new Error(`unexpected ${call.method} ${call.url}`)
        })

        const res = await requestModelPreset(requestArg(), preset)

        expect(res.type).toBe('job')
        if (res.type !== 'job') return
        expect(res.model).toBe('gemini-3.8-flash')
        expect(res.modelLabel).toBe('Vertex Batch')
        expect(res.job.provider).toBe('vertex-gemini')
        expect(res.job.kind).toBe('batch-prediction-job')

        const objectBase = createBody?.inputConfig
            ? (createBody.inputConfig as { gcsSource: { uris: string[] } }).gcsSource.uris[0]
                .replace(`gs://farm-bucket/`, '')
                .replace(/\/input\.jsonl$/, '')
            : undefined
        expect(objectBase).toMatch(/^risu-batch\/[A-Za-z0-9_-]+$/)
        expect(createBody).toMatchObject({
            model: 'publishers/google/models/gemini-3.8-flash',
            outputConfig: {
                gcsDestination: { outputUriPrefix: `gs://farm-bucket/${objectBase}/output` },
            },
        })

        expect(await res.job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(h.recordRequestLog).toHaveBeenCalled()

        expect(calls.map((call) => call.method)).toEqual(['POST', 'POST', 'GET', 'GET', 'GET'])
        expect(isUploadCall(calls[0])).toBe(true)
        expect(isCreateCall(calls[1])).toBe(true)
        expect(isPollCall(calls[2])).toBe(true)
        expect(isListCall(calls[3])).toBe(true)
        expect(isDownloadCall(calls[4])).toBe(true)
        expect(new URL(calls[3].url).searchParams.get('prefix')).toBe(`${objectBase}/output/`)
        expect(calls[0].headers.Authorization).toBe('Bearer ya29.preset')
        expect(calls[1].headers.Authorization).toBe('Bearer ya29.preset')
    })

    test('with server-side requests ON, creates a durable server job instead of a browser batch', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const globalCalls: { url: string, init: RequestInit }[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const url = String(input)
            globalCalls.push({ url, init })
            if (url === '/api/model-jobs/batch') {
                return jsonResponse({
                    jobId: 'server-job-1',
                    submit: {
                        url: JOBS_URL,
                        status: 200,
                        success: true,
                        responseBody: JSON.stringify({ name: JOB_NAME }),
                        startedAt: 100,
                        durationMs: 5,
                    },
                })
            }
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch
        try {
            const preset = vertexPreset({})
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real-1' }), preset)

            expect(res.type).toBe('job')
            if (res.type !== 'job') return
            expect(res.job.id).toBe('server-job-1')
            expect(res.job.provider).toBe('vertex-gemini')
            expect(globalCalls).toHaveLength(1)
            const body = JSON.parse(String(globalCalls[0].init.body))
            expect(body).toMatchObject({
                provider: 'vertex-gemini',
                chatId: 'chat-real-1',
                generationId: 'gen-vertex-batch',
                adapterKind: 'google-gemini',
                apiRoot: 'https://aiplatform.googleapis.com/v1',
                jobsUrl: JOBS_URL,
                modelPath: 'publishers/google/models/gemini-3.8-flash',
                output: { bucket: 'farm-bucket', prefix: 'risu-batch' },
            })
            expect(body.customId).toMatch(/^[A-Za-z0-9_-]+$/)
            expect(body.serviceAccountJson).toBe(SA_JSON)
            // The provider batch APIs are not called from the browser on this
            // path; only the server job endpoint is.
            expect(h.fetchNative).not.toHaveBeenCalled()
            // The provider acknowledgement row is still recorded client-side.
            expect(h.recordRequestLog).toHaveBeenCalledTimes(1)
            expect(h.recordRequestLog.mock.calls[0][0]).toMatchObject({
                success: true,
                url: JOBS_URL,
                responseBody: expect.stringContaining(JOB_NAME),
                // The submit row is emitted after the route is known.
                route: 'job',
            })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test('fails before any storage request when the Batch Output URI is missing', async () => {
        const preset = vertexPreset({ batchOutputUri: undefined })

        const res = await requestModelPreset(requestArg(), preset)

        expect(res).toMatchObject({
            type: 'fail',
            result: 'Vertex batch needs a valid Batch Output URI (gs://BUCKET/PREFIX) in the preset',
        })
        expect(h.fetchNative).not.toHaveBeenCalled()
    })
})

// Anthropic Message Batches go through the same durable server-job endpoint;
// this covers the Claude path that also exercises the header/body credential
// handoff (the server must poll/cancel for days with the same x-api-key).
function anthropicBatchPreset(): ModelPreset {
    return {
        id: 'preset-anthropic-batch',
        name: 'Claude Batch',
        profileSnapshot: {
            profileId: 'anthropic-messages:claude-test',
            profileVersion: 1,
            providerBaseId: 'anthropic',
            providerBaseVersion: 1,
            adapterKind: 'anthropic-messages',
            auth: { kind: 'x-api-key', fields: ['apiKey'] },
            endpoint: { kind: 'static', url: 'https://api.anthropic.com/v1/messages' },
            modelId: 'claude-test',
            schema: [
                {
                    key: 'apiKey', type: 'string', label: 'API Key',
                    secret: true, mapsTo: { target: 'auth', path: 'apiKey' },
                },
                {
                    key: 'service_tier', type: 'string', label: 'Service Tier',
                    enum: [
                        { value: '', label: 'Standard' },
                        { value: 'batch', label: 'Batch' },
                    ],
                    mapsTo: { target: 'body', path: 'service_tier' },
                },
            ],
            uiSchema: { groups: [], fields: [] },
            defaults: { max_tokens: 4096 },
            headerTemplate: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
            capabilities: ['streaming'],
        },
        userValues: { apiKey: 'sk-ant-test', service_tier: 'batch' },
        createdAt: 0,
        updatedAt: 0,
    }
}

describe('requestModelPreset — Anthropic batch with server-side requests ON', () => {
    test('creates a durable server job and hands the prepared batch body to it', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const originalFetch = globalThis.fetch
        const globalCalls: { url: string, init: RequestInit }[] = []
        globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const url = String(input)
            globalCalls.push({ url, init })
            if (url === '/api/model-jobs/batch') {
                return jsonResponse({
                    jobId: 'server-anthropic-job',
                    submit: {
                        url: 'https://api.anthropic.com/v1/messages/batches',
                        status: 200,
                        success: true,
                        responseBody: JSON.stringify({ id: 'msgbatch_1' }),
                        startedAt: 200,
                        durationMs: 7,
                    },
                })
            }
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real-2' }), anthropicBatchPreset())
            expect(res.type).toBe('job')
            if (res.type !== 'job') return
            expect(res.job.id).toBe('server-anthropic-job')
            expect(res.job.provider).toBe('anthropic')
            expect(h.fetchNative).not.toHaveBeenCalled()
            expect(globalCalls).toHaveLength(1)
            const body = JSON.parse(String(globalCalls[0].init.body))
            expect(body).toMatchObject({
                provider: 'anthropic',
                chatId: 'chat-real-2',
                generationId: 'gen-vertex-batch',
                adapterKind: 'anthropic-messages',
                batchUrl: 'https://api.anthropic.com/v1/messages/batches',
                headers: {
                    'x-api-key': 'sk-ant-test',
                    'anthropic-version': '2023-06-01',
                },
            })
            expect(body.customId).toMatch(/^[A-Za-z0-9_-]+$/)
            const submitBody = JSON.parse(body.body)
            expect(submitBody.requests).toHaveLength(1)
            expect(submitBody.requests[0].custom_id).toBe(body.customId)
            // Batch selection is the routing trigger; the batch params drop it.
            expect(submitBody.requests[0].params).not.toHaveProperty('service_tier')
            expect(submitBody.requests[0].params.model).toBe('claude-test')
            expect(h.recordRequestLog).toHaveBeenCalledTimes(1)
            expect(h.recordRequestLog.mock.calls[0][0]).toMatchObject({ route: 'job' })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test('a failed batch create is not retried by the outer request loop', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') return jsonResponse({ error: 'upstream timed out' }, 502)
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real-3' }), anthropicBatchPreset())
            expect(res).toMatchObject({ type: 'fail', result: 'upstream timed out', noRetry: true })
            // A real server error is not "endpoint missing": no browser batch.
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test.each([404, 405, 501])('a server without the batch endpoint (HTTP %i) falls back to the browser batch', async (status) => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') return jsonResponse({ error: 'Not found' }, status)
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch
        try {
            const calls = captureNative((call) => {
                if (call.method === 'POST' && call.url === 'https://api.anthropic.com/v1/messages/batches') {
                    return jsonResponse({ id: 'msgbatch_browser', processing_status: 'in_progress' })
                }
                throw new Error(`unexpected ${call.method} ${call.url}`)
            })
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real-4' }), anthropicBatchPreset())
            expect(res.type).toBe('job')
            expect(calls).toHaveLength(1)
            expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages/batches')
            // Only the browser submit row; the browser path is not a 'job' route.
            expect(h.recordRequestLog).toHaveBeenCalledTimes(1)
            expect(h.recordRequestLog.mock.calls[0][0].route).not.toBe('job')
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('requestModelPreset — Vertex server batch fallback', () => {
    test('a server without the batch endpoint falls back to the browser upload + create', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') return jsonResponse({ error: 'Not found' }, 404)
            throw new Error(`unexpected fetch ${url}`)
        }) as typeof fetch
        try {
            const calls = captureNative((call) => {
                if (isUploadCall(call)) return jsonResponse({ name: 'ignored' })
                if (isCreateCall(call)) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
                throw new Error(`unexpected ${call.method} ${call.url}`)
            })
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real-5' }), vertexPreset({}))
            expect(res.type).toBe('job')
            if (res.type !== 'job') return
            expect(res.job.kind).toBe('batch-prediction-job')
            expect(calls.map((call) => isUploadCall(call) || isCreateCall(call))).toEqual([true, true])
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('createPresetBatchJobResponse', () => {
    test('keeps the chat batch-waiting until a cancel for a Stop during submit has been sent', async () => {
        const key = genState.chatGenKey('chat-guard')
        genState.startGeneration(key, 'gen-guard')
        const controller = new AbortController()
        let batchWaitDuringCancel: boolean | undefined
        const job = {
            id: 'job-guard', provider: 'test', kind: 'batch', createdAt: 0,
            getStatus: () => ({ state: 'submitted' as const }),
            cancel: async () => {
                await Promise.resolve()
                batchWaitDuringCancel = get(genState.generationStates).get(key)?.batchWait
            },
            wait: async () => ({ type: 'canceled' as const }),
            waitForResponse: async () => ({ type: 'canceled' as const }),
        }
        try {
            const res = await createPresetBatchJobResponse({
                preset: anthropicBatchPreset(),
                wireModel: 'claude-test',
                chatId: 'chat-guard',
                abortSignal: controller.signal,
                abandonAfterMs: 1000,
                submit: async () => {
                    // Stop lands while the create call is in flight.
                    controller.abort()
                    return { ok: true, job }
                },
            })
            expect(res?.type).toBe('job')
            expect(batchWaitDuringCancel).toBe(true)
            expect(get(genState.generationStates).get(key)?.batchWait).toBe(false)
        } finally {
            genState.endGeneration(key)
        }
    })
})

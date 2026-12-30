import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ModelPreset } from 'src/ts/preset/types'
import { get } from 'svelte/store'
import { loadBundledRegistry } from 'src/ts/preset/registry/loader'
import { resolveSnapshot } from 'src/ts/preset/registry/snapshot'
import { alertStore, bodyIntercepterStore } from 'src/ts/stores.svelte'

// request.ts sits on top of the whole app graph; the preset pipeline only needs
// these seams, so mock the DB/UI/transport modules it imports instead of loading
// their Svelte runtime.
const h = vi.hoisted(() => ({
    fetchNative: vi.fn(),
    recordRequestLog: vi.fn(),
    callTool: vi.fn(),
    confirm: vi.fn(),
    forceDeferredFalse: false,
    tokenCalls: 0,
    db: {} as Record<string, unknown>,
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => h.db,
    getCurrentChat: () => undefined,
    getCurrentCharacter: () => undefined,
}))
vi.mock('src/ts/platform', async (original) => ({
    ...await original<typeof import('src/ts/platform')>(),
    isNodeServer: true,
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
vi.mock('src/ts/alert', () => ({
    notifyInfo: vi.fn(),
    notifyError: vi.fn(),
    notifySuccess: vi.fn(),
    alertError: vi.fn(),
    alertNormal: vi.fn(),
    alertInput: vi.fn(),
    alertWait: vi.fn(),
    alertClear: vi.fn(),
    waitAlert: async () => {},
}))
vi.mock('../mcp/mcp', () => ({
    getTools: async () => [],
    callTool: (...args: unknown[]) => h.callTool(...args),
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
vi.mock('src/ts/preset/registry/vertexBatchTier', async (importOriginal) => {
    const actual = await importOriginal<typeof import('src/ts/preset/registry/vertexBatchTier')>()
    return {
        ...actual,
        presetSelectsVertexDeferred: (preset: ModelPreset) =>
            h.forceDeferredFalse ? false : actual.presetSelectsVertexDeferred(preset),
    }
})

const {
    requestModelPreset, createPresetBatchJobResponse, testModelPreset, confirmCustomVertexEndpoint,
} = await import('./request')
const genState = await import('src/ts/process/generationState')
const nativeConfirm = Object.getOwnPropertyDescriptor(window, 'confirm')

beforeEach(() => {
    h.fetchNative.mockReset()
    h.recordRequestLog.mockReset()
    h.callTool.mockReset()
    h.confirm.mockReset().mockReturnValue(true)
    Object.defineProperty(window, 'confirm', { configurable: true, value: h.confirm })
    h.forceDeferredFalse = false
    try {
        globalThis.localStorage?.removeItem('risu.vertexCustomBases.v1')
        globalThis.localStorage?.removeItem('risu.vertexCustomBases.v2')
    } catch { /* optional */ }
    h.tokenCalls = 0
    h.db = {}
})

afterEach(() => {
    if (nativeConfirm) Object.defineProperty(window, 'confirm', nativeConfirm)
    else Reflect.deleteProperty(window, 'confirm')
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
            Authorization: '[REDACTED]',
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

function deferredPreset(): ModelPreset {
    const preset = vertexPreset({ sharedRequestType: 'deferred' })
    preset.profileSnapshot = resolveSnapshot(loadBundledRegistry(), 'vertex-gemini-native:gemini-4-argon')
    preset.userValues = { serviceAccountJson: SA_JSON, sharedRequestType: 'deferred' }
    return preset
}

describe('requestModelPreset — Vertex Gemini Deferred', () => {
    const jobsUrl = 'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/interactions'

    test('previews the real bundled Argon default body without auth, GCS, or client OAuth', async () => {
        // No synthetic prompt when an app continuation already ends in a user turn.
        const res = await requestModelPreset(requestArg({ previewBody: true, continue: true, formated: [
            { role: 'system', content: 'System' }, { role: 'user', content: 'First' },
            { role: 'assistant', content: 'Previous answer' }, { role: 'user', content: 'Next' },
        ] }), deferredPreset())
        expect(res.type).toBe('success')
        if (res.type !== 'success') throw new Error(JSON.stringify(res))
        expect(JSON.parse(res.result)).toEqual({
            url: jobsUrl, method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: {
                model: 'gemini-4-argon', service_tier: 'deferred', background: true, store: true,
                system_instruction: 'System', generation_config: { max_output_tokens: 32768, thinking_summaries: 'none' },
                input: [
                    { type: 'user_input', content: [{ type: 'text', text: 'First' }] },
                    { type: 'model_output', content: [{ type: 'text', text: 'Previous answer' }] },
                    { type: 'user_input', content: [{ type: 'text', text: 'Next' }] },
                ],
            },
        })
        expect(res.result).not.toContain('private_key')
        expect(h.tokenCalls).toBe(0)
        expect(h.fetchNative).not.toHaveBeenCalled()
    })

    test('previews a continuation prompt only for an explicit Continue with assistant history', async () => {
        const formated = [{ role: 'user', content: 'Write' }, { role: 'assistant', content: 'Once upon a time' }] as const
        const args = requestArg({ previewBody: true, continue: true, formated: formated.map((m) => ({ ...m })) })
        const preview = await requestModelPreset(args, deferredPreset())
        expect(preview.type).toBe('success')
        if (preview.type !== 'success') throw new Error(JSON.stringify(preview))
        const { body } = JSON.parse(preview.result)
        expect(body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Write' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Once upon a time' }] },
            { type: 'user_input', content: [{ type: 'text', text: '[Continue the last response]' }] },
        ])
        expect(body).not.toHaveProperty('previous_interaction_id')
        expect(body).not.toHaveProperty('continuation_token')
        expect(args.formated).toEqual(formated)
        expect(await requestModelPreset({ ...args, continue: false }, deferredPreset())).toMatchObject({
            type: 'fail', noRetry: true, result: expect.stringContaining('assistant prefills are unsupported'),
        })
    })

    test('submits one durable Continue job with one application of the hooks; logs only safe provider details', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const hook = vi.fn(async (body: { generationConfig: Record<string, unknown> }, _type: string) =>
            ({ ...body, generationConfig: { ...body.generationConfig, maxOutputTokens: 55 } }))
        const interceptor = { id: 'deferred-test', callback: hook }
        bodyIntercepterStore.push(interceptor)
        const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
            if (url === '/api/model-jobs/batch') return jsonResponse({ jobId: 'deferred-id' })
            if (url.endsWith('/claim')) return jsonResponse({})
            if (url.endsWith('/stream')) return jsonResponse({
                status: 'incomplete', steps: [
                    { type: 'thought', summary: [{ type: 'text', text: 'Considered.' }] },
                    { type: 'model_output', content: [{ type: 'text', text: 'Reply' }] },
                ], usage: { total_input_tokens: 10, total_cached_tokens: 8, total_output_tokens: 2, total_thought_tokens: 3 },
            })
            if (url.endsWith('/deferred-id')) return jsonResponse({ id: 'deferred-id', status: 'done', batchResult: { url: `${jobsUrl}/google-id`, status: 200 } })
            throw new Error(`Unexpected URL ${url}`)
        })
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as typeof fetch
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'test-chat', escape: true, continue: true, formated: [
                { role: 'user', content: 'Write' }, { role: 'assistant', content: 'Once upon a time' },
            ] }), deferredPreset())
            expect(res.type).toBe('job')
            if (res.type !== 'job') throw new Error(JSON.stringify(res))
            expect(hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ contents: [
                { role: 'user', parts: [{ text: 'Write' }] },
                { role: 'model', parts: [{ text: 'Once upon a time' }] },
                { role: 'user', parts: [{ text: '[Continue the last response]' }] },
            ] }), 'preset_google-gemini')
            const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
            expect(payload).toMatchObject({
                provider: 'vertex-gemini-deferred', adapterKind: 'vertex-gemini-deferred', jobsUrl,
                model: 'gemini-4-argon', serviceAccountJson: SA_JSON, customId: expect.any(String),
                generationId: 'gen-vertex-batch', chatId: 'test-chat', timeoutMs: 87_000_000,
                escapeOutput: true, isContinue: true, body: { generation_config: { max_output_tokens: 55 } },
            })
            expect(payload.body.input.at(-1)).toEqual({ type: 'user_input', content: [{ type: 'text', text: '[Continue the last response]' }] })
            for (const key of ['apiRoot', 'headers', 'output', 'modelPath']) expect(payload).not.toHaveProperty(key)
            const result = await res.job.wait()
            expect(result).toMatchObject({ type: 'success', result: '<Thoughts>\nConsidered.\n</Thoughts>\n\nReply', finishReason: 'incomplete',
                usage: { promptTokens: 10, cachedTokens: 8 } })
            const rows = h.recordRequestLog.mock.calls.map(([row]) => row)
            expect(rows).toMatchObject([
                { url: jobsUrl, method: 'POST', route: 'job' },
                { url: `${jobsUrl}/google-id`, method: 'GET', route: 'job', inputTokens: 10, cachedTokens: 8, outputTokens: 5, reasoningTokens: 3 },
            ])
            expect(JSON.stringify(rows)).not.toMatch(/private_key|Authorization|ya29\./i)
            expect(h.tokenCalls).toBe(0)
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally {
            globalThis.fetch = originalFetch
            bodyIntercepterStore.splice(bodyIntercepterStore.indexOf(interceptor), 1)
        }
    })

    test('rejects invalid media, wrong auth, regional and conflicting inputs instead of silently falling back', async () => {
        h.db = { nodeOnlyServerSideRequests: true }
        const regional = deferredPreset()
        regional.userValues.location = 'us-central1'
        const conflict = deferredPreset()
        conflict.customHeaders = { 'x-vertex-ai-llm-shared-request-type': 'batch' }
        const apiKey = deferredPreset()
        apiKey.profileSnapshot.auth = { ...apiKey.profileSnapshot.auth, kind: 'x-goog-api-key' }
        const protectedTools = deferredPreset()
        protectedTools.customBody = { tools: [{ name: 'private-tool' }] }
        const argument = () => requestArg({ realChatId: 'test-chat' })
        const transport = vi.fn()
        const originalFetch = globalThis.fetch
        globalThis.fetch = transport
        try {
            for (const [preset, message] of [
                [regional, 'global endpoint'], [conflict, 'conflicting Shared Request Type'],
                [apiKey, 'Google service account'], [protectedTools, 'tools are controlled'],
            ] as const) {
                expect(await requestModelPreset(argument(), preset)).toMatchObject({ type: 'fail', noRetry: true, result: expect.stringContaining(message) })
            }
            expect(await requestModelPreset(requestArg({ realChatId: 'test-chat', formated: [
                { role: 'user', content: 'Hi', multimodals: [{ type: 'image', base64: 'data:image/svg+xml;base64,AAAA' }] },
            ] }), deferredPreset())).toMatchObject({ type: 'fail', noRetry: true, result: expect.stringContaining('inlineData.mimeType') })
            h.db = { nodeOnlyServerSideRequests: false }
            expect(await requestModelPreset(argument(), deferredPreset())).toMatchObject({ type: 'fail', noRetry: true })
            expect(transport).not.toHaveBeenCalled()
            expect(h.tokenCalls).toBe(0)
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally { globalThis.fetch = originalFetch }
    })

    test('awaits auxiliary requests and preset tests under isolated server job IDs', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: true }
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url.endsWith('/batch')) { created.push(JSON.parse(String(init?.body))); return jsonResponse({ jobId: `job-${created.length}` }) }
            if (url.endsWith('/claim')) return jsonResponse({})
            if (url.endsWith('/stream')) return jsonResponse({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"answer":"OK"}' }] }] })
            return jsonResponse({ id: url.split('/').at(-1), status: 'done' })
        }) as typeof fetch
        try {
            const preset = deferredPreset()
            preset.userValues.endpointUrl = 'https://proxy.example.com/vertex/v1/projects/demo-proj/locations/global/publishers/google/models'
            preset.customHeaders = { 'x-goog-user-project': 'quota-proj' }
            preset.customBody = { generationConfig: { topK: 32 }, safetySettings: [] }
            preset.additionalParamsText = 'header::X-My-Proxy-Option=test'
            preset.deferredOmitUnsupportedSampling = true
            preset.promptCaching = { enabled: true }
            const res = await requestModelPreset(requestArg({ realChatId: 'main-chat-id', chatId: 'main-gen-id',
                schema: 'interface Output {\nanswer: string\n}', extractJson: 'answer', formated: [{
                    role: 'user', content: 'Read attached', multimodals: [{ type: 'audio', base64: 'data:application/pdf;base64,cHJpdmF0ZQ==' }],
                }],
            }), preset, null, 'memory')
            expect(res).toMatchObject({ type: 'success', result: 'OK', noRetry: true })
            expect(h.confirm).toHaveBeenCalledTimes(1)
            expect(h.confirm.mock.calls[0][0]).toContain('https://proxy.example.com/vertex/v1')
            expect(h.confirm.mock.calls[0][0]).not.toContain('private_key')
            expect(globalThis.localStorage?.getItem('risu.vertexCustomBases.v2')).toContain('https://proxy.example.com/vertex/v1')
            expect(created[0]).toMatchObject({ kind: 'aux', chatId: expect.stringMatching(/^aux-/),
                jobsUrl: 'https://proxy.example.com/vertex/v1/projects/demo-proj/locations/global/interactions',
                headers: { 'x-goog-user-project': 'quota-proj', 'X-My-Proxy-Option': 'test' },
                body: { response_format: { type: 'text', mime_type: 'application/json', schema: { type: 'object' } },
                    input: [{ type: 'user_input', content: [{ type: 'text', text: 'Read attached' },
                        { type: 'document', mime_type: 'application/pdf', data: 'cHJpdmF0ZQ==' }] }],
                },
            })
            expect(created[0].chatId).toBe(created[0].generationId)
            expect(created[0]).not.toHaveProperty('extractJson')
            expect(created[0].body.response_format.schema).toMatchObject({
                $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', required: ['answer'],
            })
            const preview = await requestModelPreset(requestArg({ previewBody: true }), preset)
            expect(preview).toMatchObject({ type: 'success', result: expect.stringMatching(/generationConfig\.topK.*explicit prompt caching/) })
            if (preview.type !== 'success') throw new Error(JSON.stringify(preview))
            expect(preview.result).toContain('[REDACTED]')
            expect(preview.result).not.toContain('"test"')
            expect(JSON.stringify(h.recordRequestLog.mock.calls)).not.toMatch(/cHJpdmF0ZQ==|private_key|quota-proj|X-My-Proxy-Option":"test/)
            expect(preset.customBody).toHaveProperty('generationConfig.topK', 32)
            expect(await testModelPreset(deferredPreset(), 'preset test')).toMatchObject({ ok: true, message: '{"answer":"OK"}' })
            expect(created[1]).toMatchObject({ kind: 'aux', chatId: expect.stringMatching(/^aux-/) })
            expect(created[1].chatId).not.toBe(created[0].chatId)
            expect(h.tokenCalls).toBe(0)
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally { globalThis.fetch = originalFetch }
    })

    test('additionalParamsText overrides customBody native generation_config while preserving nested/plugin values', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: 'job-merged' })
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const interceptor = {
            id: 'deferred-merge-test',
            callback: async (body: any) => ({
                ...body,
                generationConfig: {
                    ...(body.generationConfig ?? {}),
                    extra: { ...(body.generationConfig?.extra ?? {}), plugin: 'keep' },
                },
            }),
        }
        bodyIntercepterStore.push(interceptor)
        try {
            const preset = deferredPreset()
            preset.customBody = {
                generation_config: { max_output_tokens: 100, extra: { base: 'keep', drop: 'gone' } },
            }
            preset.additionalParamsText = [
                'generationConfig.maxOutputTokens=300',
                'generationConfig.extra.flag=true',
                'generationConfig.extra.drop={{none}}',
                'generationConfig.temperature=0.5',
                'generation_config.temperature={{none}}',
            ].join('\n')
            const res = await requestModelPreset(requestArg({ realChatId: 'main-chat', chatId: 'main-gen' }), preset)
            expect(res.type).toBe('job')
            expect(created).toHaveLength(1)
            expect(created[0].body.generation_config).toMatchObject({
                max_output_tokens: 300,
                extra: { base: 'keep', flag: true, plugin: 'keep' },
            })
            expect(created[0].body.generation_config.extra).not.toHaveProperty('drop')
            expect(created[0].body.generation_config).not.toHaveProperty('temperature')

            const preview = await requestModelPreset(requestArg({ previewBody: true }), preset)
            expect(preview.type).toBe('success')
            if (preview.type !== 'success') throw new Error(JSON.stringify(preview))
            const previewBody = JSON.parse(preview.result).body
            expect(previewBody.generation_config).toMatchObject({
                max_output_tokens: 300,
                extra: { base: 'keep', flag: true },
            })
            expect(previewBody.generation_config.extra).not.toHaveProperty('drop')
            expect(previewBody.generation_config.extra).not.toHaveProperty('plugin')
            expect(previewBody.generation_config).not.toHaveProperty('temperature')
        } finally {
            bodyIntercepterStore.splice(bodyIntercepterStore.indexOf(interceptor), 1)
            globalThis.fetch = originalFetch
        }
    })

    test('fails closed before any online Vertex request when final headers select Deferred but the detector missed it', async () => {
        h.db = { nodeOnlyServerSideRequests: false, showRequestStatus: false }
        h.forceDeferredFalse = true
        const originalFetch = globalThis.fetch
        const globalFetch = vi.fn()
        globalThis.fetch = globalFetch as unknown as typeof fetch
        h.fetchNative.mockImplementation(async () => {
            throw new Error('provider transport must not run')
        })
        try {
            const preset = deferredPreset()
            preset.useStreaming = true
            const main = await requestModelPreset(requestArg({ realChatId: 'main-chat', chatId: 'main-gen' }), preset)
            expect(main).toMatchObject({
                type: 'fail', noRetry: true,
                result: expect.stringMatching(/Deferred request to the ordinary online endpoint/),
            })
            const testResult = await testModelPreset(preset, 'hello')
            expect(testResult).toMatchObject({
                ok: false,
                message: expect.stringMatching(/Deferred request to the ordinary online endpoint/),
            })
            const streaming = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen', useStreaming: true,
            }), preset)
            expect(streaming.type).toBe('streaming')
            if (streaming.type === 'streaming') {
                const reader = streaming.result.getReader()
                await expect(reader.read()).rejects.toThrow(/Deferred request to the ordinary online endpoint/)
            }
            expect(globalFetch).not.toHaveBeenCalled()
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally {
            h.forceDeferredFalse = false
            h.fetchNative.mockReset()
            globalThis.fetch = originalFetch
        }
    })

    test('a body hook value wins over older customBody/additionalParams generation config values', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: 'job-hook-wins' })
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const interceptor = {
            id: 'deferred-hook-wins',
            callback: async (body: any) => ({
                ...body,
                generationConfig: { ...(body.generationConfig ?? {}), maxOutputTokens: 500 },
            }),
        }
        bodyIntercepterStore.push(interceptor)
        try {
            const preset = deferredPreset()
            preset.customBody = { generation_config: { max_output_tokens: 100, extra: { base: 'keep' } } }
            preset.additionalParamsText = 'generationConfig.maxOutputTokens=300\ngenerationConfig.extra.flag=true'
            const res = await requestModelPreset(requestArg({ realChatId: 'main-chat', chatId: 'main-gen' }), preset)
            expect(res.type).toBe('job')
            expect(created[0].body.generation_config).toMatchObject({
                max_output_tokens: 500,
                extra: { base: 'keep', flag: true },
            })
        } finally {
            bodyIntercepterStore.splice(bodyIntercepterStore.indexOf(interceptor), 1)
            globalThis.fetch = originalFetch
        }
    })

    test('runs a main tool chain on real chat/generation ids, claiming each action before MCP execution', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: true }
        const { endStatus } = await import('src/ts/status/requestStatus')
        vi.mocked(endStatus).mockClear()
        const preset = deferredPreset()
        preset.toolUse = true
        const tool = {
            name: 'Dice', description: 'Roll a die',
            inputSchema: {
                type: 'object', additionalProperties: false,
                properties: { sides: { type: 'number', minimum: 1, maximum: 100 } },
                required: ['sides'],
            },
        }
        const created: any[] = []
        const calls: string[] = []
        const actionJournal = {
            status: 'requires_action', id: 'interaction-private',
            steps: [{ type: 'function_call', id: 'call-private', name: 'Dice', arguments: { sides: 6 } }],
        }
        const finalJournal = {
            status: 'completed',
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Done.' }] }],
            usage: { total_input_tokens: 5, total_cached_tokens: 4, total_output_tokens: 1 },
        }
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            const method = init?.method ?? 'GET'
            calls.push(`${method} ${url}`)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: `job-${created.length}` })
            }
            if (/\/api\/model-jobs\/job-\d+\/claim$/.test(url)) return jsonResponse({ success: true, claimed: true })
            if (/\/api\/model-jobs\/job-\d+\/stream$/.test(url)) {
                return jsonResponse(url.includes('/job-1/') ? actionJournal : finalJournal)
            }
            if (/\/api\/model-jobs\/job-\d+$/.test(url)) {
                return jsonResponse({ id: url.split('/').at(-1), status: 'done' })
            }
            throw new Error(`unexpected ${method} ${url}`)
        }) as typeof fetch
        try {
            h.callTool.mockResolvedValue([{ type: 'text', text: 'SECRET-TOOL-RESULT' }])
            const res = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen', tools: [tool],
            }), preset)
            expect(res.type).toBe('job')
            if (res.type !== 'job') throw new Error(JSON.stringify(res))
            expect(await res.job.wait()).toMatchObject({ type: 'success', result: 'Done.' })
            expect(endStatus).toHaveBeenCalledExactlyOnceWith('main-gen', 'done', expect.objectContaining({
                usage: { inputTokens: 5, cachedTokens: 4, responseTokens: 1 },
            }))
            expect(h.recordRequestLog.mock.calls.filter(([entry]) => entry.cachedTokens !== undefined)).toHaveLength(1)

            expect(h.callTool).toHaveBeenCalledTimes(1)
            expect(h.callTool).toHaveBeenCalledWith('Dice', { sides: 6 })
            expect(created).toHaveLength(2)
            for (const body of created) {
                expect(body).toMatchObject({
                    kind: 'main', chatId: 'main-chat', generationId: 'main-gen', toolUse: true,
                    body: { tools: [{ type: 'function', name: 'Dice', description: 'Roll a die', parameters: tool.inputSchema }] },
                })
            }
            expect(created[0]).not.toHaveProperty('previousJobId')
            expect(created[0].body.input).toEqual([
                { type: 'user_input', content: [{ type: 'text', text: 'Reply with exactly: batch ok' }] },
            ])
            expect(created[1]).toMatchObject({
                previousJobId: 'job-1',
                body: {
                    previous_interaction_id: 'interaction-private',
                    input: [{
                        type: 'function_result', call_id: 'call-private', name: 'Dice',
                        result: [{ type: 'text', text: 'SECRET-TOOL-RESULT' }],
                    }],
                },
            })
            expect(created[1].body).not.toHaveProperty('system_instruction')
            expect(created[1].body).not.toHaveProperty('instructions')
            expect(calls.filter((call) => call.startsWith('POST /api/model-jobs/job-') && call.endsWith('/claim'))).toHaveLength(2)

            const logged = JSON.stringify(h.recordRequestLog.mock.calls)
            expect(logged).toContain('[tool results omitted]')
            expect(logged).toContain('[tool actions omitted]')
            for (const secret of ['call-private', 'interaction-private', 'SECRET-TOOL-RESULT']) {
                expect(logged).not.toContain(secret)
            }
        } finally { globalThis.fetch = originalFetch }
    })

    test('a tool action whose exclusive claim is lost fails closed with no MCP call or continuation', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const preset = deferredPreset()
        preset.toolUse = true
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: 'job-stale' })
            }
            if (url === '/api/model-jobs/job-stale') return jsonResponse({ id: 'job-stale', status: 'done' })
            if (url === '/api/model-jobs/job-stale/stream') return jsonResponse({
                status: 'requires_action', id: 'interaction-1',
                steps: [{ type: 'function_call', id: 'call-1', name: 'Dice', arguments: { sides: 6 } }],
            })
            if (url === '/api/model-jobs/job-stale/claim') return jsonResponse({ success: true, claimed: false })
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        try {
            h.callTool.mockResolvedValue([{ type: 'text', text: 'NEVER' }])
            const res = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen',
                tools: [{ name: 'Dice', description: 'Roll a die', inputSchema: { type: 'object' } }],
            }), preset)
            expect(res.type).toBe('job')
            if (res.type !== 'job') throw new Error(JSON.stringify(res))
            expect(await res.job.wait()).toEqual({
                type: 'fail', result: 'Gemini Deferred tool action is no longer available',
            })
            expect(h.callTool).not.toHaveBeenCalled()
            expect(created).toHaveLength(1)
        } finally { globalThis.fetch = originalFetch }
    })

    test('auxiliary tool chains stay kind aux with isolated chat ids and a fresh generation per turn', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const preset = deferredPreset()
        preset.toolUse = true
        const created: any[] = []
        const calls: string[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            const method = init?.method ?? 'GET'
            calls.push(`${method} ${url}`)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: `job-aux-${created.length}` })
            }
            if (/\/api\/model-jobs\/job-aux-\d+\/claim$/.test(url)) return jsonResponse({ success: true, claimed: true })
            if (/\/api\/model-jobs\/job-aux-\d+\/stream$/.test(url)) return jsonResponse(url.includes('/job-aux-1/') ? {
                status: 'requires_action', id: 'interaction-1',
                steps: [{ type: 'function_call', id: 'call-1', name: 'Dice', arguments: { sides: 6 } }],
            } : {
                status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }],
            })
            if (/\/api\/model-jobs\/job-aux-\d+$/.test(url)) return jsonResponse({ id: url.split('/').at(-1), status: 'done' })
            throw new Error(`unexpected ${method} ${url}`)
        }) as typeof fetch
        try {
            h.callTool.mockResolvedValue([{ type: 'text', text: '4' }])
            const res = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen',
                tools: [{ name: 'Dice', description: 'Roll a die', inputSchema: { type: 'object' } }],
            }), preset, null, 'memory')
            expect(res).toMatchObject({ type: 'success', result: 'OK', noRetry: true })
            expect(created).toHaveLength(2)
            for (const body of created) {
                expect(body).toMatchObject({ kind: 'aux', toolUse: true, chatId: expect.stringMatching(/^aux-/) })
                expect(body.chatId).not.toBe('main-chat')
                expect(body.generationId).not.toBe('main-gen')
            }
            expect(created[0].chatId).toBe(created[0].generationId)
            expect(created[1].chatId).toBe(created[0].chatId)
            expect(created[1].generationId).not.toBe(created[0].generationId)
            expect(created[1].previousJobId).toBe('job-aux-1')
            expect(h.callTool).toHaveBeenCalledTimes(1)
        } finally { globalThis.fetch = originalFetch }
    })

    test('a cancel/claim race (409) fails closed with no MCP call or follow-up batch', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const preset = deferredPreset()
        preset.toolUse = true
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: 'job-canceled' })
            }
            if (url === '/api/model-jobs/job-canceled') return jsonResponse({ id: 'job-canceled', status: 'done' })
            if (url === '/api/model-jobs/job-canceled/stream') return jsonResponse({
                status: 'requires_action', id: 'interaction-1',
                steps: [{ type: 'function_call', id: 'call-1', name: 'Dice', arguments: { sides: 6 } }],
            })
            if (url === '/api/model-jobs/job-canceled/claim') return jsonResponse({ error: 'Job was canceled' }, 409)
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        try {
            h.callTool.mockResolvedValue([{ type: 'text', text: 'NEVER' }])
            const res = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen',
                tools: [{ name: 'Dice', description: 'Roll a die', inputSchema: { type: 'object' } }],
            }), preset)
            expect(res.type).toBe('job')
            if (res.type !== 'job') throw new Error(JSON.stringify(res))
            expect(await res.job.wait()).toEqual({
                type: 'fail', result: 'Gemini Deferred tool action claim failed',
            })
            expect(h.callTool).not.toHaveBeenCalled()
            expect(created).toHaveLength(1)
        } finally { globalThis.fetch = originalFetch }
    })

    test('old tool-marker history is sent as a neutral placeholder and never re-executes tools', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const created: any[] = []
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            if (url === '/api/model-jobs/batch') {
                created.push(JSON.parse(String(init?.body)))
                return jsonResponse({ jobId: 'job-history' })
            }
            if (url === '/api/model-jobs/job-history') return jsonResponse({ id: 'job-history', status: 'done' })
            if (url === '/api/model-jobs/job-history/stream') return jsonResponse({
                status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }],
            })
            if (url === '/api/model-jobs/job-history/claim') return jsonResponse({ success: true, claimed: true })
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        try {
            const res = await requestModelPreset(requestArg({
                realChatId: 'main-chat', chatId: 'main-gen',
                formated: [
                    { role: 'user', content: 'Roll' },
                    { role: 'assistant', content: 'Sure <tool_call>{"name":"Dice","id":"old-call","arg":{"sides":6}}</tool_call> rolled 4.' },
                ],
                continue: true,
            }), deferredPreset())
            expect(res.type).toBe('job')
            if (res.type !== 'job') throw new Error(JSON.stringify(res))
            expect(await res.job.wait()).toMatchObject({ type: 'success', result: 'OK' })
            expect(created[0].body.input).toEqual([
                { type: 'user_input', content: [{ type: 'text', text: 'Roll' }] },
                { type: 'model_output', content: [{ type: 'text', text: 'Sure [Tool ran on a previous turn] rolled 4.' }] },
                { type: 'user_input', content: [{ type: 'text', text: '[Continue the last response]' }] },
            ])
            expect(h.callTool).not.toHaveBeenCalled()
        } finally { globalThis.fetch = originalFetch }
    })

    test('an older server does not trigger a browser-side retry or online fallback', async () => {
        h.db = { nodeOnlyServerSideRequests: true }
        const transport = vi.fn(async () => jsonResponse({}, 404))
        const originalFetch = globalThis.fetch
        globalThis.fetch = transport
        try {
            expect(await requestModelPreset(requestArg({ realChatId: 'test-chat' }), deferredPreset()))
                .toMatchObject({ type: 'fail', noRetry: true, result: expect.stringContaining('Deferred support') })
            expect(transport).toHaveBeenCalledTimes(1)
            expect(h.tokenCalls).toBe(0)
            expect(h.fetchNative).not.toHaveBeenCalled()
        } finally { globalThis.fetch = originalFetch }
    })
})

describe('requestModelPreset — custom Vertex gateway confirmation and transport', () => {
    test('confirms custom HTTPS bases once locally and re-prompts when the base changes', async () => {
        expect(await confirmCustomVertexEndpoint('https://aiplatform.googleapis.com/v1')).toBe(true)
        expect(h.confirm).not.toHaveBeenCalled()
        localStorage.setItem('risu.vertexCustomBases.v1', JSON.stringify(['https://proxy.example.com/vertex/v1']))
        h.confirm.mockReturnValueOnce(true)
        expect(await confirmCustomVertexEndpoint('https://proxy.example.com/vertex/v1')).toBe(true)
        expect(h.confirm).toHaveBeenCalledTimes(1)
        expect(h.confirm.mock.calls[0][0]).toContain('https://proxy.example.com/vertex/v1')
        expect(h.confirm.mock.calls[0][0]).toMatch(/OAuth access token/)
        expect(h.confirm.mock.calls[0][0]).not.toMatch(/private_key|private key/i)
        expect(globalThis.localStorage?.getItem('risu.vertexCustomBases.v2')).toContain('https://proxy.example.com/vertex/v1')
        expect(await confirmCustomVertexEndpoint('https://proxy.example.com/vertex/v1/')).toBe(true)
        expect(h.confirm).toHaveBeenCalledTimes(1)
        h.confirm.mockReturnValueOnce(false)
        expect(await confirmCustomVertexEndpoint('https://proxy.example.com/other/v1')).toBe(false)
        expect(h.confirm).toHaveBeenCalledTimes(2)
    })

    test('concurrent Deferred destinations cannot share a confirmation or use the app-wide Yes', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const presetAt = (host: string) => {
            const preset = deferredPreset()
            preset.profileSnapshot.schema.push({ key: 'endpointUrl', label: 'Endpoint', type: 'string',
                mapsTo: { target: 'custom', path: 'endpointUrl' } })
            preset.userValues.endpointUrl = `https://${host}/v1/projects/demo-proj/locations/global/publishers/google/models`
            return preset
        }
        const submit = vi.fn(async (_input: unknown, _init?: RequestInit) => jsonResponse({ jobId: 'confirmed-job' }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = submit as typeof fetch
        h.confirm.mockImplementation((message: string) => {
            // An unrelated app modal completion must never approve this base.
            alertStore.set({ type: 'none', msg: 'yes' })
            return message.includes('allowed.example.com')
        })
        try {
            const denied = presetAt('denied.example.com')
            expect(await requestModelPreset(requestArg({ previewBody: true }), denied)).toMatchObject({ type: 'success' })
            expect(h.confirm).not.toHaveBeenCalled()
            expect(submit).not.toHaveBeenCalled()
            const [approved, declined] = await Promise.all([
                requestModelPreset(requestArg({ realChatId: 'allowed-chat' }), presetAt('allowed.example.com')),
                requestModelPreset(requestArg({ realChatId: 'denied-chat' }), denied),
            ])
            expect(approved).toMatchObject({ type: 'job' })
            expect(declined).toMatchObject({ type: 'fail', noRetry: true })
            expect(h.confirm).toHaveBeenCalledTimes(2)
            expect(submit).toHaveBeenCalledTimes(1)
            expect(JSON.parse(String(submit.mock.calls[0][1]?.body)).jobsUrl).toContain('https://allowed.example.com/')
            expect(localStorage.getItem('risu.vertexCustomBases.v2')).not.toContain('denied.example.com')
            h.confirm.mockImplementation(() => { throw new Error('confirmation unavailable') })
            expect(await confirmCustomVertexEndpoint('https://denied.example.com/v1')).toBe(false)
        } finally {
            alertStore.set({ type: 'none', msg: '' })
            globalThis.fetch = originalFetch
        }
    })

    test('a declined live Batch gateway never starts the OAuth exchange or upload', async () => {
        const preset = vertexPreset({ sharedRequestType: 'batch', batchOutputUri: 'gs://farm-bucket/risu-batch' })
        preset.profileSnapshot.schema.push({ key: 'endpointUrl', type: 'string', label: 'Endpoint',
            mapsTo: { target: 'custom', path: 'endpointUrl' } })
        preset.userValues.endpointUrl = 'https://proxy.example.com/$&/v1/projects/demo-proj/locations/global/publishers/google/models'
        h.confirm.mockReturnValue(false)
        expect(await requestModelPreset(requestArg(), preset)).toMatchObject({ type: 'fail', noRetry: true })
        expect(h.confirm.mock.calls[0][0]).toContain('https://proxy.example.com/$&/v1')
        expect(h.tokenCalls).toBe(0)
        expect(h.fetchNative).not.toHaveBeenCalled()
    })

    test('browser Vertex Batch custom gateways use redirect:error and keep custom headers off GCS', async () => {
        h.db = { nodeOnlyServerSideRequests: false, showRequestStatus: false }
        const preset = vertexPreset({ sharedRequestType: 'batch', batchOutputUri: 'gs://farm-bucket/risu-batch' })
        ;(preset.profileSnapshot.schema as any[]).push({
            key: 'endpointUrl', type: 'string', label: 'Endpoint',
            mapsTo: { target: 'custom', path: 'endpointUrl' },
        })
        preset.userValues.endpointUrl = 'https://proxy.example.com/vertex/v1/projects/demo-proj/locations/global/publishers/google/models'
        preset.customHeaders = { 'X-My-Proxy-Option': 'test' }
        const jobsUrl = 'https://proxy.example.com/vertex/v1/projects/demo-proj/locations/global/batchPredictionJobs'
        const originalFetch = globalThis.fetch
        const fetchCalls: { url: string; init?: RequestInit }[] = []
        globalThis.fetch = (async (input, init) => {
            const url = String(input)
            fetchCalls.push({ url, init })
            if (url === jobsUrl) return jsonResponse({ name: JOB_NAME })
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        h.fetchNative.mockImplementation(async (url: string) => {
            if (String(url).includes('/upload/storage/v1/')) return jsonResponse({ ok: true })
            throw new Error(`unexpected native ${url}`)
        })
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-real' }), preset)
            expect(res.type).toBe('job')
            const create = fetchCalls.find((call) => call.url === jobsUrl)
            expect(create?.init?.redirect).toBe('error')
            expect((create?.init?.headers as Record<string, string>)['X-My-Proxy-Option']).toBe('test')
            expect(fetchCalls.some((call) => call.url === '/proxy2')).toBe(false)
            expect(h.fetchNative.mock.calls.some(([url]) => String(url) === jobsUrl)).toBe(false)
            const upload = h.fetchNative.mock.calls.find(([url]) => String(url).includes('/upload/storage/v1/'))
            expect(upload).toBeDefined()
            expect((upload?.[1] as { headers?: Record<string, string> })?.headers).not.toHaveProperty('X-My-Proxy-Option')
            expect(h.confirm).toHaveBeenCalledTimes(1)
            expect(h.confirm.mock.calls[0][0]).toContain('https://proxy.example.com/vertex/v1')
        } finally {
            globalThis.fetch = originalFetch
            h.fetchNative.mockReset()
        }
    })
})

import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { ModelPreset } from 'src/ts/preset/types'
import { bodyIntercepterStore } from 'src/ts/stores.svelte'

// Plugin body interceptors on the Model Preset batch paths: the provider request
// body is intercepted (tag preset_<adapterKind>) before it is wrapped into the
// batch envelope, on both the browser and the server-side batch transports.
// Mocks follow vertexBatchPresetRequest.test.ts.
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

const { requestModelPreset } = await import('./request')

beforeEach(() => {
    bodyIntercepterStore.length = 0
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


function captureServerBatch(): { calls: Record<string, any>[], restore: () => void } {
    const calls: Record<string, any>[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input)
        if (url !== '/api/model-jobs/batch') throw new Error(`unexpected fetch ${url}`)
        calls.push(JSON.parse(String(init.body)))
        return jsonResponse({ jobId: 'server-job', submit: { url: 'https://provider', status: 200, success: true } })
    }) as typeof fetch
    return { calls, restore: () => { globalThis.fetch = originalFetch } }
}

function addInterceptor(edit: (body: any) => void): string[] {
    const types: string[] = []
    bodyIntercepterStore.push({
        id: 'test',
        callback: (body: any, type: string) => {
            types.push(type)
            edit(body)
            return body
        },
    } as any)
    return types
}

describe('Model Preset batch requests run body interceptors', () => {
    test('Anthropic server batch: the batch params carry the intercepted body', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const types = addInterceptor((body) => {
            body.metadata = { user_id: 'plugin' }
            body.model = 'a-different-model'
            body.apiKey = 'a-different-key'
        })
        const server = captureServerBatch()
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-1', escape: true, continue: true }), anthropicBatchPreset())
            expect(res.type).toBe('job')
            expect(types).toEqual(['preset_anthropic-messages'])
            expect(server.calls).toHaveLength(1)
            const params = JSON.parse(server.calls[0].body).requests[0].params
            expect(params.metadata).toEqual({ user_id: 'plugin' })
            expect(params.model).toBe('claude-test')
            expect(params).not.toHaveProperty('apiKey')
            expect(params).not.toHaveProperty('service_tier')
            // Recorded so recovery escapes the answer like the live mapping.
            expect(server.calls[0].escapeOutput).toBe(true)
            expect(server.calls[0].isContinue).toBe(true)
        } finally {
            server.restore()
        }
    })

    test('Anthropic browser batch: the submitted batch carries the intercepted body', async () => {
        const types = addInterceptor((body) => { body.temperature = 0.25 })
        const calls = captureNative((call) => {
            if (call.method === 'POST' && call.url.endsWith('/v1/messages/batches')) {
                return jsonResponse({ id: 'msgbatch_1', processing_status: 'in_progress' })
            }
            throw new Error(`unexpected ${call.method} ${call.url}`)
        })

        const res = await requestModelPreset(requestArg(), anthropicBatchPreset())

        expect(res.type).toBe('job')
        expect(types).toEqual(['preset_anthropic-messages'])
        expect(calls).toHaveLength(1)
        expect(JSON.parse(calls[0].body ?? '{}').requests[0].params.temperature).toBe(0.25)
    })

    test('Vertex server batch: the request line carries the intercepted body', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const types = addInterceptor((body) => { body.generationConfig = { ...body.generationConfig, temperature: 0.5 } })
        const server = captureServerBatch()
        try {
            const res = await requestModelPreset(requestArg({ realChatId: 'chat-2' }), vertexPreset({}))
            expect(res.type).toBe('job')
            expect(types).toEqual(['preset_google-gemini'])
            expect(server.calls[0].body.generationConfig.temperature).toBe(0.5)
            expect(server.calls[0].escapeOutput).toBe(false)
        } finally {
            server.restore()
        }
    })

    test('without interceptors the batch body is untouched', async () => {
        h.db = { nodeOnlyServerSideRequests: true, showRequestStatus: false }
        const server = captureServerBatch()
        try {
            await requestModelPreset(requestArg({ realChatId: 'chat-3' }), anthropicBatchPreset())
            const params = JSON.parse(server.calls[0].body).requests[0].params
            expect(params).not.toHaveProperty('metadata')
            expect(params.model).toBe('claude-test')
        } finally {
            server.restore()
        }
    })
})

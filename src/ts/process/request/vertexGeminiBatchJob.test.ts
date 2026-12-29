import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ModelPresetAdapterError } from 'src/ts/preset/adapter/error'
import type { ModelPreset } from 'src/ts/preset/types'

// The request-log sink module pulls the database / client id; nothing here uses
// them, and the batch rows are captured through onRequestLog instead.
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => ({}) }))
vi.mock('src/ts/log', () => ({ getClientId: () => 'test' }))

// createVertexBatchAuthHeaders delegates the SA-token exchange; stub it so the
// wrapper is testable without network or JWT signing.
const { resolveAdapterCredential } = vi.hoisted(() => ({ resolveAdapterCredential: vi.fn() }))
vi.mock('src/ts/preset/adapter/resolveCredential', async (importOriginal) => ({
    ...(await importOriginal<typeof import('src/ts/preset/adapter/resolveCredential')>()),
    resolveAdapterCredential: (...args: unknown[]) => resolveAdapterCredential(...args),
}))

const {
    DEFAULT_VERTEX_BATCH_TIMEOUT_MS,
    VERTEX_BATCH_CANCEL_GRACE_MS,
    VERTEX_BATCH_TRANSIENT_FAILURE_WINDOW_MS,
    VertexGeminiBatchJob,
    assertVertexBatchCustomId,
    createVertexBatchAuthHeaders,
    gcsUri,
    joinGcsPath,
    parseGcsUri,
    previewVertexGeminiBatchRequest,
    resolveVertexGeminiBatchTarget,
    submitVertexGeminiBatchJob,
    toVertexBatchRequest,
    vertexBatchCreateBody,
    vertexBatchInputLine,
    vertexBatchPollDelayMs,
    VERTEX_BATCH_POLL_MS,
} = await import('./vertexGeminiBatchJob')

type BatchRequestLog = import('./batchRequestLog').BatchRequestLog
type VertexBatchAuthHeaders = import('./vertexGeminiBatchJob').VertexBatchAuthHeaders

beforeEach(() => resolveAdapterCredential.mockReset())

const PROJECT = 'firm-streamer-514915-t7'
const BUCKET = 'firm-streamer-514915-t7-risu-batch'
const OUTPUT_URI = `gs://${BUCKET}/risu-batch/spec-test`
const CHAT_URL = `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/publishers/google/models/gemini-3.8-flash:generateContent`
const JOB_NAME = 'projects/314209569812/locations/global/batchPredictionJobs/6237979027190054912'
const JOBS_URL = `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/batchPredictionJobs`
const STATUS_URL = `https://aiplatform.googleapis.com/v1/${JOB_NAME}`
const CUSTOM_ID = 'ok-1796646857'
const OBJECT_BASE = `risu-batch/spec-test/${CUSTOM_ID}`
const INPUT_NAME = `${OBJECT_BASE}/input.jsonl`
const PREDICTIONS_NAME = `${OBJECT_BASE}/output/prediction-model-2026-12-07T12:34:23.208443Z/predictions.jsonl`

// Real predictions lines / job JSONs from the 2026-12-07 live wire test.
const OK_LINE = "{\"request\":{\"contents\":[{\"parts\":[{\"text\":\"Reply with exactly: batch ok\"}],\"role\":\"user\"}],\"generationConfig\":{\"maxOutputTokens\":256,\"thinkingConfig\":{\"includeThoughts\":true,\"thinkingLevel\":\"low\"}},\"systemInstruction\":{\"parts\":[{\"text\":\"You are terse.\"}]}},\"status\":\"\",\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"batch ok\",\"thoughtSignature\":\"AY89a1/VFPNAZrtPn5GgkNx/uFFDTj4IUy5E4s/7p3C43qrZdF2z2tTQ2W+uxsoatukc48MuATgbPgmIFattIlz1AWBNf3U5FKDO9nIAhhJuV6/aQvDslXz/VpqrH/3o18PtORWsvwkAmayJoSXfxs0mUKey2As0wp+bC2gSCNu4aPZRbgbsfw==\"}],\"role\":\"model\"},\"finishReason\":\"STOP\"}],\"createTime\":\"2026-12-07T12:36:35.381557Z\",\"modelVersion\":\"gemini-3.8-flash\",\"responseId\":\"U6gWa_WkF4HfmLAPqeCr-QM\",\"usageMetadata\":{\"candidatesTokenCount\":2,\"candidatesTokensDetails\":[{\"modality\":\"TEXT\",\"tokenCount\":2}],\"promptTokenCount\":10,\"promptTokensDetails\":[{\"modality\":\"TEXT\",\"tokenCount\":10}],\"totalTokenCount\":12,\"trafficType\":\"ON_DEMAND\"}},\"processed_time\":\"2026-12-07T12:38:53.771859+00:00\"}"
const ROWFAIL_LINE = "{\"request\":{\"contents\":[{\"parts\":[{\"text\":\"hi\"}],\"role\":\"tester\"}]},\"status\":\"{\\\"code\\\":3,\\\"space\\\":\\\"generic\\\",\\\"message\\\":\\\"Please use a valid role: user, model.; Error raised from operator compute_media_metadata_shallow_mode\\\\nSource Locations:\\\\n  apiserving/util/error_status_utils.cc:111\\\\n  net/plaque/functor_op.cc:297; Received from stmt:6 in g0#0; Error raised from operator get_resource_usage\\\\nSource Locations:\\\\n  net/plaque/internal/subprogram.cc:799\\\\n  apiserving/util/error_status_utils.cc:111\\\\n  net/plaque/functor_op.cc:297\\\\n  net/plaque/internal/graph_runner.cc:1460; Received from stmt:6 in g0#0; during execution of action graph\\\"}\",\"response\":{},\"processed_time\":\"2026-12-07T12:37:18.866721+00:00\"}"
const OK_JOB = "{\n  \"name\": \"projects/314209569812/locations/global/batchPredictionJobs/6237979027190054912\",\n  \"displayName\": \"risu-ok-1796646857\",\n  \"model\": \"publishers/google/models/gemini-3.8-flash\",\n  \"inputConfig\": {\n    \"instancesFormat\": \"jsonl\",\n    \"gcsSource\": {\n      \"uris\": [\n        \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/input.jsonl\"\n      ]\n    }\n  },\n  \"outputConfig\": {\n    \"predictionsFormat\": \"jsonl\",\n    \"gcsDestination\": {\n      \"outputUriPrefix\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/output\"\n    }\n  },\n  \"outputInfo\": {\n    \"gcsOutputDirectory\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/ok-1796646857/output/prediction-model-2026-12-07T12:34:23.208443Z\"\n  },\n  \"state\": \"JOB_STATE_SUCCEEDED\",\n  \"completionStats\": {\n    \"successfulCount\": \"1\"\n  },\n  \"createTime\": \"2026-12-07T12:34:24.399504Z\",\n  \"startTime\": \"2026-12-07T12:35:00.739257Z\",\n  \"endTime\": \"2026-12-07T12:39:30.239267Z\",\n  \"updateTime\": \"2026-12-07T12:39:30.239267Z\",\n  \"encryptionSpec\": {},\n  \"modelVersionId\": \"1\"\n}\n"
const ROWFAIL_JOB = "{\n  \"name\": \"projects/314209569812/locations/global/batchPredictionJobs/8633894028951158784\",\n  \"displayName\": \"risu-rowfail-1796646857\",\n  \"model\": \"publishers/google/models/gemini-3.8-flash\",\n  \"inputConfig\": {\n    \"instancesFormat\": \"jsonl\",\n    \"gcsSource\": {\n      \"uris\": [\n        \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/rowfail-1796646857/input.jsonl\"\n      ]\n    }\n  },\n  \"outputConfig\": {\n    \"predictionsFormat\": \"jsonl\",\n    \"gcsDestination\": {\n      \"outputUriPrefix\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/rowfail-1796646857/output\"\n    }\n  },\n  \"outputInfo\": {\n    \"gcsOutputDirectory\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/rowfail-1796646857/output/prediction-model-2026-12-07T12:34:23.331870Z\"\n  },\n  \"state\": \"JOB_STATE_SUCCEEDED\",\n  \"completionStats\": {\n    \"failedCount\": \"1\"\n  },\n  \"createTime\": \"2026-12-07T12:34:24.541232Z\",\n  \"startTime\": \"2026-12-07T12:36:03.011574Z\",\n  \"endTime\": \"2026-12-07T12:38:01.484817Z\",\n  \"updateTime\": \"2026-12-07T12:38:01.484817Z\",\n  \"encryptionSpec\": {},\n  \"modelVersionId\": \"1\"\n}\n"
const CANCEL_JOB = "{\n  \"name\": \"projects/314209569812/locations/global/batchPredictionJobs/3932136017976360960\",\n  \"displayName\": \"risu-cancel-1796646857\",\n  \"model\": \"publishers/google/models/gemini-3.8-flash\",\n  \"inputConfig\": {\n    \"instancesFormat\": \"jsonl\",\n    \"gcsSource\": {\n      \"uris\": [\n        \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/cancel-1796646857/input.jsonl\"\n      ]\n    }\n  },\n  \"outputConfig\": {\n    \"predictionsFormat\": \"jsonl\",\n    \"gcsDestination\": {\n      \"outputUriPrefix\": \"gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test/cancel-1796646857/output\"\n    }\n  },\n  \"state\": \"JOB_STATE_CANCELLED\",\n  \"error\": {\n    \"code\": 1,\n    \"message\": \"CANCELED\"\n  },\n  \"createTime\": \"2026-12-07T12:34:24.533035Z\",\n  \"endTime\": \"2026-12-07T12:34:31.592839Z\",\n  \"updateTime\": \"2026-12-07T12:34:31.592839Z\",\n  \"encryptionSpec\": {},\n  \"modelVersionId\": \"1\"\n}\n"

const OK_REQUEST = JSON.parse(OK_LINE).request as Record<string, unknown>
// The prepared body carries the two fields the batch instance must drop.
const BATCH_BODY: Record<string, unknown> = {
    ...OK_REQUEST,
    model: 'gemini-3.8-flash',
    cachedContent: `projects/${PROJECT}/locations/global/cachedContents/cache-1`,
}
const TARGET = resolveVertexGeminiBatchTarget(CHAT_URL, 'gemini-3.8-flash', OUTPUT_URI)

interface CapturedCall {
    url: string
    method: string
    headers: Record<string, string>
    body?: string
    signal?: AbortSignal | null
    redirect?: RequestRedirect
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

function textResponse(body: string, status = 200, contentType = 'text/plain'): Response {
    return new Response(body, { status, headers: { 'Content-Type': contentType } })
}

function abortError(): DOMException {
    return new DOMException('The operation was aborted.', 'AbortError')
}

// A 2xx response that fails while its body is being read: aborts and mid-body
// network resets surface from response.text(), not from fetch().
function bodyReadFailureResponse(error: Error): Response {
    return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        text: async () => { throw error },
    } as unknown as Response
}

function captureFetch(handler: (call: CapturedCall, calls: CapturedCall[]) => Response | Promise<Response>): {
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
            body: typeof init?.body === 'string' ? init.body : undefined,
            signal: init?.signal ?? null,
            redirect: init?.redirect,
        }
        calls.push(call)
        return handler(call, calls)
    }
    return { fetchImpl, calls }
}

function tokenAuth(): { authHeaders: VertexBatchAuthHeaders; tokens: string[] } {
    let count = 0
    const tokens: string[] = []
    return {
        tokens,
        authHeaders: async () => {
            count += 1
            const token = `token-${count}`
            tokens.push(token)
            return { Authorization: `Bearer ${token}` }
        },
    }
}

function isUploadCall(call: CapturedCall): boolean {
    return call.url.includes('/upload/storage/v1/')
}

function isCreateCall(call: CapturedCall): boolean {
    return call.method === 'POST' && call.url.endsWith('/batchPredictionJobs')
}

function isCancelCall(call: CapturedCall): boolean {
    return call.method === 'POST' && call.url.endsWith(':cancel')
}

function isPollCall(call: CapturedCall): boolean {
    return call.method === 'GET' && call.url.startsWith('https://aiplatform.googleapis.com/') && call.url.includes('/batchPredictionJobs/')
}

function isListCall(call: CapturedCall): boolean {
    return call.method === 'GET' && call.url.startsWith('https://storage.googleapis.com/storage/v1/') && !call.url.includes('?alt=media')
}

function isDownloadCall(call: CapturedCall): boolean {
    return call.url.includes('?alt=media')
}

function downloadUrl(name: string): string {
    return `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${encodeURIComponent(name)}?alt=media`
}

function succeededJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...(JSON.parse(OK_JOB) as Record<string, unknown>), ...overrides }
}

function makeJob(
    fetchImpl: typeof fetch,
    options: {
        now?: () => number
        sleep?: (ms: number) => Promise<void>
        pollMs?: number
        timeoutMs?: number
        onRequestLog?: (entry: BatchRequestLog) => void
        authHeaders?: VertexBatchAuthHeaders
        headers?: Record<string, string>
        gatewayFetchImpl?: typeof fetch
        requestHeaders?: Record<string, string>
    } = {},
) {
    return new VertexGeminiBatchJob(
        CUSTOM_ID,
        JOB_NAME,
        TARGET,
        options.authHeaders ?? (async () => ({ Authorization: 'Bearer test' })),
        fetchImpl,
        {
            pollMs: options.pollMs,
            timeoutMs: options.timeoutMs,
            sleep: options.sleep ?? (async () => {}),
            now: options.now ?? (() => 0),
            onRequestLog: options.onRequestLog,
            submittedAt: 0,
            requestBody: JSON.stringify({ job: vertexBatchCreateBody(TARGET, CUSTOM_ID), input: { uri: gcsUri(BUCKET, INPUT_NAME), request: OK_REQUEST } }),
            requestHeaders: options.requestHeaders ?? { Authorization: 'Bearer test' },
            headers: options.headers,
            gatewayFetchImpl: options.gatewayFetchImpl,
        },
    )
}

function expectInvalidUri(uri: unknown): void {
    try {
        parseGcsUri(uri)
        throw new Error('expected throw')
    } catch (err) {
        expect(err).toBeInstanceOf(ModelPresetAdapterError)
        if (err instanceof ModelPresetAdapterError) {
            expect(err.kind).toBe('invalid-request')
            expect(err.retryable).toBe(false)
            expect(err.fallbackEligible).toBe(false)
        }
    }
}

function vertexPreset(authKind: 'google-service-account' | 'x-api-key' = 'google-service-account'): ModelPreset {
    return {
        id: 'preset-vertex',
        name: 'Vertex Gemini',
        profileSnapshot: {
            profileId: 'vertex-gemini-native:gemini-3-flash',
            profileVersion: 1,
            providerBaseId: 'vertex-gemini-native',
            providerBaseVersion: 8,
            adapterKind: 'google-gemini',
            auth: { kind: authKind, fields: ['serviceAccountJson'] },
            endpoint: { kind: 'vertex-gemini' },
            modelId: 'gemini-3.8-flash',
            schema: [],
            uiSchema: { groups: [], fields: [] },
            defaults: {},
        },
        userValues: {},
        createdAt: 0,
        updatedAt: 0,
    }
}

describe('GCS helpers', () => {
    test('parses valid gs:// URIs and normalizes the prefix', () => {
        expect(parseGcsUri('gs://my-bucket')).toEqual({ bucket: 'my-bucket', prefix: '' })
        expect(parseGcsUri('gs://my-bucket/prefix')).toEqual({ bucket: 'my-bucket', prefix: 'prefix' })
        expect(parseGcsUri('  gs://my-bucket//a///b/  ')).toEqual({ bucket: 'my-bucket', prefix: 'a/b' })
        expect(parseGcsUri('gs://my-bucket/a/b/')).toEqual({ bucket: 'my-bucket', prefix: 'a/b' })
        expect(parseGcsUri('gs://firm-streamer-514915-t7-risu-batch/risu-batch/spec-test')).toEqual({
            bucket: 'firm-streamer-514915-t7-risu-batch',
            prefix: 'risu-batch/spec-test',
        })
    })

    test('rejects invalid buckets, prefixes and non-strings', () => {
        for (const value of [
            undefined,
            null,
            42,
            '',
            's3://bucket/prefix',
            'https://bucket/prefix',
            'gs://ab',
            'gs://My-Bucket',
            'gs://-bucket',
            'gs://bucket/a?b',
            'gs://bucket/a#b',
            'gs://bucket/a[b]',
            'gs://bucket/a*b',
            'gs://bucket/a\u0000b',
            'gs://bucket/./x',
            'gs://bucket/a/../b',
            'gs://bucket/..',
        ]) {
            expectInvalidUri(value)
        }
    })

    test('joins paths without duplicate separators, skipping empties', () => {
        expect(joinGcsPath('a', 'b')).toBe('a/b')
        expect(joinGcsPath('a', '', 'b')).toBe('a/b')
        expect(joinGcsPath('/a/', '/b/')).toBe('a/b')
        expect(joinGcsPath()).toBe('')
    })

    test('formats object URIs', () => {
        expect(gcsUri('bucket', 'a/b')).toBe('gs://bucket/a/b')
        expect(gcsUri('bucket', '/a/b')).toBe('gs://bucket/a/b')
        expect(gcsUri('bucket', '')).toBe('gs://bucket')
    })

    test('rejects an invalid custom id in the constructor', () => {
        expect(() => new VertexGeminiBatchJob(
            '',
            JOB_NAME,
            TARGET,
            async () => ({}),
            (async () => new Response()) as typeof fetch,
        )).toThrow(ModelPresetAdapterError)
        expect(() => new VertexGeminiBatchJob(
            '../escape',
            JOB_NAME,
            TARGET,
            async () => ({}),
            (async () => new Response()) as typeof fetch,
        )).toThrow(ModelPresetAdapterError)
    })

    test('rejects an invalid job name in the constructor', () => {
        expect(() => new VertexGeminiBatchJob(
            CUSTOM_ID,
            'projects/1/locations/global/batchPredictionJobs/..',
            TARGET,
            async () => ({}),
            (async () => new Response()) as typeof fetch,
        )).toThrow(ModelPresetAdapterError)
        expect(() => new VertexGeminiBatchJob(
            CUSTOM_ID,
            'projects/1/locations/./batchPredictionJobs/job-1',
            TARGET,
            async () => ({}),
            (async () => new Response()) as typeof fetch,
        )).toThrow(ModelPresetAdapterError)
    })

    test('validates batch request ids', () => {
        expect(() => assertVertexBatchCustomId('ok-1796646857')).not.toThrow()
        expect(() => assertVertexBatchCustomId('A_b-1')).not.toThrow()
        for (const id of ['', 'a/b', 'a b', 'a:b', 'x'.repeat(101), 'é']) {
            expect(() => assertVertexBatchCustomId(id)).toThrow(ModelPresetAdapterError)
        }
    })
})

describe('batch request body', () => {
    test('strips cachedContent and model without mutating the prepared body', () => {
        const request = toVertexBatchRequest(BATCH_BODY)

        expect(request).toEqual(OK_REQUEST)
        expect(request).not.toHaveProperty('cachedContent')
        expect(request).not.toHaveProperty('model')
        expect(BATCH_BODY).toHaveProperty('cachedContent')
        expect(BATCH_BODY).toHaveProperty('model')
    })

    test('wraps the request in one JSONL input line and strips batch-only fields', () => {
        expect(vertexBatchInputLine({ a: 1 })).toBe('{"request":{"a":1}}\n')
        const line = JSON.parse(vertexBatchInputLine(BATCH_BODY)) as { request: Record<string, unknown> }
        expect(line.request).toEqual(OK_REQUEST)
        expect(line.request).not.toHaveProperty('model')
        expect(line.request).not.toHaveProperty('cachedContent')
    })

    test('builds the create body with the submitted input/output locations', () => {
        expect(vertexBatchCreateBody(TARGET, CUSTOM_ID)).toEqual({
            displayName: `risu-${CUSTOM_ID}`,
            model: 'publishers/google/models/gemini-3.8-flash',
            inputConfig: {
                instancesFormat: 'jsonl',
                gcsSource: { uris: [`gs://${BUCKET}/${OBJECT_BASE}/input.jsonl`] },
            },
            outputConfig: {
                predictionsFormat: 'jsonl',
                gcsDestination: { outputUriPrefix: `gs://${BUCKET}/${OBJECT_BASE}/output` },
            },
        })
    })
})

describe('createVertexBatchAuthHeaders', () => {
    test('resolves a fresh bearer token on every call', async () => {
        resolveAdapterCredential.mockResolvedValue({ apiKey: 'ya29.first' })
        const preset = vertexPreset()
        const credential = { apiKey: 'sa-json' }
        const headers = createVertexBatchAuthHeaders(preset, credential)

        expect(await headers()).toEqual({ Authorization: 'Bearer ya29.first' })
        expect(resolveAdapterCredential).toHaveBeenLastCalledWith({ preset, credential })

        resolveAdapterCredential.mockResolvedValue({ apiKey: 'ya29.second' })
        expect(await headers()).toEqual({ Authorization: 'Bearer ya29.second' })
    })

    test('rejects presets without google-service-account auth', async () => {
        const headers = createVertexBatchAuthHeaders(vertexPreset('x-api-key'), undefined)
        await expect(headers()).rejects.toMatchObject({ kind: 'auth', retryable: false })
        expect(resolveAdapterCredential).not.toHaveBeenCalled()
    })
})

describe('submitVertexGeminiBatchJob', () => {
    test('uploads the JSONL input and creates the job with the exact wire shape', async () => {
        const auth = tokenAuth()
        const logs: BatchRequestLog[] = []
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'risu-batch/...' })
            if (isCreateCall(call)) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
            throw new Error(`unexpected ${call.method} ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: auth.authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            now: () => 1_000,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return
        expect(submitted.job.id).toBe(CUSTOM_ID)
        expect(submitted.job.jobName).toBe(JOB_NAME)
        expect(submitted.job.provider).toBe('vertex-gemini')
        expect(submitted.job.kind).toBe('batch-prediction-job')
        expect(calls).toHaveLength(2)

        const upload = calls[0]
        const uploadUrl = new URL(upload.url)
        expect(upload.method).toBe('POST')
        expect(`${uploadUrl.origin}${uploadUrl.pathname}`).toBe(`https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o`)
        expect(uploadUrl.searchParams.get('uploadType')).toBe('media')
        expect(uploadUrl.searchParams.get('name')).toBe(INPUT_NAME)
        expect(uploadUrl.searchParams.get('ifGenerationMatch')).toBe('0')
        expect(upload.headers).toEqual({ Authorization: 'Bearer token-1', 'Content-Type': 'application/jsonl' })
        expect(upload.body?.endsWith('\n')).toBe(true)
        expect(JSON.parse(upload.body ?? '')).toEqual({ request: OK_REQUEST })

        const create = calls[1]
        expect(create.url).toBe(JOBS_URL)
        expect(create.method).toBe('POST')
        expect(create.headers).toEqual({ Authorization: 'Bearer token-2', 'Content-Type': 'application/json' })
        expect(JSON.parse(create.body ?? '')).toEqual({
            displayName: `risu-${CUSTOM_ID}`,
            model: 'publishers/google/models/gemini-3.8-flash',
            inputConfig: {
                instancesFormat: 'jsonl',
                gcsSource: { uris: [`gs://${BUCKET}/${OBJECT_BASE}/input.jsonl`] },
            },
            outputConfig: {
                predictionsFormat: 'jsonl',
                gcsDestination: { outputUriPrefix: `gs://${BUCKET}/${OBJECT_BASE}/output` },
            },
        })

        expect(logs).toHaveLength(1)
        const submitRow = logs[0]
        expect(submitRow).toMatchObject({
            phase: 'submit',
            url: JOBS_URL,
            method: 'POST',
            status: 200,
            success: true,
            aborted: false,
            startedAt: 1_000,
            durationMs: 0,
        })
        expect(submitRow.requestHeaders).toEqual({ Authorization: 'Bearer token-2', 'Content-Type': 'application/json' })
        expect(JSON.parse(submitRow.requestBody)).toEqual({
            job: vertexBatchCreateBody(TARGET, CUSTOM_ID),
            input: { uri: `gs://${BUCKET}/${INPUT_NAME}`, request: OK_REQUEST },
        })
        expect(JSON.parse(submitRow.responseBody ?? '')).toEqual({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
    })

    test('fails with the upload response and logs the upload URL', async () => {
        const logs: BatchRequestLog[] = []
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isUploadCall(call)) return textResponse('object exists', 412)
            throw new Error('create must not run')
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            now: () => 5_000,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: 'Vertex batch input upload failed (HTTP 412): object exists' })
        expect(calls).toHaveLength(1)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
            phase: 'submit',
            url: calls[0].url,
            method: 'POST',
            status: 412,
            success: false,
            aborted: false,
            responseBody: 'object exists',
            errorMessage: 'Vertex batch input upload failed (HTTP 412): object exists',
        })
        expect(logs[0].requestHeaders).toEqual({ Authorization: 'Bearer token-1', 'Content-Type': 'application/jsonl' })
        expect(logs[0].responseType).toBe('text/plain')
    })

    test('fails with the create response text', async () => {
        const logs: BatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return textResponse('permission denied', 403)
            throw new Error(`unexpected ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: 'permission denied' })
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ url: JOBS_URL, status: 403, success: false, responseBody: 'permission denied' })
        expect(logs[0].requestHeaders).toEqual({ Authorization: 'Bearer token-2', 'Content-Type': 'application/json' })
    })

    test('rejects a create response without a valid job name', async () => {
        const logs: BatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return jsonResponse({ name: 'batchPredictionJobs/123' })
            throw new Error(`unexpected ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: 'No valid job name returned from Vertex batch request' })
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
            url: JOBS_URL,
            status: 200,
            success: false,
            errorMessage: 'No valid job name returned from Vertex batch request',
        })
    })

    test.each([
        'projects/1/locations/./batchPredictionJobs/job-1',
        'projects/1/locations/../batchPredictionJobs/job-1',
        'projects/1/locations/global/batchPredictionJobs/..',
        'projects/1\\..\\..\\x/locations/global/batchPredictionJobs/job-1',
        'projects/1/locations/global/batchPredictionJobs/job%2f1',
        'projects/1/locations/global/batchPredictionJobs/job?x=1',
    ])('rejects an invalid job name returned by create: %s', async (name) => {
        const logs: BatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return jsonResponse({ name })
            throw new Error(`unexpected ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: 'No valid job name returned from Vertex batch request' })
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ success: false, errorMessage: 'No valid job name returned from Vertex batch request' })
    })

    test('accepts dots inside the job resource ids', async () => {
        const name = 'projects/p.1/locations/us-central1/batchPredictionJobs/job.1'
        const { fetchImpl } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return jsonResponse({ name })
            throw new Error(`unexpected ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
        })

        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return
        expect(submitted.job.jobName).toBe(name)
    })

    test('fails a non-string custom id without throwing and still logs the submit', async () => {
        const logs: BatchRequestLog[] = []
        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl: (async () => { throw new Error('must not run') }) as typeof fetch,
            customId: undefined as unknown as string,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: "Invalid Vertex batch request id 'undefined'" })
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ success: false, requestBody: '' })
    })

    test('fails with the HTTP status when the create error body is empty', async () => {
        const { fetchImpl } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return textResponse('', 502)
            throw new Error(`unexpected ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: tokenAuth().authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
        })

        expect(submitted).toEqual({ ok: false, error: 'HTTP 502' })
    })

    test('fails and logs when the auth token cannot be resolved', async () => {
        const logs: BatchRequestLog[] = []
        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: async () => { throw new ModelPresetAdapterError('auth', 'token endpoint down') },
            fetchImpl: (async () => { throw new Error('fetch must not run') }) as typeof fetch,
            customId: CUSTOM_ID,
            onRequestLog: (entry) => logs.push(entry),
        })

        expect(submitted).toEqual({ ok: false, error: 'token endpoint down' })
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ url: JOBS_URL, success: false, errorMessage: 'token endpoint down' })
        expect(logs[0].requestHeaders).toEqual({})
    })
})

describe('VertexGeminiBatchJob happy path', () => {
    test('polls, downloads the real ok predictions line, and logs text + usage', async () => {
        let clock = 1_000
        const sleeps: number[] = []
        let polls = 0
        const auth = tokenAuth()
        const logs: BatchRequestLog[] = []
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ name: 'ignored' })
            if (isCreateCall(call)) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
            if (isPollCall(call)) {
                polls += 1
                if (polls === 1) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
                if (polls === 2) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_RUNNING' })
                return jsonResponse(succeededJob())
            }
            if (isListCall(call)) {
                return jsonResponse({ items: [{ name: INPUT_NAME }, { name: PREDICTIONS_NAME }] })
            }
            if (isDownloadCall(call)) return textResponse(OK_LINE, 200, 'application/octet-stream')
            throw new Error(`unexpected ${call.method} ${call.url}`)
        })

        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: auth.authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
            now: () => clock,
            sleep: async (ms) => { sleeps.push(ms); clock += ms },
            onRequestLog: (entry) => logs.push(entry),
        })
        expect(submitted.ok).toBe(true)
        if (submitted.ok === false) return

        const statuses: string[] = []
        const result = await submitted.job.wait({ onStatus: (status) => statuses.push(status.state) })

        expect(result).toEqual({ type: 'success', result: 'batch ok' })
        expect(statuses).toEqual(['queued', 'running', 'succeeded'])
        expect(submitted.job.getStatus()).toEqual({ state: 'succeeded', message: 'Vertex batch completed' })
        // Poll schedule when pollMs is unset: both polls happen in the first 5 min.
        expect(sleeps).toEqual([5_000, 5_000])

        // Every call resolved its own token.
        const tokens = calls.map((call) => call.headers.Authorization)
        expect(tokens).toHaveLength(calls.length)
        expect(new Set(tokens).size).toBe(calls.length)
        expect(tokens.every((token) => typeof token === 'string' && token.startsWith('Bearer token-'))).toBe(true)

        expect(logs.map((entry) => entry.phase)).toEqual(['submit', 'result'])
        const resultRow = logs[1]
        expect(resultRow).toMatchObject({
            phase: 'result',
            url: downloadUrl(PREDICTIONS_NAME),
            method: 'GET',
            status: 200,
            success: true,
            aborted: false,
            startedAt: 1_000,
            responseBody: OK_LINE,
            responseType: 'application/octet-stream',
            usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
        })
        expect(resultRow.durationMs).toBe(clock - 1_000)
        expect(JSON.parse(resultRow.requestBody)).toEqual(JSON.parse(logs[0].requestBody))
        expect(resultRow.requestHeaders).toEqual({ Authorization: `Bearer ${auth.tokens.at(-1)}` })

        // A repeated wait must not produce a second result row.
        await submitted.job.wait()
        expect(logs).toHaveLength(2)
    })

    test('polls at a constant interval regardless of elapsed time', async () => {
        expect(VERTEX_BATCH_POLL_MS).toBe(5_000)
        // No growing backoff: 5 s at submit, 30 min in, and 31 h in.
        expect(vertexBatchPollDelayMs(0)).toBe(VERTEX_BATCH_POLL_MS)
        expect(vertexBatchPollDelayMs(300_000)).toBe(VERTEX_BATCH_POLL_MS)
        expect(vertexBatchPollDelayMs(1_800_000)).toBe(VERTEX_BATCH_POLL_MS)
        expect(vertexBatchPollDelayMs(31 * 60 * 60 * 1000)).toBe(VERTEX_BATCH_POLL_MS)

        for (const jump of [300_000, 1_800_000]) {
            let clock = 0
            const sleeps: number[] = []
            let polls = 0
            const { fetchImpl } = captureFetch((call) => {
                if (isPollCall(call)) {
                    polls += 1
                    return jsonResponse(polls < 3 ? { state: 'JOB_STATE_RUNNING' } : succeededJob())
                }
                if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
                if (isDownloadCall(call)) return textResponse(OK_LINE)
                throw new Error(`unexpected ${call.url}`)
            })
            const job = makeJob(fetchImpl, {
                now: () => clock,
                sleep: async (ms) => {
                    sleeps.push(ms)
                    clock += sleeps.length === 1 ? jump : ms
                },
            })

            expect((await job.wait()).type).toBe('success')
            expect(sleeps).toEqual([VERTEX_BATCH_POLL_MS, VERTEX_BATCH_POLL_MS])
        }
    })
})

describe('VertexGeminiBatchJob output parsing', () => {
    function jobWithPredictions(line: string, logs?: BatchRequestLog[], job: Record<string, unknown> = succeededJob()) {
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                return jsonResponse(polls === 1 ? { state: 'JOB_STATE_RUNNING' } : job)
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: INPUT_NAME }, { name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(line, 200, 'application/octet-stream')
            throw new Error(`unexpected ${call.url}`)
        })
        return makeJob(fetchImpl, { onRequestLog: logs ? (entry) => logs.push(entry) : undefined })
    }

    test('keeps the thoughtSignature provider echo for tool follow-ups', async () => {
        const job = jobWithPredictions(OK_LINE)

        const result = await job.waitForResponse()

        expect(result.type).toBe('success')
        if (result.type !== 'success') return
        expect(result.response.text).toBe('batch ok')
        const echo = result.response.providerEcho as Array<Record<string, unknown>>
        expect(echo[0].thoughtSignature).toMatch(/^AY89a1\//)
        expect(result.response.usage).toMatchObject({ promptTokens: 10, completionTokens: 2, totalTokens: 12 })
    })

    test('reports a row-level failure from the real rowfail line with its code', async () => {
        const logs: BatchRequestLog[] = []
        const job = jobWithPredictions(ROWFAIL_LINE, logs, JSON.parse(ROWFAIL_JOB) as Record<string, unknown>)

        const result = await job.wait()

        expect(result.type).toBe('fail')
        if (result.type !== 'fail') return
        expect(result.result).toBe('Vertex batch request failed: Please use a valid role: user, model. (code 3)')
        expect(result.result.endsWith(' (code 3)')).toBe(true)
        expect(job.getStatus().state).toBe('failed')
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
            url: downloadUrl(PREDICTIONS_NAME),
            status: 200,
            success: false,
            responseBody: ROWFAIL_LINE,
            errorMessage: result.result,
        })
    })

    test('fails with the adapter message when the prompt was blocked', async () => {
        const line = `${JSON.stringify({ status: '', response: { promptFeedback: { blockReason: 'SAFETY' } } })}\n`
        const job = jobWithPredictions(line)

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Gemini blocked the prompt: SAFETY' })
    })

    test('an empty row error string becomes a generic row failure', async () => {
        const line = `${JSON.stringify({ status: '', error: '', response: {} })}\n`
        const job = jobWithPredictions(line)

        expect(await job.wait()).toEqual({ type: 'fail', result: 'Vertex batch request failed' })
    })

    test('supports status/error objects and skips non-decisive lines', async () => {
        const line = [
            'not json',
            'null',
            JSON.stringify({ status: '' }),
            JSON.stringify({ what: 'ever' }),
            '',
            JSON.stringify({
                status: { code: 7, message: 'object row failure' },
                response: {},
            }),
        ].join('\n') + '\n'
        const job = jobWithPredictions(line)

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'object row failure' })
    })
})

describe('VertexGeminiBatchJob terminal states', () => {
    function jobForPoll(
        response: () => Response,
        list: () => Response = () => jsonResponse({ items: [] }),
        options: { onRequestLog?: (entry: BatchRequestLog) => void } = {},
        download: () => Response = () => textResponse(OK_LINE),
    ) {
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) return response()
            if (isListCall(call)) return list()
            if (isDownloadCall(call)) return download()
            throw new Error(`unexpected ${call.method} ${call.url}`)
        })
        return { job: makeJob(fetchImpl, options), calls }
    }

    test('FAILED without output uses the job error and keeps the job JSON as the final response', async () => {
        const failure = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_FAILED', error: { code: 5, message: 'job blew up' } })
        const logs: BatchRequestLog[] = []
        const { job, calls } = jobForPoll(
            () => textResponse(failure, 200, 'application/json'),
            undefined,
            { onRequestLog: (entry) => logs.push(entry) },
        )

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'job blew up' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'job blew up' })
        expect(calls.some(isListCall)).toBe(true)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({ url: STATUS_URL, status: 200, success: false, responseBody: failure })
    })

    test('FAILED keeps the job JSON when the output list is forbidden', async () => {
        const failure = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_FAILED', error: { code: 5, message: 'job blew up' } })
        const logs: BatchRequestLog[] = []
        const { job } = jobForPoll(
            () => textResponse(failure, 200, 'application/json'),
            () => textResponse('denied', 403),
            { onRequestLog: (entry) => logs.push(entry) },
        )

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'job blew up' })
        expect(logs[0]).toMatchObject({ url: STATUS_URL, status: 200, responseBody: failure })
    })

    test('FAILED probes the output at most once and restores the poll response and headers', async () => {
        const failure = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_FAILED', error: { code: 5, message: 'job blew up' } })
        const logs: BatchRequestLog[] = []
        const auth = tokenAuth()
        let clock = 0
        let listCalls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return textResponse(failure, 200, 'application/json')
            if (isListCall(call)) {
                listCalls += 1
                return textResponse('busy', 503)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            authHeaders: auth.authHeaders,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
            onRequestLog: (entry) => logs.push(entry),
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'job blew up' })
        expect(listCalls).toBe(1)
        // No transient sleep was entered for the best-effort probe.
        expect(clock).toBe(0)
        expect(logs[0]).toMatchObject({
            url: STATUS_URL,
            status: 200,
            responseBody: failure,
            // The probe's newer token did not replace the poll's headers.
            requestHeaders: { Authorization: 'Bearer token-1' },
        })
    })

    test('FAILED is overridden by a row-level failure line', async () => {
        const failure = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_FAILED', error: { code: 5, message: 'job blew up' } })
        const logs: BatchRequestLog[] = []
        const { job } = jobForPoll(
            () => textResponse(failure, 200, 'application/json'),
            () => jsonResponse({ items: [{ name: PREDICTIONS_NAME }] }),
            { onRequestLog: (entry) => logs.push(entry) },
            () => textResponse(ROWFAIL_LINE),
        )

        const result = await job.wait()

        expect(result.type).toBe('fail')
        if (result.type !== 'fail') return
        expect(result.result).toMatch(/^Vertex batch request failed: Please use a valid role/)
        expect(logs[0]).toMatchObject({ url: downloadUrl(PREDICTIONS_NAME), responseBody: ROWFAIL_LINE })
    })

    test('EXPIRED includes the error message', async () => {
        const expired = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_EXPIRED', error: { code: 4, message: 'queue time exceeded' } })
        const { job } = jobForPoll(() => textResponse(expired, 200, 'application/json'))

        expect(await job.wait()).toEqual({ type: 'fail', result: 'Vertex batch expired: queue time exceeded' })
        expect(job.getStatus()).toEqual({ state: 'expired', message: 'Vertex batch expired: queue time exceeded' })
    })

    test('EXPIRED without an error message stays plain', async () => {
        const expired = JSON.stringify({ name: JOB_NAME, state: 'JOB_STATE_EXPIRED' })
        const { job } = jobForPoll(() => textResponse(expired, 200, 'application/json'))

        expect(await job.wait()).toEqual({ type: 'fail', result: 'Vertex batch expired' })
    })

    test('CANCELLED resolves canceled using the real cancel job shape', async () => {
        const logs: BatchRequestLog[] = []
        const { job } = jobForPoll(
            () => textResponse(CANCEL_JOB, 200, 'application/json'),
            undefined,
            { onRequestLog: (entry) => logs.push(entry) },
        )

        const result = await job.wait()

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(job.getStatus()).toEqual({ state: 'canceled', message: 'Vertex batch canceled' })
        expect(logs[0]).toMatchObject({ aborted: true, success: false, url: STATUS_URL, responseBody: CANCEL_JOB })
    })
})

describe('output directory guard', () => {
    test.each([
        ['another bucket', `gs://other-bucket/${OBJECT_BASE}/output/prediction-model-x`],
        ['outside the submitted folder', `gs://${BUCKET}/risu-batch/spec-test/other-request/output/prediction-model-x`],
        ['another bucket and folder', 'gs://other-bucket/somewhere/else'],
    ])('ignores gcsOutputDirectory in %s', async (_case, directory) => {
        let polls = 0
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                return jsonResponse(succeededJob({ outputInfo: { gcsOutputDirectory: directory } }))
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(polls).toBe(1)
        const list = calls.find(isListCall)
        expect(list).toBeDefined()
        expect(new URL(list!.url).searchParams.get('prefix')).toBe(`${OBJECT_BASE}/output/`)
    })
})

describe('transient errors', () => {
    test.each([
        ['network throw', () => { throw new Error('network down') }],
        ['503', () => textResponse('unavailable', 503)],
        ['429', () => textResponse('slow down', 429)],
        ['401', () => textResponse('token expired', 401)],
    ])('recovers from a transient poll failure: %s', async (_case, failure) => {
        let clock = 0
        let polls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                if (polls === 1) return failure()
                return jsonResponse(succeededJob())
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { now: () => clock, sleep: async (ms) => { clock += ms } })

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(polls).toBe(2)
    })

    test('recovers when authHeaders throws once', async () => {
        let clock = 0
        let authCalls = 0
        const authHeaders: VertexBatchAuthHeaders = async () => {
            authCalls += 1
            if (authCalls === 1) throw new ModelPresetAdapterError('auth', 'token endpoint down')
            return { Authorization: `Bearer t${authCalls}` }
        }
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { authHeaders, now: () => clock, sleep: async (ms) => { clock += ms } })

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(authCalls).toBeGreaterThanOrEqual(2)
    })

    test('fails only after the 10-minute window without a successful call', async () => {
        let clock = 0
        let polls = 0
        const { fetchImpl } = captureFetch(() => {
            polls += 1
            throw new Error('offline')
        })
        const job = makeJob(fetchImpl, { now: () => clock, sleep: async (ms) => { clock += ms } })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'offline' })
        expect(polls).toBeGreaterThan(30)
        expect(clock).toBeGreaterThanOrEqual(VERTEX_BATCH_TRANSIENT_FAILURE_WINDOW_MS)
        expect(job.getStatus().state).toBe('failed')
    })

    test('a 403 poll fails immediately with the response text', async () => {
        let polls = 0
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                return textResponse('forbidden', 403)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { onRequestLog: undefined })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'forbidden' })
        expect(polls).toBe(1)
        expect(calls).toHaveLength(1)
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'forbidden' })
    })

    test('recovers from transient list and download failures', async () => {
        let clock = 0
        let listCalls = 0
        let downloadCalls = 0
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                listCalls += 1
                return listCalls === 1 ? textResponse('unavailable', 503) : jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            }
            if (isDownloadCall(call)) {
                downloadCalls += 1
                return downloadCalls === 1 ? textResponse('unavailable', 503) : textResponse(OK_LINE)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { now: () => clock, sleep: async (ms) => { clock += ms } })

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(listCalls).toBe(2)
        expect(downloadCalls).toBe(2)
    })

    test('a mid-body abort on a 200 poll switches to the cancel path', async () => {
        let clock = 0
        let polls = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) {
                polls += 1
                return polls === 1
                    ? bodyReadFailureResponse(abortError())
                    : jsonResponse(JSON.parse(CANCEL_JOB) as Record<string, unknown>)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: 10_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(polls).toBe(2)
        expect(calls.filter(isCancelCall)).toHaveLength(1)
    })

    test('a mid-body reset on a predictions download is retried transiently', async () => {
        let clock = 0
        let downloads = 0
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) {
                downloads += 1
                return downloads === 1
                    ? bodyReadFailureResponse(new Error('stream reset'))
                    : textResponse(OK_LINE)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(downloads).toBe(2)
        expect(clock).toBeGreaterThan(0)
    })

    test('an empty non-OK body falls back to the HTTP status', async () => {
        const logs: BatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return textResponse('', 403)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'HTTP 403' })
        expect(logs[0]).toMatchObject({ success: false, errorMessage: 'HTTP 403', status: 403, responseBody: '' })
    })

    test('fails a non-object poll body immediately', async () => {
        const { fetchImpl } = captureFetch(() => textResponse('[1,2,3]', 200, 'application/json'))
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'fail', result: 'Invalid Vertex batch job response' })
    })
})

describe('cancel', () => {
    test('sends one cancel for concurrent calls and resolves CANCELLED as canceled', async () => {
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse(JSON.parse(CANCEL_JOB))
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        await Promise.all([job.cancel(), job.cancel()])

        expect(calls.filter(isCancelCall)).toHaveLength(1)
        expect(job.getStatus()).toEqual({ state: 'cancel-requested', message: 'Vertex batch cancelling' })
        expect(await job.wait()).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
    })

    test('an abort requests cancellation and still resolves the provider state', async () => {
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse(JSON.parse(CANCEL_JOB))
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait({ signal: controller.signal })).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(calls.filter(isCancelCall)).toHaveLength(1)
        // The poll is not aborted once cancel delivery took over.
        expect(calls.find(isPollCall)?.signal).toBeNull()
    })

    test('retries a failed cancel delivery on the next poll tick', async () => {
        let cancelCalls = 0
        let polls = 0
        const statuses: string[] = []
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) {
                cancelCalls += 1
                return cancelCalls === 1 ? textResponse('try later', 503) : jsonResponse({})
            }
            if (isPollCall(call)) {
                polls += 1
                return polls === 1 ? jsonResponse({ state: 'JOB_STATE_RUNNING' }) : jsonResponse(JSON.parse(CANCEL_JOB))
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        const result = await job.wait({
            signal: controller.signal,
            onStatus: (status) => statuses.push(status.state),
        })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(cancelCalls).toBe(2)
        // The pre-aborted signal publishes cancel-requested to onStatus…
        expect(statuses[0]).toBe('cancel-requested')
        // …and does not fire a second :cancel back-to-back: the retry waits for
        // the poll in between (spec §1.5: retried on its next tick).
        const sequence = calls.map((call) => isCancelCall(call) ? 'cancel' : isPollCall(call) ? 'poll' : 'other')
        expect(sequence.slice(0, 3)).toEqual(['cancel', 'poll', 'cancel'])
    })

    test('resolves canceled when the cancel grace expires', async () => {
        let clock = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse({ state: 'JOB_STATE_RUNNING' })
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: 30_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(clock).toBeGreaterThanOrEqual(VERTEX_BATCH_CANCEL_GRACE_MS)
        expect(job.getStatus()).toEqual({ state: 'canceled', message: 'Vertex batch canceled' })
    })

    test('an aborted job that is also offline resolves canceled after the grace', async () => {
        let clock = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch(() => {
            throw new TypeError('network down')
        })
        const job = makeJob(fetchImpl, {
            pollMs: 10_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        // Bounded by the cancel grace, not the 10-minute transient window or
        // the multi-day job timeout.
        expect(clock).toBeGreaterThanOrEqual(VERTEX_BATCH_CANCEL_GRACE_MS)
        expect(clock).toBeLessThan(VERTEX_BATCH_CANCEL_GRACE_MS + 60_000)
        // The cancel delivery kept being retried while offline, but only after
        // a retry sleep — never twice back-to-back in the same tick.
        expect(calls.filter(isCancelCall).length).toBeGreaterThan(1)
        const kinds = calls.map((call) => isCancelCall(call) ? 'cancel' : isPollCall(call) ? 'poll' : 'other')
        expect(kinds.some((kind, index) => kind === 'cancel' && kinds[index + 1] === 'cancel')).toBe(false)
    })

    test('cancel grace expiry during an output download resolves canceled', async () => {
        let clock = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse('busy', 503)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: 30_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(job.getStatus()).toEqual({ state: 'canceled', message: 'Vertex batch canceled' })
    })

    test('timeout during an output download fails as timed out, not canceled', async () => {
        let clock = 0
        const logs: BatchRequestLog[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse('busy', 503)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            timeoutMs: 100,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
            onRequestLog: (entry) => logs.push(entry),
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Vertex batch request timed out' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Vertex batch request timed out' })
        expect(logs[0]).toMatchObject({
            aborted: false,
            success: false,
            errorMessage: 'Vertex batch request timed out',
        })
    })

    test('a job that succeeds after cancel still returns its output', async () => {
        let polls = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl } = captureFetch((call) => {
            if (isCancelCall(call)) return textResponse('', 404)
            if (isPollCall(call)) {
                polls += 1
                return polls === 1 ? jsonResponse({ state: 'JOB_STATE_RUNNING' }) : jsonResponse(succeededJob())
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait({ signal: controller.signal })).toEqual({ type: 'success', result: 'batch ok' })
    })

    test('timeout fails, asks the provider to cancel, and is not logged as aborted', async () => {
        let clock = 0
        const auth = tokenAuth()
        const logs: BatchRequestLog[] = []
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse({ state: 'JOB_STATE_RUNNING' })
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            timeoutMs: 100,
            now: () => clock,
            authHeaders: auth.authHeaders,
            onRequestLog: (entry) => logs.push(entry),
        })

        clock = 101
        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Vertex batch request timed out' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Vertex batch request timed out' })
        expect(calls.filter(isCancelCall)).toHaveLength(1)
        // The best-effort timeout cancel must not touch the cancel state or the
        // last poll headers, and must not mark the result row aborted.
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
            aborted: false,
            success: false,
            errorMessage: 'Vertex batch request timed out',
            requestHeaders: { Authorization: 'Bearer test' },
        })
        expect(DEFAULT_VERTEX_BATCH_TIMEOUT_MS).toBe(96 * 60 * 60 * 1000 + 10 * 60 * 1000)
    })

    test('timeout bails a transient retry loop instead of failing with the last error', async () => {
        let clock = 0
        const { fetchImpl, calls } = captureFetch(() => {
            throw new Error('offline')
        })
        const job = makeJob(fetchImpl, {
            timeoutMs: 100,
            pollMs: 60_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'Vertex batch request timed out' })
        // One failed poll, then the timeout path (no 10-minute retry, one
        // best-effort :cancel).
        expect(calls.filter(isPollCall)).toHaveLength(1)
        expect(calls.filter(isCancelCall)).toHaveLength(1)
        expect(clock).toBeGreaterThanOrEqual(60_000)
    })

    test('a throwing onStatus callback cannot block :cancel delivery', async () => {
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse(JSON.parse(CANCEL_JOB) as Record<string, unknown>)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        const result = await job.wait({
            signal: controller.signal,
            onStatus: () => { throw new Error('toast down') },
        })

        expect(result).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(calls.filter(isCancelCall)).toHaveLength(1)
    })

    test('timeout after a delivered cancel does not send another :cancel', async () => {
        let clock = 0
        const controller = new AbortController()
        controller.abort()
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) return jsonResponse({ state: 'JOB_STATE_RUNNING' })
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            timeoutMs: 100,
            pollMs: 60_000,
            now: () => clock,
            sleep: async (ms) => { clock += ms },
        })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'fail', result: 'Vertex batch request timed out' })
        expect(job.getStatus()).toEqual({ state: 'failed', message: 'Vertex batch request timed out' })
        expect(calls.filter(isCancelCall)).toHaveLength(1)
    })

    test('cancel is a no-op after a terminal outcome', async () => {
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        await job.cancel()

        expect(calls.filter(isCancelCall)).toHaveLength(0)
        expect(job.getStatus()).toEqual({ state: 'succeeded', message: 'Vertex batch completed' })
    })

    test('an abort during the output read of a terminal job does not cancel or regress status', async () => {
        const controller = new AbortController()
        const logs: BatchRequestLog[] = []
        let aborted = false
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                if (!aborted) {
                    aborted = true
                    controller.abort()
                }
                return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            }
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            if (isCancelCall(call)) return jsonResponse({})
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })

        const result = await job.wait({ signal: controller.signal })

        expect(result).toEqual({ type: 'success', result: 'batch ok' })
        expect(calls.filter(isCancelCall)).toHaveLength(0)
        expect(job.getStatus()).toEqual({ state: 'succeeded', message: 'Vertex batch completed' })
        // The abort did not overwrite the last GCS headers with :cancel's.
        expect(logs[0].requestHeaders).toEqual({ Authorization: 'Bearer test' })
    })

    test('a poll sleep wakes early when the caller aborts', async () => {
        const controller = new AbortController()
        let polls = 0
        let sleepStarted: () => void = () => {}
        const started = new Promise<void>((resolve) => { sleepStarted = resolve })
        const { fetchImpl } = captureFetch((call) => {
            if (isCancelCall(call)) return jsonResponse({})
            if (isPollCall(call)) {
                polls += 1
                return polls === 1
                    ? jsonResponse({ state: 'JOB_STATE_RUNNING' })
                    : jsonResponse(JSON.parse(CANCEL_JOB) as Record<string, unknown>)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, {
            pollMs: 60_000,
            sleep: () => {
                sleepStarted()
                return new Promise<void>(() => {})
            },
        })

        const waiting = job.wait({ signal: controller.signal })
        await started
        controller.abort()

        expect(await waiting).toEqual({ type: 'canceled', result: 'Vertex batch canceled' })
        expect(polls).toBe(2)
    })
})

describe('reading the output listing', () => {
    test('follows nextPageToken, treats missing items as empty, and reports no result', async () => {
        const logs: BatchRequestLog[] = []
        let listCalls = 0
        const { fetchImpl, calls } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                listCalls += 1
                return listCalls === 1
                    ? jsonResponse({ items: [{ name: INPUT_NAME }], nextPageToken: 'page-2' })
                    : jsonResponse({ nextPageToken: '' })
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { onRequestLog: (entry) => logs.push(entry) })

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: 'No Vertex batch result found' })
        expect(listCalls).toBe(2)
        const lists = calls.filter(isListCall)
        expect(new URL(lists[0].url).searchParams.get('prefix')).toBe(`${OBJECT_BASE}/output/prediction-model-2026-12-07T12:34:23.208443Z/`)
        expect(new URL(lists[0].url).searchParams.get('pageToken')).toBeNull()
        expect(new URL(lists[1].url).searchParams.get('pageToken')).toBe('page-2')
        expect(logs[0]).toMatchObject({ url: lists[1].url, status: 200, responseBody: '{"nextPageToken":""}' })
    })

    test('preserves internal double slashes in gcsOutputDirectory', async () => {
        const directory = `${OBJECT_BASE}/output//prediction-model-x`
        let listedPrefix: string | null = null
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) {
                return jsonResponse(succeededJob({
                    outputInfo: { gcsOutputDirectory: `gs://${BUCKET}/${directory}/` },
                }))
            }
            if (isListCall(call)) {
                listedPrefix = new URL(call.url).searchParams.get('prefix')
                return jsonResponse({ items: [{ name: `${directory}/predictions.jsonl` }] })
            }
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        // Only the single trailing '/' is stripped; the internal '//' is a
        // distinct GCS key prefix and must survive.
        expect(listedPrefix).toBe(`${directory}/`)
    })

    test('ignores listed objects outside the requested directory', async () => {
        const downloaded: string[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                return jsonResponse({
                    items: [
                        { name: 'risu-batch/spec-test/other-request/output/predictions.jsonl' },
                        { name: PREDICTIONS_NAME },
                    ],
                })
            }
            if (isDownloadCall(call)) {
                downloaded.push(decodeURIComponent(new URL(call.url).pathname.split('/o/')[1]))
                return textResponse(OK_LINE)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(downloaded).toEqual([PREDICTIONS_NAME])
    })

    test.each([
        ['an empty body', '', 'Invalid Cloud Storage list response'],
        ['a primitive', JSON.stringify('ok'), JSON.stringify('ok')],
        ['an array', JSON.stringify([]), JSON.stringify([])],
        ['null', 'null', 'null'],
    ])('fails when a 200 list response has %s', async (_case, body, expected) => {
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return textResponse(body, 200, 'application/json')
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        const result = await job.wait()

        expect(result).toEqual({ type: 'fail', result: expected })
        expect(job.getStatus().state).toBe('failed')
    })

    test('downloads predictions found on a later page, default file first', async () => {
        let listCalls = 0
        const downloaded: string[] = []
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) {
                listCalls += 1
                return listCalls === 1
                    ? jsonResponse({ items: [{ name: INPUT_NAME }], nextPageToken: 'page-2' })
                    : jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            }
            if (isDownloadCall(call)) {
                downloaded.push(decodeURIComponent(new URL(call.url).pathname.split('/o/')[1]))
                return textResponse(OK_LINE)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl)

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(downloaded).toEqual([PREDICTIONS_NAME])
    })
})

describe('previewVertexGeminiBatchRequest', () => {
    test('renders the create body and input line without any network call', () => {
        const prepared = {
            method: 'POST' as const,
            url: `${CHAT_URL}:generateContent`,
            headers: {
                'Content-Type': 'application/json',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'batch',
                Authorization: 'Bearer preview-token',
            },
            body: BATCH_BODY,
        }

        const preview = previewVertexGeminiBatchRequest(prepared, TARGET)

        expect(preview.url).toBe(JOBS_URL)
        expect(preview.body).toEqual(vertexBatchCreateBody(TARGET, 'preview'))
        expect(preview.headers).toEqual({ Authorization: '[REDACTED]', 'Content-Type': 'application/json' })
        expect(Object.keys(preview.headers).sort()).toEqual(['Authorization', 'Content-Type'])
        expect(preview.input.uri).toBe(`gs://${BUCKET}/risu-batch/spec-test/preview/input.jsonl`)
        expect(preview.input.line.request).toEqual(OK_REQUEST)
        expect(preview.input.line.request).not.toHaveProperty('cachedContent')
        expect(preview.input.line.request).not.toHaveProperty('model')
    })

    test('copies a lower-case authorization header and validates the custom id', () => {
        const prepared = {
            method: 'POST' as const,
            url: CHAT_URL,
            headers: { authorization: 'Bearer lower', 'Content-Type': 'application/json' },
            body: OK_REQUEST,
        }
        const preview = previewVertexGeminiBatchRequest(prepared, TARGET, 'custom_1')
        expect(preview.headers).toEqual({ Authorization: '[REDACTED]', 'Content-Type': 'application/json' })
        expect(preview.input.uri).toBe(`gs://${BUCKET}/risu-batch/spec-test/custom_1/input.jsonl`)
        expect(() => previewVertexGeminiBatchRequest(prepared, TARGET, '../escape')).toThrow(ModelPresetAdapterError)
    })
})

describe('rejected tokens and gRPC OK row status', () => {
    test('a 401 invalidates the cached token before the retry', async () => {
        let clock = 0
        let polls = 0
        const order: string[] = []
        const authHeaders: VertexBatchAuthHeaders = Object.assign(
            async () => {
                order.push('token')
                return { Authorization: 'Bearer t' }
            },
            { invalidate: vi.fn(() => { order.push('invalidate') }) },
        )
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                if (polls === 1) return textResponse('token expired', 401)
                return jsonResponse(succeededJob())
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { authHeaders, now: () => clock, sleep: async (ms) => { clock += ms } })

        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(authHeaders.invalidate).toHaveBeenCalledTimes(1)
        expect(order.slice(0, 3)).toEqual(['token', 'invalidate', 'token'])
    })

    test.each([
        ['upload', (call: CapturedCall) => isUploadCall(call)],
        ['create', (call: CapturedCall) => isCreateCall(call)],
    ])('a 401 on submit (%s) invalidates the cached token', async (_case, rejects) => {
        const invalidate = vi.fn()
        const authHeaders: VertexBatchAuthHeaders = Object.assign(async () => ({ Authorization: 'Bearer t' }), { invalidate })
        const { fetchImpl } = captureFetch((call) => {
            if (rejects(call)) return textResponse('token revoked', 401)
            if (isUploadCall(call)) return jsonResponse({ name: 'ok' })
            if (isCreateCall(call)) return jsonResponse({ name: JOB_NAME, state: 'JOB_STATE_PENDING' })
            throw new Error(`unexpected ${call.url}`)
        })
        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders,
            fetchImpl,
            customId: CUSTOM_ID,
        })
        expect(submitted.ok).toBe(false)
        expect(invalidate).toHaveBeenCalledTimes(1)
    })

    test('a 401 on the predictions download invalidates the cached token', async () => {
        let clock = 0
        let downloads = 0
        const invalidate = vi.fn()
        const authHeaders: VertexBatchAuthHeaders = Object.assign(async () => ({ Authorization: 'Bearer t' }), { invalidate })
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) {
                downloads += 1
                return downloads === 1 ? textResponse('expired', 401) : textResponse(OK_LINE)
            }
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { authHeaders, now: () => clock, sleep: async (ms) => { clock += ms } })
        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(invalidate).toHaveBeenCalledTimes(1)
    })

    test('a non-401 failure keeps the cached token', async () => {
        let clock = 0
        let polls = 0
        const invalidate = vi.fn()
        const authHeaders: VertexBatchAuthHeaders = Object.assign(async () => ({ Authorization: 'Bearer t' }), { invalidate })
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) {
                polls += 1
                if (polls === 1) return textResponse('unavailable', 503)
                return jsonResponse(succeededJob())
            }
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected ${call.url}`)
        })
        const job = makeJob(fetchImpl, { authHeaders, now: () => clock, sleep: async (ms) => { clock += ms } })
        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
        expect(invalidate).not.toHaveBeenCalled()
    })

    test('createVertexBatchAuthHeaders().invalidate clears the default token cache', async () => {
        const cacheModule = await import('src/ts/preset/adapter/googleServiceAccount/cache')
        const clear = vi.spyOn(cacheModule.getDefaultServiceAccountTokenCache(), 'clear')
        try {
            const headers = createVertexBatchAuthHeaders(vertexPreset(), { apiKey: 'sa-json' })
            headers.invalidate?.()
            expect(clear).toHaveBeenCalledTimes(1)
        } finally {
            clear.mockRestore()
        }
    })

    function lineWithStatus(status: unknown): string {
        return JSON.stringify({ ...(JSON.parse(OK_LINE) as Record<string, unknown>), status })
    }

    test.each([
        ['{"code":0}'],
        ['{"code":0,"message":""}'],
        ['{}'],
    ])('a JSON-string status %s is gRPC OK, not a row failure', async (status) => {
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(lineWithStatus(status))
            throw new Error(`unexpected ${call.url}`)
        })
        expect(await makeJob(fetchImpl).wait()).toEqual({ type: 'success', result: 'batch ok' })
    })

    test.each([
        ['{"code":3}', '{"code":3}'],
        ['{"code":"INVALID_ARGUMENT"}', '{"code":"INVALID_ARGUMENT"}'],
        ['{"details":["quota"]}', '{"details":["quota"]}'],
        ['{"code":0,"message":"odd"}', 'Vertex batch request failed: odd (code 0)'],
        ['not json', 'not json'],
    ])('a JSON-string status %s is still a row failure', async (status, message) => {
        const { fetchImpl } = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(lineWithStatus(status))
            throw new Error(`unexpected ${call.url}`)
        })
        expect(await makeJob(fetchImpl).wait()).toEqual({ type: 'fail', result: message })
    })
})

describe('custom gateway headers', () => {
    test('submit sends custom headers on create/cancel only, never to the GCS upload', async () => {
        const gateway = captureFetch((call) => {
            if (isCreateCall(call)) return jsonResponse({ name: JOB_NAME })
            if (isCancelCall(call)) return jsonResponse({})
            throw new Error(`unexpected gateway ${call.url}`)
        })
        const gcs = captureFetch((call) => {
            if (isUploadCall(call)) return jsonResponse({ ok: true })
            throw new Error(`unexpected GCS ${call.url}`)
        })
        const submitted = await submitVertexGeminiBatchJob({
            body: BATCH_BODY,
            target: TARGET,
            authHeaders: async () => ({ Authorization: 'Bearer token' }),
            fetchImpl: gcs.fetchImpl,
            gatewayFetchImpl: gateway.fetchImpl,
            customId: CUSTOM_ID,
            headers: { 'X-My-Proxy-Option': 'SUPERSECRET' },
        })
        expect('error' in submitted).toBe(false)
        if ('error' in submitted) return
        expect(gateway.calls.find(isCreateCall)?.headers).toMatchObject({ 'X-My-Proxy-Option': 'SUPERSECRET' })
        expect(gcs.calls.find(isUploadCall)?.headers).not.toHaveProperty('X-My-Proxy-Option')
        expect(JSON.stringify(gcs.calls)).not.toContain('SUPERSECRET')
        await submitted.job.cancel()
        expect(gateway.calls.find(isCancelCall)?.headers).toMatchObject({ 'X-My-Proxy-Option': 'SUPERSECRET' })
    })

    test('poll sends custom headers, redacts echoed values in response/error/log, and keeps logs clean', async () => {
        const logs: BatchRequestLog[] = []
        const gateway = captureFetch((call) => {
            if (isPollCall(call)) return textResponse('provider saw SUPERSECRET', 400)
            throw new Error(`unexpected gateway ${call.url}`)
        })
        const gcs = captureFetch(() => {
            throw new Error('GCS must not be contacted for a failed poll')
        })
        const job = makeJob(gcs.fetchImpl, {
            headers: { 'X-My-Proxy-Option': 'SUPERSECRET' },
            gatewayFetchImpl: gateway.fetchImpl,
            onRequestLog: (entry) => logs.push(entry),
        })
        const result = await job.wait()
        expect(result.type).toBe('fail')
        if (result.type !== 'fail') return
        expect(result.result).not.toContain('SUPERSECRET')
        expect(gateway.calls.find(isPollCall)?.headers).toMatchObject({ 'X-My-Proxy-Option': 'SUPERSECRET' })
        expect(logs[0].requestHeaders['X-My-Proxy-Option']).toBe('[REDACTED]')
        expect(logs[0].responseBody).not.toContain('SUPERSECRET')
        expect(logs[0].errorMessage).not.toContain('SUPERSECRET')
    })

    test('a successful model answer that contains the header value is not redacted', async () => {
        const gateway = captureFetch((call) => {
            if (isPollCall(call)) return jsonResponse(succeededJob())
            throw new Error(`unexpected gateway ${call.url}`)
        })
        const gcs = captureFetch((call) => {
            if (isListCall(call)) return jsonResponse({ items: [{ name: PREDICTIONS_NAME }] })
            if (isDownloadCall(call)) return textResponse(OK_LINE)
            throw new Error(`unexpected GCS ${call.url}`)
        })
        const job = makeJob(gcs.fetchImpl, {
            headers: { 'X-My-Proxy-Option': 'batch' },
            gatewayFetchImpl: gateway.fetchImpl,
        })
        expect(await job.wait()).toEqual({ type: 'success', result: 'batch ok' })
    })
})

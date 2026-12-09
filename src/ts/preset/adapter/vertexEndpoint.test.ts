import { describe, expect, test } from 'vitest'
import { ModelPresetAdapterError } from './error'
import {
    buildVertexGeminiEndpointUrl,
    buildVertexOpenAIEndpointUrl,
    vertexBatchEndpointFromChatUrl,
    vertexBatchModelPath,
} from './vertexEndpoint'

describe('buildVertexOpenAIEndpointUrl', () => {
    test('builds a regional URL with location prefix', () => {
        const url = buildVertexOpenAIEndpointUrl({ project: 'demo-proj', location: 'us-central1' })
        expect(url).toBe(
            'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/endpoints/openapi/chat/completions',
        )
    })

    test('builds the global URL without location prefix when location is "global"', () => {
        const url = buildVertexOpenAIEndpointUrl({ project: 'demo-proj', location: 'global' })
        expect(url).toBe(
            'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/endpoints/openapi/chat/completions',
        )
    })

    test('handles multiple supported regions', () => {
        const regions = ['us-east5', 'us-west1', 'europe-west4', 'asia-northeast1']
        for (const region of regions) {
            const url = buildVertexOpenAIEndpointUrl({ project: 'p', location: region })
            expect(url).toContain(`https://${region}-aiplatform.googleapis.com/`)
            expect(url).toContain(`/locations/${region}/`)
        }
    })

    test('trims whitespace around inputs', () => {
        const url = buildVertexOpenAIEndpointUrl({ project: '  demo  ', location: '  us-central1  ' })
        expect(url).toBe(
            'https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/endpoints/openapi/chat/completions',
        )
    })

    test('lowercases the location so the resource path and global host stay valid', () => {
        expect(buildVertexOpenAIEndpointUrl({ project: 'demo-proj', location: 'US-Central1' })).toBe(
            'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/endpoints/openapi/chat/completions',
        )
        expect(buildVertexGeminiEndpointUrl({ project: 'demo-proj', location: 'Global' })).toBe(
            'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google/models',
        )
    })

    test('rejects non-ASCII letters that case-insensitive matching would fold to ASCII', () => {
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'demo-proj', location: 'u\u017f-central1' }))
        expectInvalid(() => buildVertexGeminiEndpointUrl({ project: 'demo-proj', location: '\u212a' }))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/u\u017f-central1/publishers/google/models/gemini:generateContent',
        ))
    })

    test('throws invalid-request when project is empty', () => {
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: '', location: 'us-central1' }))
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: '   ', location: 'us-central1' }))
    })

    test('throws invalid-request when location is empty', () => {
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'p', location: '' }))
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'p', location: '   ' }))
    })

    test('throws invalid-request when project has illegal characters', () => {
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'demo/proj', location: 'us-central1' }))
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'demo proj', location: 'us-central1' }))
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'demo.proj', location: 'us-central1' }))
    })

    test('throws invalid-request when location has illegal characters', () => {
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'p', location: 'us central1' }))
        expectInvalid(() => buildVertexOpenAIEndpointUrl({ project: 'p', location: 'us_central1' }))
    })
})

describe('vertexBatchEndpointFromChatUrl', () => {
    test('derives the jobs URL from a global Vertex Gemini chat URL', () => {
        expect(vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/firm-streamer-514915-t7/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
        )).toEqual({
            apiRoot: 'https://aiplatform.googleapis.com/v1',
            parent: 'projects/firm-streamer-514915-t7/locations/global',
            jobsUrl: 'https://aiplatform.googleapis.com/v1/projects/firm-streamer-514915-t7/locations/global/batchPredictionJobs',
        })
    })

    test('keeps the regional host and a static endpointUrl gateway path prefix', () => {
        expect(vertexBatchEndpointFromChatUrl(
            'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
        ).apiRoot).toBe('https://us-central1-aiplatform.googleapis.com/v1')

        expect(vertexBatchEndpointFromChatUrl(
            'https://gateway.test/vertex/v1beta1/projects/p/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
        )).toEqual({
            apiRoot: 'https://gateway.test/vertex/v1beta1',
            parent: 'projects/p/locations/global',
            jobsUrl: 'https://gateway.test/vertex/v1beta1/projects/p/locations/global/batchPredictionJobs',
        })
    })

    test('rejects non-Vertex URLs', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl('https://api.openai.com/v1/chat/completions'))
        expectInvalid(() => vertexBatchEndpointFromChatUrl('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi/chat/completions',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(''))
    })

    test('rejects dot path segments for project and location', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/../locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/./publishers/google/models/gemini-3.8-flash',
        ))
    })

    test('rejects path traversal hidden behind backslashes or percent-encoding', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/a\\..\\..\\other/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/%2e%2e/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/..%2fother/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://gateway.test/api/v1/../../admin/v1/projects/p/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
    })

    test('rejects whitespace/control characters and userinfo in the URL', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p q/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p\u0000/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://user:pass@aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
    })

    test('rejects project/location segments of the wrong shape', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p!/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/global_1/publishers/google/models/gemini-3.8-flash',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/a..b/locations/global/publishers/google/models/gemini-3.8-flash',
        ))
    })

    test('accepts dots inside a project id', () => {
        expect(vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/my.proj-1/locations/us-central1/publishers/google/models/gemini-3.8-flash',
        )).toMatchObject({
            parent: 'projects/my.proj-1/locations/us-central1',
        })
    })
})

// Mirror of VERTEX_MODEL_PATH_RE in server/node/model-jobs.cjs (validateVertexBatchPayload).
const SERVER_VERTEX_MODEL_PATH_RE = /^publishers\/google\/models\/[^/?#\\:%\s\x00-\x1f\x7f]+$/
// Mirror of the jobs-URL resource check in the same function.
const SERVER_VERTEX_RESOURCE_RE = /^projects\/([A-Za-z0-9][A-Za-z0-9.:-]*)\/locations\/([a-z0-9][a-z0-9-]*)\/batchPredictionJobs$/

describe('vertex batch target from a real chat URL', () => {
    // prepareGoogleChatRequest appends `/${encodeURIComponent(modelId)}:generateContent`.
    function chatUrl(location: string, modelId: string): string {
        return `${buildVertexGeminiEndpointUrl({ project: 'demo-proj', location })}/${encodeURIComponent(modelId)}:generateContent`
    }

    test('accepts a versioned model id whose @ is percent-encoded only in the discarded URL tail', () => {
        const url = chatUrl('us-central1', 'gemini-2.5-flash@001')
        expect(url).toContain('gemini-2.5-flash%40001')
        const endpoint = vertexBatchEndpointFromChatUrl(url)
        expect(endpoint.jobsUrl).toBe(
            'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/batchPredictionJobs',
        )
        // The model resource carries the decoded id, which the server accepts.
        const modelPath = vertexBatchModelPath('gemini-2.5-flash@001')
        expect(modelPath).toBe('publishers/google/models/gemini-2.5-flash@001')
        expect(SERVER_VERTEX_MODEL_PATH_RE.test(modelPath)).toBe(true)
    })

    test('ignores percent-encoding in the query string after the models segment', () => {
        expect(vertexBatchEndpointFromChatUrl(
            'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini%40001:streamGenerateContent?alt=sse&x=%20',
        ).parent).toBe('projects/p/locations/global')
    })

    test('still rejects unsafe characters in the retained prefix', () => {
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://gateway.test/a%2f..%2fb/v1/projects/p/locations/global/publishers/google/models/gemini%40001:generateContent',
        ))
        expectInvalid(() => vertexBatchEndpointFromChatUrl(
            'https://gateway.test/a\\b/v1/projects/p/locations/global/publishers/google/models/gemini:generateContent',
        ))
    })

    test('normalizes an upper-case location (static endpointUrl override) to the lowercase form the server accepts', () => {
        const endpoint = vertexBatchEndpointFromChatUrl(
            'https://US-Central1-aiplatform.googleapis.com/v1/projects/Demo-Proj/locations/US-Central1/publishers/google/models/gemini-2.5-flash:generateContent',
        )
        expect(endpoint.parent).toBe('projects/Demo-Proj/locations/us-central1')
        const resource = new URL(endpoint.jobsUrl).pathname.slice(new URL(endpoint.apiRoot).pathname.length + 1)
        expect(SERVER_VERTEX_RESOURCE_RE.test(resource)).toBe(true)
        expect(SERVER_VERTEX_RESOURCE_RE.test(
            new URL(vertexBatchEndpointFromChatUrl(chatUrl('Europe-West4', 'gemini-2.5-flash')).jobsUrl).pathname.slice(4),
        )).toBe(true)
    })
})

describe('vertexBatchModelPath', () => {
    test('builds the publishers/google/models resource path', () => {
        expect(vertexBatchModelPath('gemini-3.8-flash')).toBe('publishers/google/models/gemini-3.8-flash')
    })

    test('rejects empty model ids and ids that could alter the URL path', () => {
        expectInvalid(() => vertexBatchModelPath(''))
        expectInvalid(() => vertexBatchModelPath('   '))
        expectInvalid(() => vertexBatchModelPath('models/gemini'))
        expectInvalid(() => vertexBatchModelPath('gemini?x=1'))
        expectInvalid(() => vertexBatchModelPath('gemini#x'))
        expectInvalid(() => vertexBatchModelPath('gemini 3'))
        expectInvalid(() => vertexBatchModelPath('.'))
        expectInvalid(() => vertexBatchModelPath('..'))
        expectInvalid(() => vertexBatchModelPath('gemini\\3'))
        expectInvalid(() => vertexBatchModelPath('gemini:generateContent'))
        expectInvalid(() => vertexBatchModelPath('gemini%2f3'))
        expectInvalid(() => vertexBatchModelPath('gemini\u0000'))
    })
})

function expectInvalid(fn: () => unknown): void {
    try {
        fn()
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

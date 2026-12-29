import { describe, expect, test } from 'vitest'
import {
    deferredInspectableBody, deferredToolDefinitions, parseDeferredToolAction, parseVertexDeferredResponse,
    toVertexDeferredRequest,
} from './vertexGeminiDeferred'
import type { GeminiPreparedRequest } from 'src/ts/preset/adapter/googleGemini'

const prepared = (body: Record<string, unknown> = {}, apiRoot = 'https://aiplatform.googleapis.com/v1', headers = {}): GeminiPreparedRequest => ({
    method: 'POST', modelId: 'gemini-4-argon', cacheBoundary: null,
    url: `${apiRoot}/projects/demo-proj/locations/global/publishers/google/models/gemini-4-argon:generateContent`,
    headers: { 'x-vertex-ai-llm-shared-request-type': 'deferred', ...headers },
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...body },
})

describe('Gemini Deferred wire format', () => {
    test('omits explicit empty settings but rejects meaningful unsupported settings by name', () => {
        const input = prepared({ safetySettings: [], tools: [], cachedContent: '', toolConfig: {}, generationConfig: { thinkingConfig: {}, stopSequences: [], candidateCount: 1 } })
        expect(toVertexDeferredRequest(input).body).toEqual(toVertexDeferredRequest(prepared()).body)
        expect(input.body).toHaveProperty('safetySettings', [])
        expect(toVertexDeferredRequest(prepared({ safetySettings: null, generationConfig: null })).body).not.toHaveProperty('generation_config')
        for (const [key, setting] of Object.entries({ safetySettings: [{ threshold: 'secret' }], tools: [{}], cachedContent: 'private-id', labels: {} })) {
            expect(() => toVertexDeferredRequest(prepared({ [key]: setting }), { omitSampling: true })).toThrow(`unsupported request option ${key}`)
        }
    })

    test('only omits allowlisted incompatible sampling with opt-in and names every omission', () => {
        const wire = prepared({ generationConfig: { topK: 32, frequencyPenalty: 0.5, topP: 0.9, maxOutputTokens: 20 } })
        expect(() => toVertexDeferredRequest(wire)).toThrow('generationConfig.topK')
        const converted = toVertexDeferredRequest(wire, { omitSampling: true })
        expect(converted.omitted).toEqual(['generationConfig.topK', 'generationConfig.frequencyPenalty', 'generationConfig.topP'])
        expect(converted.body.generation_config).toEqual({ max_output_tokens: 20 })
        expect(() => toVertexDeferredRequest(prepared({ generationConfig: { custom: 'secret-value' } }), { omitSampling: true }))
            .toThrow(/^Gemini Deferred: unsupported generation option generationConfig\.custom$/)
    })

    test('maps JSON-only output and explicit JSON array schemas, without recasing property names', () => {
        expect(toVertexDeferredRequest(prepared({ generationConfig: { responseMimeType: 'application/json' } })).body.response_format)
            .toEqual({ type: 'text', mime_type: 'application/json', schema: { type: 'object' } })
        expect(toVertexDeferredRequest(prepared({ generationConfig: {
            responseSchema: { type: 'ARRAY', items: { type: 'OBJECT', properties: { ARRAY: { type: 'STRING', nullable: true } } } },
        } })).body.response_format).toEqual({ type: 'text', mime_type: 'application/json', schema: {
            type: 'array', items: { type: 'object', properties: { ARRAY: { anyOf: [{ type: 'string' }, { type: 'null' }] } } },
        } })
        expect(() => toVertexDeferredRequest(prepared({ generationConfig: { responseMimeType: 'image/png' } }))).toThrow('generationConfig.responseMimeType')
    })

    test('preserves bounded JSON Schema keywords and dialect metadata for schemas and tools', () => {
        const schema = {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: { code: { type: 'string', minLength: 2, maxLength: 8, pattern: '^[a-z]+$' } },
            required: ['code'],
            additionalProperties: false,
        }
        const responseSchema = (request: ReturnType<typeof toVertexDeferredRequest>) =>
            (request.body.response_format as { schema: unknown }).schema
        expect(responseSchema(toVertexDeferredRequest(prepared({ generationConfig: { responseJsonSchema: schema } }))))
            .toEqual(schema)
        expect(responseSchema(toVertexDeferredRequest(prepared({ generationConfig: {
            responseSchema: {
                type: 'OBJECT', properties: { code: { type: 'STRING', minLength: 2, pattern: '^[a-z]+$' } },
                required: ['code'],
            },
        } })))).toMatchObject({
            type: 'object',
            properties: { code: { type: 'string', minLength: 2, pattern: '^[a-z]+$' } },
        })
        expect(deferredToolDefinitions([{ name: 'Lookup', description: 'Find code', parameters: schema }])).toEqual([
            { type: 'function', name: 'Lookup', description: 'Find code', parameters: schema },
        ])
        expect(() => deferredToolDefinitions([{
            name: 'Lookup', description: 'x'.repeat(16_385), parameters: schema,
        }])).toThrow('tools[0].description')
    })

    test('accepts only declared tool ids/names and required arguments from an action journal', () => {
        const schema = { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
        const schemas = new Map([['Lookup', schema]])
        const prior = new Set<string>()
        const journal = (overrides: Record<string, unknown> = {}) => ({
            status: 'requires_action', id: 'interaction-1',
            steps: [{ type: 'function_call', id: 'call-1', name: 'Lookup', arguments: { code: 'abc' } }],
            ...overrides,
        })
        expect(parseDeferredToolAction(journal(), schemas, prior)).toMatchObject({
            toolCalls: [{ id: 'call-1', name: 'Lookup', arguments: '{"code":"abc"}' }],
            providerEcho: 'interaction-1',
        })
        expect(() => parseDeferredToolAction(journal(), schemas, prior)).toThrow('repeated tool action steps[0].id')
        expect(() => parseDeferredToolAction(journal({
            steps: [{ type: 'function_call', id: 'call-2', name: 'Unknown', arguments: { code: 'abc' } }],
        }), schemas, new Set())).toThrow('undeclared tool action steps[0].name')
        expect(() => parseDeferredToolAction(journal({
            steps: [{ type: 'function_call', id: 'call-3', name: 'Lookup', arguments: {} }],
        }), schemas, new Set())).toThrow('missing required tool action steps[0].arguments')
        expect(() => parseDeferredToolAction(journal({
            steps: [{ type: 'function_call', id: 'bad id', name: 'Lookup', arguments: { code: 'abc' } }],
        }), schemas, new Set())).toThrow('invalid or repeated tool action steps[0].id')
    })

    test('converts inline media; failures and inspectable bodies never expose raw data', () => {
        const parts = ['image/png', 'audio/mpeg', 'video/mp4', 'application/pdf'].map((mimeType) => ({ inlineData: { mimeType, data: 'cHJpdmF0ZQ==' } }))
        const converted = toVertexDeferredRequest(prepared({ contents: [{ role: 'user', parts }] }))
        expect(converted.body.input).toEqual([{ type: 'user_input', content: parts.map(({ inlineData }, i) => ({
            type: ['image', 'audio', 'video', 'document'][i], mime_type: inlineData.mimeType, data: inlineData.data,
        })) }])
        expect(JSON.stringify(deferredInspectableBody(converted.body))).not.toContain('cHJpdmF0ZQ==')
        expect(() => toVertexDeferredRequest(prepared({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'absolute secret value' } }] }] })))
            .toThrow(/^Gemini Deferred: invalid base64 in contents\[0\]\.parts\[0\]\.inlineData\.data$/)
    })

    test('preserves a trusted-proxy path and permits only a validated quota header', () => {
        const proxy = 'https://proxy.example.com/gateway/v1'
        expect(toVertexDeferredRequest(prepared({}, proxy, { 'X-Goog-User-Project': 'quota-proj' })))
            .toMatchObject({ url: `${proxy}/projects/demo-proj/locations/global/interactions`, userProject: 'quota-proj' })
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { Authorization: 'secret' }))).toThrow(/^Gemini Deferred: unsupported or conflicting header Authorization$/)
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { 'x-goog-user-project': 'not/a/project' }))).toThrow(/^Gemini Deferred: invalid header x-goog-user-project$/)
        expect(() => toVertexDeferredRequest(prepared({}, 'https://proxy.example.com:443/v1'))).toThrow('a Vertex AI global endpoint is required')
    })

    test.each(['', 'gemini-2.5-flash', 'publishers/google/models/gemini-4-argon'])('rejects missing or unsupported effective model ID %j', (modelId) => {
        expect(() => toVertexDeferredRequest({
            url: 'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google/models/gemini-4-argon:generateContent',
            method: 'POST', modelId, cacheBoundary: null,
            headers: { 'x-vertex-ai-llm-shared-request-type': 'deferred' },
            body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
        })).toThrow(/selected model does not support Deferred/)
    })

    test('uses UTF-8 bytes for the request size limit', () => {
        expect(() => toVertexDeferredRequest({
            url: 'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google/models/gemini-4-argon:generateContent',
            method: 'POST', modelId: 'gemini-4-argon', cacheBoundary: null,
            headers: { 'x-vertex-ai-llm-shared-request-type': 'deferred' },
            body: { contents: [{ role: 'user', parts: [{ text: '한'.repeat(4 * 1024 * 1024) }] }] },
        })).toThrow(/9\.75 MiB/)
    })

    test.each(['failed', 'requires_action', 'queued', 'cancelled'])('rejects status %s even with output text', (status) => {
        expect(() => parseVertexDeferredResponse({ status, steps: [{ type: 'model_output', content: [{ type: 'text', text: 'not a result' }] }] })).toThrow(/Gemini Deferred:/)
    })

    test('does not treat echoed input or reasoning alone as an answer', () => {
        expect(() => parseVertexDeferredResponse({ status: 'incomplete', steps: [
            { type: 'user_input', content: [{ type: 'text', text: 'user history' }] },
            { type: 'thought', summary: [{ type: 'text', text: 'some reasoning' }] },
        ] })).toThrow(/no answer text/)
    })
})

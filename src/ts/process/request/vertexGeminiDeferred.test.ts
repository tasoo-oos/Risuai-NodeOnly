import { describe, expect, test } from 'vitest'
import {
    deferredInspectableBody, deferredParameterEdits, deferredToolDefinitions, parseDeferredToolAction,
    parseVertexDeferredResponse, toVertexDeferredRequest,
} from './vertexGeminiDeferred'
import type { GeminiPreparedRequest } from 'src/ts/preset/adapter/googleGemini'
import { additionalParamsBodyOperations } from 'src/ts/preset/adapter/buildRequest'

const prepared = (
    body: Record<string, unknown> = {},
    apiRoot = 'https://aiplatform.googleapis.com/v1',
    headers = {},
    modelId = 'gemini-4-argon',
): GeminiPreparedRequest => ({
    method: 'POST', modelId, cacheBoundary: null,
    url: `${apiRoot}/projects/demo-proj/locations/global/publishers/google/models/${modelId}:generateContent`,
    headers: { 'x-vertex-ai-llm-shared-request-type': 'deferred', ...headers },
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...body },
})

describe('Gemini Deferred wire format', () => {
    test('omits empty legacy defaults but forwards meaningful extra settings intact', () => {
        const input = prepared({ safetySettings: [], tools: [], cachedContent: '', toolConfig: {}, generationConfig: { thinkingConfig: {}, stopSequences: [] } })
        expect(toVertexDeferredRequest(input).body).toEqual(toVertexDeferredRequest(prepared()).body)
        expect(input.body).toHaveProperty('safetySettings', [])
        expect(toVertexDeferredRequest(prepared({ safetySettings: null, generationConfig: null })).body).not.toHaveProperty('generation_config')
        const settings = {
            safetySettings: [{ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' }],
            cachedContent: 'cachedContents/private-id',
            labels: { env: 'test' },
            experimental: { nested: { custom: true } },
            customFlag: 'yes',
        }
        expect(toVertexDeferredRequest(prepared(settings)).body).toMatchObject(settings)
        expect(() => toVertexDeferredRequest(prepared({ tools: [{}] }))).toThrow('tools are controlled')
        expect(() => toVertexDeferredRequest(prepared({ toolConfig: { functionCallingConfig: { mode: 'ANY' } } })))
            .toThrow('toolConfig is not supported')
    })

    test('keeps sampling by default and omits only unsupported sampling with opt-in', () => {
        const wire = prepared({ generationConfig: { topK: 32, frequencyPenalty: 0.5, topP: 0.9, maxOutputTokens: 20 } })
        expect(toVertexDeferredRequest(wire).body.generation_config).toEqual({
            top_k: 32, frequency_penalty: 0.5, top_p: 0.9, max_output_tokens: 20,
        })
        const converted = toVertexDeferredRequest(wire, { omitSampling: true })
        expect(converted.omitted).toEqual(['generationConfig.topK', 'generationConfig.frequencyPenalty', 'generationConfig.topP'])
        expect(converted.body.generation_config).toEqual({ max_output_tokens: 20 })
        // topK/penalties stay unsupported even on a sampling-capable model.
        const lite = prepared(
            { generationConfig: { topK: 32, temperature: 0.5 } },
            'https://aiplatform.googleapis.com/v1', {}, 'gemini-3.1-flash-lite',
        )
        expect(toVertexDeferredRequest(lite, { omitSampling: true })).toMatchObject({
            omitted: ['generationConfig.topK'], body: { generation_config: { temperature: 0.5 } },
        })
        // Unknown settings and known mappings are preserved.
        expect(toVertexDeferredRequest(prepared({
            generationConfig: { custom: { flag: true }, candidateCount: 2 },
        })).body.generation_config).toEqual({
            custom: { flag: true }, candidate_count: 2,
        })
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

    test('applies body-hook edits after ordered freeform overrides without dropping siblings', () => {
        const pre = {
            generationConfig: { maxOutputTokens: 300, extra: { flag: true } },
            generation_config: { max_output_tokens: 100, extra: { base: 'keep' } },
        }
        const post = {
            generationConfig: { maxOutputTokens: 500, extra: { flag: true, plugin: 'keep' } },
            generation_config: { max_output_tokens: 100, extra: { base: 'keep' } },
        }
        const input = prepared(post)
        const converted = toVertexDeferredRequest(input, { parameters: {
            baseBody: { generation_config: pre.generation_config },
            operations: [
                ...additionalParamsBodyOperations('generationConfig.maxOutputTokens=300\ngenerationConfig.extra.flag=true'),
                ...deferredParameterEdits(pre, post),
            ],
        } })
        expect(converted.body.generation_config).toEqual({
            max_output_tokens: 500, extra: { flag: true, base: 'keep', plugin: 'keep' },
        })
    })

    test('walks only own paths and preserves literal schema keys from freeform JSON and hooks', () => {
        const marker = 'deferredSchemaAudit'
        const properties = JSON.parse(`{"__proto__":{"${marker}":true},"constructor":{"type":"string"},"prototype":{"type":"number"}}`)
        const schema = { type: 'object', properties }
        const pre = { response_format: { schema: { type: 'object', properties: {} } } }
        const post = { response_format: { schema } }
        const baseBody = { response_format: { type: 'text', mime_type: 'application/json', ...pre.response_format } }
        const options = (operations: ReturnType<typeof deferredParameterEdits>) => ({ parameters: { baseBody, operations } })
        const fromText = toVertexDeferredRequest(prepared(), options(additionalParamsBodyOperations(
            `generationConfig.responseJsonSchema=json::${JSON.stringify(schema)}`,
        )))
        // A hook can edit a literal object's child even when an earlier alias
        // deletion left its parent absent in the normalized wire config.
        const hookBefore = { response_format: { schema: { type: 'object', properties: {
            ['__proto__']: {},
        } } } }
        const fromHook = toVertexDeferredRequest(prepared(), options(deferredParameterEdits(hookBefore, post)))
        for (const result of [fromText, fromHook]) {
            expect(JSON.stringify(result.body.response_format)).toContain(JSON.stringify(properties))
            expect(Object.hasOwn(Object.prototype, marker)).toBe(false)
        }
        const deleted = toVertexDeferredRequest(prepared(), { parameters: {
            baseBody: { response_format: { ...baseBody.response_format, schema } },
            operations: deferredParameterEdits(post, pre),
        } })
        expect(deleted.body.response_format).toMatchObject({ schema: { properties: {} } })
        expect(JSON.stringify(deleted.body.response_format)).not.toContain(marker)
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

    test('preserves custom proxy paths and safe custom headers, rejecting protected names', () => {
        const proxy = 'https://proxy.example.com/gateway/v1'
        expect(toVertexDeferredRequest(prepared({}, proxy, {
            'X-Goog-User-Project': 'quota-proj', 'X-My-Proxy-Option': 'test',
        }))).toMatchObject({
            url: `${proxy}/projects/demo-proj/locations/global/interactions`,
            userProject: 'quota-proj',
            baseUrl: proxy,
            customHeaders: { 'x-goog-user-project': 'quota-proj', 'X-My-Proxy-Option': 'test' },
        })
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { Authorization: 'secret' }))).toThrow(/^Gemini Deferred: unsupported or conflicting header Authorization$/)
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { 'x-goog-user-project': 'not/a/project' }))).toThrow(/^Gemini Deferred: invalid header x-goog-user-project$/)
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { ['__proto__']: 'secret' }))).toThrow(/unsupported or conflicting header/)
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { 'X-Bad': 'line\nbreak' }))).toThrow(/invalid header X-Bad/)
        expect(() => toVertexDeferredRequest(prepared({}, proxy, { Cookie: 'secret' }))).toThrow(/unsupported or conflicting header Cookie/)
        expect(() => toVertexDeferredRequest(prepared({}, 'https://proxy.example.com:443/v1'))).toThrow('a Vertex AI global endpoint is required')
    })

    test('accepts native generation_config/response_format and applies later additionalParams overrides', () => {
        const native = toVertexDeferredRequest(prepared({
            generation_config: { top_k: 7, custom_native: { a: 1 } },
            generationConfig: { maxOutputTokens: 20, temperature: 0.4 },
            response_format: {
                type: 'text', mime_type: 'application/json', schema: {
                    type: 'object', properties: { constructor: { type: 'string' }, prototype: { type: 'string' } },
                },
                custom_wrapper: true,
            },
        }))
        expect(native.body.generation_config).toEqual({
            max_output_tokens: 20, temperature: 0.4, top_k: 7, custom_native: { a: 1 },
        })
        expect(native.body.response_format).toMatchObject({
            custom_wrapper: true,
            schema: { type: 'object', properties: { constructor: { type: 'string' }, prototype: { type: 'string' } } },
        })
        const layered = prepared({
            generation_config: { max_output_tokens: 200 },
            generationConfig: { maxOutputTokens: 300 },
            response_format: { type: 'text', mime_type: 'application/json', schema: { type: 'array' } },
        })
        const set = 'generationConfig.maxOutputTokens=400\ngenerationConfig.responseJsonSchema=json::{"type":"object"}'
        const remove = 'generation_config.max_output_tokens={{none}}\nresponse_format.schema={{none}}'
        const run = (text: string) => toVertexDeferredRequest(layered, { parameters: {
            baseBody: layered.body, operations: additionalParamsBodyOperations(text),
        } })
        const overridden = run(`${remove}\n${set}`)
        expect(overridden.body.generation_config).toEqual({ max_output_tokens: 400 })
        expect(overridden.body.response_format).toMatchObject({ schema: { type: 'object' } })
        const deleted = run(`${set}\n${remove}`)
        expect(deleted.body).not.toHaveProperty('generation_config')
        expect(deleted.body.response_format).toEqual({ type: 'text', mime_type: 'application/json' })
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

    test('parses an enriched final journal with provider metadata and full output steps intact', () => {
        const raw = {
            id: 'interaction-final', model: 'gemini-4-argon', status: 'completed',
            metadata: { provider: 'kept', extra: [1, 2] },
            steps: [
                { type: 'thought', summary: [{ type: 'text', text: 'thinking' }] },
                {
                    type: 'model_output',
                    content: [
                        { type: 'text', text: 'answer' },
                        { type: 'inlineData', mimeType: 'image/png', data: 'abc' },
                    ],
                    stepMetadata: { kept: true },
                },
            ],
            usage: { total_input_tokens: 7, total_output_tokens: 2, total_thought_tokens: 1 },
        }
        const parsed = parseVertexDeferredResponse(raw)
        expect(parsed.text).toBe('answer')
        expect(parsed.reasoning).toEqual([{ text: 'thinking' }])
        expect(parsed.finishReason).toBe('completed')
        expect(parsed.usage).toMatchObject({ promptTokens: 7, completionTokens: 3 })
        expect(parsed.raw).toEqual(raw)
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

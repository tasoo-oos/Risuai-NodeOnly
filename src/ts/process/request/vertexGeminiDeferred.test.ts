import { describe, expect, test } from 'vitest'
import { parseVertexDeferredResponse, toVertexDeferredRequest } from './vertexGeminiDeferred'

describe('Gemini Deferred wire format', () => {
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

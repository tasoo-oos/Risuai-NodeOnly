import type { AdapterChatResponse, AdapterUsage } from 'src/ts/preset/adapter/types'
import type { GeminiPreparedRequest } from 'src/ts/preset/adapter/googleGemini'
import { isVertexDeferredHeaderValue, VERTEX_SHARED_REQUEST_TYPE_HEADER } from 'src/ts/preset/registry/vertexBatchTier'

export const VERTEX_GEMINI_DEFERRED = 'vertex-gemini-deferred'
export const VERTEX_DEFERRED_TIMEOUT_MS = (24 * 60 + 10) * 60_000
const MAX_BODY_BYTES = 9.75 * 1024 * 1024

const MODELS = new Set([
    'gemini-helium', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon',
    'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite',
    'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
])

const ROOT = 'https://aiplatform.googleapis.com/v1'
const CHAT_PATH = /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9.:-]*)\/locations\/global\/publishers\/google\/models\/([^/?#]+):generateContent$/

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined
}

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(`Gemini Deferred: ${message}`)
}

type TextPart = { type: 'text'; text: string }

function inputParts(value: unknown): TextPart[] {
    check(Array.isArray(value) && value.length > 0, 'each input turn must contain text')
    return value.map((entry) => {
        const part = object(entry)
        check(part && Object.keys(part).length === 1 && typeof part.text === 'string', 'only text input is supported (no tools, media, or signatures)')
        return { type: 'text', text: part.text }
    })
}

// The Vertex Interactions generation_config has a different, smaller surface
// than GenerateContent. Never forward unknown options or silently drop settings.
function generationConfig(value: unknown, model: string): Record<string, unknown> {
    const config = object(value)
    check(config, 'generationConfig must be an object')
    const result: Record<string, unknown> = {}
    for (const [key, setting] of Object.entries(config)) {
        switch (key) {
            case 'maxOutputTokens':
            case 'seed':
                check(typeof setting === 'number' && Number.isSafeInteger(setting) && (key === 'seed' || setting > 0), `invalid ${key}`)
                result[key === 'seed' ? key : 'max_output_tokens'] = setting
                break
            case 'temperature':
            case 'topP':
                // Newer models ignore custom sampling parameters; fail rather
                // than claim we honored a preset's requested configuration.
                check(model.startsWith('gemini-3.1-') || model === 'gemini-3.5-flash', `${key} is not supported for this model`)
                check(typeof setting === 'number' && Number.isFinite(setting) && setting >= 0 && setting <= (key === 'temperature' ? 2 : 1), `invalid ${key}`)
                result[key === 'topP' ? 'top_p' : key] = setting
                break
            case 'stopSequences':
                check(Array.isArray(setting) && setting.every((item) => typeof item === 'string'), 'invalid stopSequences')
                result.stop_sequences = setting
                break
            case 'thinkingConfig': {
                const thinking = object(setting)
                check(thinking, 'thinkingConfig must be an object')
                for (const [option, v] of Object.entries(thinking)) {
                    if (option === 'includeThoughts') {
                        check(typeof v === 'boolean', 'invalid includeThoughts')
                        result.thinking_summaries = v ? 'auto' : 'none'
                    } else if (option === 'thinkingLevel') {
                        check(typeof v === 'string' && ['minimal', 'low', 'medium', 'high'].includes(v.toLowerCase()), 'invalid thinkingLevel')
                        result.thinking_level = v.toLowerCase()
                    } else {
                        throw new Error('Gemini Deferred: unsupported thinking option; use Thinking Level instead of a thinking budget')
                    }
                }
                break
            }
            case 'responseMimeType':
                check(setting === 'text/plain', 'only plain text output is supported')
                break
            default:
                throw new Error('Gemini Deferred: unsupported generation option; remove custom or legacy GenerateContent settings')
        }
    }
    return result
}

/** Safe preview and submission shape: provider headers are constructed by the server. */
export function toVertexDeferredRequest(prepared: GeminiPreparedRequest) {
    const { modelId, headers, body } = prepared
    check(MODELS.has(modelId), 'the selected model does not support Deferred')
    const match = CHAT_PATH.exec(prepared.url)
    check(match && !match[1].includes('..') && match[2] === modelId, 'the canonical Vertex AI global endpoint is required')
    check(isVertexDeferredHeaderValue(headers), 'conflicting Shared Request Type header')
    for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase()
        if (key === VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()) continue
        check((key === 'content-type' && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim()))
            || (key === 'x-vertex-ai-llm-request-type' && value.trim() === 'shared'), 'unsupported or conflicting request headers')
    }
    check(Object.keys(body).every((key) => ['contents', 'systemInstruction', 'generationConfig'].includes(key)), 'unsupported request option (only text chat and mapped generation settings are supported)')
    check(Array.isArray(body.contents) && body.contents.length > 0, 'at least one chat turn is required')
    const input = body.contents.map((content) => {
        const turn = object(content)
        check(turn && Object.keys(turn).every((key) => key === 'role' || key === 'parts') && (turn.role === 'user' || turn.role === 'model'), 'only user and assistant input turns are supported')
        return { type: turn.role === 'user' ? 'user_input' : 'model_output', content: inputParts(turn.parts) }
    })
    check(input.at(-1)?.type === 'user_input', 'the final input turn must be a user message (assistant prefills are unsupported)')
    const result: Record<string, unknown> = { model: modelId, input, service_tier: 'deferred', background: true, store: true }
    if (body.systemInstruction !== undefined) {
        const system = object(body.systemInstruction)
        check(system && Object.keys(system).every((key) => key === 'parts'), 'unsupported system instruction format')
        result.system_instruction = inputParts(system.parts).map((part) => part.text).join('')
    }
    if (body.generationConfig !== undefined) {
        const config = generationConfig(body.generationConfig, modelId)
        if (Object.keys(config).length) result.generation_config = config
    }
    check(new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_BODY_BYTES, 'request exceeds the 9.75 MiB limit')
    return {
        url: `${ROOT}/projects/${match[1]}/locations/global/interactions`,
        method: 'POST' as const,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: result,
    }
}

function outputParts(value: unknown): string[] {
    return (Array.isArray(value) ? value : []).flatMap((part) =>
        part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [])
}

export function parseVertexDeferredResponse(raw: unknown): AdapterChatResponse {
    const response = object(raw)
    const status = response?.status
    const partial = status === 'incomplete' || status === 'requires_continuation'
    check(status === 'completed' || partial,
        status === 'requires_action' ? 'the response requires an unsupported tool action' : 'the interaction did not complete successfully')
    const steps = Array.isArray(response?.steps) ? response.steps : []
    const text = steps.flatMap((step) => step?.type === 'model_output' ? outputParts(step.content) : []).join('')
    check(text.trim(), 'the response contained no answer text')
    const reasoning = steps.flatMap((step) => step?.type === 'thought'
        ? outputParts(step.summary).map((text) => ({ text })) : [])
    const rawUsage = object(response?.usage)
    const tokens = (key: string) => {
        const count = rawUsage?.[key]
        return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined
    }
    const output = tokens('total_output_tokens')
    const thoughts = tokens('total_thought_tokens')
    const usage: AdapterUsage | undefined = rawUsage && {
        promptTokens: tokens('total_input_tokens'),
        completionTokens: output === undefined && thoughts === undefined ? undefined : (output ?? 0) + (thoughts ?? 0),
        totalTokens: tokens('total_tokens'),
        cachedTokens: tokens('total_cached_tokens'),
        reasoningTokens: thoughts,
    }
    return {
        raw, reasoning, usage, finishReason: status, text,
    }
}

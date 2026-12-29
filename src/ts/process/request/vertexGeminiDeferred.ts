import type { AdapterChatMessage, AdapterChatResponse, AdapterToolDef, AdapterUsage } from 'src/ts/preset/adapter/types'
import type { OpenAIChat } from '../index.svelte'
import { toAdapterMessage } from './modelPresetMessages'
import type { GeminiPreparedRequest } from 'src/ts/preset/adapter/googleGemini'
import { isVertexDeferredHeaderValue, supportsVertexDeferredModel, VERTEX_SHARED_REQUEST_TYPE_HEADER } from 'src/ts/preset/registry/vertexBatchTier'
import { vertexBatchEndpointFromChatUrl } from 'src/ts/preset/adapter/vertexEndpoint'

export const VERTEX_GEMINI_DEFERRED = 'vertex-gemini-deferred'
export const VERTEX_DEFERRED_TIMEOUT_MS = (24 * 60 + 10) * 60_000
const MAX_BODY_BYTES = 9.75 * 1024 * 1024

const MEDIA_MIMES = {
    image: ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/tiff'],
    audio: ['audio/wav', 'audio/mp3', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac', 'audio/mpeg', 'audio/m4a', 'audio/l16', 'audio/opus', 'audio/alaw', 'audio/mulaw'],
    video: ['video/mp4', 'video/mpeg', 'video/mpg', 'video/mov', 'video/avi', 'video/x-flv', 'video/webm', 'video/wmv', 'video/3gpp'],
    document: ['application/pdf'],
} as const

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined
}

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(`Gemini Deferred: ${message}`)
}

export function toDeferredAdapterMessage(m: OpenAIChat, index: number): AdapterChatMessage {
    if (m.role === 'assistant' && m.content.includes('<tool_call>')) {
        m = { ...m, content: m.content.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '[Tool ran on a previous turn]') }
    }
    const msg = toAdapterMessage(m)
    if (!m.multimodals?.length) return msg
    check(m.role === 'user', `messages[${index}].multimodals is supported only on user turns`)
    msg.deferredMedia = m.multimodals.map((part, i) => {
        const path = `messages[${index}].multimodals[${i}]`
        check(part.type !== 'signature', `unsupported ${path}.type (signature)`)
        check(typeof part.base64 === 'string', `invalid ${path}.base64`)
        const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/is.exec(part.base64)
        if (match) return { mimeType: match[1].toLowerCase(), data: match[2] }
        if (part.type === 'image' && !part.base64.startsWith('data:')) return { mimeType: 'image/png', data: part.base64 }
        throw new Error(`Gemini Deferred: ${path}.base64 requires an inline data URL with a MIME type`)
    })
    return msg
}

type TextPart = { type: 'text'; text: string }
type MediaPart = { type: keyof typeof MEDIA_MIMES; mime_type: string; data: string }

function rejectExtra(record: Record<string, unknown>, allowed: string[], path: string): void {
    for (const key of Object.keys(record)) check(allowed.includes(key), `unsupported option ${path}${safeName(key)}`)
}

function safeName(key: string): string {
    return /^[a-z0-9_$-]{1,64}$/i.test(key) ? key : '[unsupported field]'
}

function inputParts(value: unknown, path: string, mediaAllowed = false): (TextPart | MediaPart)[] {
    check(Array.isArray(value) && value.length > 0, `${path} must contain input`)
    return value.map((entry, index) => {
        const field = `${path}[${index}]`
        const part = object(entry)
        check(part, `${field} must be an object`)
        rejectExtra(part, mediaAllowed ? ['text', 'inlineData'] : ['text'], `${field}.`)
        if (Object.hasOwn(part, 'inlineData')) {
            check(!Object.hasOwn(part, 'text'), `${field} cannot contain both text and inlineData`)
            const media = object(part.inlineData)
            check(media, `${field}.inlineData must be an object`)
            rejectExtra(media, ['mimeType', 'data'], `${field}.inlineData.`)
            const mime = media.mimeType
            check(typeof mime === 'string', `invalid ${field}.inlineData.mimeType`)
            const type = (Object.keys(MEDIA_MIMES) as MediaPart['type'][]).find((t) => (MEDIA_MIMES[t] as readonly string[]).includes(mime))
            check(type, `unsupported ${field}.inlineData.mimeType`)
            const data = media.data
            check(typeof data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(data)
                && data.replace(/=+$/, '').length % 4 !== 1 && (!data.endsWith('=') || data.length % 4 === 0), `invalid base64 in ${field}.inlineData.data`)
            return { type, mime_type: mime, data }
        }
        check(typeof part.text === 'string', `invalid ${field}.text`)
        return { type: 'text', text: part.text }
    })
}

function isEmptyObject(value: unknown): boolean {
    const record = object(value)
    return !!record && Object.keys(record).length === 0
}

function isEmptyList(value: unknown): boolean {
    return value == null || (Array.isArray(value) && value.length === 0)
}

// GenerateContent's responseSchema uses OpenAPI spellings. Convert only schema
// nodes, never property names, enum values, or raw responseJsonSchema content.
function openApiSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const converted = { ...schema }
    for (const key of ['items', 'additionalProperties']) {
        const node = object(converted[key])
        if (node) converted[key] = openApiSchema(node)
    }
    for (const key of ['anyOf', 'allOf', 'oneOf']) {
        const items = converted[key]
        if (Array.isArray(items)) converted[key] = items.map((item) => object(item) ? openApiSchema(item) : item)
    }
    for (const key of ['properties', '$defs']) {
        const nodes = object(converted[key])
        if (nodes) converted[key] = Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, object(node) ? openApiSchema(node as Record<string, unknown>) : node]))
    }
    if (typeof converted.type === 'string' && /^[A-Z]+$/.test(converted.type)) converted.type = converted.type.toLowerCase()
    if (Object.hasOwn(converted, 'nullable')) {
        check(typeof converted.nullable === 'boolean', 'invalid generationConfig.responseSchema.nullable')
        const nullable = converted.nullable
        delete converted.nullable
        if (nullable) return { anyOf: [converted, { type: 'null' }] }
    }
    return converted
}

// The Vertex Interactions generation_config has a different, smaller surface
// than GenerateContent. Never forward unknown options or silently drop settings.
function generationConfig(value: unknown, model: string, omitSampling: boolean, omitted: string[]) {
    const config = value == null ? {} : object(value)
    check(config, 'generationConfig must be an object')
    const result: Record<string, unknown> = {}
    const canSample = model.startsWith('gemini-3.1-') || model === 'gemini-3.5-flash'
    const dropSampling = (key: string) => {
        const path = `generationConfig.${key}`
        check(omitSampling, `unsupported ${path}; remove it or enable the preset option to omit unsupported sampling`)
        omitted.push(path)
    }
    for (const [key, setting] of Object.entries(config)) {
        switch (key) {
            case 'maxOutputTokens':
            case 'seed':
                check(typeof setting === 'number' && Number.isSafeInteger(setting) && (key === 'seed' || setting > 0), `invalid generationConfig.${key}`)
                result[key === 'seed' ? key : 'max_output_tokens'] = setting
                break
            case 'temperature':
            case 'topP':
                check(typeof setting === 'number' && Number.isFinite(setting) && setting >= 0 && setting <= (key === 'temperature' ? 2 : 1), `invalid generationConfig.${key}`)
                if (canSample) result[key === 'topP' ? 'top_p' : key] = setting
                else dropSampling(key)
                break
            case 'topK':
            case 'frequencyPenalty':
            case 'presencePenalty':
                check(typeof setting === 'number' && Number.isFinite(setting), `invalid generationConfig.${key}`)
                dropSampling(key)
                break
            case 'stopSequences':
                if (isEmptyList(setting)) break
                check(Array.isArray(setting) && setting.every((item) => typeof item === 'string'), 'invalid generationConfig.stopSequences')
                result.stop_sequences = setting
                break
            case 'thinkingConfig': {
                if (setting == null) break
                const thinking = object(setting)
                check(thinking, 'generationConfig.thinkingConfig must be an object')
                for (const [option, v] of Object.entries(thinking)) {
                    if (option === 'includeThoughts') {
                        check(typeof v === 'boolean', 'invalid generationConfig.thinkingConfig.includeThoughts')
                        result.thinking_summaries = v ? 'auto' : 'none'
                    } else if (option === 'thinkingLevel') {
                        check(typeof v === 'string' && ['minimal', 'low', 'medium', 'high'].includes(v.toLowerCase()), 'invalid generationConfig.thinkingConfig.thinkingLevel')
                        result.thinking_level = v.toLowerCase()
                    } else {
                        check(false, `unsupported generationConfig.thinkingConfig.${safeName(option)}; use Thinking Level for reasoning depth`)
                    }
                }
                break
            }
            case 'responseMimeType':
                check(setting === 'text/plain' || setting === 'application/json', 'unsupported generationConfig.responseMimeType')
                break
            case 'responseSchema':
            case 'responseJsonSchema':
                break
            case 'candidateCount':
                check(setting === 1, 'unsupported generationConfig.candidateCount (only one candidate)')
                break
            case 'responseModalities':
                check(isEmptyList(setting) || (Array.isArray(setting) && setting.length === 1 && setting[0] === 'TEXT'),
                    'unsupported generationConfig.responseModalities (only text output)')
                break
            default:
                check(false, `unsupported generation option generationConfig.${safeName(key)}`)
        }
    }
    const { responseMimeType, responseSchema, responseJsonSchema } = config
    check(responseSchema == null || responseJsonSchema == null, 'generationConfig.responseSchema conflicts with generationConfig.responseJsonSchema')
    const schema = responseJsonSchema ?? responseSchema
    if (schema != null || responseMimeType === 'application/json') {
        check(responseMimeType !== 'text/plain', 'generationConfig.responseMimeType conflicts with the JSON schema')
        const schemaField = responseJsonSchema != null ? 'responseJsonSchema' : 'responseSchema'
        const jsonSchema = schema == null ? { type: 'object' } : object(schema)
        check(jsonSchema && Object.keys(jsonSchema).length, `generationConfig.${schemaField} must be a nonempty JSON schema object`)
        return { config: result, responseFormat: { type: 'text', mime_type: 'application/json', schema: responseSchema != null ? openApiSchema(jsonSchema) : jsonSchema } }
    }
    return { config: result, responseFormat: undefined }
}

/** Safe preview and submission shape: provider headers are constructed by the server. */
export function toVertexDeferredRequest(prepared: GeminiPreparedRequest, options: { omitSampling?: boolean } = {}) {
    const { modelId, headers, body } = prepared
    check(supportsVertexDeferredModel(modelId), 'the selected model does not support Deferred')
    const endpointMessage = 'a Vertex AI global endpoint is required (Google or a server-allowlisted HTTPS proxy)'
    let endpoint: ReturnType<typeof vertexBatchEndpointFromChatUrl>
    try {
        endpoint = vertexBatchEndpointFromChatUrl(prepared.url)
        const url = new URL(prepared.url)
        check(url.href === prepared.url && !url.hostname.endsWith('.') && !url.pathname.includes('//'), endpointMessage)
    } catch { throw new Error(`Gemini Deferred: ${endpointMessage}`) }
    const { apiRoot, parent } = endpoint
    check(apiRoot.endsWith('/v1') && parent.endsWith('/locations/global')
        && prepared.url === `${apiRoot}/${parent}/publishers/google/models/${modelId}:generateContent`, endpointMessage)
    check(isVertexDeferredHeaderValue(headers), `conflicting Shared Request Type header (${VERTEX_SHARED_REQUEST_TYPE_HEADER})`)
    let userProject: string | undefined
    for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase()
        if (key === VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()) continue
        if (key === 'x-goog-user-project') {
            check(!userProject && /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})$/.test(value), `invalid header ${name}`)
            userProject = value
        } else {
            check((key === 'content-type' && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim()))
                || (key === 'x-vertex-ai-llm-request-type' && value.trim() === 'shared'), `unsupported or conflicting header ${safeName(name)}`)
        }
    }
    for (const [key, value] of Object.entries(body)) {
        if (['contents', 'systemInstruction', 'generationConfig'].includes(key)) continue
        if (['safetySettings', 'tools'].includes(key) && isEmptyList(value)) continue
        if (key === 'toolConfig' && (value == null || isEmptyObject(value))) continue
        if (key === 'cachedContent' && (value == null || (typeof value === 'string' && !value.trim()))) continue
        check(false, `unsupported request option ${safeName(key)}`)
    }
    check(Array.isArray(body.contents) && body.contents.length > 0, 'at least one chat turn is required')
    const input = body.contents.map((content, index) => {
        const path = `contents[${index}]`
        const turn = object(content)
        check(turn && (turn.role === 'user' || turn.role === 'model'), `unsupported ${path}.role`)
        rejectExtra(turn, ['role', 'parts'], `${path}.`)
        return { type: turn.role === 'user' ? 'user_input' : 'model_output', content: inputParts(turn.parts, `${path}.parts`, turn.role === 'user') }
    })
    check(input.at(-1)?.type === 'user_input', 'the final input turn must be a user message (assistant prefills are unsupported)')
    const result: Record<string, unknown> = { model: modelId, input, service_tier: 'deferred', background: true, store: true }
    if (body.systemInstruction !== undefined) {
        const system = object(body.systemInstruction)
        check(system, 'invalid systemInstruction')
        rejectExtra(system, ['parts'], 'systemInstruction.')
        result.system_instruction = inputParts(system.parts, 'systemInstruction.parts').map((part) => (part as TextPart).text).join('')
    }
    const omitted: string[] = []
    const { config, responseFormat } = generationConfig(body.generationConfig, modelId, options.omitSampling === true, omitted)
    if (Object.keys(config).length) result.generation_config = config
    if (responseFormat) result.response_format = responseFormat
    check(new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_BODY_BYTES, 'request exceeds the 9.75 MiB limit')
    return {
        url: `${apiRoot}/${parent}/interactions`,
        method: 'POST' as const,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: result,
        omitted,
        userProject,
    }
}

// Interactions media is raw base64, not a data URL (the generic log stripper
// only knows about data URLs). Do not put inline attachments in logs/previews.
export function deferredInspectableBody(body: Record<string, unknown>): Record<string, unknown> {
    if (body.previous_interaction_id !== undefined) {
        const { previous_interaction_id: _, input: _input, ...safe } = body
        return { ...safe, input: '[tool results omitted]' }
    }
    const input = body.input as { type: string; content: (TextPart | MediaPart)[] }[]
    return { ...body, input: input.map((step) => ({ ...step, content: step.content.map((part) =>
        part.type === 'text' ? part : { ...part, data: '[inline data omitted]' }) })) }
}

const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const CALL_ID = /^[A-Za-z0-9_-]{1,256}$/
// Mirrors the server's declaration bound (server/node/deferred-jobs.cjs).
const MAX_TOOL_DESCRIPTION = 16384

export function deferredToolDefinitions(tools: AdapterToolDef[]) {
    check(tools.length > 0 && tools.length <= 32, 'tools must contain 1–32 declared functions')
    const names = new Set<string>()
    return tools.map(({ name, description, parameters }, index) => {
        check(TOOL_NAME.test(name) && !names.has(name), `invalid or repeated tools[${index}].name`)
        names.add(name)
        check(description === undefined || (typeof description === 'string' && description.length <= MAX_TOOL_DESCRIPTION),
            `tools[${index}].description must be bounded text`)
        check(object(parameters)?.type === 'object', `tools[${index}].parameters must be an object-root JSON schema`)
        return { type: 'function' as const, name, ...(description !== undefined && { description }), parameters }
    })
}

export function parseDeferredToolAction(value: unknown, schemas: ReadonlyMap<string, unknown>, priorIds: Set<string>): AdapterChatResponse {
    const action = object(value)
    check(action?.status === 'requires_action' && typeof action.id === 'string' && CALL_ID.test(action.id), 'invalid tool action journal')
    check(Array.isArray(action.steps) && action.steps.length > 0 && action.steps.length <= 32, 'tool action journal has an invalid step count')
    const ids = new Set<string>()
    const toolCalls = action.steps.map((step, index) => {
        const call = object(step)
        const path = `tool action steps[${index}]`
        check(call?.type === 'function_call' && typeof call.id === 'string' && CALL_ID.test(call.id)
            && !ids.has(call.id) && !priorIds.has(call.id), `invalid or repeated ${path}.id`)
        check(typeof call.name === 'string' && schemas.has(call.name), `undeclared ${path}.name`)
        const args = object(call.arguments)
        check(args, `invalid ${path}.arguments`)
        const required = object(schemas.get(call.name))?.required
        check(!Array.isArray(required) || required.every((key) => typeof key === 'string' && Object.hasOwn(args, key)), `missing required ${path}.arguments`)
        ids.add(call.id)
        return { id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) }
    })
    for (const id of ids) priorIds.add(id)
    return { text: '', toolCalls, providerEcho: action.id, raw: null }
}

export function deferredToolResultBody(initial: Record<string, unknown>, convo: AdapterChatMessage[]): Record<string, unknown> {
    const assistantIndex = convo.findLastIndex((message) => message.role === 'assistant')
    const action = convo[assistantIndex]
    check(action?.toolCalls?.length && typeof action.providerEcho === 'string', 'missing tool action for follow-up')
    const results = convo.slice(assistantIndex + 1)
    check(results.length === action.toolCalls.length, 'tool follow-up is missing results')
    const input = results.map((message, i) => {
        const call = action.toolCalls![i]
        check(message.role === 'tool' && message.toolCallId === call.id && message.name === call.name, 'tool follow-up contains mismatched results')
        return { type: 'function_result', call_id: call.id, name: call.name, result: [{ type: 'text', text: message.content }] }
    })
    const { system_instruction: _, input: _initialInput, ...defaults } = initial
    const body = { ...defaults, previous_interaction_id: action.providerEcho, input }
    check(new TextEncoder().encode(JSON.stringify(body)).byteLength <= MAX_BODY_BYTES, 'tool follow-up exceeds the 9.75 MiB limit')
    return body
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

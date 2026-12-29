import type { AdapterChatMessage, AdapterChatResponse, AdapterToolDef, AdapterUsage } from 'src/ts/preset/adapter/types'
import type { OpenAIChat } from '../index.svelte'
import { toAdapterMessage } from './modelPresetMessages'
import type { GeminiPreparedRequest } from 'src/ts/preset/adapter/googleGemini'
import { isVertexDeferredHeaderValue, supportsVertexDeferredModel, VERTEX_SHARED_REQUEST_TYPE_HEADER } from 'src/ts/preset/registry/vertexBatchTier'
import { vertexBatchEndpointFromChatUrl } from 'src/ts/preset/adapter/vertexEndpoint'
import { isProtectedRequestHeader, isValidCustomHeaderValue } from 'src/ts/preset/adapter/buildRequest'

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

function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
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

// GenerateContent's generationConfig uses camelCase and a separate response
// wrapper. Map the known names to the Interactions generation_config vocabulary
// and keep every other setting (and already-native generation_config fields)
// intact. Sampling is passed by default; only the explicit opt-in may omit it
// for models that do not support custom sampling.
function mapThinkingConfig(value: unknown, result: Record<string, unknown>): void {
    if (value == null) return
    const thinking = object(value)
    check(thinking, 'generationConfig.thinkingConfig must be an object')
    for (const [option, setting] of Object.entries(thinking)) {
        if (option === 'includeThoughts') {
            result.thinking_summaries = typeof setting === 'boolean' ? (setting ? 'auto' : 'none') : setting
        } else if (option === 'thinkingLevel') {
            result.thinking_level = typeof setting === 'string' ? setting.toLowerCase() : setting
        } else if (option === 'thinkingBudget') {
            result.thinking_budget = setting
        } else {
            setOwn(result, option, setting)
        }
    }
}

// GenerateContent generationConfig names -> Interactions generation_config names.
// Unknown names stay unchanged so free-form/plugin parameters are not renamed
// or dropped; policy/response-format fields are handled separately above.
const GENERATION_CONFIG_KEYS: Record<string, string> = {
    maxOutputTokens: 'max_output_tokens',
    topP: 'top_p',
    topK: 'top_k',
    frequencyPenalty: 'frequency_penalty',
    presencePenalty: 'presence_penalty',
    stopSequences: 'stop_sequences',
    candidateCount: 'candidate_count',
    responseModalities: 'response_modalities',
    responseLogprobs: 'response_logprobs',
    logprobs: 'logprobs',
    topLogprobs: 'top_logprobs',
    mediaResolution: 'media_resolution',
    enableEnhancedCivicAnswers: 'enable_enhanced_civic_answers',
    audioTimestamp: 'audio_timestamp',
    routingConfig: 'routing_config',
    speechConfig: 'speech_config',
}
const GENERATION_CONFIG_KEYS_REVERSE: Record<string, string> = Object.fromEntries(
    Object.entries(GENERATION_CONFIG_KEYS).map(([camel, native]) => [native, camel]),
)

function nativeGenerationKey(key: string): string {
    return GENERATION_CONFIG_KEYS[key] ?? key
}

function readPathValue(value: unknown, path: string[]): { has: boolean; value?: unknown } {
    let current: unknown = value
    for (const part of path) {
        if (current === null || typeof current !== 'object' || Array.isArray(current)
            || !Object.prototype.hasOwnProperty.call(current, part)) {
            return { has: false }
        }
        current = (current as Record<string, unknown>)[part]
    }
    return { has: true, value: current }
}

function generationConfigAliasPaths(path: string): string[][] {
    const parts = path.split('.')
    if (parts[0] !== 'generationConfig' && parts[0] !== 'generation_config') return [parts]
    if (parts[0] === 'generationConfig' && parts[1] === 'thinkingConfig' && parts.length === 3) {
        const mapped = parts[2] === 'includeThoughts' ? 'thinking_summaries'
            : parts[2] === 'thinkingLevel' ? 'thinking_level'
                : parts[2] === 'thinkingBudget' ? 'thinking_budget' : undefined
        if (mapped) return [parts, ['generation_config', mapped]]
    }
    const other = [...parts]
    other[0] = parts[0] === 'generationConfig' ? 'generation_config' : 'generationConfig'
    if (parts.length >= 2) {
        const key = parts[1]
        other[1] = parts[0] === 'generationConfig'
            ? (GENERATION_CONFIG_KEYS[key] ?? key)
            : (GENERATION_CONFIG_KEYS_REVERSE[key] ?? key)
    }
    return [parts, other]
}

function changedOverridePath(pre: Record<string, unknown>, post: Record<string, unknown>, path: string): boolean {
    return generationConfigAliasPaths(path).some((alias) => {
        const before = readPathValue(pre, alias)
        const after = readPathValue(post, alias)
        if (before.has !== after.has) return true
        return before.has && JSON.stringify(before.value) !== JSON.stringify(after.value)
    })
}

function exactPathChanged(pre: Record<string, unknown>, post: Record<string, unknown>, path: string): boolean {
    const parts = path.split('.')
    const before = readPathValue(pre, parts)
    const after = readPathValue(post, parts)
    if (before.has !== after.has) return true
    return before.has && JSON.stringify(before.value) !== JSON.stringify(after.value)
}

function collectOverrideLeaves(
    value: unknown,
    path: string[],
    leaves: { path: string[]; value: unknown }[],
): void {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
        for (const [key, child] of Object.entries(value)) collectOverrideLeaves(child, [...path, key], leaves)
        return
    }
    leaves.push({ path, value })
}

function setPathValue(target: Record<string, unknown>, path: string[], value: unknown): void {
    let current = target
    for (let i = 0; i < path.length - 1; i++) {
        const existing = object(current[path[i]])
        if (existing) {
            current = existing
        } else {
            const child: Record<string, unknown> = {}
            setOwn(current, path[i], child)
            current = child
        }
    }
    setOwn(current, path[path.length - 1], value)
}

/**
 * additionalParamsText is applied before request-body hooks, so its replay
 * must not overwrite a hook/plugin's newest value. Only keep override leaves
 * and deletes whose target path was unchanged between the pre-hook and
 * post-hook bodies. Nested siblings are preserved by the converter's deep
 * merge.
 */
export function filterAdditionalBodyOverrides(
    preBody: Record<string, unknown>,
    postBody: Record<string, unknown>,
    overrides: { body: Record<string, unknown>; deleted: string[] },
): { body: Record<string, unknown>; deleted: string[] } {
    const leaves: { path: string[]; value: unknown }[] = []
    for (const key of ['generationConfig', 'generation_config', 'response_format']) {
        if (!Object.prototype.hasOwnProperty.call(overrides.body, key)) continue
        collectOverrideLeaves(overrides.body[key], [key], leaves)
    }
    const body: Record<string, unknown> = {}
    for (const leaf of leaves) {
        const path = leaf.path.join('.')
        if (changedOverridePath(preBody, postBody, path)) continue
        setPathValue(body, leaf.path, leaf.value)
    }
    const deleted = overrides.deleted.filter((path) => {
        if (!path.startsWith('generationConfig.') && !path.startsWith('generation_config.')
            && !path.startsWith('response_format.')) return true
        const postHas = generationConfigAliasPaths(path).some((alias) => readPathValue(postBody, alias).has)
        return !postHas || !changedOverridePath(preBody, postBody, path)
    })
    // Hook/plugin changes are the newest layer: re-assert them over both
    // generation_config aliases so free-form overrides cannot clobber them.
    for (const root of ['generationConfig', 'generation_config', 'response_format']) {
        const postRoot = readPathValue(postBody, [root])
        if (postRoot.has) {
            const hookLeaves: { path: string[]; value: unknown }[] = []
            collectOverrideLeaves(postRoot.value, [root], hookLeaves)
            for (const leaf of hookLeaves) {
                if (exactPathChanged(preBody, postBody, leaf.path.join('.'))) {
                    setPathValue(body, leaf.path, leaf.value)
                }
            }
        }
        const preRoot = readPathValue(preBody, [root])
        if (preRoot.has) {
            const hookLeaves: { path: string[]; value: unknown }[] = []
            collectOverrideLeaves(preRoot.value, [root], hookLeaves)
            for (const leaf of hookLeaves) {
                if (!readPathValue(postBody, leaf.path).has) deleted.push(leaf.path.join('.'))
            }
        }
    }
    return { body, deleted }
}

function deletePath(obj: Record<string, unknown> | undefined, parts: string[]): void {
    if (!obj || parts.length === 0) return
    if (parts.some((part) => part.length === 0 || ['__proto__', 'constructor', 'prototype'].includes(part))) return
    let cur = obj
    for (let i = 0; i < parts.length - 1; i++) {
        const next = cur[parts[i]]
        if (next === null || typeof next !== 'object' || Array.isArray(next)) return
        cur = next as Record<string, unknown>
    }
    delete cur[parts[parts.length - 1]]
}

function mergeConfigDeep(target: Record<string, unknown>, source: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(source)) {
        const existing = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined
        const existingObject = object(existing)
        const valueObject = object(value)
        if (existingObject && valueObject) {
            const merged = { ...existingObject }
            mergeConfigDeep(merged, valueObject)
            setOwn(target, key, merged)
        } else {
            setOwn(target, key, value)
        }
    }
}

function applyOverrideDeletion(config: Record<string, unknown>, path: string, responseFormat: Record<string, unknown> | undefined): void {
    if (path.startsWith('generation_config.')) {
        deletePath(config, path.slice('generation_config.'.length).split('.'))
        return
    }
    if (path.startsWith('generationConfig.')) {
        const parts = path.slice('generationConfig.'.length).split('.')
        if (parts[0] === 'thinkingConfig' && parts.length >= 2) {
            const mapped = parts[1] === 'includeThoughts' ? 'thinking_summaries'
                : parts[1] === 'thinkingLevel' ? 'thinking_level'
                    : parts[1] === 'thinkingBudget' ? 'thinking_budget' : undefined
            if (mapped) {
                delete config[mapped]
                return
            }
        }
        const mapped = nativeGenerationKey(parts[0])
        if (parts.length === 1) {
            delete config[mapped]
            return
        }
        const holder = object(config[mapped])
        if (holder) deletePath(holder, parts.slice(1))
        return
    }
    if (path.startsWith('response_format.')) {
        deletePath(responseFormat, path.slice('response_format.'.length).split('.'))
    }
}

function mapGenerationConfig(
    value: unknown,
    nativeValue: unknown,
    model: string,
    omitSampling: boolean,
    omitted: string[],
): Record<string, unknown> {
    const config = value == null ? {} : object(value)
    check(config, 'generationConfig must be an object')
    const native = nativeValue == null ? {} : object(nativeValue)
    check(native, 'generation_config must be an object')
    const canSample = model.startsWith('gemini-3.1-') || model === 'gemini-3.5-flash'
    // topK and penalties are not supported by every Interactions target; the
    // explicit opt-in may omit them on any model. temperature/topP are only
    // unsupported on models that ignore custom sampling.
    const sampling = (key: string, alwaysUnsupported: boolean): boolean => {
        if (!omitSampling || (!alwaysUnsupported && canSample)) return false
        const path = `generationConfig.${key}`
        if (!omitted.includes(path)) omitted.push(path)
        return true
    }
    const result: Record<string, unknown> = {}
    for (const [key, setting] of Object.entries(config)) {
        switch (key) {
            case 'maxOutputTokens':
                result.max_output_tokens = setting
                break
            case 'seed':
                result.seed = setting
                break
            case 'temperature':
                if (!sampling(key, false)) result.temperature = setting
                break
            case 'topP':
                if (!sampling(key, false)) result.top_p = setting
                break
            case 'topK':
                if (!sampling(key, true)) result.top_k = setting
                break
            case 'frequencyPenalty':
                if (!sampling(key, true)) result.frequency_penalty = setting
                break
            case 'presencePenalty':
                if (!sampling(key, true)) result.presence_penalty = setting
                break
            case 'stopSequences':
                if (!isEmptyList(setting)) result.stop_sequences = setting
                break
            case 'candidateCount':
                result.candidate_count = setting
                break
            case 'responseModalities':
                if (!isEmptyList(setting)) result.response_modalities = setting
                break
            case 'thinkingConfig':
                mapThinkingConfig(setting, result)
                break
            case 'responseMimeType':
            case 'responseSchema':
            case 'responseJsonSchema':
                // Moved to the Interactions response_format wrapper.
                break
            default:
                // Unknown settings are user-owned parameters: never drop them.
                setOwn(result, GENERATION_CONFIG_KEYS[key] ?? key, setting)
        }
    }
    // Native generation_config keys are already in the wire vocabulary and
    // override the mapped GenerateContent values when both are present. Merge
    // nested objects so a native leaf never drops sibling mapped/plugin values.
    mergeConfigDeep(result, native)
    return result
}

function mapResponseFormat(value: unknown): Record<string, unknown> | undefined {
    if (value == null) return undefined
    const config = object(value)
    check(config, 'generationConfig must be an object')
    const { responseMimeType, responseSchema, responseJsonSchema } = config
    check(responseSchema == null || responseJsonSchema == null, 'generationConfig.responseSchema conflicts with generationConfig.responseJsonSchema')
    if (responseMimeType !== undefined && responseMimeType !== 'text/plain' && responseMimeType !== 'application/json') {
        check(false, 'unsupported generationConfig.responseMimeType')
    }
    const schema = responseJsonSchema ?? responseSchema
    if (schema != null || responseMimeType === 'application/json') {
        check(responseMimeType !== 'text/plain', 'generationConfig.responseMimeType conflicts with the JSON schema')
        const schemaField = responseJsonSchema != null ? 'responseJsonSchema' : 'responseSchema'
        const jsonSchema = schema == null ? { type: 'object' } : object(schema)
        check(jsonSchema && Object.keys(jsonSchema).length, `generationConfig.${schemaField} must be a nonempty JSON schema object`)
        return {
            type: 'text',
            mime_type: 'application/json',
            schema: responseSchema != null ? openApiSchema(jsonSchema) : jsonSchema,
        }
    }
    return undefined
}

/** Safe preview and submission shape: provider headers are constructed by the server. */
export function toVertexDeferredRequest(
    prepared: GeminiPreparedRequest,
    options: {
        omitSampling?: boolean
        additionalBodyOverrides?: { body: Record<string, unknown>; deleted: string[] }
    } = {},
) {
    const { modelId, headers, body } = prepared
    check(supportsVertexDeferredModel(modelId), 'the selected model does not support Deferred')
    const endpointMessage = 'a Vertex AI global endpoint is required (Google or a custom HTTPS base)'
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
    const customHeaders: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase()
        if (key === VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()) continue
        if (key === 'x-vertex-ai-llm-request-type') {
            check(value.trim() === 'shared', `unsupported or conflicting header ${safeName(name)}`)
            continue
        }
        if (key === 'content-type') {
            check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim()), `unsupported or conflicting header ${safeName(name)}`)
            continue
        }
        if (key === 'x-goog-user-project') {
            check(!userProject && /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})$/.test(value), `invalid header ${safeName(name)}`)
            userProject = value
            Object.defineProperty(customHeaders, 'x-goog-user-project', {
                value, writable: true, enumerable: true, configurable: true,
            })
            continue
        }
        check(!isProtectedRequestHeader(name), `unsupported or conflicting header ${safeName(name)}`)
        check(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && isValidCustomHeaderValue(value), `invalid header ${safeName(name)}`)
        Object.defineProperty(customHeaders, name, {
            value, writable: true, enumerable: true, configurable: true,
        })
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
    const extras: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(body)) {
        if (['contents', 'systemInstruction', 'generationConfig', 'generation_config', 'response_format'].includes(key)) continue
        if (['model', 'input', 'system_instruction', 'previous_interaction_id'].includes(key)) {
            check(false, `request field ${safeName(key)} is controlled by Deferred`)
        }
        if (key === 'service_tier') {
            check(value === 'deferred', 'service_tier is controlled by Deferred')
            continue
        }
        if (key === 'background') {
            check(value === true, 'background is controlled by Deferred')
            continue
        }
        if (key === 'store') {
            check(value === true, 'store is controlled by Deferred')
            continue
        }
        if (key === 'stream') {
            check(value === undefined || value === false, 'stream is not supported by Deferred')
            continue
        }
        if (key === 'tools') {
            check(isEmptyList(value), 'tools are controlled by the declared tool list')
            continue
        }
        if (key === 'toolConfig') {
            check(value == null || isEmptyObject(value), 'toolConfig is not supported by Deferred')
            continue
        }
        if (key === 'safetySettings' && isEmptyList(value)) continue
        if (key === 'cachedContent' && (value == null || (typeof value === 'string' && !value.trim()))) continue
        Object.defineProperty(extras, key, { value, writable: true, enumerable: true, configurable: true })
    }
    const result: Record<string, unknown> = { model: modelId, input, service_tier: 'deferred', background: true, store: true, ...extras }
    if (body.systemInstruction !== undefined) {
        const system = object(body.systemInstruction)
        check(system, 'invalid systemInstruction')
        rejectExtra(system, ['parts'], 'systemInstruction.')
        result.system_instruction = inputParts(system.parts, 'systemInstruction.parts').map((part) => (part as TextPart).text).join('')
    }
    const omitted: string[] = []
    const config = mapGenerationConfig(body.generationConfig, body.generation_config, modelId, options.omitSampling === true, omitted)
    let responseFormat = mapResponseFormat(body.generationConfig)
    if (body.response_format != null) {
        const nativeFormat = object(body.response_format)
        check(nativeFormat, 'response_format must be an object')
        responseFormat = { ...(responseFormat ?? {}), ...nativeFormat }
    }
    const overrides = options.additionalBodyOverrides
    if (overrides) {
        for (const path of overrides.deleted) applyOverrideDeletion(config, path, responseFormat)
        const overrideCamel = overrides.body.generationConfig
        const overrideNative = overrides.body.generation_config
        if (overrideCamel != null || overrideNative != null) {
            const overrideConfig = mapGenerationConfig(
                overrideCamel, overrideNative, modelId, options.omitSampling === true, omitted,
            )
            mergeConfigDeep(config, overrideConfig)
        }
        const overrideFormat = mapResponseFormat(overrideCamel)
        const nativeOverrideFormat = overrides.body.response_format == null ? undefined : object(overrides.body.response_format)
        if (overrides.body.response_format != null && !nativeOverrideFormat) check(false, 'response_format must be an object')
        if (overrideFormat || nativeOverrideFormat) {
            const merged = responseFormat ? { ...responseFormat } : {}
            if (overrideFormat) mergeConfigDeep(merged, overrideFormat)
            if (nativeOverrideFormat) mergeConfigDeep(merged, nativeOverrideFormat)
            responseFormat = merged
        }
        const overrideConfig = overrideCamel == null ? undefined : object(overrideCamel)
        if (overrideConfig && Object.hasOwn(overrideConfig, 'responseMimeType')
            && overrideConfig.responseMimeType === 'text/plain'
            && overrideConfig.responseSchema == null && overrideConfig.responseJsonSchema == null
            && !nativeOverrideFormat) {
            responseFormat = undefined
        }
    }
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
        customHeaders,
        baseUrl: apiRoot,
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

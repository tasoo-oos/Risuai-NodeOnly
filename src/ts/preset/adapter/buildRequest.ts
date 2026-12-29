import type { ModelPreset, ResolvedModelProfileSnapshot } from '../types'
import { appendQuery, applyAuth } from './auth'
import { ModelPresetAdapterError } from './error'
import type { AdapterPreparedRequest, AdapterRequestContext } from './types'
import {
    buildVertexGeminiEndpointUrl,
    buildVertexOpenAIEndpointUrl,
    resolveVertexProject,
    VERTEX_CUSTOM_PATH_LOCATION,
    VERTEX_CUSTOM_PATH_PROJECT,
    VERTEX_SERVICE_ACCOUNT_JSON_KEY,
    type VertexEndpointInput,
} from './vertexEndpoint'

const UNSAFE_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const REQUEST_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_REQUEST_HEADER_NAME = 64
const UNSAFE_HEADER_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_CUSTOM_HEADER_VALUE = 8192
const MAX_CUSTOM_HEADERS = 64
const MAX_CUSTOM_HEADER_TOTAL = 32 * 1024
const PROTECTED_REQUEST_HEADERS = new Set([
    'authorization', 'proxy-authorization', 'x-goog-api-key', 'x-api-key', 'api-key',
    'cookie', 'set-cookie', 'host', 'connection', 'keep-alive', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'content-length', 'content-type',
    'x-vertex-ai-llm-shared-request-type', 'x-vertex-ai-llm-request-type', 'x-goog-request-params',
])
export const REDACTED_REQUEST_HEADER = '[REDACTED]'

function safeHeaderName(name: string): string {
    return REQUEST_HEADER_NAME.test(name) ? name : '[invalid header]'
}

function isProviderControlledHeader(name: string): boolean {
    const lower = name.toLowerCase()
    return PROTECTED_REQUEST_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('risu-')
}

/** Headers the transport/provider owns, plus unsafe/oversized names a preset may never inject. */
export function isProtectedRequestHeader(name: string): boolean {
    return isProviderControlledHeader(name) || name.length > MAX_REQUEST_HEADER_NAME
        || UNSAFE_HEADER_NAMES.has(name.toLowerCase())
}

/** Match the server's gateway-header boundary: printable ASCII, bounded size. */
export function isValidCustomHeaderValue(value: unknown): boolean {
    return typeof value === 'string' && value.length <= MAX_CUSTOM_HEADER_VALUE && /^[\x20-\x7e]*$/.test(value)
}

/** Safe, non-provider headers to forward on gateway calls (never credentials/GCS/OAuth). */
export function pickCustomRequestHeaders(headers: Record<string, string> | undefined): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (isProviderControlledHeader(name)) continue
        if (typeof value !== 'string' || name.length > MAX_REQUEST_HEADER_NAME
            || UNSAFE_HEADER_NAMES.has(name.toLowerCase())
            || !REQUEST_HEADER_NAME.test(name) || !isValidCustomHeaderValue(value)) {
            throw new ModelPresetAdapterError(
                'invalid-request',
                `Invalid custom request header ${safeHeaderName(name)}`,
                { retryable: false, fallbackEligible: false },
            )
        }
        Object.defineProperty(result, name, { value, writable: true, enumerable: true, configurable: true })
    }
    if (Object.keys(result).length > MAX_CUSTOM_HEADERS
        || Object.entries(result).reduce((total, [name, value]) => total + name.length + value.length, 0) > MAX_CUSTOM_HEADER_TOTAL) {
        throw new ModelPresetAdapterError(
            'invalid-request',
            'Too many or too large custom request headers',
            { retryable: false, fallbackEligible: false },
        )
    }
    return result
}

/** Display/log copy: header names stay visible, values never do. */
export function redactHeaderValues(headers: Record<string, string> | undefined): Record<string, string> {
    const result: Record<string, string> = {}
    for (const name of Object.keys(headers ?? {})) {
        Object.defineProperty(result, name, {
            value: REDACTED_REQUEST_HEADER, writable: true, enumerable: true, configurable: true,
        })
    }
    return result
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Remove supplied header values from gateway-derived text in one bounded pass.
 * Replacing the complete alternation once (never re-scanning the replacement)
 * prevents a short/one-character value from amplifying repeated replacements.
 */
export function redactHeaderValuesFromText(
    text: string,
    headers: Record<string, string> | undefined,
    replacement = REDACTED_REQUEST_HEADER,
): string {
    if (!text) return text
    const values = [...new Set(Object.values(headers ?? {})
        .filter((value): value is string => typeof value === 'string' && value.length > 0))]
    if (values.length === 0) return text
    values.sort((a, b) => b.length - a.length)
    return text.replace(new RegExp(values.map(escapeRegExp).join('|'), 'g'), replacement)
}

function safeParamPath(key: string): string[] | null {
    const parts = key.split('.')
    return parts.every((part) => part.length > 0 && !UNSAFE_PARAM_KEYS.has(part)) ? parts : null
}

function defineParamValue(obj: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
}

// Object.assign hits the __proto__ setter and silently re-parents the target.
// Define each own data property instead; nested JSON keys (constructor,
// prototype, __proto__ as literal data) stay intact without prototype traversal.
function assignOwnData(target: Record<string, unknown>, source: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(source)) defineParamValue(target, key, value)
}

export function buildPreparedRequest(ctx: AdapterRequestContext): AdapterPreparedRequest {
    return applyAuth(buildUnauthenticatedRequest(ctx), ctx.preset.profileSnapshot.auth, ctx.credential)
}

/** Build wire options without auth when the durable server job owns credentials. */
export function buildUnauthenticatedRequest(ctx: Omit<AdapterRequestContext, 'credential'>): AdapterPreparedRequest {
    const snapshot = ctx.preset.profileSnapshot
    const baseUrl = resolveEndpointUrl(snapshot, ctx.preset.userValues, ctx.serviceAccountJson)

    const body: Record<string, unknown> = structuredClone({
        ...(snapshot.defaults ?? {}),
        ...(snapshot.bodyTemplate ?? {}),
    })
    // Headers never depend on the body, so they are built by the same helper
    // the Vertex batch pre-check uses (see buildPresetHeaders).
    const headers = buildPresetHeaders(ctx.preset)
    const queryAdditions: Array<[string, string]> = []

    const userValues = ctx.preset.userValues
    for (const field of snapshot.schema) {
        if (!field.mapsTo) continue
        const effective = pickEffective(userValues, field.key, field.default)
        // Treat an empty string as "unset": a combobox/text field cleared back
        // to blank leaves '' in userValues, and sending e.g. reasoning_effort:''
        // is rejected by providers (no enum match). Skip it like undefined.
        if (effective === undefined || effective === '') continue
        switch (field.mapsTo.target) {
            case 'body':
                setNested(body, field.mapsTo.path, effective)
                break
            case 'query':
                queryAdditions.push([field.mapsTo.path, String(effective)])
                break
            case 'header':
                // Applied by buildPresetHeaders.
            case 'auth':
            case 'custom':
                // 'auth' values flow through applyAuth via credential; 'custom' is adapter-specific.
                break
        }
    }

    if (ctx.preset.customBody) {
        assignOwnData(body, structuredClone(ctx.preset.customBody))
    }
    // Freeform "additional parameters" textarea (legacy customModels syntax).
    // Routes `header::` prefix to headers (buildPresetHeaders), everything else
    // to body. Sits AFTER customBody so user-typed overrides have the final
    // say, but BEFORE applyAuth so auth headers cannot be hijacked.
    const additionalText = ctx.preset.additionalParamsText
    if (typeof additionalText === 'string' && additionalText.trim().length > 0) {
        applyAdditionalParamsText(body, undefined, additionalText)
    }

    let url = baseUrl
    for (const [k, v] of queryAdditions) {
        url = appendQuery(url, k, v)
    }

    return {
        method: 'POST',
        url,
        headers,
        body,
    }
}

/**
 * The non-auth request headers `buildPreparedRequest` sends for this preset, in
 * the same order: header template, header-mapped schema fields, customHeaders,
 * then `header::` lines of additionalParamsText. No credential, endpoint or body
 * work, so callers can inspect the headers before preparing a request.
 *
 * Header names are case-insensitive on the wire, so each layer replaces (or,
 * for `{{none}}`, deletes) any earlier key of the same name regardless of case.
 * Merging by exact key would leave two keys that fetch() joins into one
 * comma-separated value ("batch, flex") while the server-side job transport
 * keeps only the last one — the same preset would send different headers.
 */
export function buildPresetHeaders(preset: ModelPreset): Record<string, string> {
    const snapshot = preset.profileSnapshot
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(snapshot.headerTemplate ?? {})) {
        setHeader(headers, name, value)
    }
    const userValues = preset.userValues ?? {}
    for (const field of snapshot.schema ?? []) {
        if (field?.mapsTo?.target !== 'header' || typeof field.mapsTo.path !== 'string') continue
        const effective = pickEffective(userValues, field.key, field.default)
        if (effective === undefined || effective === '') continue
        setHeader(headers, field.mapsTo.path, String(effective))
    }
    for (const [name, value] of Object.entries(preset.customHeaders ?? {})) {
        setHeader(headers, name, value)
    }
    const additionalText = preset.additionalParamsText
    if (typeof additionalText === 'string' && additionalText.trim().length > 0) {
        applyAdditionalParamsText(undefined, headers, additionalText)
    }
    return headers
}

function deleteHeader(headers: Record<string, string>, name: string): void {
    const normalized = name.toLowerCase()
    for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === normalized) delete headers[existing]
    }
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
    deleteHeader(headers, name)
    Object.defineProperty(headers, name, { value, writable: true, enumerable: true, configurable: true })
}

function resolveEndpointUrl(
    snapshot: ResolvedModelProfileSnapshot,
    userValues: Record<string, unknown>,
    serviceAccountJson?: string,
): string {
    // Endpoint override primitive: a schema field with
    // `mapsTo: { target: 'custom', path: 'endpointUrl' }` lets users plug in
    // a base URL on profiles that ship with an empty endpoint.url
    // (e.g. openai-compatible:custom). Migration analyzer writes this value
    // into `userValues.endpointUrl` for custom OpenAI-compatible providers.
    // Vertex kinds assemble their URL from project/location, so an absent or
    // blank `endpointUrl` field there means "no override → assemble", not an
    // error. For other kinds (e.g. openai-compatible:custom whose only URL
    // source IS this field) a present-but-empty override stays a hard error.
    const overrideOptional =
        snapshot.endpoint.kind === 'vertex-openai' || snapshot.endpoint.kind === 'vertex-gemini'
    const override = pickEndpointOverride(snapshot, userValues)
    if (override !== undefined && !(overrideOptional && override.trim().length === 0)) {
        if (override.length === 0) {
            throw new ModelPresetAdapterError(
                'invalid-request',
                'Endpoint URL override is empty',
                { retryable: false },
            )
        }
        return override
    }
    if (snapshot.endpoint.kind === 'static') {
        if (!snapshot.endpoint.url) {
            throw new ModelPresetAdapterError(
                'invalid-request',
                'Endpoint URL is missing in profile snapshot',
                { retryable: false },
            )
        }
        return snapshot.endpoint.url
    }
    if (snapshot.endpoint.kind === 'vertex-openai') {
        return buildVertexOpenAIEndpointUrl(
            resolveVertexEndpointInput(snapshot, userValues, serviceAccountJson),
        )
    }
    if (snapshot.endpoint.kind === 'vertex-gemini') {
        return buildVertexGeminiEndpointUrl(
            resolveVertexEndpointInput(snapshot, userValues, serviceAccountJson),
        )
    }
    throw new ModelPresetAdapterError(
        'unsupported',
        `Endpoint kind '${snapshot.endpoint.kind}' is not supported by the shared request builder yet`,
        { retryable: false },
    )
}

// Resolve the { project, location } pair for either Vertex endpoint kind.
// project: explicit custom.project wins; when blank it is recovered from the
// Service Account JSON's `project_id` (resolveVertexProject throws a clear
// invalid-request if neither is available). location: custom.location, or
// 'global' when the schema default is absent / the field was cleared to blank.
//
// SA JSON source: `credentialServiceAccountJson` (threaded by
// prepareAdapterRequest from the credential that actually authenticated, per
// `buildModelPresetCredential`'s apiKeyRef → inlineCredential → userValue order)
// wins, so the URL names the project the token belongs to. The userValues field
// is only a fallback: with a pooled / inline key it can hold a stale leftover
// string that must not shadow the real credential. In direct mode both are the
// same string.
function resolveVertexEndpointInput(
    snapshot: ResolvedModelProfileSnapshot,
    userValues: Record<string, unknown>,
    credentialServiceAccountJson?: string,
): VertexEndpointInput {
    const explicitProject = pickCustomString(snapshot, userValues, VERTEX_CUSTOM_PATH_PROJECT)
    const rawLocation = pickCustomString(snapshot, userValues, VERTEX_CUSTOM_PATH_LOCATION)
    const location =
        typeof rawLocation === 'string' && rawLocation.trim().length > 0 ? rawLocation : 'global'
    const serviceAccountJson =
        typeof credentialServiceAccountJson === 'string'
            && credentialServiceAccountJson.trim().length > 0
            ? credentialServiceAccountJson
            : userValues[VERTEX_SERVICE_ACCOUNT_JSON_KEY]
    const project = resolveVertexProject(explicitProject, serviceAccountJson)
    return { project, location }
}

function pickEndpointOverride(
    snapshot: ResolvedModelProfileSnapshot,
    userValues: Record<string, unknown>,
): string | undefined {
    return pickCustomString(snapshot, userValues, 'endpointUrl')
}

function pickCustomString(
    snapshot: ResolvedModelProfileSnapshot,
    userValues: Record<string, unknown>,
    path: string,
): string | undefined {
    for (const field of snapshot.schema) {
        if (field.mapsTo?.target !== 'custom') continue
        if (field.mapsTo.path !== path) continue
        const value = pickEffective(userValues, field.key, field.default)
        if (typeof value === 'string') return value
    }
    return undefined
}

function pickEffective(
    userValues: Record<string, unknown>,
    key: string,
    fallback: unknown,
): unknown {
    if (Object.prototype.hasOwnProperty.call(userValues, key)) {
        const value = userValues[key]
        if (value !== undefined) return value
    }
    return fallback
}

function setNested(obj: Record<string, unknown>, path: string, value: unknown): void {
    const parts = safeParamPath(path)
    if (!parts) return
    let cur: Record<string, unknown> = obj
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]
        const next = Object.prototype.hasOwnProperty.call(cur, part) ? cur[part] : undefined
        if (typeof next !== 'object' || next === null || Array.isArray(next)) {
            const child: Record<string, unknown> = {}
            defineParamValue(cur, part, child)
            cur = child
            continue
        }
        cur = cur[part] as Record<string, unknown>
    }
    defineParamValue(cur, parts[parts.length - 1], value)
}

function deleteNested(obj: Record<string, unknown>, path: string): void {
    const parts = safeParamPath(path)
    if (!parts) return
    let cur: Record<string, unknown> = obj
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]
        if (!Object.prototype.hasOwnProperty.call(cur, part)) return
        const next = cur[part]
        if (typeof next !== 'object' || next === null || Array.isArray(next)) return
        cur = next as Record<string, unknown>
    }
    delete cur[parts[parts.length - 1]]
}

// Apply the freeform textarea (one entry per line) to body+headers.
// Mirrors the legacy customModels params syntax (see process/request/shared.ts
// applyAdditionalParameters) so existing users' muscle memory carries over:
//   key=value           — body[key] = auto-typed value
//   key.path=value      — body[key][path] = value (dot-notation supported)
//   key=json::{...}     — body[key] = JSON.parse(...)
//   header::Name=value  — headers[Name] = value
//   key={{none}}        — delete body[key] (or headers if header:: prefix)
// Implemented inline (not via shared.ts import) to avoid pulling
// getDatabase into the adapter, which causes a Vite SSR cycle.
// Body and header entries are independent, so either side can be applied alone
// (pass undefined to skip it); buildPresetHeaders applies only the headers.
function applyAdditionalParamsText(
    body: Record<string, unknown> | undefined,
    headers: Record<string, string> | undefined,
    text: string,
    onBody?: (op: 'set' | 'delete', key: string) => void,
): void {
    for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (line.length === 0 || line.startsWith('#')) continue
        const eqIdx = line.indexOf('=')
        if (eqIdx <= 0) continue
        const key = line.slice(0, eqIdx).trim()
        const value = line.slice(eqIdx + 1)
        if (key.length === 0) continue

        if (key.startsWith('header::')) {
            if (!headers) continue
            if (value === '{{none}}') deleteHeader(headers, key.slice(8))
            else setHeader(headers, key.slice(8), value)
            continue
        }
        if (!body) continue
        if (value === '{{none}}') {
            deleteNested(body, key)
            onBody?.('delete', key)
            continue
        }
        if (value.startsWith('json::')) {
            try {
                setNested(body, key, JSON.parse(value.slice(6)))
                onBody?.('set', key)
            } catch {}
            continue
        }
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            setNested(body, key, value.slice(1, -1))
            onBody?.('set', key)
            continue
        }
        if (value === 'true' || value === 'false') {
            setNested(body, key, value === 'true')
            onBody?.('set', key)
            continue
        }
        if (value === 'null') {
            setNested(body, key, null)
            onBody?.('set', key)
            continue
        }
        const num = Number(value)
        setNested(body, key, Number.isNaN(num) ? value : num)
        onBody?.('set', key)
    }
}

/** Typed body-only view of additionalParamsText (plus paths it deleted). */
export function additionalParamsBodyOverrides(text: string | undefined): {
    body: Record<string, unknown>
    deleted: string[]
} {
    const body: Record<string, unknown> = {}
    const deleted: string[] = []
    if (typeof text === 'string' && text.trim().length > 0) {
        applyAdditionalParamsText(body, undefined, text, (op, key) => {
            if (op === 'delete') deleted.push(key)
        })
    }
    return { body, deleted }
}

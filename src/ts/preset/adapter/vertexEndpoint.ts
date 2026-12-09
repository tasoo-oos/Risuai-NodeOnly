import { ModelPresetAdapterError } from './error'

/**
 * Canonical `mapsTo.custom.path` identifiers consumed by the vertex-openai
 * endpoint resolver in `buildRequest.ts`. Registry profiles must use these
 * exact values to route project/location through to the URL builder.
 */
export const VERTEX_CUSTOM_PATH_PROJECT = 'project'
export const VERTEX_CUSTOM_PATH_LOCATION = 'location'

export interface VertexEndpointInput {
    project: string
    location: string
}

/**
 * Builds the Vertex AI OpenAI-compatible Chat Completions endpoint URL.
 * See https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/openai
 *
 * Regional locations use a `{location}-aiplatform.googleapis.com` host;
 * the `global` location uses the unprefixed `aiplatform.googleapis.com` host.
 */
export function buildVertexOpenAIEndpointUrl(input: VertexEndpointInput): string {
    return `${vertexBase(input)}/endpoints/openapi/chat/completions`
}

/**
 * Builds the Vertex AI native Gemini base endpoint URL (up to
 * `.../publishers/google/models`). The google-gemini adapter appends
 * `/{modelId}:generateContent` (or `:streamGenerateContent`) itself, so this
 * builder intentionally stops at the publisher/models segment with no trailing
 * slash — mirroring `buildVertexOpenAIEndpointUrl`'s host/projects/locations
 * rules, differing only in the path tail.
 */
export function buildVertexGeminiEndpointUrl(input: VertexEndpointInput): string {
    return `${vertexBase(input)}/publishers/google/models`
}

/**
 * Shared `https://{host}/v1/projects/{project}/locations/{location}` prefix
 * used by both Vertex endpoint builders. Regional locations use a
 * `{location}-aiplatform.googleapis.com` host; the `global` location uses the
 * unprefixed `aiplatform.googleapis.com` host.
 */
function vertexBase(input: VertexEndpointInput): string {
    const project = sanitize(input.project, 'project')
    // Vertex location ids are lowercase ('us-central1', 'global'); normalize a
    // typed 'US-Central1' / 'Global' so the resource path is valid and 'global'
    // still selects the unprefixed host.
    const location = sanitize(input.location, 'location').toLowerCase()
    const host =
        location === 'global'
            ? 'aiplatform.googleapis.com'
            : `${location}-aiplatform.googleapis.com`
    return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}`
}

/**
 * The schema key that carries the raw Service Account JSON string in a vertex
 * preset's `userValues`. Both vertex base providers map this field to
 * `auth.apiKey`; here we read the same raw value only to recover `project_id`.
 */
export const VERTEX_SERVICE_ACCOUNT_JSON_KEY = 'serviceAccountJson'

/**
 * Resolves the GCP project for a Vertex endpoint URL.
 *
 * Precedence: an explicit, non-empty `project` wins; otherwise the
 * `project_id` field is read out of the Service Account JSON. This only parses
 * the JSON to recover the project string — credential/token exchange stays in
 * `resolveAdapterCredential` and is untouched here. A missing project with an
 * unparseable / project_id-less SA JSON throws a clear invalid-request.
 */
export function resolveVertexProject(
    explicitProject: string | undefined,
    serviceAccountJson: unknown,
): string {
    if (typeof explicitProject === 'string' && explicitProject.trim().length > 0) {
        return explicitProject.trim()
    }
    const extracted = extractProjectIdFromServiceAccount(serviceAccountJson)
    if (extracted !== undefined) return extracted
    throw invalid(
        'Could not determine the Vertex project — check the Service Account JSON (it must contain a "project_id") or set Project ID explicitly',
    )
}

function extractProjectIdFromServiceAccount(serviceAccountJson: unknown): string | undefined {
    if (typeof serviceAccountJson !== 'string' || serviceAccountJson.trim().length === 0) {
        return undefined
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(serviceAccountJson)
    } catch {
        return undefined
    }
    if (parsed === null || typeof parsed !== 'object') return undefined
    const projectId = (parsed as Record<string, unknown>).project_id
    if (typeof projectId === 'string' && projectId.trim().length > 0) {
        return projectId.trim()
    }
    return undefined
}

/**
 * Vertex AI batch prediction endpoint derived from a prepared Gemini chat URL.
 * `apiRoot` keeps an optional gateway path prefix (static endpointUrl) and the
 * `/v1` (or `/v1beta1`) segment; `parent` is the project/location resource that
 * batchPredictionJobs is created under.
 */
export interface VertexBatchEndpoint {
    apiRoot: string
    parent: string
    jobsUrl: string
}

// Requires the publisher/models segment so a generic Google URL (or an AI
// Studio URL) can never be mistaken for a Vertex native Gemini endpoint.
const VERTEX_BATCH_ENDPOINT_RE =
    /^(https:\/\/[^/?#]+(?:\/[^?#]*?)?\/v1(?:beta1)?)\/(projects\/([^/?#]+)\/locations\/([^/?#]+))\/publishers\/google\/models(?:[/:]|$)/

// Project segments may contain '.' (project ids can), but never '..'; locations
// are the same shape the online URL builder accepts.
const PROJECT_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]*$/
const BATCH_MODEL_ID_REJECT = /[/?#\\:%\s\x00-\x1f\x7f]/

export function vertexBatchEndpointFromChatUrl(chatUrl: string): VertexBatchEndpoint {
    if (typeof chatUrl !== 'string') throw invalid(BATCH_ENDPOINT_MESSAGE)
    const match = VERTEX_BATCH_ENDPOINT_RE.exec(chatUrl)
    if (!match) throw invalid(BATCH_ENDPOINT_MESSAGE)
    const apiRoot = match[1]
    const project = match[3]
    // Vertex location ids are lowercase and the server only accepts that form.
    // vertexBase already lowercases; a static endpointUrl override may not, so
    // the batch resource name is normalized here too rather than rejected.
    const location = match[4].toLowerCase()
    // Only apiRoot + parent are reused for the jobs URL; the discarded
    // `/{model}:generateContent` tail (where encodeURIComponent turns a
    // versioned id like `gemini-2.5-flash@001` into `%40`) is not checked.
    if (hasUnsafeBatchUrlPrefix(`${apiRoot}/${match[2]}`)) throw invalid(BATCH_ENDPOINT_MESSAGE)
    if (!PROJECT_SEGMENT_RE.test(project) || project.includes('..')
        || !ALLOWED.test(location) || isDotSegment(project) || isDotSegment(location)) {
        throw invalid(BATCH_ENDPOINT_MESSAGE)
    }
    const parent = `projects/${project}/locations/${location}`
    return {
        apiRoot,
        parent,
        jobsUrl: `${apiRoot}/${parent}/batchPredictionJobs`,
    }
}

// Backslashes and percent-encoding are normalized by the WHATWG URL parser
// before fetch() sends the request, so a '..' hidden behind them could escape
// the apiRoot path (and carry the Bearer token elsewhere). Whitespace/control
// characters and userinfo in the authority are rejected for the same reason.
// `prefix` is the retained `https://host[/gateway]/v1/projects/P/locations/L`.
function hasUnsafeBatchUrlPrefix(prefix: string): boolean {
    if (/[\\%]/.test(prefix)) return true
    if (/[\s\x00-\x1f\x7f]/.test(prefix)) return true
    const withoutScheme = prefix.replace(/^https:\/\//, '')
    const authority = withoutScheme.split(/[/?#]/)[0]
    if (authority.includes('@')) return true
    const path = prefix.replace(/^https:\/\/[^/?#]+/, '')
    return path.split('/').some(isDotSegment)
}

const BATCH_ENDPOINT_MESSAGE =
    'Vertex batch needs a Vertex AI Gemini endpoint (…/v1/projects/PROJECT/locations/LOCATION/publishers/google/models)'

export function vertexBatchModelPath(modelId: string): string {
    if (typeof modelId !== 'string' || modelId.trim().length === 0 || isDotSegment(modelId)) {
        throw invalid('Vertex batch needs a Gemini model id')
    }
    // Builds the BatchPredictionJob.model resource name
    // (publishers/google/models/{id}), not a URL; reject characters that could
    // make the provider parse a different resource.
    if (BATCH_MODEL_ID_REJECT.test(modelId)) {
        throw invalid(`Vertex batch model id '${modelId}' contains invalid characters`)
    }
    return `publishers/google/models/${modelId}`
}

function isDotSegment(segment: string): boolean {
    return segment === '.' || segment === '..'
}

// ASCII only: with the `u` flag `i` would also fold e.g. U+017F 'ſ' to 's',
// letting a non-ASCII id through that no Vertex host or the server accepts.
const ALLOWED = /^[A-Za-z0-9][A-Za-z0-9-]*$/

function sanitize(value: string, field: string): string {
    if (typeof value !== 'string') {
        throw invalid(`Vertex ${field} must be a string`)
    }
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        throw invalid(`Vertex ${field} is required`)
    }
    if (!ALLOWED.test(trimmed)) {
        throw invalid(
            `Vertex ${field} '${trimmed}' contains invalid characters (allowed: alphanumerics and '-')`,
        )
    }
    return trimmed
}

function invalid(message: string): ModelPresetAdapterError {
    return new ModelPresetAdapterError('invalid-request', message, {
        retryable: false,
        fallbackEligible: false,
    })
}

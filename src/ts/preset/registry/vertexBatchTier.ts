// Vertex Gemini batch prediction is selected per preset with the shared-request-
// type header. Like the Anthropic batch tier, the "Batch" option and the output
// URI field are injected when a profile snapshot is resolved: the bundled
// registry is a generated snapshot of the upstream registry (rewritten by the
// next resync), and a synced remote catalog replaces it at runtime anyway.
//
// The `batchOutputUri` field maps to `custom`, so `buildPreparedRequest` ignores
// it and the value never reaches the online generateContent request.
import type {
    AdapterKind,
    ModelPreset,
    RegistryFieldSchema,
    RegistryUiField,
    ResolvedModelProfileSnapshot,
} from '../types'
import { buildPresetHeaders } from '../adapter/buildRequest'
import { resolveWireModelId } from '../adapter/wireInvariants'

export const VERTEX_BATCH_SHARED_REQUEST_TYPE = 'batch'
export const VERTEX_DEFERRED_SHARED_REQUEST_TYPE = 'deferred'
export const VERTEX_SHARED_REQUEST_TYPE_HEADER = 'X-Vertex-AI-LLM-Shared-Request-Type'
export const VERTEX_BATCH_OUTPUT_URI_KEY = 'batchOutputUri'

const SHARED_REQUEST_TYPE_KEY = 'sharedRequestType'
const BATCH_OPTION = { value: VERTEX_BATCH_SHARED_REQUEST_TYPE, label: 'Batch' } as const
const DEFERRED_OPTION = { value: VERTEX_DEFERRED_SHARED_REQUEST_TYPE, label: 'Deferred' } as const
const OLD_DEFERRED_WARNING = 'Deferred requires the global endpoint and Server-Side Requests for main text chat. Google stores the full request and response for 7 days. Google targets 95% of turns within 24 hours (not guaranteed).'
const OLD_DEFERRED_WARNING_KO = 'Deferred는 글로벌 엔드포인트와 메인 텍스트 채팅의 서버 사이드 요청이 필요해요. Google은 전체 요청 및 응답을 7일 동안 보관하고, 요청의 95%를 24시간 안에 처리하는 것을 목표로 해요(보장되지 않아요).'
const PREVIOUS_DEFERRED_WARNING = 'Deferred requires the global endpoint and Server-Side Requests. Auxiliary requests and the preset test wait for the result and are not restored into chat. Google stores the full request and response for 7 days and targets 95% of turns within 24 hours (not guaranteed). JSON mode without a schema requests an object; provide an explicit schema for arrays. Explicit prompt caching is not used. A proxy endpoint must be allowlisted by the server administrator. If tools are enabled and available, keep this tab open: the tool-enabled request cannot be restored and each tool round starts a new paid Deferred turn.'
const PREVIOUS_DEFERRED_WARNING_KO = 'Deferred는 글로벌 엔드포인트와 서버 사이드 요청이 필요해요. 보조 모델 요청과 프리셋 테스트는 결과가 나올 때까지 기다리며 채팅에 복원되지 않아요. Google은 전체 요청과 응답을 7일 동안 보관하고 요청의 95%를 24시간 안에 처리하는 것을 목표로 해요(보장되지 않아요). 스키마 없는 JSON 모드는 객체를 요청하므로 배열에는 스키마를 지정하세요. 명시적 프롬프트 캐시는 사용하지 않아요. 프록시 엔드포인트는 서버 관리자가 허용해야 해요. 도구를 켰고 사용할 수 있는 도구가 있다면 이 탭을 열어 두세요. 도구를 쓰는 요청은 복원할 수 없으며, 각 도구 실행 라운드마다 비용이 발생하는 새 Deferred 요청을 보내요.'
const DEFERRED_WARNING = 'Deferred requires the global endpoint and Server-Side Requests. Auxiliary requests and the preset test wait for the result and are not restored into chat. Google stores the full request and response for 7 days and targets 95% of turns within 24 hours (not guaranteed). JSON mode without a schema requests an object; provide an explicit schema for arrays. Explicit prompt caching is not used. A custom HTTPS endpoint is confirmed on this device before the first live request, and asked again if the endpoint changes. If tools are enabled and available, keep this tab open: the tool-enabled request cannot be restored and each tool round starts a new paid Deferred turn.'
const DEFERRED_WARNING_KO = 'Deferred는 글로벌 엔드포인트와 서버 사이드 요청이 필요해요. 보조 모델 요청과 프리셋 테스트는 결과가 나올 때까지 기다리며 채팅에 복원되지 않아요. Google은 전체 요청과 응답을 7일 동안 보관하고 요청의 95%를 24시간 안에 처리하는 것을 목표로 해요(보장되지 않아요). 스키마 없는 JSON 모드는 객체를 요청하므로 배열에는 스키마를 지정하세요. 명시적 프롬프트 캐시는 사용하지 않아요. 사용자 지정 HTTPS 엔드포인트는 첫 라이브 요청 전에 이 기기에서 확인하며, 엔드포인트가 바뀌면 다시 물어요. 도구를 켰고 사용할 수 있는 도구가 있다면 이 탭을 열어 두세요. 도구를 쓰는 요청은 복원할 수 없으며, 각 도구 실행 라운드마다 비용이 발생하는 새 Deferred 요청을 보내요.'
const DEFERRED_UNSUPPORTED = 'The selected model does not support Deferred. Choose a supported model or a different Shared Request Type.'
const DEFERRED_UNSUPPORTED_KO = '선택한 모델은 Deferred를 지원하지 않아요. 지원되는 모델이나 다른 Shared Request Type을 선택하세요.'

const DEFERRED_MODELS = new Set([
    'gemini-helium', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon',
    'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite',
    'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
])

export function supportsVertexDeferredModel(modelId: string): boolean {
    return DEFERRED_MODELS.has(modelId)
}

const BATCH_OUTPUT_URI_FIELD: RegistryFieldSchema = {
    key: VERTEX_BATCH_OUTPUT_URI_KEY,
    type: 'string',
    label: 'Batch Output URI',
    description: 'Cloud Storage location for Vertex batch jobs (gs://BUCKET or gs://BUCKET/PREFIX). Used only when Shared Request Type is Batch. Each request writes its input and output under a new folder here; set a lifecycle rule on the bucket to delete old files.',
    required: false,
    mapsTo: { target: 'custom', path: VERTEX_BATCH_OUTPUT_URI_KEY },
    descriptionI18n: {
        ko: 'Vertex 배치 작업에 쓸 Cloud Storage 위치 (gs://BUCKET 또는 gs://BUCKET/PREFIX). Shared Request Type이 Batch일 때만 사용돼요. 요청마다 이 아래 새 폴더에 입력과 출력을 쓰므로, 버킷에 오래된 파일을 지우는 수명 주기 규칙을 설정하세요.',
    },
}

/** Only the Vertex native Gemini provider serves Gemini batch prediction. */
export function isVertexGeminiBatchProvider(adapterKind: AdapterKind | string, providerBaseId: string): boolean {
    return adapterKind === 'google-gemini' && providerBaseId === 'vertex-gemini-native'
}

export function withVertexBatchSchema(
    schema: RegistryFieldSchema[],
    adapterKind: AdapterKind | string,
    providerBaseId: string,
): RegistryFieldSchema[] {
    if (!isVertexGeminiBatchProvider(adapterKind, providerBaseId)) return schema

    let changed = false
    const next = schema.map((field) => {
        if (field?.key !== SHARED_REQUEST_TYPE_KEY || !Array.isArray(field.enum) || field.enum.length === 0) return field
        if (!mapsToSharedRequestType(field)) return field
        const options = [BATCH_OPTION, DEFERRED_OPTION].filter(({ value }) => !field.enum!.some((option) => option?.value === value))
        const descriptionEn = typeof field.description === 'string'
            ? field.description.replace(OLD_DEFERRED_WARNING, '').replace(PREVIOUS_DEFERRED_WARNING, '').trim() : undefined
        const ko = typeof field.descriptionI18n?.ko === 'string'
            ? field.descriptionI18n.ko.replace(OLD_DEFERRED_WARNING_KO, '').replace(PREVIOUS_DEFERRED_WARNING_KO, '').trim() : undefined
        if (!options.length && descriptionEn?.includes(DEFERRED_WARNING) && ko?.includes(DEFERRED_WARNING_KO)) return field
        changed = true
        const description = descriptionEn?.includes(DEFERRED_WARNING)
            ? descriptionEn : [descriptionEn, DEFERRED_WARNING].filter(Boolean).join(' ')
        return {
            ...field, enum: [...field.enum, ...options.map((option) => ({ ...option }))], description,
            descriptionI18n: { ...field.descriptionI18n, ko: ko?.includes(DEFERRED_WARNING_KO) ? ko : [ko, DEFERRED_WARNING_KO].filter(Boolean).join(' ') },
        }
    })
    // The output URI field only makes sense when Batch is actually offered; a
    // profile whose header select is missing or lacks the option keeps its
    // schema untouched apart from the option addition above.
    const offersBatch = next.some((field) =>
        field?.key === SHARED_REQUEST_TYPE_KEY
        && mapsToSharedRequestType(field)
        && field.enum?.some((option) => option?.value === VERTEX_BATCH_SHARED_REQUEST_TYPE))
    if (offersBatch && !next.some(hasBatchOutputUriMapping)) {
        changed = true
        return [...next, batchOutputUriField()]
    }
    return changed ? next : schema
}

// Fresh object per snapshot so a consumer mutating a resolved schema cannot
// change what the next resolution injects.
function batchOutputUriField(): RegistryFieldSchema {
    return {
        ...BATCH_OUTPUT_URI_FIELD,
        ...(BATCH_OUTPUT_URI_FIELD.mapsTo ? { mapsTo: { ...BATCH_OUTPUT_URI_FIELD.mapsTo } } : {}),
        ...(BATCH_OUTPUT_URI_FIELD.descriptionI18n
            ? { descriptionI18n: { ...BATCH_OUTPUT_URI_FIELD.descriptionI18n } }
            : {}),
    }
}

function hasBatchOutputUriMapping(field: RegistryFieldSchema | null | undefined): boolean {
    return field?.key === VERTEX_BATCH_OUTPUT_URI_KEY
        || (field?.mapsTo?.target === 'custom' && field.mapsTo.path === VERTEX_BATCH_OUTPUT_URI_KEY)
}

function mapsToSharedRequestType(field: RegistryFieldSchema | null | undefined): boolean {
    return field?.mapsTo?.target === 'header' && typeof field.mapsTo.path === 'string'
        && field.mapsTo.path.toLowerCase() === VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()
}

export function withVertexBatchUiSchema<U extends ResolvedModelProfileSnapshot['uiSchema']>(
    uiSchema: U,
    schema: RegistryFieldSchema[],
    adapterKind: AdapterKind | string,
    providerBaseId: string,
): U {
    if (!isVertexGeminiBatchProvider(adapterKind, providerBaseId)) return uiSchema
    const batchField = schema?.find((field) => field?.key === VERTEX_BATCH_OUTPUT_URI_KEY)
        ?? schema?.find(hasBatchOutputUriMapping)
    if (!batchField) return uiSchema

    const fields = uiSchema?.fields ?? []
    if (fields.some((field) => field?.key === batchField.key)) return uiSchema

    const shared = fields.find((field) => field?.key === SHARED_REQUEST_TYPE_KEY)
    const group = shared?.group
    const entry: RegistryUiField = {
        key: batchField.key,
        widget: 'text',
        visibility: shared?.visibility ?? 'advanced',
        ...(group === undefined ? {} : { group }),
        order: nextOrder(fields, shared, group),
        placeholder: 'gs://BUCKET/PREFIX',
    }
    const index = shared ? fields.indexOf(shared) : -1
    const next = index >= 0
        ? [...fields.slice(0, index + 1), entry, ...fields.slice(index + 1)]
        : [...fields, entry]
    return { ...uiSchema, fields: next }
}

function nextOrder(
    fields: ResolvedModelProfileSnapshot['uiSchema']['fields'],
    shared: RegistryUiField | undefined,
    group: string | undefined,
): number {
    if (typeof shared?.order === 'number' && Number.isFinite(shared.order)) return shared.order + 1
    const orders = fields
        .filter((field) => field?.group === group)
        .map((field) => field.order)
        .filter((order): order is number => typeof order === 'number' && Number.isFinite(order))
    return orders.length > 0 ? Math.max(...orders) + 1 : 1
}

/**
 * The output URI the batch job should write under, or undefined when the preset
 * never set one. Kept separate from registry injection so a stored snapshot from
 * before the injection can still be read once the field is added.
 */
export function readVertexBatchOutputUri(preset: ModelPreset): string | undefined {
    const field = preset.profileSnapshot.schema.find((candidate) =>
        candidate?.mapsTo?.target === 'custom' && candidate.mapsTo.path === VERTEX_BATCH_OUTPUT_URI_KEY)
    if (!field) return undefined
    const userValue = preset.userValues?.[field.key]
    if (typeof userValue === 'string' && userValue.trim().length > 0) return userValue
    if (typeof field.default === 'string' && field.default.trim().length > 0) return field.default
    return undefined
}

/**
 * True when the shared-request-type header that actually reaches the wire is
 * `batch`. buildPresetHeaders keeps one key per header name, but an arbitrary
 * record may hold several differently-cased keys; fetch's Headers then sends
 * ONE header whose value is every matching value, whitespace-trimmed, joined
 * with ', ' in insertion order. Detection mirrors that, so e.g. 'batch' plus a
 * later 'flex' is not batch (the wire carries 'batch, flex') and ' batch ' is.
 */
export function isVertexBatchHeaderValue(headers: Record<string, string>): boolean {
    return sharedRequestTypeHeaderValues(headers).join(', ') === VERTEX_BATCH_SHARED_REQUEST_TYPE
}

function sharedRequestTypeHeaderValues(headers: Record<string, string>): string[] {
    const name = VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()
    const values: string[] = []
    for (const [key, value] of Object.entries(headers ?? {})) {
        if (key.toLowerCase() === name) values.push(String(value).trim())
    }
    return values
}

/** Do not let a conflicting override turn an explicitly selected Deferred request into online/Batch. */
export function presetSelectsVertexDeferred(preset: ModelPreset): boolean {
    const snapshot = preset.profileSnapshot
    if (snapshot.adapterKind !== 'google-gemini') return false
    const values = sharedRequestTypeHeaderValues(buildPresetHeaders(preset))
    if (values.some((value) => value.split(',').some((part) => part.trim().toLowerCase() === VERTEX_DEFERRED_SHARED_REQUEST_TYPE))) return true
    return snapshot.schema?.some((field) => mapsToSharedRequestType(field)
        && (preset.userValues?.[field.key] ?? field.default) === VERTEX_DEFERRED_SHARED_REQUEST_TYPE) ?? false
}

export function isVertexDeferredHeaderValue(headers: Record<string, string>): boolean {
    return sharedRequestTypeHeaderValues(headers).join(', ') === VERTEX_DEFERRED_SHARED_REQUEST_TYPE
}

/** Presentation only: keep the saved option and value intact when the model changes. */
export function vertexDeferredEditorSchema(preset: ModelPreset): RegistryFieldSchema[] {
    const { adapterKind, providerBaseId, schema } = preset.profileSnapshot
    if (!isVertexGeminiBatchProvider(adapterKind, providerBaseId)) return schema
    try {
        if (supportsVertexDeferredModel(resolveWireModelId(preset))) return schema
    } catch { /* An invalid override is not a supported model. */ }

    const selected = presetSelectsVertexDeferred(preset)
    return schema.map((field) => {
        if (!mapsToSharedRequestType(field) || !field.enum?.some((entry) => entry?.value === VERTEX_DEFERRED_SHARED_REQUEST_TYPE)) return field
        const description = field.description?.replace(DEFERRED_WARNING, '').trim()
        const ko = field.descriptionI18n?.ko?.replace(DEFERRED_WARNING_KO, '').trim()
        return {
            ...field,
            enum: selected ? field.enum : field.enum.filter((entry) => entry?.value !== VERTEX_DEFERRED_SHARED_REQUEST_TYPE),
            description: selected ? [DEFERRED_UNSUPPORTED, description].filter(Boolean).join(' ') : description,
            descriptionI18n: {
                ...field.descriptionI18n,
                ko: selected ? [DEFERRED_UNSUPPORTED_KO, ko].filter(Boolean).join(' ') : ko,
            },
        }
    })
}

/**
 * Pre-check used before preparing an online Vertex request: will this preset
 * send the batch header? Uses the same header builder as buildPreparedRequest
 * (template, schema fields, customHeaders, additionalParamsText `header::`
 * lines), so it agrees with the prepared headers, but skips the body encoding
 * and the potential OAuth lookup for ordinary Standard/Flex/Priority presets.
 * The prepared headers remain the authoritative confirmation.
 */
export function presetMaySelectVertexBatch(preset: ModelPreset): boolean {
    const snapshot = preset.profileSnapshot
    if (!isVertexGeminiBatchProvider(snapshot.adapterKind, snapshot.providerBaseId)) return false
    return isVertexBatchHeaderValue(buildPresetHeaders(preset))
}

/**
 * Reverse of withVertexBatchSchema/withVertexBatchUiSchema for a profile
 * exported as a custom profile: custom providers are never batch-eligible, so a
 * "Batch" choice there would send the batch header to the online endpoint, and
 * the output URI field would do nothing. Applies to any google-gemini schema
 * (the export's provider id is about to change).
 */
export function withoutVertexBatchSchema<U extends ResolvedModelProfileSnapshot['uiSchema']>(
    schema: RegistryFieldSchema[],
    uiSchema: U,
    adapterKind: AdapterKind | string,
): { schema: RegistryFieldSchema[]; uiSchema: U } {
    if (adapterKind !== 'google-gemini' || !Array.isArray(schema)) return { schema, uiSchema }
    const removedKeys = new Set<string>()
    const isOfflineTier = (value: unknown) => value === VERTEX_BATCH_SHARED_REQUEST_TYPE || value === VERTEX_DEFERRED_SHARED_REQUEST_TYPE
    let changed = false
    const next: RegistryFieldSchema[] = []
    for (const field of schema) {
        if (hasBatchOutputUriMapping(field)) {
            removedKeys.add(field.key)
            changed = true
            continue
        }
        if (field && mapsToSharedRequestType(field)
            && ((Array.isArray(field.enum)
                && field.enum.some((option) => isOfflineTier(option?.value)))
                || isOfflineTier(field.default))) {
            changed = true
            const stripped: RegistryFieldSchema = { ...field }
            if (Array.isArray(field.enum)) {
                stripped.enum = field.enum.filter((option) => !isOfflineTier(option?.value))
            }
            if (isOfflineTier(stripped.default)) delete stripped.default
            if (typeof stripped.description === 'string' && stripped.description.includes(DEFERRED_WARNING)) stripped.description = stripped.description.replace(DEFERRED_WARNING, '').trim()
            if (typeof stripped.descriptionI18n?.ko === 'string' && stripped.descriptionI18n.ko.includes(DEFERRED_WARNING_KO)) {
                stripped.descriptionI18n = { ...stripped.descriptionI18n, ko: stripped.descriptionI18n.ko.replace(DEFERRED_WARNING_KO, '').trim() }
            }
            next.push(stripped)
            continue
        }
        next.push(field)
    }
    if (!changed) return { schema, uiSchema }
    const fields = uiSchema?.fields
    const nextUi = Array.isArray(fields) && fields.some((field) => removedKeys.has(field?.key))
        ? { ...uiSchema, fields: fields.filter((field) => !removedKeys.has(field?.key)) }
        : uiSchema
    return { schema: next, uiSchema: nextUi }
}

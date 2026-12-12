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

export const VERTEX_BATCH_SHARED_REQUEST_TYPE = 'batch'
export const VERTEX_SHARED_REQUEST_TYPE_HEADER = 'X-Vertex-AI-LLM-Shared-Request-Type'
export const VERTEX_BATCH_OUTPUT_URI_KEY = 'batchOutputUri'

const SHARED_REQUEST_TYPE_KEY = 'sharedRequestType'
const BATCH_OPTION = { value: VERTEX_BATCH_SHARED_REQUEST_TYPE, label: 'Batch' } as const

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
        if (field.mapsTo?.target !== 'header' || field.mapsTo.path !== VERTEX_SHARED_REQUEST_TYPE_HEADER) return field
        if (field.enum.some((option) => option?.value === VERTEX_BATCH_SHARED_REQUEST_TYPE)) return field
        changed = true
        return { ...field, enum: [...field.enum, { ...BATCH_OPTION }] }
    })
    // The output URI field only makes sense when Batch is actually offered; a
    // profile whose header select is missing or lacks the option keeps its
    // schema untouched apart from the option addition above.
    const offersBatch = next.some((field) =>
        field?.key === SHARED_REQUEST_TYPE_KEY
        && field.mapsTo?.target === 'header'
        && field.mapsTo.path === VERTEX_SHARED_REQUEST_TYPE_HEADER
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

export function isVertexBatchHeaderValue(headers: Record<string, string>): boolean {
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (name.toLowerCase() === VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()
            && value === VERTEX_BATCH_SHARED_REQUEST_TYPE) return true
    }
    return false
}

/**
 * Cheap pre-check used before preparing an online Vertex request: could this
 * preset produce the batch header at all? The prepared headers remain the
 * authoritative confirmation; this only avoids cloning/encoding the body (and a
 * potential OAuth lookup) for the ordinary Standard/Flex/Priority presets.
 */
export function presetMaySelectVertexBatch(preset: ModelPreset): boolean {
    const snapshot = preset.profileSnapshot
    if (!isVertexGeminiBatchProvider(snapshot.adapterKind, snapshot.providerBaseId)) return false
    if (isVertexBatchHeaderValue(preset.customHeaders ?? {})) return true
    if (isVertexBatchHeaderValue(snapshot.headerTemplate ?? {})) return true
    const header = VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()
    // A registry may (incorrectly) define more than one field mapped to this
    // header; batch is possible if any of them resolves to 'batch'.
    return snapshot.schema.some((candidate) => {
        if (candidate?.mapsTo?.target !== 'header') return false
        if (candidate.mapsTo.path.toLowerCase() !== header) return false
        const userValue = preset.userValues?.[candidate.key]
        // Non-empty user value wins; otherwise the field default, then the
        // snapshot defaults (buildPreparedRequest resolves in the same order).
        const value = typeof userValue === 'string' && userValue.trim().length > 0
            ? userValue
            : candidate.default !== undefined
                ? candidate.default
                : snapshot.defaults?.[candidate.key]
        return typeof value === 'string' && value.trim() === VERTEX_BATCH_SHARED_REQUEST_TYPE
    })
}

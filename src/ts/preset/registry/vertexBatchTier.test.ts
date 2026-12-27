import { describe, expect, test } from 'vitest'
import type { ModelPreset, RegistryFieldSchema, RegistryUiSchema } from '../types'
import { buildPreparedRequest } from '../adapter/buildRequest'
import { loadBundledRegistry } from './loader'
import { resolveSnapshot } from './snapshot'
import {
    VERTEX_BATCH_OUTPUT_URI_KEY,
    VERTEX_SHARED_REQUEST_TYPE_HEADER,
    isVertexBatchHeaderValue,
    isVertexGeminiBatchProvider,
    presetMaySelectVertexBatch,
    readVertexBatchOutputUri,
    vertexDeferredEditorSchema,
    withVertexBatchSchema,
    withVertexBatchUiSchema,
    withoutVertexBatchSchema,
} from './vertexBatchTier'

const VERTEX = ['google-gemini', 'vertex-gemini-native'] as const

function sharedRequestTypeField(values: string[] = ['', 'flex', 'priority']): RegistryFieldSchema {
    return {
        key: 'sharedRequestType',
        type: 'string',
        label: 'Shared Request Type',
        enum: values.map((value) => ({ value, label: value || 'Standard' })),
        mapsTo: { target: 'header', path: VERTEX_SHARED_REQUEST_TYPE_HEADER },
    }
}

function batchValues(schema: RegistryFieldSchema[]): unknown[] | undefined {
    return schema.find((f) => f.key === 'sharedRequestType')?.enum?.map((o) => o.value)
}

function ui(fields: RegistryUiSchema['fields']): RegistryUiSchema {
    return { groups: [], fields }
}

describe('isVertexGeminiBatchProvider', () => {
    test('only matches the Vertex native Gemini base provider', () => {
        expect(isVertexGeminiBatchProvider('google-gemini', 'vertex-gemini-native')).toBe(true)
        expect(isVertexGeminiBatchProvider('google-gemini', 'google')).toBe(false)
        expect(isVertexGeminiBatchProvider('openai-compatible', 'vertex-gemini-native')).toBe(false)
    })
})

describe('withVertexBatchSchema', () => {
    test('appends both tiers and the Batch output URI without mutating the input', () => {
        const field = sharedRequestTypeField()
        const schema = [field]

        const next = withVertexBatchSchema(schema, ...VERTEX)

        expect(batchValues(next)).toEqual(['', 'flex', 'priority', 'batch', 'deferred'])
        expect(next[0].enum?.at(-1)).toEqual({ value: 'deferred', label: 'Deferred' })
        expect(next[0].description).toMatch(/global endpoint.*Server-Side Requests.*7 days.*95%.*24 hours/)
        expect(next[0].descriptionI18n?.ko).toContain('7일')
        expect(withVertexBatchSchema(next, ...VERTEX)).toBe(next)
        expect(field.enum?.map((o) => o.value)).toEqual(['', 'flex', 'priority'])
        expect(schema).toEqual([field])

        const output = next.find((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY)
        expect(output).toMatchObject({
            key: 'batchOutputUri',
            type: 'string',
            label: 'Batch Output URI',
            required: false,
            mapsTo: { target: 'custom', path: 'batchOutputUri' },
        })
        expect(output?.description).toContain('gs://BUCKET')
        expect(output?.descriptionI18n?.ko).toContain('배치')
        // Appended after the existing fields.
        expect(next).toHaveLength(2)
    })

    test('leaves other providers, missing selects, and non-header mappings alone', () => {
        const schema = [sharedRequestTypeField()]
        expect(withVertexBatchSchema(schema, 'google-gemini', 'google')).toBe(schema)
        expect(withVertexBatchSchema(schema, 'anthropic-messages', 'vertex-gemini-native')).toBe(schema)

        const noSelect: RegistryFieldSchema[] = [{ key: 'temperature', type: 'number', label: 'Temperature' }]
        expect(withVertexBatchSchema(noSelect, ...VERTEX)).toBe(noSelect)

        const emptyEnum: RegistryFieldSchema[] = [{ ...sharedRequestTypeField(), enum: [] }]
        expect(withVertexBatchSchema(emptyEnum, ...VERTEX)).toBe(emptyEnum)

        const bodyMapped: RegistryFieldSchema[] = [{
            ...sharedRequestTypeField(),
            mapsTo: { target: 'body', path: 'sharedRequestType' },
        }]
        expect(withVertexBatchSchema(bodyMapped, ...VERTEX)).toBe(bodyMapped)

        const otherHeader: RegistryFieldSchema[] = [{
            ...sharedRequestTypeField(),
            mapsTo: { target: 'header', path: 'X-Other-Header' },
        }]
        expect(withVertexBatchSchema(otherHeader, ...VERTEX)).toBe(otherHeader)
    })

    test('keeps a registry that already ships Batch, but still adds the missing output URI field', () => {
        const already = [sharedRequestTypeField(['', 'batch'])]
        const next = withVertexBatchSchema(already, ...VERTEX)

        expect(batchValues(next)).toEqual(['', 'batch', 'deferred'])
        expect(next.filter((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY)).toHaveLength(1)
        expect(already).toHaveLength(1)
    })

    test('returns a fresh mapsTo for the injected output URI field', () => {
        const schema = [sharedRequestTypeField()]
        const first = withVertexBatchSchema(schema, ...VERTEX)
        const field = first.find((candidate) => candidate.key === VERTEX_BATCH_OUTPUT_URI_KEY)
        expect(field?.mapsTo).toEqual({ target: 'custom', path: VERTEX_BATCH_OUTPUT_URI_KEY })
        field!.mapsTo!.path = 'mutated'

        const second = withVertexBatchSchema(schema, ...VERTEX)
        expect(second.find((candidate) => candidate.key === VERTEX_BATCH_OUTPUT_URI_KEY)?.mapsTo)
            .toEqual({ target: 'custom', path: VERTEX_BATCH_OUTPUT_URI_KEY })
    })

    test('does not duplicate an output URI field shipped under another key', () => {
        const schema = [
            sharedRequestTypeField(['', 'batch']),
            {
                key: 'outputUri',
                type: 'string',
                label: 'Output URI',
                mapsTo: { target: 'custom', path: VERTEX_BATCH_OUTPUT_URI_KEY },
            } satisfies RegistryFieldSchema,
        ]
        const upgraded = withVertexBatchSchema(schema, ...VERTEX)
        expect(upgraded).toHaveLength(2)
        expect(upgraded[1]).toBe(schema[1])
        expect(withVertexBatchSchema(upgraded, ...VERTEX)).toBe(upgraded)
    })
})

describe('withVertexBatchUiSchema', () => {
    test('inserts the output URI entry after sharedRequestType, copying group/visibility and order', () => {
        const fields: RegistryUiSchema['fields'] = [
            { key: 'sharedRequestType', widget: 'select', visibility: 'advanced', group: 'quota', order: 1 },
            { key: 'safetySettings', widget: 'json', visibility: 'advanced', group: 'output', order: 2 },
        ]
        const schema = [
            sharedRequestTypeField(['', 'batch']),
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'Batch Output URI' } satisfies RegistryFieldSchema,
        ]

        const next = withVertexBatchUiSchema(ui(fields), schema, ...VERTEX)

        expect(next.fields.map((f) => f.key)).toEqual(['sharedRequestType', 'batchOutputUri', 'safetySettings'])
        expect(next.fields[1]).toEqual({
            key: 'batchOutputUri',
            widget: 'text',
            visibility: 'advanced',
            group: 'quota',
            order: 2,
            placeholder: 'gs://BUCKET/PREFIX',
        })
        // The input uiSchema is untouched.
        expect(fields).toHaveLength(2)
        expect(fields[1].key).toBe('safetySettings')
    })

    test('falls back to the group max order + 1, then to 1', () => {
        const schema = [
            sharedRequestTypeField(['', 'batch']),
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'Batch Output URI' } satisfies RegistryFieldSchema,
        ]
        const groupMax = withVertexBatchUiSchema(ui([
            { key: 'sharedRequestType', widget: 'select', visibility: 'basic', group: 'quota' },
            { key: 'seed', widget: 'number-input', visibility: 'advanced', group: 'quota', order: 7 },
        ]), schema, ...VERTEX)
        expect(groupMax.fields.find((f) => f.key === 'batchOutputUri')).toMatchObject({ order: 8, visibility: 'basic', group: 'quota' })

        const empty = withVertexBatchUiSchema(ui([
            { key: 'sharedRequestType', widget: 'select', visibility: 'advanced', group: 'quota' },
        ]), schema, ...VERTEX)
        expect(empty.fields.find((f) => f.key === 'batchOutputUri')?.order).toBe(1)
    })

    test('ignores non-finite orders', () => {
        const schema = [
            sharedRequestTypeField(['', 'batch']),
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'Batch Output URI' } satisfies RegistryFieldSchema,
        ]
        const next = withVertexBatchUiSchema(ui([
            { key: 'sharedRequestType', widget: 'select', visibility: 'advanced', group: 'quota', order: Number.NaN },
            { key: 'seed', widget: 'number-input', visibility: 'advanced', group: 'quota', order: Infinity },
        ]), schema, ...VERTEX)

        expect(next.fields.find((field) => field.key === VERTEX_BATCH_OUTPUT_URI_KEY)?.order).toBe(1)
    })

    test('appends when there is no sharedRequestType entry', () => {
        const schema = [
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'Batch Output URI' } satisfies RegistryFieldSchema,
        ]
        const next = withVertexBatchUiSchema(ui([
            { key: 'seed', widget: 'number-input', visibility: 'advanced', group: 'generation', order: 2 },
        ]), schema, ...VERTEX)

        expect(next.fields.map((f) => f.key)).toEqual(['seed', 'batchOutputUri'])
        expect(next.fields[1]).toMatchObject({ visibility: 'advanced', order: 1 })
        expect(next.fields[1].group).toBeUndefined()
    })

    test('no-ops for other providers, an already-present entry, or a schema without the field', () => {
        const fields = ui([{ key: 'sharedRequestType', widget: 'select', visibility: 'advanced', group: 'quota', order: 1 }])
        const schema = [
            sharedRequestTypeField(['', 'batch']),
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'Batch Output URI' } satisfies RegistryFieldSchema,
        ]
        expect(withVertexBatchUiSchema(fields, schema, 'google-gemini', 'google')).toBe(fields)

        const withEntry = ui([
            ...fields.fields,
            { key: VERTEX_BATCH_OUTPUT_URI_KEY, widget: 'text', visibility: 'advanced', group: 'quota', order: 2 },
        ])
        expect(withVertexBatchUiSchema(withEntry, schema, ...VERTEX)).toBe(withEntry)

        expect(withVertexBatchUiSchema(fields, [sharedRequestTypeField(['', 'batch'])], ...VERTEX)).toBe(fields)
    })
})

describe('readVertexBatchOutputUri', () => {
    function preset(userValues: Record<string, unknown>, defaultUri?: unknown): ModelPreset {
        return {
            id: 'preset',
            name: 'Vertex',
            profileSnapshot: {
                profileId: 'vertex-gemini-native:flash',
                profileVersion: 1,
                providerBaseId: 'vertex-gemini-native',
                providerBaseVersion: 1,
                adapterKind: 'google-gemini',
                auth: { kind: 'google-service-account', fields: ['serviceAccountJson'] },
                endpoint: { kind: 'vertex-gemini' },
                modelId: 'gemini-3.8-flash',
                schema: [{
                    key: VERTEX_BATCH_OUTPUT_URI_KEY,
                    type: 'string',
                    label: 'Batch Output URI',
                    ...(defaultUri === undefined ? {} : { default: defaultUri }),
                    mapsTo: { target: 'custom', path: VERTEX_BATCH_OUTPUT_URI_KEY },
                }],
                uiSchema: { groups: [], fields: [] },
                defaults: {},
            },
            userValues,
            createdAt: 0,
            updatedAt: 0,
        }
    }

    test('prefers a non-blank user value, then a non-blank default', () => {
        expect(readVertexBatchOutputUri(preset({ batchOutputUri: 'gs://bucket/prefix' }))).toBe('gs://bucket/prefix')
        expect(readVertexBatchOutputUri(preset({ batchOutputUri: '   ' }, 'gs://fallback/prefix'))).toBe('gs://fallback/prefix')
        expect(readVertexBatchOutputUri(preset({ batchOutputUri: 42 }, '  '))).toBeUndefined()
        expect(readVertexBatchOutputUri(preset({}))).toBeUndefined()
    })

    test('ignores a schema without the custom mapping', () => {
        const value = preset({ batchOutputUri: 'gs://bucket/prefix' })
        value.profileSnapshot.schema = [{ key: VERTEX_BATCH_OUTPUT_URI_KEY, type: 'string', label: 'x' }]
        expect(readVertexBatchOutputUri(value)).toBeUndefined()
    })
})

describe('isVertexBatchHeaderValue', () => {
    test('matches the header name case-insensitively and only the batch value', () => {
        expect(isVertexBatchHeaderValue({ [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'batch' })).toBe(true)
        expect(isVertexBatchHeaderValue({ 'x-vertex-ai-llm-shared-request-type': 'batch' })).toBe(true)
        expect(isVertexBatchHeaderValue({ [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'flex' })).toBe(false)
        expect(isVertexBatchHeaderValue({ [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'Batch' })).toBe(false)
        expect(isVertexBatchHeaderValue({})).toBe(false)
    })

    test('matches the value fetch would send: trimmed, and every same-named key joined', () => {
        expect(isVertexBatchHeaderValue({ [VERTEX_SHARED_REQUEST_TYPE_HEADER]: ' batch\t' })).toBe(true)
        // Browser/Node fetch sends new Headers({A: 'batch', a: 'flex'}) as one
        // 'batch, flex' header (buildPresetHeaders no longer produces this).
        expect(isVertexBatchHeaderValue({
            [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'batch',
            'x-vertex-ai-llm-shared-request-type': 'flex',
        })).toBe(false)
        expect(isVertexBatchHeaderValue({
            [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'flex',
            'x-vertex-ai-llm-shared-request-type': 'batch',
        })).toBe(false)
    })
})

describe('bundled registry snapshot injection', () => {
    test('every bundled Vertex Gemini profile offers Batch once with one output URI field and UI entry', () => {
        const registry = loadBundledRegistry()
        const vertexIds = Object.values(registry.registries)
            .flatMap((entry) => Object.values(entry.profiles ?? {}))
            .filter((profile) => profile.providerBaseId === 'vertex-gemini-native')
            .map((profile) => profile.id)
        expect(vertexIds.length).toBeGreaterThan(0)

        for (const id of vertexIds) {
            const snapshot = resolveSnapshot(registry, id)
            const values = batchValues(snapshot.schema)
            expect(values, id).toContain('batch')
            expect(values.filter((value) => value === 'batch'), id).toHaveLength(1)
            expect(values.filter((value) => value === 'deferred'), id).toHaveLength(1)
            expect(snapshot.schema.filter((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY), id).toHaveLength(1)
            expect(snapshot.uiSchema.fields.filter((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY), id).toHaveLength(1)
            const keys = snapshot.uiSchema.fields.map((f) => f.key)
            expect(keys.indexOf(VERTEX_BATCH_OUTPUT_URI_KEY)).toBe(keys.indexOf('sharedRequestType') + 1)
        }

        // The registry objects themselves are untouched.
        for (const entry of Object.values(registry.registries)) {
            for (const profile of Object.values(entry.profiles ?? {})) {
                if (profile.providerBaseId !== 'vertex-gemini-native') continue
                expect(batchValues(profile.schema ?? []) ?? [], profile.id).not.toContain('batch')
            }
        }
    })

    test('Anthropic snapshots never get the Vertex output URI field', () => {
        const registry = loadBundledRegistry()
        const snapshot = resolveSnapshot(registry, 'anthropic:sonnet-46')
        expect(snapshot.schema.some((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY)).toBe(false)
        expect(snapshot.uiSchema.fields.some((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY)).toBe(false)
    })
})

describe('Vertex Deferred editor schema', () => {
    const registry = loadBundledRegistry()
    const presetFor = (id: string, userValues: ModelPreset['userValues'] = {}) => ({
        profileSnapshot: resolveSnapshot(registry, `vertex-gemini-native:${id}`), userValues,
    }) as ModelPreset

    test('only displays Deferred when the effective model supports it, including both override directions', () => {
        const older = presetFor('gemini-25-flash')
        const newer = presetFor('gemini-4-argon')
        for (const preset of [older, { ...newer, userValues: { modelId: 'gemini-2.5-flash' } }]) {
            expect(batchValues(vertexDeferredEditorSchema(preset))).toEqual(['', 'flex', 'priority', 'batch'])
            expect(batchValues(preset.profileSnapshot.schema)).toContain('deferred')
        }
        for (const preset of [newer, { ...older, userValues: { modelId: 'gemini-4-argon' } }]) {
            expect(vertexDeferredEditorSchema(preset)).toBe(preset.profileSnapshot.schema)
            expect(batchValues(vertexDeferredEditorSchema(preset))).toContain('deferred')
        }
    })

    test.each(['gemini-2.5-flash', ''])('keeps selected Deferred visible with localized guidance for invalid override %j', (modelId) => {
        const preset = presetFor('gemini-4-argon', { modelId, sharedRequestType: 'deferred' })
        const schema = vertexDeferredEditorSchema(preset)
        expect(batchValues(schema)).toContain('deferred')
        const field = schema.find((f) => f.key === 'sharedRequestType')
        expect(field?.description).toContain('does not support Deferred')
        expect(field?.descriptionI18n?.ko).toContain('Deferred를 지원하지')
        expect(preset.profileSnapshot.schema.find((f) => f.key === 'sharedRequestType')?.description).not.toContain('does not support Deferred')
        expect(preset.userValues).toEqual({ modelId, sharedRequestType: 'deferred' })
    })
})

describe('presetMaySelectVertexBatch', () => {
    function candidate(options: {
        userValue?: string
        fieldDefault?: string
        headerTemplate?: Record<string, string>
        customHeaders?: Record<string, string>
        additionalParamsText?: string
        withHeaderField?: boolean
        adapterKind?: string
        providerBaseId?: string
    } = {}): ModelPreset {
        const schema: RegistryFieldSchema[] = options.withHeaderField === false
            ? []
            : [{
                key: 'sharedRequestType',
                type: 'string',
                label: 'Shared Request Type',
                ...(options.fieldDefault === undefined ? {} : { default: options.fieldDefault }),
                mapsTo: { target: 'header', path: VERTEX_SHARED_REQUEST_TYPE_HEADER },
            }]
        return {
            id: 'preset',
            name: 'Vertex',
            profileSnapshot: {
                profileId: 'vertex-gemini-native:flash',
                profileVersion: 1,
                providerBaseId: options.providerBaseId ?? 'vertex-gemini-native',
                providerBaseVersion: 8,
                adapterKind: (options.adapterKind ?? 'google-gemini') as ModelPreset['profileSnapshot']['adapterKind'],
                auth: { kind: 'google-service-account' },
                endpoint: { kind: 'vertex-gemini' },
                modelId: 'gemini-3.8-flash',
                schema,
                uiSchema: { groups: [], fields: [] },
                defaults: {},
                headerTemplate: options.headerTemplate,
            },
            userValues: options.userValue === undefined ? {} : { sharedRequestType: options.userValue },
            customHeaders: options.customHeaders,
            additionalParamsText: options.additionalParamsText,
            createdAt: 0,
            updatedAt: 0,
        }
    }

    test('requires the Vertex native Gemini provider', () => {
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch' }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch', providerBaseId: 'google' }))).toBe(false)
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch', adapterKind: 'openai-compatible' }))).toBe(false)
    })

    test('matches the header field user value, or its default when no user value is set', () => {
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch' }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'flex' }))).toBe(false)
        expect(presetMaySelectVertexBatch(candidate({ fieldDefault: 'batch' }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({ fieldDefault: 'batch', userValue: 'priority' }))).toBe(false)
        // buildPreparedRequest treats an own '' user value as unset and does NOT
        // fall back to the field default, so no header is sent.
        expect(presetMaySelectVertexBatch(candidate({ fieldDefault: 'batch', userValue: '' }))).toBe(false)
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch', withHeaderField: false }))).toBe(false)
    })

    test('ignores snapshot body defaults and lets the last header-mapped field win', () => {
        // Snapshot defaults only seed the body; they never become headers.
        const viaDefaults = candidate({})
        viaDefaults.profileSnapshot.defaults = { sharedRequestType: 'batch' }
        expect(presetMaySelectVertexBatch(viaDefaults)).toBe(false)

        const multiple = candidate({ userValue: 'flex' })
        multiple.profileSnapshot.schema.push({
            key: 'sharedRequestTypeAlt',
            type: 'string',
            label: 'Alt shared request type',
            default: 'batch',
            mapsTo: { target: 'header', path: VERTEX_SHARED_REQUEST_TYPE_HEADER },
        })
        expect(presetMaySelectVertexBatch(multiple)).toBe(true)
    })

    test('matches explicit batch headers on the preset case-insensitively', () => {
        expect(presetMaySelectVertexBatch(candidate({
            customHeaders: { [VERTEX_SHARED_REQUEST_TYPE_HEADER.toLowerCase()]: 'batch' },
        }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({
            headerTemplate: { [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'batch' },
        }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({
            headerTemplate: { [VERTEX_SHARED_REQUEST_TYPE_HEADER]: 'flex' },
        }))).toBe(false)
    })

    test('honours additionalParamsText header:: lines', () => {
        expect(presetMaySelectVertexBatch(candidate({
            additionalParamsText: `header::${VERTEX_SHARED_REQUEST_TYPE_HEADER}=batch`,
        }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({
            userValue: 'batch',
            additionalParamsText: 'header::x-vertex-ai-llm-shared-request-type={{none}}',
        }))).toBe(false)
        expect(presetMaySelectVertexBatch(candidate({
            userValue: 'batch',
            customHeaders: { 'x-vertex-ai-llm-shared-request-type': 'flex' },
        }))).toBe(false)
    })

    test('agrees with the prepared request headers across every header source', () => {
        const H = VERTEX_SHARED_REQUEST_TYPE_HEADER
        const lower = H.toLowerCase()
        const userValues = [undefined, '', 'batch', ' batch ', 'flex', 'Batch']
        const fieldDefaults = [undefined, 'batch', 'flex']
        const headerTemplates = [undefined, { [H]: 'batch' }, { [lower]: 'flex' }]
        const customHeaders = [undefined, { [lower]: 'batch' }, { [H]: 'flex' }, { [H.toUpperCase()]: ' batch' }]
        const additional = [
            undefined,
            `header::${H}=batch`,
            `header::${lower}=flex`,
            `header::${H.toUpperCase()}={{none}}`,
            `# note\nheader::${H}= batch\ntemperature=1`,
        ]
        const serviceAccountJson = JSON.stringify({ project_id: 'demo' })
        let batch = 0
        let online = 0
        for (const userValue of userValues) {
            for (const fieldDefault of fieldDefaults) {
                for (const headerTemplate of headerTemplates) {
                    for (const custom of customHeaders) {
                        for (const additionalParamsText of additional) {
                            const preset = candidate({
                                userValue,
                                fieldDefault,
                                headerTemplate,
                                customHeaders: custom,
                                additionalParamsText,
                            })
                            const prepared = buildPreparedRequest({
                                preset,
                                credential: { apiKey: 'token' },
                                serviceAccountJson,
                            })
                            const expected = isVertexBatchHeaderValue(prepared.headers)
                            const label = JSON.stringify({ userValue, fieldDefault, headerTemplate, custom, additionalParamsText })
                            expect(presetMaySelectVertexBatch(preset), label).toBe(expected)
                            // Case-insensitive layering leaves at most one key.
                            expect(Object.keys(prepared.headers).filter((k) => k.toLowerCase() === lower).length, label)
                                .toBeLessThanOrEqual(1)
                            if (expected) batch++
                            else online++
                        }
                    }
                }
            }
        }
        expect(batch).toBeGreaterThan(0)
        expect(online).toBeGreaterThan(0)
    })
})

describe('withoutVertexBatchSchema', () => {
    test('reverses the injection in schema and uiSchema without mutating the input', () => {
        const schema = withVertexBatchSchema([sharedRequestTypeField()], ...VERTEX)
        const uiSchema = withVertexBatchUiSchema(ui([{ key: 'sharedRequestType', widget: 'select', visibility: 'advanced', order: 1 }]), schema, ...VERTEX)
        const stripped = withoutVertexBatchSchema(schema, uiSchema, 'google-gemini')
        expect(batchValues(stripped.schema)).toEqual(['', 'flex', 'priority'])
        expect(stripped.schema.some((f) => f.key === VERTEX_BATCH_OUTPUT_URI_KEY)).toBe(false)
        expect(stripped.uiSchema.fields.map((f) => f.key)).toEqual(['sharedRequestType'])
        expect(batchValues(schema)).toContain('batch')
        expect(uiSchema.fields.map((f) => f.key)).toContain(VERTEX_BATCH_OUTPUT_URI_KEY)
    })

    test('drops a batch default and tolerates malformed fields', () => {
        const field = { ...sharedRequestTypeField(), default: 'batch' }
        const malformed = { key: 'odd', type: 'string', label: 'x', mapsTo: { target: 'header', path: 7 } } as unknown as RegistryFieldSchema
        const stripped = withoutVertexBatchSchema([null as unknown as RegistryFieldSchema, malformed, field], ui([]), 'google-gemini')
        expect(stripped.schema[2].default).toBeUndefined()
        expect(field.default).toBe('batch')
    })

    test('keeps identity when there is nothing to strip or the adapter differs', () => {
        const schema = [sharedRequestTypeField()]
        const uiSchema = ui([])
        const same = withoutVertexBatchSchema(schema, uiSchema, 'google-gemini')
        expect(same.schema).toBe(schema)
        expect(same.uiSchema).toBe(uiSchema)
        const batch = withVertexBatchSchema(schema, ...VERTEX)
        expect(withoutVertexBatchSchema(batch, uiSchema, 'openai-compatible').schema).toBe(batch)
    })
})

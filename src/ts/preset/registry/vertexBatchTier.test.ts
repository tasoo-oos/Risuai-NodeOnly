import { describe, expect, test } from 'vitest'
import type { ModelPreset, RegistryFieldSchema, RegistryUiSchema } from '../types'
import { loadBundledRegistry } from './loader'
import { resolveSnapshot } from './snapshot'
import {
    VERTEX_BATCH_OUTPUT_URI_KEY,
    VERTEX_SHARED_REQUEST_TYPE_HEADER,
    isVertexBatchHeaderValue,
    isVertexGeminiBatchProvider,
    presetMaySelectVertexBatch,
    readVertexBatchOutputUri,
    withVertexBatchSchema,
    withVertexBatchUiSchema,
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
    test('appends the Batch option and the output URI field without mutating the input', () => {
        const field = sharedRequestTypeField()
        const schema = [field]

        const next = withVertexBatchSchema(schema, ...VERTEX)

        expect(batchValues(next)).toEqual(['', 'flex', 'priority', 'batch'])
        expect(next.find((f) => f.key === 'sharedRequestType')?.enum?.at(-1)).toEqual({ value: 'batch', label: 'Batch' })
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

        expect(batchValues(next)).toEqual(['', 'batch'])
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
        expect(withVertexBatchSchema(schema, ...VERTEX)).toBe(schema)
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

describe('presetMaySelectVertexBatch', () => {
    function candidate(options: {
        userValue?: string
        fieldDefault?: string
        headerTemplate?: Record<string, string>
        customHeaders?: Record<string, string>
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
        // An empty user value falls back to the field default (B5).
        expect(presetMaySelectVertexBatch(candidate({ fieldDefault: 'batch', userValue: '' }))).toBe(true)
        expect(presetMaySelectVertexBatch(candidate({ userValue: 'batch', withHeaderField: false }))).toBe(false)
    })

    test('falls back to snapshot defaults and checks every header-mapped field', () => {
        const viaDefaults = candidate({})
        viaDefaults.profileSnapshot.defaults = { sharedRequestType: 'batch' }
        expect(presetMaySelectVertexBatch(viaDefaults)).toBe(true)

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
})

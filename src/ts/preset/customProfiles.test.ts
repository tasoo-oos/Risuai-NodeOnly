import { describe, expect, it } from 'vitest'
import {
    buildFragmentFromSnapshot,
    buildProfileFragment,
    CUSTOM_ID_PREFIX,
    CUSTOM_REGISTRY_ID,
    getProfileUpdateStatus,
    importFragment,
    removeCustomProfile,
    validateFragment,
    type ProfileFragment,
} from './customProfiles'
import type { BaseProviderDefinition, ModelProfile, RegistryCache } from './types'
import { loadBundledRegistry, resolveSnapshot } from './registry'
import { isAnthropicBatchProvider } from './registry/anthropicBatchTier'
import { isVertexGeminiBatchProvider } from './registry/vertexBatchTier'

function makeBaseProvider(): BaseProviderDefinition {
    return {
        id: 'mybase',
        version: 3,
        displayName: 'My Base',
        adapterKind: 'openai-compatible',
        authKinds: ['bearer'],
        endpointKinds: ['static'],
        requestSchema: [
            { key: 'apiKey', type: 'string', label: 'API Key', mapsTo: { target: 'auth', path: 'apiKey' } },
        ],
        uiSchema: { groups: [], fields: [] },
        sourceUrls: [],
    }
}

function makeProfile(): ModelProfile {
    return {
        id: 'myprofile',
        version: 5,
        displayName: 'My Profile',
        providerBaseId: 'mybase',
        profileStatus: 'current',
        modelId: 'my-model',
        endpoint: { kind: 'static', url: 'https://api.example.com/v1/chat/completions' },
        auth: { kind: 'bearer', fields: ['apiKey'] },
        defaults: {},
        schema: [{ key: 'modelId', type: 'string', label: 'Model ID', mapsTo: { target: 'body', path: 'model' } }],
        uiSchema: { groups: [], fields: [] },
        sourceUrls: [],
    }
}

// A realistic fragment mirrors the exported form: version stripped.
function makeFragment(): ProfileFragment {
    const profile = makeProfile() as ModelProfile & { version?: number }
    const baseProvider = makeBaseProvider() as BaseProviderDefinition & { version?: number }
    delete profile.version
    delete baseProvider.version
    return { schemaVersion: 1, profile, baseProvider }
}

function emptyCache(): RegistryCache {
    return { schemaVersion: 4, registries: {} }
}

describe('buildProfileFragment', () => {
    it('strips version and stamps exportedAt', () => {
        const f = buildProfileFragment(makeProfile(), makeBaseProvider(), 1000)
        expect(f.exportedAt).toBe(1000)
        expect((f.profile as { version?: number }).version).toBeUndefined()
        expect((f.baseProvider as { version?: number }).version).toBeUndefined()
        expect(f.profile.modelId).toBe('my-model')
    })
})

describe('validateFragment', () => {
    it('accepts a well-formed fragment', () => {
        const res = validateFragment(makeFragment())
        expect(res.ok).toBe(true)
    })

    it('rejects non-object root', () => {
        expect(validateFragment('nope').ok).toBe(false)
        expect(validateFragment(null).ok).toBe(false)
    })

    it('rejects missing profile/baseProvider', () => {
        const res = validateFragment({ schemaVersion: 1, baseProvider: makeBaseProvider() })
        expect(res.ok).toBe(false)
    })

    it('rejects an unsupported adapterKind', () => {
        const frag = makeFragment()
        ;(frag.baseProvider as { adapterKind: string }).adapterKind = 'cohere'
        const res = validateFragment(frag)
        expect(res.ok).toBe(false)
        expect(res.errors.some((e) => e.includes('adapterKind'))).toBe(true)
    })

    it('rejects providerBaseId / baseProvider.id mismatch', () => {
        const frag = makeFragment()
        frag.profile.providerBaseId = 'other'
        const res = validateFragment(frag)
        expect(res.ok).toBe(false)
        expect(res.errors.some((e) => e.includes('providerBaseId'))).toBe(true)
    })

    it('rejects a profile missing modelId', () => {
        const frag = makeFragment()
        delete (frag.profile as { modelId?: string }).modelId
        expect(validateFragment(frag).ok).toBe(false)
    })

    it('accepts an empty modelId (supplied via userValues, e.g. deepinfra)', () => {
        const frag = makeFragment()
        frag.profile.modelId = ''
        expect(validateFragment(frag).ok).toBe(true)
    })
})

describe('importFragment', () => {
    it('namespaces ids, matches providerBaseId, defaults version/updatedAt', () => {
        const cache = emptyCache()
        const { profileId, overwritten } = importFragment(cache, makeFragment(), 2000)

        expect(profileId).toBe(`${CUSTOM_ID_PREFIX}myprofile`)
        expect(overwritten).toBe(false)

        const reg = cache.registries[CUSTOM_REGISTRY_ID]
        const stored = reg.profiles![profileId]
        expect(stored.providerBaseId).toBe(`${CUSTOM_ID_PREFIX}mybase`)
        expect(stored.version).toBe(1) // default fill (not the source 5)
        expect(stored.updatedAt).toBe(2000)
        expect(reg.baseProviders![`${CUSTOM_ID_PREFIX}mybase`]).toBeDefined()
    })

    it('keeps already-prefixed ids and reports overwrite on second import', () => {
        const cache = emptyCache()
        const frag = makeFragment()
        frag.profile.id = `${CUSTOM_ID_PREFIX}fixed`
        frag.profile.providerBaseId = `${CUSTOM_ID_PREFIX}fixedbase`
        frag.baseProvider.id = `${CUSTOM_ID_PREFIX}fixedbase`

        const first = importFragment(cache, frag, 1)
        expect(first.profileId).toBe(`${CUSTOM_ID_PREFIX}fixed`)
        expect(first.overwritten).toBe(false)

        const second = importFragment(cache, frag, 2)
        expect(second.overwritten).toBe(true)
    })

    it('preserves an explicit updatedAt', () => {
        const cache = emptyCache()
        const frag = makeFragment()
        frag.profile.updatedAt = 12345
        importFragment(cache, frag, 9999)
        const reg = cache.registries[CUSTOM_REGISTRY_ID]
        expect(reg.profiles![`${CUSTOM_ID_PREFIX}myprofile`].updatedAt).toBe(12345)
    })
})

describe('bundled profiles round-trip (export → import validation)', () => {
    it('every bundled profile exports to a fragment that re-imports cleanly', () => {
        const reg = loadBundledRegistry()
        const failures: string[] = []
        for (const r of Object.values(reg.registries)) {
            for (const profile of Object.values(r.profiles ?? {})) {
                const base = r.baseProviders?.[profile.providerBaseId]
                if (!base) {
                    failures.push(`${profile.id}: missing base provider ${profile.providerBaseId}`)
                    continue
                }
                const frag = buildProfileFragment(profile, base, 1)
                const res = validateFragment(frag)
                if (!res.ok) failures.push(`${profile.id}: ${res.errors.join('; ')}`)
            }
        }
        expect(failures).toEqual([])
    })
})

describe('getProfileUpdateStatus', () => {
    const withUpdatedAt = (t?: number) => ({ ...makeProfile(), updatedAt: t })

    it('missing when current profile is undefined', () => {
        expect(getProfileUpdateStatus(undefined, 100)).toBe('missing')
    })
    it('updatable when current is strictly newer', () => {
        expect(getProfileUpdateStatus(withUpdatedAt(200), 100)).toBe('updatable')
    })
    it('none when equal or older', () => {
        expect(getProfileUpdateStatus(withUpdatedAt(100), 100)).toBe('none')
        expect(getProfileUpdateStatus(withUpdatedAt(50), 100)).toBe('none')
    })
    it('none when either timestamp is unknown', () => {
        expect(getProfileUpdateStatus(withUpdatedAt(undefined), 100)).toBe('none')
        expect(getProfileUpdateStatus(withUpdatedAt(200), undefined)).toBe('none')
    })
})

describe('removeCustomProfile', () => {
    it('removes the profile and its now-unreferenced base provider', () => {
        const cache = emptyCache()
        const { profileId } = importFragment(cache, makeFragment(), 1)
        removeCustomProfile(cache, profileId)
        const reg = cache.registries[CUSTOM_REGISTRY_ID]
        expect(reg.profiles![profileId]).toBeUndefined()
        expect(reg.baseProviders![`${CUSTOM_ID_PREFIX}mybase`]).toBeUndefined()
    })

    it('keeps a base provider still used by another profile', () => {
        const cache = emptyCache()
        const a = makeFragment()
        a.profile.id = `${CUSTOM_ID_PREFIX}a`
        const b = makeFragment()
        b.profile.id = `${CUSTOM_ID_PREFIX}b`
        importFragment(cache, a, 1)
        importFragment(cache, b, 1)
        removeCustomProfile(cache, `${CUSTOM_ID_PREFIX}a`)
        const reg = cache.registries[CUSTOM_REGISTRY_ID]
        expect(reg.baseProviders![`${CUSTOM_ID_PREFIX}mybase`]).toBeDefined()
    })
})

describe('buildFragmentFromSnapshot batch tier', () => {
    function enumValues(fragment: ProfileFragment, key: string): unknown[] | undefined {
        return fragment.profile.schema?.find((f) => f.key === key)?.enum?.map((o) => o.value)
    }

    it('drops the injected Anthropic Batch service tier, which a custom provider cannot serve', () => {
        const snapshot = resolveSnapshot(loadBundledRegistry(), 'anthropic:sonnet-46')
        expect(snapshot.schema.find((f) => f.key === 'service_tier')?.enum?.map((o) => o.value)).toContain('batch')
        const fragment = buildFragmentFromSnapshot(snapshot, 'Mine', 1)
        expect(enumValues(fragment, 'service_tier')).toEqual(['auto', 'standard_only'])
        // The snapshot the preset still uses is untouched.
        expect(snapshot.schema.find((f) => f.key === 'service_tier')?.enum?.map((o) => o.value)).toContain('batch')

        const cache: RegistryCache = { schemaVersion: 4, registries: {} }
        const { profileId } = importFragment(cache, fragment, 2)
        const imported = resolveSnapshot(cache, profileId)
        expect(isAnthropicBatchProvider(imported.adapterKind, imported.providerBaseId)).toBe(false)
        expect(imported.schema.find((f) => f.key === 'service_tier')?.enum?.map((o) => o.value)).not.toContain('batch')
    })

    it('drops the Vertex Batch option and the output URI field from schema and uiSchema', () => {
        const snapshot = resolveSnapshot(loadBundledRegistry(), 'vertex-gemini-native:gemini-25-flash')
        expect(snapshot.uiSchema.fields.some((f) => f.key === 'batchOutputUri')).toBe(true)
        const fragment = buildFragmentFromSnapshot(snapshot, 'Mine', 1)
        expect(enumValues(fragment, 'sharedRequestType')).toEqual(['', 'flex', 'priority'])
        expect(fragment.profile.schema?.some((f) => f.key === 'batchOutputUri')).toBe(false)
        expect(fragment.profile.uiSchema?.fields.some((f) => f.key === 'batchOutputUri')).toBe(false)
        expect(snapshot.schema.some((f) => f.key === 'batchOutputUri')).toBe(true)

        const cache: RegistryCache = { schemaVersion: 4, registries: {} }
        const { profileId } = importFragment(cache, fragment, 2)
        const imported = resolveSnapshot(cache, profileId)
        expect(isVertexGeminiBatchProvider(imported.adapterKind, imported.providerBaseId)).toBe(false)
        expect(imported.schema.find((f) => f.key === 'sharedRequestType')?.enum?.map((o) => o.value)).not.toContain('batch')
    })
})

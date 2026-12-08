import { afterEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    store: [] as { callback: (body: any, type: string) => any }[],
}))

vi.mock('src/ts/stores.svelte', () => ({
    bodyIntercepterStore: mocks.store,
}))

import { applyBodyInterceptors, applyBodyInterceptorsToObject, applyBodyInterceptorsToValue, withBodyInterceptors } from './bodyInterceptors'

afterEach(() => {
    mocks.store.length = 0
})

describe('applyBodyInterceptors', () => {
    test('no interceptors returns the body untouched', async () => {
        const body = '{ "a" : 1 }'
        expect(await applyBodyInterceptors(body, 'openai_streaming', [])).toBe(body)
    })

    test('callback receives the parsed object, as the plugin API documents', async () => {
        const seen: unknown[] = []
        const out = await applyBodyInterceptors('{"model":"m","temperature":1}', 'openai_streaming', [{
            callback: (body, type) => {
                seen.push(typeof body, type)
                body.temperature = 0.5
                return body
            },
        }])
        expect(seen).toEqual(['object', 'openai_streaming'])
        expect(JSON.parse(out)).toEqual({ model: 'm', temperature: 0.5 })
    })

    test('a callback written against the string body is retried with the string', async () => {
        const out = await applyBodyInterceptors('{"model":"old"}', 'anthropic_streaming', [{
            callback: (body: string) => body.replace('old', 'new'),
        }])
        expect(JSON.parse(out)).toEqual({ model: 'new' })
    })

    test('falsy return keeps the body; in-place mutation is kept', async () => {
        const out = await applyBodyInterceptors('{"a":1}', 't', [
            { callback: () => undefined },
            { callback: (body) => { body.b = 2 } },
        ])
        expect(JSON.parse(out)).toEqual({ a: 1, b: 2 })
    })

    test('chained interceptors see the previous output, string or object', async () => {
        const out = await applyBodyInterceptors('{"n":1}', 't', [
            { callback: () => '{"n":2}' },
            { callback: (body) => ({ n: body.n + 1 }) },
        ])
        expect(JSON.parse(out)).toEqual({ n: 3 })
    })

    test('a callback that fails both ways is skipped', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const out = await applyBodyInterceptors('{"a":1}', 't', [
            { callback: () => { throw new Error('boom') } },
            { callback: (body) => ({ ...body, ok: true }) },
        ])
        expect(JSON.parse(out)).toEqual({ a: 1, ok: true })
        errorSpy.mockRestore()
    })

    test('a non-JSON body is passed through as a string', async () => {
        const out = await applyBodyInterceptors('a=1&b=2', 't', [
            { callback: (body) => `${body}&c=3` },
        ])
        expect(out).toBe('a=1&b=2&c=3')
    })
})

describe('applyBodyInterceptorsToValue (globalFetch)', () => {
    test('an object body stays an object; string-based callbacks get the retry too', async () => {
        const body = { model: 'old', temperature: 1 }
        const out = await applyBodyInterceptorsToValue(body, 'openai_basic', [
            { callback: (b) => { b.temperature = 0.5; return b } },
            { callback: (b: string) => b.replace('old', 'new') },
        ])
        expect(out).toEqual({ model: 'new', temperature: 0.5 })
    })

    test('a string body stays a string', async () => {
        const out = await applyBodyInterceptorsToValue('{"a":1}', 't', [
            { callback: (b) => ({ ...b, b: 2 }) },
        ])
        expect(typeof out).toBe('string')
        expect(JSON.parse(out as string)).toEqual({ a: 1, b: 2 })
    })

    test('a non-JSON body is handed over as-is and never stringified for a retry', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const form = new FormData()
        const seen: unknown[] = []
        const out = await applyBodyInterceptorsToValue(form, 't', [
            { callback: (b) => { seen.push(b); throw new Error('nope') } },
        ])
        expect(out).toBe(form)
        expect(seen).toEqual([form])
        errorSpy.mockRestore()
    })
})

describe('withBodyInterceptors', () => {
    test('intercepts string bodies with the given type before the inner fetch', async () => {
        const inner = vi.fn(async () => new Response('ok'))
        const types: string[] = []
        mocks.store.push({ callback: (body, type) => { types.push(type); return { ...body, injected: true } } })

        await withBodyInterceptors(inner as typeof fetch, 'preset_openai-compatible')('https://x/v1', {
            method: 'POST',
            headers: { a: 'b' },
            body: '{"model":"m"}',
        })

        expect(types).toEqual(['preset_openai-compatible'])
        const init = (inner.mock.calls[0] as unknown[])[1] as RequestInit
        expect(JSON.parse(init.body as string)).toEqual({ model: 'm', injected: true })
        expect(init.headers).toEqual({ a: 'b' })
    })

    test('passes through untouched without interceptors or with a non-string body', async () => {
        const inner = vi.fn(async () => new Response('ok'))
        const wrapped = withBodyInterceptors(inner as typeof fetch, 't')
        const init = { method: 'POST', body: '{"a":1}' }
        await wrapped('https://x', init)
        expect((inner.mock.calls[0] as unknown[])[1]).toBe(init)

        mocks.store.push({ callback: () => ({ changed: true }) })
        const bytes = new Uint8Array([1, 2])
        const binInit = { method: 'POST', body: bytes }
        await wrapped('https://x', binInit)
        expect((inner.mock.calls[1] as unknown[])[1]).toBe(binInit)
    })
})

describe('applyBodyInterceptorsToObject', () => {
    test('no interceptors returns the same body object', async () => {
        const body = { model: 'm' }
        expect(await applyBodyInterceptorsToObject(body, 'preset_anthropic-messages', [])).toBe(body)
    })

    test('callbacks get a copy, and in-place edits or a returned object both apply', async () => {
        const body = { model: 'm', max_tokens: 10 }
        const out = await applyBodyInterceptorsToObject(body, 'preset_anthropic-messages', [
            { callback: (b) => { b.max_tokens = 20 } },
            { callback: (b) => ({ ...b, metadata: { tag: 'x' } }) },
        ])
        expect(out).toEqual({ model: 'm', max_tokens: 20, metadata: { tag: 'x' } })
        expect(body).toEqual({ model: 'm', max_tokens: 10 })
    })

    test('a string-only interceptor still works through the retry', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const out = await applyBodyInterceptorsToObject({ a: 1 }, 'preset_google-gemini', [
            { callback: (b: string) => b.replace('1', '2').trim() || null },
        ])
        // .replace on the object throws; the retry gets the JSON string.
        expect(out).toEqual({ a: 2 })
        errorSpy.mockRestore()
    })

    test('a result that is not a JSON object keeps the original body', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const body = { a: 1 }
        expect(await applyBodyInterceptorsToObject(body, 't', [{ callback: () => 'not json' }])).toBe(body)
        expect(await applyBodyInterceptorsToObject(body, 't', [{ callback: () => '[1,2]' }])).toBe(body)
        errorSpy.mockRestore()
    })
})

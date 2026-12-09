import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { ProviderRequestJob } from './providerJob'

// requestChatData's post-processing of a provider job (a batch): the answer
// gets the same escape + afterRequest replacers a whole 'success' result does,
// applied when the job resolves. The dispatch target (requestOpenAI) and the
// app seams it touches are stubbed out.

const mocks = vi.hoisted(() => ({
    afterReplacers: new Set<(content: string, type: string) => any>(),
    requestOpenAI: vi.fn(),
    db: {} as any,
}))

vi.mock('ollama/dist/browser.mjs', () => ({ Ollama: class {} }))
vi.mock('src/ts/globalApi.svelte', () => ({ globalFetch: vi.fn(), fetchNative: vi.fn() }))
vi.mock('../../globalApi.svelte', () => ({ globalFetch: vi.fn(), fetchNative: vi.fn() }))
vi.mock('../../plugins/plugins.svelte', () => ({
    pluginProcess: vi.fn(),
    pluginV2: {
        replacerbeforeRequest: new Set(),
        replacerafterRequest: mocks.afterReplacers,
        providers: new Map(),
    },
}))
vi.mock('../../storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
    getCurrentCharacter: () => null,
    getCurrentChat: () => null,
}))
vi.mock('../mcp/mcp', () => ({ getTools: async () => [], callTool: vi.fn(), encodeToolCall: vi.fn(), decodeToolCall: vi.fn() }))
vi.mock('../triggers', () => ({ runTrigger: vi.fn() }))
vi.mock('./openAI/requests', () => ({
    requestOpenAI: mocks.requestOpenAI,
    requestOpenAILegacyInstruct: vi.fn(),
    requestOpenAIResponseAPI: vi.fn(),
}))
vi.mock('../../model/modellist', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../model/modellist')>()
    return {
        ...actual,
        getModelInfo: () => ({ id: 'gpt-4o', format: actual.LLMFormat.OpenAICompatible, flags: [actual.LLMFlags.hasFullSystemPrompt] }),
    }
})
vi.mock('./modelPresetBinding', () => ({
    resolveChatModelBinding: () => ({ kind: 'classic' }),
    classicModelIdFor: () => 'gpt-4o',
    buildModelPresetCredential: vi.fn(),
    applyPromptPresetParams: vi.fn(),
    presetSupportsVision: vi.fn(),
    presetAnthropicCacheTtl: vi.fn(),
    // Exported only where the preset-request-isolation topic is merged.
    resolveClassicFallbackModels: () => [],
}))

import { requestChatData } from './request'

function fakeJob(text: string): ProviderRequestJob {
    return {
        id: 'job-1',
        provider: 'anthropic',
        kind: 'server-batch',
        createdAt: 0,
        getStatus: () => ({ state: 'running' }),
        cancel: async () => {},
        wait: async () => ({ type: 'success', result: text }),
    }
}

beforeEach(() => {
    mocks.afterReplacers.clear()
    mocks.requestOpenAI.mockReset()
    mocks.db = { requestRetrys: 0, fallbackModels: {}, maxResponse: 100, temperature: 80, genTime: 1 }
})

async function requestJob(text: string, escape = false) {
    mocks.requestOpenAI.mockResolvedValueOnce({ type: 'job', job: fakeJob(text) })
    const res = await requestChatData({
        formated: [{ role: 'user', content: 'hi' }],
        bias: {},
        escape,
    } as any, 'model')
    expect(res.type).toBe('job')
    if (res.type !== 'job') throw new Error('expected a job')
    return res.job.wait()
}

describe('requestChatData provider-job post-processing', () => {
    test('escapes, then runs the afterRequest replacers on the job answer', async () => {
        mocks.afterReplacers.add((content) => `${content}!`)

        expect(await requestJob('{a}', true)).toEqual({ type: 'success', result: '\uE9B8a\uE9B9!' })
    })

    test('a throwing afterRequest replacer is skipped instead of failing the paid answer', async () => {
        mocks.afterReplacers.add(() => { throw new Error('plugin bug') })
        mocks.afterReplacers.add((content) => content.toUpperCase())
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})

        expect(await requestJob('answer')).toEqual({ type: 'success', result: 'ANSWER' })
        expect(error).toHaveBeenCalled()
        error.mockRestore()
    })

    test('a Stop while the afterRequest replacers run ends the job as canceled', async () => {
        const controller = new AbortController()
        const finished: unknown[] = []
        const job = { ...fakeJob('answer'), finishMappedResult: (result: unknown) => { finished.push(result) } }
        mocks.requestOpenAI.mockResolvedValueOnce({ type: 'job', job })
        mocks.afterReplacers.add(async (content) => {
            controller.abort()
            return content
        })
        const res = await requestChatData({ formated: [{ role: 'user', content: 'hi' }], bias: {} } as any, 'model')
        if (res.type !== 'job') throw new Error('expected a job')

        // The send pipeline discards an answer after Stop, so the status must
        // end canceled rather than green.
        expect(await res.job.wait({ signal: controller.signal })).toEqual({ type: 'canceled', result: 'Aborted' })
        expect(finished).toEqual([{ type: 'canceled', result: 'Aborted' }])
    })
})

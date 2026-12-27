import { beforeEach, describe, expect, test, vi } from 'vitest'

// The output pipeline for a recovered reply, with every step it drives
// stubbed so the order, the one-shot flag and the follow-up decision are
// observable.

const h = vi.hoisted(() => ({
    db: {} as any,
    selected: 0,
    calls: [] as string[],
    trigger: null as null | ((chat: any) => any),
    tokens: 100,
}))

vi.mock('../stores.svelte', () => ({
    DBState: { get db() { return h.db } },
    selectedCharID: {
        subscribe: (fn: (v: number) => void) => { fn(h.selected); return () => {} },
    },
}))
vi.mock('../storage/database.svelte', () => ({
    normalizeChat: (chat: any) => ({ ...chat, normalized: true }),
}))
vi.mock('../tokenizer', () => ({ tokenize: async () => h.tokens }))
vi.mock('../util', () => ({
    isLastCharPunctuation: () => true,
    trimUntilPunctuation: (s: string) => s,
}))
vi.mock('./index.svelte', () => ({
    runChatOutputListeners: vi.fn(async (_char: any, chat: any, ci: number, chi: number, mi: number) => {
        h.calls.push(`listeners:${ci}/${chi}/${mi}:${chat.message[mi].data}`)
    }),
}))
vi.mock('./inlayScreen', () => ({
    runInlayScreen: (_char: any, data: string) => {
        h.calls.push(`inlay:${data}`)
        return { text: `${data}[inlay]` }
    },
}))
vi.mock('./scripts', () => ({
    processScriptFull: async (_char: any, data: string, mode: string, index: number) => {
        h.calls.push(`${mode}:${index}:${data}`)
        return { data: data.toUpperCase(), emoChanged: false }
    },
    risuChatParser: (data: string) => data,
}))
vi.mock('./triggers', () => ({
    runTrigger: async (_char: any, mode: string, arg: { chat: any }) => {
        h.calls.push(`trigger:${mode}:${arg.chat.message.at(-1).data}`)
        return h.trigger ? h.trigger(arg.chat) : undefined
    },
}))
vi.mock('./tts', () => ({
    sayTTS: async (_char: any, text: string) => { h.calls.push(`tts:${text}`) },
}))

const { runRecoveredReplyOutput, selectedChatHasRecoveredReply } = await import('./recoveredReply')

function setup(last: Record<string, unknown>, dbExtra: Record<string, unknown> = {}) {
    h.db = {
        characters: [{
            chaId: 'c1',
            chatPage: 0,
            reloadKeys: 0,
            chats: [{
                id: 'chat-1',
                message: [
                    { role: 'user', data: 'hi', chatId: 'u1' },
                    { role: 'char', data: ' reply ', chatId: 'gen-1', ...last },
                ],
            }],
        }],
        ...dbExtra,
    }
    h.selected = 0
}

beforeEach(() => {
    h.calls = []
    h.trigger = null
    h.tokens = 100
})

describe('runRecoveredReplyOutput', () => {
    test('runs the live success-path steps in order and clears the flag first', async () => {
        setup({ recoveredOutputPending: true }, { ttsAutoSpeech: true })

        expect(await runRecoveredReplyOutput()).toEqual({ next: 'none' })

        expect(h.calls).toEqual([
            'editoutput:1:reply',
            'inlay:REPLY',
            'tts:REPLY[inlay]',
            'trigger:output:REPLY[inlay]',
            'listeners:0/0/1:REPLY[inlay]',
        ])
        const message = h.db.characters[0].chats[0].message[1]
        expect(message.data).toBe('REPLY[inlay]')
        expect(message).not.toHaveProperty('recoveredOutputPending')
        // One-shot.
        expect(selectedChatHasRecoveredReply()).toBe(false)
        expect(await runRecoveredReplyOutput()).toEqual({ next: 'none' })
    })

    test('does nothing unless the selected chat ends with a flagged reply', async () => {
        setup({})
        expect(await runRecoveredReplyOutput()).toEqual({ next: 'none' })
        expect(h.calls).toEqual([])
    })

    test('the output trigger chat replaces the chat and its re-send is returned', async () => {
        setup({ recoveredOutputPending: true })
        h.trigger = (chat) => ({ chat: { ...chat, message: [...chat.message] }, sendAIprompt: true })

        expect(await runRecoveredReplyOutput()).toEqual({ next: 'resend' })
        expect(h.db.characters[0].chats[0].normalized).toBe(true)
    })

    test('auto-continue wins over the trigger re-send, as in runSendChat', async () => {
        setup({ recoveredOutputPending: true }, { autoContinueMinTokens: 500 })
        h.trigger = (chat) => ({ chat, sendAIprompt: true })
        h.tokens = 12

        expect(await runRecoveredReplyOutput()).toEqual({ next: 'continue', usedContinueTokens: 12 })
    })

    test('a placeholder chat is left for later', async () => {
        setup({ recoveredOutputPending: true })
        h.db.characters[0].chats[0]._placeholder = true

        expect(selectedChatHasRecoveredReply()).toBe(false)
        expect(await runRecoveredReplyOutput()).toEqual({ next: 'none' })
        expect(h.db.characters[0].chats[0].message[1].recoveredOutputPending).toBe(true)
    })
})

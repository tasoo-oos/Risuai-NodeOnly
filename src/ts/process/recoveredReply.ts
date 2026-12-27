import { get } from 'svelte/store'
import { normalizeChat, type Chat } from '../storage/database.svelte'
import { DBState, selectedCharID } from '../stores.svelte'
import { tokenize } from '../tokenizer'
import { isLastCharPunctuation, trimUntilPunctuation } from '../util'
import { runChatOutputListeners } from './index.svelte'
import { runInlayScreen } from './inlayScreen'
import { processScriptFull, risuChatParser } from './scripts'
import { runTrigger } from './triggers'
import { sayTTS } from './tts'

// Output pipeline for a reply that model-job recovery slotted into a chat
// (jobRecovery.ts marks it recoveredOutputPending). A live whole-text reply
// gets these steps in runSendChat (index.svelte.ts); a recovered one missed
// them because the tab that sent it was gone.
//
// Runs only on the SELECTED chat: editoutput scripts, triggers, the CBS
// parser and plugins read the current character/chat, so running them for a
// chat in the background would give them the wrong context. The chat screen
// calls this when the chat is open (DefaultChatScreen.svelte), under a
// generation guard so no send can interleave.
//
// Same steps and order as runSendChat's 'success' path: editoutput, incomplete
// response trim, inlay, TTS, CBS variable pass, output trigger, plugin
// chat-output listeners, then auto-continue before the trigger's re-send. A
// re-send or continue is a new, billed request; the caller starts it. Not
// replayed: the completion notification, the IGP prompt and the emotion /
// image view-screen updates, which belong to the moment of a live reply.

export type RecoveredReplyNext =
    | { next: 'none' }
    | { next: 'resend' }
    | { next: 'continue', usedContinueTokens: number }

function findMessageIndexByChatId(chat: Chat, chatId?: string): number {
    if (!chatId) return -1
    return chat.message.findIndex((message) => message.chatId === chatId)
}

// True when the selected chat ends with a recovered reply still waiting for
// its output pipeline.
export function selectedChatHasRecoveredReply(): boolean {
    const chatroom = DBState.db.characters?.[get(selectedCharID)]
    const chat = chatroom?.chats?.[chatroom.chatPage]
    const last = chat?.message?.[chat.message.length - 1]
    return !!chat && !chat._placeholder && last?.role === 'char' && last.recoveredOutputPending === true
}

export async function runRecoveredReplyOutput(): Promise<RecoveredReplyNext> {
    const none: RecoveredReplyNext = { next: 'none' }
    if (!selectedChatHasRecoveredReply()) return none
    const selectedChar = get(selectedCharID)
    const chatroom = DBState.db.characters[selectedChar]
    const selectedChat = chatroom.chatPage
    const chat = chatroom.chats[selectedChat]
    const msgIndex = chat.message.length - 1
    const message = chat.message[msgIndex]
    // One-shot: cleared before any step runs, so a failing script or a reload
    // mid-pipeline can never replay it (triggers may have side effects).
    delete message.recoveredOutputPending
    const replyId = message.chatId

    const chatAt = () => DBState.db.characters[selectedChar].chats[selectedChat]
    const writeReply = (data: string) => {
        const current = chatAt()
        const index = replyId ? findMessageIndexByChatId(current, replyId) : msgIndex
        if (index !== -1 && current.message[index]) current.message[index].data = data
    }

    const edited = await processScriptFull(chatroom, message.data.trim(), 'editoutput', msgIndex)
    let result = edited.data
    if (DBState.db.removeIncompleteResponse) {
        result = trimUntilPunctuation(result)
    }
    const inlay = runInlayScreen(chatroom, result)
    result = inlay.text
    writeReply(result)
    if (inlay.promise) {
        writeReply(await inlay.promise)
    }
    DBState.db.characters[selectedChar].reloadKeys += 1
    if (DBState.db.ttsAutoSpeech) {
        await sayTTS(chatroom, result)
    }

    const parsed = chatAt()
    parsed.message = parsed.message.map((v) => {
        v.data = risuChatParser(v.data, { chara: chatroom, runVar: true })
        return v
    })
    DBState.db.characters[selectedChar].chats[selectedChat] = parsed
    const triggerResult = await runTrigger(chatroom, 'output', { chat: chatAt() })
    if (triggerResult && triggerResult.chat) {
        DBState.db.characters[selectedChar].chats[selectedChat] = normalizeChat(triggerResult.chat)
    }
    const resend = !!(triggerResult && triggerResult.sendAIprompt)

    const finalChat = chatAt()
    const outputIndex = findMessageIndexByChatId(finalChat, replyId)
    if (outputIndex !== -1) {
        await runChatOutputListeners(chatroom, finalChat, selectedChar, selectedChat, outputIndex)
    }

    const resultTokens = await tokenize(result)
    if ((DBState.db.autoContinueMinTokens > 0 && resultTokens < DBState.db.autoContinueMinTokens)
        || (DBState.db.autoContinueChat && !isLastCharPunctuation(result))) {
        return { next: 'continue', usedContinueTokens: resultTokens }
    }
    if (resend) return { next: 'resend' }
    return none
}

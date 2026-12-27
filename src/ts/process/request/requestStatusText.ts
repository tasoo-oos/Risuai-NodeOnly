import { language } from '../../../lang'
import { languageEnglish } from '../../../lang/en'

export function requestStatusText(key: keyof typeof language.requestStatus): string {
    const text = language.requestStatus[key] ?? languageEnglish.requestStatus[key]
    return typeof text === 'string' ? text : String(key)
}

const deferredStatus = {
    batchSubmitting: 'deferredSubmitting', batchSubmitted: 'deferredSubmitted',
    batchRunning: 'deferredRunning', batchCancelRequested: 'deferredCancelRequested',
    batchCanceled: 'deferredCanceled', batchFailed: 'deferredFailed', batchSucceeded: 'deferredSucceeded',
} as const

export function asyncRequestStatusText(key: keyof typeof deferredStatus, deferred = false): string {
    return requestStatusText(deferred ? deferredStatus[key] : key)
}

export function deferredPartialWarning(finishReason?: string): string | undefined {
    if (finishReason === 'requires_continuation') return requestStatusText('deferredContinuation')
    if (finishReason === 'incomplete') return requestStatusText('deferredPartial')
}

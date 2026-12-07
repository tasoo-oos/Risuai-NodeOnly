import type { AdapterUsage } from 'src/ts/preset/adapter'
import { recordRequestLog, stripInlineMedia, type RequestLogRoute, type RequestLogSource } from 'src/ts/requestLog'

// Request-log rows for a provider batch job (Anthropic Message Batches, Vertex
// batch prediction). A batch is a create call, status polls for hours or days,
// and a results read; polls and cancel calls are not logged, since they would
// bury the generation and the per-message viewer shows only a generation's
// latest row. Two rows are written:
//  - 'submit', as soon as the create call returns: the submitted request and
//    the provider's acknowledgement (which carries the batch/job id). A batch
//    is billed once accepted, so this row exists even if the tab closes or the
//    caller never waits for the result.
//  - 'result', when the batch reaches a final outcome: the URL the outcome was
//    read from and its body as the response. It repeats the submitted request
//    so the viewer's latest row shows the request and its answer together.
//    Its duration spans the whole batch.
export interface BatchRequestLog {
    phase: 'submit' | 'result'
    startedAt: number
    durationMs: number
    url: string
    method: 'POST' | 'GET'
    requestHeaders: Record<string, string>
    requestBody: string
    status?: number
    success: boolean
    aborted: boolean
    responseBody?: string
    responseType?: string
    errorMessage?: string
    usage?: AdapterUsage
}

export interface BatchRequestLoggerInit {
    source: RequestLogSource
    /** Generation key the per-message log viewer looks rows up by. */
    genId: string
    model: string
    provider: string
    /** The transport fetchNative last used (direct or proxy). */
    route: () => RequestLogRoute | undefined
}

export async function safeJson(response: Response): Promise<unknown> {
    try {
        return await response.json()
    } catch {
        return undefined
    }
}

export async function safeResponseText(response: Response): Promise<string> {
    try {
        return await response.text()
    } catch (e) {
        return e instanceof Error ? e.message : String(e)
    }
}

export function emitBatchRequestLog(
    onRequestLog: ((entry: BatchRequestLog) => void) | undefined,
    entry: BatchRequestLog,
): void {
    if (!onRequestLog) return
    try {
        onRequestLog(entry)
    } catch (e) {
        // Logging must never affect the request.
        console.error('[ModelPreset] batch logging failed', e)
    }
}

// Sends batch rows to the server request log (save/request-logs.db). The
// batch path cannot use the transport-wrapping log scope, which would record
// every status poll and file the create acknowledgement as the answer.
// Headers go through as-is; the server masks credentials on ingest, as it
// does for every other row.
export function createBatchRequestLogger(
    init: BatchRequestLoggerInit,
): (entry: BatchRequestLog) => void {
    return (entry) => {
        recordRequestLog({
            timestamp: entry.startedAt,
            category: 'llm',
            source: init.source,
            chatId: init.genId,
            generationId: init.genId,
            model: init.model,
            provider: init.provider,
            url: entry.url,
            method: entry.method,
            status: entry.status,
            success: entry.success,
            aborted: entry.aborted,
            route: init.route(),
            streaming: false,
            durationMs: entry.durationMs,
            requestHeaders: JSON.stringify(entry.requestHeaders),
            requestBody: stripInlineMedia(entry.requestBody),
            responseBody: entry.responseBody === undefined ? undefined : stripInlineMedia(entry.responseBody.trim()),
            responseType: entry.responseType,
            errorMessage: entry.errorMessage,
            inputTokens: entry.usage?.promptTokens,
            outputTokens: entry.usage?.completionTokens,
            cachedTokens: entry.usage?.cachedTokens,
            reasoningTokens: entry.usage?.reasoningTokens,
        })
    }
}

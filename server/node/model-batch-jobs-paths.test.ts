import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import nodeCrypto from 'node:crypto'
import Database from 'better-sqlite3'
import modelJobsPkg from './model-jobs.cjs'
import batchJobsPkg from './batch-jobs.cjs'

// Regression coverage for the durable batch runner's fragile paths: terminal
// atomicity, wakeable polling, cancel delivery, restart recovery, provider
// deadlines, request-log propagation, payload validation and result parsing.

const { createModelJobs } = modelJobsPkg as {
    createModelJobs: (opts: Record<string, unknown>) => any
}
const {
    createAnthropicBatchAdapter,
    createVertexBatchAdapter,
    createGoogleTokenProvider,
} = batchJobsPkg as Record<string, any>

const BATCH_URL = 'https://api.anthropic.test/v1/messages/batches'
const API_ROOT = 'https://vertex.example/v1'
const JOBS_URL = `${API_ROOT}/projects/p/locations/us-central1/batchPredictionJobs`
const JOB_NAME = 'projects/p/locations/us-central1/batchPredictionJobs/123'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GCS_LIST = 'https://storage.googleapis.com/storage/v1/b/test-bucket/o?'
const GCS_UPLOAD = 'https://storage.googleapis.com/upload/storage/v1/'
const OUTPUT_DIR = 'prefix/cid/output'
const GEMINI_RESPONSE = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'vertex answer' }] }, finishReason: 'STOP' }],
}

const { privateKey } = nodeCrypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const SERVICE_ACCOUNT = {
    type: 'service_account',
    client_email: 'batch@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: TOKEN_URL,
}
const SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT)

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function text(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (cond()) return
        await sleep(5)
    }
    throw new Error(`timed out waiting for ${label}`)
}

async function waitFor(store: any, jobId: string, statuses: string[], timeoutMs = 5000) {
    await waitUntil(() => statuses.includes(store.getJob(jobId)?.status), `${jobId} -> ${statuses.join('/')}`, timeoutMs)
    return store.getJob(jobId)
}

function readRow(saveDir: string, jobId: string): Record<string, any> | undefined {
    const db = new Database(path.join(saveDir, 'model-jobs.db'), { readonly: true })
    try {
        return db.prepare(`SELECT * FROM model_jobs WHERE id = ?`).get(jobId) as Record<string, any> | undefined
    } finally {
        db.close()
    }
}

function anthropicArgs(chatId: string, extra: Record<string, unknown> = {}) {
    return {
        provider: 'anthropic',
        chatId,
        generationId: `gen-${chatId}`,
        adapterKind: 'anthropic-messages',
        customId: 'cid',
        batchUrl: BATCH_URL,
        headers: { 'x-api-key': 'secret-key' },
        body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
        ...extra,
    }
}

function vertexArgs(chatId: string, extra: Record<string, unknown> = {}) {
    return {
        provider: 'vertex-gemini',
        chatId,
        generationId: `gen-${chatId}`,
        adapterKind: 'google-gemini',
        customId: 'cid',
        apiRoot: API_ROOT,
        jobsUrl: JOBS_URL,
        modelPath: 'publishers/google/models/gemini-test',
        output: { bucket: 'test-bucket', prefix: 'prefix' },
        body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
        serviceAccountJson: SERVICE_ACCOUNT_JSON,
        ...extra,
    }
}

const succeededLine = (customId = 'cid', message: unknown = { type: 'message', content: [{ type: 'text', text: 'ok' }] }) =>
    JSON.stringify({ custom_id: customId, result: { type: 'succeeded', message } })

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>

// Records every call; `routes` answers by URL (first matching predicate).
function fakeFetch(routes: [(url: string) => boolean, Handler][]) {
    const calls: { url: string, init?: RequestInit }[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({ url, init })
        for (const [match, handler] of routes) {
            if (match(url)) return handler(url, init)
        }
        throw new Error(`unexpected ${url}`)
    }) as typeof fetch
    const count = (url: string) => calls.filter((call) => call.url === url).length
    return { fetchImpl, calls, count }
}

const is = (expected: string) => (url: string) => url === expected

// GCS list/download double for the Vertex result reader. `pages` maps a page
// token ('' = first page) to its listing; `files` maps object names to bodies.
function gcsRoutes(pages: Record<string, unknown>, files: Record<string, string>): [(url: string) => boolean, Handler][] {
    return [
        [(url) => url.startsWith(GCS_LIST), (url) => {
            const token = new URL(url).searchParams.get('pageToken') ?? ''
            return json(pages[token] ?? { items: [] })
        }],
        [(url) => url.includes('/o/') && url.includes('alt=media'), (url) => {
            const name = decodeURIComponent(new URL(url).pathname.split('/o/')[1])
            return name in files ? text(files[name]) : text('missing', 404)
        }],
    ]
}

describe('model-jobs batch runner paths', () => {
    const cleanups: (() => void)[] = []

    afterEach(() => {
        while (cleanups.length > 0) cleanups.pop()?.()
    })

    function tempDir(label: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `model-batch-${label}-`))
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
        return dir
    }

    function makeStore(saveDir: string, fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
        const store = createModelJobs({ saveDir, fetchImpl, batchPollMs: 10, ...extra })
        let closed = false
        cleanups.push(() => {
            if (!closed) store.close()
        })
        const close = store.close
        store.close = () => {
            closed = true
            close()
        }
        return store
    }

    // Insert a batch row as a previous process would have left it.
    function seedBatchRow(saveDir: string, row: {
        id: string
        provider: 'anthropic' | 'vertex-gemini'
        meta: unknown
        credential: string | null
        cancelRequestedAt?: number
        createdAt?: number
        targetOrigin?: string
    }) {
        const dbPath = path.join(saveDir, 'model-jobs.db')
        if (!fs.existsSync(dbPath)) createModelJobs({ saveDir, fetchImpl: fakeFetch([]).fetchImpl }).close()
        const db = new Database(dbPath)
        try {
            db.prepare(`INSERT INTO model_jobs
                (id, chat_id, generation_id, adapter_kind, kind, streaming, status, created_at, job_type,
                 batch_provider, batch_state, batch_message, batch_meta, batch_credential, batch_cancel_requested_at, target_origin)
                VALUES (?, ?, 'gen', ?, 'main', 0, 'running', ?, 'batch', ?, 'running', 'running', ?, ?, ?, ?)`)
                .run(
                    row.id,
                    `chat-${row.id}`,
                    row.provider === 'anthropic' ? 'anthropic-messages' : 'google-gemini',
                    row.createdAt ?? Date.now(),
                    row.provider,
                    JSON.stringify(row.meta),
                    row.credential,
                    row.cancelRequestedAt ?? null,
                    row.targetOrigin ?? null,
                )
        } finally {
            db.close()
        }
    }

    const anthropicMeta = (batchId: string) => ({
        provider: 'anthropic',
        customId: 'cid',
        timeoutMs: 60 * 60_000,
        deadlineAt: Date.now() + 60 * 60_000,
        batchUrl: BATCH_URL,
        ref: { batchId },
        log: {},
    })

    const vertexMeta = (apiRoot = API_ROOT) => ({
        provider: 'vertex-gemini',
        customId: 'cid',
        timeoutMs: 60 * 60_000,
        apiRoot,
        jobsUrl: `${apiRoot}/projects/p/locations/us-central1/batchPredictionJobs`,
        modelPath: 'publishers/google/models/gemini-test',
        output: { bucket: 'test-bucket', prefix: 'prefix' },
        ref: { jobName: JOB_NAME },
        log: {},
    })

    // --- 1: atomic terminal transition -------------------------------------

    it('keeps the terminal transition atomic: a failed credential wipe leaves the row running', async () => {
        const saveDir = tempDir('atomic')
        let releasePoll!: () => void
        const pollGate = new Promise<void>((resolve) => { releasePoll = resolve })
        const { fetchImpl } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_atomic' })],
            [is(`${BATCH_URL}/batch_atomic`), async () => {
                await pollGate
                return json({ processing_status: 'ended' })
            }],
            [is(`${BATCH_URL}/batch_atomic/results`), () => text(`${succeededLine()}\n`)],
        ])
        const logger = { error: vi.fn() }
        const store = makeStore(saveDir, fetchImpl, { logger })
        const created = await store.createBatchJob(anthropicArgs('chat-atomic'))
        expect(created.error).toBeUndefined()

        // Simulate the process dying at the credential wipe: SQLite rejects
        // it. With the old three-statement sequence the row was already
        // terminal (and its meta rewritten) at this point.
        const raw = new Database(path.join(saveDir, 'model-jobs.db'))
        raw.exec(`CREATE TRIGGER block_wipe BEFORE UPDATE ON model_jobs
            WHEN NEW.batch_credential IS NULL AND OLD.batch_credential IS NOT NULL
            BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`)
        raw.close()
        const metaBefore = readRow(saveDir, created.jobId)?.batch_meta
        releasePoll()

        await waitUntil(
            () => logger.error.mock.calls.some(([message]) => message === '[model-jobs] batch finalize failed'),
            'finalize failure to be logged',
        )
        const row = readRow(saveDir, created.jobId)!
        expect(row.status).toBe('running')
        expect(row.ended_at).toBeNull()
        expect(row.batch_credential).toContain('secret-key')
        expect(row.batch_meta).toBe(metaBefore)
    })

    // --- 2: wakeable poll sleep --------------------------------------------

    it('wakes a sleeping poll loop so Stop is delivered immediately', async () => {
        const saveDir = tempDir('wake')
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_wake' })],
            [is(`${BATCH_URL}/batch_wake/cancel`), () => json({})],
            [is(`${BATCH_URL}/batch_wake`), () => json({ processing_status: 'in_progress' })],
        ])
        // A one-minute poll interval: without the wake the cancel would wait.
        const store = makeStore(saveDir, fetchImpl, { batchPollMs: 60_000 })
        const created = await store.createBatchJob(anthropicArgs('chat-wake'))
        await waitUntil(() => count(`${BATCH_URL}/batch_wake`) === 1, 'first poll')
        await waitUntil(() => store.getJob(created.jobId).batchState === 'running', 'running state')

        expect(store.cancelBatchJob(created.jobId)).toMatchObject({ cancelling: true })
        await waitUntil(() => count(`${BATCH_URL}/batch_wake/cancel`) === 1, 'cancel delivery', 1000)
        // The woken pass polls once more, then sleeps again; a repeated Stop
        // is a no-op instead of forcing another immediate pass.
        await waitUntil(() => count(`${BATCH_URL}/batch_wake`) === 2, 'post-cancel poll', 1000)
        expect(store.cancelBatchJob(created.jobId)).toMatchObject({ cancelling: true })
        await sleep(50)
        expect(count(`${BATCH_URL}/batch_wake/cancel`)).toBe(1)
        expect(count(`${BATCH_URL}/batch_wake`)).toBe(2)
        expect(store.getJob(created.jobId).batchState).toBe('cancel-requested')
    })

    it('wakes a stalled poll request immediately for Stop', async () => {
        const saveDir = tempDir('wake-pending')
        let polls = 0
        const { fetchImpl, calls, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_pending' })],
            [is(`${BATCH_URL}/batch_pending/cancel`), () => json({})],
            [is(`${BATCH_URL}/batch_pending`), () => {
                polls += 1
                if (polls === 1) return new Promise<Response>(() => {})
                return json({ processing_status: 'ended' })
            }],
        ])
        const store = makeStore(saveDir, fetchImpl, { batchPollMs: 60_000 })
        const created = await store.createBatchJob(anthropicArgs('chat-wake-pending'))
        await waitUntil(() => polls === 1, 'poll in flight')
        store.cancelBatchJob(created.jobId)
        await waitFor(store, created.jobId, ['aborted'], 1000)
        expect(calls[1].init?.signal?.aborted).toBe(true)
        expect(count(`${BATCH_URL}/batch_pending/cancel`)).toBe(1)
    })

    it('sleeps on an unref\'d timer and close() wakes it without touching the closed DB', async () => {
        const saveDir = tempDir('close')
        const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_close' })],
            [is(`${BATCH_URL}/batch_close`), () => json({ processing_status: 'in_progress' })],
        ])
        const logger = { error: vi.fn() }
        const store = makeStore(saveDir, fetchImpl, { batchPollMs: 60_000, logger })
        const before = timers()
        const created = await store.createBatchJob(anthropicArgs('chat-close'))
        // 'running' is written right before the loop arms its sleep.
        await waitUntil(() => store.getJob(created.jobId).batchState === 'running', 'running state')
        await sleep(0)
        // The loop is now asleep for a minute, on a timer that does not hold
        // the process open.
        expect(timers()).toBe(before)
        store.close()
        await sleep(20)
        expect(count(`${BATCH_URL}/batch_close`)).toBe(1)
        expect(logger.error).not.toHaveBeenCalled()
    })

    it('aborts a stalled Vertex OAuth body on close and keeps the row resumable', async () => {
        const saveDir = tempDir('close-oauth')
        seedBatchRow(saveDir, {
            id: 'resume-oauth', provider: 'vertex-gemini', meta: vertexMeta(),
            credential: JSON.stringify({ serviceAccountJson: SERVICE_ACCOUNT_JSON }),
        })
        const oauthResponse = json({})
        oauthResponse.text = vi.fn(() => new Promise<string>(() => {}))
        const { fetchImpl, calls } = fakeFetch([[is(TOKEN_URL), () => oauthResponse]])
        const logger = { error: vi.fn() }
        const store = makeStore(saveDir, fetchImpl, { logger })
        await waitUntil(() => vi.mocked(oauthResponse.text).mock.calls.length > 0, 'stalled OAuth body')
        store.close()
        expect(calls[0].init?.signal?.aborted).toBe(true)
        await sleep(20)
        expect(readRow(saveDir, 'resume-oauth')?.status).toBe('running')
        expect(logger.error).not.toHaveBeenCalled()
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL])
    })

    it('does not leak a failed attempt\'s result log into the fallback finalization', async () => {
        const saveDir = tempDir('fallback')
        const { fetchImpl } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_fb' })],
            [is(`${BATCH_URL}/batch_fb`), () => json({ processing_status: 'ended' })],
            [is(`${BATCH_URL}/batch_fb/results`), () => text(`${succeededLine()}\n`)],
        ])
        const logger = { error: vi.fn() }
        let releasePoll!: () => void
        const gate = new Promise<void>((resolve) => { releasePoll = resolve })
        const gatedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === `${BATCH_URL}/batch_fb`) await gate
            return fetchImpl(input, init)
        }) as typeof fetch
        const store = makeStore(saveDir, gatedFetch, { logger })
        const created = await store.createBatchJob(anthropicArgs('chat-fallback'))
        // Only the 'done' transition (it stores content_type) is rejected.
        const raw = new Database(path.join(saveDir, 'model-jobs.db'))
        raw.exec(`CREATE TRIGGER block_done BEFORE UPDATE ON model_jobs
            WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`)
        raw.close()
        releasePoll()
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toContain('simulated failure')
        expect(job.batchResult).toBeUndefined()
        expect(readRow(saveDir, created.jobId)!.batch_credential).toBeNull()
    })

    // --- 3 / 4: request logs survive failures ------------------------------

    it('records the last failing poll response when the transient window expires', async () => {
        const saveDir = tempDir('poll-log')
        let clock = 1_000_000
        const now = () => {
            const value = clock
            clock += 61_000
            return value
        }
        const { fetchImpl } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_503' })],
            [is(`${BATCH_URL}/batch_503`), () => text('{"error":"overloaded upstream"}', 503)],
        ])
        const store = makeStore(saveDir, fetchImpl, { now })
        const created = await store.createBatchJob(anthropicArgs('chat-poll-log'))
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toContain('overloaded upstream')
        expect(job.batchResult).toMatchObject({ url: `${BATCH_URL}/batch_503`, status: 503 })
        expect(job.batchResult.responseBody).toContain('overloaded upstream')
    })

    it('attaches the request log to invalid-JSON provider responses', async () => {
        const saveDir = tempDir('json-log')
        const { fetchImpl } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_html' })],
            [is(`${BATCH_URL}/batch_html`), () => text('<html>bad gateway page</html>', 200)],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(anthropicArgs('chat-json-log'))
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toBe('Invalid JSON from provider')
        expect(job.batchResult).toMatchObject({ status: 200, responseBody: '<html>bad gateway page</html>' })

        const submitStore = makeStore(tempDir('json-log-submit'), fakeFetch([
            [is(BATCH_URL), () => text('<html>login wall</html>', 200)],
        ]).fetchImpl)
        const rejected = await submitStore.createBatchJob(anthropicArgs('chat-json-submit'))
        expect(rejected.httpStatus).toBe(502)
        expect(rejected.submit).toMatchObject({ status: 200, success: false, responseBody: '<html>login wall</html>' })
    })

    // --- 5 / 6 / 7: validation before anything is persisted ----------------

    it('rejects dot segments in the raw batch URLs', async () => {
        const saveDir = tempDir('dots')
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        for (const batchUrl of [
            'https://api.anthropic.test/v1/../v1/messages/batches',
            'https://api.anthropic.test/v1/./messages/batches',
            'https://api.anthropic.test/v1/messages/batches/..',
        ]) {
            const result = await store.createBatchJob(anthropicArgs('chat-dots', { batchUrl }))
            expect(result).toMatchObject({ httpStatus: 400, error: 'Anthropic batch URL must not contain dot segments' })
        }
        const vertex = await store.createBatchJob(vertexArgs('chat-dots', {
            jobsUrl: `${API_ROOT}/projects/p/../p/locations/us-central1/batchPredictionJobs`,
        }))
        expect(vertex).toMatchObject({ httpStatus: 400, error: 'Vertex batch jobs URL must not contain dot segments' })
        expect(store.listJobs('active')).toEqual([])
        expect(calls).toEqual([])
    })

    it('accepts only an opaque Anthropic batch id before using it in URLs', async () => {
        for (const id of ['..', '.', 'a/b', '', 'batch?x=1']) {
            const saveDir = tempDir('batch-id')
            const { fetchImpl, calls } = fakeFetch([[is(BATCH_URL), () => json({ id })]])
            const store = makeStore(saveDir, fetchImpl)
            const result = await store.createBatchJob(anthropicArgs('chat-batch-id'))
            expect(result).toMatchObject({ httpStatus: 502, error: 'No batch id returned from Anthropic batch request' })
            await sleep(20)
            expect(calls.map((call) => call.url)).toEqual([BATCH_URL])
            expect(readRow(saveDir, result.jobId)?.batch_credential).toBeNull()
        }
    })

    it('rejects a malformed service account before writing the journal, row or clearing the pending send', async () => {
        const saveDir = tempDir('sa')
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        store.registerPendingSend({ chatId: 'chat-sa', generationId: 'gen-chat-sa' })
        const cases: [string, string][] = [
            ['{not json', 'Service account JSON is not valid JSON'],
            [JSON.stringify({ ...SERVICE_ACCOUNT, token_uri: 'https://evil.test/token' }), 'Service account token_uri is not allowed'],
            [JSON.stringify({ ...SERVICE_ACCOUNT, private_key: 'not a pem' }), 'Service account private_key is not a PEM-formatted PKCS#8 key'],
            [JSON.stringify({ ...SERVICE_ACCOUNT, type: 'authorized_user' }), 'Service account JSON has unsupported type'],
        ]
        for (const [serviceAccountJson, error] of cases) {
            const result = await store.createBatchJob(vertexArgs('chat-sa', { serviceAccountJson }))
            expect(result).toEqual({ error, httpStatus: 400 })
        }
        expect(fs.readdirSync(path.join(saveDir, 'model-jobs'))).toEqual([])
        expect(store.listJobs('active')).toEqual([])
        expect(store.listPendingSends().map((row: any) => row.chatId)).toEqual(['chat-sa'])
        expect(calls).toEqual([])
    })

    // --- a: cancel during submit -------------------------------------------

    it('keeps a Stop that arrives while submit is in flight and delivers it', async () => {
        const saveDir = tempDir('submit-cancel')
        let releaseSubmit!: () => void
        const submitGate = new Promise<void>((resolve) => { releaseSubmit = resolve })
        let cancelled = false
        const { fetchImpl, calls, count } = fakeFetch([
            [is(BATCH_URL), async () => {
                await submitGate
                return json({ id: 'batch_inflight' })
            }],
            [is(`${BATCH_URL}/batch_inflight/cancel`), () => {
                cancelled = true
                return json({})
            }],
            [is(`${BATCH_URL}/batch_inflight`), () => json({ processing_status: cancelled ? 'ended' : 'in_progress' })],
            [is(`${BATCH_URL}/batch_inflight/results`), () => text(`${succeededLine()}\n`)],
        ])
        const store = makeStore(saveDir, fetchImpl, { batchPollMs: 60_000 })
        const pending = store.createBatchJob(anthropicArgs('chat-submit-cancel'))
        await waitUntil(() => count(BATCH_URL) === 1, 'submit in flight')
        const [row] = store.listJobs('active')
        expect(store.cancelBatchJob(row.id)).toMatchObject({ cancelling: true })
        expect(calls[0].init?.signal?.aborted).toBe(false)

        releaseSubmit()
        const created = await pending
        expect(created.jobId).toBe(row.id)
        expect(store.getJob(row.id).batchState).toBe('cancel-requested')
        expect(JSON.parse(readRow(saveDir, row.id)!.batch_meta).ref).toEqual({ batchId: 'batch_inflight' })
        // The runner's first pass delivers the cancel without waiting a tick.
        const job = await waitFor(store, row.id, ['aborted'])
        expect(count(`${BATCH_URL}/batch_inflight/cancel`)).toBe(1)
        expect(count(`${BATCH_URL}/batch_inflight/results`)).toBe(0)
        expect(job.batchCancelRequested).toBe(true)
        expect(readRow(saveDir, row.id)!.batch_credential).toBeNull()
    })

    it('times out a stalled Vertex create body without resubmitting or holding the chat guard', async () => {
        const saveDir = tempDir('create-timeout')
        const stalled = json({})
        stalled.text = () => new Promise<string>(() => {})
        const { fetchImpl, calls, count } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok' })],
            [(url) => url.startsWith(GCS_UPLOAD), () => json({ name: 'input' })],
            [is(JOBS_URL), () => stalled],
        ])
        const store = makeStore(saveDir, fetchImpl, { batchStepTimeoutMs: 50 })
        const args = vertexArgs('chat-create-timeout')
        store.registerPendingSend({ chatId: args.chatId, generationId: args.generationId })
        const result = await store.createBatchJob(args)
        expect(result).toMatchObject({ httpStatus: 502, error: 'Batch provider request timed out' })
        expect(calls.at(-1)?.init?.signal?.aborted).toBe(true)
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, expect.stringContaining(GCS_UPLOAD), JOBS_URL])
        expect(count(JOBS_URL)).toBe(1)
        expect(store.hasPendingChatWork(args.chatId)).toBe(false)
        expect(readRow(saveDir, result.jobId)!.batch_credential).toBeNull()
    })

    // --- b: Vertex OAuth token handling ------------------------------------

    function vertexSubmitRoutes(): [(url: string) => boolean, Handler][] {
        return [
            [(url) => url.startsWith(GCS_UPLOAD), () => json({ name: 'input' })],
            [is(JOBS_URL), () => json({ name: JOB_NAME })],
        ]
    }

    it('invalidates a rejected Vertex token and mints a fresh one on the next tick', async () => {
        const saveDir = tempDir('vertex-401')
        let tokens = 0
        const pollAuth: string[] = []
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: `tok-${++tokens}`, expires_in: 3600 })],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), (_url, init) => {
                pollAuth.push(String((init?.headers as Record<string, string>).Authorization))
                return pollAuth.length === 1
                    ? text('token expired', 401)
                    : json({ state: 'JOB_STATE_SUCCEEDED' })
            }],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ response: GEMINI_RESPONSE })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-401'))
        expect(created.error).toBeUndefined()
        const job = await waitFor(store, created.jobId, ['done'])
        expect(pollAuth.slice(0, 2)).toEqual(['Bearer tok-1', 'Bearer tok-2'])
        expect(tokens).toBe(2)
        expect(JSON.parse(fs.readFileSync(store.journalPath(job.id), 'utf-8'))).toEqual(GEMINI_RESPONSE)
    })

    it('fails fast when the OAuth token endpoint rejects the service account', async () => {
        const saveDir = tempDir('vertex-oauth-400')
        let tokens = 0
        const { fetchImpl, count } = fakeFetch([
            [is(TOKEN_URL), () => (++tokens === 1
                ? json({ access_token: 'tok-1', expires_in: 3600 })
                : json({ error: 'invalid_grant' }, 400))],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), () => text('token revoked', 401)],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-oauth'))
        const job = await waitFor(store, created.jobId, ['failed'], 2000)
        expect(job.error).toContain('Google OAuth token request failed')
        expect(job.error).toContain('invalid_grant')
        expect(count(`${API_ROOT}/${JOB_NAME}`)).toBe(1)
        expect(readRow(saveDir, created.jobId)!.batch_credential).toBeNull()
    })

    it('classifies OAuth token endpoint failures: 4xx definitive, 5xx/429 retryable', async () => {
        for (const [status, transient] of [[400, false], [403, false], [429, true], [500, true], [503, true]] as const) {
            let calls = 0
            const provider = createGoogleTokenProvider({
                serviceAccountJson: SERVICE_ACCOUNT_JSON,
                now: Date.now,
                fetchImpl: (async () => (++calls === 1
                    ? text('{"error":"x"}', status)
                    : json({ access_token: 'tok-ok', expires_in: 3600 }))) as typeof fetch,
            })
            const error = await provider.getToken().then(() => null, (e: any) => e)
            expect(error).toMatchObject({ transient, status })
            // A failed exchange is not cached: the next call tries again.
            await expect(provider.getToken()).resolves.toBe('tok-ok')
        }
        // A malformed token response never keeps its (possibly secret) body.
        const malformed = createGoogleTokenProvider({
            serviceAccountJson: SERVICE_ACCOUNT_JSON,
            now: Date.now,
            fetchImpl: (async () => text('{"access_token":"ya29.SECRET"')) as typeof fetch,
        })
        const error = await malformed.getToken().then(() => null, (e: any) => e)
        expect(error).toMatchObject({ message: 'Google OAuth token response is not valid JSON', transient: false })
        expect(error.body).toBeUndefined()
        expect(error.log).toBeUndefined()
    })

    // --- c: restart recovery ----------------------------------------------

    it.each([false, true])('resumes a Vertex batch after a restart (custom gateway: %s)', async (customGateway) => {
        const saveDir = tempDir('resume-vertex')
        const apiRoot = customGateway ? new URL('http://vertex-gateway.example:8443/proxy/地域/v1beta1').href : API_ROOT
        const meta = vertexMeta(apiRoot)
        seedBatchRow(saveDir, {
            id: 'resume-vertex',
            provider: 'vertex-gemini',
            meta,
            targetOrigin: customGateway ? meta.jobsUrl : undefined,
            credential: JSON.stringify({ serviceAccountJson: SERVICE_ACCOUNT_JSON }),
        })
        const { fetchImpl, count } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [is(`${apiRoot}/${JOB_NAME}`), () => json({ state: 'JOB_STATE_SUCCEEDED' })],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ response: GEMINI_RESPONSE })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        await waitFor(store, 'resume-vertex', ['done'])
        expect(JSON.parse(fs.readFileSync(store.journalPath('resume-vertex'), 'utf-8'))).toEqual(GEMINI_RESPONSE)
        expect(count(meta.jobsUrl)).toBe(0)
        expect(readRow(saveDir, 'resume-vertex')!.batch_credential).toBeNull()
    })

    it('rejects corrupted Vertex endpoint, output and reference metadata before OAuth on restart', () => {
        const saveDir = tempDir('resume-invalid-vertex')
        const invalid = [
            [{ apiRoot: 'https://other.test/v1' }, 'must share an origin'],
            [{ apiRoot: 'https://vertex.example/v1/../v1' }, 'must not contain dot segments'],
            [{ apiRoot: 'https://vertex.example/v1/%2e%2e/v1' }, 'must not contain dot segments'],
            [{ jobsUrl: `${JOBS_URL}?` }, 'must not contain a query string or fragment'],
            [{ ...vertexMeta('https://other.test/v1') }, 'does not match the stored target'],
            [{ modelPath: 'models/gemini-test' }, 'model path is invalid'],
            [{ output: { bucket: 'test-bucket', prefix: 'prefix/../x' } }, 'output prefix is invalid'],
            [{ output: { bucket: '../other', prefix: '' } }, 'output bucket is invalid'],
            [{ customId: '../bad' }, 'Invalid batch custom id'],
            [{ ref: { jobName: JOB_NAME.replace('/123', '/../') } }, 'Invalid stored Vertex batch job name'],
            [{ ref: { jobName: JOB_NAME.replace('/123', '/..') } }, 'Invalid stored Vertex batch job name'],
        ] as const
        invalid.forEach(([overrides], index) => seedBatchRow(saveDir, {
            id: `invalid-vertex-${index}`,
            provider: 'vertex-gemini',
            meta: { ...vertexMeta(), ...overrides },
            targetOrigin: JOBS_URL,
            credential: JSON.stringify({ serviceAccountJson: SERVICE_ACCOUNT_JSON }),
            cancelRequestedAt: Date.now(),
        }))
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        invalid.forEach(([, error], index) => {
            const id = `invalid-vertex-${index}`
            expect(store.getJob(id)).toMatchObject({ status: 'failed', claimed: false })
            expect(store.getJob(id).error).toContain(error)
            expect(readRow(saveDir, id)!.batch_credential).toBeNull()
        })
        expect(calls).toEqual([])
    })

    it('forwards validated custom headers to Vertex gateway calls only and clears them at terminal', async () => {
        const saveDir = tempDir('vertex-custom-headers')
        const { fetchImpl, calls, count } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), () => json({
                state: 'JOB_STATE_SUCCEEDED', echo: 'private-proxy-option quota-project',
            })],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ response: GEMINI_RESPONSE })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-custom-headers', {
            headers: { 'X-My-Proxy-Option': 'private-proxy-option', 'x-goog-user-project': 'quota-project' },
        }))
        expect(created.error).toBeUndefined()
        await waitFor(store, created.jobId, ['done'])
        expect(readRow(saveDir, created.jobId)!.batch_credential).toBeNull()
        expect(count(JOBS_URL)).toBe(1)
        expect(count(`${API_ROOT}/${JOB_NAME}`)).toBe(1)
        for (const { url, init } of calls) {
            const headers = new Headers(init?.headers)
            const gateway = url === JOBS_URL || url === `${API_ROOT}/${JOB_NAME}`
            expect(headers.get('x-my-proxy-option')).toBe(gateway ? 'private-proxy-option' : null)
            expect(headers.get('x-goog-user-project')).toBe(gateway ? 'quota-project' : null)
        }
        expect(JSON.stringify(store.getJob(created.jobId))).not.toMatch(/private-proxy-option|quota-project/)
        expect(String(readRow(saveDir, created.jobId)!.batch_meta)).not.toMatch(/private-proxy-option|quota-project/)
    })

    it('resumes a Vertex batch from stored gateway headers outside OAuth and GCS', async () => {
        const saveDir = tempDir('resume-vertex-headers')
        const meta = vertexMeta()
        seedBatchRow(saveDir, {
            id: 'resume-vertex-headers',
            provider: 'vertex-gemini',
            meta,
            targetOrigin: meta.jobsUrl,
            credential: JSON.stringify({
                serviceAccountJson: SERVICE_ACCOUNT_JSON,
                headers: { 'x-my-proxy-option': 'private-proxy-option', 'x-goog-user-project': 'quota-project' },
            }),
        })
        const { fetchImpl, calls } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [is(`${API_ROOT}/${JOB_NAME}`), () => json({ state: 'JOB_STATE_SUCCEEDED' })],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ response: GEMINI_RESPONSE })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        await waitFor(store, 'resume-vertex-headers', ['done'])
        for (const { url, init } of calls) {
            const headers = new Headers(init?.headers)
            const gateway = url === `${API_ROOT}/${JOB_NAME}`
            expect(headers.get('x-my-proxy-option')).toBe(gateway ? 'private-proxy-option' : null)
            expect(headers.get('x-goog-user-project')).toBe(gateway ? 'quota-project' : null)
        }
        expect(readRow(saveDir, 'resume-vertex-headers')!.batch_credential).toBeNull()
        expect(JSON.stringify(store.getJob('resume-vertex-headers'))).not.toMatch(/private-proxy-option|quota-project/)
    })

    it('rejects unsafe stored Vertex gateway headers before OAuth on resume', () => {
        const saveDir = tempDir('resume-vertex-bad-headers')
        const meta = vertexMeta()
        seedBatchRow(saveDir, {
            id: 'resume-vertex-bad-headers',
            provider: 'vertex-gemini',
            meta,
            targetOrigin: meta.jobsUrl,
            credential: JSON.stringify({
                serviceAccountJson: SERVICE_ACCOUNT_JSON,
                headers: { Authorization: 'private-token' },
            }),
        })
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        expect(store.getJob('resume-vertex-bad-headers')).toMatchObject({
            status: 'failed', claimed: false, error: expect.stringContaining('headers'),
        })
        expect(store.getJob('resume-vertex-bad-headers').error).not.toContain('private-token')
        expect(readRow(saveDir, 'resume-vertex-bad-headers')!.batch_credential).toBeNull()
        expect(calls).toEqual([])
    })

    it('rejects unsafe custom headers before creating a Vertex batch', async () => {
        const saveDir = tempDir('vertex-bad-headers')
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        for (const headers of [
            { Authorization: 'private-token' }, { 'x-goog-user-project': 'bad\nvalue' },
            { 'content-type': 'application/json' }, { 'X-My-Proxy-Option': 5 },
        ]) {
            const result = await store.createBatchJob(vertexArgs('chat-vertex-bad-headers', { headers }))
            expect(result).toMatchObject({ httpStatus: 400, error: expect.stringContaining('headers') })
            expect(result.error).not.toContain('private')
        }
        expect(calls).toEqual([])
        expect(store.listJobs('active')).toEqual([])
    })

    it('rejects a Vertex gateway create redirect without following it or re-forwarding custom headers', async () => {
        const saveDir = tempDir('vertex-redirect')
        const secret = 'private-proxy-option'
        const { fetchImpl, calls } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [(url) => url.startsWith(GCS_UPLOAD), () => json({ name: 'input' })],
            [is(JOBS_URL), () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const result = await store.createBatchJob(vertexArgs('chat-vertex-redirect', {
            headers: { 'X-My-Proxy-Option': secret },
        }))
        expect(result).toMatchObject({ httpStatus: 502, error: expect.stringContaining('redirect') })
        expect(result.error).not.toContain(secret)
        expect(calls.find(({ url }) => url === JOBS_URL)?.init?.redirect).toBe('manual')
        expect(calls.some(({ url }) => url.startsWith('https://evil.example'))).toBe(false)
        expect(JSON.stringify(result)).not.toContain(secret)
        expect(String(readRow(saveDir, result.jobId)!.batch_meta)).not.toContain(secret)
    })

    it('rejects a Vertex gateway poll redirect on resume without following it', async () => {
        const saveDir = tempDir('vertex-poll-redirect')
        const meta = vertexMeta()
        const secret = 'private-proxy-option'
        seedBatchRow(saveDir, {
            id: 'vertex-poll-redirect',
            provider: 'vertex-gemini',
            meta,
            targetOrigin: meta.jobsUrl,
            credential: JSON.stringify({
                serviceAccountJson: SERVICE_ACCOUNT_JSON,
                headers: { 'x-my-proxy-option': secret },
            }),
        })
        const { fetchImpl, calls } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [is(`${API_ROOT}/${JOB_NAME}`), () => new Response(null, {
                status: 307, headers: { location: 'https://evil.example/steal' },
            })],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const job = await waitFor(store, 'vertex-poll-redirect', ['failed'])
        expect(job.error).toContain('redirect')
        expect(calls.find(({ url }) => url === `${API_ROOT}/${JOB_NAME}`)?.init?.redirect).toBe('manual')
        expect(calls.some(({ url }) => url.startsWith('https://evil.example'))).toBe(false)
        expect(JSON.stringify(job)).not.toContain(secret)
        expect(String(readRow(saveDir, 'vertex-poll-redirect')!.batch_meta)).not.toContain(secret)
    })

    it('redacts echoed custom header values from Vertex provider error surfaces', async () => {
        const saveDir = tempDir('vertex-echo')
        const secret = 'private-proxy-option'
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [(url) => url.startsWith(GCS_UPLOAD), () => json({ name: 'input' })],
            [is(JOBS_URL), () => text(`gateway echoed ${secret}`, 400)],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const result = await store.createBatchJob(vertexArgs('chat-vertex-echo', {
            headers: { 'X-My-Proxy-Option': secret },
        }))
        expect(result).toMatchObject({ httpStatus: 502, error: expect.stringContaining('[REDACTED]') })
        expect(result.error).not.toContain(secret)
        expect(JSON.stringify(result)).not.toContain(secret)
        expect(String(readRow(saveDir, result.jobId)!.batch_meta)).not.toContain(secret)
    })

    it('redacts echoed custom header values in Vertex job failure messages', async () => {
        const saveDir = tempDir('vertex-status-echo')
        const secret = 'private-proxy-option'
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), () => json({
                state: 'JOB_STATE_FAILED', error: { message: `provider echoed ${secret}` },
            })],
            ...gcsRoutes({ '': { items: [] } }, {}),
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-status-echo', {
            headers: { 'X-My-Proxy-Option': secret },
        }))
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toContain('[REDACTED]')
        expect(job.error).not.toContain(secret)
        expect(JSON.stringify(job)).not.toContain(secret)
        expect(String(readRow(saveDir, created.jobId)!.batch_meta)).not.toContain(secret)
    })

    it('requires HTTPS for Vertex Batch gateway custom headers on create', async () => {
        const saveDir = tempDir('vertex-http-headers')
        const httpRoot = 'http://vertex-gateway.example/v1'
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        const result = await store.createBatchJob(vertexArgs('chat-vertex-http-headers', {
            apiRoot: httpRoot,
            jobsUrl: `${httpRoot}/projects/p/locations/us-central1/batchPredictionJobs`,
            headers: { 'X-My-Proxy-Option': 'private-proxy-option' },
        }))
        expect(result).toMatchObject({ httpStatus: 400, error: expect.stringContaining('HTTPS') })
        expect(result.error).not.toContain('private-proxy-option')
        expect(calls).toEqual([])
        expect(store.listJobs('active')).toEqual([])
    })

    it('requires HTTPS for stored Vertex Batch gateway custom headers on resume', () => {
        const saveDir = tempDir('vertex-http-resume')
        const httpRoot = 'http://vertex-gateway.example/v1'
        const meta = vertexMeta(httpRoot)
        seedBatchRow(saveDir, {
            id: 'vertex-http-resume',
            provider: 'vertex-gemini',
            meta,
            targetOrigin: meta.jobsUrl,
            credential: JSON.stringify({
                serviceAccountJson: SERVICE_ACCOUNT_JSON,
                headers: { 'x-my-proxy-option': 'private-proxy-option' },
            }),
        })
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        expect(store.getJob('vertex-http-resume')).toMatchObject({
            status: 'failed', claimed: false, error: expect.stringContaining('HTTPS'),
        })
        expect(store.getJob('vertex-http-resume').error).not.toContain('private-proxy-option')
        expect(readRow(saveDir, 'vertex-http-resume')!.batch_credential).toBeNull()
        expect(calls).toEqual([])
    })

    it('redacts repeated short custom header values in one pass without exponential growth', async () => {
        const saveDir = tempDir('vertex-redact-growth')
        const headers: Record<string, string> = {}
        for (let i = 0; i < 63; i++) headers[`X-Rep-${i}`] = 'E'
        headers['X-Meta'] = '.*'
        const body = 'E'.repeat(1000)
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            [(url) => url.startsWith(GCS_UPLOAD), () => json({ name: 'input' })],
            [is(JOBS_URL), () => text(body, 400)],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const result = await store.createBatchJob(vertexArgs('chat-vertex-redact-growth', { headers }))
        expect(result).toMatchObject({ httpStatus: 502, error: expect.stringContaining('[REDACTED]') })
        expect(result.error.length).toBeLessThan(20_000)
        expect((result.error.match(/\[REDACTED\]/g) || []).length).toBe(1000)
        expect(JSON.stringify(result).length).toBeLessThan(50_000)
    })

    it('does not redact real Vertex model answers that match a custom header value', async () => {
        const saveDir = tempDir('vertex-answer-redaction')
        const headerValue = 'vertex answer'
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), () => json({ state: 'JOB_STATE_SUCCEEDED' })],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ response: GEMINI_RESPONSE })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-answer-redaction', {
            headers: { 'X-My-Proxy-Option': headerValue },
        }))
        await waitFor(store, created.jobId, ['done'])
        expect(JSON.parse(fs.readFileSync(store.journalPath(created.jobId), 'utf-8'))).toEqual(GEMINI_RESPONSE)
        expect(String(readRow(saveDir, created.jobId)!.batch_meta)).not.toContain(headerValue)
    })

    it('fails rows that cannot be resumed as unclaimed and clears their credential', async () => {
        const saveDir = tempDir('resume-broken')
        seedBatchRow(saveDir, {
            id: 'no-ref',
            provider: 'anthropic',
            meta: { ...anthropicMeta('x'), ref: undefined },
            credential: JSON.stringify({ headers: { 'x-api-key': 'secret-no-ref' } }),
        })
        seedBatchRow(saveDir, {
            id: 'corrupt-credential',
            provider: 'anthropic',
            meta: anthropicMeta('batch_corrupt'),
            credential: '{not json',
        })
        seedBatchRow(saveDir, {
            id: 'bad-sa',
            provider: 'vertex-gemini',
            meta: { provider: 'vertex-gemini', customId: 'cid', timeoutMs: 60_000, ref: { jobName: JOB_NAME } },
            credential: JSON.stringify({ serviceAccountJson: '{"type":"service_account"}' }),
        })
        const { fetchImpl, calls } = fakeFetch([])
        const store = makeStore(saveDir, fetchImpl)
        for (const id of ['no-ref', 'corrupt-credential', 'bad-sa']) {
            const job = store.getJob(id)
            expect(job.status).toBe('failed')
            expect(job.claimed).toBe(false)
            expect(readRow(saveDir, id)!.batch_credential).toBeNull()
        }
        expect(store.getJob('no-ref').error).toBe('Batch could not be resumed after a server restart')
        expect(store.getJob('corrupt-credential').error).toBe('Batch could not be resumed after a server restart')
        expect(store.getJob('bad-sa').error).toBe("Service account JSON is missing 'client_email'")
        expect(store.listJobs('unclaimed').map((job: any) => job.id).sort())
            .toEqual(['bad-sa', 'corrupt-credential', 'no-ref'])
        expect(calls).toEqual([])
    })

    it('delivers a persisted Stop after a restart', async () => {
        const saveDir = tempDir('resume-cancel')
        seedBatchRow(saveDir, {
            id: 'resume-cancel',
            provider: 'anthropic',
            meta: anthropicMeta('batch_rc'),
            credential: JSON.stringify({ headers: { 'x-api-key': 'secret' } }),
            cancelRequestedAt: Date.now() - 1000,
        })
        let cancelled = false
        const { fetchImpl, count } = fakeFetch([
            [is(`${BATCH_URL}/batch_rc/cancel`), () => {
                cancelled = true
                return json({})
            }],
            [is(`${BATCH_URL}/batch_rc`), () => json({ processing_status: cancelled ? 'ended' : 'in_progress' })],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const job = await waitFor(store, 'resume-cancel', ['aborted'])
        expect(count(`${BATCH_URL}/batch_rc/cancel`)).toBe(1)
        expect(job.error).toBe('Batch canceled')
    })

    // --- d: provider deadline ---------------------------------------------

    it('cancels and fails a batch that outlives its provider deadline', async () => {
        const saveDir = tempDir('deadline')
        let clock = 5_000_000
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_late' })],
            [is(`${BATCH_URL}/batch_late/cancel`), () => json({})],
            [is(`${BATCH_URL}/batch_late`), () => json({ processing_status: 'in_progress' })],
        ])
        const store = makeStore(saveDir, fetchImpl, { now: () => clock })
        const created = await store.createBatchJob(anthropicArgs('chat-deadline', { timeoutMs: 60_000 }))
        expect(store.getJob(created.jobId).batchDeadlineAt).toBe(5_060_000)
        await waitUntil(() => count(`${BATCH_URL}/batch_late`) >= 2, 'polling')
        clock += 61_000
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toBe('Anthropic batch request timed out')
        expect(count(`${BATCH_URL}/batch_late/cancel`)).toBe(1)
        expect(job.batchResult).toMatchObject({ url: `${BATCH_URL}/batch_late`, status: 200 })
        expect(readRow(saveDir, created.jobId)!.batch_credential).toBeNull()
    })

    it('aborts a stalled poll at the job deadline and bounds the best-effort remote cancel', async () => {
        const saveDir = tempDir('deadline-stall')
        const batchId = 'batch_deadline_stall'
        const pollUrl = `${BATCH_URL}/${batchId}`
        const { fetchImpl, calls } = fakeFetch([
            [is(pollUrl), () => new Promise<Response>(() => {})],
            [is(`${pollUrl}/cancel`), () => new Promise<Response>(() => {})],
        ])
        vi.useFakeTimers()
        try {
            // Both calls use the same step cap; the poll must instead abort at
            // the nearer provider deadline despite a one-minute poll interval.
            seedBatchRow(saveDir, {
                id: batchId, provider: 'anthropic', credential: JSON.stringify({ headers: { 'x-api-key': 'key' } }),
                createdAt: Date.now() - 59_800, meta: { ...anthropicMeta(batchId), timeoutMs: 60_000 },
            })
            const store = makeStore(saveDir, fetchImpl, { batchPollMs: 60_000, batchStepTimeoutMs: 500 })
            await vi.advanceTimersByTimeAsync(199)
            expect(calls.map(({ url }) => url)).toEqual([pollUrl])
            await vi.advanceTimersByTimeAsync(1)
            expect(calls.map(({ url }) => url)).toEqual([pollUrl, `${pollUrl}/cancel`])
            expect(calls[0].init?.signal?.aborted).toBe(true)
            await vi.advanceTimersByTimeAsync(500)
            expect(store.getJob(batchId)).toMatchObject({ status: 'failed', error: 'Anthropic batch request timed out' })
            expect(calls[1].init?.signal?.aborted).toBe(true)
            expect(readRow(saveDir, batchId)!.batch_credential).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it('finalizes a timed-out batch as aborted when Stop was requested', async () => {
        const saveDir = tempDir('deadline-cancel')
        let clock = 5_000_000
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_lc' })],
            [is(`${BATCH_URL}/batch_lc/cancel`), () => text('busy', 503)],
            [is(`${BATCH_URL}/batch_lc`), () => json({ processing_status: 'in_progress' })],
        ])
        const store = makeStore(saveDir, fetchImpl, { now: () => clock })
        const created = await store.createBatchJob(anthropicArgs('chat-deadline-cancel', { timeoutMs: 60_000 }))
        store.cancelBatchJob(created.jobId)
        await waitUntil(() => count(`${BATCH_URL}/batch_lc/cancel`) >= 2, 'cancel retries')
        clock += 61_000
        const job = await waitFor(store, created.jobId, ['aborted'])
        expect(job.error).toBe('Batch canceled')
        expect(readRow(saveDir, created.jobId)!.batch_credential).toBeNull()
    })

    // --- e: DELETE ---------------------------------------------------------

    it('turns DELETE on a running batch into a cancel and deletes a terminal one', async () => {
        const saveDir = tempDir('delete')
        let cancelled = false
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_del' })],
            [is(`${BATCH_URL}/batch_del/cancel`), () => {
                cancelled = true
                return json({})
            }],
            [is(`${BATCH_URL}/batch_del`), () => json({ processing_status: cancelled ? 'ended' : 'in_progress' })],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(anthropicArgs('chat-delete'))
        expect(store.deleteJob(created.jobId)).toEqual({ success: true, cancelling: true })
        expect(store.getJob(created.jobId)).toMatchObject({ status: 'running', batchCancelRequested: true })
        await waitFor(store, created.jobId, ['aborted'])
        expect(count(`${BATCH_URL}/batch_del/cancel`)).toBe(1)
        expect(fs.existsSync(store.journalPath(created.jobId))).toBe(true)

        expect(store.deleteJob(created.jobId)).toEqual({ success: true, deleted: true })
        expect(store.getJob(created.jobId)).toBeNull()
        expect(fs.existsSync(store.journalPath(created.jobId))).toBe(false)
    })

    // --- claim ownership between observers ----------------------------------

    function finishedBatch(label: string) {
        const saveDir = tempDir(label)
        const { fetchImpl } = fakeFetch([
            [is(BATCH_URL), () => json({ id: `batch_${label}` })],
            [is(`${BATCH_URL}/batch_${label}`), () => json({ processing_status: 'ended' })],
            [is(`${BATCH_URL}/batch_${label}/results`), () => text(`${succeededLine()}\n`)],
        ])
        return { saveDir, store: makeStore(saveDir, fetchImpl) }
    }

    it('claims a terminal job only once (compare-and-swap)', async () => {
        const { store } = finishedBatch('claim-cas')
        const created = await store.createBatchJob(anthropicArgs('chat-claim-cas'))
        await waitFor(store, created.jobId, ['done'])
        // A live tab and another tab's recovery poller race for the answer:
        // only the first claim may report that it collected it.
        expect(store.claimJob(created.jobId)).toEqual({ success: true, claimed: true })
        expect(store.claimJob(created.jobId)).toEqual({ success: true, claimed: false })
        expect(store.getJob(created.jobId).claimed).toBe(true)
    })

    it('records a Stop that lands after the batch finished but before anyone collected it', async () => {
        const { store } = finishedBatch('late-stop')
        const created = await store.createBatchJob(anthropicArgs('chat-late-stop'))
        await waitFor(store, created.jobId, ['done'])
        expect(store.cancelBatchJob(created.jobId)).toEqual({ success: true, status: 'done' })
        // Boot recovery and other tabs read this flag and discard the answer.
        expect(store.getJob(created.jobId)).toMatchObject({ status: 'done', claimed: false, batchCancelRequested: true })
    })

    it('does not mark an already collected batch as canceled', async () => {
        const { store } = finishedBatch('late-stop-claimed')
        const created = await store.createBatchJob(anthropicArgs('chat-late-stop-claimed'))
        await waitFor(store, created.jobId, ['done'])
        store.claimJob(created.jobId)
        expect(store.cancelBatchJob(created.jobId)).toEqual({ success: true, status: 'done' })
        expect(store.getJob(created.jobId).batchCancelRequested).toBe(false)
    })

    // --- f: Vertex result reading (store level) ----------------------------

    it('finalizes a Vertex row-level error as failed', async () => {
        const saveDir = tempDir('vertex-row-error')
        const rowError = JSON.stringify({ code: 3, message: 'Request contains an invalid argument.\nSource Locations: x' })
        const { fetchImpl } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok', expires_in: 3600 })],
            ...vertexSubmitRoutes(),
            [is(`${API_ROOT}/${JOB_NAME}`), () => json({ state: 'JOB_STATE_SUCCEEDED' })],
            ...gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: `${JSON.stringify({ status: rowError, request: {} })}\n` },
            ),
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(vertexArgs('chat-vertex-row'))
        const job = await waitFor(store, created.jobId, ['failed'])
        expect(job.error).toBe('Vertex batch request failed: Request contains an invalid argument. (code 3)')
        expect(fs.statSync(store.journalPath(created.jobId)).size).toBe(0)
    })

    it.each(['row error', 'successful row', 'GCS failure', 'stalled probe'])('diagnoses JOB_STATE_FAILED with %s', async (probe) => {
        const saveDir = tempDir('vertex-failed')
        const pollUrl = `${API_ROOT}/${JOB_NAME}`
        const payload = { state: 'JOB_STATE_FAILED', error: { message: 'Whole job failed' } }
        const file = `${OUTPUT_DIR}/predictions.jsonl`
        const gcs: [((url: string) => boolean), Handler][] = probe === 'GCS failure' || probe === 'stalled probe'
            ? [[(url) => url.startsWith(GCS_LIST), () => probe === 'GCS failure'
                ? text('GCS unavailable', 503) : new Promise<Response>(() => {})]]
            : gcsRoutes({ '': { items: [{ name: file }] } }, {
                [file]: JSON.stringify(probe === 'row error' ? { error: 'Invalid request row' } : { response: GEMINI_RESPONSE }),
            })
        const { fetchImpl, calls, count } = fakeFetch([
            [is(TOKEN_URL), () => json({ access_token: 'tok' })],
            ...vertexSubmitRoutes(),
            [is(pollUrl), () => json(payload)],
            ...gcs,
        ])
        const store = makeStore(saveDir, fetchImpl, { batchStepTimeoutMs: 75 })
        const created = await store.createBatchJob(vertexArgs('chat-vertex-failed'))
        const job = await waitFor(store, created.jobId, ['failed'])
        if (probe === 'row error') {
            expect(job.error).toBe('Invalid request row')
            expect(job.batchResult.url).toContain(encodeURIComponent(file))
        } else {
            expect(job.error).toBe('Whole job failed')
            expect(job.batchResult).toMatchObject({ url: pollUrl, responseBody: JSON.stringify(payload) })
        }
        expect(count(pollUrl)).toBe(1)
        expect(calls.filter(({ url }) => url.startsWith(GCS_LIST))).toHaveLength(1)
        expect(fs.statSync(store.journalPath(created.jobId)).size).toBe(0)
    })

    // --- g: cancel delivery outcomes ---------------------------------------

    async function runCancelScenario(label: string, cancelResponses: (() => Response)[]) {
        const saveDir = tempDir(label)
        let cancelCalls = 0
        let postCancelPolls = 0
        const { fetchImpl, count } = fakeFetch([
            [is(BATCH_URL), () => json({ id: 'batch_cd' })],
            [is(`${BATCH_URL}/batch_cd/cancel`), () => {
                const respond = cancelResponses[Math.min(cancelCalls, cancelResponses.length - 1)]
                cancelCalls += 1
                return respond()
            }],
            [is(`${BATCH_URL}/batch_cd`), () => {
                if (cancelCalls > 0) postCancelPolls += 1
                // The provider ends the batch a few polls after the Stop.
                return json({ processing_status: postCancelPolls >= 4 ? 'ended' : 'in_progress' })
            }],
            [is(`${BATCH_URL}/batch_cd/results`), () => text(`${succeededLine()}\n`)],
        ])
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob(anthropicArgs(`chat-${label}`))
        store.cancelBatchJob(created.jobId)
        const job = await waitFor(store, created.jobId, ['aborted'])
        return { job, cancelCalls: count(`${BATCH_URL}/batch_cd/cancel`), postCancelPolls, count }
    }

    it('retries a transiently failing cancel on the next tick', async () => {
        const { cancelCalls, count } = await runCancelScenario('cancel-transient', [
            () => text('unavailable', 503),
            () => text('rate limited', 429),
            () => json({}),
        ])
        expect(cancelCalls).toBe(3)
        expect(count(`${BATCH_URL}/batch_cd/results`)).toBe(0)
    })

    it('treats 400/404/409 cancel answers as delivered', async () => {
        for (const status of [400, 404, 409]) {
            const { cancelCalls, job } = await runCancelScenario(`cancel-${status}`, [() => text('already done', status)])
            expect(cancelCalls).toBe(1)
            expect(job.error).toBe('Batch canceled')
        }
    })

    it('stops retrying a definitive cancel failure but keeps polling to a terminal state', async () => {
        const { cancelCalls, postCancelPolls, job, count } = await runCancelScenario('cancel-403', [
            () => text('forbidden', 403),
        ])
        expect(cancelCalls).toBe(1)
        expect(postCancelPolls).toBeGreaterThanOrEqual(4)
        // The batch ended successfully anyway; Stop still wins.
        expect(job.status).toBe('aborted')
        expect(count(`${BATCH_URL}/batch_cd/results`)).toBe(0)
    })
})

describe('batch adapters', () => {
    // --- 9 / f: Vertex result reading --------------------------------------

    function vertexAdapter(fetchImpl: typeof fetch) {
        return createVertexBatchAdapter({
            jobsUrl: JOBS_URL,
            apiRoot: API_ROOT,
            modelPath: 'publishers/google/models/gemini-test',
            output: { bucket: 'test-bucket', prefix: 'prefix' },
            body: {},
            customId: 'cid',
            getToken: async () => 'tok',
            fetchImpl,
            now: Date.now,
        })
    }

    const ref = { jobName: JOB_NAME }
    const responseLine = (extra: Record<string, unknown> = {}) => `${JSON.stringify({ response: GEMINI_RESPONSE, ...extra })}\n`
    const listPrefixes = (calls: { url: string }[]) => calls
        .filter((call) => call.url.startsWith(GCS_LIST))
        .map((call) => new URL(call.url).searchParams.get('prefix'))

    it('treats a gRPC OK status string as a successful row', async () => {
        for (const status of ['{"code":0}', '{"code":0,"message":""}', '{}', '']) {
            const { fetchImpl } = fakeFetch(gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: responseLine({ status }) },
            ))
            const result = await vertexAdapter(fetchImpl).readResult(ref, {})
            expect(result.kind).toBe('success')
            expect(JSON.parse(result.body)).toEqual(GEMINI_RESPONSE)
        }
    })

    it('reports failing row statuses', async () => {
        const cases: [unknown, string][] = [
            ['{"code":5}', '{"code":5}'],
            ['{"code":3,"message":"bad input; Error raised from operator X"}', 'Vertex batch request failed: bad input (code 3)'],
            ['quota exceeded', 'quota exceeded'],
            [{ code: 8, message: 'resource exhausted' }, 'resource exhausted'],
            [{ code: 0 }, 'row error field'],
        ]
        for (const [status, message] of cases) {
            const line = status !== null && typeof status === 'object' && (status as any).code === 0
                ? `${JSON.stringify({ status, error: { message: 'row error field' } })}\n`
                : `${JSON.stringify({ status, request: {} })}\n`
            const { fetchImpl } = fakeFetch(gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: line },
            ))
            const result = await vertexAdapter(fetchImpl).readResult(ref, {})
            expect(result).toMatchObject({ kind: 'failed', message })
        }
    })

    it('falls back to the expected directory when gcsOutputDirectory points elsewhere', async () => {
        for (const reported of [
            `gs://other-bucket/${OUTPUT_DIR}/prediction-model-1`,
            'gs://test-bucket/somewhere/else',
            'gs://test-bucket/prefix/cid/output-sibling',
            `gs://test-bucket/${OUTPUT_DIR}/./nested`,
            `gs://test-bucket/${OUTPUT_DIR}/nested/../`,
            `gs://test-bucket/${OUTPUT_DIR}/nested?key`,
            `gs://test-bucket/${OUTPUT_DIR}/nested#key`,
            `gs://test-bucket/${OUTPUT_DIR}/nested\u007f`,
        ]) {
            const { fetchImpl, calls } = fakeFetch(gcsRoutes(
                { '': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] } },
                { [`${OUTPUT_DIR}/predictions.jsonl`]: responseLine() },
            ))
            const result = await vertexAdapter(fetchImpl).readResult(ref, { outputInfo: { gcsOutputDirectory: reported } })
            expect(result.kind).toBe('success')
            expect(listPrefixes(calls)).toEqual([`${OUTPUT_DIR}/`])
        }
        const nested = `${OUTPUT_DIR}/prediction-model-1//run`
        const { fetchImpl, calls } = fakeFetch(gcsRoutes(
            { '': { items: [{ name: `${nested}/predictions.jsonl` }] } },
            { [`${nested}/predictions.jsonl`]: responseLine() },
        ))
        const result = await vertexAdapter(fetchImpl).readResult(ref, {
            outputInfo: { gcsOutputDirectory: `gs://test-bucket/${nested}/` },
        })
        expect(result.kind).toBe('success')
        expect(listPrefixes(calls)).toEqual([`${nested}/`])
    })

    it('ignores listed objects outside the directory and reads predictions.jsonl first', async () => {
        const { fetchImpl, calls } = fakeFetch(gcsRoutes(
            {
                '': {
                    items: [
                        { name: 'prefix/other/predictions.jsonl' },
                        { name: `${OUTPUT_DIR}/predictions_00002.jsonl` },
                        { name: `${OUTPUT_DIR}/errors.jsonl` },
                        { name: `${OUTPUT_DIR}/predictions.jsonl` },
                    ],
                },
            },
            {
                'prefix/other/predictions.jsonl': responseLine({ status: 'foreign file' }),
                [`${OUTPUT_DIR}/predictions_00002.jsonl`]: responseLine({ status: 'second file' }),
                [`${OUTPUT_DIR}/predictions.jsonl`]: responseLine(),
            },
        ))
        const result = await vertexAdapter(fetchImpl).readResult(ref, {})
        expect(result.kind).toBe('success')
        const downloads = calls
            .filter((call) => call.url.includes('alt=media'))
            .map((call) => decodeURIComponent(new URL(call.url).pathname.split('/o/')[1]))
        expect(downloads).toEqual([`${OUTPUT_DIR}/predictions.jsonl`])
    })

    it('follows nextPageToken when listing outputs', async () => {
        const { fetchImpl, calls } = fakeFetch(gcsRoutes(
            {
                '': { items: [{ name: `${OUTPUT_DIR}/incremental_predictions/x.txt` }], nextPageToken: 'page-2' },
                'page-2': { items: [{ name: `${OUTPUT_DIR}/predictions.jsonl` }] },
            },
            { [`${OUTPUT_DIR}/predictions.jsonl`]: responseLine() },
        ))
        const result = await vertexAdapter(fetchImpl).readResult(ref, {})
        expect(result.kind).toBe('success')
        const tokens = calls
            .filter((call) => call.url.startsWith(GCS_LIST))
            .map((call) => new URL(call.url).searchParams.get('pageToken'))
        expect(tokens).toEqual([null, 'page-2'])
    })

    it('attaches the listing request log to an invalid GCS listing', async () => {
        const { fetchImpl } = fakeFetch([[(url) => url.startsWith(GCS_LIST), () => text('<html>proxy</html>')]])
        const error = await vertexAdapter(fetchImpl).readResult(ref, {}).then(() => null, (e: any) => e)
        expect(error).toMatchObject({ message: 'Invalid JSON from provider', transient: false })
        expect(error.log).toMatchObject({ status: 200, responseBody: '<html>proxy</html>' })
    })

    it('treats 400/404/409 as a delivered cancel and throws otherwise', async () => {
        for (const status of [200, 400, 404, 409]) {
            const vertex = vertexAdapter(fakeFetch([[() => true, () => text('{}', status)]]).fetchImpl)
            await expect(vertex.cancel(ref)).resolves.toBeUndefined()
            const anthropic = createAnthropicBatchAdapter({
                batchUrl: BATCH_URL,
                headers: { 'x-api-key': 'k' },
                fetchImpl: fakeFetch([[() => true, () => text('{}', status)]]).fetchImpl,
                now: Date.now,
            })
            await expect(anthropic.cancel({ batchId: 'b' })).resolves.toBeUndefined()
        }
        const forbidden = vertexAdapter(fakeFetch([[() => true, () => text('nope', 403)]]).fetchImpl)
        await expect(forbidden.cancel(ref)).rejects.toMatchObject({ status: 403, transient: false })
        const busy = vertexAdapter(fakeFetch([[() => true, () => text('busy', 503)]]).fetchImpl)
        await expect(busy.cancel(ref)).rejects.toMatchObject({ status: 503, transient: true })
    })

    // --- h: Anthropic JSONL result variants --------------------------------

    async function readAnthropic(lines: unknown[]) {
        const adapter = createAnthropicBatchAdapter({
            batchUrl: BATCH_URL,
            headers: { 'x-api-key': 'k' },
            customId: 'cid',
            fetchImpl: fakeFetch([
                [is(`${BATCH_URL}/b/results`), () => text(lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'))],
            ]).fetchImpl,
            now: Date.now,
        })
        return adapter.readResult({ batchId: 'b' })
    }

    it('parses Anthropic result variants', async () => {
        await expect(readAnthropic([
            { custom_id: 'cid', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens too large' } } } },
        ])).resolves.toMatchObject({ kind: 'failed', message: 'invalid_request_error: max_tokens too large' })

        const flat = await readAnthropic([
            { custom_id: 'cid', result: { type: 'errored', error: { type: 'overloaded_error', message: 'Overloaded' } } },
        ])
        expect(flat.kind).toBe('failed')
        expect(flat.message).toContain('overloaded_error')
        expect(flat.message).toContain('Overloaded')

        await expect(readAnthropic([{ custom_id: 'cid', result: { type: 'canceled' } }]))
            .resolves.toMatchObject({ kind: 'canceled' })
        await expect(readAnthropic([{ custom_id: 'cid', result: { type: 'expired' } }]))
            .resolves.toMatchObject({ kind: 'failed', message: 'Anthropic batch request expired' })
        await expect(readAnthropic([{ custom_id: 'cid', result: { type: 'succeeded', message: 'not an object' } }]))
            .resolves.toMatchObject({ kind: 'failed', message: 'Anthropic batch result is malformed' })
    })

    it('ignores other custom ids, junk lines and reports a missing result', async () => {
        const mine = { type: 'message', content: [{ type: 'text', text: 'mine' }] }
        const result = await readAnthropic([
            'not json',
            { custom_id: 'someone-else', result: { type: 'succeeded', message: { type: 'message', content: [] } } },
            { custom_id: 'cid' },
            succeededLine('cid', mine),
        ])
        expect(result).toMatchObject({ kind: 'success' })
        expect(JSON.parse(result.body)).toEqual(mine)
        expect(result.log.responseBody).toBeUndefined()

        await expect(readAnthropic([
            { custom_id: 'someone-else', result: { type: 'succeeded', message: {} } },
        ])).resolves.toMatchObject({ kind: 'failed', message: 'No Anthropic batch result found' })
    })
})

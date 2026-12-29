import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import nodeCrypto from 'node:crypto'
import express from 'express'
import pkg from './model-jobs.cjs'
import batchJobs from './batch-jobs.cjs'
import Database from 'better-sqlite3'

const { createModelJobs } = pkg as {
    createModelJobs: (opts: Record<string, unknown>) => any
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    })
}

function text(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(store: any, jobId: string, statuses: string[], timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const job = store.getJob(jobId)
        if (job && statuses.includes(job.status)) return job
        await sleep(10)
    }
    throw new Error(`job ${jobId} did not reach ${statuses.join('/')}: ${JSON.stringify(store.getJob(jobId))}`)
}

function readCredential(saveDir: string, jobId: string): string | null {
    const db = new Database(path.join(saveDir, 'model-jobs.db'), { readonly: true })
    try {
        const row = db.prepare(`SELECT batch_credential FROM model_jobs WHERE id = ?`).get(jobId) as { batch_credential: string | null }
        return row?.batch_credential ?? null
    } finally {
        db.close()
    }
}

function scanFor(dir: string, needle: string): string[] {
    const hits: string[] = []
    const walk = (current: string) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const file = path.join(current, entry.name)
            if (entry.isDirectory()) walk(file)
            else if (fs.readFileSync(file).includes(needle)) hits.push(file)
        }
    }
    walk(dir)
    return hits
}

describe('model-jobs server-side batch jobs', () => {
    const cleanups: (() => void)[] = []

    afterEach(() => {
        while (cleanups.length > 0) cleanups.pop()?.()
    })

    function makeStore(saveDir: string, fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
        const store = createModelJobs({ saveDir, fetchImpl, batchPollMs: 10, ...extra })
        cleanups.push(() => store.close())
        return store
    }

    function tempDir(label: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `model-batch-${label}-`))
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
        return dir
    }

    it('submits, polls, stores the Anthropic message and clears the credential', async () => {
        const saveDir = tempDir('anthropic')
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const message = {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'hello batch' }],
            usage: { input_tokens: 3, output_tokens: 2 },
        }
        const calls: string[] = []
        let polls = 0
        const fetchImpl = (async (input: RequestInfo | URL) => {
            const url = String(input)
            calls.push(url)
            if (url === batchUrl) return json({ id: 'batch_1' })
            if (url === `${batchUrl}/batch_1`) {
                polls += 1
                return json({ processing_status: polls < 2 ? 'in_progress' : 'ended' })
            }
            if (url === `${batchUrl}/batch_1/results`) {
                return text(`${JSON.stringify({ custom_id: 'cid', result: { type: 'succeeded', message } })}\n`)
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob({
            provider: 'anthropic',
            chatId: 'chat-anthropic',
            generationId: 'gen-anthropic',
            adapterKind: 'anthropic-messages',
            model: 'claude-test',
            modelLabel: 'Claude test',
            customId: 'cid',
            batchUrl,
            headers: { 'x-api-key': 'secret-key-DO-NOT-KEEP', 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({ requests: [{ custom_id: 'cid', params: { model: 'claude-test' } }] }),
            escapeOutput: true,
            isContinue: true,
        })
        expect(created.error).toBeUndefined()
        expect(created.submit).toMatchObject({ status: 200, success: true })
        expect(created.submit.responseBody).toContain('batch_1')
        expect(readCredential(saveDir, created.jobId)).toContain('secret-key-DO-NOT-KEEP')

        const done = await waitFor(store, created.jobId, ['done'])
        expect(done.jobType).toBe('batch')
        expect(done.batchProvider).toBe('anthropic')
        expect(done.contentType).toBe('application/json')
        expect(done.upstreamStatus).toBe(200)
        // Recovery post-processes a batch answer like a whole non-streaming
        // result, escaping it when the live run would have.
        expect(done.streaming).toBe(false)
        expect(done.escapeOutput).toBe(true)
        expect(done.isContinue).toBe(true)
        const journal = JSON.parse(fs.readFileSync(store.journalPath(created.jobId), 'utf-8'))
        expect(journal).toEqual(message)
        // The credential is only needed while the provider job can still be
        // polled or cancelled.
        expect(readCredential(saveDir, created.jobId)).toBeNull()
        // Recovery sees it as an ordinary unclaimed done job.
        expect(store.listJobs('unclaimed').some((job: any) => job.id === created.jobId)).toBe(true)
        expect(calls).toContain(`${batchUrl}/batch_1/results`)
    })

    it('Stop cancels through the provider and discards a result that finished anyway', async () => {
        const saveDir = tempDir('cancel')
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        let cancelled = false
        let polls = 0
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            if (url === batchUrl) return json({ id: 'batch_stop' })
            if (url === `${batchUrl}/batch_stop/cancel`) {
                cancelled = true
                return json({})
            }
            if (url === `${batchUrl}/batch_stop`) {
                polls += 1
                return json({ processing_status: cancelled ? 'ended' : 'in_progress' })
            }
            if (url === `${batchUrl}/batch_stop/results`) {
                return text(`${JSON.stringify({
                    custom_id: 'cid',
                    result: { type: 'succeeded', message: { type: 'message', content: [{ type: 'text', text: 'too late' }] } },
                })}\n`)
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob({
            provider: 'anthropic',
            chatId: 'chat-cancel',
            generationId: 'gen-cancel',
            adapterKind: 'anthropic-messages',
            customId: 'cid',
            batchUrl,
            headers: { 'x-api-key': 'secret' },
            body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
        })
        await waitFor(store, created.jobId, ['running'])
        const cancel = store.cancelBatchJob(created.jobId)
        expect(cancel).toMatchObject({ success: true, cancelling: true })
        expect(store.getJob(created.jobId).batchState).toBe('cancel-requested')

        const finished = await waitFor(store, created.jobId, ['aborted'])
        expect(cancelled).toBe(true)
        expect(finished.error).toBe('Batch canceled')
        expect(fs.statSync(store.journalPath(created.jobId)).size).toBe(0)
        expect(polls).toBeGreaterThan(0)
        // A cancelled job is never recovered into the chat.
        expect(store.listJobs('unclaimed').some((job: any) => job.id === created.jobId)).toBe(false)
    })

    it('resumes a running batch after a restart using the persisted credential', async () => {
        const saveDir = tempDir('resume')
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const meta = {
            provider: 'anthropic',
            customId: 'cid',
            timeoutMs: 60_000,
            deadlineAt: Date.now() + 60_000,
            batchUrl,
            ref: { batchId: 'batch_resume' },
            log: { submit: { url: batchUrl, status: 200, success: true } },
        }
        const credential = { headers: { 'x-api-key': 'secret-resume' } }
        const jobId = 'resume-job'
        const raw = new Database(path.join(saveDir, 'model-jobs.db'))
        raw.exec(`CREATE TABLE IF NOT EXISTS model_jobs (
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, generation_id TEXT, adapter_kind TEXT,
            model TEXT, model_label TEXT, target_origin TEXT, kind TEXT NOT NULL DEFAULT 'main',
            streaming INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER, output_tokens INTEGER,
            max_context INTEGER, status TEXT NOT NULL, upstream_status INTEGER, content_type TEXT,
            error TEXT, created_at INTEGER NOT NULL, ended_at INTEGER, bytes INTEGER NOT NULL DEFAULT 0,
            claimed INTEGER NOT NULL DEFAULT 0, job_type TEXT NOT NULL DEFAULT 'relay',
            batch_provider TEXT, batch_state TEXT, batch_message TEXT, batch_meta TEXT,
            batch_credential TEXT, batch_cancel_requested_at INTEGER
        )`)
        raw.prepare(`INSERT INTO model_jobs
            (id, chat_id, generation_id, adapter_kind, kind, streaming, status, created_at, job_type,
             batch_provider, batch_state, batch_message, batch_meta, batch_credential)
            VALUES (?, 'chat-resume', 'gen-resume', 'anthropic-messages', 'main', 0, 'running', ?,
                    'batch', 'anthropic', 'running', 'Anthropic batch in_progress', ?, ?)`)
            .run(jobId, Date.now(), JSON.stringify(meta), JSON.stringify(credential))
        raw.close()

        const message = { type: 'message', content: [{ type: 'text', text: 'resumed' }] }
        const fetchImpl = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === `${batchUrl}/batch_resume`) return json({ processing_status: 'ended' })
            if (url === `${batchUrl}/batch_resume/results`) {
                return text(`${JSON.stringify({ custom_id: 'cid', result: { type: 'succeeded', message } })}\n`)
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = makeStore(saveDir, fetchImpl)
        // createModelJobs already calls resumeBatchJobs() on boot.
        const done = await waitFor(store, jobId, ['done'])
        expect(done.status).toBe('done')
        expect(JSON.parse(fs.readFileSync(store.journalPath(jobId), 'utf-8'))).toEqual(message)
    })

    it('runs a Vertex batch through upload, create, list and download', async () => {
        const saveDir = tempDir('vertex')
        const { privateKey } = nodeCrypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        })
        const serviceAccountJson = JSON.stringify({
            type: 'service_account',
            client_email: 'batch@example.iam.gserviceaccount.com',
            private_key: privateKey,
            token_uri: 'https://oauth2.googleapis.com/token',
        })
        const jobsUrl = 'https://vertex.example/v1/projects/p/locations/us-central1/batchPredictionJobs'
        const jobName = 'projects/p/locations/us-central1/batchPredictionJobs/123'
        const predictionsName = 'prefix/cid/output/predictions.jsonl'
        const response = {
            candidates: [{ content: { role: 'model', parts: [{ text: 'vertex batch answer' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3 },
        }
        let polls = 0
        const fetchImpl = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === 'https://oauth2.googleapis.com/token') {
                return json({ access_token: 'ya29.test', expires_in: 3600, token_type: 'Bearer' })
            }
            if (url.startsWith('https://storage.googleapis.com/upload/storage/v1/')) return json({ name: predictionsName })
            if (url === jobsUrl) return json({ name: jobName })
            if (url === `https://vertex.example/v1/${jobName}`) {
                polls += 1
                return json(polls < 2
                    ? { state: 'JOB_STATE_RUNNING' }
                    : { state: 'JOB_STATE_SUCCEEDED', outputInfo: { gcsOutputDirectory: 'gs://test-bucket/prefix/cid/output' } })
            }
            if (url.startsWith('https://storage.googleapis.com/storage/v1/b/test-bucket/o?')) {
                return json({ items: [{ name: predictionsName }] })
            }
            if (url.includes('/o/') && url.includes('alt=media')) {
                return text(`${JSON.stringify({ response })}\n`)
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = makeStore(saveDir, fetchImpl)
        const created = await store.createBatchJob({
            provider: 'vertex-gemini',
            chatId: 'chat-vertex',
            generationId: 'gen-vertex',
            adapterKind: 'google-gemini',
            customId: 'cid',
            apiRoot: 'https://vertex.example/v1',
            jobsUrl,
            modelPath: 'publishers/google/models/gemini-test',
            output: { bucket: 'test-bucket', prefix: 'prefix' },
            body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], model: 'gemini-test' },
            serviceAccountJson,
        })
        expect(created.error).toBeUndefined()
        const done = await waitFor(store, created.jobId, ['done'], 10_000)
        expect(done.batchProvider).toBe('vertex-gemini')
        const journal = JSON.parse(fs.readFileSync(store.journalPath(created.jobId), 'utf-8'))
        expect(journal).toEqual(response)
        expect(done.bytes).toBeGreaterThan(0)
    })

    it('rejects invalid batch payloads and keeps the per-chat guard', async () => {
        const saveDir = tempDir('validate')
        const store = makeStore(saveDir, (async () => json({})) as typeof fetch)
        const base = {
            provider: 'anthropic',
            chatId: 'chat-validate',
            generationId: 'gen',
            adapterKind: 'anthropic-messages',
            customId: 'cid',
            batchUrl: 'https://api.anthropic.test/v1/messages/batches',
            headers: { 'x-api-key': 'secret' },
            body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
        }
        const badProvider = await store.createBatchJob({ ...base, provider: 'other' })
        expect(badProvider.error).toBeTruthy()
        expect(badProvider.httpStatus).toBe(400)
        const badCustomId = await store.createBatchJob({ ...base, customId: 'bad id' })
        expect(badCustomId.httpStatus).toBe(400)
        const badBody = await store.createBatchJob({ ...base, body: '{}' })
        expect(badBody.httpStatus).toBe(400)
        // A hanging submit keeps a running row; a second create for the same
        // chat must hit the same 409 the relay path uses.
        const hanging = (async () => new Promise<Response>(() => {})) as typeof fetch
        const hangingStore = makeStore(tempDir('guard'), hanging)
        void hangingStore.createBatchJob(base)
        await sleep(50)
        const conflict = await hangingStore.createBatchJob({ ...base, generationId: 'gen-2' })
        expect(conflict.httpStatus).toBe(409)
    })

    it('never returns the stored credential through the job API and clears it at terminal', async () => {
        const saveDir = tempDir('secret')
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const message = { type: 'message', content: [{ type: 'text', text: 'ok' }] }
        const fetchImpl = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === batchUrl) return json({ id: 'batch_secret' })
            if (url === `${batchUrl}/batch_secret`) return json({ processing_status: 'ended' })
            if (url === `${batchUrl}/batch_secret/results`) {
                return text(`${JSON.stringify({ custom_id: 'cid', result: { type: 'succeeded', message } })}\n`)
            }
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = makeStore(saveDir, fetchImpl)
        const secret = 'sk-ant-LEAK-MUST-NOT-APPEAR'
        const created = await store.createBatchJob({
            provider: 'anthropic',
            chatId: 'chat-secret',
            generationId: 'gen-secret',
            adapterKind: 'anthropic-messages',
            customId: 'cid',
            batchUrl,
            headers: { 'x-api-key': secret },
            body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
        })
        const publicJob = store.getJob(created.jobId)
        expect(JSON.stringify(publicJob)).not.toContain(secret)
        await waitFor(store, created.jobId, ['done'])
        // Nothing on disk retains the credential after the terminal transition.
        const raw = new Database(path.join(saveDir, 'model-jobs.db'))
        raw.pragma('wal_checkpoint(TRUNCATE)')
        raw.close()
        expect(scanFor(saveDir, secret)).toEqual([])
    })
})

describe('server batch polling defaults', () => {
    it('polls every 5 seconds', () => {
        expect((batchJobs as { BATCH_POLL_MS: number }).BATCH_POLL_MS).toBe(5_000)
    })
})

describe('model-jobs batch HTTP routes', () => {
    it('creates, lists and cancels a durable batch over the authenticated API', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-batch-http-'))
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const fetchImpl = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === batchUrl) return json({ id: 'batch_http' })
            if (url === `${batchUrl}/batch_http/cancel`) return json({})
            if (url === `${batchUrl}/batch_http`) return json({ processing_status: 'in_progress' })
            throw new Error(`unexpected ${url}`)
        }) as typeof fetch
        const store = createModelJobs({ saveDir: dir, fetchImpl, batchPollMs: 20 })
        const app = express()
        app.use(express.json({ limit: '10mb' }))
        store.registerRoutes(app, {
            auth: async (req: any, res: any) => {
                if (req.headers['risu-auth'] === 'test-auth') return true
                res.status(400).send({ error: 'No auth header' })
                return false
            },
        })
        const server = http.createServer(app)
        const port = await new Promise<number>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port))
        })
        const base = `http://127.0.0.1:${port}`
        try {
            const auth = { 'risu-auth': 'test-auth', 'content-type': 'application/json' }
            const noAuth = await fetch(`${base}/api/model-jobs/batch`, { method: 'POST' })
            expect(noAuth.status).toBe(400)

            const created = await fetch(`${base}/api/model-jobs/batch`, {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({
                    provider: 'anthropic',
                    chatId: 'chat-http',
                    generationId: 'gen-http',
                    adapterKind: 'anthropic-messages',
                    customId: 'cid',
                    batchUrl,
                    headers: { 'x-api-key': 'secret-http' },
                    body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
                    escapeOutput: true,
                }),
            })
            expect(created.status).toBe(200)
            const createdJson = await created.json() as { jobId: string, submit?: { success: boolean } }
            expect(createdJson.jobId).toBeTruthy()
            expect(createdJson.submit?.success).toBe(true)

            const listed = await fetch(`${base}/api/model-jobs?active=1`, { headers: { 'risu-auth': 'test-auth' } })
            const jobs = (await listed.json()).jobs as { id: string, jobType: string }[]
            expect(jobs.some((job) => job.id === createdJson.jobId && job.jobType === 'batch')).toBe(true)

            const cancel = await fetch(`${base}/api/model-jobs/${createdJson.jobId}/cancel`, {
                method: 'POST',
                headers: { 'risu-auth': 'test-auth' },
            })
            expect(cancel.status).toBe(200)
            expect(await cancel.json()).toMatchObject({ cancelling: true })

            // The job's status endpoint carries the cancel-requested state.
            const status = await fetch(`${base}/api/model-jobs/${createdJson.jobId}`, {
                headers: { 'risu-auth': 'test-auth' },
            })
            const statusJson = await status.json()
            expect(statusJson.batchState).toBe('cancel-requested')
            expect(statusJson.batchCancelRequested).toBe(true)
            expect(statusJson.escapeOutput).toBe(true)
            // The stored credential is never returned by the API.
            expect(JSON.stringify(statusJson)).not.toContain('secret-http')

            // A still-running batch is not readable through the relay stream.
            const stream = await fetch(`${base}/api/model-jobs/${createdJson.jobId}/stream`, {
                headers: { 'risu-auth': 'test-auth' },
            })
            expect(stream.status).toBe(409)
        } finally {
            store.close()
            server.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('model-jobs batch regression cases', () => {
    it('clears a pending-send tombstone when the batch row is created', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-batch-pending-'))
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const store = createModelJobs({
            saveDir: dir,
            batchPollMs: 50,
            fetchImpl: (async (input: RequestInfo | URL) => {
                const url = String(input)
                if (url === batchUrl) return json({ id: 'batch_pending' })
                if (url === `${batchUrl}/batch_pending`) return json({ processing_status: 'in_progress' })
                throw new Error(`unexpected ${url}`)
            }) as typeof fetch,
        })
        try {
            store.registerPendingSend({ chatId: 'chat-pending', generationId: 'gen-pending' })
            expect(store.listPendingSends().some((row: any) => row.chatId === 'chat-pending')).toBe(true)
            const created = await store.createBatchJob({
                provider: 'anthropic',
                chatId: 'chat-pending',
                generationId: 'gen-pending',
                adapterKind: 'anthropic-messages',
                customId: 'cid',
                batchUrl,
                headers: { 'x-api-key': 'secret' },
                body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
            })
            expect(created.error).toBeUndefined()
            expect(store.listPendingSends().some((row: any) => row.chatId === 'chat-pending')).toBe(false)
        } finally {
            store.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('does not let a successful poll reset the result-read transient window', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-batch-read-'))
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        // Every now() call jumps 61 s, so the 10-minute read window expires
        // quickly even though every poll succeeds.
        let clock = 1_000_000
        const now = () => {
            const value = clock
            clock += 61_000
            return value
        }
        const store = createModelJobs({
            saveDir: dir,
            now,
            batchPollMs: 10,
            fetchImpl: (async (input: RequestInfo | URL) => {
                const url = String(input)
                if (url === batchUrl) return json({ id: 'batch_read' })
                if (url === `${batchUrl}/batch_read`) return json({ processing_status: 'ended' })
                if (url === `${batchUrl}/batch_read/results`) return text('results unavailable', 503)
                throw new Error(`unexpected ${url}`)
            }) as typeof fetch,
        })
        try {
            const created = await store.createBatchJob({
                provider: 'anthropic',
                chatId: 'chat-read',
                generationId: 'gen-read',
                adapterKind: 'anthropic-messages',
                customId: 'cid',
                batchUrl,
                headers: { 'x-api-key': 'secret' },
                body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
            })
            const job = await waitFor(store, created.jobId, ['failed'], 5000)
            expect(job.error).toContain('results unavailable')
            expect(fs.statSync(store.journalPath(created.jobId)).size).toBe(0)
        } finally {
            store.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('wakes a stalled result body on Stop and discards a late response', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-batch-read-cancel-'))
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        let resultsStarted!: () => void
        const started = new Promise<void>((resolve) => { resultsStarted = resolve })
        let resolveResults!: (value: string) => void
        const resultsBody = new Promise<string>((resolve) => { resolveResults = resolve })
        let resultSignal: AbortSignal | null | undefined
        const store = createModelJobs({
            saveDir: dir,
            batchPollMs: 10,
            fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input)
                if (url === batchUrl) return json({ id: 'batch_late' })
                if (url === `${batchUrl}/batch_late`) return json({ processing_status: 'ended' })
                if (url === `${batchUrl}/batch_late/cancel`) return json({})
                if (url === `${batchUrl}/batch_late/results`) {
                    resultSignal = init?.signal
                    const response = text('')
                    response.text = () => {
                        resultsStarted()
                        return resultsBody
                    }
                    return response
                }
                throw new Error(`unexpected ${url}`)
            }) as typeof fetch,
        })
        try {
            const created = await store.createBatchJob({
                provider: 'anthropic',
                chatId: 'chat-late',
                generationId: 'gen-late',
                adapterKind: 'anthropic-messages',
                customId: 'cid',
                batchUrl,
                headers: { 'x-api-key': 'secret' },
                body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
            })
            await started
            // Cancel while the results download is awaiting its body.
            expect(store.cancelBatchJob(created.jobId)).toMatchObject({ cancelling: true })
            const job = await waitFor(store, created.jobId, ['aborted'], 1000)
            expect(resultSignal?.aborted).toBe(true)
            resolveResults(`${JSON.stringify({
                custom_id: 'cid',
                result: { type: 'succeeded', message: { type: 'message', content: [{ type: 'text', text: 'too late' }] } },
            })}\n`)
            await new Promise((resolve) => setTimeout(resolve, 0))
            expect(job.batchCancelRequested).toBe(true)
            expect(fs.statSync(store.journalPath(created.jobId)).size).toBe(0)
        } finally {
            store.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('fails fast on an Anthropic 401 instead of retrying for ten minutes', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-batch-401-'))
        const batchUrl = 'https://api.anthropic.test/v1/messages/batches'
        const store = createModelJobs({
            saveDir: dir,
            batchPollMs: 10,
            fetchImpl: (async (input: RequestInfo | URL) => {
                const url = String(input)
                if (url === batchUrl) return json({ id: 'batch_401' })
                if (url === `${batchUrl}/batch_401`) return text('invalid x-api-key', 401)
                throw new Error(`unexpected ${url}`)
            }) as typeof fetch,
        })
        try {
            const created = await store.createBatchJob({
                provider: 'anthropic',
                chatId: 'chat-401',
                generationId: 'gen-401',
                adapterKind: 'anthropic-messages',
                customId: 'cid',
                batchUrl,
                headers: { 'x-api-key': 'bad-key' },
                body: JSON.stringify({ requests: [{ custom_id: 'cid', params: {} }] }),
            })
            const job = await waitFor(store, created.jobId, ['failed'], 2000)
            expect(job.error).toContain('invalid x-api-key')
        } finally {
            store.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

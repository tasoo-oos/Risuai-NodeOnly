import { afterEach, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import modelJobs from './model-jobs.cjs'
import deferredJobs from './deferred-jobs.cjs'

const { createModelJobs } = modelJobs as { createModelJobs: (options: Record<string, unknown>) => any }
const { createVertexDeferredAdapter } = deferredJobs as { createVertexDeferredAdapter: (options: Record<string, unknown>) => any }
const PROVIDER = 'vertex-gemini-deferred'
const MODEL = 'gemini-4-argon'
const URL = 'https://aiplatform.googleapis.com/v1/projects/deferred-test/locations/global/interactions'
const ID = 'v1_shortOpaqueId'
const GET = `${URL}/${ID}`
const CANCEL = `${GET}/cancel`
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const credential = JSON.stringify({ type: 'service_account', client_email: 'test@example.iam.gserviceaccount.com', private_key: privateKey })

const text = (value: string) => ({ type: 'text', text: value })
const user = (value: string) => ({ type: 'user_input', content: [text(value)] })
const answer = (value: string) => ({ type: 'model_output', content: [text(value)] })
const body = () => ({
    model: MODEL, input: [user('prompt-private-1'), answer('old-private-answer'), user('prompt-private-2')],
    system_instruction: 'system-private', generation_config: { max_output_tokens: 500, thinking_summaries: 'auto' },
    service_tier: 'deferred', background: true, store: true,
})
const args = (extra: Record<string, unknown> = {}) => ({
    provider: PROVIDER, adapterKind: PROVIDER, model: MODEL, jobsUrl: URL, customId: 'custom-id',
    serviceAccountJson: credential, body: body(), chatId: 'chat', generationId: 'gen', ...extra,
})
const json = (value: unknown, status = 200, headers = {}) => Response.json(value, { status, headers })
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type ResponseFactory = (init?: RequestInit) => Response | Promise<Response>
function google(handlers: Record<string, ResponseFactory>) {
    const calls: { url: string, init?: RequestInit }[] = []
    const endpoints = {
        [TOKEN_URL]: () => json({ access_token: 'private-bearer', expires_in: 3600 }),
        [URL]: () => json({ id: ID, status: 'queued', input: 'private-submit-prompt' }),
        ...handlers,
    } as Record<string, ResponseFactory>
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({ url, init })
        if (!endpoints[url]) throw new Error(`unexpected endpoint ${url}`)
        return endpoints[url](init)
    }) as typeof fetch
    return { fetchImpl, calls }
}

describe('durable Gemini Deferred interactions', () => {
    const cleanup: (() => void)[] = []
    afterEach(() => { while (cleanup.length) cleanup.pop()?.() })

    function saveDir() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-deferred-'))
        cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
        return dir
    }

    function store(dir: string, fetchImpl: typeof fetch, opts: Record<string, unknown> = {}) {
        const jobs = createModelJobs({ saveDir: dir, fetchImpl, batchPollMs: 5, ...opts })
        const close = jobs.close
        let closed = false
        jobs.close = () => { if (!closed) { closed = true; close() } }
        cleanup.push(jobs.close)
        return jobs
    }

    async function waitUntil<T>(lookup: () => T | undefined, timeout = 3000) {
        const start = Date.now()
        while (Date.now() - start < timeout) {
            const value = lookup()
            if (value !== undefined) return value
            await delay(5)
        }
        throw new Error('timed out waiting for deferred job')
    }

    function terminal(jobs: any, id: string) {
        return waitUntil(() => {
            const job = jobs.getJob(id)
            return !job || job.status === 'running' ? undefined : job
        })
    }

    function dbRow(dir: string, id: string) {
        const db = new Database(path.join(dir, 'model-jobs.db'), { readonly: true })
        try {
            return db.prepare('SELECT * FROM model_jobs WHERE id = ?').get(id) as Record<string, unknown>
        } finally { db.close() }
    }

    it.each(['completed', 'incomplete', 'requires_continuation'])('journals only new answer data for %s', async (status) => {
        const dir = saveDir()
        const usage = { total_input_tokens: 23, total_cached_tokens: 4, total_output_tokens: 7, total_thought_tokens: 2, total_tokens: 32 }
        const thought = { type: 'thought', summary: [text('new thought')] }
        const { fetchImpl, calls } = google({
            [GET]: () => json({
                id: ID, status, input: body().input, continuation_token: 'private-continuation',
                steps: [
                    ...body().input.slice(0, 2), { type: 'thought', summary: [text('old thought')] }, body().input.at(-1),
                    { type: 'system_input', content: [text('hidden step')] },
                    { ...thought, signature: 'private-signature', summary: [...thought.summary, { type: 'image', data: 'private-image' }] },
                    { ...answer('new answer'), signature: 'private-output-token' },
                ],
                usage: { ...usage, private: 'private-usage', detail: [{}] },
            }),
        })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args({ timeoutMs: 60_000 }))
        expect(submitted.error).toBeUndefined()
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ status: 'done', batchProvider: PROVIDER, adapterKind: PROVIDER, model: MODEL })
        expect(job.batchDeadlineAt - job.createdAt).toBe((24 * 60 + 10) * 60_000)
        expect(job.batchSubmit).toMatchObject({ url: URL, method: 'POST', status: 200, success: true })
        expect(job.batchResult).toMatchObject({ url: GET, method: 'GET', status: 200 })
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(job.id), 'utf8'))).toEqual({ status, steps: [thought, answer('new answer')], usage })
        expect(dbRow(dir, job.id)).toMatchObject({ batch_credential: null, target_origin: URL })
        for (const data of [submitted, job, dbRow(dir, job.id)]) {
            const serialized = JSON.stringify(data)
            expect(serialized).not.toMatch(/private|new answer|new thought|responseBody/)
        }
        expect(JSON.parse(calls[1].init?.body as string)).toEqual(body())
        expect(calls.map(({ url, init }) => [url, init?.method, init?.redirect])).toEqual([
            [TOKEN_URL, 'POST', 'manual'], [URL, 'POST', 'manual'], [GET, 'GET', 'manual'],
        ])
    })

    it.each([
        ['failed', 'failed', 'Gemini Deferred interaction failed'],
        ['requires_action', 'failed', 'Gemini Deferred requires an unsupported tool action'],
        ['cancelled', 'aborted', 'Batch canceled'],
        ['private-unknown', 'failed', 'Invalid Gemini Deferred interaction status'],
        ['completed', 'failed', 'Gemini Deferred response contained no answer text'],
    ])('handles %s without persisting provider details', async (status, local, error) => {
        const dir = saveDir()
        const { fetchImpl } = google({ [GET]: () => json({ status, error: { message: 'private-prompt-echo' } }) })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args())
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ status: local, error })
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
        expect(JSON.stringify(dbRow(dir, job.id))).not.toMatch(/private|responseBody/)
    })

    it('fails a mismatched GET id without journaling the other interaction', async () => {
        const { fetchImpl, calls } = google({
            [GET]: () => json({ id: 'v1_otherPrivateId', status: 'completed', steps: [answer('private-other-answer')] }),
        })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        expect(job).toMatchObject({ status: 'failed', error: 'Gemini Deferred returned a mismatched interaction id' })
        expect(JSON.stringify(job)).not.toMatch(/otherPrivateId|private-other-answer/)
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
    })

    it.each([400, 403, 404, 200])('reports an actionable sanitized HTTP %s or terminal error', async (status) => {
        const { fetchImpl } = google({
            [GET]: () => json({ status: 'failed', error: { code: 'permission_denied', message: 'private-message' } }, status),
        })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        const hint = status === 400 ? 'API state storage' : status === 404 ? 'not found or has expired' : 'Vertex AI access'
        expect(job.status).toBe('failed')
        expect(job.error).toContain(hint)
        expect(JSON.stringify(job)).not.toContain('private-message')
    })

    it('leaves the running badge text to the client locale', async () => {
        const { fetchImpl } = google({ [GET]: () => json({ id: ID, status: 'in_progress' }) })
        const jobs = store(saveDir(), fetchImpl, { batchPollMs: 1000 })
        const result = await jobs.createBatchJob(args())
        const job = await waitUntil(() => {
            const current = jobs.getJob(result.jobId)
            return current?.batchState === 'running' ? current : undefined
        })
        expect(job.batchMessage).toBeUndefined()
    })

    it('validates the payload, endpoint, model, UTF-8 size and key before creating a row or calling Google', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({})
        const jobs = store(dir, fetchImpl)
        const cases = [
            { adapterKind: 'google-gemini' }, { model: 'gemini-not-supported' }, { customId: '../bad' },
            { jobsUrl: URL.replace('aiplatform.googleapis.com', 'evil.test') },
            { jobsUrl: URL.replace('/global/', '/us-central1/') }, { jobsUrl: `${URL}?` },
            { jobsUrl: URL.replace('deferred-test', 'test/../deferred-test') },
            { body: { ...body(), model: 'gemini-4-carbon' } }, { body: { ...body(), input: 'not a turn' } },
            { body: { ...body(), background: false } }, { body: { ...body(), store: false } },
            { body: { ...body(), stream: true } }, { body: { ...body(), service_tier: 'priority' } },
            { body: { ...body(), previous_interaction_id: ID } }, { body: { ...body(), tools: [] } },
            { body: { ...body(), input: [answer('prefill')] } },
            { body: { ...body(), input: [{ type: 'user_input', content: [{ type: 'image', data: 'secret' }] }] } },
            { body: { ...body(), input: [{ type: 'user_input', content: [{ ...text('content'), signature: 'secret' }] }] } },
            { body: { ...body(), generation_config: { temperature: 0.9 } } },
            { body: { ...body(), generation_config: { response_format: 'json' } } },
            { body: { ...body(), input: [user('漢'.repeat(3_410_000))] } },
            { serviceAccountJson: '{}' },
            { serviceAccountJson: JSON.stringify({ ...JSON.parse(credential), token_uri: 'https://evil.test/oauth' }) },
        ]
        for (const item of cases) expect(await jobs.createBatchJob(args(item))).toMatchObject({ httpStatus: 400 })
        expect(calls).toEqual([])
        expect(jobs.listJobs('active')).toEqual([])
        expect(fs.readdirSync(path.join(dir, 'model-jobs'))).toEqual([])
    })

    it.each([TOKEN_URL, URL])('rejects a redirect from %s, with no secret or automatic retry', async (endpoint) => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({
            [endpoint]: () => json({ error: 'private-echo' }, 307, { location: 'https://evil.test' }),
        })
        const jobs = store(dir, fetchImpl)
        const result = await jobs.createBatchJob(args())
        expect(result).toMatchObject({ httpStatus: 502, error: expect.stringContaining('HTTP 307') })
        expect(JSON.stringify(result)).not.toContain('private-echo')
        expect(dbRow(dir, result.jobId).batch_credential).toBeNull()
        expect(jobs.hasPendingChatWork('chat')).toBe(false)
        expect(calls.map(({ url }) => url)).toEqual(endpoint === TOKEN_URL ? [TOKEN_URL] : [TOKEN_URL, URL])
        expect(calls.every(({ init }) => init?.redirect === 'manual')).toBe(true)
    })

    it('fails an invalid create id and never retries the potentially accepted create', async () => {
        const { fetchImpl, calls } = google({ [URL]: () => json({ id: '../private-name', status: 'queued' }) })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        expect(result).toMatchObject({ httpStatus: 502, error: 'No valid interaction id returned from Gemini Deferred' })
        expect(JSON.stringify(result)).not.toContain('private-name')
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL])
    })

    it('uses exponential poll delay with a 30s base cap and honors longer Retry-After', () => {
        const adapter = createVertexDeferredAdapter({})
        const times = [undefined, undefined, 35_000, undefined, undefined].map((hint) => adapter.pollDelayMs(hint))
        expect(times).toEqual([5000, 10_000, 35_000, 30_000, 30_000])
    })

    it('retries a rate-limited GET after Retry-After without submitting again', async () => {
        let polls = 0
        const { fetchImpl, calls } = google({
            [GET]: () => ++polls === 1
                ? json({ error: 'private-rate-limit-details' }, 429, { 'Retry-After': '1' })
                : json({ status: 'completed', steps: [answer('retried successfully')] }),
        })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        await waitUntil(() => polls === 1 ? true : undefined)
        await delay(100)
        expect(polls).toBe(1)
        expect(await terminal(jobs, result.jobId)).toMatchObject({ status: 'done' })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET, GET])
    })

    it.each([200, 409])('reattaches and stops a Deferred interaction on cancel HTTP %s', async (status) => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const submitted = await original.createBatchJob(args())
        expect(JSON.parse(String(dbRow(dir, submitted.jobId).batch_meta)).ref).toEqual({ interactionId: ID })
        original.close()

        let canceled = false
        const second = google({
            [GET]: () => canceled ? json({ status: 'completed', steps: [answer('too late')] }) : new Promise<Response>(() => {}),
            [CANCEL]: () => { canceled = true; return json({ status: 'cancelled' }, status) },
        })
        const resumed = store(dir, second.fetchImpl)
        await waitUntil(() => second.calls.some(({ url }) => url === GET) ? true : undefined)
        expect(resumed.cancelBatchJob(submitted.jobId)).toMatchObject({ cancelling: true })
        const job = await terminal(resumed, submitted.jobId)
        expect(job).toMatchObject({ status: 'aborted', batchCancelRequested: true })
        expect(second.calls.map(({ url }) => url)).toEqual(status === 200 ? [TOKEN_URL, GET, CANCEL] : [TOKEN_URL, GET, CANCEL, GET])
        expect(second.calls.find(({ url }) => url === CANCEL)?.init?.method).toBe('POST')
        expect(fs.statSync(resumed.journalPath(job.id)).size).toBe(0)
        expect(dbRow(dir, submitted.jobId).batch_credential).toBeNull()
    })

    it('recovers the answer after restart without another create POST', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const submitted = await original.createBatchJob(args())
        original.close()

        const steps = [answer('recovered answer')]
        const second = google({ [GET]: () => json({ id: ID, status: 'completed', steps }) })
        const resumed = store(dir, second.fetchImpl)
        const job = await terminal(resumed, submitted.jobId)
        expect(job).toMatchObject({ status: 'done', claimed: false })
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, GET])
        expect(JSON.parse(fs.readFileSync(resumed.journalPath(job.id), 'utf8'))).toEqual({ status: 'completed', steps })
    })

    it('rejects corrupted persisted Deferred refs, model and target before OAuth on resume', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await Promise.all(['ref', 'target', 'model'].map((chatId) => original.createBatchJob(args({ chatId }))))
        original.close()
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            db.prepare('UPDATE model_jobs SET batch_meta = ? WHERE id = ?').run(JSON.stringify({
                ...JSON.parse(String(dbRow(dir, created[0].jobId).batch_meta)), ref: { interactionId: '..' },
            }), created[0].jobId)
            db.prepare('UPDATE model_jobs SET target_origin = ? WHERE id = ?').run('https://other.test', created[1].jobId)
            db.prepare('UPDATE model_jobs SET model = ? WHERE id = ?').run('models/gemini-4-argon', created[2].jobId)
        } finally { db.close() }
        const second = google({})
        const resumed = store(dir, second.fetchImpl)
        expect(second.calls).toEqual([])
        for (const { jobId } of created) {
            expect(resumed.getJob(jobId)).toMatchObject({ status: 'failed', claimed: false })
            expect(dbRow(dir, jobId).batch_credential).toBeNull()
        }
    })

    it('does not resubmit after restart if shutdown left an ambiguous create without a saved id', async () => {
        const dir = saveDir()
        const first = google({ [URL]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        original.registerPendingSend({ chatId: 'chat', generationId: 'gen' })
        const pending = original.createBatchJob(args())
        await waitUntil(() => first.calls.some(({ url }) => url === URL) ? true : undefined)
        const [running] = original.listJobs('active')
        expect(original.listPendingSends()).toEqual([])
        original.close()
        await pending

        const second = google({})
        const resumed = store(dir, second.fetchImpl)
        expect(resumed.getJob(running.id)).toMatchObject({ status: 'failed', claimed: false })
        expect(resumed.listJobs('active')).toEqual([])
        expect(resumed.listPendingSends()).toEqual([])
        expect(dbRow(dir, running.id).batch_credential).toBeNull()
        expect(second.calls).toEqual([])
    })
})

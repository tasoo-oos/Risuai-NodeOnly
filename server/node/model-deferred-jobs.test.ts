import { afterEach, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import express from 'express'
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
const PROXY_BASE = 'https://proxy.example/vertex/v1'
const PROXY_JOBS = `${PROXY_BASE}/projects/deferred-test/locations/global/interactions`
const CUSTOM_BASE = 'https://gateway.example/edge/v1'
const CUSTOM_JOBS = `${CUSTOM_BASE}/projects/deferred-test/locations/global/interactions`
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
const tools = [{ type: 'function', name: 'read_weather', description: 'private-tool-description',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
const call = (id = 'private_call_id') => ({ type: 'function_call', name: 'read_weather', id, arguments: { city: 'private-call-city' } })
const toolResult = (callId = call().id) => ({ type: 'function_result', call_id: callId, name: 'read_weather', result: [text('private-tool-result')] })
const toolBody = () => ({ ...body(), tools })
const toolArgs = (extra: Record<string, unknown> = {}) => args({ kind: 'aux', toolUse: true, body: toolBody(), ...extra })
const continueBody = (input = [toolResult()]) => ({ ...toolBody(), system_instruction: undefined, input, previous_interaction_id: ID })
const continueArgs = (previousJobId: string, extra: Record<string, unknown> = {}) => toolArgs({
    generationId: 'next-turn', previousJobId, body: continueBody(), ...extra,
})
const mainToolArgs = (extra: Record<string, unknown> = {}) => args({
    kind: 'main', toolUse: true, chatId: 'main-chat', generationId: 'main-gen', body: toolBody(), ...extra,
})
const mainContinueArgs = (previousJobId: string, extra: Record<string, unknown> = {}) => mainToolArgs({
    previousJobId, body: continueBody(), ...extra,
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
    afterEach(() => {
        while (cleanup.length) cleanup.pop()?.()
    })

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

    it.each(['completed', 'incomplete', 'requires_continuation'])('journals enriched provider metadata and only new output steps for %s', async (status) => {
        const dir = saveDir()
        const usage = { total_input_tokens: 23, total_cached_tokens: 4, total_output_tokens: 7, total_thought_tokens: 2, total_tokens: 32 }
        const thought = { type: 'thought', summary: [text('new thought for test 1')] }
        const newThought = {
            ...thought, signature: 'private-signature',
            summary: [...thought.summary, { type: 'image', data: 'private-image' }],
        }
        const newAnswer = {
            ...answer('new answer'), signature: 'private-output-token',
            content: [...answer('new answer').content, { type: 'image', mime_type: 'image/png', data: 'b3V0cHV0' }],
        }
        const metadata = {
            id: ID, model: MODEL, object: 'interaction',
            created: '2026-12-29T00:00:00Z', updated: '2026-12-29T00:00:01Z',
        }
        const headerValue = 'example-"gateway\\secret'
        const opaqueValue = 'Z8nAuV1gLx3QwRcB6mF0pTdJ'
        const ordinaryText = 'new answer: test 1, canary-rollout-on-weekdays'
        const media = newAnswer.content[1]
        const { fetchImpl, calls } = google({
            [GET]: (init) => {
                const sent = new Headers(init?.headers)
                const auth = sent.get('authorization')
                const gatewayKey = sent.get('x-gateway-key')
                const opaque = sent.get('x-gateway-opaque')
                return json({
                    ...metadata, status, input: body().input,
                    debug: { request_headers: Object.fromEntries(sent) },
                    continuation_token: auth,
                    usage: { ...usage, private: gatewayKey, detail: [{ auth }] },
                    steps: [
                        ...body().input.slice(0, 2), { type: 'thought', summary: [text('old thought')] }, body().input.at(-1),
                        { type: 'system_input', content: [text('hidden step')] },
                        { ...newThought, debug: { auth } },
                        { ...newAnswer, content: [
                            text(ordinaryText),
                            { ...text(`${auth} ${JSON.stringify(gatewayKey)} ${opaque}`), headers: { auth } },
                            { ...media, request_headers: { 'x-gateway-key': gatewayKey } },
                        ] },
                    ],
                })
            },
        })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args({ timeoutMs: 60_000, headers: {
            'X-Gateway-Key': headerValue, 'X-Gateway-Opaque': opaqueValue,
            'X-My-Proxy-Option': 'test', 'X-Gateway-Numeric-Option': '1', 'X-Gateway-Rollout': 'canary-rollout-on-weekdays',
        } }))
        expect(submitted.error).toBeUndefined()
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ status: 'done', batchProvider: PROVIDER, adapterKind: PROVIDER, model: MODEL })
        expect(job.batchDeadlineAt - job.createdAt).toBe((24 * 60 + 10) * 60_000)
        expect(job.batchSubmit).toMatchObject({ url: URL, method: 'POST', status: 200, success: true })
        expect(job.batchResult).toMatchObject({ url: GET, method: 'GET', status: 200 })
        const journalBody = fs.readFileSync(jobs.journalPath(job.id), 'utf8')
        expect(JSON.parse(journalBody)).toEqual({ ...metadata, status, usage, steps: [
            thought,
            { type: 'model_output', content: [text(ordinaryText), text('[REDACTED] "[REDACTED]" [REDACTED]'), media] },
        ] })
        expect(journalBody).not.toMatch(/prompt-private|old-private-answer|old thought|hidden step|private-bearer|gateway.*secret|request_headers/)
        expect(journalBody).not.toContain(opaqueValue)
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
        ['failed', 'failed', 'Gemini Deferred interaction failed: Vertex returned no error details'],
        ['requires_action', 'failed', 'Gemini Deferred requires an unsupported tool action'],
        ['cancelled', 'aborted', 'Batch canceled'],
        ['private-unknown', 'failed', 'Invalid Gemini Deferred interaction status'],
        ['completed', 'failed', 'Gemini Deferred response contained no answer text'],
    ])('handles %s without persisting unrelated provider data', async (status, local, error) => {
        const dir = saveDir()
        const { fetchImpl } = google({ [GET]: () => json({ status, input: body().input,
            error: status === 'failed' ? undefined : { message: 'private-prompt-echo' } }) })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args())
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ status: local, error })
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
        expect(JSON.stringify(dbRow(dir, job.id))).not.toMatch(/private|responseBody/)
    })

    it('fails without journaling when only non-text output remains for the new turn', async () => {
        const dir = saveDir()
        const { fetchImpl } = google({
            [GET]: () => json({
                id: ID, model: MODEL, status: 'completed', input: body().input,
                steps: [
                    user('old'), answer('old answer'), user('new'),
                    { type: 'model_output', content: [{ type: 'image', data: 'private-image' }] },
                    { type: 'thought', summary: [text('new thought')] },
                ],
            }),
        })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args())
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ status: 'failed', error: 'Gemini Deferred response contained no answer text' })
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
        expect(JSON.stringify(dbRow(dir, job.id))).not.toMatch(/private|old answer/)
    })

    it('keeps the status, steps and usage shape consumed by parseVertexDeferredResponse', async () => {
        const dir = saveDir()
        const { fetchImpl } = google({
            [GET]: () => json({
                id: ID, model: MODEL, status: 'completed', input: body().input,
                steps: [
                    user('old'), answer('old answer'), user('new'),
                    answer('final answer'),
                ],
                usage: { total_output_tokens: 7 },
            }),
        })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args())
        const job = await terminal(jobs, submitted.jobId)
        const raw = JSON.parse(fs.readFileSync(jobs.journalPath(job.id), 'utf8'))
        const steps = Array.isArray(raw.steps) ? raw.steps : []
        const text = steps
            .filter((step: any) => step?.type === 'model_output')
            .flatMap((step: any) => Array.isArray(step.content) ? step.content : [])
            .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
            .map((part: any) => part.text)
            .join('')
        expect(text).toBe('final answer')
        expect(raw.status).toBe('completed')
        expect(raw.usage).toEqual({ total_output_tokens: 7 })
        expect(steps.some((step: any) => step?.type === 'user_input')).toBe(false)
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

    it('shows the original Vertex errors[] after the shared POST and interaction retry cap', async () => {
        const dir = saveDir()
        const errors = [{
            code: 'too_many_requests',
            message: 'Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.',
        }]
        let creates = 0
        const { fetchImpl, calls } = google({
            [URL]: () => ++creates === 1 ? json({ error: { code: 429 } }, 429) : json({ id: ID }),
            [GET]: () => json({ id: ID, status: 'failed', errors, service_tier: 'deferred', model: MODEL }),
        })
        const jobs = store(dir, fetchImpl, { deferredMaxAttempts: 2, deferredRetryDelayMs: 1 })
        const result = await jobs.createBatchJob(args())
        expect(result.submit).toMatchObject({ status: 429, success: false })
        const job = await terminal(jobs, result.jobId)
        const message = `Gemini Deferred interaction failed: Gemini capacity or quota exhausted; retry later: ${JSON.stringify(errors)}`
        expect(job).toMatchObject({ status: 'failed', error: message, batchMessage: message, batchResult: { status: 200 } })
        expect(dbRow(dir, job.id)).toMatchObject({ error: message, batch_message: message, batch_credential: null })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, URL, GET])
    })

    it('keeps multiple diagnostics and redacts secrets in errors[]', async () => {
        const errors = [{ code: 'unknown', message: 'First' }, { message: 'Second: Bearer private-bearer', input: body().input }]
        const { fetchImpl } = google({ [GET]: () => json({ status: 'failed', errors }) })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        expect(job.error).toContain('First')
        expect(job.error).toContain('Second: [REDACTED]')
        expect(job.error).not.toContain('private')
    })

    it('preserves unknown Vertex error codes and nested details in the job error, not the journal', async () => {
        const dir = saveDir()
        const error = { code: 'backend_error', message: 'Inference failed', details: [{ reason: 'INTERNAL', retry: false }] }
        const { fetchImpl } = google({ [GET]: () => json({ id: ID, status: 'failed', errors: [], error, input: body().input }) })
        const jobs = store(dir, fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        const message = `Gemini Deferred interaction failed: ${JSON.stringify(error)}`
        expect(job).toMatchObject({ status: 'failed', error: message, batchMessage: message, batchResult: { status: 200 } })
        expect(dbRow(dir, job.id)).toMatchObject({ error: message, batch_message: message, batch_credential: null })
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
    })

    it('redacts echoed credentials and request data before bounding the persisted error', async () => {
        const dir = saveDir()
        const key = 'private-gateway-credential'
        const { fetchImpl } = google({ [GET]: () => json({ status: 'failed', error: {
            message: `Cannot proceed: Bearer private-bearer ${key}`,
            details: [{ request_headers: { auth: 'private-header' }, input: body().input, accessToken: 'private-token' }],
            extra: 'x'.repeat(20_000),
        } }) })
        const jobs = store(dir, fetchImpl)
        const result = await jobs.createBatchJob(args({ headers: { 'X-Gateway-Key': key } }))
        const job = await terminal(jobs, result.jobId)
        expect(job.error).toContain('Cannot proceed: [REDACTED] [REDACTED]')
        expect(job.error).toMatch(/\[truncated\]$/)
        expect(job.error.length).toBeLessThan(17_000)
        expect(JSON.stringify(dbRow(dir, job.id))).not.toContain('private')
    })

    it.each([400, 403, 404, 200])('keeps the hint and Vertex error for HTTP %s', async (status) => {
        const error = { code: 'permission_denied', message: 'Access denied' }
        const { fetchImpl } = google({ [GET]: () => json({ status: 'failed', error }, status) })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        const hint = status === 400 ? 'API state storage' : status === 404 ? 'not found or has expired' : 'Vertex AI access'
        expect(job.status).toBe('failed')
        expect(job.error).toContain(hint)
        expect(job.error).toContain(JSON.stringify(error))
    })

    it('does not expose non-JSON gateway errors', async () => {
        const { fetchImpl } = google({ [GET]: () => new Response('<html>private</html>', { status: 400 }) })
        const jobs = store(saveDir(), fetchImpl)
        const result = await jobs.createBatchJob(args())
        const job = await terminal(jobs, result.jobId)
        expect(job.error).toContain('Gemini Deferred HTTP 400')
        expect(job.error).not.toContain('private')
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
            { jobsUrl: URL.replace('/global/', '/us-central1/') }, { jobsUrl: `${URL}?` },
            { jobsUrl: URL.replace('deferred-test', 'test/../deferred-test') },
            { body: { ...body(), model: 'gemini-4-carbon' } }, { body: { ...body(), input: 'not a turn' } },
            { body: { ...body(), background: false } }, { body: { ...body(), store: false } },
            { body: { ...body(), stream: true } }, { body: { ...body(), service_tier: 'priority' } },
            { body: { ...body(), previous_interaction_id: ID } }, { body: { ...body(), tools: [] } },
            { body: { ...body(), toolConfig: {} } },
            { body: { ...body(), generation_config: 'not an object' } },
            { body: { ...body(), input: [answer('prefill')] } },
            { body: { ...body(), input: [{ type: 'user_input', content: [{ type: 'image', data: 'secret' }] }] } },
            { body: { ...body(), input: [{ type: 'user_input', content: [{ ...text('content'), signature: 'secret' }] }] } },
            { body: { ...body(), input: [user('漢'.repeat(3_410_000))] } },
            { serviceAccountJson: '{}' },
            { serviceAccountJson: JSON.stringify({ ...JSON.parse(credential), token_uri: 'https://evil.test/oauth' }) },
        ]
        for (const item of cases) expect(await jobs.createBatchJob(args(item))).toMatchObject({ httpStatus: 400 })
        expect(calls).toEqual([])
        expect(jobs.listJobs('active')).toEqual([])
        expect(fs.readdirSync(path.join(dir, 'model-jobs'))).toEqual([])
    })

    it('forwards structured JSON and typed inline media and retains only the main extraction selector', async () => {
        const dir = saveDir()
        const media = (type: string, mime_type: string, data = 'c29tZS1tZWRpYQ==') => ({ type, mime_type, data })
        const input = [user('describe attachments'), {
            type: 'user_input', content: [text('return an answer'), media('image', 'image/png'), media('audio', 'audio/mpeg'),
                media('video', 'video/mp4', 'c29tZQ'), media('document', 'application/pdf')],
        }]
        const format = { type: 'text', mime_type: 'application/json', schema: {
            type: 'object', properties: { result: { type: 'object', properties: {
                answer: { type: ['string', 'null'], description: 'private schema prompt' },
            } } }, required: ['result'], additionalProperties: false,
        } }
        const { fetchImpl, calls } = google({ [GET]: () => json({ status: 'completed', steps: [...input, answer('{"result":{"answer":"ok"}}')] }) })
        const jobs = store(dir, fetchImpl)
        const submitted = await jobs.createBatchJob(args({ body: { ...body(), input, response_format: format }, extractJson: 'result.answer' }))
        const job = await terminal(jobs, submitted.jobId)
        expect(job).toMatchObject({ kind: 'main', status: 'done', extractJson: 'result.answer' })
        expect(jobs.listJobs('unclaimed')[0].extractJson).toBe('result.answer')
        const upstream = JSON.parse(calls[1].init?.body as string)
        expect(upstream).toMatchObject({ input, response_format: format })
        expect(upstream).not.toHaveProperty('extractJson')
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(job.id), 'utf8'))).toEqual({ status: 'completed', steps: [answer('{"result":{"answer":"ok"}}')] })
        expect(JSON.stringify(dbRow(dir, job.id))).not.toMatch(/private schema prompt|c29t|describe attachments/)
    })

    it('forwards arbitrary extra body fields, generation settings and native response_format keys intact', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({
            [GET]: () => json({ status: 'completed', steps: [answer('{"result":"ok"}')] }),
        })
        const jobs = store(dir, fetchImpl)
        const extended = {
            ...body(),
            generation_config: {
                temperature: 1.5, top_k: 40, frequencyPenalty: 0.2, presencePenalty: 0.3,
                custom_option: 'private-gen-value',
            },
            safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'private-safety-value' }],
            experimental: { nested: 'private-experimental-value' },
            custom_top_level: 'private-top-value',
            response_format: {
                type: 'text', mime_type: 'application/json',
                schema: {
                    type: 'object', private_keyword: 'private-schema-value',
                    properties: { result: { type: 'string' } },
                },
                extra_wrapper_key: 'private-wrapper-value',
            },
        }
        const submitted = await jobs.createBatchJob(args({ body: extended, extractJson: 'result' }))
        expect(submitted.error).toBeUndefined()
        const job = await terminal(jobs, submitted.jobId)
        expect(job.status).toBe('done')
        const upstream = JSON.parse(calls[1].init?.body as string)
        expect(upstream).toEqual(extended)
        expect(JSON.stringify(job)).not.toMatch(/private-gen-value|private-safety-value|private-experimental-value|private-top-value|private-schema-value|private-wrapper-value/)
        expect(JSON.stringify(dbRow(dir, job.id))).not.toMatch(/private-gen-value|private-safety-value|private-experimental-value|private-top-value|private-schema-value|private-wrapper-value/)
    })

    it('rejects malformed media and protected fields with field paths, not values', async () => {
        const { fetchImpl, calls } = google({})
        const jobs = store(saveDir(), fetchImpl)
        const inline = { type: 'image', mime_type: 'image/jpeg', data: 'aGk=' }
        const withMedia = (part: Record<string, unknown>) => ({ ...body(), input: [{ type: 'user_input', content: [part] }] })
        const withFormat = (format: Record<string, unknown>) => ({ ...body(), response_format: format })
        const format = { type: 'text', mime_type: 'application/json', schema: { type: 'object' } }
        const cases: [unknown, string][] = [
            [withMedia({ ...inline, uri: 'https://private.invalid' }), 'body.input[0].content[0].uri'],
            [withMedia({ ...inline, mime_type: 'audio/private' }), 'body.input[0].content[0].mime_type'],
            [withMedia({ ...inline, data: 'private:invalid!' }), 'body.input[0].content[0].data'],
            [withMedia({ ...inline, data: 'a===' }), 'body.input[0].content[0].data'],
            [withMedia({ ...inline, type: 'private_unknown' }), 'body.input[0].content[0].type'],
            [{ ...body(), input: [{ type: 'model_output', content: [inline] }, user('next')] }, 'body.input[0].content[0].type'],
            [withFormat({ ...format, mime_type: 'text/private' }), 'body.response_format.mime_type'],
            [withFormat({ ...format, schema: undefined }), 'body.response_format.schema'],
            [withFormat({ ...format, schema: 'private-schema' }), 'body.response_format.schema'],
            [{ ...body(), toolConfig: { private: true } }, 'body.toolConfig'],
            [{ ...body(), previous_interaction_id: 'private-continuation' }, 'body.previous_interaction_id'],
        ]
        for (const [body, field] of cases) {
            const result = await jobs.createBatchJob(args({ body }))
            expect(result).toMatchObject({ httpStatus: 400 })
            expect(result.error).toContain(field)
            expect(result.error).not.toContain('private')
        }
        for (const extra of [{ extractJson: '' }, { extractJson: 'x'.repeat(1025) }, { kind: 'aux', extractJson: 'result' }]) {
            expect(await jobs.createBatchJob(args(extra))).toMatchObject({ httpStatus: 400, error: expect.stringContaining('extractJson') })
        }
        expect(calls).toEqual([])
    })

    it('isolates aux identity from main discovery, the main send guard, and cleanup', async () => {
        const dir = saveDir()
        const [auxId, mainId, secondAuxId] = ['v1_aux', 'v1_main', 'v1_aux_second']
        const ids = [auxId, mainId, secondAuxId]
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: ids.shift(), status: 'queued' }),
            [`${URL}/${auxId}`]: () => new Promise<Response>(() => {}),
            [`${URL}/${auxId}/cancel`]: () => json({ status: 'cancelled' }),
            [`${URL}/${mainId}`]: () => new Promise<Response>(() => {}),
            [`${URL}/${secondAuxId}`]: () => json({ status: 'completed', steps: [answer('aux result')] }),
        })
        const jobs = store(dir, fetchImpl)
        jobs.registerPendingSend({ chatId: 'chat', generationId: 'gen-main' })
        const first = await jobs.createBatchJob(args({ kind: 'aux', generationId: 'gen-aux' }))
        expect(jobs.getJob(first.jobId)).toMatchObject({ kind: 'aux', status: 'running', generationId: 'gen-aux' })
        expect(jobs.listJobs('active')).toEqual([])
        expect(jobs.listPendingSends()).toMatchObject([{ chatId: 'chat', generationId: 'gen-main' }])
        const main = await jobs.createBatchJob(args({ generationId: 'gen-main' }))
        expect(jobs.listPendingSends()).toEqual([])
        expect(jobs.listJobs('active').map((job: { id: string }) => job.id)).toEqual([main.jobId])
        expect(await jobs.createBatchJob(args({ kind: 'aux', generationId: 'gen-aux' }))).toMatchObject({ httpStatus: 409, jobId: first.jobId })
        expect(await jobs.createBatchJob(args())).toMatchObject({ httpStatus: 409, jobId: main.jobId })
        expect(await jobs.createBatchJob(args({ kind: 'aux', generationId: '' }))).toMatchObject({ httpStatus: 400 })
        const second = await jobs.createBatchJob(args({ kind: 'aux', generationId: 'gen-other' }))
        expect(await terminal(jobs, second.jobId)).toMatchObject({ kind: 'aux', status: 'done' })
        expect(jobs.listJobs('unclaimed')).toEqual([])
        expect(jobs.cancelBatchJob(first.jobId)).toMatchObject({ cancelling: true })
        expect(await terminal(jobs, first.jobId)).toMatchObject({ kind: 'aux', status: 'aborted' })
        expect(dbRow(dir, first.jobId).batch_credential).toBeNull()
        expect(dbRow(dir, second.jobId).batch_credential).toBeNull()
        expect(calls.filter(({ url }) => url === URL)).toHaveLength(3)

        const db = new Database(path.join(dir, 'model-jobs.db'))
        try { db.prepare('UPDATE model_jobs SET ended_at = 1 WHERE id = ?').run(second.jobId) } finally { db.close() }
        jobs.cleanupTerminalJobs()
        expect(jobs.getJob(second.jobId)).toBeNull()
        expect(fs.existsSync(jobs.journalPath(second.jobId))).toBe(false)
        expect(jobs.getJob(main.jobId).status).toBe('running')
    })

    it('preserves aux kind through the authenticated create, discovery and cancel routes', async () => {
        const { fetchImpl } = google({
            [GET]: () => new Promise<Response>(() => {}), [CANCEL]: () => json({ status: 'cancelled' }),
        })
        const jobs = store(saveDir(), fetchImpl)
        const app = express()
        app.use(express.json())
        jobs.registerRoutes(app, { auth: async (req: express.Request, res: express.Response) => {
            if (req.headers['risu-auth'] === 'test-auth') return true
            res.sendStatus(403)
            return false
        } })
        const server = app.listen(0, '127.0.0.1')
        try {
            await once(server, 'listening')
            const { port } = server.address() as { port: number }
            const endpoint = `http://127.0.0.1:${port}/api/model-jobs`
            const headers = { 'risu-auth': 'test-auth', 'content-type': 'application/json' }
            const create = await fetch(`${endpoint}/batch`, { method: 'POST', headers,
                body: JSON.stringify(args({ kind: 'aux', generationId: 'gen-aux-http' })) })
            expect(create.ok).toBe(true)
            const { jobId } = await create.json()
            const list = await fetch(`${endpoint}?active=1`, { headers })
            expect(await list.json()).toEqual({ jobs: [] })
            const get = await fetch(`${endpoint}/${jobId}`, { headers })
            expect(await get.json()).toMatchObject({ kind: 'aux', generationId: 'gen-aux-http', status: 'running' })
            const cancel = await fetch(`${endpoint}/${jobId}/cancel`, { method: 'POST', headers })
            expect(await cancel.json()).toMatchObject({ cancelling: true })
            expect(await terminal(jobs, jobId)).toMatchObject({ kind: 'aux', status: 'aborted' })
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
    })

    it('accepts canonical custom HTTPS gateways by default and rejects ambiguous destinations or unsafe headers', async () => {
        const { fetchImpl, calls } = google({})
        const jobs = store(saveDir(), fetchImpl)
        const invalidUrls = [
            PROXY_JOBS.replace('proxy.example', 'proxy.example:443'), PROXY_JOBS.replace('proxy.example', 'PROXY.EXAMPLE'),
            PROXY_JOBS.replace('proxy.example', 'proxy.example.'), PROXY_JOBS.replace('proxy.example', 'user@proxy.example'),
            PROXY_JOBS.replace('/vertex/v1', '/vertex/%2e/v1'), PROXY_JOBS.replace('/vertex/v1', '/vertex/../vertex/v1'),
            PROXY_JOBS.replace('/vertex/v1', '/vertex\\v1'), PROXY_JOBS.replace('/vertex/v1', '/vertex//v1'),
            PROXY_JOBS.replace('/global/', '/eu/'), PROXY_JOBS.replace('https://proxy.example', 'http://insecure.example'),
            PROXY_JOBS.replace('/vertex/v1', '/vertex/v2'), PROXY_JOBS.replace('/vertex/v1', '/vertex/v1/suffix'),
            'https://proxy.example/projects/deferred-test/locations/global/interactions',
            `${PROXY_JOBS}?`, `${PROXY_JOBS}#`, `${PROXY_JOBS}\n`, `${PROXY_JOBS}/`,
        ]
        for (const jobsUrl of invalidUrls) expect(await jobs.createBatchJob(args({ jobsUrl }))).toMatchObject({ httpStatus: 400 })
        for (const headers of [
            { Authorization: 'private-token' }, { 'x-goog-request-params': 'private-route' },
            { 'x-vertex-ai-llm-request-type': 'batch' },
            { 'x-goog-user-project': 'test-project\r\nX-Foo: private' }, { 'x-goog-user-project': ' 1234' }, null,
            { 'content-type': 'application/json' }, { Cookie: 'private-cookie' }, { 'Proxy-Authorization': 'private-proxy' },
            { 'X-My-Proxy-Option': 'private\nline' }, { 'X-My-Proxy-Option': 'private-\u00e9' },
            { 'X-My-Proxy-Option': ['private-array'] },
        ]) {
            const outcome = await jobs.createBatchJob(args({ headers }))
            expect(outcome).toMatchObject({ httpStatus: 400, error: expect.stringContaining('headers') })
            expect(outcome.error).not.toContain('private')
        }
        expect(calls).toEqual([])
    })

    it('accepts a canonical custom HTTPS gateway by default, forwards custom headers only to its interactions calls, and wipes them at terminal', async () => {
        const dir = saveDir()
        const poll = `${CUSTOM_JOBS}/${ID}`
        const customHeaders = { 'X-My-Proxy-Option': 'private-proxy-option', 'x-goog-user-project': 'quota-project' }
        const first = google({ [CUSTOM_JOBS]: () => json({ id: ID }), [poll]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await original.createBatchJob(args({ kind: 'aux', jobsUrl: CUSTOM_JOBS, headers: customHeaders }))
        expect(created.error).toBeUndefined()
        await waitUntil(() => first.calls.some(({ url }) => url === poll) ? true : undefined)
        const runningRow = dbRow(dir, created.jobId)
        expect(JSON.parse(String(runningRow.batch_credential)).headers).toEqual({
            'x-my-proxy-option': 'private-proxy-option', 'x-goog-user-project': 'quota-project',
        })
        expect(JSON.parse(String(runningRow.batch_meta))).not.toHaveProperty('quotaProject')
        expect(JSON.parse(String(runningRow.batch_meta)).headersDigest).toMatch(/^[0-9a-f]{64}$/)
        expect(String(runningRow.batch_meta)).not.toMatch(/private-proxy-option|quota-project/)
        expect(JSON.stringify(original.getJob(created.jobId))).not.toMatch(/private-proxy-option|quota-project|private-bearer/)
        original.close()

        const second = google({
            [poll]: () => new Promise<Response>(() => {}),
            [`${poll}/cancel`]: () => json({ id: ID, status: 'cancelled' }),
        })
        const resumed = store(dir, second.fetchImpl)
        await waitUntil(() => second.calls.some(({ url }) => url === poll) ? true : undefined)
        expect(resumed.cancelBatchJob(created.jobId)).toMatchObject({ cancelling: true })
        expect(await terminal(resumed, created.jobId)).toMatchObject({ kind: 'aux', status: 'aborted', targetOrigin: CUSTOM_JOBS })
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, poll, `${poll}/cancel`])
        for (const { url, init } of [...first.calls, ...second.calls]) {
            const headers = new Headers(init?.headers)
            expect(headers.get('x-my-proxy-option')).toBe(url === TOKEN_URL ? null : 'private-proxy-option')
            expect(headers.get('x-goog-user-project')).toBe(url === TOKEN_URL ? null : 'quota-project')
            expect(headers.get('authorization')).toBe(url === TOKEN_URL ? null : 'Bearer private-bearer')
            expect(init?.redirect).toBe('manual')
        }
        expect(dbRow(dir, created.jobId).batch_credential).toBeNull()
        expect(JSON.stringify(resumed.getJob(created.jobId))).not.toMatch(/private-proxy-option|quota-project|private-bearer/)
        expect(String(dbRow(dir, created.jobId).batch_meta)).not.toMatch(/private-proxy-option|quota-project/)
    })

    it('binds custom headers on a claimed main tool continuation and keeps them out of metadata', async () => {
        const dir = saveDir()
        const nextId = 'v1_headerFollowUp'
        let creates = 0
        const headers = { 'X-My-Proxy-Option': 'private-proxy-option', 'x-goog-user-project': 'quota-project' }
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/${nextId}`]: () => json({
                id: nextId, status: 'completed', steps: [toolResult(), answer('continued answer')],
            }),
        })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(mainToolArgs({ headers }))
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id, {
            headers: { 'X-My-Proxy-Option': 'different-proxy-option', 'x-goog-user-project': 'quota-project' },
        }))).toMatchObject({ httpStatus: 409 })
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id, {
            headers: { 'X-My-Proxy-Option': 'private-proxy-option', 'x-goog-user-project': 'other-project' },
        }))).toMatchObject({ httpStatus: 409 })
        expect(JSON.parse(String(dbRow(dir, actionJob.id).batch_meta)).tool.consumed).toBeUndefined()
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(1)
        const next = await jobs.createBatchJob(mainContinueArgs(actionJob.id, { headers }))
        expect(next.error).toBeUndefined()
        const finalJob = await terminal(jobs, next.jobId)
        for (const { url, init } of calls) {
            const sent = new Headers(init?.headers)
            expect(sent.get('x-my-proxy-option')).toBe(url === TOKEN_URL ? null : 'private-proxy-option')
            expect(sent.get('x-goog-user-project')).toBe(url === TOKEN_URL ? null : 'quota-project')
        }
        expect(JSON.stringify(jobs.getJob(finalJob.id))).not.toContain('private-proxy-option')
        for (const id of [actionJob.id, finalJob.id]) {
            expect(String(dbRow(dir, id).batch_meta)).not.toMatch(/private-proxy-option|quota-project/)
            expect(dbRow(dir, id).batch_credential).toBeNull()
        }
    })

    it('resumes a legacy Deferred row that stored x-goog-user-project only in metadata', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await original.createBatchJob(args({ headers: { 'x-goog-user-project': 'quota-project' } }))
        original.close()
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            const row = dbRow(dir, created.jobId)
            const credential = JSON.parse(String(row.batch_credential))
            delete credential.headers
            db.prepare('UPDATE model_jobs SET batch_credential = ? WHERE id = ?').run(JSON.stringify(credential), created.jobId)
            db.prepare('UPDATE model_jobs SET batch_meta = ? WHERE id = ?').run(JSON.stringify({
                ...JSON.parse(String(row.batch_meta)), quotaProject: 'quota-project',
            }), created.jobId)
        } finally { db.close() }
        const second = google({ [GET]: () => new Promise<Response>(() => {}) })
        const resumed = store(dir, second.fetchImpl)
        await waitUntil(() => second.calls.some(({ url }) => url === GET) ? true : undefined)
        for (const { url, init } of second.calls) {
            const sent = new Headers(init?.headers)
            expect(sent.get('x-goog-user-project')).toBe(url === TOKEN_URL ? null : 'quota-project')
        }
    })

    it('continues a legacy tool action that stored only the quota project in metadata', async () => {
        const dir = saveDir()
        const nextId = 'v1_legacyQuotaFollowUp'
        let creates = 0
        const headers = { 'x-goog-user-project': 'quota-project' }
        const { fetchImpl } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/${nextId}`]: () => json({
                id: nextId, status: 'completed', steps: [toolResult(), answer('legacy continued')],
            }),
        })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(toolArgs({ headers }))
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            const meta = JSON.parse(String(dbRow(dir, actionJob.id).batch_meta))
            delete meta.headersDigest
            meta.quotaProject = 'quota-project'
            db.prepare('UPDATE model_jobs SET batch_meta = ? WHERE id = ?').run(JSON.stringify(meta), actionJob.id)
        } finally { db.close() }
        expect(await jobs.createBatchJob(continueArgs(actionJob.id, {
            headers: { 'x-goog-user-project': 'other-project' },
        }))).toMatchObject({ httpStatus: 409 })
        expect(JSON.parse(String(dbRow(dir, actionJob.id).batch_meta)).tool.consumed).toBeUndefined()
        const next = await jobs.createBatchJob(continueArgs(actionJob.id, { headers }))
        expect(next.error).toBeUndefined()
        expect(await terminal(jobs, next.jobId)).toMatchObject({ status: 'done' })
    })

    it('returns only valid explicit function actions, without posting again until the caller submits results', async () => {
        const dir = saveDir()
        const nextId = 'v1_followUp'
        let creates = 0
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [
                user('old'), call('previous_call'), user('new'), answer('private-intermediate'),
                { ...call(), signature: 'private-signature' },
            ] }),
            [`${URL}/${nextId}`]: () => json({
                id: nextId, model: MODEL, status: 'completed', created: '2026-12-29T00:00:00Z',
                input: body().input,
                steps: [user('new'), call(), toolResult(), answer('the final answer')],
            }),
        })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(toolArgs())
        const actionJob = await terminal(jobs, created.jobId)
        expect(actionJob).toMatchObject({ kind: 'aux', status: 'done' })
        expect(jobs.listJobs('unclaimed')).toEqual([])
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
        expect(JSON.parse(calls[1].init?.body as string)).toEqual(toolBody())
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(actionJob.id), 'utf8'))).toEqual({ status: 'requires_action', id: ID, steps: [call()] })
        expect(jobs.claimJob(actionJob.id)).toMatchObject({ success: true, claimed: true })
        expect(fs.existsSync(jobs.journalPath(actionJob.id))).toBe(true)
        expect(dbRow(dir, actionJob.id).batch_credential).toBeNull()
        expect(JSON.stringify(dbRow(dir, actionJob.id))).not.toMatch(/private_call_id|private-call-city|private-tool-description|private-signature|test@example/)
        expect(JSON.stringify(actionJob)).not.toContain(ID)

        const createdFollowup = await jobs.createBatchJob(continueArgs(actionJob.id))
        const final = await terminal(jobs, createdFollowup.jobId)
        expect(final.status).toBe('done')
        const finalJournal = JSON.parse(fs.readFileSync(jobs.journalPath(final.id), 'utf8'))
        expect(finalJournal).toEqual({
            id: nextId, model: MODEL, status: 'completed', created: '2026-12-29T00:00:00Z',
            steps: [answer('the final answer')],
        })
        expect(finalJournal).not.toHaveProperty('input')
        expect(JSON.stringify(finalJournal)).not.toMatch(/prompt-private|old-private-answer|private_call_id|private-tool-result|private-call-city/)
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET, TOKEN_URL, URL, `${URL}/${nextId}`])
        expect(JSON.parse(calls[4].init?.body as string)).toEqual(JSON.parse(JSON.stringify(continueBody())))
        expect(JSON.stringify(dbRow(dir, final.id))).not.toMatch(/private-tool-result|private_call_id/)
        expect(await jobs.createBatchJob(continueArgs(actionJob.id, { generationId: 'replay' }))).toMatchObject({ httpStatus: 409 })
        expect(creates).toBe(2)
    })

    it('requires explicit toolUse and refuses forged, altered, or partially matching continuation requests', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call(), call('private_second_id')] }),
        })
        const jobs = store(dir, fetchImpl)
        const bad: [Record<string, unknown>, string][] = [
            [toolArgs({ toolUse: false }), 'body.tools require explicit'],
            [toolArgs({ body: { ...toolBody(), tools: [] } }), 'body.tools'],
            [toolArgs({ body: { ...toolBody(), tools: [{ ...tools[0], type: 'google_search' }] } }), 'body.tools[0].type'],
            [toolArgs({ body: { ...toolBody(), tools: [tools[0], tools[0]] } }), 'body.tools[1].name'],
            [toolArgs({ body: { ...toolBody(), tools: [{ ...tools[0], parameters: { type: 'array' } }] } }), 'body.tools[0].parameters'],
            [toolArgs({ body: continueBody() }), 'previousJobId'],
        ]
        for (const [request, detail] of bad) {
            expect(await jobs.createBatchJob(request)).toMatchObject({ httpStatus: 400, error: expect.stringContaining(detail) })
        }
        expect(calls).toEqual([])
        const created = await jobs.createBatchJob(toolArgs())
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.claimJob(actionJob.id)).toMatchObject({ success: true, claimed: true })
        const full = continueBody([toolResult(), toolResult('private_second_id')])
        for (const extra of [
            { previousJobId: '12345678-9101-4234-abcd-123456789012', body: full },
            { chatId: 'different', body: full },
            { body: { ...full, previous_interaction_id: 'private_wrong_interaction' } },
            { body: { ...body(), tools: [{ ...tools[0], description: 'changed' }], system_instruction: undefined,
                input: full.input, previous_interaction_id: ID } },
            { body: full, serviceAccountJson: JSON.stringify({ ...JSON.parse(credential), client_email: 'other@example.com' }) },
            { body: continueBody([toolResult('private_wrong_call'), toolResult('private_second_id')]) },
            { body: continueBody() },
        ]) {
            const result = await jobs.createBatchJob(continueArgs(actionJob.id, extra))
            expect(result).toMatchObject({ httpStatus: 409 })
            expect(result.error).not.toMatch(/private|other@example/)
        }
        expect(await jobs.createBatchJob(continueArgs(actionJob.id, { body: continueBody([toolResult(), toolResult()]) })))
            .toMatchObject({ httpStatus: 400, error: expect.stringContaining('body.input[1].call_id') })
        expect(await jobs.createBatchJob(continueArgs(actionJob.id, { body: { ...full, input: [user('private injection')] } })))
            .toMatchObject({ httpStatus: 400, error: expect.stringContaining('body.input[0].content') })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
        expect(JSON.parse(String(dbRow(dir, actionJob.id).batch_meta)).tool.consumed).toBeUndefined()
    })

    it('keeps a tool-enabled main chat on the main guard and rejects a duplicate main job', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({
            [GET]: () => new Promise<Response>(() => {}),
        })
        const jobs = store(dir, fetchImpl)
        const first = await jobs.createBatchJob(mainToolArgs())
        expect(first).toMatchObject({ jobId: expect.any(String) })
        expect(jobs.getJob(first.jobId)).toMatchObject({ kind: 'main', chatId: 'main-chat', generationId: 'main-gen', status: 'running' })
        expect(jobs.listJobs('active').map((job: any) => job.id)).toContain(first.jobId)
        expect(await jobs.createBatchJob(mainToolArgs({ generationId: 'other-gen' }))).toMatchObject({ httpStatus: 409 })
        expect(await jobs.createBatchJob(args({ chatId: 'main-chat', generationId: 'plain-gen' }))).toMatchObject({ httpStatus: 409 })
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(1)
    })

    it('requires an exclusive claim and the shared main identity for tool continuations, and recovers a final main answer', async () => {
        const dir = saveDir()
        const nextId = 'v1_mainFollowUp'
        let creates = 0
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/${nextId}`]: () => json({
                id: nextId, status: 'completed', steps: [call(), toolResult(), answer('the final main answer')],
            }),
        })
        const jobs = store(dir, fetchImpl)
        jobs.registerPendingSend({ chatId: 'main-chat', generationId: 'main-gen' })
        const created = await jobs.createBatchJob(mainToolArgs())
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.listPendingSends()).toEqual([])
        expect(actionJob).toMatchObject({
            kind: 'main', chatId: 'main-chat', generationId: 'main-gen', status: 'done',
            claimed: false, requiresAction: true,
        })
        const listed = jobs.listJobs('unclaimed')
        expect(listed.find((job: any) => job.id === actionJob.id)).toMatchObject({ requiresAction: true })
        expect(JSON.stringify(listed)).not.toMatch(/private_call_id|private-call-city|private-tool-description|v1_shortOpaqueId/)
        expect(jobs.hasPendingChatWork('main-chat')).toBe(false)

        // No claim, wrong chat, or a different main generation cannot continue or bill again.
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id))).toMatchObject({ httpStatus: 409 })
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: false })
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id, { chatId: 'other-chat' }))).toMatchObject({ httpStatus: 409 })
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id, { generationId: 'other-gen' }))).toMatchObject({ httpStatus: 409 })
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(1)

        const submitted = await jobs.createBatchJob(mainContinueArgs(actionJob.id))
        expect(submitted.error).toBeUndefined()
        const finalJob = await terminal(jobs, submitted.jobId)
        expect(finalJob).toMatchObject({
            kind: 'main', chatId: 'main-chat', generationId: 'main-gen', status: 'done',
        })
        expect(finalJob.requiresAction).toBeUndefined()
        const unclaimed = jobs.listJobs('unclaimed')
        expect(unclaimed.map((job: any) => job.id)).toContain(finalJob.id)
        expect(unclaimed.map((job: any) => job.id)).not.toContain(actionJob.id)
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(finalJob.id), 'utf8'))).toEqual({
            id: nextId, status: 'completed', steps: [answer('the final main answer')],
        })

        // Consumed action cannot be replayed for a sibling/final continuation.
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id))).toMatchObject({ httpStatus: 409 })
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(2)
    })

    it('does not recreate a pending-send tombstone for an existing main Deferred generation', async () => {
        const { fetchImpl } = google({ [GET]: () => new Promise<Response>(() => {}) })
        const jobs = store(saveDir(), fetchImpl)
        jobs.registerPendingSend({ chatId: 'main-chat', generationId: 'main-gen' })
        const created = await jobs.createBatchJob(mainToolArgs())
        expect(created.error).toBeUndefined()
        expect(jobs.listPendingSends()).toEqual([])

        // A late register for the same generation must not resurrect the
        // tombstone the main submit cleared.
        expect(jobs.registerPendingSend({ chatId: 'main-chat', generationId: 'main-gen' })).toEqual({ success: true })
        expect(jobs.listPendingSends()).toEqual([])

        // A different generation for the same chat still gets its own tombstone.
        jobs.registerPendingSend({ chatId: 'main-chat', generationId: 'main-gen-next' })
        expect(jobs.listPendingSends()).toMatchObject([
            { chatId: 'main-chat', generationId: 'main-gen-next' },
        ])
    })

    it('rejects a concurrent sibling main continuation before a second provider create', async () => {
        const dir = saveDir()
        const nextId = 'v1_mainSibling'
        let creates = 0
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/${nextId}`]: () => new Promise<Response>(() => {}),
        })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(mainToolArgs())
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        const results = await Promise.all([
            jobs.createBatchJob(mainContinueArgs(actionJob.id)),
            jobs.createBatchJob(mainContinueArgs(actionJob.id)),
        ])
        expect(results.filter((result: any) => result.httpStatus === 409)).toHaveLength(1)
        expect(results.filter((result: any) => result.error === undefined && result.jobId)).toHaveLength(1)
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(2)
    })

    it('honors Stop on a claimed main tool action and rejects its continuation', async () => {
        const { fetchImpl, calls } = google({
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
        })
        const jobs = store(saveDir(), fetchImpl)
        const created = await jobs.createBatchJob(mainToolArgs())
        const actionJob = await terminal(jobs, created.jobId)
        expect(jobs.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        expect(jobs.cancelBatchJob(actionJob.id)).toMatchObject({ success: true })
        expect(jobs.getJob(actionJob.id)).toMatchObject({ batchCancelRequested: true, requiresAction: true })
        expect(await jobs.createBatchJob(mainContinueArgs(actionJob.id))).toMatchObject({ httpStatus: 409 })
        expect(calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(1)
    })

    it('refuses to claim a main tool action canceled between the client GET and POST /claim', async () => {
        const dir = saveDir()
        const { fetchImpl } = google({
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
        })
        const jobs = store(dir, fetchImpl)
        const app = express()
        app.use(express.json())
        jobs.registerRoutes(app, { auth: async (req: express.Request, res: express.Response) => {
            if (req.headers['risu-auth'] === 'test-auth') return true
            res.sendStatus(403)
            return false
        } })
        const server = app.listen(0, '127.0.0.1')
        try {
            await once(server, 'listening')
            const { port } = server.address() as { port: number }
            const endpoint = `http://127.0.0.1:${port}/api/model-jobs`
            const headers = { 'risu-auth': 'test-auth', 'content-type': 'application/json' }
            const create = await fetch(`${endpoint}/batch`, {
                method: 'POST', headers, body: JSON.stringify(mainToolArgs()),
            })
            expect(create.ok).toBe(true)
            const { jobId } = await create.json()
            const actionJob = await terminal(jobs, jobId)
            expect(actionJob).toMatchObject({ status: 'done', requiresAction: true, claimed: false })
            const get = await fetch(`${endpoint}/${jobId}`, { headers })
            expect(await get.json()).toMatchObject({ status: 'done', requiresAction: true, batchCancelRequested: false })

            // Another tab presses Stop after the live observer read the action.
            const cancel = await fetch(`${endpoint}/${jobId}/cancel`, { method: 'POST', headers })
            expect(await cancel.json()).toMatchObject({ success: true })
            expect(jobs.getJob(jobId)).toMatchObject({ batchCancelRequested: true })

            const claim = await fetch(`${endpoint}/${jobId}/claim`, { method: 'POST', headers })
            expect(await claim.json()).toEqual({ success: true, claimed: false })
            expect(jobs.getJob(jobId)).toMatchObject({ claimed: false, batchCancelRequested: true })
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
    })

    it('resumes a main tool chain with its shared identity and claimed action', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await original.createBatchJob(mainToolArgs())
        original.close()

        const nextId = 'v1_mainResumeNext'
        const second = google({
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [URL]: () => json({ id: nextId }),
            [`${URL}/${nextId}`]: () => json({
                id: nextId, status: 'completed', steps: [call(), toolResult(), answer('resumed main final')],
            }),
        })
        const resumed = store(dir, second.fetchImpl)
        const actionJob = await terminal(resumed, created.jobId)
        expect(actionJob).toMatchObject({
            kind: 'main', chatId: 'main-chat', generationId: 'main-gen', status: 'done', requiresAction: true,
        })
        expect(resumed.claimJob(actionJob.id)).toEqual({ success: true, claimed: true })
        const next = await resumed.createBatchJob(mainContinueArgs(actionJob.id))
        expect(next.error).toBeUndefined()
        const finalJob = await terminal(resumed, next.jobId)
        expect(finalJob).toMatchObject({ kind: 'main', chatId: 'main-chat', generationId: 'main-gen', status: 'done' })
        expect(JSON.parse(fs.readFileSync(resumed.journalPath(finalJob.id), 'utf8'))).toEqual({
            id: nextId, status: 'completed', steps: [answer('resumed main final')],
        })
        expect(second.calls.filter(({ url, init }) => url === URL && init?.method === 'POST')).toHaveLength(1)
    })

    it('accepts bounded JSON Schema keywords and draft metadata without evaluating patterns', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({
            [GET]: () => json({ status: 'completed', steps: [answer('ok')] }),
        })
        const jobs = store(dir, fetchImpl)
        const schemaTool = {
            type: 'function', name: 'complex_tool', description: 'd'.repeat(16384),
            parameters: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                $id: 'https://example.invalid/deferred-schema',
                type: 'object',
                properties: {
                    city: { type: 'string', minLength: 1, maxLength: 64, pattern: '((', description: 'bounded' },
                    count: { type: 'integer', minimum: 0, exclusiveMinimum: true, multipleOf: 1 },
                    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4, uniqueItems: true },
                    pair: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }] },
                    legacy: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } },
                        dependencies: { a: ['b'] } },
                },
                patternProperties: { '^x-': { type: 'string' } },
                additionalProperties: false,
                required: ['city'],
                minProperties: 1,
                maxProperties: 4,
                examples: [{ city: 'x' }],
                $comment: 'metadata only',
                readOnly: false,
                default: { city: 'x' },
            },
        }
        const created = await jobs.createBatchJob(mainToolArgs({
            chatId: 'schema-chat', generationId: 'schema-gen', body: { ...toolBody(), tools: [schemaTool] },
        }))
        expect(created.error).toBeUndefined()
        const post = calls.find(({ url, init }) => url === URL && init?.method === 'POST')
        expect(JSON.parse(String(post?.init?.body as string)).tools[0]).toEqual(schemaTool)
        expect(await terminal(jobs, created.jobId)).toMatchObject({ status: 'done' })

        const format = {
            type: 'text', mime_type: 'application/json',
            schema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                properties: { s: { type: 'string', minLength: 1, pattern: '^[a-z]+$' } },
                required: ['s'],
            },
        }
        const formatted = await jobs.createBatchJob(args({
            chatId: 'schema-chat-2', generationId: 'schema-gen-2',
            body: { ...body(), response_format: format }, extractJson: 's',
        }))
        expect(formatted.error).toBeUndefined()
        expect(await jobs.createBatchJob(mainToolArgs({
            chatId: 'schema-chat-3', generationId: 'schema-gen-3',
            body: { ...toolBody(), tools: [{ ...schemaTool, description: 'd'.repeat(16385) }] },
        }))).toMatchObject({ httpStatus: 400, error: expect.stringContaining('description') })
    })

    it.each([
        ['missing interaction id', undefined, [call()]],
        ['mismatched interaction id', 'v1_private_interaction', [call()]],
        ['unknown name', ID, [{ ...call(), name: 'private_name' }]],
        ['invalid id', ID, [call('../private_call')]],
        ['duplicate id', ID, [call(), call()]],
        ['nonobject arguments', ID, [{ ...call(), arguments: 'private_arguments' }]],
        ['unsafe argument keys', ID, [{ ...call(), arguments: JSON.parse('{"__proto__":{"private_args":true}}') }]],
        ['too many calls', ID, Array.from({ length: 33 }, (_, i) => call(`private_call_${i}`))],
        ['oversized arguments', ID, [{ ...call(), arguments: { long: '漢'.repeat(300_000) } }]],
        ['unsupported call type', ID, [{ ...call(), type: 'mcp_server_tool_call' }]],
        ['no calls', ID, [answer('private-no-action')]],
    ])('rejects a provider tool action with %s, without leaking values', async (_label, id, steps) => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({ [GET]: () => json({ id, status: 'requires_action', steps }) })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(toolArgs())
        const job = await terminal(jobs, created.jobId)
        expect(job.status).toBe('failed')
        expect(job.error).not.toContain('private')
        expect(JSON.stringify(dbRow(dir, job.id))).not.toContain('private')
        expect(fs.statSync(jobs.journalPath(job.id)).size).toBe(0)
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
    })

    it('preserves action approval across restart but consumes it before an ambiguous follow-up create', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await original.createBatchJob(toolArgs())
        original.close()

        const second = google({
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [URL]: () => { throw new Error('private lost create response') },
        })
        const resumed = store(dir, second.fetchImpl)
        const actionJob = await terminal(resumed, created.jobId)
        expect(actionJob.status).toBe('done')
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, GET])
        resumed.claimJob(actionJob.id)
        const [a, b] = await Promise.all([
            resumed.createBatchJob(continueArgs(actionJob.id)),
            resumed.createBatchJob(continueArgs(actionJob.id, { generationId: 'racer' })),
        ])
        expect([a.httpStatus, b.httpStatus].sort()).toEqual([409, 502])
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, GET, TOKEN_URL, URL])
        expect(resumed.getJob(actionJob.id)).toMatchObject({ claimed: true, status: 'done' })
        expect(JSON.parse(String(dbRow(dir, actionJob.id).batch_meta)).tool.consumed).toBe(true)
        expect(fs.existsSync(resumed.journalPath(actionJob.id))).toBe(true)
    })

    it('does not surface a prior submitted function call again on an output-only follow-up', async () => {
        const dir = saveDir()
        let creates = 0
        const nextId = 'v1_followUp'
        const { fetchImpl } = google({
            [URL]: () => json({ id: creates++ === 0 ? ID : nextId }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/${nextId}`]: () => json({ id: nextId, status: 'requires_action', steps: [call(), call('private_new_call')] }),
        })
        const jobs = store(dir, fetchImpl)
        const created = await jobs.createBatchJob(toolArgs())
        expect((await terminal(jobs, created.jobId)).status).toBe('done')
        expect(jobs.claimJob(created.jobId)).toMatchObject({ success: true, claimed: true })
        const next = await jobs.createBatchJob(continueArgs(created.jobId))
        const job = await terminal(jobs, next.jobId)
        expect(job.status).toBe('done')
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(job.id), 'utf8'))).toEqual({
            status: 'requires_action', id: nextId, steps: [call('private_new_call')],
        })
    })

    it('rolls back continuation consumption on local insert failure and honors Stop after claiming an action', async () => {
        const dir = saveDir()
        const { fetchImpl, calls } = google({ [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }) })
        const jobs = store(dir, fetchImpl)
        const initial = await jobs.createBatchJob(toolArgs())
        const actionJob = await terminal(jobs, initial.jobId)
        jobs.claimJob(actionJob.id)
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            db.exec(`CREATE TRIGGER fail_test_child BEFORE INSERT ON model_jobs WHEN NEW.generation_id = 'next-turn'
                BEGIN SELECT RAISE(ABORT, 'local write failure'); END`)
        } finally { db.close() }
        expect(await jobs.createBatchJob(continueArgs(actionJob.id))).toMatchObject({ httpStatus: 500 })
        expect(JSON.parse(String(dbRow(dir, actionJob.id).batch_meta)).tool.consumed).toBeUndefined()
        expect(fs.readdirSync(path.join(dir, 'model-jobs'))).toEqual([`${actionJob.id}.journal`])
        expect(jobs.cancelBatchJob(actionJob.id)).toMatchObject({ success: true })
        expect(jobs.getJob(actionJob.id)).toMatchObject({ batchCancelRequested: true })
        expect(await jobs.createBatchJob(continueArgs(actionJob.id, { generationId: 'after-stop' }))).toMatchObject({ httpStatus: 409 })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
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

    it('uses bounded backoff with a 3s initial delay, 5s cap and honors longer Retry-After', () => {
        const adapter = createVertexDeferredAdapter({})
        const times = [undefined, undefined, 35_000, undefined, undefined].map((hint) => adapter.pollDelayMs(hint))
        expect(times).toEqual([3000, 5000, 35_000, 5000, 5000])
    })

    it('matches the fixed Google retry policy and honors a longer Retry-After on create', async () => {
        let attempts = 0
        const { fetchImpl } = google({ [URL]: () => json({ error: 'quota' }, 429, { 'Retry-After': ++attempts === 2 ? '6' : '0' }) })
        const adapter = createVertexDeferredAdapter({ jobsUrl: URL, body: '{}', getToken: async () => 'token', fetchImpl, now: Date.now })
        for (let i = 1; i < 60; i++) {
            const result = await adapter.submit()
            expect(result.retry.delayMs).toBe(i === 2 ? 6000 : 2000)
            expect(result.retry.message).toContain(`${i + 1}/60`)
        }
        await expect(adapter.submit()).rejects.toMatchObject({ status: 429, message: expect.stringContaining('quota') })
        expect(attempts).toBe(60)
    })

    it('replaces a rate-limited interaction in the same job with identical input and the original deadline', async () => {
        const dir = saveDir()
        let attempts = 0
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: ++attempts === 1 ? ID : 'v1_second' }),
            [GET]: () => json({ id: ID, status: 'failed', errors: [{ code: 'too_many_requests' }] }),
            [`${URL}/v1_second`]: () => json({ id: 'v1_second', status: 'completed', steps: [answer('success')] }),
        })
        const jobs = store(dir, fetchImpl, { deferredRetryDelayMs: 50 })
        const { jobId } = await jobs.createBatchJob(args())
        const waiting = await waitUntil(() => {
            const job = jobs.getJob(jobId)
            return job.batchMessage?.includes('retrying') ? job : undefined
        })
        expect(waiting).toMatchObject({ status: 'running', batchState: 'running', batchMessage: expect.stringContaining('2/60') })
        expect(await jobs.createBatchJob(args())).toMatchObject({ httpStatus: 409, jobId })
        const job = await terminal(jobs, jobId)
        expect(job).toMatchObject({ status: 'done', generationId: 'gen', batchDeadlineAt: waiting.batchDeadlineAt,
            batchSubmit: { attempt: 2, success: true }, batchResult: { url: `${URL}/v1_second` } })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET, URL, `${URL}/v1_second`])
        expect(calls[3].init?.body).toBe(calls[1].init?.body)
        expect(JSON.stringify(dbRow(dir, jobId))).not.toContain('private')
        expect(jobs.listJobs('unclaimed')).toHaveLength(1)
    })

    it.each(['submit', 'interaction'])('Stop interrupts a rate-limit wait after %s without another POST', async (phase) => {
        const { fetchImpl, calls } = google({
            [URL]: () => phase === 'submit' ? json({}, 429) : json({ id: ID }),
            [GET]: () => json({ status: 'failed', error: { code: 'too_many_requests' } }),
        })
        const jobs = store(saveDir(), fetchImpl, { deferredRetryDelayMs: 60_000 })
        const { jobId } = await jobs.createBatchJob(args())
        await waitUntil(() => jobs.getJob(jobId).batchMessage?.includes('retrying') || undefined)
        jobs.cancelBatchJob(jobId)
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'aborted', batchCancelRequested: true })
        expect(calls.map(({ url }) => url)).toEqual(phase === 'submit' ? [TOKEN_URL, URL] : [TOKEN_URL, URL, GET])
    })

    it('cancels the replacement interaction when Stop arrives during its create', async () => {
        let resolve!: (response: Response) => void
        let creates = 0
        const { fetchImpl, calls } = google({
            [URL]: () => ++creates === 1 ? json({ id: ID }) : new Promise<Response>((done) => { resolve = done }),
            [GET]: () => json({ status: 'failed', errors: [{ code: 'too_many_requests' }] }),
            [`${URL}/v1_new/cancel`]: () => json({ id: 'v1_new', status: 'cancelled' }),
        })
        const jobs = store(saveDir(), fetchImpl, { deferredRetryDelayMs: 1 })
        const { jobId } = await jobs.createBatchJob(args())
        await waitUntil(() => creates === 2 || undefined)
        jobs.cancelBatchJob(jobId)
        resolve(json({ id: 'v1_new' }))
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'aborted' })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET, URL, `${URL}/v1_new/cancel`])
    })

    it('does not retry past the original Deferred deadline', async () => {
        let now = Date.now()
        const { fetchImpl, calls } = google({ [URL]: () => { now += 25 * 3600_000; return json({}, 429) } })
        const jobs = store(saveDir(), fetchImpl, { now: () => now })
        const { jobId } = await jobs.createBatchJob(args())
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'failed', error: 'Gemini Deferred request timed out' })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL])
    })

    it('never repeats an ambiguous create following an explicit capacity failure', async () => {
        let creates = 0
        const { fetchImpl, calls } = google({ [URL]: () => {
            if (++creates === 1) return json({}, 429)
            throw new Error('private connection failure')
        } })
        const jobs = store(saveDir(), fetchImpl, { deferredRetryDelayMs: 1 })
        const { jobId } = await jobs.createBatchJob(args())
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'failed', error: 'Gemini Deferred network request failed' })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, URL])
    })

    it('retries only the already prepared tool result and never reopens the consumed action', async () => {
        const dir = saveDir()
        const ids = [ID, 'v1_busy', 'v1_ok']
        const { fetchImpl, calls } = google({
            [URL]: () => json({ id: ids.shift() }),
            [GET]: () => json({ id: ID, status: 'requires_action', steps: [call()] }),
            [`${URL}/v1_busy`]: () => json({ status: 'failed', steps: [call(), toolResult()], errors: [{ code: 'too_many_requests' }] }),
            [`${URL}/v1_ok`]: () => json({ status: 'completed', steps: [call(), toolResult(), answer('final')] }),
        })
        const jobs = store(dir, fetchImpl, { deferredRetryDelayMs: 1 })
        const first = await jobs.createBatchJob(mainToolArgs())
        const action = await terminal(jobs, first.jobId)
        expect(jobs.claimJob(action.id).claimed).toBe(true)
        const followup = await jobs.createBatchJob(mainContinueArgs(action.id))
        const result = await terminal(jobs, followup.jobId)
        expect(result).toMatchObject({ status: 'done', generationId: 'main-gen', batchSubmit: { attempt: 2 } })
        expect(await jobs.createBatchJob(mainContinueArgs(action.id))).toMatchObject({ httpStatus: 409 })
        const posts = calls.filter(({ url }) => url === URL).map(({ init }) => init?.body)
        expect(posts).toEqual([JSON.stringify(toolBody()), JSON.stringify(continueBody()), JSON.stringify(continueBody())])
        expect(JSON.parse(fs.readFileSync(jobs.journalPath(result.id), 'utf8')).steps).toEqual([answer('final')])
    })

    it('rejects a replacement that points back to the same failed interaction', async () => {
        const { fetchImpl, calls } = google({ [GET]: () => json({ status: 'failed', errors: [{ code: 'too_many_requests' }] }) })
        const jobs = store(saveDir(), fetchImpl, { deferredRetryDelayMs: 1 })
        const { jobId } = await jobs.createBatchJob(args())
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'failed', error: expect.stringContaining('No valid interaction id') })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET, URL])
    })

    it.each([
        { errors: [{ code: 'too_many_requests' }, { code: 'invalid_request' }] },
        { errors: [{ code: 'too_many_requests' }], steps: [call()] },
        { error: { code: 'too_many_requests' }, steps: [answer('partial')] },
    ])('does not replay mixed failures or turns with new output (%#)', async (failure) => {
        const { fetchImpl, calls } = google({ [GET]: () => json({ status: 'failed', ...failure }) })
        const jobs = store(saveDir(), fetchImpl, { deferredRetryDelayMs: 1 })
        const { jobId } = await jobs.createBatchJob(args())
        expect(await terminal(jobs, jobId)).toMatchObject({ status: 'failed' })
        expect(calls.map(({ url }) => url)).toEqual([TOKEN_URL, URL, GET])
    })

    it('resumes the replacement ID after restart without persisting or replaying the prompt', async () => {
        const dir = saveDir()
        let creates = 0
        const first = google({
            [URL]: () => json({ id: ++creates === 1 ? ID : 'v1_new' }),
            [GET]: () => json({ status: 'failed', errors: [{ code: 'too_many_requests' }] }),
            [`${URL}/v1_new`]: () => new Promise<Response>(() => {}),
        })
        const original = store(dir, first.fetchImpl, { deferredRetryDelayMs: 1 })
        const { jobId } = await original.createBatchJob(args())
        await waitUntil(() => first.calls.some(({ url }) => url === `${URL}/v1_new`) || undefined)
        original.close()
        expect(String(dbRow(dir, jobId).batch_meta)).not.toContain('prompt-private')
        const second = google({ [`${URL}/v1_new`]: () => json({ status: 'failed', errors: [{ code: 'too_many_requests' }] }) })
        const resumed = store(dir, second.fetchImpl)
        expect(await terminal(resumed, jobId)).toMatchObject({ status: 'failed', error: expect.stringContaining('too_many_requests') })
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, `${URL}/v1_new`])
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
        const submitted = await original.createBatchJob(args({
            extractJson: 'answer', body: { ...body(), response_format: { type: 'text', mime_type: 'application/json', schema: { type: 'object' } } },
        }))
        original.close()

        const steps = [answer('{"answer":"recovered answer"}')]
        const second = google({ [GET]: () => json({ id: ID, status: 'completed', steps }) })
        const resumed = store(dir, second.fetchImpl)
        const job = await terminal(resumed, submitted.jobId)
        expect(job).toMatchObject({ status: 'done', claimed: false, extractJson: 'answer' })
        expect(second.calls.map(({ url }) => url)).toEqual([TOKEN_URL, GET])
        expect(JSON.parse(fs.readFileSync(resumed.journalPath(job.id), 'utf8'))).toEqual({ id: ID, status: 'completed', steps })
    })

    it('rejects corrupted persisted Deferred refs, model, target and headers before OAuth on resume', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await Promise.all(['ref', 'target', 'model', 'headers', 'destination']
            .map((chatId) => original.createBatchJob(args({ chatId }))))
        original.close()
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            db.prepare('UPDATE model_jobs SET batch_meta = ? WHERE id = ?').run(JSON.stringify({
                ...JSON.parse(String(dbRow(dir, created[0].jobId).batch_meta)), ref: { interactionId: '..' },
            }), created[0].jobId)
            db.prepare('UPDATE model_jobs SET target_origin = ? WHERE id = ?').run(CUSTOM_JOBS, created[1].jobId)
            db.prepare('UPDATE model_jobs SET model = ? WHERE id = ?').run('models/gemini-4-argon', created[2].jobId)
            const credential = JSON.parse(String(dbRow(dir, created[3].jobId).batch_credential))
            db.prepare('UPDATE model_jobs SET batch_credential = ? WHERE id = ?').run(JSON.stringify({
                ...credential, headers: { 'x-goog-user-project': 'other-project' },
            }), created[3].jobId)
            db.prepare('UPDATE model_jobs SET batch_meta = ?, target_origin = ? WHERE id = ?').run(JSON.stringify({
                ...JSON.parse(String(dbRow(dir, created[4].jobId).batch_meta)), jobsUrl: 'https://other.test',
            }), 'https://other.test', created[4].jobId)
        } finally { db.close() }
        const second = google({})
        const resumed = store(dir, second.fetchImpl)
        expect(second.calls).toEqual([])
        for (const { jobId } of created) {
            expect(resumed.getJob(jobId)).toMatchObject({ status: 'failed', claimed: false })
            expect(resumed.getJob(jobId).error).not.toMatch(/private/)
            expect(dbRow(dir, jobId).batch_credential).toBeNull()
        }
        expect(resumed.getJob(created[3].jobId).error).toContain('headers')
    })

    it('rejects unsafe stored Deferred gateway headers before OAuth on resume', async () => {
        const dir = saveDir()
        const first = google({ [GET]: () => new Promise<Response>(() => {}) })
        const original = store(dir, first.fetchImpl)
        const created = await original.createBatchJob(args())
        original.close()
        const db = new Database(path.join(dir, 'model-jobs.db'))
        try {
            const credential = JSON.parse(String(dbRow(dir, created.jobId).batch_credential))
            db.prepare('UPDATE model_jobs SET batch_credential = ? WHERE id = ?').run(JSON.stringify({
                ...credential, headers: { Authorization: 'private-token' },
            }), created.jobId)
        } finally { db.close() }
        const second = google({})
        const resumed = store(dir, second.fetchImpl)
        expect(resumed.getJob(created.jobId)).toMatchObject({
            status: 'failed', claimed: false, error: expect.stringContaining('headers'),
        })
        expect(resumed.getJob(created.jobId).error).not.toContain('private-token')
        expect(dbRow(dir, created.jobId).batch_credential).toBeNull()
        expect(second.calls).toEqual([])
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

'use strict';

const { createHash } = require('node:crypto');
const {
    BatchRequestError, request, isTransientStatus, parseServiceAccountJson, normalizeUserHeaders,
} = require('./batch-jobs.cjs');

const VERTEX_DEFERRED = 'vertex-gemini-deferred';
const VERTEX_DEFERRED_TIMEOUT_MS = (24 * 60 + 10) * 60_000;
const MAX_BODY_BYTES = 9.75 * 1024 * 1024;
const JOBS_PATH_RE = /\/projects\/([A-Za-z0-9][A-Za-z0-9.:-]*)\/locations\/global\/interactions$/;
const BASE_PATH_RE = /^\/(?:[A-Za-z0-9._~-]+\/)*v1$/;
const INTERACTION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const LOCAL_JOB_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const MAX_TOOLS = 32;
const MAX_TOOL_ROUNDS = 8;
const MAX_ACTION_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 16 * 1024;
const MAX_TOOL_DESCRIPTION = 16384;
const MAX_SCHEMA_PATTERN = 4096;
const MAX_SCHEMA_REF = 2048;
// Same Deferred model allowlist as src/ts/process/request/vertexGeminiDeferred.ts.
const MODELS = new Set([
    'gemini-helium', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon',
    'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite',
    'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
]);
const INLINE_MEDIA = new Map([
    ['image', ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/tiff']],
    ['audio', ['audio/wav', 'audio/mp3', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac', 'audio/mpeg', 'audio/m4a', 'audio/l16', 'audio/opus', 'audio/alaw', 'audio/mulaw']],
    ['video', ['video/mp4', 'video/mpeg', 'video/mpg', 'video/mov', 'video/avi', 'video/x-flv', 'video/webm', 'video/wmv', 'video/3gpp']],
    ['document', ['application/pdf']],
]);
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function check(condition, message) {
    if (!condition) throw new Error(`Gemini Deferred: ${message}`);
}

function fieldPath(parent, name) {
    return /^[A-Za-z_$][A-Za-z0-9_$-]{0,47}$/.test(name) ? `${parent}.${name}` : `${parent}[unsupported field]`;
}

function checkFields(record, keys, parent) {
    check(isRecord(record), `${parent} must be an object`);
    for (const key of Object.keys(record)) check(keys.includes(key), `${fieldPath(parent, key)} is unsupported`);
}

function validInteractionId(id) {
    return typeof id === 'string' && INTERACTION_ID_RE.test(id);
}

function canonicalHttpsUrl(value) {
    if (typeof value !== 'string' || value.length > 2048 || /[\\%?#@\s\x00-\x1f\x7f]/.test(value)) return null;
    try {
        const url = new URL(value);
        // Don't silently normalize escaped separators, dot segments, hosts,
        // default ports or other alternate spellings at the trust boundary.
        return url.protocol === 'https:' && url.href === value && !url.username && !url.password
            && !url.hostname.endsWith('.') && !url.pathname.includes('//') ? url : null;
    } catch {
        return null;
    }
}

function validateDeferredTarget(adapterKind, jobsUrl, model) {
    check(adapterKind === VERTEX_DEFERRED, 'invalid adapter');
    const url = canonicalHttpsUrl(jobsUrl);
    const match = url && JOBS_PATH_RE.exec(url.pathname);
    check(match && !match[1].includes('..') && BASE_PATH_RE.test(url.pathname.slice(0, match.index)),
        'jobsUrl must use a canonical HTTPS global Vertex AI gateway ending in /v1');
    check(MODELS.has(model), 'the selected model does not support Deferred');
}

function validateExtractJson(value, kind) {
    check(value === undefined || (kind === 'main' && typeof value === 'string' && value.trim().length > 0
        && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value)), 'invalid extractJson for a main Deferred job');
}

function validateGenerationConfig(config) {
    const path = 'body.generation_config';
    check(isRecord(config), `${path} must be an object`);
}

function isBase64Data(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BODY_BYTES) return false;
    const startPadding = value.indexOf('=');
    const dataLength = startPadding < 0 ? value.length : startPadding;
    const tail = dataLength % 4;
    const data = startPadding < 0 ? value : value.slice(0, startPadding);
    if (!dataLength || tail === 1 || /[^A-Za-z0-9+/]/.test(data)) return false;
    if (startPadding < 0) return true;
    return (tail === 2 && value.slice(startPadding) === '==') || (tail === 3 && value.slice(startPadding) === '=');
}

function validateInput(input) {
    check(Array.isArray(input) && input.length > 0, 'body.input must contain steps');
    for (const [i, step] of input.entries()) {
        const path = `body.input[${i}]`;
        checkFields(step, ['type', 'content'], path);
        check(step.type === 'user_input' || step.type === 'model_output', `${path}.type is unsupported`);
        check(Array.isArray(step.content) && step.content.length > 0, `${path}.content must contain parts`);
        for (const [j, part] of step.content.entries()) {
            const field = `${path}.content[${j}]`;
            check(isRecord(part), `${field} must be an object`);
            if (part.type === 'text') {
                checkFields(part, ['type', 'text'], field);
                check(typeof part.text === 'string', `${field}.text must be a string`);
                continue;
            }
            const mimeTypes = INLINE_MEDIA.get(part.type);
            check(mimeTypes, `${field}.type is unsupported`);
            check(step.type === 'user_input', `${field}.type: inline media is only supported in user_input`);
            checkFields(part, ['type', 'mime_type', 'data'], field);
            check(mimeTypes.includes(part.mime_type), `${field}.mime_type is unsupported`);
            check(isBase64Data(part.data), `${field}.data must contain inline base64`);
        }
    }
    check(input.at(-1).type === 'user_input', 'the last body.input step must be user_input');
}

// Bounded shape checks for JSON Schema metadata/tool declarations. Google
// still validates model support and interprets the schema. Pattern strings
// are length-checked only and are never compiled; external $refs are refused
// and $schema is metadata only.
function validateSchema(schema, path, depth = 0, tool = false) {
    check(depth <= (tool ? 15 : 40) && isRecord(schema), `${path} must be a JSON Schema object of supported depth`);
    if (depth === 0) {
        check(['type', 'properties', 'items', 'prefixItems', 'enum', 'const', 'anyOf', 'oneOf', 'allOf', '$ref',
            'additionalProperties', 'patternProperties', 'not', 'if', 'contains']
            .some((key) => Object.hasOwn(schema, key)), `${path} must describe an output shape`);
    }
    for (const [key, value] of Object.entries(schema)) {
        const field = fieldPath(path, key);
        let valid;
        switch (key) {
            case 'type': {
                const types = Array.isArray(value) ? value : [value];
                valid = types.length > 0 && types.every((type) => SCHEMA_TYPES.has(type));
                break;
            }
            case 'properties':
            case '$defs':
            case 'definitions':
                check(isRecord(value) && !Object.hasOwn(value, ''), `${field} must be a schema map with nonempty names`);
                for (const child of Object.values(value)) validateSchema(child, `${field}[*]`, depth + 1, tool);
                continue;
            case 'patternProperties':
                check(isRecord(value) && !Object.hasOwn(value, ''), `${field} must be a pattern schema map with nonempty names`);
                for (const [pattern, child] of Object.entries(value)) {
                    check(typeof pattern === 'string' && pattern.length <= MAX_SCHEMA_PATTERN,
                        `invalid ${field} pattern name`);
                    validateSchema(child, `${field}[*]`, depth + 1, tool);
                }
                continue;
            case 'dependentSchemas':
                check(isRecord(value) && !Object.hasOwn(value, ''), `${field} must be a schema map with nonempty names`);
                for (const child of Object.values(value)) validateSchema(child, `${field}[*]`, depth + 1, tool);
                continue;
            case 'items':
                if (Array.isArray(value)) {
                    check(value.length > 0, `${field} must contain schemas`);
                    for (const child of value) validateSchema(child, `${field}[*]`, depth + 1, tool);
                    continue;
                }
                validateSchema(value, field, depth + 1, tool);
                continue;
            case 'additionalProperties':
            case 'contains':
            case 'not':
            case 'if':
            case 'then':
            case 'else':
            case 'propertyNames':
                if (key === 'additionalProperties' && typeof value === 'boolean') continue;
                validateSchema(value, field, depth + 1, tool);
                continue;
            case 'prefixItems':
            case 'anyOf':
            case 'oneOf':
            case 'allOf':
                check(Array.isArray(value) && value.length > 0, `${field} must contain schemas`);
                for (const child of value) validateSchema(child, `${field}[*]`, depth + 1, tool);
                continue;
            case '$schema':
                valid = depth === 0 && typeof value === 'string'
                    && /^https?:\/\/json-schema\.org\/(?:draft-0[467]\/schema|draft\/(?:2019-09|2020-12)\/schema|schema)#?$/.test(value);
                break;
            case '$id':
                valid = depth === 0 && typeof value === 'string' && value.length <= MAX_SCHEMA_REF
                    && !/[\x00-\x1f\x7f]/.test(value);
                break;
            case '$ref':
                valid = typeof value === 'string' && value.length <= MAX_SCHEMA_REF
                    && !/[\x00-\x1f\x7f]/.test(value) && (value === '#' || value.startsWith('#/'));
                break;
            case '$comment':
                valid = typeof value === 'string' && value.length <= MAX_SCHEMA_REF;
                break;
            case 'description':
            case 'title':
            case 'format':
            case 'contentEncoding':
            case 'contentMediaType':
                valid = typeof value === 'string';
                break;
            case 'required':
            case 'propertyOrdering':
                valid = Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
                break;
            case 'dependentRequired':
                valid = isRecord(value) && Object.entries(value).every(([name, list]) =>
                    name.length > 0 && Array.isArray(list)
                    && list.every((item) => typeof item === 'string' && item.length > 0));
                break;
            case 'dependencies':
                check(isRecord(value) && !Object.hasOwn(value, ''), `${field} must be a dependency map with nonempty names`);
                for (const dependency of Object.values(value)) {
                    if (Array.isArray(dependency)) {
                        check(dependency.every((item) => typeof item === 'string' && item.length > 0),
                            `invalid ${field}[*]`);
                    } else {
                        validateSchema(dependency, `${field}[*]`, depth + 1, tool);
                    }
                }
                continue;
            case 'enum':
                valid = Array.isArray(value) && value.length > 0 && value.every((item) => isSafeJson(item));
                break;
            case 'const':
                valid = isSafeJson(value);
                break;
            case 'default':
                valid = isSafeJson(value);
                break;
            case 'examples':
                valid = Array.isArray(value) && value.length <= 256 && value.every((item) => isSafeJson(item));
                break;
            case 'minimum':
            case 'maximum':
                valid = Number.isFinite(value);
                break;
            case 'exclusiveMinimum':
            case 'exclusiveMaximum':
                valid = typeof value === 'boolean' || Number.isFinite(value);
                break;
            case 'multipleOf':
                valid = Number.isFinite(value) && value > 0;
                break;
            case 'minItems':
            case 'maxItems':
            case 'minLength':
            case 'maxLength':
            case 'minProperties':
            case 'maxProperties':
            case 'minContains':
            case 'maxContains':
                valid = Number.isSafeInteger(value) && value >= 0;
                break;
            case 'pattern':
                // Shape/length only; never compile or evaluate the expression.
                valid = typeof value === 'string' && value.length <= MAX_SCHEMA_PATTERN;
                break;
            case 'uniqueItems':
            case 'nullable':
            case 'readOnly':
            case 'writeOnly':
            case 'deprecated':
                valid = typeof value === 'boolean';
                break;
            default:
                throw new Error(`Gemini Deferred: ${field} is unsupported`);
        }
        check(valid, `invalid ${field}`);
    }
}

function isSchemaLiteral(value) {
    return value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

function validateResponseFormat(format) {
    const path = 'body.response_format';
    check(isRecord(format), `${path} must be an object`);
    check(format.type === 'text', `${path}.type must be text`);
    check(format.mime_type === 'application/json', `${path}.mime_type must be application/json`);
    // Native pass-through: extra wrapper keys are preserved and the schema has
    // no keyword/depth allowlist.
    if (Object.hasOwn(format, 'schema')) check(isRecord(format.schema), `${path}.schema must be a JSON Schema object`);
}

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function headerDigest(headers) {
    const ordered = Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return digest(ordered);
}

function legacyHeaderDigest(meta) {
    if (meta?.headersDigest !== undefined) return meta.headersDigest;
    return headerDigest(normalizeUserHeaders(
        meta?.quotaProject !== undefined ? { 'x-goog-user-project': meta.quotaProject } : {}));
}

function isSafeJson(value, depth = 0) {
    if (depth > 24) return false;
    if (isSchemaLiteral(value)) return true;
    if (Array.isArray(value)) return value.every((item) => isSafeJson(item, depth + 1));
    return isRecord(value) && Object.entries(value).every(([key, item]) =>
        !['__proto__', 'constructor', 'prototype'].includes(key) && isSafeJson(item, depth + 1));
}

function validToolState(tool) {
    const isDigest = (value) => typeof value === 'string' && DIGEST_RE.test(value);
    return isRecord(tool) && Array.isArray(tool.names) && tool.names.length > 0 && tool.names.length <= MAX_TOOLS
        && tool.names.every((name) => typeof name === 'string' && TOOL_NAME_RE.test(name)) && new Set(tool.names).size === tool.names.length
        && isDigest(tool.declarations) && isDigest(tool.account)
        && Number.isSafeInteger(tool.round) && tool.round >= 0 && tool.round <= MAX_TOOL_ROUNDS
        && Array.isArray(tool.answered) && tool.answered.length <= tool.round * MAX_TOOLS && tool.answered.every(isDigest);
}

function validateToolRequest(arg, kind, body) {
    if (arg.toolUse !== true) {
        check(arg.toolUse === undefined || arg.toolUse === false, 'toolUse must be a boolean');
        check(body.tools === undefined, 'body.tools require explicit toolUse');
        check(body.previous_interaction_id === undefined && arg.previousJobId === undefined,
            'body.previous_interaction_id requires an explicit tool continuation');
        return {};
    }
    check(kind === 'main' || kind === 'aux', 'toolUse requires a main or auxiliary job');
    check(Array.isArray(body.tools) && body.tools.length > 0 && body.tools.length <= MAX_TOOLS,
        `body.tools must contain 1 to ${MAX_TOOLS} function declarations`);
    const names = new Set();
    for (const [i, declaration] of body.tools.entries()) {
        const path = `body.tools[${i}]`;
        checkFields(declaration, ['type', 'name', 'description', 'parameters'], path);
        check(declaration.type === 'function', `${path}.type must be function`);
        check(typeof declaration.name === 'string' && TOOL_NAME_RE.test(declaration.name) && !names.has(declaration.name),
            `${path}.name is invalid or duplicated`);
        check(declaration.description === undefined || (typeof declaration.description === 'string'
            && declaration.description.length <= MAX_TOOL_DESCRIPTION),
            `${path}.description must be bounded text`);
        check(declaration.parameters?.type === 'object', `${path}.parameters must describe an object`);
        validateSchema(declaration.parameters, `${path}.parameters`, 0, true);
        names.add(declaration.name);
    }
    const tool = { names: [...names], declarations: digest(body.tools), round: 0, answered: [] };
    if (body.previous_interaction_id === undefined && arg.previousJobId === undefined) return { tool };
    check(typeof arg.previousJobId === 'string' && LOCAL_JOB_ID_RE.test(arg.previousJobId), 'invalid previousJobId');
    check(validInteractionId(body.previous_interaction_id), 'invalid body.previous_interaction_id');
    check(body.system_instruction === undefined, 'body.system_instruction is unsupported in tool continuations');
    check(Array.isArray(body.input) && body.input.length > 0 && body.input.length <= MAX_TOOLS,
        `body.input must contain 1 to ${MAX_TOOLS} function results`);
    const callIds = new Set();
    const pairs = [];
    for (const [i, step] of body.input.entries()) {
        const path = `body.input[${i}]`;
        checkFields(step, ['type', 'call_id', 'name', 'result'], path);
        check(step.type === 'function_result', `${path}.type must be function_result`);
        check(validInteractionId(step.call_id) && !callIds.has(step.call_id), `${path}.call_id is invalid or duplicated`);
        check(names.has(step.name), `${path}.name must be declared`);
        check(Array.isArray(step.result) && step.result.length > 0 && step.result.length <= MAX_TOOLS,
            `${path}.result must contain text parts`);
        for (const [j, part] of step.result.entries()) {
            const field = `${path}.result[${j}]`;
            checkFields(part, ['type', 'text'], field);
            check(part.type === 'text' && typeof part.text === 'string', `${field} must be typed text`);
        }
        callIds.add(step.call_id);
        pairs.push([step.call_id, step.name]);
    }
    return { tool, continuation: {
        jobId: arg.previousJobId,
        interactionId: body.previous_interaction_id,
        action: digest(pairs.sort()),
        answered: [...callIds].map(digest),
    } };
}

function bindDeferredContinuation(row, meta, nextMeta, request, chatId, model, kind, generationId) {
    const previous = meta?.tool;
    const next = nextMeta.tool;
    check(row?.kind === kind && (kind === 'main' || kind === 'aux') && row.status === 'done' && row.claimed
        && row.batch_cancel_requested_at == null
        && row.batch_provider === VERTEX_DEFERRED && row.chat_id === chatId && row.model === model
        && row.target_origin === nextMeta.jobsUrl && meta.jobsUrl === nextMeta.jobsUrl
        && legacyHeaderDigest(meta) === nextMeta.headersDigest
        && (kind === 'aux' || (typeof row.generation_id === 'string' && row.generation_id === generationId))
        && meta.ref?.interactionId === request.interactionId && validToolState(previous) && previous.account === next.account
        && previous.declarations === next.declarations && previous.action === request.action && !previous.consumed
        && previous.round < MAX_TOOL_ROUNDS, 'previous tool action is unavailable or does not match this continuation');
    next.round = previous.round + 1;
    next.answered = [...previous.answered, ...request.answered];
    // Internal digests only, never runtime arguments/credentials in metadata.
    return { ...meta, tool: { ...previous, consumed: true } };
}

function validateDeferredPayload(arg, kind) {
    validateDeferredTarget(arg.adapterKind, arg.jobsUrl, arg.model);
    const headers = normalizeUserHeaders(arg.headers);
    validateExtractJson(arg.extractJson, kind);
    const body = arg.body;
    check(isRecord(body), 'body must be an object');
    check(body.toolConfig === undefined, 'body.toolConfig is unsupported');
    check(body.model === arg.model, 'body.model does not match the request');
    check(body.service_tier === 'deferred', 'body.service_tier must be deferred');
    check(body.background === true, 'body.background must be true');
    check(body.store === true, 'body.store must be true');
    check(body.stream === undefined || body.stream === false, 'body.stream must be omitted or false');
    const { tool, continuation } = validateToolRequest(arg, kind, body);
    if (!continuation) validateInput(body.input);
    check(body.system_instruction === undefined || typeof body.system_instruction === 'string', 'body.system_instruction must be text');
    if (body.generation_config !== undefined) validateGenerationConfig(body.generation_config);
    if (body.response_format !== undefined) validateResponseFormat(body.response_format);
    const serialized = JSON.stringify(body);
    check(Buffer.byteLength(serialized, 'utf8') <= MAX_BODY_BYTES, 'request exceeds the 9.75 MiB limit');
    const { clientEmail } = parseServiceAccountJson(arg.serviceAccountJson);
    if (tool) {
        check(clientEmail.length <= 254 && /^[^\s\x00-\x1f\x7f]+@[^\s\x00-\x1f\x7f]+$/.test(clientEmail), 'invalid service account email');
        tool.account = digest(clientEmail);
    }
    return {
        adapterKind: VERTEX_DEFERRED,
        targetOrigin: arg.jobsUrl,
        meta: { jobsUrl: arg.jobsUrl, extractJson: arg.extractJson, tool, headersDigest: headerDigest(headers) },
        credential: { serviceAccountJson: arg.serviceAccountJson, headers },
        submitPayload: { body: serialized },
        continuation,
    };
}

function validateDeferredResume(row, meta, credential) {
    validateDeferredTarget(row.adapter_kind, meta.jobsUrl, row.model);
    check(meta.provider === VERTEX_DEFERRED && meta.jobsUrl === row.target_origin, 'stored endpoint does not match');
    check(validInteractionId(meta.ref?.interactionId), 'invalid stored interaction id');
    validateExtractJson(meta.extractJson, row.kind);
    // New rows keep the exact original header map in the credential; older
    // rows stored only x-goog-user-project in batch_meta as a compatibility
    // fallback. Validate either before any OAuth token is minted.
    const storedHeaders = credential.headers !== undefined
        ? credential.headers
        : (meta.quotaProject !== undefined ? { 'x-goog-user-project': meta.quotaProject } : {});
    const headers = normalizeUserHeaders(storedHeaders);
    if (meta.headersDigest !== undefined) {
        check(meta.headersDigest === headerDigest(headers), 'stored gateway headers do not match');
    }
    if (meta.tool !== undefined) {
        const tool = meta.tool;
        check((row.kind === 'main' || row.kind === 'aux') && validToolState(tool)
            && tool.account === digest(parseServiceAccountJson(credential.serviceAccountJson).clientEmail)
            && tool.action === undefined && tool.consumed === undefined, 'invalid stored tool job metadata');
    }
    return headers;
}

function textParts(value) {
    return Array.isArray(value) ? value.flatMap((part) => isRecord(part) && part.type === 'text'
        && typeof part.text === 'string' ? [{ type: 'text', text: part.text }] : []) : [];
}

function newSteps(payload, answered) {
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    // Stored GETs can echo the whole conversation. Never surface anything
    // before the latest submitted input/result, or a call we already answered.
    const afterInput = steps.findLastIndex((step) => step?.type === 'user_input'
        || (step?.type === 'function_result' && validInteractionId(step.call_id) && answered?.has(digest(step.call_id)))) + 1;
    return steps.slice(afterInput);
}

function functionCalls(steps, answered) {
    return steps.filter((step) => typeof step?.type === 'string' && step.type.endsWith('_call')
        && !(step.type === 'function_call' && validInteractionId(step.id) && answered?.has(digest(step.id))));
}

function toolAction(calls, tool, interactionId) {
    if (!tool || tool.round >= MAX_TOOL_ROUNDS || !calls.length || calls.length > MAX_TOOLS) return;
    const names = new Set(tool.names);
    const ids = new Set();
    const steps = [];
    for (const call of calls) {
        if (call.type !== 'function_call' || !validInteractionId(call.id) || ids.has(call.id) || !names.has(call.name)
            || !isRecord(call.arguments) || !isSafeJson(call.arguments)) return;
        ids.add(call.id);
        steps.push({ type: 'function_call', id: call.id, name: call.name, arguments: call.arguments });
    }
    const body = JSON.stringify({ status: 'requires_action', id: interactionId, steps });
    if (Buffer.byteLength(body, 'utf8') > MAX_ACTION_BYTES) return;
    return { body, action: digest(steps.map((step) => [step.id, step.name]).sort()) };
}

function isGatewayCredential(name, value) {
    const candidate = value.trim();
    // Header-shaped response data is excluded structurally. Only redact
    // credential-like values from free text: ordinary gateway options such
    // as `test` and `1` are common in legitimate answers and timestamps.
    if (candidate.length < 16) return false;
    if (/(?:^|[-_])(?:api[-_]?key|key|auth(?:entication|orization)?|token|secret|password|credentials?|signature)(?:$|[-_])/i.test(name)) return true;
    if (/^(?:Bearer|Basic) [A-Za-z0-9._~+/-]{16,}=*$/i.test(candidate)) return true;
    return /^[a-f\d]{32,}$/i.test(candidate)
        || (/^[A-Za-z0-9_+/=-]{24,}$/.test(candidate)
            && /[A-Z]/.test(candidate) && /[a-z]/.test(candidate) && /\d/.test(candidate));
}

function gatewayRedactor(values) {
    const secrets = [...new Set(values.flatMap((value) => {
        if (!value) return [];
        const trimmed = value.trim();
        return [value, trimmed, JSON.stringify(value).slice(1, -1), JSON.stringify(trimmed).slice(1, -1)].filter(Boolean);
    }))].sort((a, b) => b.length - a.length);
    const pattern = new RegExp([
        // Also drop an echoed Bearer credential from an earlier process/token
        // refresh, even when its exact value is no longer in memory.
        '\\bBearer[ \\t]+[A-Za-z0-9._~+/-]{20,}=*', '\\bya29\\.[A-Za-z0-9._~-]+',
        ...secrets.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    ].join('|'), 'g');
    return (text) => text.replace(pattern, '[REDACTED]');
}

// Keep documented status/model/timestamps/usage and this turn's generated
// output. Never accept arbitrary nested metadata, echoed input, request headers,
// or opaque signatures/tokens into the on-disk response journal.
function journalPayload(payload, steps, redact) {
    const outputParts = (parts) => Array.isArray(parts) ? parts.flatMap((part) => {
        if (!isRecord(part)) return [];
        if (part.type === 'text' && typeof part.text === 'string') return [{ type: 'text', text: redact(part.text) }];
        if (!INLINE_MEDIA.has(part.type) || !INLINE_MEDIA.get(part.type).includes(part.mime_type)) return [];
        const result = { type: part.type, mime_type: part.mime_type };
        if (typeof part.data === 'string') result.data = redact(part.data);
        if (typeof part.uri === 'string') result.uri = redact(part.uri);
        return [result];
    }) : [];
    const output = [];
    let hasAnswer = false;
    for (const step of steps) {
        if (step?.type === 'model_output') {
            if (textParts(step.content).some((part) => part.text.trim())) hasAnswer = true;
            output.push({ type: 'model_output', content: outputParts(step.content) });
        } else if (step?.type === 'thought') {
            output.push({ type: 'thought', summary: outputParts(step.summary) });
        }
    }
    if (!hasAnswer) return undefined;

    const result = { status: payload.status, steps: output };
    for (const key of ['id', 'model', 'object', 'created', 'updated']) {
        if (typeof payload[key] === 'string') result[key] = redact(payload[key]);
    }
    for (const key of ['created', 'updated']) {
        if (Number.isSafeInteger(payload[key]) && payload[key] >= 0) result[key] = payload[key];
    }
    if (isRecord(payload.usage)) {
        result.usage = {};
        for (const key of ['total_input_tokens', 'total_output_tokens', 'total_tokens', 'total_cached_tokens', 'total_thought_tokens',
            'total_tool_use_tokens']) {
            const count = payload.usage[key];
            if (Number.isSafeInteger(count) && count >= 0) result.usage[key] = count;
        }
    }
    return JSON.stringify(result);
}

function retryAfterMs(value, now) {
    if (value == null) return 0;
    const delay = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now();
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

const HTTP_HINTS = {
    400: 'check the model, input media, generation settings, response schema, and whether the project permits API state storage',
    401: 'check the service account credentials',
    403: 'check that the service account has Vertex AI access in this project',
    404: 'the interaction was not found or has expired',
    429: 'Gemini capacity or quota exhausted; retry later',
};

const TERMINAL_HINTS = new Map([
    ['invalid_request', HTTP_HINTS[400]],
    ['authentication', HTTP_HINTS[401]],
    ['permission_denied', HTTP_HINTS[403]],
    ['not_found', HTTP_HINTS[404]],
    ['too_many_requests', HTTP_HINTS[429]],
    ['deadline_exceeded', 'the interaction exceeded its execution deadline'],
]);

const REDACTED_ERROR_FIELDS = new Set([
    'headers', 'requestheaders', 'authorization', 'cookie', 'apikey', 'accesstoken', 'refreshtoken',
    'privatekey', 'password', 'credential', 'credentials', 'request', 'input', 'systeminstruction', 'steps',
]);

// An HTTP 200 interaction can fail with an errors[] array. HTTP errors and
// some gateways use error instead. Persist only the diagnostics, not the interaction.
function providerFailure(payload, redact, httpStatus) {
    const error = Array.isArray(payload?.errors) && payload.errors.length ? payload.errors : payload?.error;
    const code = Array.isArray(error) ? error[0]?.code : error?.code;
    const prefix = httpStatus ? `Gemini Deferred HTTP ${httpStatus}` : 'Gemini Deferred interaction failed';
    const hint = httpStatus ? HTTP_HINTS[httpStatus] : TERMINAL_HINTS.get(code);
    const message = hint ? `${prefix}: ${hint}` : prefix;
    if (error == null) return httpStatus ? message : `${message}: Vertex returned no error details`;
    if (!isSafeJson(error)) return `${message}: unsupported provider error structure`;
    const detail = redact(JSON.stringify(error, (key, value) =>
        REDACTED_ERROR_FIELDS.has(key.replace(/[-_]/g, '').toLowerCase()) ? '[REDACTED]' : value));
    if (detail.length > MAX_ERROR_CHARS) return `${message}: ${detail.slice(0, MAX_ERROR_CHARS)}… [truncated]`;
    return `${message}: ${detail}`;
}

function createVertexDeferredAdapter({ jobsUrl, headers, body, tool, previousInteractionId, fetchImpl, now, getToken, invalidate,
    initialPollMs = 3000, retryDelayMs = 2000, maxAttempts = 60 }) {
    let nextPollMs = initialPollMs;
    let attempts = 0;
    const interactionIds = new Set(previousInteractionId ? [previousInteractionId] : []);
    const answered = tool && new Set(tool.answered);
    // Mirror the Google preset retry policy (including the initial POST). A
    // resumed job has its interaction ID but deliberately no saved prompt.
    function rateLimitRetry(retryAfter) {
        if (body === undefined || attempts >= maxAttempts) return undefined;
        return {
            delayMs: Math.max(retryDelayMs, retryAfter),
            message: `Gemini Deferred: rate limited, retrying (attempt ${attempts + 1}/${maxAttempts})`,
        };
    }

    // Caller headers for the configured gateway only (validated by the job
    // layer). Never forwarded to the OAuth token exchange.
    const customHeaders = isRecord(headers) ? headers : {};
    const headerSecrets = Object.entries(customHeaders).filter(([name, value]) => isGatewayCredential(name, value))
        .map(([, value]) => value);
    const recentTokens = [];
    let redact = gatewayRedactor(headerSecrets);

    async function call(url, method, signal, body, cancel = false) {
        let token;
        try {
            token = await getToken(signal);
        } catch (error) {
            const status = error?.status;
            const hint = status >= 300 && status < 400 ? ': redirect rejected'
                : [400, 401, 403].includes(status) ? ': check the service account key and server clock'
                    : status === 429 ? `: ${HTTP_HINTS[429]}` : '';
            throw new BatchRequestError(`Gemini Deferred OAuth request failed${status ? ` (HTTP ${status})` : ''}${hint}`, {
                status, transient: error?.transient,
            });
        }
        // Keep a bounded in-memory history across refreshes; a gateway may
        // echo a previous request rather than the final poll's Authorization.
        if (!recentTokens.includes(token)) {
            recentTokens.push(token);
            if (recentTokens.length > 64) recentTokens.shift();
            redact = gatewayRedactor([...headerSecrets, ...recentTokens.flatMap((value) => [value, `Bearer ${value}`])]);
        }
        let result;
        const startedAt = now();
        try {
            result = await request(fetchImpl, url, {
                method, signal, body, redirect: 'manual',
                headers: {
                    ...customHeaders,
                    Authorization: `Bearer ${token}`,
                    ...(method === 'POST' && { 'Content-Type': 'application/json; charset=utf-8' }),
                },
            });
        } catch {
            // Do not persist errors from user-supplied fetch wrappers or raw
            // provider bodies, which can echo request or credential data.
            throw new BatchRequestError('Gemini Deferred network request failed', { transient: true });
        }
        const { response, text } = result;
        const { status } = response;
        // The provider controls the id portion of the URL.
        const logUrl = tool ? jobsUrl : jobsUrl + redact(url.slice(jobsUrl.length));
        const log = { url: logUrl, method, status, startedAt, durationMs: Math.max(0, now() - startedAt) };
        const retryAfter = retryAfterMs(response.headers.get('retry-after'), now);
        if (response.redirected || (status >= 300 && status < 400)) {
            throw new BatchRequestError(`Gemini Deferred HTTP ${status}: redirect rejected`, { status, log });
        }
        if (cancel && status === 409) return { log };
        let payload;
        try {
            payload = JSON.parse(text);
        } catch { /* Non-JSON failures still have an HTTP status; cancel may return no body. */ }
        if (!response.ok) {
            if (status === 401) invalidate();
            const message = providerFailure(payload, redact, status);
            // Only a definitive rejection of the create is safe to resend.
            // GET 429s still retry the same poll, never the submission.
            if (status === 429 && method === 'POST' && !cancel && payload?.id == null) {
                const retry = rateLimitRetry(retryAfter);
                if (retry) return { log: { ...log, error: message }, retry };
            }
            const error = new BatchRequestError(message, {
                status, transient: status === 401 || isTransientStatus(status), log,
            });
            error.retryAfterMs = retryAfter;
            throw error;
        }
        if (!isRecord(payload)) {
            if (cancel) return { log };
            throw new BatchRequestError('Invalid Gemini Deferred response', { status, log });
        }
        return { payload, log, retryAfter };
    }

    return {
        provider: VERTEX_DEFERRED,
        timeoutMessage: 'Gemini Deferred request timed out',

        pollDelayMs(retryAfter = 0) {
            const delay = Math.max(nextPollMs, retryAfter);
            nextPollMs = Math.min(5_000, nextPollMs * 2);
            return delay;
        },

        async submit(signal) {
            if (body === undefined) throw new BatchRequestError('No Gemini Deferred submit payload');
            // Keep only this turn's already validated wire body in memory. A
            // retry must not re-run hooks or execute a previous tool again.
            attempts++;
            const { payload, log, retry } = await call(jobsUrl, 'POST', signal, body);
            if (attempts > 1) log.attempt = attempts;
            if (retry) return { retry, log };
            if (!validInteractionId(payload.id) || interactionIds.has(payload.id) || redact(payload.id) !== payload.id) {
                throw new BatchRequestError('No valid interaction id returned from Gemini Deferred', { log });
            }
            interactionIds.add(payload.id);
            nextPollMs = initialPollMs;
            return { ref: { interactionId: payload.id }, log };
        },

        async poll(ref, signal) {
            const { payload, log, retryAfter } = await call(`${jobsUrl}/${ref.interactionId}`, 'GET', signal);
            if (payload.id !== undefined && payload.id !== ref.interactionId) {
                return { kind: 'failed', message: 'Gemini Deferred returned a mismatched interaction id', log };
            }
            switch (payload.status) {
                case 'queued':
                    return { kind: 'queued', log, retryAfter };
                case 'in_progress':
                    return { kind: 'running', log, retryAfter };
                case 'completed':
                case 'incomplete':
                case 'requires_continuation': {
                    const steps = newSteps(payload, answered);
                    if (functionCalls(steps, answered).length) {
                        return { kind: 'failed', message: 'Gemini Deferred returned an unexpected tool action', log };
                    }
                    const body = journalPayload(payload, steps, redact);
                    return body === undefined
                        ? { kind: 'failed', message: 'Gemini Deferred response contained no answer text', log }
                        : { kind: 'succeeded', payload: { body, log }, log };
                }
                case 'cancelled':
                    return { kind: 'canceled', log };
                case 'requires_action': {
                    if (!tool) return { kind: 'failed', message: 'Gemini Deferred requires an unsupported tool action', log };
                    const calls = functionCalls(newSteps(payload, answered), answered);
                    const result = payload.id === ref.interactionId && toolAction(calls, tool, ref.interactionId);
                    return result ? { kind: 'succeeded', payload: { ...result, log }, log }
                        : { kind: 'failed', message: 'Gemini Deferred returned an invalid or unsupported tool action', log };
                }
                case 'failed': {
                    const errors = Array.isArray(payload.errors) ? payload.errors : [];
                    const causes = payload.error == null ? errors : [...errors, payload.error];
                    const limited = causes.length > 0 && causes.every((e) => e?.code === 'too_many_requests')
                        && newSteps(payload, answered).length === 0;
                    const retry = limited ? rateLimitRetry(retryAfter) : undefined;
                    return { kind: 'failed', message: providerFailure(payload, redact), log, retry };
                }
                default:
                    return { kind: 'failed', message: 'Invalid Gemini Deferred interaction status', log };
            }
        },

        async readResult(_ref, result) {
            return { kind: 'success', ...result };
        },

        async cancel(ref, signal) {
            const { payload, log } = await call(`${jobsUrl}/${ref.interactionId}/cancel`, 'POST', signal, '', true);
            if (payload?.status === 'cancelled' && (payload.id === undefined || payload.id === ref.interactionId)) {
                return { kind: 'canceled', log };
            }
        },
    };
}

module.exports = {
    VERTEX_DEFERRED,
    VERTEX_DEFERRED_TIMEOUT_MS,
    validateDeferredPayload,
    validateDeferredResume,
    bindDeferredContinuation,
    createVertexDeferredAdapter,
};

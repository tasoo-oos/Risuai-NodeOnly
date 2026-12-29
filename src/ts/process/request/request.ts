import { Ollama } from 'ollama/dist/browser.mjs';
import { language } from "../../../lang";
import { notifyInfo } from 'src/ts/alert';
import { globalFetch, fetchNative } from "../../globalApi.svelte";
import { getModelInfo, LLMFlags, LLMFormat, type LLMModel } from "../../model/modellist";
import { risuChatParser, risuEscape, risuUnescape } from "../../parser/parser.svelte";
import { pluginProcess, pluginV2, type PluginV2ProviderResult } from "../../plugins/plugins.svelte";
import { getCurrentCharacter, getCurrentChat, getDatabase, type character, type MessageGenerationInfo } from "../../storage/database.svelte";
import { tokenizeNum, encodeWithTokenizer } from "../../tokenizer";
import { v4 as uuidv4 } from "uuid";
import { simplifySchema, sleep } from "../../util";
import type { OpenAIChat } from "../index.svelte";
import { getTools, callTool, encodeToolCall, decodeToolCall } from "../mcp/mcp";
import type { MCPTool, RPCToolCallContent } from "../mcp/mcplib";
import { NovelAIBadWordIds, stringlizeNAIChat } from "../models/nai";
import { OobaParams } from "../prompt";
import { getStopStrings, stringlizeAINChat, unstringlizeAIN, unstringlizeChat } from "../stringlize";
import { applyChatTemplate } from "../templates/chatTemplate";
import { runTransformers } from "../transformers";
import { runTrigger } from "../triggers";
import { requestClaude } from './anthropic';
import { requestGoogleCloudVertex } from './google';
import { requestOpenAI, requestOpenAILegacyInstruct, requestOpenAIResponseAPI } from "./openAI/requests";
import { applyParameters, collectStreamingReply, type ModelModeExtended } from './shared';
import {
    sendChatRequest, streamChatRequest, previewChatRequest,
    sendAnthropicChatRequest, streamAnthropicChatRequest, previewAnthropicChatRequest,
    prepareAnthropicChatRequest,
    sendGoogleChatRequest, streamGoogleChatRequest, previewGoogleChatRequest, prepareGoogleChatRequest,
    runToolLoop,
    ModelPresetAdapterError,
    type AdapterCacheContext,
    type GeminiPreparedRequest,
    type AdapterChatMessage, type AdapterChatOptions, type AdapterChatResponse,
    type AdapterChatStreamDelta, type AdapterCredential,
    type AdapterToolCall, type AdapterToolDef, type AdapterUsage,
    type AdapterPreparedRequest,
} from "src/ts/preset/adapter";
import { formatReasoningParts } from "src/ts/preset/adapter/reasoning";
import { prepareGoogleChatRequestForDeferred } from 'src/ts/preset/adapter/googleGemini';
import { parseServiceAccountJson } from 'src/ts/preset/adapter/googleServiceAccount/serviceAccount';
import { isNodeServer } from 'src/ts/platform';
import { TOOL_CAPABLE_ADAPTER_KINDS, type AdapterKind, type ModelPreset } from "src/ts/preset/types";
import { resolveWireModelId } from "src/ts/preset/adapter/wireInvariants";
import { pumpPresetStream } from "./presetStreamPump";
import { interceptPresetBody, withPresetInterceptors } from "./bodyInterceptors";
import { bodyIntercepterStore } from "../../stores.svelte";
import {
    makeJobFetch, ModelJobBusyError, ModelJobConnectionLostError, DeferredMisrouteError,
    hasDeferredSharedRequestHeader,
} from "./jobFetch";
import { isGoogleRateLimitRetryTarget, withRateLimitRetry } from "./rateLimitRetry";
import { toLogSource, toRequestKind } from "./logSource";
import { resolveChatModelBinding, resolveClassicFallbackModels, classicModelIdFor, buildModelPresetCredential, applyPromptPresetParams, presetSupportsVision, presetAnthropicCacheTtl } from "./modelPresetBinding";
import { expandAdapterMessages, toAdapterMessage, toolResponseText } from "./modelPresetMessages";
import { convertInterfaceToSchema, extractJSON } from '../templates/jsonSchema';
import { additionalParamsBodyOperations, buildUnauthenticatedRequest, pickCustomRequestHeaders, redactHeaderValues } from 'src/ts/preset/adapter/buildRequest';
import { vertexBatchEndpointFromChatUrl } from 'src/ts/preset/adapter/vertexEndpoint';
import { isLocalNetworkUrl } from "src/ts/network/localNetwork";
import { createRequestLogScope, recordRequestLog, stripInlineMedia, type RequestLogRoute, type RequestLogSource, type RequestLogUsage } from "src/ts/requestLog";
import {
    startStatus, appendText, endStatus, setStatusTokenCounter, addBadge, clearStatus, markPhase,
    type RequestKind, type EndStatusUsage,
} from "src/ts/status/requestStatus";
import type { ProviderBatchJob, ProviderJobResult, ProviderRequestJob } from './providerJob';
import { decorateJob, resolveRequestJob } from './providerJob';
import { DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS, anthropicBatchBaseUrl, anthropicBatchSubmitBody, previewAnthropicBatchRequest, submitAnthropicBatchJob } from './anthropicBatchJob';
import { createBatchRequestLogger, emitBatchRequestLog, type BatchRequestLog } from './batchRequestLog';
import {
    DEFAULT_VERTEX_BATCH_TIMEOUT_MS, createVertexBatchAuthHeaders, previewVertexGeminiBatchRequest,
    resolveVertexGeminiBatchTarget, submitVertexGeminiBatchJob,
    type VertexBatchAuthHeaders, type VertexGeminiBatchTarget,
} from './vertexGeminiBatchJob';
import { ServerBatchJob, createServerBatchJob, type ServerBatchSubmitLog } from './serverBatchJob';
import { chatGenKey, markBatchWait } from 'src/ts/process/generationState';
import { BATCH_STATUS_ABANDON_GRACE_MS, wrapBatchStatusJob } from './batchStatusJob';
import { combineSignals, createPresetBatchToolLoopJob } from './presetBatchToolLoop';
import { asyncRequestStatusText, deferredPartialWarning } from './requestStatusText';
import { ANTHROPIC_BATCH_SERVICE_TIER, isAnthropicBatchProvider } from 'src/ts/preset/registry/anthropicBatchTier';
import {
    isVertexBatchHeaderValue, isVertexGeminiBatchProvider, presetMaySelectVertexBatch, presetSelectsVertexDeferred, readVertexBatchOutputUri,
} from 'src/ts/preset/registry/vertexBatchTier';
import {
    deferredInspectableBody, deferredParameterEdits, deferredToolDefinitions, deferredToolResultBody,
    parseDeferredToolAction, toDeferredAdapterMessage, toVertexDeferredRequest,
    VERTEX_DEFERRED_TIMEOUT_MS, VERTEX_GEMINI_DEFERRED,
} from './vertexGeminiDeferred';

// Old approvals were produced by the shared modal and may not identify the
// destination the user saw. Require one fresh approval per base.
const VERTEX_CUSTOM_BASE_STORAGE_KEY = 'risu.vertexCustomBases.v2'
const OFFICIAL_VERTEX_HOST = /^(?:aiplatform|[a-z0-9-]+-aiplatform)\.googleapis\.com$/

function canonicalVertexBase(base: string): string {
    try {
        const url = new URL(base)
        return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`
    } catch {
        return base
    }
}

function isOfficialVertexBase(base: string): boolean {
    try {
        const url = new URL(base)
        return url.protocol === 'https:' && url.port === '' && OFFICIAL_VERTEX_HOST.test(url.hostname)
            && (url.pathname === '/v1' || url.pathname === '/v1beta1') && url.search === '' && url.hash === ''
    } catch {
        return false
    }
}

function readConfirmedVertexBases(): string[] {
    try {
        const raw = globalThis.localStorage?.getItem(VERTEX_CUSTOM_BASE_STORAGE_KEY)
        if (!raw) return []
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
    } catch {
        return []
    }
}

function rememberConfirmedVertexBase(base: string): void {
    try {
        const known = readConfirmedVertexBases()
        if (!known.includes(base)) known.push(base)
        globalThis.localStorage?.setItem(VERTEX_CUSTOM_BASE_STORAGE_KEY, JSON.stringify(known))
    } catch {
        // A disabled/private localStorage just means the user confirms again.
    }
}

/**
 * A custom HTTPS base receives the Google service-account credential and the
 * whole request. Confirm it once per canonical base on this device (never via
 * the imported preset); official Vertex bases need no prompt. Previews never
 * call this.
 */
export async function confirmCustomVertexEndpoint(base: string): Promise<boolean> {
    const canonical = canonicalVertexBase(base)
    if (isOfficialVertexBase(canonical)) return true
    if (readConfirmedVertexBases().includes(canonical)) return true
    // A synchronous, dedicated prompt binds the answer to this dialog and URL.
    // The app-wide alert store's untagged `yes` can satisfy other pending prompts.
    try {
        if (typeof window === 'undefined' || window.confirm(language.customVertexEndpointConfirm.replace('{url}', () => canonical)) !== true) return false
    } catch { return false }
    rememberConfirmedVertexBase(canonical)
    return true
}

export type ToolCall = {
    name: string;
    arguments: string;
}

interface requestDataArgument{
    formated: OpenAIChat[]
    bias: {[key:number]:number}
    biasString?: [string,number][]
    currentChar?: character
    temperature?: number
    maxTokens?:number
    PresensePenalty?: number
    frequencyPenalty?: number,
    useStreaming?:boolean
    isGroupChat?:boolean
    useEmotion?:boolean
    continue?:boolean
    chatId?:string
    // The REAL chat id (chat.id) of the chat being generated. Distinct from
    // `chatId` above, which is the per-request generationId (historical name;
    // see generation-state-keying.md §1-bis). Absent for aux requests
    // (translate/memory/emotion) — only main chat sends supply it.
    realChatId?:string
    noMultiGen?:boolean
    schema?:string
    extractJson?:string
    imageResponse?:boolean
    previewBody?:boolean
    staticModel?: string
    escape?:boolean
    tools?: MCPTool[]
    rememberToolUsage?: boolean
    forceStreaming?: boolean
    blockPlugins?: boolean
    forceLocalNetwork?: boolean
    /** Live message metadata persisted with a durable model job so a recovered
     *  message has the same model and token details as the normal write path. */
    generationInfo?: MessageGenerationInfo
    // Set when this request originates from a module's own LLM call (module
    // Lua/Python script or module trigger). Lets resolveChatModelBinding route
    // it to the ModelPreset bound to that module (db.moduleModelBindings).
    // Absent for character-owned scripts and normal chat sends.
    moduleId?: string
}

export interface RequestDataArgumentExtended extends requestDataArgument{
    aiModel?:string
    multiGen?:boolean
    abortSignal?:AbortSignal
    modelInfo?:LLMModel
    customURL?:string
    mode?:ModelModeExtended
    key?:string
    additionalOutput?:string
    saveSignatures?:boolean
    /** Overrides the request log's `source` tag. Used by the preset editor's
     *  test request so trial sends don't count as chat usage. */
    logSource?:RequestLogSource
}

export type requestDataResponse = {
    finishReason?: string
    type: 'success'|'fail'
    result: string
    noRetry?: boolean,
    // Set when a ModelPreset request actually executed tools. The outer
    // requestChatData loop must not re-run such a response (banned-charset /
    // blank-response retries), or side-effecting tools would fire twice.
    toolExecuted?: boolean,
    special?: {
        emotion?: string
    },
    failByServerError?: boolean
    model?: string
    modelLabel?: string
}|{
    type: "streaming",
    result: ReadableStream<StreamResponseChunk>,
    special?: {
        emotion?: string
    }
    model?: string
    modelLabel?: string
}|{
    type: "job",
    job: ProviderRequestJob,
    /** A provider job has no synchronous result; resolve the job first. */
    result?: never,
    special?: {
        emotion?: string
    }
    model?: string
    modelLabel?: string
}|{
    type: "multiline",
    result: ['user'|'char',string][],
    special?: {
        emotion?: string
    }
    model?: string
    modelLabel?: string
}

export interface StreamResponseChunk{[key:string]:string}

function mapProviderJobResult(
    job: ProviderRequestJob,
    mapSuccess: (text: string) => Promise<string>,
): ProviderRequestJob {
    return decorateJob(job, {
        wait: async (options) => {
            const result = await job.wait({ ...options, deferSuccessStatus: true })
            if (result.type !== 'success') return result
            let mapped: ProviderJobResult
            try {
                mapped = { ...result, result: await mapSuccess(result.result) }
            } catch (e) {
                mapped = { type: 'fail' as const, result: e instanceof Error ? e.message : String(e) }
            }
            // A Stop that lands while the after-replacers run wins: the send
            // pipeline discards the answer, so the toast must end canceled.
            if (options?.signal?.aborted) mapped = { type: 'canceled', result: 'Aborted' }
            job.finishMappedResult?.(mapped)
            return mapped
        },
    })
}

// Lives in providerJob.ts so modules whose tests mock this file still get the
// real implementation; re-exported for existing callers.
export { resolveRequestJob }

export async function requestChatData(arg:requestDataArgument, model:ModelModeExtended, abortSignal:AbortSignal=null):Promise<requestDataResponse> {
    const db = getDatabase()
    // Classic fallback ids only; a ModelPreset-bound request gets none (they
    // would bypass the binding and hit a classic model).
    const fallBackModels:string[] = resolveClassicFallbackModels(getCurrentChat(), model, arg.moduleId)
    const tools = arg.tools ?? (await getTools())
    fallBackModels.push('')
    let da:requestDataResponse

    if(arg.escape){
        arg.useStreaming = false
        console.warn('Escape is enabled, disabling streaming')
    }

    const originalFormated = safeStructuredClone(arg.formated).map(m => {
        m.content = risuUnescape(m.content)
        return m
    })

    for(let fallbackIndex=0;fallbackIndex<fallBackModels.length;fallbackIndex++){
        let trys = 0

        if(fallbackIndex !== 0 && !fallBackModels[fallbackIndex]){
            continue
        }

        while(true){
            
            if(abortSignal?.aborted){
                return {
                    type: 'fail',
                    result: 'Aborted'
                }
            }
    
            // Replacers and triggers can mutate even nested message fields.
            // Every retry and fallback must start from the unmodified prompt.
            arg.formated = safeStructuredClone(originalFormated)
            if(pluginV2.replacerbeforeRequest.size > 0){
                for(const replacer of pluginV2.replacerbeforeRequest){
                    arg.formated = await replacer(arg.formated, model)
                }
            }
            
            try{
                const currentChar = getCurrentCharacter()
                if(currentChar){
                    const perf = performance.now()
                    const d = await runTrigger(currentChar, 'request', {
                        chat: getCurrentChat(),
                        displayMode: true,
                        displayData: JSON.stringify(arg.formated)
                    })
        
                    if(d){
                        const got = JSON.parse(d.displayData)
                        if(!got || !Array.isArray(got)){
                            throw new Error('Invalid return')
                        }
                        arg.formated = got
                        console.log('Trigger time', performance.now() - perf)
                    }
                }
            }
            catch(e){
                console.error(e)
            }
            
    
            da = await requestChatDataMain({
                ...arg,
                staticModel: fallBackModels[fallbackIndex],
                tools: tools,
            }, model, abortSignal)

            if(da.type === 'job'){
                return {
                    ...da,
                    // The job's answer is already paid for (and a server
                    // batch is claimed once read), so a throwing
                    // after-replacer is skipped instead of turning it into a
                    // failure, as on the tool-executed path below.
                    job: mapProviderJobResult(da.job, async (text) => {
                        if(arg.escape) text = risuEscape(text)
                        for(const replacer of pluginV2.replacerafterRequest){
                            try { text = await replacer(text, model) }
                            catch(e){ console.error('[ModelPreset] after-replacer failed', e) }
                        }
                        return text
                    }),
                    model: fallBackModels[fallbackIndex] || da.model
                }
            }

            // A ModelPreset response that already executed tools must be returned
            // as-is and NEVER re-run: the side effects (possibly writes) are done.
            // This guard runs BEFORE the abort check and the success-path retries
            // (banned charset / blank fallback) — otherwise a follow-up abort or a
            // ban/blank hit would discard the result and the outer loop would
            // replay the prompt, double-executing tools. after-replacers still run
            // (transform only), but in a try/catch so a throwing plugin can't lose
            // the side-effect record either.
            if(da.type === 'success' && (da.toolExecuted || da.noRetry)){
                if (!da.toolExecuted && abortSignal?.aborted) return { type: 'fail', result: 'Aborted', noRetry: true }
                if(arg.escape) da.result = risuEscape(da.result)
                for(const replacer of pluginV2.replacerafterRequest){
                    try { da.result = await replacer(da.result, model) }
                    catch(e){ console.error('[ModelPreset] after-replacer failed', e) }
                }
                return {
                    ...da,
                    model: fallBackModels[fallbackIndex] || da.model
                }
            }

            if(abortSignal?.aborted){
                return {
                    type: 'fail',
                    result: 'Aborted'
                }
            }

            if(da.type === 'success' && arg.escape){
                da.result = risuEscape(da.result)
            }

            if(da.type === 'success' && pluginV2.replacerafterRequest.size > 0){
                for(const replacer of pluginV2.replacerafterRequest){
                    da.result = await replacer(da.result, model)
                }
            }

            if(da.type === 'success' && db.banCharacterset?.length > 0){
                let failed = false
                for(const set of db.banCharacterset){
                    console.log(set)
                    const checkRegex = new RegExp(`\\p{Script=${set}}`, 'gu')
    
                    if(checkRegex.test(da.result)){
                        trys += 1
                        failed = true
                        break
                    }
                }
    
                if(failed){
                    continue
                }
            }
    
            if(da.type === 'success' && fallbackIndex !== fallBackModels.length-1 && db.fallbackWhenBlankResponse){
                if(da.result.trim() === ''){
                    break
                }
            }
    
            if(da.type !== 'fail' || da.noRetry){
                return {
                    ...da,
                    // fallBackModels[fallbackIndex] is '' for the primary (non-fallback)
                    // attempt; keep the dispatcher's own model label (e.g. a ModelPreset
                    // name) instead of clobbering it with the empty sentinel.
                    model: fallBackModels[fallbackIndex] || da.model
                }
            }
    
            if(da.failByServerError){
                await sleep(1000)
                if(db.antiServerOverloads){
                    trys -= 0.5 // reduce trys by 0.5, so that it will retry twice as much
                }
            }
            
            trys += 1
            if(trys > db.requestRetrys){
                const isPluginModel = da.model === 'custom' || da.model?.startsWith('pluginmodel:::')
                if(fallbackIndex === fallBackModels.length-1 || isPluginModel){
                    return da
                }
                break
            }
        }   
    }


    return da ?? {
        type: 'fail',
        result: "All models failed"
    }
}

export function reformater(formated:OpenAIChat[],modelInfo:LLMModel|LLMFlags[]){

    const flags = Array.isArray(modelInfo) ? modelInfo : modelInfo.flags
    
    const db = getDatabase()
    let systemPrompt:OpenAIChat|null = null

    if(!flags.includes(LLMFlags.hasFullSystemPrompt)){
        if(flags.includes(LLMFlags.hasFirstSystemPrompt)){
            while(formated.length > 0 && formated[0].role === 'system'){
                if(systemPrompt){
                    systemPrompt.content += '\n\n' + formated[0].content
                }
                else{
                    systemPrompt = formated[0]
                }
                formated = formated.slice(1)
            }
        }

        for(let i=0;i<formated.length;i++){
            if(formated[i].role === 'system'){
                formated[i].content = db.systemContentReplacement ? db.systemContentReplacement.replace('{{slot}}', formated[i].content) : `system: ${formated[i].content}`
                formated[i].role = db.systemRoleReplacement || 'user'
            }
        }
    }
    
    if(flags.includes(LLMFlags.requiresAlternateRole)){
        let newFormated:OpenAIChat[] = []
        for(let i=0;i<formated.length;i++){
            const m = formated[i]
            if(newFormated.length === 0){
                newFormated.push(m)
                continue
            }

            if(newFormated[newFormated.length-1].role === m.role){
            
                newFormated[newFormated.length-1].content += '\n' + m.content

                if(m.multimodals){
                    if(!newFormated[newFormated.length-1].multimodals){
                        newFormated[newFormated.length-1].multimodals = []
                    }
                    newFormated[newFormated.length-1].multimodals.push(...m.multimodals)
                }

                if(m.thoughts){
                    if(!newFormated[newFormated.length-1].thoughts){
                        newFormated[newFormated.length-1].thoughts = []
                    }
                    newFormated[newFormated.length-1].thoughts.push(...m.thoughts)
                }

                if(m.cachePoint){
                    if(!newFormated[newFormated.length-1].cachePoint){
                        newFormated[newFormated.length-1].cachePoint = true
                    }
                }

                continue
            }
            else{
                newFormated.push(m)
            }
        }
        formated = newFormated
    }

    if(flags.includes(LLMFlags.mustStartWithUserInput)){
        if(formated.length === 0 || formated[0].role !== 'user'){
            formated.unshift({
                role: 'user',
                content: ' '
            })
        }
    }

    if(systemPrompt){
        formated.unshift(systemPrompt)
    }

    return formated
}


export async function requestChatDataMain(arg:requestDataArgument, model:ModelModeExtended, abortSignal:AbortSignal=null):Promise<requestDataResponse> {
    const db = getDatabase()
    const targ:RequestDataArgumentExtended = arg

    // P4 dual-regime dispatch (plan v6 §7). Resolve the per-chat ModelPreset
    // binding BEFORE any classic model selection so a binding chat never touches
    // db.aiModel / db.seperateModels. Skipped when a staticModel (fallback retry)
    // is forced — fallbacks are classic model ids.
    let classicModel: string | undefined
    if(!arg.staticModel){
        const currentChat = getCurrentChat()
        const binding = resolveChatModelBinding(currentChat, model, arg.moduleId)
        if(binding.kind === 'modelPreset'){
            return requestModelPreset(targ, applyPromptPresetParams(binding.preset, currentChat, model), abortSignal, model)
        }
        if(binding.kind === 'block'){
            return {
                type: 'fail',
                noRetry: true,
                result: binding.reason === 'main-unset'
                    ? language.modelPresetBindingMainUnset
                    : language.modelPresetBindingSubUnset,
            }
        }
        // binding.kind === 'classic' → fall through to the classic path below,
        // with the model a legacy slot names (or the global classic config).
        classicModel = classicModelIdFor(binding, model, db)
    }

    targ.aiModel = arg.staticModel ? arg.staticModel : (classicModel ?? db.aiModel)
    targ.modelInfo = getModelInfo(targ.aiModel)

    if(arg.blockPlugins && targ.modelInfo.id.startsWith('pluginmodel:::')){
        return {
            type: 'fail',
            result: 'Plugin calls are blocked by the caller.'
        }
    }

    targ.formated = safeStructuredClone(arg.formated)
    targ.maxTokens = arg.maxTokens ??db.maxResponse
    targ.temperature = arg.temperature ?? (db.temperature / 100)
    targ.bias = arg.bias
    targ.currentChar = arg.currentChar
    targ.useStreaming = arg.forceStreaming ? true : db.useStreaming && arg.useStreaming
    targ.continue = arg.continue ?? false
    targ.biasString = arg.biasString ?? []
    targ.multiGen = ((db.genTime > 1 && targ.aiModel.startsWith('gpt') && (!arg.continue)) && (!arg.noMultiGen))
    targ.abortSignal = abortSignal
    targ.mode = model
    targ.extractJson = arg.extractJson ?? db.extractJson
    if(targ.aiModel === 'reverse_proxy'){
        targ.modelInfo.internalID = db.customProxyRequestModel
        targ.modelInfo.format = db.customAPIFormat
        targ.customURL = db.forceReplaceUrl
        targ.key = db.proxyKey
    }
    if(targ.aiModel.startsWith('xcustom:::')){
        const found = db.customModels.find(m => m.id === targ.aiModel)
        targ.customURL = found?.url
        targ.key = found?.key
    }

    const format = targ.modelInfo.format

    targ.formated = reformater(targ.formated, targ.modelInfo)

    switch(format){
        case LLMFormat.OpenAICompatible:
        case LLMFormat.Mistral:
        case LLMFormat.NanoGPT:
            return requestOpenAI(targ)
        case LLMFormat.NanoGPTResponses:
            return requestOpenAIResponseAPI(targ)
        case LLMFormat.NanoGPTMessages:
            return requestClaude(targ)
        case LLMFormat.NanoGPTLegacy:
            return requestOpenAILegacyInstruct(targ)
        case LLMFormat.OpenAILegacyInstruct:
            return requestOpenAILegacyInstruct(targ)
        case LLMFormat.NovelAI:
            return requestNovelAI(targ)
        case LLMFormat.OobaLegacy:
            return requestOobaLegacy(targ)
        case LLMFormat.Plugin:
            return requestPlugin(targ)
        case LLMFormat.Ooba:
            return requestOoba(targ)
        case LLMFormat.VertexAIGemini:
        case LLMFormat.GoogleCloud:
            return requestGoogleCloudVertex(targ)
        case LLMFormat.Kobold:
            return requestKobold(targ)
        case LLMFormat.NovelList:
            return requestNovelList(targ)
        case LLMFormat.Ollama:
            return requestOllama(targ)
        case LLMFormat.Cohere:
            return requestCohere(targ)
        case LLMFormat.Anthropic:
        case LLMFormat.AnthropicLegacy:
        case LLMFormat.AWSBedrockClaude:
            return requestClaude(targ)
        case LLMFormat.Horde:
            return requestHorde(targ)
        case LLMFormat.WebLLM:
            return requestWebLLM(targ)
        case LLMFormat.OpenAIResponseAPI:
            return requestOpenAIResponseAPI(targ)
        case LLMFormat.Echo:
            return requestEcho(targ)
    }

    return {
        type: 'fail',
        result: (language.errors.unknownModel)
    }
}


function sendModelPreset(
    kind: AdapterKind,
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
): Promise<AdapterChatResponse> {
    switch (kind) {
        case 'openai-compatible': return sendChatRequest(preset, options, credential)
        case 'anthropic-messages': return sendAnthropicChatRequest(preset, options, credential)
        case 'google-gemini': return sendGoogleChatRequest(preset, options, credential)
    }
}

function streamModelPreset(
    kind: AdapterKind,
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
): AsyncGenerator<AdapterChatStreamDelta, void, void> {
    switch (kind) {
        case 'openai-compatible': return streamChatRequest(preset, options, credential)
        case 'anthropic-messages': return streamAnthropicChatRequest(preset, options, credential)
        case 'google-gemini': return streamGoogleChatRequest(preset, options, credential)
    }
}

function previewModelPreset(
    kind: AdapterKind,
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
) {
    switch (kind) {
        case 'openai-compatible': return previewChatRequest(preset, options, credential)
        case 'anthropic-messages': return previewAnthropicChatRequest(preset, options, credential)
        case 'google-gemini': return previewGoogleChatRequest(preset, options, credential)
    }
}

// Route adapter requests through the proxy-aware fetch (fetchNative) instead of
// globalThis.fetch: NodeOnly runs in the browser, so a direct cross-origin fetch
// to a provider that doesn't send CORS headers fails ("Failed to fetch").
// fetchNative tries a direct fetch first and falls back to the node /proxy2,
// matching the classic request path.
// chatId (= the message generationId) is threaded into fetchNative so the
// request is recorded in the fetch log against the message — otherwise the
// per-message "view log" shows "deleted log" for binding requests.
function makeProxiedFetch(chatId?: string, onRoute?: (route: RequestLogRoute) => void): typeof fetch {
    return ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        return fetchNative(url, {
            // fetchNative decides direct-vs-proxy at request time (it tries a
            // direct fetch and falls back to /proxy2 on CORS/network failure),
            // so the route is reported back rather than assumed here.
            onLogRoute: onRoute,
            method: (init?.method as 'POST' | 'GET' | 'PUT' | 'DELETE') ?? 'POST',
            headers: (init?.headers as Record<string, string>) ?? {},
            body: init?.body as string,
            signal: init?.signal ?? undefined,
            chatId,
            // Local providers (e.g. self-hosted Ollama) must route through the node
            // proxy rather than a browser-direct fetch to a private address.
            networkRoute: isLocalNetworkUrl(url) ? 'local_network' : 'auto',
            // Honor the same request-timeout the classic path uses.
            requestTimeoutMs: (getDatabase().localNetworkTimeoutSec ?? 600) * 1000,
        })
    }) as typeof fetch
}

// Defense in depth for the deployed misroute report: if the final prepared
// provider headers select Deferred but the routing detector did not, refuse the
// ordinary online request before any network call. This wrapper is only used
// on the non-Deferred path; the Deferred path never enters it.
function withDeferredMisrouteGuard(fetchImpl: typeof fetch): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (hasDeferredSharedRequestHeader(init?.headers)) throw new DeferredMisrouteError()
        return fetchImpl(input, init)
    }) as typeof fetch
}

function isDeferredMisrouteFailure(err: unknown): boolean {
    let current: unknown = err
    for (let depth = 0; depth < 5 && current; depth++) {
        if (current instanceof DeferredMisrouteError) return true
        current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined
    }
    return false
}

// Custom Vertex gateways and user extras must not be replayed: /proxy2 and
// fetchNative auto-follow redirects, which could re-send the service-account
// Authorization header to another origin. These calls use the native fetch with
// redirect:error and never fall back to the proxy; GCS and OAuth keep their own
// existing transports. A bounded per-call timeout preserves the normal signal.
function makeSafeVertexGatewayFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
        const timeoutMs = (getDatabase().localNetworkTimeoutSec ?? 600) * 1000
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new Error('Vertex gateway timeout')), timeoutMs)
        const combined = combineSignals(init?.signal ?? undefined, controller.signal)
        try {
            return await fetch(input, { ...init, redirect: 'error', signal: combined.signal })
        } catch (err) {
            if (init?.signal?.aborted || controller.signal.aborted) throw err
            if (err instanceof TypeError) {
                throw new Error(
                    'Vertex batch request to a custom gateway failed (network or CORS). '
                    + 'Enable Server-Side Requests or use a CORS-enabled HTTPS endpoint.',
                    { cause: err },
                )
            }
            throw err
        } finally {
            clearTimeout(timer)
            combined.cleanup()
        }
    }) as typeof fetch
}

// Pull out adapter-error detail for logging without leaking the credential.
function describeModelPresetError(err: unknown): Record<string, unknown> {
    if (err && typeof err === 'object') {
        const e = err as Record<string, unknown>
        return {
            name: (e.name as string) ?? undefined,
            kind: e.kind,
            status: e.status,
            retryable: e.retryable,
            fallbackEligible: e.fallbackEligible,
            message: e.message ?? String(err),
            cause: e.cause instanceof Error ? e.cause.message : e.cause,
        }
    }
    return { message: String(err) }
}

// --- request-status publishing (model-preset path only) ------------------
//
// Thin, harmless bridge from the preset request pipeline to the request-status
// channel (src/ts/status/requestStatus). Every call is wrapped so status
// reporting can NEVER break a request (P0: status display must not throw into
// the request path). Gated by db.showRequestStatus so the whole feature is a
// no-op when off — and the classic path is never touched regardless.
//
// Token counts during streaming use a cheap char-based estimate (no per-chunk
// tokenizer cost — mobile-friendly), reconciled against the authoritative
// adapter usage at completion. See .agent/notes/request-status-toast-infra.md.

function statusEnabled(): boolean {
    try {
        return getDatabase()?.showRequestStatus !== false
    } catch {
        return false
    }
}

// Register a LOCAL tokenizer with the status store so the render tick counts
// streamed tokens language-aware (real subwords, good for CJK) instead of a
// char/N estimate. Uses encodeWithTokenizer with a fixed local tokenizer — NOT
// tokenizeNum/encode, which routes by db.aiModel and can fire the Google
// countTokens NETWORK API (sending chat text + key, consuming quota) every
// render tick for googleClaudeTokenizing users. Status is an approximate live
// display (the final count is reconciled from provider usage), so a fixed local
// tokenizer is the right tradeoff: never network, never quota, never leaks text.
setStatusTokenCounter(async (text) => {
    const encoded = await encodeWithTokenizer(text, 'tik')
    return encoded.length
})

function safeStatus(fn: () => void): void {
    try { fn() } catch (e) { console.error('[ModelPreset] status publish failed', e) }
}

// Provider usage → status toast usage. Prompt/cached counts ride along so the
// toast can show cache hits for every provider (implicit and explicit caching
// alike), not just the explicit Gemini context cache.
function toStatusUsage(usage: AdapterUsage | undefined): EndStatusUsage | undefined {
    if (!usage) return undefined
    return {
        responseTokens: usage.completionTokens,
        inputTokens: usage.promptTokens,
        cachedTokens: usage.cachedTokens,
    }
}

function toLogUsage(usage: AdapterUsage | undefined): RequestLogUsage | undefined {
    if (!usage) return undefined
    return {
        inputTokens: usage.promptTokens,
        outputTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        reasoningTokens: usage.reasoningTokens,
    }
}

// Per-preset streaming resolution. Independent of the global db.useStreaming:
// the preset's own on/off decides (default off). Forced off when the profile
// does not declare the 'streaming' capability, or when the caller opted out
// (arg.useStreaming === false, e.g. aux/summarization requests).
function resolvePresetStreaming(preset: ModelPreset, arg: RequestDataArgumentExtended): boolean {
    if (arg.forceStreaming) return true
    const caps = preset.profileSnapshot.capabilities
    const supportsStreaming = !caps || caps.includes('streaming')
    if (!supportsStreaming) return false
    return !!preset.useStreaming && (arg.useStreaming ?? true)
}

// Tool-execution rounds allowed per request before we stop and surface a
// marker. Deliberately separate from the network retry budget (db.requestRetrys,
// applied by the outer requestChatData loop): conflating them would let a failed
// follow-up re-run already-executed (possibly write-side) tools.
const MODEL_PRESET_MAX_TOOL_STEPS = 8

// How often (ms) a streaming response flushes accumulated text to the chat
// renderer. Adapters yield one delta per token; each emitted chunk forces a full
// re-parse of the whole message (markdown + sanitize) downstream, so emitting
// every token makes the re-parse count scale with token count and stalls slow
// (mobile) devices. Coalescing to ~20fps keeps streaming visibly live while
// bounding re-parse cost. The final chunk is always flushed regardless.
const STREAM_FLUSH_INTERVAL_MS = 50

function toAdapterToolDef(tool: MCPTool): AdapterToolDef {
    return {
        name: tool.name,
        description: tool.description,
        // simplifySchema mutates; clone first. Stage 1 targets openai-compatible,
        // whose schema shape matches the default simplification.
        parameters: simplifySchema(safeStructuredClone(tool.inputSchema)),
    }
}

// Shared with jobRecovery.ts (recovered text must match a live run byte for
// byte) — see preset/adapter/reasoning.ts.
const formatPresetReasoning = formatReasoningParts

const ANTHROPIC_SERVICE_TIER_PATH = 'service_tier'

function isAnthropicPresetBatchCandidate(preset: ModelPreset): boolean {
    return isAnthropicBatchProvider(preset.profileSnapshot.adapterKind, preset.profileSnapshot.providerBaseId)
}

function shouldUsePreparedAnthropicPresetBatch(
    preset: ModelPreset,
    prepared: Awaited<ReturnType<typeof prepareAnthropicChatRequest>>,
): boolean {
    return isAnthropicPresetBatchCandidate(preset)
        && prepared.body[ANTHROPIC_SERVICE_TIER_PATH] === ANTHROPIC_BATCH_SERVICE_TIER
}

export interface PresetBatchJobResponseOptions {
    preset: ModelPreset
    wireModel: string
    chatId?: string
    status?: { report: boolean, genId: string, kind: RequestKind }
    abortSignal?: AbortSignal | null
    /** How long the status toast keeps waiting before it gives up on the job. */
    abandonAfterMs: number
    deferred?: boolean
    submit: () => Promise<
        | { ok: true, job: ProviderBatchJob }
        | { ok: false, error: string }
        // The durable server-side batch endpoint is absent (older server).
        // Clear the transient status and let the caller use the browser path.
        | { ok: false, unavailable: true }
    >
    /** Wraps the job in the provider's tool loop when the request has tools. */
    wrapToolLoop?: (firstJob: ProviderBatchJob) => ProviderRequestJob
}

// Shared by every provider's batch path (Anthropic Message Batches, Vertex
// batch prediction): owns the status badge lifecycle around the submit call
// and the abort-before/after-submit handling. Providers supply only their
// submit() and, when tools are enabled, a tool-loop factory. Returns null only
// when the caller should fall back to the browser-side batch path.
export async function createPresetBatchJobResponse(options: PresetBatchJobResponseOptions): Promise<requestDataResponse | null> {
    const { preset, wireModel, status, abortSignal, deferred } = options
    if (status?.report) {
        safeStatus(() => {
            startStatus(status.genId, {
                kind: status.kind,
                label: preset.name,
                chatId: options.chatId,
                phase: 'waiting',
                abandonAfterMs: options.abandonAfterMs,
                now: Date.now(),
            })
            addBadge(status.genId, {
                key: 'batch',
                text: asyncRequestStatusText('batchSubmitting', deferred),
                tone: 'info',
            })
        })
    }
    if (abortSignal?.aborted) {
        if (status?.report) {
            safeStatus(() => {
                addBadge(status.genId, {
                    key: 'batch',
                    text: asyncRequestStatusText('batchCanceled', deferred),
                    tone: 'warn',
                })
                endStatus(status.genId, 'aborted', { now: Date.now() })
            })
        }
        return { type: 'fail', result: 'Aborted', model: wireModel, modelLabel: preset.name, ...(deferred && { noRetry: true }) }
    }
    // A batch submit can take longer than STOP_GRACE_MS (Vertex: OAuth +
    // upload + job create). Mark the chat as batch-waiting for the duration so
    // Stop does not force-release a send whose server job is still being
    // created. The waiting send re-marks it for the poll phase. The mark also
    // covers the cancel of a job whose Stop landed during submit: the chat
    // must stay guarded until that cancel has been sent.
    const submitChatKey = options.chatId ? chatGenKey(options.chatId) : undefined
    if (submitChatKey) markBatchWait(submitChatKey, true)
    let submission: Awaited<ReturnType<PresetBatchJobResponseOptions['submit']>>
    try {
        submission = await options.submit()
        if (submission.ok === true && abortSignal?.aborted) {
            try {
                await submission.job.cancel()
            } catch (e) {
                // wait() still retries cancellation; a failed cancel must not drop
                // the accepted job (and its result log row) on the floor.
                console.error('[ModelPreset] batch cancel failed', e)
            }
        }
    } finally {
        if (submitChatKey) markBatchWait(submitChatKey, false)
    }
    if (submission.ok === false) {
        if ('unavailable' in submission) {
            if (status?.report) safeStatus(() => clearStatus(status.genId))
            return null
        }
        if (status?.report) {
            const outcome = abortSignal?.aborted ? 'aborted' : 'failed'
            safeStatus(() => {
                addBadge(status.genId, {
                    key: 'batch',
                    text: outcome === 'failed'
                        ? asyncRequestStatusText('batchFailed', deferred)
                        : asyncRequestStatusText('batchCanceled', deferred),
                    tone: 'warn',
                })
                endStatus(status.genId, outcome, {
                    now: Date.now(),
                    error: outcome === 'failed' ? submission.error : undefined,
                })
            })
        }
        return {
            type: 'fail',
            result: submission.error,
            model: wireModel,
            modelLabel: preset.name,
            // Not retried by requestChatData: a failed create can still have
            // been accepted (lost response, missing batch id), so a resend
            // could start a second billed batch, and a server job left running
            // makes the resend hit the per-chat guard anyway.
            noRetry: true,
        }
    }
    if (status?.report) {
        const abortedAfterSubmit = abortSignal?.aborted === true
        safeStatus(() => {
            addBadge(status.genId, {
                key: 'batch',
                text: abortedAfterSubmit
                    ? asyncRequestStatusText('batchCancelRequested', deferred)
                    : asyncRequestStatusText('batchSubmitted', deferred),
                tone: abortedAfterSubmit ? 'warn' : 'info',
            })
        })
    }
    const toolLoopJob = options.wrapToolLoop ? options.wrapToolLoop(submission.job) : submission.job
    const job = status?.report ? wrapBatchStatusJob(toolLoopJob, status.genId, deferred) : toolLoopJob
    return {
        type: 'job',
        job,
        model: wireModel,
        modelLabel: preset.name,
    }
}

type PresetBatchSubmitOutcome =
    | { ok: true, job: ProviderBatchJob, submit?: ServerBatchSubmitLog }
    | { ok: false, error: string, submit?: ServerBatchSubmitLog }
    | { ok: false, unavailable: true }

// Emit the provider-acknowledgement row for a durable server-side batch. The
// server returns the status/body it saw; the request headers/body are the
// client's (they are never persisted with the job).
function emitServerBatchSubmitLog(
    outcome: PresetBatchSubmitOutcome,
    onRequestLog: ((entry: BatchRequestLog) => void) | undefined,
    context: { url: string, headers: Record<string, string>, body: string },
): void {
    if ('unavailable' in outcome) return
    const submit = outcome.submit
    emitBatchRequestLog(onRequestLog, {
        phase: 'submit',
        startedAt: submit?.startedAt ?? Date.now(),
        durationMs: submit?.durationMs ?? 0,
        url: submit?.url ?? context.url,
        method: 'POST',
        requestHeaders: context.headers,
        requestBody: context.body,
        status: submit?.status,
        success: submit?.success ?? outcome.ok,
        aborted: false,
        responseBody: submit?.responseBody,
        responseType: submit?.responseType,
        errorMessage: submit?.error ?? (outcome.ok === false && 'error' in outcome ? outcome.error : undefined),
    })
}

// The server needs the raw service-account JSON to mint a fresh access token
// for the whole life of the job (the browser's ~1 h token would expire while
// a multi-day Vertex batch is still running).
function isServiceAccountJson(value: unknown): value is string {
    if (typeof value !== 'string' || !value.trim().startsWith('{')) return false
    try {
        const parsed = JSON.parse(value) as { type?: unknown, client_email?: unknown, private_key?: unknown }
        return parsed?.type === 'service_account'
            && typeof parsed.client_email === 'string'
            && typeof parsed.private_key === 'string'
    } catch {
        return false
    }
}

async function submitAnthropicBatchOnServer(args: {
    prepared: Awaited<ReturnType<typeof prepareAnthropicChatRequest>>
    chatId: string
    generationId: string
    wireModel: string
    preset: ModelPreset
    arg: RequestDataArgumentExtended
    onRequestLog?: (entry: BatchRequestLog) => void
    /** Runs before the submit row is emitted, so the row carries the job route. */
    onServerBatchUsed?: () => void
}): Promise<{ outcome: PresetBatchSubmitOutcome, logContext: { url: string, headers: Record<string, string>, body: string } }> {
    const customId = uuidv4()
    const batchUrl = anthropicBatchBaseUrl(args.prepared.url)
    const body = anthropicBatchSubmitBody(args.prepared, customId)
    const result = await createServerBatchJob({
        provider: 'anthropic',
        chatId: args.chatId,
        generationId: args.generationId,
        adapterKind: 'anthropic-messages',
        model: args.wireModel,
        modelLabel: args.preset.name,
        inputTokens: args.arg.generationInfo?.inputTokens,
        outputTokens: args.arg.generationInfo?.outputTokens,
        maxContext: args.arg.generationInfo?.maxContext,
        // Recovery escapes a recovered answer the way requestChatData's job
        // mapping escapes a live one (chat escapeOutput).
        escapeOutput: args.arg.escape === true,
        isContinue: args.arg.continue === true,
        timeoutMs: DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS,
        customId,
        batchUrl,
        headers: args.prepared.headers,
        body,
    })
    const logContext = { url: batchUrl, headers: args.prepared.headers, body }
    let outcome: PresetBatchSubmitOutcome
    if (result.kind === 'unavailable') {
        outcome = { ok: false, unavailable: true }
    } else if (result.kind === 'error') {
        outcome = { ok: false, error: result.error, submit: result.submit }
    } else {
        outcome = {
            ok: true,
            submit: result.submit,
            job: new ServerBatchJob(result.jobId, 'anthropic-messages', {
                provider: 'anthropic',
                adapterKind: 'anthropic-messages',
                onRequestLog: args.onRequestLog,
                requestLog: { batchUrl, requestHeaders: args.prepared.headers, requestBody: body },
            }),
        }
    }
    if (!('unavailable' in outcome)) args.onServerBatchUsed?.()
    emitServerBatchSubmitLog(outcome, args.onRequestLog, logContext)
    return { outcome, logContext }
}

async function submitVertexBatchOnServer(args: {
    prepared: GeminiPreparedRequest
    target: VertexGeminiBatchTarget
    credential: AdapterCredential | undefined
    headers?: Record<string, string>
    chatId: string
    generationId: string
    wireModel: string
    preset: ModelPreset
    arg: RequestDataArgumentExtended
    onRequestLog?: (entry: BatchRequestLog) => void
    /** Runs before the submit row is emitted, so the row carries the job route. */
    onServerBatchUsed?: () => void
}): Promise<PresetBatchSubmitOutcome | null> {
    if (!isServiceAccountJson(args.credential?.apiKey)) return null
    const customId = uuidv4()
    const preview = previewVertexGeminiBatchRequest(args.prepared, args.target, customId)
    const requestBody = JSON.stringify({ job: preview.body, input: preview.input })
    const gatewayHeaders = args.headers ?? pickCustomRequestHeaders(args.prepared.headers)
    const result = await createServerBatchJob({
        provider: 'vertex-gemini',
        chatId: args.chatId,
        generationId: args.generationId,
        adapterKind: 'google-gemini',
        model: args.wireModel,
        modelLabel: args.preset.name,
        inputTokens: args.arg.generationInfo?.inputTokens,
        outputTokens: args.arg.generationInfo?.outputTokens,
        maxContext: args.arg.generationInfo?.maxContext,
        // Recovery escapes a recovered answer the way requestChatData's job
        // mapping escapes a live one (chat escapeOutput).
        escapeOutput: args.arg.escape === true,
        isContinue: args.arg.continue === true,
        timeoutMs: DEFAULT_VERTEX_BATCH_TIMEOUT_MS,
        customId,
        apiRoot: args.target.endpoint.apiRoot,
        jobsUrl: args.target.endpoint.jobsUrl,
        modelPath: args.target.modelPath,
        output: args.target.output,
        headers: Object.keys(gatewayHeaders).length ? gatewayHeaders : undefined,
        body: args.prepared.body,
        serviceAccountJson: args.credential.apiKey,
    })
    let outcome: PresetBatchSubmitOutcome
    if (result.kind === 'unavailable') {
        outcome = { ok: false, unavailable: true }
    } else if (result.kind === 'error') {
        outcome = { ok: false, error: result.error, submit: result.submit }
    } else {
        outcome = {
            ok: true,
            submit: result.submit,
            job: new ServerBatchJob(result.jobId, 'google-gemini', {
                provider: 'vertex-gemini',
                adapterKind: 'google-gemini',
                onRequestLog: args.onRequestLog,
                requestLog: { batchUrl: args.target.endpoint.jobsUrl, requestHeaders: preview.headers, requestBody },
            }),
        }
    }
    if (!('unavailable' in outcome)) args.onServerBatchUsed?.()
    emitServerBatchSubmitLog(outcome, args.onRequestLog, {
        url: args.target.endpoint.jobsUrl,
        headers: preview.headers,
        body: requestBody,
    })
    return outcome
}

async function submitVertexDeferredOnServer(args: {
    request: ReturnType<typeof toVertexDeferredRequest>
    credential: string
    chatId: string
    generationId: string
    jobKind: 'main' | 'aux'
    extractJson?: string
    previousJobId?: string
    parseToolAction?: (journal: unknown) => AdapterChatResponse
    model: string
    preset: ModelPreset
    arg: RequestDataArgumentExtended
    onRequestLog: (entry: BatchRequestLog) => void
}): Promise<Exclude<PresetBatchSubmitOutcome, { unavailable: true }>> {
    const { request, arg } = args
    const result = await createServerBatchJob({
        provider: VERTEX_GEMINI_DEFERRED,
        adapterKind: VERTEX_GEMINI_DEFERRED,
        jobsUrl: request.url,
        body: request.body,
        customId: uuidv4(),
        serviceAccountJson: args.credential,
        chatId: args.chatId,
        generationId: args.generationId,
        kind: args.jobKind,
        extractJson: args.jobKind === 'main' ? args.extractJson : undefined,
        toolUse: args.parseToolAction ? true : undefined,
        previousJobId: args.previousJobId,
        headers: Object.keys(request.customHeaders).length ? request.customHeaders : undefined,
        model: args.model,
        modelLabel: args.preset.name,
        inputTokens: arg.generationInfo?.inputTokens,
        outputTokens: arg.generationInfo?.outputTokens,
        maxContext: arg.generationInfo?.maxContext,
        escapeOutput: args.jobKind === 'main' && arg.escape === true,
        isContinue: args.jobKind === 'main' && arg.continue === true,
        timeoutMs: VERTEX_DEFERRED_TIMEOUT_MS,
    })
    const context = {
        url: request.url,
        headers: { ...request.headers, ...redactHeaderValues(request.customHeaders) },
        body: JSON.stringify(deferredInspectableBody(request.body)),
    }
    const outcome: Exclude<PresetBatchSubmitOutcome, { unavailable: true }> = result.kind === 'created'
        ? {
            ok: true, submit: result.submit,
            job: new ServerBatchJob(result.jobId, VERTEX_GEMINI_DEFERRED, {
                provider: VERTEX_GEMINI_DEFERRED,
                adapterKind: VERTEX_GEMINI_DEFERRED,
                auxiliary: args.jobKind === 'aux',
                extractText: args.extractJson ? (text) => extractJSON(text, args.extractJson!) : undefined,
                parseToolAction: args.parseToolAction,
                onRequestLog: args.onRequestLog,
                requestLog: { batchUrl: context.url, requestHeaders: context.headers, requestBody: context.body },
            }),
        }
        : result.kind === 'unavailable'
            ? { ok: false, error: 'Gemini Deferred requires a server with Deferred support' }
            : { ok: false, error: result.error, submit: result.submit }
    emitServerBatchSubmitLog(outcome, args.onRequestLog, context)
    return outcome
}

async function createAnthropicPresetBatchJob(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
    fetchImpl: typeof fetch,
    arg: RequestDataArgumentExtended,
    prepared: Awaited<ReturnType<typeof prepareAnthropicChatRequest>>,
    wireModel: string,
    chatId?: string,
    status?: { report: boolean, genId: string, kind: RequestKind },
    onRequestLog?: (entry: BatchRequestLog) => void,
    serverBatch = false,
    onServerBatchUsed?: () => void,
): Promise<requestDataResponse | null> {
    const hasTools = !!options.tools && options.tools.length > 0
    return createPresetBatchJobResponse({
        preset,
        wireModel,
        chatId,
        status,
        abortSignal: options.abortSignal,
        abandonAfterMs: DEFAULT_ANTHROPIC_BATCH_TIMEOUT_MS + BATCH_STATUS_ABANDON_GRACE_MS,
        submit: async () => {
            if (serverBatch && chatId) {
                const { outcome } = await submitAnthropicBatchOnServer({
                    prepared,
                    chatId,
                    generationId: status?.genId ?? arg.chatId ?? '',
                    wireModel,
                    preset,
                    arg,
                    onRequestLog,
                    onServerBatchUsed,
                })
                return outcome
            }
            const submitted = await submitAnthropicBatchJob({
                prepared,
                fetchImpl,
                // Do not abort the create-batch transport with the UI signal: Anthropic may
                // accept the batch but the aborted response would lose the provider batch id,
                // leaving us unable to submit /cancel. Let creation return an id, then cancel.
                customId: uuidv4(),
                onRequestLog,
            })
            if ('error' in submitted) return { ok: false as const, error: submitted.error }
            return { ok: true as const, job: submitted.job }
        },
        wrapToolLoop: hasTools
            ? (firstJob) => createPresetBatchToolLoopJob({
                firstJob,
                providerLabel: 'Anthropic',
                initialMessages: options.messages,
                maxSteps: MODEL_PRESET_MAX_TOOL_STEPS,
                formatReasoning: formatPresetReasoning,
                prepareNext: async (convo, signal) => interceptPresetBatchBody(
                    await prepareAnthropicChatRequest(
                        preset,
                        {
                            messages: convo, tools: options.tools, abortSignal: signal, fetchImpl,
                            anthropicCacheTtl: options.anthropicCacheTtl,
                        },
                        credential,
                        false,
                    ),
                    preset,
                    signal,
                ),
                submitNext: (nextPrepared) => submitAnthropicBatchJob({
                    prepared: nextPrepared,
                    fetchImpl,
                    // Preserve the follow-up batch id even if the user cancels
                    // while creation is in flight; the loop then cancels it.
                    customId: uuidv4(),
                    onRequestLog,
                }),
                executeTool: presetBatchExecuteTool(arg),
            })
            : undefined,
    })
}

// Body interceptors for a batch request (first turn and every tool-loop
// turn). Non-batch preset requests get them in the transport
// (withPresetInterceptors), which a batch bypasses: its provider request body is
// wrapped into a batch envelope before anything is sent. Runs after batch
// routing is decided, so an interceptor cannot move a request off the batch
// path.
async function interceptPresetBatchBody<P extends AdapterPreparedRequest>(prepared: P, preset: ModelPreset, signal?: AbortSignal | null): Promise<P> {
    const body = await interceptPresetBody(prepared.body, preset.profileSnapshot, bodyIntercepterStore, signal)
    return body === prepared.body ? prepared : { ...prepared, body }
}

// Tool execution for both providers' batch tool loops: run the MCP tool and,
// when the preset asked for it, persist the call/response for the next turn.
// Persistence is best-effort — the tool already ran, so a failed encode must
// not throw away its result.
function presetBatchExecuteTool(arg: RequestDataArgumentExtended) {
    return async (call: AdapterToolCall) => {
        const executed = await executeModelPresetTool(arg, call)
        let encoded: string | undefined
        if (arg.rememberToolUsage && executed.response.length > 0) {
            try {
                encoded = await encodeToolCall({
                    call: { id: call.id, name: call.name, arg: call.arguments },
                    response: executed.response,
                })
            } catch (e) {
                console.error('[ModelPreset] tool-call persistence failed', e)
            }
        }
        return { text: executed.text, encoded }
    }
}

async function createVertexPresetBatchJob(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
    fetchImpl: typeof fetch,
    arg: RequestDataArgumentExtended,
    prepared: GeminiPreparedRequest,
    target: VertexGeminiBatchTarget,
    wireModel: string,
    authHeaders: VertexBatchAuthHeaders,
    chatId?: string,
    status?: { report: boolean, genId: string, kind: RequestKind },
    onRequestLog?: (entry: BatchRequestLog) => void,
    serverBatch = false,
    onServerBatchUsed?: () => void,
): Promise<requestDataResponse | null> {
    const hasTools = !!options.tools && options.tools.length > 0
    const gatewayHeaders = pickCustomRequestHeaders(prepared.headers)
    const customGateway = Object.keys(gatewayHeaders).length > 0 || !isOfficialVertexBase(target.endpoint.apiRoot)
    const gatewayFetchImpl = customGateway ? makeSafeVertexGatewayFetch() : fetchImpl
    return createPresetBatchJobResponse({
        preset,
        wireModel,
        chatId,
        status,
        abortSignal: options.abortSignal,
        abandonAfterMs: DEFAULT_VERTEX_BATCH_TIMEOUT_MS + BATCH_STATUS_ABANDON_GRACE_MS,
        submit: async () => {
            if (serverBatch && chatId) {
                const outcome = await submitVertexBatchOnServer({
                    prepared,
                    target,
                    credential,
                    headers: gatewayHeaders,
                    chatId,
                    generationId: status?.genId ?? arg.chatId ?? '',
                    wireModel,
                    preset,
                    arg,
                    onRequestLog,
                    onServerBatchUsed,
                })
                // The browser path remains the fallback when the preset's
                // credential is not a raw service-account JSON (or the server
                // lacks the endpoint): a restartable server job could not mint
                // a fresh token, but the browser can still run this batch.
                if (outcome) return outcome
            }
            const submitted = await submitVertexGeminiBatchJob({
                body: prepared.body,
                target,
                authHeaders,
                fetchImpl,
                gatewayFetchImpl,
                headers: gatewayHeaders,
                // Like Anthropic: do not abort creation with the UI signal, or a
                // canceled submit could accept a job whose id we never learned.
                customId: uuidv4(),
                onRequestLog,
            })
            if ('error' in submitted) return { ok: false as const, error: submitted.error }
            return { ok: true as const, job: submitted.job }
        },
        wrapToolLoop: hasTools
            ? (firstJob) => createPresetBatchToolLoopJob<GeminiPreparedRequest>({
                firstJob,
                providerLabel: 'Vertex',
                initialMessages: options.messages,
                maxSteps: MODEL_PRESET_MAX_TOOL_STEPS,
                formatReasoning: formatPresetReasoning,
                prepareNext: async (convo, signal) => interceptPresetBatchBody(
                    await prepareGoogleChatRequest(
                        preset,
                        { messages: convo, tools: options.tools, abortSignal: signal, fetchImpl },
                        credential,
                        false,
                    ),
                    preset,
                    signal,
                ),
                submitNext: (nextPrepared) => submitVertexGeminiBatchJob({
                    body: nextPrepared.body,
                    target,
                    authHeaders,
                    fetchImpl,
                    gatewayFetchImpl,
                    headers: pickCustomRequestHeaders(nextPrepared.headers),
                    customId: uuidv4(),
                    onRequestLog,
                }),
                executeTool: presetBatchExecuteTool(arg),
            })
            : undefined,
    })
}

// Exported as the preset pipeline's entry point: requestChatDataMain reaches it
// through the chat binding, and the preset request tests exercise it directly.
export async function requestModelPreset(arg:RequestDataArgumentExtended, preset:ModelPreset, abortSignal:AbortSignal=null, mode:ModelModeExtended='model'):Promise<requestDataResponse> {
    const credential = buildModelPresetCredential(preset)
    const kind = preset.profileSnapshot.adapterKind
    // Actual wire model id, for logs and generationInfo. The preset NAME was
    // recorded before, which loses the real model once the preset is edited —
    // and profileSnapshot.modelId alone is empty for profiles whose model is a
    // user value (resolveWireModelId prefers userValues.modelId). Resolution
    // throws only on broken config; the request would fail anyway, so fall
    // back to something identifying for that failed entry's log row.
    let wireModel: string
    try {
        wireModel = resolveWireModelId(preset)
    } catch {
        wireModel = preset.profileSnapshot.modelId || preset.name
    }
    // arg.chatId is the per-request generationId for main chat (sendChat passes
    // it under that name; see generation-state-keying.md §1-bis). Aux requests
    // (translate/memory/emotion/sub) don't supply one, so mint a per-request key
    // here purely for the status channel — it's memory-only and never persisted.
    // Uses uuid v4 (crypto.getRandomValues, available over plain HTTP) NOT
    // crypto.randomUUID (secure-context only — would throw on remote HTTP and
    // break the aux request before the try). Reporting is gated by db.showRequestStatus.
    const deferred = presetSelectsVertexDeferred(preset)
    const deferredMain = deferred && mode === 'model' && !!arg.realChatId && !!arg.chatId
    const genId = (deferred && !deferredMain ? undefined : arg.chatId) ?? `aux-${uuidv4()}`
    const statusKind = toRequestKind(mode)
    const reportStatus = statusEnabled() && !!genId
    const streaming = !deferred && resolvePresetStreaming(preset, arg)

    // Request logging wraps the transport, so the direct path and the
    // server-side job path are recorded identically — the job path had no
    // logging at all before, which is why a backend-call generation showed
    // "log deleted" in its per-message viewer. chatId carries genId because
    // that is the key the per-message viewer looks up (alertRequestData sends
    // genInfo.generationId).
    const logSource: RequestLogSource = arg.logSource ?? (arg.previewBody ? 'preview' : toLogSource(mode))
    const googleRateLimitRetry = isGoogleRateLimitRetryTarget(kind, preset.profileSnapshot.providerBaseId)
    const logScope = createRequestLogScope({
        category: 'llm',
        deduplicate429Bodies: googleRateLimitRetry,
        source: logSource,
        chatId: genId,
        generationId: genId,
        model: wireModel,
        provider: preset.profileSnapshot.providerBaseId,
        streaming,
    })
    const proxiedFetch = makeProxiedFetch(arg.chatId, (route) => logScope.setRoute(route))

    // Tool gating. Three guards:
    //  1) Per-preset opt-in (preset.toolUse, default OFF) — the hard regression
    //     guard: while off, this preset's requests stay text-only (streaming
    //     allowed) even for MCP users. One deliberate difference from "do
    //     nothing": the adapters strip any customBody-provided tools /
    //     tool_choice / toolConfig so OFF is a true text gate — a request that
    //     manually smuggled tool fields via customBody will lose them.
    //  2) Adapter-kind allowlist — only adapters whose tool wire is implemented.
    //  3) Capability gate: the profile must EXPLICITLY declare 'tools'. Stricter
    //     than the streaming convention (no `!caps` shortcut) so it matches the
    //     editor toggle's visibility — a capability-less custom profile (e.g.
    //     after a profile swap that kept toolUse) can never activate tools.
    const caps = preset.profileSnapshot.capabilities
    const supportsTools = preset.toolUse === true
        && TOOL_CAPABLE_ADAPTER_KINDS.includes(kind)
        && (caps?.includes('tools') ?? false)
    const tools = (supportsTools && arg.tools && arg.tools.length > 0)
        ? arg.tools.map(deferred ? (tool) => ({ name: tool.name, description: tool.description,
            parameters: safeStructuredClone(tool.inputSchema) }) : toAdapterToolDef)
        : undefined
    const canUseAnthropicBatch = isAnthropicPresetBatchCandidate(preset)
    // The prepared header stays authoritative; this cheap check keeps ordinary
    // Standard/Flex/Priority Vertex requests from being prepared twice.
    const maySelectVertexBatch = presetMaySelectVertexBatch(preset)

    // Server-side job routing (Stage 3, model-preset-server-side-requests.md):
    // toggle ON + no tools (the tool loop stays browser-bound) + not a preview.
    // The whole send pipeline rides jobs — a send is a sequential chain of
    // aux/main requests (input translate → memory summarization → main →
    // translate/emotion), and any link dying kills the send, so all links get
    // the reconnectable job transport:
    //   - main (realChatId present): keyed by chat.id, per-chat guard,
    //     journal recovered at boot as a chat message.
    //   - aux (no realChatId — design §4 rule 4): relay-only 'aux' job keyed
    //     by its unique genId (guard is a no-op); NEVER recovered — its
    //     journal is not a chat message. It rides only for the in-flight
    //     stream reattach, so a network blip mid-pipeline resumes in place.
    // makeJobFetch itself falls back to the proxied path when job creation
    // fails for infra reasons (network/404/5xx — e.g. older server); a 409
    // (chat already generating) surfaces as an error instead, since falling
    // back would double-generate. All defaults off → proxiedFetch →
    // byte-identical to the previous behavior.
    const useServerJob = !deferred && getDatabase().nodeOnlyServerSideRequests === true
        && !tools && !arg.previewBody
    const transportFetch = useServerJob
        ? makeJobFetch({
            realChatId: arg.realChatId ?? genId,
            generationId: genId,
            adapterKind: kind,
            model: wireModel,
            modelLabel: preset.name,
            inputTokens: arg.generationInfo?.inputTokens,
            outputTokens: arg.generationInfo?.outputTokens,
            maxContext: arg.generationInfo?.maxContext,
            jobKind: arg.realChatId ? 'main' : 'aux',
            streaming,
            escapeOutput: arg.escape === true,
            decoupledStreaming: streaming && preset.decoupledStreaming === true,
            isContinue: arg.continue === true,
            timeoutMs: (getDatabase().localNetworkTimeoutSec ?? 600) * 1000,
            fallbackFetch: proxiedFetch,
        })
        : proxiedFetch

    // Request logging wraps the transport, so the direct path and the
    // server-side job path are recorded identically — the job path had no
    // logging at all before, which is why a backend-call generation showed
    // "log deleted" in its per-message viewer. chatId carries genId because
    // that is the key the per-message viewer looks up (alertRequestData sends
    // genInfo.generationId). Cache housekeeping deliberately stays outside the
    // scope: it rides proxiedFetch directly, and admitting it would let a
    // cachedContents call land where the chat request's usage belongs.
    if (useServerJob) logScope.setRoute('job')
    const baseFetchImpl = withPresetInterceptors(logScope.wrap(transportFetch), preset.profileSnapshot, bodyIntercepterStore)

    // Google (AI Studio / Vertex) answers 429 RESOURCE_EXHAUSTED when shared
    // capacity is busy; re-send at a fixed interval until it clears or the
    // user stops. Each attempt runs the preset hooks once and logs the edited
    // body; a transport fallback within that attempt reuses it.
    const retriedFetch = googleRateLimitRetry
        ? withRateLimitRetry(baseFetchImpl, {
            onRetry: () => {
                if (reportStatus) safeStatus(() => markPhase(genId, 'retrying', Date.now()))
            },
        })
        : baseFetchImpl
    const fetchImpl = deferred ? retriedFetch : withDeferredMisrouteGuard(retriedFetch)

    // Vision gate: send attached images when the adapter implements image wire AND
    // either the profile declares the 'vision' capability OR the user opted in via
    // the preset's imageInput toggle (for profiles like ollama / openai-compatible
    // whose snapshot does not declare 'vision'). Additive — both branches default
    // off, so OFF is byte-identical to the prior text-only behavior.
    const supportsVision = presetSupportsVision(preset)

    // Anthropic prompt-cache mode (off / 5m / 1h) comes from the preset alone —
    // never the global classic db.claude1HourCaching. Breakpoints still ride on
    // message.cachePoint; this picks whether they are sent and their TTL. Shared
    // by the preview, the send/stream options, the Anthropic batch submission and
    // every tool-loop turn so all of them build the same body.
    const anthropicCacheTtl = kind === 'anthropic-messages' ? presetAnthropicCacheTtl(preset) : undefined

    // Gemini context caching: MAIN chat requests on the google-gemini adapter
    // (AI Studio key auth OR Vertex native service-account auth) — tool runs and
    // previews are excluded. Both auth kinds share the cachedContents wire; the
    // adapter derives the Studio-vs-Vertex URL/model shape from the prepared
    // chat URL, so the only difference here is admitting google-service-account.
    // The profile must EXPLICITLY declare the 'cache' capability (same gate the
    // editor toggle uses, ModelPresetSettings.svelte): a profile swap that kept
    // promptCaching.enabled but landed on a cache-less profile can never engage
    // caching — otherwise the cachedContents API would be hit every turn on a
    // model that does not support it.
    // Vertex-OpenAI stays out: it routes through openai-compatible, not this
    // adapter kind. The context carries everything the cache layer needs so the
    // adapter never reads the database (SSR rule). The state key is chat.id
    // (present for chats created in current versions; a chat without one is
    // simply not cached). All defaults off → cache undefined → requests
    // byte-identical to before.
    const cacheAuthKind = preset.profileSnapshot.auth.kind
    let cache: AdapterCacheContext | undefined
    if (!deferred && kind === 'google-gemini' && preset.promptCaching?.enabled && mode === 'model'
        && (caps?.includes('cache') ?? false)
        && !tools && !arg.previewBody
        && (cacheAuthKind === 'x-goog-api-key' || cacheAuthKind === 'google-service-account')) {
        const cacheChatKey = getCurrentChat()?.id
        if (cacheChatKey) {
            cache = {
                promptCaching: preset.promptCaching,
                chatKey: cacheChatKey,
                task: mode,
                presetId: preset.id,
                generationId: genId,
                // Always the direct proxied fetch, never the server-side job
                // fetch: a job is keyed to the chat (one at a time) and its
                // journal is replayed as a CHAT response at boot, so cache
                // housekeeping calls must not become jobs. Built without the
                // route reporter so a cachedContents call cannot relabel the
                // chat request's log entries.
                fetchImpl: makeProxiedFetch(arg.chatId),
            }
        }
    }

    // System/role normalization. The classic path always runs reformater() before
    // dispatch (~431); the preset path skipped it, so models without a native system
    // role (e.g. Ollama Gemma3) never saw bot/persona info folded into user turns.
    // Synthesize the relevant LLMFlags from the preset's ability toggles and reuse
    // reformater (which also honors db.systemRoleReplacement/ContentReplacement, also
    // previously ignored here). All toggles default off → flags = [hasFullSystemPrompt]
    // → reformater is a no-op (byte-identical to the prior preset behavior).
    //
    // Folding is gated on the LIVE adapter kind, not just the toggle: only literal-role
    // adapters (openai-compatible) may fold. anthropic-messages / google-gemini extract
    // system natively (collectSystemAndChat), so folding system→user would strip their
    // system instruction — and gating on `kind` also defuses a stale foldSystemPrompt
    // left over from a profile swap (its UI toggle is hidden on the new kind). Sequence
    // shaping (alternate role / user-first) is adapter-agnostic and applies to all kinds.
    const foldSystem = kind === 'openai-compatible' && preset.foldSystemPrompt === true
    const presetFlags: LLMFlags[] = []
    if (!foldSystem) presetFlags.push(LLMFlags.hasFullSystemPrompt)
    else if (preset.keepFirstSystemPrompt) presetFlags.push(LLMFlags.hasFirstSystemPrompt)
    if (preset.alternateRole) presetFlags.push(LLMFlags.requiresAlternateRole)
    if (preset.startWithUserInput) presetFlags.push(LLMFlags.mustStartWithUserInput)
    // Keep the preset formatter isolated from caller-owned messages, as on the classic path.
    // Also guarded: reformater runs outside the request try below, so a throw returns
    // a graceful fail instead of propagating (mirrors the previewBody/request catches).
    const hasDeferredToolHistory = deferred && arg.formated.some((m) => m.role === 'function')
    try {
        arg.formated = reformater(safeStructuredClone(arg.formated), presetFlags)
    } catch (err) {
        return { type: 'fail', result: err instanceof Error ? err.message : String(err), model: wireModel, modelLabel: preset.name, ...(deferred && { noRetry: true }) }
    }

    // Deferred is not a generateContent tier or a Vertex Batch operation. Once
    // selected, all failures are terminal here, including an out-of-date server.
    if (deferred) {
        const fail = (result: string): requestDataResponse => ({ type: 'fail', result, model: wireModel, modelLabel: preset.name, noRetry: true })
        try {
            if (!isVertexGeminiBatchProvider(kind, preset.profileSnapshot.providerBaseId)
                || preset.profileSnapshot.auth.kind !== 'google-service-account') {
                return fail('Gemini Deferred requires Vertex AI (Gemini Native) with a Google service account')
            }
            if (!arg.previewBody && (!isNodeServer || getDatabase().nodeOnlyServerSideRequests !== true)) {
                return fail('Gemini Deferred requires active Server-Side Requests on the Node server')
            }
            if (hasDeferredToolHistory) return fail('Gemini Deferred: contents cannot include tool history')
            if (arg.imageResponse) return fail('Gemini Deferred: imageResponse is not supported')
            if (abortSignal?.aborted) return fail('Aborted')
            const serviceAccountJson = credential?.apiKey
            try {
                if (!serviceAccountJson) throw new Error()
                parseServiceAccountJson(serviceAccountJson)
            } catch {
                return fail('Gemini Deferred requires valid Google service account JSON')
            }
            const messages = arg.formated.map(toDeferredAdapterMessage)
            // Interactions rejects assistant prefills. A Risu Continue starts a
            // new interaction using full history and a wire-only user prompt.
            if (arg.continue && messages.findLast((m) => m.role !== 'system')?.role === 'assistant') {
                messages.push({ role: 'user', content: '[Continue the last response]' })
            }
            const prepared = prepareGoogleChatRequestForDeferred(preset, messages, serviceAccountJson)
            const freeform = additionalParamsBodyOperations(preset.additionalParamsText)
            const baseBody = freeform.length ? buildUnauthenticatedRequest({
                preset: { ...preset, additionalParamsText: undefined }, serviceAccountJson,
            }).body : prepared.body
            const beforeCallerSchema = { ...prepared.body }
            const db = getDatabase()
            const callerSchema = arg.schema || (db.jsonSchemaEnabled ? db.jsonSchema : undefined)
            if (callerSchema) {
                let schema: unknown
                try {
                    schema = convertInterfaceToSchema(callerSchema)
                }
                catch { return fail(`Gemini Deferred: invalid ${arg.schema ? 'arg.schema' : 'jsonSchema'}`) }
                const config = prepared.body.generationConfig
                if (config != null && (typeof config !== 'object' || Array.isArray(config))) return fail('Gemini Deferred: invalid generationConfig')
                const generation = config as Record<string, unknown> | undefined
                if (generation?.responseSchema != null || generation?.responseJsonSchema != null) {
                    return fail(`Gemini Deferred: ${arg.schema ? 'arg.schema' : 'jsonSchema'} conflicts with generationConfig.response${generation.responseSchema != null ? '' : 'Json'}Schema`)
                }
                prepared.body.generationConfig = { ...generation, responseJsonSchema: schema }
            }
            const definitions = tools?.length ? deferredToolDefinitions(tools) : undefined
            const callerEdits = deferredParameterEdits(beforeCallerSchema, prepared.body)
            const convert = (value: GeminiPreparedRequest) => {
                const request = toVertexDeferredRequest(value, {
                    omitSampling: preset.deferredOmitUnsupportedSampling,
                    parameters: {
                        baseBody: freeform.length ? baseBody : beforeCallerSchema,
                        operations: [...freeform, ...callerEdits, ...deferredParameterEdits(prepared.body, value.body)],
                    },
                })
                // Only explicitly authorized tools from the caller may reach
                // the provider. Custom body or hook-provided tools were rejected
                // by the converter, never merged into this declaration list.
                if (definitions) request.body.tools = definitions
                return request
            }
            const warningsFor = (request: ReturnType<typeof convert>) => [
                ...(request.omitted.length ? [language.deferredOmittedSettings.replace('{fields}', request.omitted.join(', '))] : []),
                ...(preset.promptCaching?.enabled ? [language.deferredCacheSkipped] : []),
            ]
            if (arg.previewBody) {
                const request = convert(prepared)
                const warnings = warningsFor(request)
                const { url, method, headers, body } = request
                return { type: 'success', result: JSON.stringify({ url, method,
                    headers: { ...headers, ...redactHeaderValues(request.customHeaders) },
                    body: deferredInspectableBody(body), ...(warnings.length && { warnings }),
                }), model: prepared.modelId, modelLabel: preset.name }
            }
            // Apply the same GenerateContent body hooks as the other Gemini
            // routes, once, then validate/convert the intercepted body.
            const intercepted = await interceptPresetBatchBody(prepared, preset, abortSignal)
            const request = convert(intercepted)
            const extractJson = request.body.response_format
                ? (arg.extractJson ?? (db.jsonSchemaEnabled ? db.extractJson : undefined)) || undefined : undefined
            if (extractJson && (!extractJson.trim() || extractJson.length > 1024 || /[\x00-\x1f\x7f]/.test(extractJson))) {
                return fail('Gemini Deferred: invalid extractJson selector')
            }
            if (!await confirmCustomVertexEndpoint(request.baseUrl)) return fail(language.customVertexEndpointDeclined)
            const warnings = warningsFor(request)
            if (warnings.length) notifyInfo(warnings.join(' '))
            // Main chat tool chains keep the real chat id and the SAME real
            // generation id on every turn, so the per-chat guard and recovery
            // can tie the chain together. Auxiliary chains stay isolated from
            // chat recovery under their own synthetic ids.
            const auxChainId = definitions && !deferredMain ? `aux-${uuidv4()}` : undefined
            const seenCallIds = new Set<string>()
            const schemas = definitions && new Map(definitions.map((tool) => [tool.name, tool.parameters]))
            const onRequestLog = createBatchRequestLogger({ source: logSource, genId, model: prepared.modelId, provider: VERTEX_GEMINI_DEFERRED, route: () => 'job' })
            const submit = (body: Record<string, unknown>, previousJobId?: string) => submitVertexDeferredOnServer({
                request: { ...request, body }, credential: serviceAccountJson,
                chatId: auxChainId ?? (deferredMain ? arg.realChatId! : genId),
                generationId: auxChainId ? (previousJobId ? `aux-${uuidv4()}` : auxChainId) : genId,
                jobKind: deferredMain ? 'main' : 'aux',
                parseToolAction: schemas ? (journal) => parseDeferredToolAction(journal, schemas, seenCallIds) : undefined,
                previousJobId, model: prepared.modelId, preset, arg, extractJson, onRequestLog,
            })
            const response = await createPresetBatchJobResponse({
                preset, wireModel: prepared.modelId, chatId: deferredMain ? arg.realChatId : undefined,
                status: { report: reportStatus && deferredMain, genId, kind: statusKind }, abortSignal,
                abandonAfterMs: VERTEX_DEFERRED_TIMEOUT_MS + BATCH_STATUS_ABANDON_GRACE_MS,
                deferred: true,
                submit: () => submit(request.body),
                wrapToolLoop: definitions ? (firstJob) => {
                    let previousJobId = firstJob.id
                    const loop = createPresetBatchToolLoopJob<Record<string, unknown>>({
                        firstJob, providerLabel: 'Gemini Deferred', initialMessages: [],
                        maxSteps: MODEL_PRESET_MAX_TOOL_STEPS, formatReasoning: formatReasoningParts,
                        executeTool: async (call) => {
                            // The journal was validated in full before this MCP
                            // call. Keep tool args and calls out of persisted
                            // chat markers so a reopened tab can never replay.
                            const { text } = await executeModelPresetTool(arg, call, true)
                            return { text }
                        },
                        prepareNext: async (convo) => deferredToolResultBody(request.body, convo),
                        submitNext: async (body) => {
                            const next = await submit(body, previousJobId)
                            if (next.ok) previousJobId = next.job.id
                            return next
                        },
                    })
                    // Even concurrent callers must not execute an action twice.
                    let active: ReturnType<typeof loop.wait> | undefined
                    return decorateJob(loop, { wait: (options) => active ??= loop.wait(options) })
                } : undefined,
            }) ?? fail('Gemini Deferred requires a server with Deferred support')
            if (deferredMain || response.type !== 'job') return response
            const result = await resolveRequestJob(response, abortSignal)
            if (result.type === 'fail') return { ...result, noRetry: true }
            if (result.type === 'success') {
                const warning = deferredPartialWarning(result.finishReason)
                if (warning) notifyInfo(warning)
                return { ...result, noRetry: true }
            }
            return result
        } catch (err) {
            return fail(err instanceof Error ? err.message : String(err))
        } finally {
            void logScope.close()
        }
    }

    // Expand `<tool_call>` history into structured tool turns ONLY on the active
    // tool path. With tools off, fall back to the plain mapping so existing chats
    // behave exactly as before (literal passthrough; no tool-role messages that a
    // text-only adapter would reject). Guards regression P1#2. Image attachments
    // ride along in both branches, gated by supportsVision.
    const messages = tools
        ? await expandAdapterMessages(arg.formated, decodeToolCall, supportsVision)
        : arg.formated.map((m) => toAdapterMessage(m, supportsVision))

    // previewBody never calls the chat endpoint and never runs tools — it just
    // builds and returns the prepared request. (One caveat: a google-service-
    // account profile may still perform an OAuth token exchange during credential
    // resolution if its token cache is empty/expired — that exchange is not the
    // chat request. API-key profiles make no network call here.) Mirrors the
    // classic adapters' previewBody handling.
    if (arg.previewBody) {
        try {
            if (maySelectVertexBatch) {
                // A Vertex batch preview has a different wire shape (job create
                // body + JSONL input line); resolve it first and fall through to
                // the ordinary Gemini preview when the tier is not Batch.
                const vertexPrepared = await prepareGoogleChatRequest(preset, {
                    messages, tools, fetchImpl,
                }, credential, false)
                if (isVertexBatchHeaderValue(vertexPrepared.headers)) {
                    const target = resolveVertexGeminiBatchTarget(
                        vertexPrepared.url,
                        vertexPrepared.modelId,
                        readVertexBatchOutputUri(preset),
                    )
                    return {
                        type: 'success',
                        result: JSON.stringify(previewVertexGeminiBatchRequest(vertexPrepared, target)),
                        model: wireModel,
                        modelLabel: preset.name,
                    }
                }
            }
            // Mirror the real request's options so the preview shows the body that
            // would actually be sent (cache breakpoints included).
            const prepared = await previewModelPreset(kind, preset, {
                messages, tools, fetchImpl,
                anthropicCacheTtl,
            }, credential)
            if (shouldUsePreparedAnthropicPresetBatch(preset, prepared)) {
                return {
                    type: 'success',
                    result: JSON.stringify(previewAnthropicBatchRequest(prepared)),
                    model: wireModel,
                    modelLabel: preset.name,
                }
            }
            return {
                type: 'success',
                result: JSON.stringify({ url: prepared.url, body: prepared.body, headers: prepared.headers }),
                model: wireModel,
                modelLabel: preset.name,
            }
        } catch (err) {
            return { type: 'fail', result: err instanceof Error ? err.message : String(err), model: wireModel, modelLabel: preset.name }
        } finally {
            void logScope.close()
        }
    }

    try {
        if (canUseAnthropicBatch) {
            // The last transport fetchNative actually used (direct or proxy),
            // reported on the batch's log row like the scope does for others.
            let batchRoute: RequestLogRoute | undefined
            const batchFetchImpl = makeProxiedFetch(arg.chatId, (route) => { batchRoute = route })
            const batchOptions: AdapterChatOptions = {
                messages, tools, abortSignal: abortSignal ?? undefined, fetchImpl: batchFetchImpl,
                // Per-preset cache mode, exactly like the preview / send / stream
                // options above — never the global classic db.claude1HourCaching,
                // which belongs to the classic (non-preset) path only. Keeping the
                // batch submission on the same value as previewBody is what makes
                // the shown body and the submitted body match.
                anthropicCacheTtl,
            }
            const prepared = await prepareAnthropicChatRequest(
                preset,
                batchOptions,
                credential,
                false,
            )
            if (shouldUsePreparedAnthropicPresetBatch(preset, prepared)) {
                const batchPrepared = await interceptPresetBatchBody(prepared, preset, abortSignal)
                const batchLogger = createBatchRequestLogger({
                    source: logSource,
                    genId,
                    model: wireModel,
                    provider: preset.profileSnapshot.providerBaseId,
                    route: () => batchRoute,
                })
                // Server-side batches (toggle ON, no tools) survive a refresh
                // and keep polling/cancelling without the tab. Older servers
                // (or an unavailable endpoint) fall back to the browser path.
                if (useServerJob && arg.realChatId) {
                    const serverResponse = await createAnthropicPresetBatchJob(
                        preset,
                        batchOptions,
                        credential,
                        batchFetchImpl,
                        arg,
                        batchPrepared,
                        wireModel,
                        arg.realChatId,
                        { report: reportStatus, genId, kind: statusKind },
                        batchLogger,
                        true,
                        () => { batchRoute = 'job' },
                    )
                    if (serverResponse) return serverResponse
                }
                return await createAnthropicPresetBatchJob(
                    preset,
                    batchOptions,
                    credential,
                    batchFetchImpl,
                    arg,
                    batchPrepared,
                    wireModel,
                    arg.realChatId,
                    { report: reportStatus, genId, kind: statusKind },
                    batchLogger,
                )
            }
        }

        if (maySelectVertexBatch) {
            // Same proxied transport as the Anthropic branch: never the
            // server-side job fetch (a batch job owns its own lifecycle) and
            // never the log scope (status polls are not answers).
            let batchRoute: RequestLogRoute | undefined
            const batchFetchImpl = makeProxiedFetch(arg.chatId, (route) => { batchRoute = route })
            const batchOptions: AdapterChatOptions = {
                messages, tools, abortSignal: abortSignal ?? undefined, fetchImpl: batchFetchImpl,
                // The Gemini context cache is never used on the batch path.
            }
            const declined = (): requestDataResponse => ({ type: 'fail', result: language.customVertexEndpointDeclined,
                model: wireModel, modelLabel: preset.name, noRetry: true })
            // Ask before exchanging a live service-account credential, not
            // after prepareGoogleChatRequest has already minted its token.
            const candidate = buildUnauthenticatedRequest({ preset, serviceAccountJson:
                preset.profileSnapshot.auth.kind === 'google-service-account' ? credential?.apiKey : undefined })
            const approvedBase = vertexBatchEndpointFromChatUrl(candidate.url).apiRoot
            if (!await confirmCustomVertexEndpoint(approvedBase)) return declined()
            const prepared = await prepareGoogleChatRequest(preset, batchOptions, credential, false)
            if (isVertexBatchHeaderValue(prepared.headers)) {
                const batchPrepared = await interceptPresetBatchBody(prepared, preset, abortSignal)
                // Resolve the target before the status wrapper starts: a bad or
                // missing output URI is a preparation error like any other.
                const target = resolveVertexGeminiBatchTarget(
                    prepared.url,
                    prepared.modelId,
                    readVertexBatchOutputUri(preset),
                )
                if (canonicalVertexBase(target.endpoint.apiRoot) !== canonicalVertexBase(approvedBase)
                    && !await confirmCustomVertexEndpoint(target.endpoint.apiRoot)) return declined()
                const batchLogger = createBatchRequestLogger({
                    source: logSource,
                    genId,
                    model: wireModel,
                    provider: preset.profileSnapshot.providerBaseId,
                    route: () => batchRoute,
                })
                const authHeaders = createVertexBatchAuthHeaders(preset, credential)
                if (useServerJob && arg.realChatId) {
                    const serverResponse = await createVertexPresetBatchJob(
                        preset,
                        batchOptions,
                        credential,
                        batchFetchImpl,
                        arg,
                        batchPrepared,
                        target,
                        wireModel,
                        authHeaders,
                        arg.realChatId,
                        { report: reportStatus, genId, kind: statusKind },
                        batchLogger,
                        true,
                        () => { batchRoute = 'job' },
                    )
                    if (serverResponse) return serverResponse
                }
                return await createVertexPresetBatchJob(
                    preset,
                    batchOptions,
                    credential,
                    batchFetchImpl,
                    arg,
                    batchPrepared,
                    target,
                    wireModel,
                    authHeaders,
                    arg.realChatId,
                    { report: reportStatus, genId, kind: statusKind },
                    batchLogger,
                )
            }
        }

        // Tool runs always go non-streaming for now: the execute→re-request loop
        // needs the full structured response (tool_calls) each turn, and
        // streaming tool_call assembly is a later stage. Status is NOT reported
        // for the non-batch tool path in v1 (it bypasses the pump); see the toast infra note.
        if (tools) {
            const { result, toolsExecuted, finishReason } = await runModelPresetToolLoop(arg, preset, kind, credential, fetchImpl, messages, tools, abortSignal)
            // The tool loop issues one request per turn; each is its own log
            // entry and all of them flush together here.
            void logScope.close()
            return { type: 'success', result, model: wireModel, modelLabel: preset.name, toolExecuted: toolsExecuted, finishReason }
        }

        const useStreaming = resolvePresetStreaming(preset, arg)
        const options: AdapterChatOptions = {
            messages, abortSignal: abortSignal ?? undefined, fetchImpl, generationId: genId, cache,
            // Opt-in (System > Request Logs): without it a streamed response
            // reports no tokens at all, so chat usage statistics stay empty.
            collectStreamUsage: getDatabase().requestLogStreamUsage === true,
            anthropicCacheTtl,
        }
        if (reportStatus) {
            safeStatus(() => startStatus(genId, { kind: statusKind, label: preset.name, chatId: arg.realChatId, phase: 'connecting', now: Date.now() }))
        }
        if(useStreaming){
            const gen = streamModelPreset(kind, preset, options, credential)
            const stream = new ReadableStream<StreamResponseChunk>({
                start(controller){
                    return pumpPresetStream(gen, controller, {
                        intervalMs: STREAM_FLUSH_INTERVAL_MS,
                        formatReasoning: (text) => formatPresetReasoning([{ text }]),
                        onError: (err) => console.error('[ModelPreset] stream error', describeModelPresetError(err)),
                        // appendText owns the phase transition (thinking/responding)
                        // from which kind of text arrives, and recovers from 'stalled'
                        // when chunks resume — no local phase tracking needed here.
                        onDelta: reportStatus ? (delta) => safeStatus(() => {
                            const now = Date.now()
                            if (delta.reasoningDelta) appendText(genId, { thinking: delta.reasoningDelta }, now)
                            if (delta.textDelta) appendText(genId, { response: delta.textDelta }, now)
                        }) : undefined,
                        // Always registered: the request log needs the stream's
                        // end to attach the adapter's authoritative usage and
                        // flush, independent of whether the status toast is on.
                        onFinish: (outcome, lastUsage) => {
                            if (reportStatus) safeStatus(() => {
                                // A stream that ends via abort throws inside the
                                // generator → 'failed'; reclassify as 'aborted' so the
                                // toast shows "Cancelled" rather than an error.
                                const finalOutcome = outcome === 'failed' && abortSignal?.aborted ? 'aborted' : outcome
                                endStatus(genId, finalOutcome, {
                                    now: Date.now(),
                                    usage: toStatusUsage(lastUsage),
                                })
                            })
                            logScope.setUsage(toLogUsage(lastUsage))
                            void logScope.close()
                        },
                    })
                }
            })
            // Decoupled streaming: the wire request still streams (keeping the
            // provider's lenient streaming limits), but we drain the stream here
            // and return a single text result. The final chunk already holds the
            // full reasoning-prefixed text, so this matches the non-streaming
            // sendModelPreset return byte-for-byte — the chat renderer paints it
            // once instead of token-by-token.
            if(preset.decoupledStreaming){
                const { text, finishReason } = await collectStreamingReply(stream)
                return { type: 'success', result: text, finishReason, model: wireModel, modelLabel: preset.name }
            }
            // endStatus fires from the pump's onFinish once the consumer drains
            // the stream — NOT here, because the stream outlives this return.
            return { type: 'streaming', result: stream, model: wireModel, modelLabel: preset.name }
        }
        const response = await sendModelPreset(kind, preset, options, credential)
        logScope.setUsage(toLogUsage(response.usage))
        void logScope.close()
        if (reportStatus) {
            safeStatus(() => {
                endStatus(genId, 'done', {
                    now: Date.now(),
                    usage: toStatusUsage(response.usage),
                })
            })
        }
        return { type: 'success', result: formatPresetReasoning(response.reasoning) + response.text, finishReason: response.finishReason, model: wireModel, modelLabel: preset.name }
    } catch (err) {
        console.error('[ModelPreset] request failed', describeModelPresetError(err))
        // A throw before the stream started (or instead of it) means onFinish
        // never fires, so the failed entry is flushed here.
        void logScope.close()
        if (reportStatus) {
            // Distinguish a user cancel from a real failure for the status toast.
            const outcome = abortSignal?.aborted ? 'aborted' : 'failed'
            safeStatus(() => endStatus(genId, outcome, { now: Date.now(), error: outcome === 'failed' ? (err instanceof Error ? err.message : String(err)) : undefined }))
        }
        return {
            type: 'fail',
            result: err instanceof Error ? err.message : String(err),
            model: wireModel,
            modelLabel: preset.name,
            // The server-side job is still running (or another one holds the
            // chat): a re-send would only hit the per-chat guard again, so
            // spending the retry budget here just replaces the real failure
            // text with "busy" (issue #87).
            noRetry: err instanceof ModelJobBusyError || err instanceof ModelJobConnectionLostError
                // A Google 429 that survived the fixed-interval retry cap above:
                // another outer retry round would only repeat the whole cap.
                || (googleRateLimitRetry && err instanceof ModelPresetAdapterError && err.kind === 'rate-limit')
                || isDeferredMisrouteFailure(err),
        }
    }
}

// One-shot test request for the preset editor's "Test" tab. Sends a single
// user-supplied message through requestModelPreset so the credential resolution,
// adapter dispatch and error handling are byte-identical to a real chat request —
// only the prompt is caller-supplied and streaming/tools are forced off so the
// result is a single text reply. Not part of the chat flow; nothing is persisted.
export interface ModelPresetTestResult {
    ok: boolean
    message: string   // reply text on success, error message on failure
    latencyMs: number
}

export async function testModelPreset(preset: ModelPreset, message: string, abortSignal: AbortSignal = null): Promise<ModelPresetTestResult> {
    const arg: RequestDataArgumentExtended = {
        formated: [{ role: 'user', content: message }],
        bias: {},
        useStreaming: false,
        // Trial sends from the preset editor are tagged apart so they don't
        // land in the chat usage statistics.
        logSource: 'test',
    }
    const start = performance.now()
    let res: Exclude<requestDataResponse, { type: 'job' }>
    try {
        res = await resolveRequestJob(await requestModelPreset(arg, preset, abortSignal), abortSignal)
    } catch (err) {
        return {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            latencyMs: Math.round(performance.now() - start),
        }
    }
    const latencyMs = Math.round(performance.now() - start)
    // useStreaming:false + no tools guarantees a success/fail (never streaming/multiline),
    // but fall through defensively rather than asserting the union.
    if (res.type === 'success') {
        return { ok: true, message: res.result, latencyMs }
    }
    if (res.type === 'fail') {
        return { ok: false, message: res.result, latencyMs }
    }
    return { ok: false, message: 'Unexpected response type', latencyMs }
}

// Binds the real send + tool execution to the generic runToolLoop (kept in the
// adapter layer so it is unit-testable without request.ts's import graph).
// Mirrors the classic recursive path (openAI/requests.ts): the visible result
// interleaves model text with `<tool_call>` markers (encoded when
// rememberToolUsage is on) so the turn round-trips on the next request.
async function runModelPresetToolLoop(
    arg: RequestDataArgumentExtended,
    preset: ModelPreset,
    kind: AdapterKind,
    credential: AdapterCredential | undefined,
    fetchImpl: typeof fetch,
    messages: AdapterChatMessage[],
    tools: AdapterToolDef[],
    abortSignal: AbortSignal | null,
): Promise<{ result: string; toolsExecuted: boolean; finishReason?: string }> {
    // Tracks whether any tool actually ran, so the caller can block outer
    // success-path retries that would otherwise re-execute side-effecting tools.
    let finishReason: string | undefined
    let toolsExecuted = false
    const result = await runToolLoop(messages, {
        maxSteps: MODEL_PRESET_MAX_TOOL_STEPS,
        formatReasoning: formatPresetReasoning,
        abortSignal: abortSignal ?? undefined,
        send: (convo) => sendModelPreset(
            kind, preset,
            {
                messages: convo, tools, abortSignal: abortSignal ?? undefined, fetchImpl,
                // Tool turns are ordinary billed requests: without this the cache
                // mode silently drops back to the 5-minute default for the loop.
                anthropicCacheTtl: presetAnthropicCacheTtl(preset),
            },
            credential,
        ).then(response => {
            finishReason = response.finishReason
            return response
        }),
        executeTool: async (call) => {
            toolsExecuted = true
            const executed = await executeModelPresetTool(arg, call)
            // Persistence is best-effort: the tool already ran, so a failed
            // encode must not throw (the loop would otherwise drop later results,
            // and a propagated error could trigger an outer re-run). Skip the
            // round-trip marker on failure instead.
            let encoded: string | undefined
            if (arg.rememberToolUsage && executed.response.length > 0) {
                try {
                    encoded = await encodeToolCall({
                        call: { id: call.id, name: call.name, arg: call.arguments },
                        response: executed.response,
                    })
                } catch (e) {
                    console.error('[ModelPreset] tool-call persistence failed', e)
                }
            }
            return { text: executed.text, encoded }
        },
    })
    return { result, toolsExecuted, finishReason }
}

async function executeModelPresetTool(
    arg: RequestDataArgumentExtended,
    call: AdapterToolCall,
    redactErrors = false,
): Promise<{ text: string, response: RPCToolCallContent[] }> {
    const tool = (arg.tools ?? []).find(t => t.name === call.name)
    if (!tool) {
        return { text: redactErrors ? 'Tool is no longer available' : 'No tool found with name: ' + call.name, response: [] }
    }
    let parsedArgs: unknown
    try {
        parsedArgs = call.arguments ? JSON.parse(call.arguments) : {}
    } catch (e) {
        return { text: redactErrors ? 'Tool call has invalid JSON arguments' : 'Tool call has invalid JSON arguments: ' + (e instanceof Error ? e.message : String(e)), response: [] }
    }
    try {
        const response = await callTool(call.name, parsedArgs)
        const text = toolResponseText(response)
        return { text: text.length > 0 ? text : 'Tool call returned no text response', response }
    } catch (e) {
        return { text: redactErrors ? 'Tool call failed' : 'Tool call failed: ' + (e instanceof Error ? e.message : String(e)), response: [] }
    }
}


async function requestNovelAI(arg:RequestDataArgumentExtended):Promise<requestDataResponse>{
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel
    const temperature = arg.temperature
    const maxTokens = arg.maxTokens
    const biasString = arg.biasString
    const currentChar = getCurrentCharacter()
    const prompt = stringlizeNAIChat(formated, currentChar?.name ?? '', arg.continue)
    const abortSignal = arg.abortSignal
    let logit_bias_exp:{
        sequence: number[], bias: number, ensure_sequence_finish: false, generate_once: true
    }[] = []

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                error: "This model is not supported in preview mode"
            })
        }
    }

    for(let i=0;i<biasString.length;i++){
        const bia = biasString[i]
        const tokens = await tokenizeNum(bia[0])

        const tokensInNumberArray:number[] = []

        for(const token of tokens){
            tokensInNumberArray.push(token)
        }
        logit_bias_exp.push({
            sequence: tokensInNumberArray,
            bias: bia[1],
            ensure_sequence_finish: false,
            generate_once: true
        })
    }

    let prefix = 'vanilla'

    if(db.NAIadventure){
        prefix = 'theme_textadventure'
    }

    const gen = db.NAIsettings
    const payload = {
        temperature:temperature,
        max_length: maxTokens,
        min_length: 1,
        top_k: gen.topK,
        top_p: gen.topP,
        top_a: gen.topA,
        tail_free_sampling: gen.tailFreeSampling,
        repetition_penalty: gen.repetitionPenalty,
        repetition_penalty_range: gen.repetitionPenaltyRange,
        repetition_penalty_slope: gen.repetitionPenaltySlope,
        repetition_penalty_frequency: gen.frequencyPenalty,
        repetition_penalty_presence: gen.presencePenalty,
        generate_until_sentence: true,
        use_cache: false,
        use_string: true,
        return_full_text: false,
        prefix: prefix,
        order: [6, 2, 3, 0, 4, 1, 5, 8],
        typical_p: gen.typicalp,
        repetition_penalty_whitelist:[49256,49264,49231,49230,49287,85,49255,49399,49262,336,333,432,363,468,492,745,401,426,623,794,1096,2919,2072,7379,1259,2110,620,526,487,16562,603,805,761,2681,942,8917,653,3513,506,5301,562,5010,614,10942,539,2976,462,5189,567,2032,123,124,125,126,127,128,129,130,131,132,588,803,1040,49209,4,5,6,7,8,9,10,11,12],
        stop_sequences: [[49287], [49405]],
        bad_words_ids: NovelAIBadWordIds,
        logit_bias_exp: logit_bias_exp,
        mirostat_lr: gen.mirostat_lr ?? 1,
        mirostat_tau: gen.mirostat_tau ?? 0,
        cfg_scale: gen.cfg_scale ?? 1,
        cfg_uc: ""   
    }

    

      
    const body = {
        "input": prompt,
        "model": aiModel === 'novelai_kayra' ? 'kayra-v1' : 'clio-v1',
        "parameters":payload
    }

    const da = await globalFetch(aiModel === 'novelai_kayra' ? "https://text.novelai.net/ai/generate" : "https://api.novelai.net/ai/generate", {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        logModel: aiModel,
        body: body,
        headers: {
            "Authorization": "Bearer " + (arg.key ?? db.novelai.token)
        },
        abortSignal,
        chatId: arg.chatId,
    })

    if((!da.ok )|| (!da.data.output)){
        return {
            type: 'fail',
            result: (language.errors.httpError + `${JSON.stringify(da.data)}`)
        }
    }
    return {
        type: "success",
        result: unstringlizeChat(da.data.output, formated, currentChar?.name ?? '')
    }
}

async function requestOobaLegacy(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel
    const maxTokens = arg.maxTokens
    const currentChar = getCurrentCharacter()
    const useStreaming = arg.useStreaming
    const abortSignal = arg.abortSignal
    let streamUrl = db.textgenWebUIStreamURL.replace(/\/api.*/, "/api/v1/stream")
    let blockingUrl = db.textgenWebUIBlockingURL.replace(/\/api.*/, "/api/v1/generate")
    let bodyTemplate:{[key:string]:any} = {}
    const prompt = applyChatTemplate(formated)
    let stopStrings = getStopStrings(false)
    if(db.localStopStrings){
        stopStrings = db.localStopStrings.map((v) => {
            return risuChatParser(v.replace(/\\n/g, "\n"))
        })
    }

    bodyTemplate = {
        'max_new_tokens': db.maxResponse,
        'do_sample': db.ooba.do_sample,
        'temperature': (db.temperature / 100),
        'top_p': db.ooba.top_p,
        'typical_p': db.ooba.typical_p,
        'repetition_penalty': db.ooba.repetition_penalty,
        'encoder_repetition_penalty': db.ooba.encoder_repetition_penalty,
        'top_k': db.ooba.top_k,
        'min_length': db.ooba.min_length,
        'no_repeat_ngram_size': db.ooba.no_repeat_ngram_size,
        'num_beams': db.ooba.num_beams,
        'penalty_alpha': db.ooba.penalty_alpha,
        'length_penalty': db.ooba.length_penalty,
        'early_stopping': false,
        'truncation_length': maxTokens,
        'ban_eos_token': db.ooba.ban_eos_token,
        'stopping_strings': stopStrings,
        'seed': -1,
        add_bos_token: db.ooba.add_bos_token,
        topP: db.top_p,
        prompt: prompt
    }

    const headers = (aiModel === 'textgen_webui') ? {} : {
        'X-API-KEY': db.mancerHeader
    }

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                url: blockingUrl,
                body: bodyTemplate,
                headers: headers
            })      
        }
    }

    if(useStreaming){
        const oobaboogaSocket = new WebSocket(streamUrl);
        const statusCode = await new Promise((resolve) => {
            oobaboogaSocket.onopen = () => resolve(0)
            oobaboogaSocket.onerror = () => resolve(1001)
            oobaboogaSocket.onclose = ({ code }) => resolve(code)
        })
        if(abortSignal?.aborted || statusCode !== 0) {
            oobaboogaSocket.close()
            return ({
                type: "fail",
                result: abortSignal?.reason || `WebSocket connection failed to '${streamUrl}' failed!`,
            })
        }

        const close = () => {
            oobaboogaSocket.close()
        }
        const stream = new ReadableStream({
            start(controller){
                let readed = "";
                oobaboogaSocket.onmessage = (event) => {
                    const json = JSON.parse(event.data);
                    if (json.event === "stream_end") {
                        close()
                        controller.close()
                        return
                    }
                    if (json.event !== "text_stream") return
                    readed += json.text
                    controller.enqueue(readed)
                };
                oobaboogaSocket.send(JSON.stringify(bodyTemplate));
            },
            cancel(){
                close()
            }
        })
        oobaboogaSocket.onerror = close
        oobaboogaSocket.onclose = close
        abortSignal?.addEventListener("abort", close)

        return {
            type: 'streaming',
            result: stream
        }
    }

    const res = await globalFetch(blockingUrl, {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        body: bodyTemplate,
        headers: headers,
        abortSignal,
        chatId: arg.chatId
    })
    
    const dat = res.data as any
    if(res.ok){
        try {
            let result:string = dat.results[0].text ?? ''

            return {
                type: 'success',
                result: unstringlizeChat(result, formated, currentChar?.name ?? '')
            }
        } catch (error) {                    
            return {
                type: 'fail',
                result: (language.errors.httpError + `${error}`)
            }
        }
    }
    else{
        return {
            type: 'fail',
            result: (language.errors.httpError + `${JSON.stringify(res.data)}`)
        }
    }
}

async function requestOoba(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel
    const maxTokens = arg.maxTokens
    const temperature = arg.temperature
    const prompt = applyChatTemplate(formated)
    let stopStrings = getStopStrings(false)
    if(db.localStopStrings){
        stopStrings = db.localStopStrings.map((v) => {
            return risuChatParser(v.replace(/\\n/g, "\n"))
        })
    }
    let bodyTemplate:Record<string, any> = {
        'prompt': prompt,
        presence_penalty: arg.PresensePenalty || (db.PresensePenalty / 100),
        frequency_penalty: arg.frequencyPenalty || (db.frequencyPenalty / 100),
        logit_bias: {},
        max_tokens: maxTokens,
        stop: stopStrings,
        temperature: temperature,
        top_p: db.top_p,
    }

    const url = new URL(db.textgenWebUIBlockingURL)
    url.pathname = "/v1/completions"
    const urlStr = url.toString()

    const OobaBodyTemplate = db.reverseProxyOobaArgs
    const keys = Object.keys(OobaBodyTemplate)
    for(const key of keys){
        if(OobaBodyTemplate[key] !== undefined && OobaBodyTemplate[key] !== null && OobaParams.includes(key)){
            bodyTemplate[key] = OobaBodyTemplate[key]
        }
        else if(bodyTemplate[key]){
            delete bodyTemplate[key]
        }
    }

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                url: urlStr,
                body: bodyTemplate,
                headers: {}
            })      
        }
    }

    const response = await globalFetch(urlStr, {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        body: bodyTemplate,
        chatId: arg.chatId,
        abortSignal: arg.abortSignal
    })

    if(!response.ok){
        return {
            type: 'fail',
            result: (language.errors.httpError + `${JSON.stringify(response.data)}`)
        }
    }
    const text:string = response.data.choices[0].text ?? ''
    return {
        type: 'success',
        result: text.replace(/##\n/g, '')
    }
    
}

async function requestPlugin(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const db = getDatabase()
    const isV3Model = arg.aiModel.startsWith('pluginmodel:::')
    const responseModel = isV3Model ? arg.aiModel : 'custom'
    const logStarted = Date.now()
    let logWritten = false
    const logModel = isV3Model ? arg.aiModel : db.currentPluginProvider
    let providerForLog = logModel
    let providerArgForLog: unknown = {}
    const writeLog = (provider: string, requestBody: unknown, responseBody: string, success: boolean, streaming: boolean, extra: { aborted?: boolean, errorMessage?: string } = {}) => {
        if (arg.previewBody || logWritten) return
        logWritten = true
        try {
            recordRequestLog({
                timestamp: logStarted,
                category: 'llm',
                source: 'plugin',
                chatId: arg.chatId,
                model: logModel,
                provider,
                url: `plugin://${provider}`,
                method: 'POST',
                success,
                streaming,
                durationMs: Date.now() - logStarted,
                requestBody: stripInlineMedia(JSON.stringify(requestBody)),
                responseBody: stripInlineMedia(responseBody),
                aborted: extra.aborted,
                errorMessage: extra.errorMessage,
            })
        } catch {}
    }
    try {
        const formated = arg.formated
        const maxTokens = arg.maxTokens
        const bias = arg.biasString
        const model = isV3Model ? arg.aiModel.replace('pluginmodel:::', '') : db.currentPluginProvider
        providerForLog = model
        const v2Function = pluginV2.providers.get(model)

        if(arg.previewBody){
            return {
                type: 'success',
                result: JSON.stringify({
                    error: "Plugin is not supported in preview mode"
                })
            }
        }
    
        const providerArg = v2Function ? applyParameters({
            prompt_chat: formated,
            mode: arg.mode,
            bias: [],
            max_tokens: maxTokens,
        }, [
            'frequency_penalty','min_p','presence_penalty','repetition_penalty','top_k','top_p','temperature'
        ], {}, arg.mode, {
            modelId: arg.aiModel
        }) : {
            bias: bias,
            prompt_chat: formated,
            temperature: (db.temperature / 100),
            max_tokens: maxTokens,
            presence_penalty: (db.PresensePenalty / 100),
            frequency_penalty: (db.frequencyPenalty / 100)
        }
        providerArgForLog = providerArg
        const d: PluginV2ProviderResult = v2Function ? (await v2Function(providerArg as any, arg.abortSignal)) : await pluginProcess(providerArg)
    
        if(!d){
            writeLog(model, providerArg, language.errors.unknownModel, false, false)
            return {
                type: 'fail',
                result: (language.errors.unknownModel),
                model: responseModel
            }
        }
        else if(!d.success){
            const content = d.content instanceof ReadableStream ? await (new Response(d.content)).text() : d.content
            writeLog(model, providerArg, content, false, d.content instanceof ReadableStream)
            return {
                type: 'fail',
                result: content,
                noRetry: d.noRetry === true,
                model: responseModel
            }
        }
        else if(d.content instanceof ReadableStream){
    
            let fullText = ''
            const piper = new TransformStream<string, StreamResponseChunk>(  {
                transform(chunk, control) {
                    fullText += chunk
                    control.enqueue({
                        "0": fullText
                    })
                },
                flush() {
                    writeLog(model, providerArg, fullText, !arg.abortSignal?.aborted, true, {
                        aborted: arg.abortSignal?.aborted,
                    })
                }
            })
            arg.abortSignal?.addEventListener('abort', () => {
                writeLog(model, providerArg, fullText, false, true, { aborted: true })
            }, { once: true })
    
            return {
                type: 'streaming',
                result: d.content.pipeThrough(piper),
                model: responseModel
            }
        }
        else{
            writeLog(model, providerArg, d.content ?? '', true, false)
            return {
                type: 'success',
                result: d.content ?? '',
                model: responseModel
            }
        }   
    } catch (error) {
        console.error(error)
        writeLog(providerForLog, providerArgForLog, '', false, false, { aborted: arg.abortSignal?.aborted, errorMessage: `${error}` })
        return {
            type: 'fail',
            result: `Plugin Error from ${db.currentPluginProvider}: ` + JSON.stringify(error),
            model: responseModel
        }
    }
}

async function requestEcho(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const db = getDatabase()
    const delay = db.echoDelay ?? 0
    const message = db.echoMessage ?? "Echo Message"

    if(delay > 0){
        await sleep(delay * 1000)
    }

    return {
        type: 'success',
        result: message
    }
}

async function requestKobold(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const maxTokens = arg.maxTokens
    const abortSignal = arg.abortSignal

    const prompt = applyChatTemplate(formated)
    const url = new URL(db.koboldURL)
    if(url.pathname.length < 3){
        url.pathname = 'api/v1/generate'
    }

    const body = applyParameters({
        "prompt": prompt,
        max_length: maxTokens,
        max_context_length: db.maxContext,
        n: 1
    }, [
        'temperature',
        'top_p',
        'repetition_penalty',
        'top_k',
        'top_a'
    ], {
        'repetition_penalty': 'rep_pen'
    }, arg.mode, {
        modelId: arg.aiModel
    }) as KoboldGenerationInputSchema

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                url: url.toString(),
                body: body,
                headers: {}
            })      
        }
    }
    
    const da = await globalFetch(url.toString(), {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        method: "POST",
        body: body,
        headers: {
            "content-type": "application/json",
        },
        abortSignal,
        chatId: arg.chatId
    })

    if(!da.ok){
        return {
            type: "fail",
            result: (typeof da.data === 'string') ? da.data : JSON.stringify(da.data),
            noRetry: true
        }
    }

    const data = da.data
    return {
        type: 'success',
        result: data.results[0].text
    }
}

async function requestNovelList(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {

    const formated = arg.formated
    const db = getDatabase()
    const maxTokens = arg.maxTokens
    const temperature = arg.temperature
    const biasString = arg.biasString
    const currentChar = getCurrentCharacter()
    const aiModel = arg.aiModel
    const auth_key = db.novellistAPI;
    const api_server_url = 'https://api.tringpt.com/';
    const logit_bias:string[] = []
    const logit_bias_values:string[] = []
    for(let i=0;i<biasString.length;i++){
        const bia = biasString[i]
        logit_bias.push(bia[0])
        logit_bias_values.push(bia[1].toString())
    }
    const headers = {
        'Authorization': `Bearer ${auth_key}`,
        'Content-Type': 'application/json'
    };
    
    const send_body = {
        text: stringlizeAINChat(formated, currentChar?.name ?? '', arg.continue),
        length: maxTokens,
        temperature: temperature,
        top_p: db.ainconfig.top_p,
        top_k: db.ainconfig.top_k,
        rep_pen: db.ainconfig.rep_pen,
        top_a: db.ainconfig.top_a,
        rep_pen_slope: db.ainconfig.rep_pen_slope,
        rep_pen_range: db.ainconfig.rep_pen_range,
        typical_p: db.ainconfig.typical_p,
        badwords: db.ainconfig.badwords,
        model: aiModel === 'novellist_damsel' ? 'damsel' : 'supertrin',
        stoptokens: ["「"].join("<<|>>") + db.ainconfig.stoptokens,
        logit_bias: (logit_bias.length > 0) ? logit_bias.join("<<|>>") : undefined,
        logit_bias_values: (logit_bias_values.length > 0) ? logit_bias_values.join("|") : undefined,
    };


    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                url: api_server_url + '/api',
                body: send_body,
                headers: headers
            })      
        }
    }
    const response = await globalFetch(arg.customURL ?? api_server_url + '/api', {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        method: 'POST',
        headers: headers,
        body: send_body,
        chatId: arg.chatId,
        abortSignal: arg.abortSignal
    });

    if(!response.ok){
        return {
            type: 'fail',
            result: response.data
        }
    }

    if(response.data.error){
        return {
            'type': 'fail',
            'result': `${response.data.error.replace("token", "api key")}`
        }
    }

    const result = response.data.data[0];
    const unstr = unstringlizeAIN(result, formated, currentChar?.name ?? '')
    return {
        'type': 'multiline',
        'result': unstr
    }
}

async function requestOllama(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                error: "Preview body is not supported for Ollama"
            })
        }
    }

    const logScope = createRequestLogScope({
        category: 'llm',
        source: arg.logSource ?? toLogSource(arg.mode),
        chatId: arg.chatId,
        model: db.ollamaModel,
        provider: 'ollama',
        streaming: true,
    })
    const ollama = new Ollama({
        host: db.ollamaURL,
        fetch: logScope.wrap(globalThis.fetch.bind(globalThis)),
    })

    const messages = []
    for (const v of formated) {
        if (v.role === 'assistant' || v.role === 'user' || v.role === 'system') {
            messages.push({
                role: v.role,
                content: v.content
            })
        }
    }

    let response: any
    try {
        response = await ollama.chat({
            model: db.ollamaModel,
            messages: messages,
            stream: true
        })
    } catch (error) {
        void logScope.close()
        throw error
    }

    const readableStream = new ReadableStream<StreamResponseChunk>({
        async start(controller){
            try {
                for await(const chunk of response){
                    controller.enqueue({
                        "0": chunk.message.content
                    })
                }
                controller.close()
            } catch (error) {
                controller.error(error)
                throw error
            } finally {
                void logScope.close()
            }
        }
    })

    return {
        type: 'streaming',
        result: readableStream
    }
}

async function requestCohere(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel

    let lastChatPrompt = ''
    let preamble = ''

    let lastChat = formated[formated.length-1]
    if(lastChat.role === 'user'){
        lastChatPrompt = lastChat.content
        formated.pop()
    }
    else{
        while(lastChat.role !== 'user'){
            lastChat = formated.pop()
            if(!lastChat){
                return {
                    type: 'fail',
                    result: 'Cohere requires a user message to generate a response'
                }
            }
            lastChatPrompt = (lastChat.role === 'user' ? '' : `${lastChat.role}: `) + '\n' + lastChat.content + lastChatPrompt
        }
    }

    const firstChat = formated[0]
    if(firstChat.role === 'system'){
        preamble = firstChat.content
        formated.shift()
    }

    //reformat chat

    let body = applyParameters({
        message: lastChatPrompt,
        chat_history: formated.map((v) => {
            if(v.role === 'assistant'){
                return {
                    role: 'CHATBOT',
                    message: v.content
                }
            }
            if(v.role === 'system'){
                return {
                    role: 'SYSTEM',
                    message: v.content
                }
            }
            if(v.role === 'user'){
                return {
                    role: 'USER',
                    message: v.content
                }
            }
            return null
        }).filter((v) => v !== null).filter((v) => {
            return v.message
        }),
    }, [
        'temperature', 'top_k', 'top_p', 'presence_penalty', 'frequency_penalty'
    ], {
        'top_k': 'k',
        'top_p': 'p',
    }, arg.mode, {
        modelId: arg.aiModel
    })

    if(aiModel !== 'cohere-command-r-03-2024' && aiModel !== 'cohere-command-r-plus-04-2024'){
        body.safety_mode = "NONE"
    }
    
    if(preamble){
        if(body.chat_history.length > 0){
            body.preamble = preamble
        }
        else{
            body.message = `system: ${preamble}`
        }
    }

    console.log(body)

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                url: arg.customURL ?? 'https://api.cohere.com/v1/chat',
                body: body,
                headers: {
                    "Authorization": "Bearer " + (arg.key ?? db.cohereAPIKey),
                    "Content-Type": "application/json"
                }
            })
        }
    }

    const res = await globalFetch(arg.customURL ?? 'https://api.cohere.com/v1/chat', {
        logCategory: 'llm',
        logSource: arg.logSource ?? toLogSource(arg.mode),
        method: "POST",
        headers: {
            "Authorization": "Bearer " + (arg.key ?? db.cohereAPIKey),
            "Content-Type": "application/json"
        },
        body: body,
        abortSignal: arg.abortSignal
    })

    if(!res.ok){
        return {
            type: 'fail',
            result: JSON.stringify(res.data)
        }
    }

    const result = res?.data?.text
    if(!result){
        return {
            type: 'fail',
            result: JSON.stringify(res.data)
        }
    }

    return {
        type: 'success',
        result: result
    }
 
}


async function requestHorde(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel
    const currentChar = getCurrentCharacter()
    const abortSignal = arg.abortSignal

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                error: "Preview body is not supported for Horde"
            })
        }
    }

    const prompt = applyChatTemplate(formated)

    const realModel = aiModel.split(":::")[1]

    const argument = {
        "prompt": prompt,
        "params": {
            "n": 1,
            "max_context_length": db.maxContext + 100,
            "max_length": db.maxResponse,
            "singleline": false,
            "temperature": db.temperature / 100,
            "top_k": db.top_k,
            "top_p": db.top_p,
        },
        "trusted_workers": false,
        "workerslow_workers": true,
        "_blacklist": false,
        "dry_run": false,
        "models": [realModel, realModel.trim(), ' ' + realModel, realModel + ' ']
    }

    if(realModel === 'auto'){
        delete argument.models
    }

    let apiKey = '0000000000'
    if(db.hordeConfig.apiKey.length > 2){
        apiKey = db.hordeConfig.apiKey
    }

    const hordeUrl = "https://stablehorde.net/api/v2/generate/text/async"
    const hordeStarted = Date.now()
    const da = await fetch(hordeUrl, {
        body: JSON.stringify(argument),
        method: "POST",
        headers: {
            "content-type": "application/json",
            "apikey": apiKey
        },
        signal: abortSignal
    })
    const hordeText = await da.text()
    try {
        recordRequestLog({
            timestamp: hordeStarted,
            category: 'llm',
            source: arg.logSource ?? toLogSource(arg.mode),
            chatId: arg.chatId,
            model: realModel,
            provider: 'horde',
            url: hordeUrl,
            method: 'POST',
            status: da.status,
            success: da.status === 202,
            aborted: abortSignal?.aborted,
            streaming: false,
            durationMs: Date.now() - hordeStarted,
            requestBody: stripInlineMedia(JSON.stringify(argument)),
            responseBody: stripInlineMedia(hordeText),
        })
    } catch {}

    if(da.status !== 202){
        return {
            type: "fail",
            result: hordeText
        }
    }

    const json:{
        id:string,
        kudos:number,
        message:string
    } = JSON.parse(hordeText)

    let warnMessage = ""
    if(json.message){
        warnMessage = "with " + json.message
    }

    while(true){
        await sleep(2000)
        const data = await (await fetch("https://stablehorde.net/api/v2/generate/text/status/" + json.id)).json()
        if(!data.is_possible){
            fetch("https://stablehorde.net/api/v2/generate/text/status/" + json.id, {
                method: "DELETE"
            })
            return {
                type: 'fail',
                result: "Response not possible" + warnMessage,
                noRetry: true
            }
        }
        if(data.done && Array.isArray(data.generations) && data.generations.length > 0){
            const generations:{text:string}[] = data.generations
            if(generations && generations.length > 0){
                return {
                    type: "success",
                    result: unstringlizeChat(generations[0].text ?? '', formated, currentChar?.name ?? '')
                }
            }
            return {
                type: 'fail',
                result: "No Generations when done",
                noRetry: true
            }
        }
    }
}

async function requestWebLLM(arg:RequestDataArgumentExtended):Promise<requestDataResponse> {
    const formated = arg.formated
    const db = getDatabase()
    const aiModel = arg.aiModel
    const currentChar = getCurrentCharacter()
    const maxTokens = arg.maxTokens
    const temperature = arg.temperature
    const realModel = aiModel.split(":::")[1]
    const prompt = applyChatTemplate(formated)

    if(arg.previewBody){
        return {
            type: 'success',
            result: JSON.stringify({
                error: "Preview body is not supported for WebLLM"
            })
        }
    }
    const v = await runTransformers(prompt, realModel, {
        temperature: temperature,
        max_new_tokens: maxTokens,
        top_k: db.ooba.top_k,
        top_p: db.ooba.top_p,
        repetition_penalty: db.ooba.repetition_penalty,
        typical_p: db.ooba.typical_p,
    } as any)
    return {
        type: 'success',
        result: unstringlizeChat((v.generated_text as string) ?? '', formated, currentChar?.name ?? '')
    }
}

export interface KoboldSamplerSettingsSchema {
    rep_pen?: number;
    rep_pen_range?: number;
    rep_pen_slope?: number;
    top_k?: number;
    top_a?: number;
    top_p?: number;
    tfs?: number;
    typical?: number;
    temperature?: number;
}

export interface KoboldGenerationInputSchema extends KoboldSamplerSettingsSchema {
    prompt: string;
    use_memory?: boolean;
    use_story?: boolean;
    use_authors_note?: boolean;
    use_world_info?: boolean;
    use_userscripts?: boolean;
    soft_prompt?: string;
    max_length?: number;
    max_context_length?: number;
    n: number;
    disable_output_formatting?: boolean;
    frmttriminc?: boolean;
    frmtrmblln?: boolean;
    frmtrmspch?: boolean;
    singleline?: boolean;
    disable_input_formatting?: boolean;
    frmtadsnsp?: boolean;
    quiet?: boolean;
    sampler_order?: number[];
    sampler_seed?: number;
    sampler_full_determinism?: boolean;
}

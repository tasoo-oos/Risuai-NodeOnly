// The batch status wrapper is provider-neutral (see batchStatusJob.ts). The
// Anthropic names stay exported as aliases for existing callers and tests.
export {
    BATCH_STATUS_ABANDON_GRACE_MS as ANTHROPIC_BATCH_STATUS_ABANDON_GRACE_MS,
    wrapBatchStatusJob as wrapAnthropicBatchStatusJob,
} from './batchStatusJob'

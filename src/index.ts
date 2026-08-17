/**
 * wechat-ilink-photon-sdk
 *
 * A Spectrum (Photon) provider for the WeChat iLink bot protocol, with durable
 * claim-before-emit inbound and per-contact conversations.
 */

// Provider
export { wechatIlink } from "./provider.js";

// Runtime (exported for advanced/embedded use and testing)
export { IlinkRuntime } from "./runtime.js";

// Login
export { runQRLogin } from "./login.js";
export type { RunQRLoginOptions } from "./login.js";

// State store: interface + in-memory implementation
export { InMemoryIlinkStateStore } from "./store-memory.js";
export type { InMemoryStoreOptions } from "./store-memory.js";

// Config, store contract, records, errors
export {
  wechatIlinkConfigSchema,
  ContextTokenMissingError,
  SessionExpiredError,
} from "./types.js";
export type {
  WeChatIlinkConfig,
  WeChatIlinkConfigInput,
  IlinkStateStore,
  IlinkCredentials,
  ClaimBatch,
  ClaimResult,
  ClaimedMessage,
  FilteredMessage,
  OutboundReceiptState,
  OutboundReceiptPreparation,
  OutboundReceiptSettlement,
  OutboundReceiptMatch,
  HealthSnapshot,
  SessionState,
  IlinkInbound,
} from "./types.js";

// Building blocks (exported for testing and custom pipelines)
export { deterministicMessageKey } from "./keys.js";
export {
  classifyInboundProvenance,
  filterInbound,
  hasBotRecipientDirectionHint,
} from "./filters.js";
export type {
  FilterVerdict,
  InboundGateContext,
  InboundProvenance,
} from "./filters.js";
export { messageToContent } from "./content.js";
export type { ContentMapOptions } from "./content.js";
export { deliverContent } from "./send.js";

// Re-exported protocol surface from the embedded iLink client
export {
  ApiClient,
  DEFAULT_BASE_URL,
  CDN_BASE_URL,
  DEFAULT_BOT_TYPE,
  DEFAULT_CHANNEL_VERSION,
  DEFAULT_BOT_AGENT,
  ILINK_APP_ID,
  LongPollTimeoutError,
  IlinkApiError,
  loginWithQRCode,
  normalizeAccountId,
  MessageType,
  MessageItemType,
  MessageState,
  TypingStatus,
  UploadMediaType,
} from "./ilink/index.js";
export type {
  WeixinMessage,
  MessageItem,
  GetUpdatesResp,
  SendMessageReq,
  SendMessageResp,
  SendMessageLifecycle,
  SendMessageOutcome,
  LoginResult,
  QRLoginOptions,
} from "./ilink/index.js";

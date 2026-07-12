/**
 * Shared test helpers: message builders, a collecting emit, and a poll-wait.
 */
import {
  MessageItemType,
  MessageState,
  MessageType,
  wechatIlinkConfigSchema,
} from "../src/index.js";
import type {
  IlinkInbound,
  IlinkStateStore,
  WeChatIlinkConfig,
  WeixinMessage,
} from "../src/index.js";

let seqCounter = 100;

export function userText(
  text: string,
  overrides: Partial<WeixinMessage> = {},
): WeixinMessage {
  return {
    seq: seqCounter++,
    from_user_id: "u1",
    to_user_id: "bot@im.bot",
    message_type: MessageType.USER,
    message_state: MessageState.FINISH,
    create_time_ms: 1_700_000_000_000,
    context_token: "ctx-u1",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
    ...overrides,
  };
}

export function config(
  store: IlinkStateStore,
  overrides: Partial<WeChatIlinkConfig> = {},
): WeChatIlinkConfig {
  return wechatIlinkConfigSchema.parse({
    store,
    lineRef: "wechat-test",
    ...overrides,
  });
}

/** An emit that records every record and lets tests await counts. */
export function collectingEmit(): {
  emit: (r: IlinkInbound) => Promise<void>;
  records: IlinkInbound[];
} {
  const records: IlinkInbound[] = [];
  return {
    records,
    emit: async (r) => {
      records.push(r);
    },
  };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 4000, intervalMs = 10 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("waitFor: condition not met before timeout");
}

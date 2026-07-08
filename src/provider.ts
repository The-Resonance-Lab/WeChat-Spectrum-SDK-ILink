/**
 * The WeChat iLink provider for Spectrum.
 *
 * Wraps the iLink bot protocol as a first-class Spectrum platform. Each inbound
 * message carries the individual sender's iLink user id, so the Spectrum
 * runtime keeps a separate conversation per person.
 *
 * Durability lives in a caller-supplied `IlinkStateStore` (the iLink client
 * persists nothing). Inbound uses a claim-before-emit loop so a crash never
 * loses a message; the app acks each message out-of-band via the
 * `ackDispatched` action after it is durably handled.
 *
 * @example
 * ```ts
 * import { Spectrum } from "@spectrum-ts/core";
 * import { wechatIlink, InMemoryIlinkStateStore } from "wechat-ilink-photon-sdk";
 *
 * const store = new InMemoryIlinkStateStore({ credentials });
 * const app = await Spectrum({ providers: [wechatIlink.config({ store })] });
 * for await (const [space, message] of app.messages) {
 *   await space.send(`echo: ${message.text}`);
 *   await wechatIlink(app).ackDispatched(message.id);
 * }
 * ```
 */
import { definePlatform, stream } from "@spectrum-ts/core";
import { z } from "zod";
import { IlinkRuntime } from "./runtime.js";
import { wechatIlinkConfigSchema } from "./types.js";
import type { IlinkInbound } from "./types.js";

// definePlatform cannot infer the client type from a class as large as
// IlinkRuntime (its surface references the Content union), so `ctx.client`
// arrives typed as `unknown`. The runtime IS what createClient returns, so a
// cast is sound; the rest of each ctx stays correctly typed.
type Ctx = { client: unknown };
const runtimeOf = (ctx: Ctx): IlinkRuntime => ctx.client as IlinkRuntime;

export const wechatIlink = definePlatform("WeChatIlink", {
  config: wechatIlinkConfigSchema,
  message: {
    schema: z.object({
      fromUserId: z.string().optional(),
      credentialKey: z.string().optional(),
      msgType: z.number().optional(),
    }),
  },
  space: {
    schema: z.object({ lineRef: z.string(), credentialKey: z.string().optional() }),
    get: async ({ input, config }) => ({ id: input.id, lineRef: config.lineRef }),
    create: async ({ input, config }) => {
      const target = input.users[0];
      if (!target) {
        throw new Error(
          "WeChat iLink: cannot create a space without a target user.",
        );
      }
      return { id: target.id, lineRef: config.lineRef };
    },
  },
  lifecycle: {
    // MUST NOT throw: a throwing createClient rejects the whole Spectrum app
    // (iMessage included). Missing credentials start degraded and self-heal.
    createClient: async ({ config }) => new IlinkRuntime(config),
    destroyClient: async (ctx) => {
      await runtimeOf(ctx).stop();
    },
  },
  user: {
    resolve: async ({ input }) => ({ id: input.userID }),
  },
  messages(ctx) {
    const client = runtimeOf(ctx);
    return stream<IlinkInbound>((emit, end) => {
      client.start(emit, end);
      return async () => {
        await client.stop();
      };
    });
  },
  actions: {
    /**
     * Durably mark a message dispatched. Call this after the message has been
     * committed downstream (e.g. claimed into a webhook table) — it is the
     * out-of-band ack the Spectrum stream contract does not provide.
     */
    ackDispatched: async (ctx: Ctx, key: string) => {
      await runtimeOf(ctx).ackDispatched(key);
    },
    /** A point-in-time health view for heartbeat wiring and ops. */
    healthSnapshot: async (ctx: Ctx) => runtimeOf(ctx).healthSnapshot(),
  },
  send: async (ctx) => {
    const { content, space } = ctx;
    if (content.type === "typing") {
      await runtimeOf(ctx).sendTyping(space.id, content.state);
      return;
    }
    if (content.type === "read") {
      // Fire-and-forget control content iLink does not expose — no-op.
      return;
    }
    const id = await runtimeOf(ctx).send(space.id, content);
    return {
      id,
      content,
      space: { id: space.id },
      timestamp: new Date(),
    };
  },
});

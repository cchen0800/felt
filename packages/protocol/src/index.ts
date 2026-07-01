import { z } from "zod";

/**
 * @felt/protocol — the single source of truth for every message on the wire.
 * Both the server and the web client import these Zod schemas, so a mismatch
 * is a compile error, and every inbound frame is validated at the edge.
 *
 * Phase 0 is an echo channel that proves the realtime pipe end-to-end
 * (browser -> Caddy -> Cloudflare tunnel -> Fastify). The real poker
 * protocol (docs/PLAN.md §7) replaces this in Phase 1.
 */

/** Client -> Server. */
export const ClientMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("ping"), text: z.string().max(500) }),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

/** Server -> Client. */
export const ServerMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), serverNow: z.number() }),
  z.object({ t: z.literal("pong"), text: z.string(), serverNow: z.number() }),
  z.object({ t: z.literal("error"), code: z.string(), msg: z.string() }),
]);
export type ServerMsg = z.infer<typeof ServerMsg>;

export const parseClientMsg = (raw: unknown): ClientMsg => ClientMsg.parse(raw);
export const parseServerMsg = (raw: unknown): ServerMsg => ServerMsg.parse(raw);

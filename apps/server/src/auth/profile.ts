import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { env } from "../env";
import { MAX_AVATAR_INPUT_BYTES, processAvatar } from "./avatar";
import { SESSION_COOKIE } from "./routes";
import type { AuthService } from "./service";
import type { User } from "./store";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Authenticated profile API: who am I, claim/change a username, upload/replace the
 * avatar, and serve avatar blobs. Every state-changing route requires the custom
 * `X-Felt-CSRF` header — a cross-site form can't set custom headers, and a
 * cross-origin fetch that tries is stopped by CORS (origin-locked to PUBLIC_ORIGIN),
 * so this closes CSRF while the session cookie stays SameSite=Lax for the OAuth
 * redirect. Avatar serving is public but keyed by the opaque avatar_key (no userId).
 */

/** Resolve the caller's session to a user, or send 401 and return null. */
async function requireUser(req: FastifyRequest, reply: FastifyReply, auth: AuthService): Promise<User | null> {
  const user = await auth.userForSession(req.cookies[SESSION_COOKIE]);
  if (!user) {
    reply.code(401).send({ error: "unauthenticated" });
    return null;
  }
  return user;
}

/** State-changing requests must carry the anti-CSRF header. */
function csrfOk(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.headers["x-felt-csrf"] != null) return true;
  reply.code(403).send({ error: "missing csrf header" });
  return false;
}

async function mePayload(auth: AuthService, user: User) {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    avatarUrl: await auth.avatarUrlForUser(user),
    needsUsername: user.username == null,
  };
}

const RL = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

export function registerProfileRoutes(app: FastifyInstance, auth: AuthService): void {
  app.get("/auth/me", async (req, reply) => {
    const user = await requireUser(req, reply, auth);
    if (!user) return;
    return reply.send(await mePayload(auth, user));
  });

  app.get("/auth/username/available", RL, async (req, reply) => {
    const user = await requireUser(req, reply, auth);
    if (!user) return;
    const u = (req.query as { u?: string }).u;
    if (typeof u !== "string") return reply.code(400).send({ error: "missing username" });
    return reply.send({ available: await auth.usernameAvailable(u) });
  });

  app.post("/auth/username", RL, async (req, reply) => {
    if (!csrfOk(req, reply)) return;
    const user = await requireUser(req, reply, auth);
    if (!user) return;
    const raw = (req.body as { username?: unknown })?.username;
    if (typeof raw !== "string") return reply.code(400).send({ error: "missing username" });
    const result = await auth.setUsername(user.id, raw);
    if (!result.ok) return reply.code(409).send({ error: result.reason });
    return reply.send(await mePayload(auth, result.user));
  });

  app.post("/auth/avatar", RL, async (req, reply) => {
    if (!csrfOk(req, reply)) return;
    const user = await requireUser(req, reply, auth);
    if (!user) return;
    const data = await req.file();
    if (!data) return reply.code(400).send({ error: "no file" });
    const buf = await data.toBuffer();
    if (data.file.truncated || buf.length > MAX_AVATAR_INPUT_BYTES) {
      return reply.code(413).send({ error: "image too large" });
    }
    try {
      await auth.setAvatar(user.id, await processAvatar(buf)); // validates + re-encodes
    } catch {
      return reply.code(400).send({ error: "unsupported or invalid image" });
    }
    const fresh = (await auth.userForSession(req.cookies[SESSION_COOKIE]))!;
    return reply.send({ avatarUrl: await auth.avatarUrlForUser(fresh) });
  });

  app.post("/auth/logout", async (req, reply) => {
    if (!csrfOk(req, reply)) return;
    const all = (req.query as { all?: string }).all === "1";
    if (all) {
      const user = await auth.userForSession(req.cookies[SESSION_COOKIE]);
      if (user) await auth.logoutEverywhere(user.id);
    } else {
      await auth.logout(req.cookies[SESSION_COOKIE]);
    }
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.send({ ok: true });
  });

  // Public avatar bytes, keyed by the opaque avatar_key (never a userId). The
  // `?v=<hash>` query cache-busts, so we can mark the response immutable.
  app.get("/avatars/:key", async (req, reply) => {
    const key = (req.params as { key: string }).key;
    if (!UUID_RE.test(key)) return reply.code(404).send("not found");
    const rec = await auth.getAvatarByKey(key);
    if (!rec) return reply.code(404).send("not found");
    reply.header("Content-Type", rec.contentType);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Disposition", "inline");
    reply.header("Cache-Control", env.NODE_ENV === "development" ? "no-store" : "public, max-age=31536000, immutable");
    return reply.send(rec.bytes);
  });
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { env } from "../env";
import { fetchGooglePicture, processAvatar } from "./avatar";
import { SESSION_COOKIE } from "./routes";
import { SESSION_TTL_MS, type AuthService } from "./service";

/**
 * Google OAuth 2.0 Authorization-Code + PKCE, fully server-side. `start` mints a
 * random `state` + PKCE verifier, stashes both in a short-lived, HMAC-signed,
 * single-use cookie, and bounces to Google. `callback` re-checks the state, does
 * the back-channel code exchange, verifies the ID token (signature/iss/aud/exp),
 * requires a verified email, then mints our own opaque session. On first login it
 * imports the Google picture as the default avatar. redirect_uri is a fixed
 * constant from PUBLIC_ORIGIN — never built from request headers (no open-redirect).
 */
const STATE_COOKIE = "felt_oauth";
const STATE_TTL_MS = 10 * 60_000; // 10 minutes to complete the round-trip

const redirectUri = (): string => `${env.PUBLIC_ORIGIN}/auth/google/callback`;
const client = (): OAuth2Client =>
  new OAuth2Client({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUri: redirectUri() });

const secret = (): string => env.SESSION_SECRET || "felt-dev-secret";
const sign = (body: string): string => createHmac("sha256", secret()).update(body).digest("base64url");

function packState(data: { state: string; verifier: string; exp: number }): string {
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${body}.${sign(body)}`;
}

function unpackState(cookie: string | undefined): { state: string; verifier: string; exp: number } | null {
  if (!cookie) return null;
  const [body, sig] = cookie.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

const stateCookieOpts = {
  httpOnly: true,
  secure: env.NODE_ENV !== "development",
  sameSite: "lax" as const,
  path: "/",
};

const RL = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

export function registerGoogleAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  app.get("/auth/google/start", RL, async (req, reply) => {
    if (!env.GOOGLE_CLIENT_ID) return reply.code(503).send("google sign-in is not configured");
    const state = randomBytes(16).toString("base64url");
    const { verifier, challenge } = pkce();
    reply.setCookie(STATE_COOKIE, packState({ state, verifier, exp: Date.now() + STATE_TTL_MS }), {
      ...stateCookieOpts,
      maxAge: Math.floor(STATE_TTL_MS / 1000),
    });
    const url = client().generateAuthUrl({
      access_type: "online",
      scope: ["openid", "email", "profile"],
      state,
      code_challenge: challenge,
      code_challenge_method: CodeChallengeMethod.S256,
      prompt: "select_account",
    });
    return reply.redirect(url);
  });

  app.get("/auth/google/callback", RL, async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string };
    const saved = unpackState(req.cookies[STATE_COOKIE]);
    reply.clearCookie(STATE_COOKIE, { path: "/" }); // single-use, always cleared
    if (q.error) return reply.code(400).send("google sign-in was cancelled");
    if (!q.code || !q.state || !saved || saved.exp < Date.now() || saved.state !== q.state) {
      return reply.code(400).send("invalid or expired sign-in attempt");
    }

    let profile: { sub: string; email: string; name: string; picture?: string };
    try {
      const c = client();
      const { tokens } = await c.getToken({ code: q.code, codeVerifier: saved.verifier });
      if (!tokens.id_token) throw new Error("no id_token");
      const ticket = await c.verifyIdToken({ idToken: tokens.id_token, audience: env.GOOGLE_CLIENT_ID });
      const p = ticket.getPayload();
      if (!p?.sub || !p.email || p.email_verified !== true) throw new Error("unverified google account");
      profile = { sub: p.sub, email: p.email, name: p.name ?? "", picture: p.picture };
    } catch (e) {
      req.log.error({ err: e }, "google callback verification failed");
      return reply.code(400).send("google sign-in failed");
    }

    // Optional invite gate: with ALLOWED_GOOGLE_EMAILS set, any other Google
    // account is turned away BEFORE an account is created — otherwise anyone who
    // finds the URL can sign up, see every table, and sit in a real-money game.
    if (env.ALLOWED_GOOGLE_EMAILS.length && !env.ALLOWED_GOOGLE_EMAILS.includes(profile.email.trim().toLowerCase())) {
      req.log.warn({ email: profile.email }, "google sign-in rejected: not on the allowlist");
      return reply.code(403).send("this game is invite-only — ask the host to add your email");
    }

    let sessionToken: string;
    let userId: string;
    try {
      const r = await auth.loginWithGoogle({ sub: profile.sub, email: profile.email, name: profile.name });
      sessionToken = r.sessionToken;
      userId = r.user.id;
      // First login with no avatar yet: import the Google picture (best-effort).
      if (profile.picture && !(await auth.avatarUrlForUser(r.user))) {
        const raw = await fetchGooglePicture(profile.picture);
        if (raw) {
          try {
            await auth.setAvatar(userId, await processAvatar(raw));
          } catch (e) {
            req.log.warn({ err: e }, "google avatar import failed");
          }
        }
      }
    } catch (e) {
      return reply.code(400).send(e instanceof Error ? e.message : "sign-in failed");
    }

    reply.setCookie(SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      secure: env.NODE_ENV !== "development",
      sameSite: "lax",
      path: "/",
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    return reply.redirect(env.PUBLIC_ORIGIN);
  });
}

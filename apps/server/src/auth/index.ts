import { env } from "../env";
import { mailerFromEnv } from "./mailer";
import { PgAuthStore } from "./pgStore";
import { AuthService } from "./service";
import { InMemoryAuthStore } from "./store";

export { registerAuthRoutes, SESSION_COOKIE } from "./routes";
export { AuthService } from "./service";

/**
 * Wire the auth service from env: Postgres store when a DATABASE_URL is set
 * (prod), in-memory otherwise (dev/tests); Resend mailer when a key is present,
 * else the console mailer. Magic links point at SERVER_ORIGIN/auth/callback.
 */
export function buildAuthService(): AuthService {
  const store = env.DATABASE_URL ? new PgAuthStore() : new InMemoryAuthStore();
  return new AuthService(store, mailerFromEnv(), env.SERVER_ORIGIN);
}

import { env } from "../env";
import { mailerFromEnv } from "./mailer";
import { PgAuthStore } from "./pgStore";
import { AuthService } from "./service";
import { InMemoryAuthStore } from "./store";

export { SESSION_COOKIE } from "./routes";
export { registerGoogleAuthRoutes } from "./google";
export { registerProfileRoutes } from "./profile";
export { AuthService } from "./service";

/**
 * Wire the auth service from env: Postgres store when a DATABASE_URL is set
 * (prod), in-memory otherwise (dev/tests); Resend mailer when a key is present,
 * else the console mailer. Login is Google OAuth (see registerGoogleAuthRoutes);
 * the magic-link code stays for tests but its HTTP routes are no longer mounted.
 */
export function buildAuthService(): AuthService {
  const store = env.DATABASE_URL ? new PgAuthStore() : new InMemoryAuthStore();
  return new AuthService(store, mailerFromEnv(), env.SERVER_ORIGIN);
}

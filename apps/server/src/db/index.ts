import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { env } from "../env";
import * as schema from "./schema";

let pool: pg.Pool | null = null;

/** Lazy pool so the echo/healthz server boots without Postgres in Phase 0. */
export function getPool(): pg.Pool {
  if (!pool) {
    if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
  }
  return pool;
}

export const db = () => drizzle(getPool(), { schema });

/** True if a `SELECT 1` round-trips — used by /healthz once the DB is wired. */
export async function dbHealthy(): Promise<boolean> {
  if (!env.DATABASE_URL) return false;
  try {
    await getPool().query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export { schema };

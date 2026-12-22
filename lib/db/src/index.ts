import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// `onConnect` is a pg-pool 3.13 option that @types/pg does not declare yet. The
// pool awaits it before handing out a new connection.
const poolConfig: pg.PoolConfig & {
  onConnect: (client: pg.ClientBase) => Promise<unknown>;
} = {
  connectionString: process.env.DATABASE_URL,
  // Postgres compiles (JIT) any query it estimates to be expensive. The calendar
  // queries carry large derived-field subqueries, so each run spent 4-10 s
  // compiling to do well under 2 s of work, holding a connection throughout.
  onConnect: (client) => client.query("SET jit = off"),
  // Applies to queued acquisition as well as establishing a connection.
  // An exhausted pool must not strand every authenticated request indefinitely.
  connectionTimeoutMillis: 5_000,
};
export const pool = new Pool(poolConfig);
export const db = drizzle(pool, { schema });

export * from "./schema";
export * from "./migrationRunner";

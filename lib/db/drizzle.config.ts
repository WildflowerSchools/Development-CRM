import { defineConfig } from "drizzle-kit";
import path from "path";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

export default defineConfig({
  schema: path.join(__dirname, "./src/schema/index.ts"),
  dialect: "postgresql",
  // The migration runner owns these journal tables (lib/db/src/migrationRunner.ts);
  // they are not in the Drizzle schema, so keep push from proposing to drop them.
  tablesFilter: ["!crm_migrations", "!crm_data_conversion_runs"],
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});

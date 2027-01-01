/** Apply pending migrations from db/migrations. Used locally, in CI, and by the Vercel build on preview branches. */
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, getDb } from "./client";

const db = getDb();
await migrate(db, { migrationsFolder: new URL("./migrations", import.meta.url).pathname });
console.log("migrations applied");
await closeDb();

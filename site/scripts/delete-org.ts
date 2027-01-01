/**
 * Delete an organization and everything under it.
 *
 *   bun run delete-org <slug>                    prints what would go, then asks you to type the slug
 *   bun run delete-org <slug> --confirm <slug>   non-interactive; the two must match
 *   bun run delete-org <slug> --dry-run          counts only
 *
 * Runs against DATABASE_URL. Members who have no other organization are deleted with it.
 */
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "../db/client";
import { countOrg, deleteOrg } from "../lib/data/delete";

function usage(): never {
  console.error("usage: bun run delete-org <slug> [--confirm <slug>] [--dry-run]");
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  const slug = args.find((a) => !a.startsWith("--"));
  if (!slug) usage();
  const dryRun = args.includes("--dry-run");
  const confirmAt = args.indexOf("--confirm");
  const confirmArg = confirmAt >= 0 ? args[confirmAt + 1] : undefined;
  if (confirmAt >= 0 && !confirmArg) usage();

  const db = getDb();
  try {
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.slug, slug) });
    if (!org) {
      console.error(`delete-org: no organization with slug "${slug}"`);
      process.exit(1);
    }
    const counts = await countOrg(db, org.id);
    console.log(`Organization  ${org.name} (${org.slug}) · ${org.kind}`);
    console.log(`Would delete  ${counts.members} member(s), ${counts.sessions} sessions, ${counts.usage_days} usage days, ${counts.api_keys} API keys, ${counts.quota_months} quota months, ${counts.audit_rows} audit rows, ${counts.corrections} corrections, ${counts.classify_events} classify events`);
    if (dryRun) {
      console.log("Dry run — nothing deleted.");
      return;
    }

    const typed = confirmArg ?? prompt(`Type the organization's slug (${org.slug}) to delete it, or anything else to abort:`);
    if (typed?.trim() !== org.slug) {
      console.log("Aborted — the slug did not match; nothing deleted.");
      process.exit(1);
    }

    const r = await deleteOrg(db, org);
    console.log(`Deleted       ${r.org.slug}: ${r.counts.sessions} sessions, ${r.counts.usage_days} usage days, ${r.counts.api_keys} keys, ${r.counts.members} memberships, ${r.counts.audit_rows} audit rows`);
    console.log(`Users removed ${r.users_removed} (had no other organization)`);
  } finally {
    await closeDb();
  }
}

if (import.meta.main) {
  await main();
}

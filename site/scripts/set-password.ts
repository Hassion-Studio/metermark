/**
 * Set an account's password from the server: a forgotten one, or a user row that never had one.
 *
 *   bun run set-password <email>              asks for the new password
 *   echo "$PASSWORD" | bun run set-password <email>
 *
 * Runs against DATABASE_URL. Every session that account has open ends. It never creates an account:
 * the first one comes from /setup, the rest from invitations.
 */
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "../db/client";
import { hashPassword, passwordProblem } from "../lib/auth/password";

async function newPassword(email: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).replace(/\r?\n$/, "");
  process.stdout.write(`New password for ${email} (not shown): `);
  process.stdin.setRawMode(true);
  let typed = "";
  try {
    for await (const chunk of process.stdin) {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return typed;
        if (ch === "\u0003") process.exit(130);
        typed = ch === "\u007f" || ch === "\b" ? typed.slice(0, -1) : typed + ch;
      }
    }
    return typed;
  } finally {
    process.stdin.setRawMode(false);
    process.stdout.write("\n");
  }
}

const email = process.argv[2]?.trim().toLowerCase();
if (!email || email.startsWith("-")) {
  console.error("usage: bun run set-password <email>");
  process.exit(2);
}
try {
  const user = await getDb().query.users.findFirst({ where: eq(schema.users.email, email), columns: { id: true } });
  if (!user) {
    console.error(`set-password: no account with the address ${email}`);
    process.exitCode = 1;
  } else {
    const password = await newPassword(email);
    const problem = passwordProblem(password);
    if (problem) {
      console.error(`set-password: ${problem}`);
      process.exitCode = 1;
    } else {
      await getDb().update(schema.users).set({ passwordHash: await hashPassword(password) }).where(eq(schema.users.id, user.id));
      console.log(`Password set for ${email}. Any open session of theirs has ended.`);
    }
  }
} finally {
  await closeDb();
  process.stdin.unref?.();
}

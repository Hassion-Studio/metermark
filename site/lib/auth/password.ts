/** Password hashing with Node's scrypt: no native dependency, parameters stored with every hash. */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
const N = 2 ** 15, R = 8, P = 3, KEY_LEN = 32;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LEN, { N: n, r, p, maxmem: 256 * n * r }, (err, key) => (err ? reject(err) : resolve(key))));
}

/** Why a password cannot be used, or null when it can. */
export function passwordProblem(v: unknown): string | null {
  if (typeof v !== "string" || v.length < PASSWORD_MIN) return `Use a password of at least ${PASSWORD_MIN} characters.`;
  if (v.length > PASSWORD_MAX) return `Use a password of at most ${PASSWORD_MAX} characters.`;
  return null;
}

/** `scrypt$N$r$p$salt$key`, salt and key base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P);
  return ["scrypt", N, R, P, salt.toString("base64url"), key.toString("base64url")].join("$");
}

let decoy: Promise<string> | null = null;

/** Check a password. With no stored hash it does the same work against a decoy, so timing does not reveal which emails exist. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (password.length > PASSWORD_MAX) return false;
  const hash = stored ?? (await (decoy ??= hashPassword(randomBytes(16).toString("hex"))));
  const [kind, n, r, p, salt, key] = hash.split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64url");
  const got = await derive(password, Buffer.from(salt, "base64url"), Number(n), Number(r), Number(p));
  return Boolean(stored) && want.length === got.length && timingSafeEqual(want, got);
}

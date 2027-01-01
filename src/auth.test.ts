import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authSource, credentialsPath, DEFAULT_ENDPOINT, endpointUrl, getAuthHeader, login, LoginError, logout,
  normalizeEndpoint, readCredentials, rememberEndpoint, writeCredentials, type Credentials,
} from "./auth.ts";
import { me, NotSignedInError } from "./api.ts";
import { readConfigFile, writeConfigFile } from "./config.ts";
import { startStub, type Stub } from "./test/stub-endpoint.ts";

let dir: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["METERMARK_API_KEY", "METERMARK_CREDENTIALS", "METERMARK_ENDPOINT", "METERMARK_CONFIG"];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "metermark-auth-"));
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.METERMARK_CREDENTIALS = join(dir, "credentials.json");
  process.env.METERMARK_CONFIG = join(dir, "config.json"); // never read the developer's real ~/.metermark/config.json
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => { logout(); writeConfigFile({}); delete process.env.METERMARK_ENDPOINT; delete process.env.METERMARK_API_KEY; });

const creds = (over: Partial<Credentials> = {}): Credentials => ({ api_key: "mm_live_abc", endpoint: DEFAULT_ENDPOINT, email: "dev@example.com", ...over });
const failure = async (p: Promise<unknown>): Promise<Error> => { try { await p; } catch (e) { return e as Error; } throw new Error("expected a failure"); };

describe("the server", () => {
  test("is localhost by default, then config.json, then the environment; no trailing slash", () => {
    expect(endpointUrl()).toBe("http://localhost:3000");
    writeConfigFile({ endpoint: "https://mm.example.com/" });
    expect(endpointUrl()).toBe("https://mm.example.com");
    process.env.METERMARK_ENDPOINT = "http://localhost:4000/";
    expect(endpointUrl()).toBe("http://localhost:4000");
  });

  test("is remembered from the installer's environment or --endpoint, so the schedule reaches it too", () => {
    expect(rememberEndpoint()).toBe(DEFAULT_ENDPOINT);
    expect(readConfigFile().endpoint).toBeUndefined();
    process.env.METERMARK_ENDPOINT = "https://a.example.com";
    rememberEndpoint();
    delete process.env.METERMARK_ENDPOINT;
    expect(endpointUrl()).toBe("https://a.example.com");
    expect(rememberEndpoint("b.example.com/dashboard")).toBe("https://b.example.com");
    expect(readConfigFile().endpoint).toBe("https://b.example.com");
  });

  test("an address is normalized to an origin and anything else is refused", () => {
    expect(normalizeEndpoint(" https://mm.example.com/x?y ")).toBe("https://mm.example.com");
    expect(normalizeEndpoint("localhost:3000")).toBe("http://localhost:3000");
    expect(() => normalizeEndpoint("ftp://mm.example.com")).toThrow(LoginError);
    expect(() => normalizeEndpoint("not an address")).toThrow(LoginError);
  });
});

describe("credentials", () => {
  test("are written 0600, even over an existing file, and read back", () => {
    writeFileSync(credentialsPath(), "{}", { mode: 0o644 });
    writeCredentials(creds());
    expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);
    expect(readCredentials()).toEqual(creds());
  });

  test("logout deletes them and says whether there were any", () => {
    writeCredentials(creds());
    expect(logout()).toBe(true);
    expect(existsSync(credentialsPath())).toBe(false);
    expect(logout()).toBe(false);
  });

  test("a file from the hosted service's sign-in reads as signed out", () => {
    writeFileSync(credentialsPath(), JSON.stringify({ access_token: "x", expires_at: "2099-01-01T00:00:00Z", endpoint: "https://old.example" }));
    expect(readCredentials()).toBeNull();
    expect(authSource()).toBeNull();
  });

  test("a key is presented only to the server it was created on", () => {
    writeCredentials(creds());
    expect(getAuthHeader()).toBe("Bearer mm_live_abc");
    expect(authSource()?.kind).toBe("login");
    expect(getAuthHeader("https://elsewhere.example")).toBeNull();
    process.env.METERMARK_ENDPOINT = "https://elsewhere.example";
    expect(authSource()).toBeNull();
  });

  test("METERMARK_API_KEY wins over a saved login", () => {
    writeCredentials(creds());
    process.env.METERMARK_API_KEY = "mm_test_key";
    expect(getAuthHeader()).toBe("Bearer mm_test_key");
    expect(authSource()).toEqual({ kind: "api_key", prefix: "mm_test_key", managed: false });
  });
});

describe("login", () => {
  let stub: Stub;
  beforeAll(() => { stub = startStub(); });
  afterAll(() => stub.stop());
  const run = (key: string) => login({ endpoint: stub.url, openBrowser: false, readKey: async () => key });

  test("points at Settings, checks the pasted key, and saves it with whose it is", async () => {
    const seen: string[] = [];
    const r = await login({ endpoint: stub.url, openBrowser: false, readKey: async () => " mm_live_abc\n", onPrompt: (p) => seen.push(p.url), onChecking: () => seen.push("checking") });
    expect(seen).toEqual([`${stub.url}/settings`, "checking"]);
    expect(r.me.user?.email).toBe("dev@example.com");
    expect(readCredentials()).toEqual({ api_key: "mm_live_abc", endpoint: stub.url, email: "dev@example.com" });
    expect((await me({ endpoint: stub.url })).org.slug).toBe("u_1");
  });

  test("a refused, empty, malformed or enrollment key saves nothing", async () => {
    expect((await failure(run("mm_live_wrong"))).message).toContain("did not accept");
    expect(await failure(run(""))).toBeInstanceOf(LoginError);
    const before = stub.requests.length;
    expect((await failure(run("sk-something"))).message).not.toContain("sk-something");
    expect((await failure(run("mm_enroll_abc"))).message).toContain("enrollment key");
    expect(stub.requests.length).toBe(before); // neither left the machine
    expect(existsSync(credentialsPath())).toBe(false);
  });
});

test("signed out, a request is refused before the network", async () => {
  const err = await failure(me({ endpoint: "http://localhost:1" }));
  expect(err).toBeInstanceOf(NotSignedInError);
  expect(err.message).toContain("metermark login");
});

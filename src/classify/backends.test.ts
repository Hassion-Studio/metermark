import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isInternal, pickBackend, pickLocalBackend } from "./backends.ts";

const ENV = ["METERMARK_INTERNAL", "METERMARK_BACKEND", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => { for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; } });
afterAll(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe("pickBackend", () => {
  test("is managed by default — the shipped agent has one classifier", () => {
    expect(isInternal()).toBe(false);
    expect(pickBackend()).toBe("managed");
  });

  test("METERMARK_BACKEND and ANTHROPIC_API_KEY alone do not unlock local classification", () => {
    process.env.METERMARK_BACKEND = "api";
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    expect(pickBackend()).toBe("managed");
    delete process.env.METERMARK_BACKEND; delete process.env.ANTHROPIC_API_KEY;
  });

  test("METERMARK_INTERNAL=1 restores the old rules", () => {
    process.env.METERMARK_INTERNAL = "1";
    expect(pickBackend()).toBe("cli");
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    expect(pickBackend()).toBe("api");
    process.env.METERMARK_BACKEND = "cli";
    expect(pickBackend()).toBe("cli");
    process.env.METERMARK_BACKEND = "api";
    delete process.env.ANTHROPIC_API_KEY;
    expect(pickBackend()).toBe("api");
    delete process.env.METERMARK_INTERNAL; delete process.env.METERMARK_BACKEND;
  });

  test("only the literal 1 counts", () => {
    process.env.METERMARK_INTERNAL = "true";
    expect(pickBackend()).toBe("managed");
    delete process.env.METERMARK_INTERNAL;
  });

  test("the local picker (prose and NL-query calls) ignores METERMARK_INTERNAL", () => {
    expect(pickLocalBackend()).toBe("cli");
    process.env.ANTHROPIC_AUTH_TOKEN = "t";
    expect(pickLocalBackend()).toBe("api");
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });
});

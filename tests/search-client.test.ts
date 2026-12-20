import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { searchUrl } from "../public/api.js";

let child: ChildProcess;
let dir: string;
let base: string;
let logs = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "incident-lab-search-"));
  child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      PORT: "0",
      HOST: "127.0.0.1",
      RELEASE: "test-sha",
      RUN_ID: "search-test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    logs += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited ${code}: ${logs}`));
    });
    child.stdout?.on("data", (chunk) => {
      for (const line of chunk.toString().trim().split("\n")) {
        try {
          const message = JSON.parse(line) as { listening?: { port: number } };
          if (message.listening) {
            base = `http://127.0.0.1:${message.listening.port}`;
            clearTimeout(timer);
            resolve();
          }
        } catch {
          // not a JSON log line
        }
      }
    });
  });
});

afterAll(async () => {
  if (child && child.exitCode === null) {
    const stopped = once(child, "exit");
    child.kill("SIGTERM");
    await stopped;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function searchNames(term: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${searchUrl(term)}`);
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep raw text for the assertion message
  }
  return { status: response.status, body };
}

describe("search from the browser client", () => {
  const cases: Array<[string, string[]]> = [
    ["Книга", ["Книга об архитектуре"]],
    ["книга", ["Книга об архитектуре"]],
    ["ИНЖЕНЕР", ["Блокнот инженера"]],
    ["разработ", ["Кружка разработчика"]],
    ["р", ["Книга об архитектуре", "Блокнот инженера", "Кружка разработчика"]],
    ["несуществующее", []],
  ];

  test.each(cases)("searchUrl(%j) finds matching active products", async (term, expected) => {
    const { status, body } = await searchNames(term);
    expect({ status, body }, `search for ${term}`).toMatchObject({
      status: 200,
      body: { products: expect.any(Array) },
    });
    const names = (body as { products: Array<{ name: string }> }).products.map((p) => p.name);
    expect(names).toEqual(expected);
  });
});

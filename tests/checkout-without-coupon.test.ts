import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

let child: ChildProcess;
let dir: string;
let base: string;
let logs = "";

type Listener = (event: unknown) => void;
type FakeElement = {
  textContent: string;
  dataset: Record<string, string>;
  listeners: Record<string, Listener>;
  addEventListener: (type: string, listener: Listener) => void;
  append: (...nodes: unknown[]) => void;
};
type Exchange = { path: string; sent: unknown; status: number; payload: unknown };

const elements = new Map<string, FakeElement>();
const exchanges: Exchange[] = [];
const realFetch = globalThis.fetch;

function element(): FakeElement {
  const created: FakeElement = {
    textContent: "",
    dataset: {},
    listeners: {},
    addEventListener(type, listener) {
      created.listeners[type] = listener;
    },
    append() {},
  };
  return created;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fakeFetch(path: string, options?: RequestInit): Promise<Response> {
  const response = await realFetch(new URL(path, base), options);
  const text = await response.text();
  exchanges.push({
    path,
    sent: typeof options?.body === "string" ? parse(options.body) : undefined,
    status: response.status,
    payload: parse(text),
  });
  return new Response(text, { status: response.status, headers: response.headers });
}

class FakeFormData {
  private readonly fields: Record<string, string | null>;
  constructor(form: { fields: Record<string, string | null> }) {
    this.fields = form.fields;
  }
  get(name: string): string | null {
    return this.fields[name] ?? null;
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "incident-lab-checkout-"));
  child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      PORT: "0",
      HOST: "127.0.0.1",
      RELEASE: "test-sha",
      RUN_ID: "checkout-test",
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
        const message = JSON.parse(line);
        if (message.listening) {
          base = `http://127.0.0.1:${message.listening.port}`;
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });

  vi.stubGlobal("document", {
    querySelector(selector: string) {
      let found = elements.get(selector);
      if (!found) {
        found = element();
        elements.set(selector, found);
      }
      return found;
    },
    createElement: () => element(),
  });
  vi.stubGlobal("FormData", FakeFormData);
  vi.stubGlobal("fetch", fakeFetch);
  await import("../public/app.js");
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (child && child.exitCode === null) {
    const stopped = once(child, "exit");
    child.kill("SIGTERM");
    await stopped;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function submitCheckout(coupon: string | null): Promise<Exchange> {
  const form = elements.get("#checkout");
  const submit = form?.listeners.submit;
  if (!submit) throw new Error("checkout form handler was not registered by public/app.js");
  const before = exchanges.length;
  submit({ preventDefault() {}, target: { fields: { coupon } } });
  await vi.waitFor(
    () => {
      if (exchanges.length <= before) throw new Error("order request was not sent");
    },
    { timeout: 5000 },
  );
  return exchanges[before];
}

async function countOrders(): Promise<number> {
  const response = await realFetch(`${base}/api/orders/count`);
  const payload = (await response.json()) as { count: number };
  return payload.count;
}

describe("checkout form of the browser client", () => {
  test.each([
    [null, 240000],
    ["", 240000],
    ["welcome", 216000],
    [" Welcome ", 216000],
    ["OTHER", 240000],
  ])("creates an order for coupon field %j", async (coupon, expectedTotal) => {
    const before = await countOrders();
    const exchange = await submitCheckout(coupon);
    expect(exchange.path).toBe("/api/orders");
    expect(
      { status: exchange.status, payload: exchange.payload },
      `order with coupon field ${JSON.stringify(coupon)} must be created, got ${JSON.stringify(exchange.payload)}`,
    ).toMatchObject({ status: 201, payload: { total: expectedTotal } });
    expect(exchange.payload).toHaveProperty("id");
    expect(await countOrders()).toBe(before + 1);
    expect(elements.get("#status")?.dataset.kind).toBe("success");
  });
});

describe("POST /api/orders without coupon", () => {
  test.each([
    [[{ productId: 2, quantity: 2 }], 130000],
    [
      [
        { productId: 3, quantity: 1 },
        { productId: 1, quantity: 1 },
      ],
      330000,
    ],
  ])("charges full price for items %j", async (items, expectedTotal) => {
    const response = await realFetch(`${base}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items }),
    });
    const payload = parse(await response.text());
    expect(
      { status: response.status, payload },
      `order without coupon must be created, got ${JSON.stringify(payload)}`,
    ).toMatchObject({ status: 201, payload: { total: expectedTotal } });
  });
});

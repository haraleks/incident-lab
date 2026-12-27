import { afterAll, beforeAll, describe, expect, test } from "vitest";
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

class FakeElement {
  textContent = "";
  dataset: Record<string, string> = {};
  values: Record<string, string> = {};
  listeners = new Map<string, Listener>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, listener);
  }
  append(..._nodes: unknown[]) {}
}

class FakeFormData {
  target: FakeElement;
  constructor(target: FakeElement) {
    this.target = target;
  }
  get(name: string): string | null {
    return name in this.target.values ? this.target.values[name] : null;
  }
}

type Call = {
  path: string;
  init: RequestInit | undefined;
  result: Promise<{ status: number; text: string }>;
};

const elements = new Map<string, FakeElement>();
const calls: Call[] = [];
const realFetch = globalThis.fetch;
const saved = new Map<string, PropertyDescriptor | undefined>();

function setGlobal(name: string, value: unknown) {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function installBrowser() {
  setGlobal("document", {
    querySelector(selector: string) {
      let element = elements.get(selector);
      if (!element) {
        element = new FakeElement();
        elements.set(selector, element);
      }
      return element;
    },
    createElement() {
      return new FakeElement();
    },
  });
  setGlobal("FormData", FakeFormData);
  setGlobal("fetch", (path: string, init?: RequestInit) => {
    const pending = realFetch(new URL(String(path), base), init);
    const result = pending.then(async (response) => ({
      status: response.status,
      text: await response.clone().text(),
    }));
    calls.push({ path: String(path), init, result });
    return pending;
  });
}

function restoreBrowser() {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "incident-lab-coupon-"));
  child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      PORT: "0",
      HOST: "127.0.0.1",
      RELEASE: "test-sha",
      RUN_ID: "coupon-test",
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
  installBrowser();
  await import("../public/app.js");
});

afterAll(async () => {
  restoreBrowser();
  if (child && child.exitCode === null) {
    const stopped = once(child, "exit");
    child.kill("SIGTERM");
    await stopped;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function submitCheckout(coupon: string | null) {
  const form = elements.get("#checkout");
  const submit = form?.listeners.get("submit");
  expect(submit, "browser checkout form handler is registered").toBeTypeOf("function");
  if (!form || !submit) throw new Error("unreachable");
  form.values = coupon === null ? {} : { coupon };
  const before = calls.length;
  submit({ preventDefault() {}, target: form });
  expect(calls.length, "checkout submit sends a request").toBe(before + 1);
  const call = calls[calls.length - 1];
  const { status, text } = await call.result;
  return {
    path: call.path,
    sent: parse(String(call.init?.body)),
    status,
    body: parse(text),
  };
}

async function postOrder(body: unknown) {
  const response = await realFetch(`${base}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: parse(await response.text()) };
}

describe("checkout without a coupon", () => {
  for (const coupon of [null, ""]) {
    test(`browser checkout with coupon field ${JSON.stringify(coupon)} succeeds at full price`, async () => {
      const result = await submitCheckout(coupon);
      expect(result.path).toBe("/api/orders");
      expect(result.sent, "browser omits empty coupon").not.toHaveProperty("coupon");
      expect(
        { status: result.status, body: result.body },
        `order without coupon failed: ${JSON.stringify(result.body)}`,
      ).toMatchObject({ status: 201, body: { total: 240000 } });
    });
  }

  test("browser checkout with WELCOME still gets the discount", async () => {
    const result = await submitCheckout(" welcome ");
    expect({ status: result.status, body: result.body }).toMatchObject({
      status: 201,
      body: { total: 216000 },
    });
  });

  const cases = [
    { items: [{ productId: 2, quantity: 2 }], total: 130000 },
    {
      items: [
        { productId: 3, quantity: 1 },
        { productId: 2, quantity: 1 },
      ],
      total: 155000,
    },
  ];
  for (const { items, total } of cases) {
    test(`order ${JSON.stringify(items)} without coupon field succeeds`, async () => {
      const result = await postOrder({ items });
      expect(result, `order without coupon failed: ${JSON.stringify(result.body)}`).toMatchObject({
        status: 201,
        body: { total },
      });
    });
  }
});

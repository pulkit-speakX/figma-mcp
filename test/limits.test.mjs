import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { createSharedBridge, SharedRegistry } from "../shared.mjs";
import { createHttpApp } from "../server.mjs";

const A = "aaaaaaaaaaaaaaaaaaaaaa";
async function start(t, callTool) {
  const registry = new SharedRegistry({
    core: { get: async () => ({ fileKeys: [], revision: "1" }) },
    createBridge: (policy) =>
      createSharedBridge({
        policy,
        connect: async () => ({
          listTools: async () => ({ tools: [{ name: "t", inputSchema: { type: "object", properties: {} } }] }),
          callTool,
          close: async () => {},
        }),
      }),
  });
  const { app, close } = createHttpApp({ registry, onError: () => {}, keepAliveMs: 20 });
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(async () => {
    await close();
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });
  return `http://127.0.0.1:${listener.address().port}/orgs/acme/sse`;
}
const headers = { Authorization: "Bearer token" };
async function connect(url) {
  const client = new Client({ name: "limits", version: "1" });
  await client.connect(new SSEClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

test("messages over 4 MB pass in both directions", async (t) => {
  const big = "x".repeat(12 * 1024 * 1024);
  const url = await start(t, async (request) => ({ content: [{ type: "text", text: request.arguments.data }] }));
  const client = await connect(url);
  const result = await client.callTool({ name: "t", arguments: { data: big } });
  assert.equal(result.content[0].text.length, big.length);
  await client.close();
});

test("a quiet stream carries keepalives", async (t) => {
  const url = await start(t, async () => ({ content: [] }));
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  let text = "";
  for await (const chunk of response.body) {
    text += Buffer.from(chunk).toString();
    if (text.includes(": keepalive\n\n")) break;
  }
  assert.match(text, /event: endpoint/);
  controller.abort();
});

test("a call is cancelled when its client disconnects, so an unlimited call cannot leak", async (t) => {
  let signal;
  const begun = Promise.withResolvers?.() ?? (() => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve }; })();
  const url = await start(t, (request, schema, options) => {
    signal = options.signal;
    begun.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  });
  const client = await connect(url);
  client.callTool({ name: "t", arguments: { fileKey: A } }).catch(() => {});
  await begun.promise;
  await client.close();
  if (!signal.aborted) await once(signal, "abort");
  assert.equal(signal.aborted, true);
});

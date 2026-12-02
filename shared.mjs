import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { CoreCredentials, HttpError, validSlug } from "./tenants.mjs";
import { canvasCode, canvasFailure, canvasTool } from "./canvas.mjs";
import { validDestination, creationTool, CreationError } from "./creation.mjs";

// Pass-through (decision 2026-12-02): this proxy's only job is to put the
// shared Figma login in front of Figma's own MCP server. Every upstream tool,
// argument, result and error goes through unchanged, exactly as Claude Code
// sees Figma when it connects directly. The proxy adds two Zivon extras:
// edit_canvas (typed canvas edits compiled to use_figma) and, on
// create_new_file, an optional requestId that creates the file in the
// organisation's approved Figma folder. The org token and Core policy check
// (who may use this connection) stay.
const fileKeyPattern = /^[A-Za-z0-9]{22,128}$/;
// The SDK default is 60 s; Claude Code connected directly has no such limit.
// The longest timer Node supports (24.8 days) stands in for "none": a call ends
// when Figma answers or when the client cancels or disconnects (signal).
const callOptions = (signal) => ({
  timeout: 2 ** 31 - 1,
  ...(signal ? { signal } : {}),
});

async function listAllTools(client) {
  const all = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    all.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor))
      throw new Error("Figma tool list repeated a page");
    seen.add(cursor);
  } while (cursor);
  return all;
}

export class CorePolicies extends CoreCredentials {
  async get(slug, token) {
    if (!validSlug(slug)) throw new HttpError(400, "Invalid org slug");
    let response;
    try {
      response = await this.fetch(
        `${this.baseUrl}/internal/orgs/${slug}/figma-policy`,
        {
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "X-Internal-Secret": this.serviceSecret,
            "X-Figma-Relay-Token": token,
          },
        },
      );
    } catch {
      throw new HttpError(503, "Figma policy service unavailable");
    }
    if (!response.ok)
      throw new HttpError(
        [403, 404].includes(response.status) ? response.status : 503,
        "Figma shared policy unavailable or unauthorized",
      );
    let data;
    try {
      data = await response.json();
    } catch {
      throw new HttpError(503, "Invalid Figma policy");
    }
    // File keys no longer gate access; a destination is needed only for
    // Zivon's org-folder creation. Only the connection itself must be valid.
    const fileKeys = Array.isArray(data.fileKeys)
      ? data.fileKeys.filter(
          (key) => typeof key === "string" && fileKeyPattern.test(key),
        )
      : [];
    if (
      data.mode !== "shared" ||
      (data.destination != null && !validDestination(data.destination)) ||
      typeof data.revision !== "string" ||
      !data.revision
    )
      throw new HttpError(503, "Invalid Figma policy");
    return {
      fileKeys: [...new Set(fileKeys)].sort(),
      revision: data.revision,
      ...(data.destination ? { destination: data.destination } : {}),
    };
  }
  async creation(slug, token, body) {
    if (!validSlug(slug)) throw new HttpError(400, "Invalid org slug");
    let r;
    try {
      r = await this.fetch(
        `${this.baseUrl}/internal/orgs/${slug}/figma-creation`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": this.serviceSecret,
            "X-Figma-Relay-Token": token,
          },
          body: JSON.stringify(body),
        },
      );
    } catch {
      throw new CreationError(
        "Creation service unavailable; preserve the request ID and inspect the destination before retrying",
      );
    }
    if (!r.ok)
      throw new CreationError(
        `Creation registration HTTP ${r.status}; preserve the request ID and inspect the destination before retrying`,
      );
    return r.json();
  }
}

function policyHash(policy) {
  return createHash("sha256")
    .update(
      JSON.stringify([policy.revision, policy.fileKeys, policy.destination]),
    )
    .digest("hex");
}
export class SharedRegistry {
  constructor({ core, createBridge, idleMs = 10 * 60_000, maxTenants = 1000 }) {
    this.core = core;
    this.createBridge = createBridge;
    this.idleMs = idleMs;
    this.maxTenants = maxTenants;
    this.entries = new Map();
    this.timer = setInterval(() => this.sweep(), 30_000);
    this.timer.unref();
  }
  async resolve(slug, token) {
    const policy = await this.core.get(slug, token);
    let entry = this.entries.get(slug);
    const credentialHash = createHash("sha256").update(token).digest("hex");
    if (entry && entry.credentialHash !== credentialHash) {
      void entry.bridge.close();
      this.entries.delete(slug);
      entry = null;
    }
    if (entry && policyHash(entry.policy) !== policyHash(policy)) {
      if (
        JSON.stringify(entry.policy.destination) ===
          JSON.stringify(policy.destination) &&
        policy.fileKeys.length > entry.policy.fileKeys.length &&
        entry.policy.fileKeys.every((k) => policy.fileKeys.includes(k)) &&
        entry.bridge.updatePolicy
      ) {
        entry.bridge.updatePolicy(policy);
        entry.policy = policy;
      } else {
        void entry.bridge.close();
        entry = null;
      }
    }
    if (!entry) {
      this.sweep();
      if (!this.entries.has(slug) && this.entries.size >= this.maxTenants)
        throw new HttpError(503, "Figma connection capacity reached");
      entry = {
        policy,
        credentialHash,
        bridge: this.createBridge(policy, { slug, token }),
        users: 0,
        lastUsed: Date.now(),
      };
      this.entries.set(slug, entry);
    }
    entry.lastUsed = Date.now();
    return entry;
  }
  retain(entry) {
    entry.users++;
  }
  release(entry) {
    entry.users--;
    entry.lastUsed = Date.now();
  }
  sweep() {
    for (const [slug, entry] of this.entries)
      if (entry.users === 0 && Date.now() - entry.lastUsed > this.idleMs) {
        this.entries.delete(slug);
        void entry.bridge.close();
      }
  }
  async close() {
    clearInterval(this.timer);
    await Promise.all(
      [...this.entries.values()].map((entry) => entry.bridge.close()),
    );
    this.entries.clear();
  }
}

class SharedPolicyError extends Error {}

export function createSharedBridge({
  policy,
  upstreamUrl,
  upstreamToken,
  connect,
  createFile,
}) {
  // One bridge per org; it adds only the shared Figma login (see top of file).
  let client,
    connecting,
    tools = [],
    closed = false;
  async function ready() {
    if (closed) throw new Error("Figma connection closed; reconnect");
    if (client) return;
    if (!connecting)
      connecting = (async () => {
        const candidate = connect
          ? await connect()
          : new Client({ name: "zivon-shared-figma", version: "1" });
        try {
          if (!connect)
            await candidate.connect(
              new SSEClientTransport(new URL(upstreamUrl), {
                requestInit: {
                  headers: { Authorization: `Bearer ${upstreamToken}` },
                },
                fetch: (url, init) =>
                  fetch(url, { ...init, redirect: "error" }),
              }),
            );
          tools = await listAllTools(candidate);
          if (closed) {
            await candidate.close();
            throw new Error("Figma connection closed");
          }
          candidate.onclose = () => {
            if (client === candidate) {
              client = null;
            }
          };
          client = candidate;
        } catch (error) {
          await candidate.close().catch(() => {});
          throw error;
        }
      })().finally(() => {
        connecting = null;
      });
    await connecting;
  }
  // Figma's own tools, verbatim, plus the two Zivon extras.
  function listing() {
    const listed = tools.map((tool) => {
      if (
        tool.name !== "create_new_file" ||
        !createFile ||
        !validDestination(policy.destination)
      )
        return tool;
      const schema = tool.inputSchema || { type: "object", properties: {} };
      return {
        ...tool,
        description:
          (tool.description || "") +
          "\n\nZivon: to create the file in this organisation's shared Figma folder, pass fileName and a stable requestId instead of planKey; the server chooses the team and folder.",
        inputSchema: {
          ...schema,
          properties: {
            ...(schema.properties || {}),
            requestId: {
              type: "string",
              pattern: "^[A-Za-z0-9_-]{8,128}$",
              description:
                "Zivon only: stable ID for creating the file in the organisation's Figma folder. Reuse it when retrying the same file.",
            },
          },
        },
      };
    });
    if (
      tools.some((tool) => tool.name === "use_figma") &&
      !tools.some((tool) => tool.name === canvasTool.name)
    )
      listed.push(canvasTool);
    return listed;
  }
  function upstreamError(error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Figma error: ${error?.message || String(error)}`,
        },
      ],
    };
  }
  async function call(name, args, signal) {
    await ready();
    args = args || {};
    if (
      name === "create_new_file" &&
      args.requestId !== undefined &&
      args.planKey === undefined
    ) {
      if (!createFile || !validDestination(policy.destination))
        throw new SharedPolicyError(
          "File creation in the organisation folder is unavailable: no Figma destination is set for this organisation. Pass planKey to create the file in that Figma team instead.",
        );
      return createFile(
        { fileName: args.fileName, requestId: args.requestId },
        (request) => client.callTool(request, undefined, callOptions(signal)),
      );
    }
    if (name === canvasTool.name && !tools.some((t) => t.name === name)) {
      if (
        typeof args.fileKey !== "string" ||
        !fileKeyPattern.test(args.fileKey)
      )
        throw new SharedPolicyError("Invalid Figma file key");
      if (
        Object.keys(args).some(
          (key) => !["fileKey", "operations", "sessionId"].includes(key),
        )
      )
        throw new SharedPolicyError("Unsupported canvas argument");
      if (!tools.some((tool) => tool.name === "use_figma"))
        throw new SharedPolicyError("Canvas editing unavailable");
      let code;
      try {
        code = canvasCode(args.operations);
      } catch (error) {
        throw new SharedPolicyError(error.message);
      }
      let result;
      try {
        result = await client.callTool({
          name: "use_figma",
          arguments: {
            fileKey: args.fileKey,
            code,
            description: "Apply validated Zivon canvas operations",
            ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          },
        }, undefined, callOptions(signal));
      } catch (error) {
        return upstreamError(error);
      }
      if (result.isError) {
        const detail = canvasFailure(result);
        if (detail)
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Canvas edit failed: ${detail}. Inspect the file before retrying.`,
              },
            ],
          };
      }
      return result;
    }
    // Everything else: Figma's tool, arguments, result and errors unchanged.
    try {
      return await client.callTool(
        { name, arguments: args },
        undefined,
        callOptions(signal),
      );
    } catch (error) {
      return upstreamError(error);
    }
  }
  function createServer() {
    const server = new Server(
      { name: "figma-mcp", version: "2.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await ready();
      return { tools: listing() };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      try {
        return await call(
          request.params.name,
          request.params.arguments || {},
          extra?.signal,
        );
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof SharedPolicyError ||
                error instanceof CreationError
                  ? error.message
                  : `Figma connection error: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    });
    return server;
  }
  return {
    ready,
    createServer,
    call,
    listing,
    // Additive policy updates (a newly created file) keep live sessions; file
    // keys no longer gate access, so there is nothing to merge.
    updatePolicy() {},
    async close() {
      closed = true;
      if (connecting) await connecting.catch(() => {});
      if (client) await client.close().catch(() => {});
      client = null;
    },
  };
}

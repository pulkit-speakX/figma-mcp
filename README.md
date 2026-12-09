# Shared-account Figma MCP proxy

One shared Zivon Figma account serves every organisation, with no partitions (2026-12-09): no per-org files, folders, destinations, creation approvals or claims. This proxy puts that account's Figma login in front of Figma's own MCP server. Every Figma tool, argument, result and error goes through unchanged, so Envoy sees Figma exactly as Claude Code does when it connects directly. Zivon adds one extra, `edit_canvas`. Tool access is governed by Zivon's access policy (EAP), where every Figma tool is classified.

## What still applies

- Core gives every org its own relay token. Every SSE connection and message POST checks it against Core (`GET /internal/orgs/{slug}/figma-policy`, which also needs `FIGMA_RELAY_SERVICE_SECRET`). The policy is the same for every org: `{"mode":"shared","fileKeys":[],"revision":"..."}`. A revoked or rotated token takes effect on the next request.
- The shared Figma OAuth credentials and the raw upstream relay token never reach an org or its agent. The upstream relay is the only process that refreshes the account's authorization.
- The gateway/orchestrator Figma broker authenticates the person, applies EAP tool permissions and audits calls.

Any org can open any file the shared account can reach. Compromising the account, or the server holding its credentials, reaches every such file.

## Creating files

`create_new_file` is Figma's own tool, passed through unchanged: the caller gives `fileName`, `planKey` and `editorType`. Envoy's `create_figma_file` uses the org's `FIGMA_PLAN_KEY`, otherwise the team where the shared account has a Full seat (from `whoami`).

## edit_canvas

`edit_canvas` creates and edits frames, rectangles, ellipses, text and auto layout, reparents nodes and removes nodes. Its input is a bounded array of typed operations; the proxy generates the only JavaScript sent upstream (`use_figma`). Arbitrary JavaScript, dynamic property names, image hashes, component imports and network/account APIs are not accepted. Operations can partially apply before a later Figma failure; inspect the file before retrying a write.

- Create actions require a unique `ref`; later operations in the same call use it as `parent`/`target`. Later calls use the node IDs returned.
- `properties` is fully typed in the tool schema. `fills`/`strokes` are arrays of SOLID paints whose `color` is `"#RRGGBB"`, `"#RGB"` or `{r,g,b}` with 0–1 channels.
- Text nodes take `fontName: {"family":"Inter","style":"Bold"}` (default Inter Regular).
- Validation errors name the failing path and what is accepted. Interpreter failures (`[[canvas-error: …]]`) are passed back with the operation index.

Core's `FIGMA_SHARED_RELAY_BASE_URL` defaults to `https://figma-mcp.zivon.ai`. Core connects every org without a Figma connection of its own to this proxy and exposes the org's Figma catalogue entry and `FIGMA_MCP_URL`/`FIGMA_MCP_AUTH_TOKEN` to Envoy.

## Runtime configuration

The policy proxy requires:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP listener, usually 3100 |
| `CORE_INTERNAL_URL` | Private Core origin |
| `FIGMA_RELAY_SERVICE_SECRET` | Same dedicated secret as Core's policy endpoints |
| `FIGMA_SHARED_RELAY_URL` | Fixed internal URL of the existing account relay, e.g. `http://figma-mcp.figma-mcp.svc.cluster.local/sse` |
| `FIGMA_SHARED_RELAY_TOKEN` | Server-only credential for that upstream relay |

Never configure the shared URL without Core or omit the shared relay token: startup fails rather than falling back to an unrestricted identity. `/health` reports `mode:"shared-account"`. Clients use `/orgs/<slug>/sse`; the public proxy has no unscoped `/sse` endpoint. `/orgs/<slug>/messages` is owned by the authenticated org/session.

Run one policy-proxy replica with **Recreate**; SSE connections live in memory. The existing upstream account relay also remains a single process. Multiple replicas require deliberate session routing and cleanup; this change does not add that.

## Production cutover (once for the platform)

1. Merge/deploy the companion Core changes before switching the proxy. Preserve `FIGMA_RELAY_SERVICE_SECRET` in the existing AWS/External Secrets setup.
2. In operations UI, approve the verified files for **every existing org**, including those currently pointing at the unrestricted relay. Core creates their new org tokens, updates their URLs and drops legacy bypass fields. Do not infer file ownership from an agent-provided URL or a workspace display name.
3. Rotate the upstream `MCP_AUTH_TOKEN` in the existing private secret through your normal secret-management workflow. Any previously exposed global relay token must become invalid. Rotate credentials for any other legacy direct Figma service before treating it as private.
4. Restart the old account relay with one replica/Recreate so it reads the new token. Restart/deploy this policy proxy with the same new token reference. Existing connections will need to reconnect through their org-specific broker URL.
5. Apply `k8s/shared-account/resources.yaml` after setting its reviewed image tag. It configures the shared proxy, existing service-secret reference and HTTPS route, and repoints the old SpeakX public hostname to the guarded proxy. Unrestricted `/sse` calls then fail closed. The raw upstream account relay must remain server-only; do not publish its credential or allow tenants to bypass the policy proxy.
6. Verify health, missing/invalid token rejection, allowed file access, and denied cross-org file/tool/session attempts before inviting additional clients to the shared account.

Production uses `aws-zivon-prod`, the `figma-mcp` namespace and `v2-zivon-core-service.zivon.svc.cluster.local`. The operations acceptance of email invitations is still manual; no Harshita mailbox integration was provisioned by this change. Customers should invite the base address, not `harshita+<org>@ivypods.com`.

## Compatibility and validation

The old dedicated-account credential API and exporter scripts remain solely for rollback/compatibility; the shared UI and proxy do not use them. An org in shared mode cannot read a dedicated OAuth bundle. Legacy single-account stdio/HTTP behavior remains the private upstream; it must not be exposed as the multi-tenant boundary.

`npm ci && npm test` runs the old relay tests and the new shared-account security tests: real MCP SSE clients, cross-org/file/session attempts, revocation, unknown tools/arguments, ownership-policy failures, and generated-code injection tests. Companion Core tests exercise authorization, non-disclosure, file claiming and transaction commit/abort paths. No production client file is modified by these tests.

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
| `FIGMA_SHARED_RELAY_URL` | Fixed internal URL of the account relay: `http://v2-zivon-figma-relay-service.zivon.svc.cluster.local/sse` |
| `FIGMA_SHARED_RELAY_TOKEN` | Server-only credential for that upstream relay |

Never configure the shared URL without Core or omit the shared relay token: startup fails rather than falling back to an unrestricted identity. `/health` reports `mode:"shared-account"`. Clients use `/orgs/<slug>/sse`; the public proxy has no unscoped `/sse` endpoint. `/orgs/<slug>/messages` is owned by the authenticated org/session.

Run one policy-proxy replica with **Recreate**; SSE connections live in memory. The existing upstream account relay also remains a single process. Multiple replicas require deliberate session routing and cleanup; this change does not add that.

## Deployment

Deployed by the shared Zivon pipeline (`.github/workflows/deploy.yaml` → zivon-gitops `zivon-deploy.yml`): `@develop` → dev, `master` → prod. Each run builds one image, `v2-zivon-figma-mcp:<env>_<n>`, and Argo CD rolls it out as two StatefulSets (one pod each) in the `zivon` namespace:

| Service | Mode | Exposure | Env (Secrets Manager) |
| --- | --- | --- | --- |
| `v2-zivon-figma-mcp` | policy proxy (`CORE_INTERNAL_URL` set) | `figma-mcp.zivon.ai`, `figma-mcp-dev.zivon.ai` | `zivon/<env>/v2-zivon-figma-mcp` |
| `v2-zivon-figma-relay` | shared-account relay | in-cluster only | `zivon/<env>/v2-zivon-figma-relay` |

Values live in zivon-gitops `zivon/{dev,prod-aws}/zivon-helm-chart/services/<service>/values.yaml`; the public route uses `timeout: 0s` because SSE sessions are long-lived. Env changes reach the pods on the next deploy (the ExternalSecret is re-read per `deploymentHash`).

- The relay holds the shared Figma account's OAuth refresh token, which Figma can rotate and the relay keeps only in memory. **Never run two relays at once**: scale one to 0 before another starts.
- The relay's `MCP_AUTH_TOKEN` is server-only: never give it to a client or publish a route to the relay. Orgs reach Figma only through the proxy at `/orgs/<slug>/sse` with their own token, which Core generates when operations approve the org's Figma destination.
- If the relay logs `Token refresh failed`, re-authorise the shared account with `scripts/setup-figma-oauth.sh`, update `FIGMA_OAUTH_REFRESH_TOKEN` in `zivon/<env>/v2-zivon-figma-relay` and redeploy.

The raw `k8s/` manifests and the `figma-mcp` namespace they deployed to were retired on 2026-12-03.

## Compatibility and validation

The old dedicated-account credential API and exporter scripts remain solely for rollback/compatibility; the shared UI and proxy do not use them. An org in shared mode cannot read a dedicated OAuth bundle. Legacy single-account stdio/HTTP behavior remains the private upstream; it must not be exposed as the multi-tenant boundary.

`npm ci && npm test` runs the old relay tests and the new shared-account security tests: real MCP SSE clients, cross-org/file/session attempts, revocation, unknown tools/arguments, ownership-policy failures, and generated-code injection tests. Companion Core tests exercise authorization, non-disclosure, file claiming and transaction commit/abort paths. No production client file is modified by these tests.

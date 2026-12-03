# Shared-account Figma MCP proxy

> **Pure pass-through (since 2026-12-02).** This proxy's only job is to put the
> shared Figma login in front of Figma's own MCP server. Every Figma tool,
> argument, result and error goes through unchanged, so Envoy sees Figma exactly
> as Claude Code does when it connects directly. Zivon adds two extras:
> `edit_canvas` (typed canvas edits compiled to `use_figma`) and an optional
> `requestId` on `create_new_file`, which creates the file in the org's approved
> Figma folder. The org token and Core policy check still decide which org may
> use the connection. There is no per-org file boundary (since 2026-12-01).
> Tool access is governed by Zivon's access policy (EAP), where every Figma tool
> is classified. Sections below describing reviewed tools, hidden errors and
> per-file approval are historical.

Clients invite **harshita@ivypods.com** to their Figma files. Operations accepts the invitation and approves the file URLs for the correct Zivon org in the Figma settings panel. The proxy reuses the existing account authorization. No alias account, per-org OAuth consent, credential export or per-org setup script is needed.

An invitation alone is not an org ownership proof. Platform operations must verify the client/file association before approving it. Customers cannot assign arbitrary file keys to themselves. This version approves **individual files**, not entire workspaces or projects.

## Enforcement

- Core stores an exclusive file-to-org registry. A Mongo transaction reserves every file at its unique `_id` and saves the policy; a conflicting claim rolls back the entire update. A file cannot belong to two orgs.
- Core generates a separate encrypted relay token per org. This is a Zivon access credential, not a Figma OAuth grant.
- Every SSE connection and message POST authenticates against Core. The policy endpoint requires both the dedicated service secret and the org token, checks the authoritative file bindings, and returns only the approved file keys/revision.
- The proxy validates every file key, exposes only explicitly reviewed tools and arguments, and keeps sessions scoped to the org/file. Policy changes invalidate existing client sessions. Missing policies and Core failures block access.
- The shared Figma OAuth credentials and raw upstream relay token never reach a tenant or its agent. The existing upstream relay is the only process refreshing that account's authorization.
- Shared-mode Core credential responses omit old console/file-opener/library/project credentials; changing an org to shared mode removes those legacy configuration paths and its per-org OAuth fields.
- The existing gateway/orchestrator Figma broker still authenticates the human, applies EAP tool permissions and audits calls. File restrictions remain enforced by this proxy even if tool-policy enforcement is in shadow mode.

A shared identity has a larger blast radius than separate Figma accounts: compromising that identity or the server holding its credentials can reach all files shared with it. This proxy isolates tenants' normal Zivon access; it does not change the account's permissions inside Figma.

## Available tools

Read tools: `get_metadata`, `get_screenshot`, `get_design_context` (Code Connect forcibly disabled), `get_variable_defs`, `get_motion_context`, `get_figjam`, `download_assets`. `upload_assets` targets approved files only, with batch commit disabled.

`edit_canvas` creates/edits frames, rectangles, ellipses, text and auto layout, reparents nodes and removes nodes inside an approved file. Its input is a bounded array of typed operations; the proxy generates the only JavaScript sent upstream. Arbitrary JavaScript, dynamic property names, image hashes, component imports and network/account APIs are not accepted. Operations can partially apply before a later Figma failure; inspect the file before retrying a write.

- Create actions require a unique `ref`; later operations in the same call use it as `parent`/`target`. Later calls use the node IDs returned.
- `properties` is fully typed in the tool schema. `fills`/`strokes` are arrays of SOLID paints whose `color` is `"#RRGGBB"`, `"#RGB"` or `{r,g,b}` with 0–1 channels; hex is normalised to `{r,g,b}` during validation, so the interpreter only sees the normalised form.
- Text nodes take `fontName: {"family":"Inter","style":"Bold"}` (default Inter Regular). The interpreter loads the final font before setting `characters` or `fontSize`; a font Figma cannot load fails naming the family and style.
- Validation errors name the failing path, what is accepted, and the supported key for common guesses (`fill`/`backgroundColor` → `fills`, `fontFamily`/`fontWeight` → `fontName`). Interpreter failures (`[[canvas-error: …]]`, fixed vocabulary) are passed back to the caller with the operation index; other upstream error text stays hidden.

Account-wide identity/library/Weave/shader/plugin tools, raw `use_figma`, direct session handles, generic resource reads, capture/video job tools, HTML capture and unscoped file creation are unavailable. Unknown upstream tools and arguments are blocked. Tools requiring new, unreviewed arguments are hidden until reviewed. These restrictions are intentional: forwarding the original full tool inventory with a shared identity would not provide org isolation.

## Operations UI

In the org's Figma settings, a platform SUPER_ADMIN sees **Operations: approved Figma files**. Paste verified file URLs/keys (one per line) and save. Saving an empty list disconnects the org and releases its file assignments. Customers see the shared invite address, connection status and their approved file links; they cannot edit the registry.

Core routes:

- `GET /api/orgs/{slug}/figma/shared-policy`: non-secret status for org managers/platform operations.
- `GET/PUT /api/SUPER_ADMIN/orgs/{slug}/figma-policy`: operations configuration; exact SUPER_ADMIN required by the handlers.
- `PUT /internal/orgs/{slug}/figma-policy`: operations service configuration `{ "files": ["https://www.figma.com/design/<key>/..."] }`, guarded by `FIGMA_RELAY_SERVICE_SECRET`.
- `GET /internal/orgs/{slug}/figma-policy`: proxy lookup, additionally requiring `X-Figma-Relay-Token`; returns `{mode:"shared",fileKeys:[...],revision:"..."}` without account credentials.

`FIGMA_SHARED_ACCOUNT_EMAIL` defaults to `harshita@ivypods.com`. Core's `FIGMA_SHARED_RELAY_BASE_URL` defaults to `https://figma-mcp.zivon.ai`. `TOKEN_ENCRYPTION_KEY` must be configured. Core exposes the usual org-scoped Figma catalogue entry and `FIGMA_MCP_URL`/`FIGMA_MCP_AUTH_TOKEN` to the existing orchestrator flow.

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

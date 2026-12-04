# Hosted MCP pattern (copy this)

Streamable HTTP so **Grok Bot Custom connectors** can call this server on Cloud Run.
This is the same pattern as billing-mcp (`billing-integ/mcp-server/oauth.py`).

These MCPs started as a **singular** provider login (one Google account / one QBO company).
**Multi** means a registry of those still-singular rows, plus a grant allowlist — not a
mega-OAuth that logs into every account at once. Hosted mode **never remints** provider tokens.

## Three layers (keep the names)

| Layer | What it is | Where it lives | Grok authorize page? |
| --- | --- | --- | --- |
| **1. Provider credentials** | Per-alias Google OAuth (desk `auth --account`), encrypted `*.enc` | Token store / Secret Manager | **No.** Never. |
| **2. MCP HTTP token** | Gate for `POST /mcp` | `MCP_HTTP_TOKEN` | **Yes.** Billing-style wrapper around this token only. |
| **3. Session grant** | Slice of layer-1 aliases this brain may use (`Personal Brain Grant 3`, `StrombackBrain2`) | Host-local `grants.json`; bound into layer-2 access JWT as grant **name** | Grant *code* field only — not Google login. |

Do not mix layer 1 into Grok connector OAuth. Do not replace per-account desk mint with a mega-OAuth.

## Why billing connects and a Bearer-only `/mcp` does not

Grok.com Custom connectors **always** ask for OAuth client/endpoints. They do not paste a static
Bearer. Without `/.well-known/oauth-authorization-server`, DCR `/oauth/register`, `/oauth/authorize`,
and `/oauth/token`, Grok storms `POST /mcp` → Cloud Run **429 no available instance**.

CLI / Hermes still send `Authorization: Bearer <MCP_HTTP_TOKEN>` (layer 2, no OAuth). With grants enforced, that static bearer is grantless unless `MCP_HTTP_TOKEN_GRANT` names a grant. The variable is off by default and is not set in deploy config.

## Endpoints to implement

Public origin = `https://$MCP_PUBLIC_HOST` (never `localhost:8787` in hosted mode).

| Method | Path | Auth |
| --- | --- | --- |
| GET | `/health` | none |
| GET | `/.well-known/oauth-authorization-server` | none |
| GET | `/.well-known/oauth-protected-resource` | none |
| POST | `/oauth/register` | none (DCR; return `client_id: grok`) |
| GET/POST | `/oauth/authorize` | HTML form: MCP token + the grant's secret code (required on hosted) |
| POST | `/oauth/token` | authorization_code + PKCE S256, or refresh_token |
| POST | `/mcp` | Bearer: static MCP token **or** HMAC access JWT |

Access tokens are HMAC-SHA256 JWTs. Hosted signs them with the Secret Manager file
`google-mcp-jwt-signing-key` (`MCP_JWT_SIGNING_KEY_FILE`). Desk may set `MCP_JWT_SIGNING_KEY`.
The static bearer (`MCP_HTTP_TOKEN` / `MCP_API_KEY`) is not the signing key. Access lifetime
is 1 hour. Refresh defaults to 30 days (`MCP_OAUTH_REFRESH_TTL`, seconds) and keeps `gname`.
Claim `gname` is the session grant **name** (layer 3). Never put grant codes or Google tokens in the JWT.
Refresh refuses a `gname` that is not in the current `grants.json`, and both refresh and `/mcp` refuse a token whose `iat` is earlier than that grant's optional `notBefore`. Authorization-code exchange applies those same two checks to the code JWT before it mints tokens, so a code issued before `notBefore`, or for a grant that was removed, is `invalid_grant` and does not receive a fresh `iat`. Name lookup re-reads the file, so a removal applies without a restart. `/mcp` answers 401 for a removed `gname` and serves no tools. The authorize page does not list grant names. On hosted, that form always requires the grant's secret code, compared in constant time, whether or not `GOOGLE_GRANTS_ENFORCE` is set. A bearer holder who does not know the code gets no token. Desk/stdio still requires the code only when enforcement is on.
A missing, short, or unreadable hosted key fails closed: `/oauth/authorize`, `/oauth/token`, and
JWT verification refuse, and they do not fall back to the bearer. Mounting a new key invalidates
every existing Grok JWT; the connector re-authorizes at `/oauth/authorize` with a grant code.

On each `/mcp` request, if the Bearer is a JWT, restore the grant with `resolveGrantByName(gname)`
into `AsyncLocalStorage`. When grants are enforced, a JWT missing or unknown `gname` is rejected
at the `/mcp` gate (HTTP 403) — do not wait for a tool to fail. A static bearer is wrapped in
`runWithGrant(staticBearerGrant())`: `MCP_HTTP_TOKEN_GRANT` is an optional grant name, resolved
on every request; unset or unknown is null and fails closed. It does not use in-process
`set_grant` or `GOOGLE_GRANT_CODE`. On hosted (`MCP_HOSTED` / `K_SERVICE`) `activeGrant()` is
only that request grant or null, `GOOGLE_GRANT_CODE` is ignored, and `set_grant` refuses. A grant code shorter than 24 characters, or equal to its name ignoring case, is rejected on load. The error names the grant only, and hosted fails closed even when enforcement is off. Stdio/CLI still calls `set_grant` and may use `GOOGLE_GRANT_CODE`.
Codes never go in the JWT.

## Hosted must not

- Bind **8000 / 8787 / 4242** or open a browser (`K_SERVICE` / `MCP_HOSTED=1`).
- Run provider OAuth (`auth --account`) on Cloud Run.
- Steal a loopback `redirect_uri` with HTML-200 + meta-refresh to grok.com. Grok Bot
  Plugins **Reopen** uses `http://localhost:8787/callback` and the desk process holds
  the PKCE verifier — **302 to that URI**. grok.com Custom still 302s to
  `https://grok.com/connectors-oauth-exchange-code/` because that is what it requested.
- Advertise the curated surface on the first `tools/list` (Grok freezes that list and does not
  rebind after discover). Do not set `GOOGLE_DISCOVERY=eager` or `GOOGLE_REVEAL_AT_BOOT=all`
  unless the client needs the generated long tail; a huge `tools/list` plus Grok retries
  contributes to 429s.

Missing layer-1 tokens: **desk-mint error** (mint on a desk, mount `*.enc`).

## Desk remint → Secret Manager (fail-closed)

Hosted never remints. After a desk `auth --account <alias>`, Cloud Run still serves the previous refresh until Secret Manager `google-mcp-token-<alias>` gets a new version **and** the service remounts. A Fedora remint of `stromback.enc` that skipped SM left `google-mcp-token-stromback` on the revoked refresh (`invalid_grant`); Olga stayed green.

Operator one-liner (Young Ma):

```bash
mcp-google-multi auth --account <alias> --upload-sm --project myflow-260730
# or two-step (existing desk *.enc, no OAuth):
mcp-google-multi upload-sm --account <alias> --project myflow-260730
```

`--upload-sm` / `GOOGLE_UPLOAD_SM=1` is fail-closed: SM error exits non-zero and reverts the desk `*.enc` to prior bytes when a prior file existed. Explicit project only (`--project` / `GOOGLE_CLOUD_PROJECT` / `GCP_PROJECT`). Never `gcloud config get-value project`. Credentials are never printed.

Corner: in-repo secret id is `google-mcp-token-<alias>` (incident-confirmed for `stromback`). Cloud Run copies `*.enc` from `/mnt/tok-*` (`docker/entrypoint.sh`). A version bump is not a remount — Bulkhead remounts the secret volume (secret id + alias) before HAL `gmail_get_profile`.

### Hosted refresh rotation

Connect / desk remint to SM is not enough. Google refresh on Cloud Run must not write `/tmp/google-tokens` or `/mnt/tok-*` as success. Rotation persist is the same writer as Connect: encrypt + in-memory upsert → fail-closed Secret Manager version of `google-mcp-token-<alias>` (explicit `GOOGLE_CLOUD_PROJECT`) → overlay. SM failure does not keep the rotated token. Desk/stdio may still write local `*.enc` after SM success.

Prove (dry-run default, no network; `--live` is not for this PR):

```bash
npm run prove:google-mcp-token-secret -- --project <gcp-project> --alias <alias>
```

## Grok Custom connector fields

House operator runbook (catalog vs Custom, `localhost:8787` Retry → `connectors-oauth-error`, what to paste): AIC `docs/grok-custom-connector-oauth.md`.

On grok.com this MCP is **not** a catalog tile. **New Connector** → **Custom** → Name + Server URL only (finish URL grok.com). Grok Bot Plugins **Reopen** uses `localhost:8787` on purpose — the desktop app is listening; 302 there.

| Field | Value |
| --- | --- |
| Server URL | `https://$MCP_PUBLIC_HOST/mcp` |
| Client ID | `grok` |
| Client Secret | (blank) |
| Authorization Endpoint | `https://$MCP_PUBLIC_HOST/oauth/authorize` |
| Token Endpoint | `https://$MCP_PUBLIC_HOST/oauth/token` |
| Scopes | `mcp:tools` |
| Token Auth Method | `none (PKCE only)` |

## Env (hosted)

```
PORT=8080
MCP_HTTP_TOKEN=  # layer 2 — Secret Manager, never commit. Not the JWT signing key.
MCP_JWT_SIGNING_KEY_FILE=/mnt/jwt-signing-key/google-mcp-jwt-signing-key
MCP_PUBLIC_HOST=google-multi-mcp-tdhsljvruq-uc.a.run.app
GOOGLE_ACCOUNTS=alias:email,...
MASTER_KEY=
TOKEN_STORE_PATH=/tmp/google-tokens
GOOGLE_GRANTS_PATH=/mnt/grants/grants.json
GOOGLE_GRANTS_ENFORCE=true
# GOOGLE_REVEAL_AT_BOOT=  # keep small on Grok
```

Grant **codes** stay in host-local `grants.json`. Names `Personal Brain Grant 3` and
`StrombackBrain2` are public; codes are not.

## Copy to the next server

1. Keep singular provider OAuth as a desk CLI (`auth --account` / QBO company mint).
2. Add Streamable HTTP `/mcp` gated by `MCP_HTTP_TOKEN`.
3. Copy this OAuth wrapper (`src/oauth.ts` + well-known) around **that token only**.
4. Bind the session grant name into the access JWT; restore with ALS on each request.
5. Fail closed: no grant → no accounts; no provider token → desk-mint error.

Reference implementation (working Grok OAuth): `billing-integ/mcp-server/oauth.py`.
This repo: `src/oauth.ts`, `src/hosted.ts`, `src/session-grant.ts`, `src/http.ts`.

## Hosted downloads (return-bytes)

On Cloud Run (`MCP_HOSTED` / `K_SERVICE`), these tools return file bytes in the MCP result instead of writing `savePath` on the container:

- `gmail_download_attachment`
- `drive_download`
- `drive_export`

Shape: `{ filename, mimeType, size, encoding: "base64", data }`. Desk/stdio still requires `savePath` and writes locally. If a caller passes `savePath` while hosted, it is ignored (optional `note` in the payload).

## Hosted uploads (inline bytes)

`drive_upload` on Cloud Run cannot read `localPath` (there is no laptop filesystem; a path-only call fails closed and does not create a file). Pass one of:

- `contentBase64` — standard base64 or base64url file bytes (same encoding as the `data` field from hosted downloads)
- `content` — the same bytes; this is the Gmail attachment field name

Plus `filename`. Optional `mimeType`, `parentFolderId`, `convertTo`, `account`.

When inline bytes are set they are the upload, including if `localPath` is also present. Empty, invalid, or missing bytes fail closed. Desk/stdio still accepts `localPath` when inline bytes are omitted. A Drive file that comes back with `size` 0 is not a usable `fileId`.


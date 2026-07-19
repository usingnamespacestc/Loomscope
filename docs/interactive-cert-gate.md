# Interactive write-gate (mTLS-backed) for public exposure

Status: **proposed / implemented on `feat/interactive-cert-gate`**
Author: change log for the "public Loomscope, but only my certificate
devices can *do* anything" work (2026-07-19).

## 1. Why

We want to reach prod Loomscope over the public internet
(`loomscope.unstc.site`, Cloudflare Tunnel + Access/GitHub) because the
`ssh -L 5180` workflow is cumbersome. But Loomscope is **not a passive
viewer** — past the gate it can spawn Claude Code (`POST
/api/sessions/new`, `/api/turns`), write the filesystem (`/api/fs`),
trash files (`/api/trash`), rewrite the permission-rule set
(`/api/permission-rules`), and flip its own security posture
(`PATCH /api/preferences`, `/api/cc-hook-onboarding`). Its blast radius
is **the whole machine**, and it defaults to `permissionMode:
"bypassPermissions"`. That is why it was historically kept off the
public internet.

The chosen risk posture (user, 2026-07-19):

> Normal GitHub login → **read-only**. Enabling **interactive** (the
> dangerous capabilities) requires a **client certificate** on the
> device.

So the worst case for a stolen Access session becomes *"someone reads my
transcripts"* (a confidentiality problem) instead of *"someone owns my
machine"* (a catastrophe).

## 2. Critical finding that motivates this work

The existing `interactiveMode` preference is **UI-only, NOT a security
boundary**. `preferences.ts` documents it as "Loomscope *hides* every
write affordance … Read via the `useInteractiveMode()` hook on the
**frontend**", and no server route consults it. A caller who holds a
GitHub-Access session can therefore `curl -X POST /api/sessions/new`
directly and spawn an agent regardless of the toggle. **"Read-only" must
be enforced server-side or it is decorative.** This change adds that
enforcement.

## 3. Design

### 3.1 Gate by HTTP method, not a route name-list

Route audit (2026-07-19): every **GET** endpoint is read-only
(transcripts, sessions, workspaces, search, git-diff, SSE); every
**mutation** (`POST`/`PUT`/`PATCH`/`DELETE`) is a write/execute action.
`/api/search` is GET-only, so gating all mutations does not break
read-only browsing. This is more robust than maintaining a hand-written
"dangerous paths" list (which silently rots when a route is added).

**Rule:** a request is gated when
`method ∈ {POST, PUT, PATCH, DELETE}` **and** it is a *public* request
(§3.3), **except** the exempt prefixes in §3.2.

### 3.2 Exemptions (mutations that must stay open)

- `**/api/cc-hook**` and `**/api/cc-hook/***` — server-to-server hook
  delivery from Claude Code. Authenticated by `X-Loomscope-Secret`, not
  by a user certificate; the shim that calls it has no cert. Gating it
  would break the hook pipeline (and it never reaches the browser
  origin anyway).

Everything else mutating is gated.

### 3.3 Trust model — public vs. local

The origin is `http://127.0.0.1:5180`, reachable only via (a) the
`cloudflared` tunnel (public) or (b) direct localhost (`ssh -L`, on-box).
A public attacker **cannot** reach `127.0.0.1:5180` directly, so every
public request is proxied by Cloudflare and carries Cloudflare markers
(`cf-ray`, and — behind Access — `cf-access-jwt-assertion`) that the
attacker cannot strip (Cloudflare adds them *after* the attacker's
request).

- **No Cloudflare marker** → direct localhost / `ssh -L` → *trusted* →
  allowed (preserves the existing local interactive workflow unchanged).
- **Cloudflare marker present** → public → the gate applies: a mutation
  requires a verified-certificate signal (§3.4), else **403**.

### 3.4 The verified-certificate signal (decoupled from Cloudflare)

Loomscope reads a **configurable request header** that Cloudflare's edge
sets to the mTLS result. Default env:

```
LOOMSCOPE_INTERACTIVE_CERT_HEADER=X-Loomscope-Cert-Verified   # header name
LOOMSCOPE_INTERACTIVE_CERT_VALUE=1                            # required value
```

When these are **unset, the gate is disabled** (no behavior change — the
default localhost / private deployment is untouched). Setting them turns
on public-mutation gating. Keeping the *check* in Loomscope (not a
Cloudflare path-list) is what makes it route-aware and future-proof: a
new write route is gated automatically by its method.

**Spoofing:** the header is only trusted on Cloudflare-marked requests,
and Cloudflare must **overwrite** (not merely append) it so a client
cannot supply its own — see §4. A localhost attacker who could forge the
header already has shell access, i.e. is past the threat model.

## 4. Cloudflare side (edge does the crypto)

The certificate cryptography lives at Cloudflare because the tunnel
terminates TLS at the edge; the client cert never reaches the origin.
Availability confirmed (2026-07-19 docs): **all plans can run mTLS with a
Cloudflare-managed CA**; uploading your own root CA is Enterprise-only.
So use the **Cloudflare-managed client-certificate CA** (free).

Setup (dashboard; a scoped API token cannot manage the CA):

1. **SSL/TLS → Client Certificates** → create a CF-managed CA, issue one
   client certificate per device, install each into that device's
   browser/OS keychain.
2. **Enable mTLS** for `loomscope.unstc.site` (Client Certificates →
   Hosts).
3. **Forward the result to the origin.** One of:
   - **(recommended) Transform Rule — Modify Request Header → *Set
     dynamic*** `X-Loomscope-Cert-Verified` = expression
     `cf.tls_client_auth.cert_verified`. *Set* (not *Add*) so a
     client-supplied copy is overwritten. This is the header Loomscope
     reads (§3.4).  ⚠️ **To verify on the free plan:** that
     `cf.tls_client_auth.cert_verified` is usable in a Transform Rule
     expression on this plan.
   - **(alternative) Access JWT** — keep GitHub as the Access policy and
     validate `cf-access-jwt-assertion` in Loomscope, checking an mTLS
     claim. Cryptographically un-spoofable (signed; validate via the
     team JWKS) but needs the JWT to carry the mTLS factor + a JWT-verify
     dependency. Deferred unless the Transform-Rule path is unavailable.
4. **Access policy** stays **GitHub only** (so read-only works without a
   cert). mTLS is *requested* (optional) at the TLS layer, not *required*
   by Access — the requirement is enforced per-mutation by Loomscope.

`LOOMSCOPE_ALLOWED_ORIGIN` must include `https://loomscope.unstc.site`
(comma-listed with `http://localhost:5180`) or the app 403s on the CORS
origin check — orthogonal to this gate, see the tunnel-deploy notes.

## 5. What ships in Loomscope (this change)

- `src/server/middleware/interactiveGate.ts` — the method+public+exempt
  gate described above, configured from env, injectable for tests.
- Wired in `app.ts` **before** the mutating routers and **after** the
  `/api/cc-hook` mount is exempted.
- Unit tests: gated 403 on a public mutation without the header; allowed
  with it; allowed for GET; allowed for local (no CF marker); exempt for
  `/api/cc-hook`; disabled entirely when env unset.
- No change to the frontend `interactiveMode` toggle — it stays as the
  UX affordance-hider; this gate is the *enforcement* underneath.

## 6. Verification (post-deploy)

1. Local (`ssh -L`): interactive still works (no CF marker → trusted).
2. Public, no cert, GitHub only: browsing works; any write → 403.
3. Public, with cert installed: writes work.
4. Spoof attempt: public request with a hand-set
   `X-Loomscope-Cert-Verified: 1` but no real cert → still 403 (Cloudflare
   overwrote it). **Test this explicitly** — it validates §3.4/§4.

## 7. Residual risk (accepted)

- A stolen Access session with no device cert → transcript **read**
  exposure (transcripts can contain secrets/code). Mitigation ceiling,
  not zero.
- Correctness of the CF overwrite config is load-bearing for anti-spoof;
  step 6.4 is the guard test.
- Interactive still runs with `bypassPermissions` by default; consider
  turning it off so even a cert-holding-but-compromised device is gated
  by the per-tool permission prompt. Tracked separately.

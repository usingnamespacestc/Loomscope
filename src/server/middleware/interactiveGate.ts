// Server-side enforcement of "read-only unless a device certificate is
// verified" for PUBLIC (Cloudflare-proxied) mutations. This is the
// enforcement the UI-only `interactiveMode` preference never had — a
// caller with a GitHub-Access session can otherwise POST /api/sessions/
// new directly and spawn an agent. See docs/interactive-cert-gate.md for
// the full threat model, trust model, and Cloudflare setup.
//
// 中: 服务端"公网写操作必须带已验证的设备证书"的强制门。前端那个
// interactiveMode 只是隐藏按钮、不是边界;这里才是真边界。见
// docs/interactive-cert-gate.md。

import type { MiddlewareHandler } from "hono";

const GATED_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Mutating paths that must stay open even under the gate. */
function isExemptPath(path: string): boolean {
  // Server-to-server hook delivery from Claude Code — authenticated by
  // X-Loomscope-Secret, carries no user certificate, never a browser
  // action.
  return path === "/api/cc-hook" || path.startsWith("/api/cc-hook/");
}

/**
 * Did this request arrive through Cloudflare (= public)? Cloudflare
 * always stamps `cf-ray`, and behind Access also `cf-access-jwt-
 * assertion`. A direct localhost / `ssh -L` request has neither, and a
 * public attacker cannot reach 127.0.0.1:5180 to omit them, so their
 * absence safely means "trusted local".
 */
function isCloudflareRequest(headers: Headers): boolean {
  return headers.has("cf-ray") || headers.has("cf-access-jwt-assertion");
}

export interface InteractiveGateOptions {
  /** Header Cloudflare sets to the mTLS result, e.g. `X-Loomscope-Cert-Verified`. */
  certHeader?: string;
  /** Value that header must equal for the request to count as verified. */
  certValue?: string;
  /** Test seam — override the "is this a public (Cloudflare) request" check. */
  isPublic?: (headers: Headers) => boolean;
}

/**
 * Gate every mutating, non-exempt, PUBLIC request on the verified-cert
 * header (403 otherwise). No-op when `certHeader`/`certValue` are unset
 * (the default private/localhost deployment is untouched). Reads never
 * gated; local requests never gated; `/api/cc-hook` never gated.
 */
export function interactiveGate(
  opts: InteractiveGateOptions = {},
): MiddlewareHandler {
  const certHeader = opts.certHeader;
  const certValue = opts.certValue;
  const isPublic = opts.isPublic ?? isCloudflareRequest;
  const enabled = Boolean(certHeader && certValue);

  return async (c, next) => {
    if (!enabled) return next();
    if (!GATED_METHODS.has(c.req.method)) return next();
    if (isExemptPath(c.req.path)) return next();
    if (!isPublic(c.req.raw.headers)) return next();

    if (c.req.header(certHeader as string) === certValue) return next();
    return c.json(
      {
        error:
          "interactive-gate: this action requires a verified device certificate",
        hint: "read-only over the public gateway — install your client certificate to enable writes",
      },
      403,
    );
  };
}

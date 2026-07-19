// interactiveGate — unit tests. See docs/interactive-cert-gate.md.

import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { interactiveGate } from "@/server/middleware/interactiveGate";

const CERT_HEADER = "X-Loomscope-Cert-Verified";
const CERT_VALUE = "1";
const configured = { certHeader: CERT_HEADER, certValue: CERT_VALUE };

function makeApp(opts?: Parameters<typeof interactiveGate>[0]) {
  const app = new Hono();
  app.use("*", interactiveGate(opts));
  app.get("/api/sessions", (c) => c.json({ ok: "read" }));
  app.post("/api/sessions/new", (c) => c.json({ ok: "write" }));
  app.post("/api/cc-hook", (c) => c.body(null, 204));
  return app;
}

/** Cloudflare-marked (= public) request headers. */
const cf = (extra: Record<string, string> = {}) => ({
  "cf-ray": "abc123-SEA",
  ...extra,
});

describe("interactiveGate", () => {
  it("is a no-op when unconfigured (env unset)", async () => {
    const app = makeApp({});
    const res = await app.request("/api/sessions/new", {
      method: "POST",
      headers: cf(),
    });
    expect(res.status).toBe(200);
  });

  it("allows GET (read) even public without a cert", async () => {
    const res = await makeApp(configured).request("/api/sessions", {
      headers: cf(),
    });
    expect(res.status).toBe(200);
  });

  it("403s a PUBLIC mutation without the verified-cert header", async () => {
    const res = await makeApp(configured).request("/api/sessions/new", {
      method: "POST",
      headers: cf(),
    });
    expect(res.status).toBe(403);
  });

  it("allows a public mutation WITH the verified-cert header", async () => {
    const res = await makeApp(configured).request("/api/sessions/new", {
      method: "POST",
      headers: cf({ [CERT_HEADER]: CERT_VALUE }),
    });
    expect(res.status).toBe(200);
  });

  it("403s a spoofed/wrong cert header value", async () => {
    const res = await makeApp(configured).request("/api/sessions/new", {
      method: "POST",
      headers: cf({ [CERT_HEADER]: "wrong" }),
    });
    expect(res.status).toBe(403);
  });

  it("allows a LOCAL mutation (no Cloudflare marker) — trusted ssh -L / on-box", async () => {
    const res = await makeApp(configured).request("/api/sessions/new", {
      method: "POST",
    });
    expect(res.status).toBe(200);
  });

  it("exempts /api/cc-hook (server-to-server) even public without a cert", async () => {
    const res = await makeApp(configured).request("/api/cc-hook", {
      method: "POST",
      headers: cf(),
    });
    expect(res.status).toBe(204);
  });

  it("treats cf-access-jwt-assertion as a public marker", async () => {
    const res = await makeApp(configured).request("/api/sessions/new", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": "x.y.z" },
    });
    expect(res.status).toBe(403);
  });
});

// Server HTTP probe tests cover startup plugin HTTP routing and standalone
// MCP App HTTP routing through the in-memory HTTP harness. Readiness,
// liveness, startup, and health probe endpoint behavior live in
// server-http.probe-endpoints.test.ts.
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_NONE,
  createRequest,
  createResponse,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";

type GatewayServerHarness = Parameters<typeof dispatchRequest>[0];
type GatewayRequestOptions = Parameters<typeof createRequest>[0];

async function sendGatewayRequest(server: GatewayServerHarness, options: GatewayRequestOptions) {
  const req = createRequest(options);
  const { res, getBody } = createResponse();
  await dispatchRequest(server, req, res);
  return { res, getBody };
}

async function withMarkedControlUiRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(nodePath.join(os.tmpdir(), "openclaw-http-routing-"));
  try {
    await fs.writeFile(nodePath.join(root, "index.html"), "<html>spa fallback</html>\n");
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("startup plugin HTTP routing", () => {
  it("keeps unclaimed webhook POSTs outside the root Control UI SPA", async () => {
    await withMarkedControlUiRoot(async (controlUiRoot) => {
      let sidecarsReady = false;
      const handlePluginRequest = vi.fn(async () => false);
      await withGatewayServer({
        prefix: "startup-plugin-post-root-control-ui",
        resolvedAuth: AUTH_NONE,
        overrides: {
          controlUiEnabled: true,
          controlUiBasePath: "",
          controlUiRoot: { kind: "resolved", path: controlUiRoot },
          handlePluginRequest,
          shouldEnforcePluginGatewayAuth: () => false,
          isStartupPluginRuntimeReady: () => sidecarsReady,
        },
        run: async (server) => {
          const request = {
            path: "/slack/events",
            method: "POST",
            headers: { accept: "text/html" },
          };
          const starting = createResponse();
          await dispatchRequest(server, createRequest(request), starting.res);

          expect(starting.res.statusCode).toBe(503);
          expect(starting.setHeader).toHaveBeenCalledWith("Retry-After", "1");
          expect(starting.getBody()).toBe("Plugin runtime is starting");

          sidecarsReady = true;
          const ready = createResponse();
          await dispatchRequest(server, createRequest(request), ready.res);

          expect(ready.res.statusCode).toBe(404);
          expect(ready.setHeader).toHaveBeenCalledWith("Content-Type", "text/plain; charset=utf-8");
          expect(ready.getBody()).toBe("Not Found");
          expect(handlePluginRequest).toHaveBeenCalledTimes(2);
        },
      });
    });
  });

  it("uses Accept to route only the unclaimed Control UI SPA fallback", async () => {
    await withMarkedControlUiRoot(async (controlUiRoot) => {
      let sidecarsReady = false;
      await withGatewayServer({
        prefix: "startup-plugin-get-accept-root-control-ui",
        resolvedAuth: AUTH_NONE,
        overrides: {
          controlUiEnabled: true,
          controlUiBasePath: "",
          controlUiRoot: { kind: "resolved", path: controlUiRoot },
          handlePluginRequest: async () => false,
          shouldEnforcePluginGatewayAuth: () => false,
          isStartupPluginRuntimeReady: () => sidecarsReady,
        },
        run: async (server) => {
          const htmlCases = [
            {
              name: "browser",
              accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            { name: "bare curl", accept: "*/*" },
            { name: "missing header", accept: undefined },
            { name: "empty header", accept: "" },
            { name: "rejected HTML with wildcard", accept: "text/html;q=0, */*" },
            { name: "nonzero HTML quality", accept: "text/html;q=0.5" },
            { name: "text wildcard", accept: "text/*" },
          ];
          const nonHtmlCases = [
            { name: "JSON", accept: "application/json" },
            { name: "event stream", accept: "text/event-stream" },
            { name: "zero-quality HTML", accept: "text/html;q=0" },
            { name: "zero-quality wildcard", accept: "*/*;q=0" },
            { name: "mixed-case zero quality", accept: "text/html;Q=0" },
            { name: "zero-quality text wildcard", accept: "text/*;q=0" },
          ];
          for (const ready of [false, true]) {
            sidecarsReady = ready;
            for (const testCase of htmlCases) {
              const { res, getBody } = await sendGatewayRequest(server, {
                path: "/unclaimed-spa-route",
                method: "GET",
                headers: testCase.accept === undefined ? undefined : { accept: testCase.accept },
              });

              expect(res.statusCode, `${testCase.name} ready=${ready}`).toBe(200);
              expect(getBody(), `${testCase.name} ready=${ready}`).toContain("spa fallback");
            }

            for (const testCase of nonHtmlCases) {
              const response = createResponse();
              await dispatchRequest(
                server,
                createRequest({
                  path: "/unclaimed-spa-route",
                  method: "GET",
                  headers: { accept: testCase.accept },
                }),
                response.res,
              );

              expect(response.res.statusCode, `${testCase.name} ready=${ready}`).toBe(
                ready ? 404 : 503,
              );
              expect(response.setHeader).toHaveBeenCalledWith(
                "Content-Type",
                "text/plain; charset=utf-8",
              );
              expect(response.getBody()).toBe(ready ? "Not Found" : "Plugin runtime is starting");
              if (ready) {
                expect(response.setHeader).not.toHaveBeenCalledWith("Retry-After", "1");
              } else {
                expect(response.setHeader).toHaveBeenCalledWith("Retry-After", "1");
              }
            }
          }
        },
      });
    });
  });
});

describe("standalone MCP App HTTP routing", () => {
  it.each([
    {
      name: "disabled shell",
      enabled: false,
      requestPath: "/__openclaw__/mcp-app",
    },
    {
      name: "disabled view",
      enabled: false,
      requestPath: "/__openclaw__/mcp-app/view",
    },
    {
      name: "enabled malformed child",
      enabled: true,
      requestPath: "/__openclaw__/mcp-app/other",
    },
  ])(
    "returns 404 for the $name instead of Control UI HTML",
    async ({ name, enabled, requestPath }) => {
      await withMarkedControlUiRoot(async (controlUiRoot) => {
        await withGatewayServer({
          prefix: `mcp-app-routing-${name}`,
          resolvedAuth: AUTH_NONE,
          overrides: {
            controlUiEnabled: true,
            controlUiBasePath: "",
            controlUiRoot: { kind: "resolved", path: controlUiRoot },
            getRuntimeConfig: () => ({
              gateway: { trustedProxies: [] },
              mcp: { apps: { enabled } },
            }),
          },
          run: async (server) => {
            const { res, getBody } = await sendGatewayRequest(server, {
              path: requestPath,
              method: "GET",
            });

            expect(res.statusCode).toBe(404);
            expect(getBody()).toBe("Not Found");
          },
        });
      });
    },
  );

  it.each([
    { name: "disabled endpoint", enabled: false, requestPath: "/__openclaw__/mcp-app" },
    { name: "malformed child", enabled: true, requestPath: "/__openclaw__/mcp-app/other" },
  ])("preserves plugin precedence for a $name", async ({ enabled, requestPath }) => {
    const handlePluginRequest = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 204;
      res.end();
      return true;
    });
    await withGatewayServer({
      prefix: "mcp-app-routing-plugin-precedence",
      resolvedAuth: AUTH_NONE,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "",
        handlePluginRequest,
        shouldEnforcePluginGatewayAuth: () => false,
        getRuntimeConfig: () => ({
          gateway: { trustedProxies: [] },
          mcp: { apps: { enabled } },
        }),
      },
      run: async (server) => {
        const { res } = await sendGatewayRequest(server, {
          path: requestPath,
          method: "GET",
        });

        expect(res.statusCode).toBe(204);
        expect(handlePluginRequest).toHaveBeenCalledOnce();
      },
    });
  });

  it("returns 404 for disabled GET routes when the Control UI is root-mounted", async () => {
    await withGatewayServer({
      prefix: "openai-compat-disabled-root-control-ui",
      resolvedAuth: AUTH_NONE,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "",
      },
      run: async (server) => {
        for (const path of [
          "/v1",
          "/v1/",
          "/v1/models",
          "/v1/models/openclaw",
          "/v1/chat/completions",
          "/v1/responses",
          "/v1/embeddings",
        ]) {
          const { res, getBody } = await sendGatewayRequest(server, {
            path,
            method: "GET",
          });

          expect(res.statusCode, path).toBe(404);
          expect(getBody(), path).toBe("Not Found");
        }
      },
    });
  });

  it.each([
    { name: "chat completions", enabled: { openAiChatCompletionsEnabled: true } },
    { name: "responses", enabled: { openResponsesEnabled: true } },
  ])("keeps $name model discovery ahead of a root-mounted Control UI", async ({ enabled }) => {
    await withGatewayServer({
      prefix: "openai-compat-enabled-root-control-ui",
      resolvedAuth: AUTH_NONE,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "",
        ...enabled,
      },
      run: async (server) => {
        const { res, getBody } = await sendGatewayRequest(server, {
          path: "/v1/models",
          method: "GET",
          headers: { "x-openclaw-scopes": "operator.read" },
        });

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(getBody())).toMatchObject({
          object: "list",
          data: expect.arrayContaining([expect.objectContaining({ id: "openclaw/default" })]),
        });
      },
    });
  });
});

import { describe, expect, it } from "vitest";
import * as actualConfig from "../config/config.js";
import { createGatewayConfigOverrides } from "./test-helpers.config-runtime.js";

describe("gateway test config runtime", () => {
  const configMock = createGatewayConfigOverrides(actualConfig);

  it("disables the audit worker by default", () => {
    expect(configMock.applyConfigOverrides({}).logging?.audit).toEqual({ enabled: false });
  });

  it("preserves an explicit audit configuration", () => {
    expect(
      configMock.applyConfigOverrides({ logging: { audit: { enabled: true } } }).logging?.audit,
    ).toEqual({
      enabled: true,
    });
  });
});

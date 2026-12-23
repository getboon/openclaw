// Vitest unit src config wires the unit src test shard.
import { mergeConfig } from "vitest/config";
import { controlUiLocaleModulesPlugin } from "../../ui/config/control-ui-locales.ts";
import { createUnitVitestConfigWithOptions } from "./vitest.unit.config.ts";

export default mergeConfig(
  createUnitVitestConfigWithOptions(process.env, {
    name: "unit-src",
    includePatterns: ["src/**/*.test.ts"],
    extraExcludePatterns: ["src/acp/**", "src/security/**"],
  }),
  // src/i18n/registry.test.ts deliberately imports the real ui/ locale registry
  // as a cross-boundary smoke test; that registry now lazy-loads locales through
  // this virtual module, so the plugin must resolve it here too.
  { plugins: [controlUiLocaleModulesPlugin()] },
);

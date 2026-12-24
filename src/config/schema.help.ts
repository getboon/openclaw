// Defines user-facing config field help text for docs and UI surfaces.
import { AGENT_FIELD_HELP } from "./schema.help.agents.js";
import { AUTOMATION_FIELD_HELP } from "./schema.help.automation.js";
import { BOON_CHANNELS_FIELD_HELP } from "./schema.help.boon-channels.js";
import { BOON_INTEGRATIONS_FIELD_HELP } from "./schema.help.boon-integrations.js";
import { BOON_MODELS_FIELD_HELP } from "./schema.help.boon-models.js";
import { BOON_RUNTIME_FIELD_HELP } from "./schema.help.boon-runtime.js";
import { CORE_FIELD_HELP } from "./schema.help.core.js";
import { MODEL_FIELD_HELP } from "./schema.help.models.js";
import { RUNTIME_FIELD_HELP } from "./schema.help.runtime.js";

export const FIELD_HELP: Record<string, string> = {
  ...CORE_FIELD_HELP,
  ...RUNTIME_FIELD_HELP,
  ...MODEL_FIELD_HELP,
  ...AGENT_FIELD_HELP,
  ...AUTOMATION_FIELD_HELP,
  // boon-owned config surfaces (ACP runtime, memorySearch/qmd, marketplaces, etc.)
  // not yet split into the shared schema.help.*.ts modules above; these keys
  // intentionally override any shared entry of the same path.
  ...BOON_RUNTIME_FIELD_HELP,
  ...BOON_CHANNELS_FIELD_HELP,
  ...BOON_MODELS_FIELD_HELP,
  ...BOON_INTEGRATIONS_FIELD_HELP,
};

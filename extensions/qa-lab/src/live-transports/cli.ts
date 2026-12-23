// Qa Lab plugin module implements cli behavior.
import { listQaRunnerCliContributions } from "openclaw/plugin-sdk/qa-runner-runtime";
import { discordQaCliRegistration } from "./discord/cli.js";
import { matrixQaCliRegistration } from "./matrix/cli.js";
import type { LiveTransportQaCliRegistration } from "./shared/live-transport-cli.js";
import { slackQaCliRegistration } from "./slack/cli.js";
import { telegramQaCliRegistration } from "./telegram/cli.js";
import { whatsappQaCliRegistration } from "./whatsapp/cli.js";

function createBlockedQaRunnerCliRegistration(params: {
  commandName: string;
  description?: string;
  pluginId: string;
}): LiveTransportQaCliRegistration {
  return {
    commandName: params.commandName,
    register(qa) {
      qa.command(params.commandName)
        .description(params.description ?? `Run the ${params.commandName} live QA lane`)
        .action(() => {
          throw new Error(
            `QA runner "${params.commandName}" is installed but not active. Enable or allow plugin "${params.pluginId}" in your OpenClaw config, then try again.`,
          );
        });
    },
  };
}

function createQaRunnerCliRegistration(
  runner: ReturnType<typeof listQaRunnerCliContributions>[number],
): LiveTransportQaCliRegistration {
  if (runner.status === "available") {
    return runner.registration;
  }
  return createBlockedQaRunnerCliRegistration({
    commandName: runner.commandName,
    description: runner.description,
    pluginId: runner.pluginId,
  });
}

const LIVE_TRANSPORT_QA_CLI_REGISTRATIONS: readonly LiveTransportQaCliRegistration[] = [
  telegramQaCliRegistration,
  discordQaCliRegistration,
  matrixQaCliRegistration,
  slackQaCliRegistration,
  whatsappQaCliRegistration,
];

export function listLiveTransportQaCliRegistrations(): readonly LiveTransportQaCliRegistration[] {
  const byCommandName = new Map<string, LiveTransportQaCliRegistration>();
  for (const registration of LIVE_TRANSPORT_QA_CLI_REGISTRATIONS) {
    byCommandName.set(registration.commandName, registration);
  }

  // A plugin that declares a qaRunners command name owns that lane; it
  // supersedes this module's generic built-in of the same name instead of
  // colliding with it (e.g. qa-matrix's Docker-backed substrate vs. the
  // generic Matrix scaffold shipped here).
  for (const runner of listQaRunnerCliContributions()) {
    byCommandName.set(runner.commandName, createQaRunnerCliRegistration(runner));
  }

  return [...byCommandName.values()];
}

export function listLiveTransportQaAdapterFactories() {
  return listLiveTransportQaCliRegistrations().flatMap((registration) =>
    registration.adapterFactory ? [registration.adapterFactory] : [],
  );
}

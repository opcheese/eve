import { interactiveAsker } from "#setup/ask.js";
import type { AddChannelsDeps } from "#setup/integrations/channels/setup.js";
import {
  channelSetupEnvironment,
  describeChannelSetupEnvironment,
} from "#setup/integrations/channels/environment.js";
import {
  channelSetupIntegration,
  createChannelSetupUi,
} from "#setup/integrations/channels/index.js";
import type { PhotonSetupDeps } from "#setup/photon-setup.js";
import {
  describePhotonSetupEnvironment,
  photonSetupEnvironment,
} from "#setup/photon-setup-environment.js";
import { createPhotonSetupUi, photonSetupIntegration } from "#setup/photon-setup-integrations.js";
import { detectDeployment, projectResolutionFromDeployment } from "#setup/project-resolution.js";
import { createPrompter, type Prompter } from "#setup/prompter.js";
import { isEveProject, type ChannelKind } from "#setup/scaffold/index.js";
import { createDefaultSetupState } from "#setup/state.js";
import { getVercelAuthStatus } from "#setup/vercel-project.js";

import { NOT_AN_AGENT_MESSAGE } from "./preconditions.js";
import type { RegistryCommandLogger } from "./registry.js";

export interface IntegrationSetupOptions {
  yes?: boolean;
  signal?: AbortSignal;
}

export interface IntegrationSetupDependencies {
  createPrompter?: () => Prompter;
  detectDeployment: typeof detectDeployment;
  getVercelAuthStatus: typeof getVercelAuthStatus;
  addChannelsDeps?: AddChannelsDeps;
  photonDeps?: PhotonSetupDeps;
}

const defaultIntegrationSetupDependencies: IntegrationSetupDependencies = {
  detectDeployment,
  getVercelAuthStatus,
};

/** Runs built-in integration setup after its registry payload is installed. */
export async function runIntegrationSetupCommand(
  logger: RegistryCommandLogger,
  appRoot: string,
  kind: string,
  options: IntegrationSetupOptions = {},
  dependencies: IntegrationSetupDependencies = defaultIntegrationSetupDependencies,
): Promise<void> {
  if (!(await isEveProject(appRoot))) {
    logger.error(NOT_AN_AGENT_MESSAGE);
    process.exitCode = 1;
    return;
  }

  try {
    if (kind !== "photon" && kind !== "slack" && kind !== "web") {
      throw new Error(
        `Integration setup "${kind}" is not available in this version of eve. Upgrade eve and try again.`,
      );
    }
    const prompter = dependencies.createPrompter?.() ?? createPrompter();
    const [deployment, authStatus] = await Promise.all([
      dependencies.detectDeployment(appRoot, { signal: options.signal }),
      dependencies.getVercelAuthStatus(appRoot, { signal: options.signal }),
    ]);
    const project = projectResolutionFromDeployment(deployment);

    if (kind === "photon") {
      const integration = photonSetupIntegration();
      prompter.intro(`Set up ${integration.label}`);
      prompter.log.message("Checking Vercel setup...");
      const environment = photonSetupEnvironment(authStatus, project);
      prompter.log.info(describePhotonSetupEnvironment(environment));
      const result = await integration.setup({
        environment,
        state: { agentName: "", project, projectPath: appRoot },
        ui: createPhotonSetupUi({ asker: interactiveAsker(prompter), prompter }),
        photonDeps: dependencies.photonDeps,
        signal: options.signal,
      });
      if (result.kind === "cancelled") return;
      prompter.outro("Integration set up.");
      return;
    }

    const channelKind: ChannelKind = kind;
    const integration = channelSetupIntegration(channelKind);
    prompter.intro(`Set up ${integration.label}`);
    prompter.log.message("Checking Vercel setup...");
    const environment = channelSetupEnvironment(authStatus, project);
    prompter.log.info(describeChannelSetupEnvironment(environment));
    const result = await integration.setup({
      environment,
      state: {
        ...createDefaultSetupState(),
        project,
        projectPath: { kind: "resolved", inPlace: true, path: appRoot },
        channelSelection: [channelKind],
      },
      ui: createChannelSetupUi({ asker: interactiveAsker(prompter), prompter }),
      presetCreateSlackbot: options.yes ? true : undefined,
      presetPortableCredentials: options.yes ? true : undefined,
      skipDependencyMutation: true,
      deps: dependencies.addChannelsDeps,
      signal: options.signal,
    });
    if (result.kind === "cancelled" && process.env.EVE_SETUP === "1") process.exitCode = 130;
    prompter.outro(result.kind === "done" ? "Integration set up." : "No changes made.");
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

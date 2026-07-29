import { afterEach, describe, expect, it, vi } from "vitest";

import type { AddChannelsDeps } from "#setup/integrations/channels/setup.js";

import { runIntegrationSetupCommand } from "./integration-setup.js";
import type { RegistryCommandLogger } from "./registry.js";

const { isEveProject } = vi.hoisted(() => ({ isEveProject: vi.fn(async () => true) }));

vi.mock("#setup/scaffold/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#setup/scaffold/index.js")>()),
  isEveProject,
}));

function logger(): RegistryCommandLogger & { errors: string[] } {
  const errors: string[] = [];
  return { errors, error: (message) => errors.push(message), log: () => {} };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("runIntegrationSetupCommand", () => {
  it("does not let --yes select portable Slack credentials", async () => {
    const output = logger();
    const ensureChannel = vi.fn<AddChannelsDeps["ensureChannel"]>();

    await runIntegrationSetupCommand(
      output,
      "/project",
      "slack",
      { yes: true },
      {
        detectDeployment: vi.fn(async () => ({ state: "unlinked" as const })),
        getVercelAuthStatus: vi.fn(async () => "logged-out" as const),
        createPrompter: () => {
          throw new Error("Slack credential selection should remain interactive.");
        },
        addChannelsDeps: {
          ensureChannel,
          deriveSlackConnectorSlug: vi.fn(),
          provisionSlackbot: vi.fn(),
          reconcileSlackUid: vi.fn(),
          detectPackageManager: vi.fn(),
          runPackageManagerInstall: vi.fn(),
          ensureLinkedVercelProject: vi.fn(),
        },
      },
    );

    expect(output.errors).toEqual(["Slack credential selection should remain interactive."]);
    expect(ensureChannel).not.toHaveBeenCalled();
  });

  it("rejects unsupported setup kinds", async () => {
    const output = logger();

    await runIntegrationSetupCommand(output, "/project", "discord");

    expect(output.errors).toEqual([
      'Integration setup "discord" is not available in this version of eve. Upgrade eve and try again.',
    ]);
  });
});

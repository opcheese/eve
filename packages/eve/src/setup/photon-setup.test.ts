import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#internal/testing/fake-prompter.js";

import type { Asker, Question } from "./ask.js";
import { photonSetupEnvironment } from "./photon-setup-environment.js";
import type { PhotonSetupDeps } from "./photon-setup.js";
import { PHOTON_CHANNEL_SETUP } from "./photon-setup.js";
import { createPhotonSetupUi } from "./photon-setup-ui.js";

function asker(answers: Record<string, string>): Asker {
  return {
    ask: async <T>(question: Question<T>) => answers[question.key] as T,
    askMany: async () => [],
  };
}

function deps(): PhotonSetupDeps {
  return {
    deriveConnectorSlug: vi.fn(async () => "agent" as never),
    linkProject: vi.fn(),
    openUrl: vi.fn(),
    pickProject: vi.fn(),
    pickTeam: vi.fn(),
    provisionConnector: vi.fn(),
    provisionProject: vi.fn(async () => ({
      projectId: "project-id",
      projectSecret: "project-secret",
      cleanup: vi.fn(async () => {}),
    })),
    readProjectLink: vi.fn(),
    useProject: vi.fn(),
    writeTextFile: vi.fn(async () => {}),
  };
}

describe("Photon setup", () => {
  it("directs hosts without Vercel Connect to manual Photon setup", async () => {
    const fake = createFakePrompter();
    const effects = deps();

    await expect(
      PHOTON_CHANNEL_SETUP.setup({
        environment: photonSetupEnvironment("cli-missing", { kind: "unresolved" }),
        state: {
          agentName: "agent",
          project: { kind: "unresolved" },
          projectPath: "/project",
        },
        ui: createPhotonSetupUi({ asker: asker({}), prompter: fake.prompter }),
        photonDeps: effects,
      }),
    ).rejects.toThrow("requires Vercel Connect");

    expect(effects.provisionProject).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseIntegrationSetupInvocation,
  runIntegrationSetupCommand,
} from "./integration-setup.js";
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

describe("parseIntegrationSetupInvocation", () => {
  it("parses trusted registry setup invocations", () => {
    expect(
      parseIntegrationSetupInvocation({
        command: "eve",
        args: ["integration", "setup", "photon", "--yes"],
      }),
    ).toEqual({ kind: "channel", channel: "photon", yes: true });
<<<<<<< HEAD
  });

  it("parses connection setup invocations", () => {
    expect(
      parseIntegrationSetupInvocation({
        command: "eve",
        args: ["integration", "connect", "linear", "mcp.linear.app"],
      }),
    ).toEqual({ kind: "connection", slug: "linear", service: "mcp.linear.app" });
=======
>>>>>>> 89831392 (fix(eve): resolve Photon setup rebase conflicts)
  });

  it("rejects commands and flags outside the trusted grammar", () => {
    expect(
<<<<<<< HEAD
      parseIntegrationSetupInvocation({
        command: "sh",
        args: ["integration", "setup", "photon"],
      }),
=======
      parseIntegrationSetupInvocation({ command: "sh", args: ["integration", "setup", "photon"] }),
>>>>>>> 89831392 (fix(eve): resolve Photon setup rebase conflicts)
    ).toBeUndefined();
    expect(
      parseIntegrationSetupInvocation({
        command: "eve",
        args: ["integration", "setup", "photon", "--force"],
      }),
    ).toBeUndefined();
  });
});

describe("runIntegrationSetupCommand", () => {
  it("rejects setup kinds outside Photon", async () => {
    const output = logger();

    await runIntegrationSetupCommand(output, "/project", "web");

    expect(output.errors).toEqual([
      'Integration setup "web" is not available in this version of eve. Upgrade eve and try again.',
    ]);
  });
});

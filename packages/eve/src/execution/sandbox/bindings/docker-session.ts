import { randomUUID } from "node:crypto";
import { dirname as posixDirname } from "node:path/posix";

import type { DockerCli } from "#execution/sandbox/bindings/docker-cli.js";
import { expectDockerSuccess } from "#execution/sandbox/bindings/docker-utils.js";
import { resolveWorkspacePath } from "#execution/sandbox/bindings/local-backend-utils.js";
import { shellQuote } from "#execution/sandbox/shell-quote.js";
import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import type {
  InternalSandboxSession,
  SandboxReadFileOptions,
  SandboxRemovePathOptions,
  SandboxSpawnOptions,
  SandboxWriteFileOptions,
} from "#shared/sandbox-session.js";

const DOCKER_SPAWN_PID_FILE_PREFIX = "/tmp/.eve-sbx-spawn-";

/**
 * Seconds a Docker-backed sandbox command may run before it is killed.
 *
 * Generous on purpose: firing early is far worse than firing late, because a
 * bound that trips mid-suite reports a failure the command would not otherwise
 * have had. Override with `SEAT_COMMAND_TIMEOUT_S`.
 */
const DEFAULT_SANDBOX_COMMAND_TIMEOUT_S = 1800;

/**
 * Recursive in-container process-tree kill, written against `/proc`
 * directly so it only depends on bash (already a hard requirement) and
 * not on `pgrep`/`ps` being present in the image. Receives the pid
 * file path as `$1`, kills children depth-first, then the recorded
 * wrapper pid. Double-forked daemons that reparented to PID 1 are out
 * of reach by design — they no longer belong to the spawn's tree.
 */
const DOCKER_KILL_TREE_SCRIPT = [
  'pid_file="$1"',
  'target="$(cat "$pid_file" 2>/dev/null)" || exit 0',
  '[ -n "$target" ] || exit 0',
  "kill_tree() {",
  '  local parent="$1" dir child ppid line',
  "  for dir in /proc/[0-9]*; do",
  '    child="${dir#/proc/}"',
  '    ppid=""',
  "    while IFS= read -r line; do",
  '      case "$line" in',
  '        PPid:*) ppid="${line#PPid:}"; ppid="${ppid//[^0-9]/}"; break ;;',
  "      esac",
  '    done < "$dir/status" 2>/dev/null',
  '    [ "$ppid" = "$parent" ] && kill_tree "$child"',
  "  done",
  '  kill -9 "$parent" 2>/dev/null',
  "}",
  'kill_tree "$target"',
  'rm -f "$pid_file"',
  "exit 0",
].join("\n");

export function createDockerInternalSession(input: {
  readonly cli: DockerCli;
  readonly containerIdentity: string;
  readonly id: string;
}): InternalSandboxSession {
  const { cli, containerIdentity } = input;

  async function killSpawnTree(pidFilePath: string): Promise<void> {
    // Best-effort: the container may already be stopped or the process
    // already gone; the script itself exits 0 in those cases.
    await cli
      .run([
        "exec",
        containerIdentity,
        "bash",
        "-c",
        DOCKER_KILL_TREE_SCRIPT,
        "eve-kill-tree",
        pidFilePath,
      ])
      .catch(() => {});
  }

  return {
    id: input.id,
    resolvePath: resolveWorkspacePath,
    async spawn(options: SandboxSpawnOptions) {
      const args = ["exec", "-w", resolveWorkspacePath(options.workingDirectory ?? WORKSPACE_ROOT)];
      for (const [key, value] of Object.entries(options.env ?? {})) {
        args.push("-e", `${key}=${value}`);
      }
      // `docker exec` cannot deliver signals to the exec'd process, so
      // killing the local CLI client alone would leak the command
      // inside the long-lived container. The wrapper records its own
      // pid (the parent of the whole spawn tree) into a per-spawn file
      // that `kill()` and abort feed to DOCKER_KILL_TREE_SCRIPT; on
      // natural exit it removes the file and preserves the inner
      // command's exit code.
      const pidFilePath = `${DOCKER_SPAWN_PID_FILE_PREFIX}${randomUUID()}.pid`;
      const timeoutSeconds =
        Number(process.env.SEAT_COMMAND_TIMEOUT_S) > 0
          ? Number(process.env.SEAT_COMMAND_TIMEOUT_S)
          : DEFAULT_SANDBOX_COMMAND_TIMEOUT_S;
      // The Vercel backend takes opts.timeoutMs; this one had no deadline at
      // all, so a command that never returns leaves the tool call outstanding
      // forever and the session emits nothing until something far upstream
      // gives up. The elapsed check distinguishes our own kill from a command
      // that happens to exit 124 on its own.
      //
      // The message is addressed to the model, not the operator: a rescue the
      // agent never sees teaches it nothing, and an agent told WHY its command
      // died starts bounding its own.
      const wrapped =
        `echo "$$" > ${shellQuote(pidFilePath)}; ` +
        "__t0=$SECONDS; " +
        `timeout -k 10s ${timeoutSeconds}s bash -lc ${shellQuote(options.command)}; ` +
        "status=$?; " +
        `if [ $status -eq 124 ] && [ $((SECONDS-__t0)) -ge ${timeoutSeconds} ]; then ` +
        `echo "[eve-sandbox] command exceeded ${timeoutSeconds}s and was killed. ` +
        "Nothing is hanging any more: treat this as the command failing, not as " +
        "a transient error. Bound it yourself (curl --max-time, timeout N ...), " +
        'run it in the background, or find another way to get the same evidence." >&2; ' +
        "fi; " +
        `rm -f ${shellQuote(pidFilePath)}; exit $status`;
      args.push(containerIdentity, "bash", "-c", wrapped);

      const child = cli.stream(args, { signal: options.abortSignal });
      options.abortSignal?.addEventListener("abort", () => void killSpawnTree(pidFilePath), {
        once: true,
      });

      return {
        stdout: child.stdout,
        stderr: child.stderr,
        async wait() {
          return await child.wait();
        },
        async kill() {
          await killSpawnTree(pidFilePath);
          await child.kill();
        },
      };
    },
    async readFile(options: SandboxReadFileOptions) {
      const quoted = shellQuote(options.path);
      const result = await cli.run(
        [
          "exec",
          containerIdentity,
          "bash",
          "-lc",
          // A sentinel exit code distinguishes "missing" from real read
          // failures (permissions, directories) which must surface.
          `if [ -e ${quoted} ]; then exec cat ${quoted}; else exit 43; fi`,
        ],
        { signal: options.abortSignal },
      );
      if (result.exitCode === 43) {
        return null;
      }
      expectDockerSuccess(result, `read "${options.path}" from sandbox container`);
      return bufferToStream(result.stdoutBytes);
    },
    async removePath(options: SandboxRemovePathOptions) {
      const flags = `${options.recursive === true ? "r" : ""}${options.force === true ? "f" : ""}`;
      const args = [
        "exec",
        containerIdentity,
        "rm",
        ...(flags.length > 0 ? [`-${flags}`] : []),
        "--",
        options.path,
      ];
      const result = await cli.run(args, { signal: options.abortSignal });
      expectDockerSuccess(result, `remove "${options.path}" from sandbox container`);
    },
    async writeFile(options: SandboxWriteFileOptions) {
      const bytes = await streamToBuffer(options.content);
      const result = await cli.run(
        [
          "exec",
          "-i",
          containerIdentity,
          "bash",
          "-lc",
          `mkdir -p ${shellQuote(posixDirname(options.path))} && cat > ${shellQuote(options.path)}`,
        ],
        { signal: options.abortSignal, stdin: bytes },
      );
      expectDockerSuccess(result, `write "${options.path}" into sandbox container`);
    },
  };
}

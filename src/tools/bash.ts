import Anthropic from "@anthropic-ai/sdk"
import * as z from "zod"
import { spawn, type ChildProcessByStdio } from "node:child_process"
import { workDir } from "../config.js"
import type { AgentTool } from "../types.js"
import type Stream from "node:stream"
import kill from "tree-kill"

const MAX_TIMEOUT_MS = 1200000
const MAX_TIMEOUT_SECONDS = 1200

const BashInputSchema = z.object({
  command: z.string(),
  timeout: z.int().exactOptional()
})

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds")
  }

  const timeoutMs = timeout * 1000
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`)
  }
  return timeoutMs
}

const runBashTool = {
  name: "bash" as const,
  description: "Run a shell command",
  input_schema: {
    type: "object" as const,
    properties: {
      command: {
        type: "string",
        description: "The command for bash to run."
      },
      timeout: {
        type: "number",
        description: "Timeout in seconds (optional, default and maximum 1200)"
      }
    },
    required: ["command"] as const
  }
} satisfies Anthropic.Tool

async function runBash(input: Record<string, unknown>) {
  let shellExitedAfterMs: number | undefined
  let timedOut = false
  let timeoutHandle: NodeJS.Timeout | undefined
  let processesRunningTimeMs: number | undefined

  try {
    const { command, timeout } = BashInputSchema.parse(input)
    const validatedTimeout = resolveTimeoutMs(timeout) ?? MAX_TIMEOUT_MS
    const child = spawn(command, {
      cwd: workDir,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32"
      // This line sets `detached` to true on macOS / Linux and to false on Windows.
      //
      // Why: spawn() starts a new process, and that process can start more processes. We want to be
      // able to kill all of them together, without killing node. On macOS / Linux that needs
      // `detached: true`. On Windows `detached: true` does not help.
      //
      // --- macOS / Linux ---
      //
      // Every process is in a process group, and a whole group can be killed at once.
      //
      //   false   the new process is in the same group as node. Killing the group kills node too.
      //   true    the new process gets its own group. The processes it starts are in that group by
      //           default. node is not. Killing the group does not kill node.
      //
      // --- Windows ---
      //
      // Process groups cannot be killed this way. `detached` does something else:
      //
      //   false   the new process is stopped when node exits.
      //   true    the new process can keep running after node exits, and it opens its own console
      //           window. We don't want either.
      //
      // `detached` only prepares this. It does not kill anything by itself.
      //
      // https://nodejs.org/docs/latest-v24.x/api/child_process.html#optionsdetached
    })

    const startedAt = performance.now()

    child.once("exit", () => {
      shellExitedAfterMs = performance.now() - startedAt
    })

    if (validatedTimeout !== undefined) {
      timeoutHandle = setTimeout(() => {
        timedOut = true
        processesRunningTimeMs = performance.now() - startedAt
        // Kill the process group (macOS / Linux) or the process tree (Windows).
        try {
          if (child.pid) {
            if (process.platform !== "win32") {
              process.kill(-child.pid, "SIGKILL")
            } else {
              kill(child.pid)
            }
          }
        } catch (e) {
          //
        }
      }, validatedTimeout)
    }

    const result = await waitForChildProcess(child)

    if (timedOut && processesRunningTimeMs && shellExitedAfterMs) {
      // Timed out. Check whether the shell exited before or after the kill.
      if (processesRunningTimeMs > shellExitedAfterMs) {
        // The shell exited by itself before the timeout, but a background process kept stdout or
        // stderr open.
        throw new Error(
          `Command timed out after ${Math.round(processesRunningTimeMs / 1000)} seconds. ` +
            `The shell exited with code ${result.exitCode} after ${Math.round(shellExitedAfterMs / 1000)} seconds, ` +
            "but background processes kept stdout or stderr open until the timeout." +
            `\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
        )
      } else {
        // The shell was still running at the timeout and was killed.
        throw new Error(
          `Command timed out after ${Math.round(processesRunningTimeMs / 1000)} seconds and was killed.` +
            `\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
        )
      }
    }

    if (result.exitCode == 0) {
      return `The shell exited with code ${result.exitCode}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    } else {
      throw new Error(
        `The shell exited with code ${result.exitCode}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
      )
    }
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw new Error(z.prettifyError(err))
    }
    throw err
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
  }
}

interface ChildProcessResults {
  stdout: string
  stderr: string
  exitCode: null | number
}

function waitForChildProcess(child: ChildProcessByStdio<null, Stream.Readable, Stream.Readable>) {
  const p: Promise<ChildProcessResults> = new Promise((resolve, reject) => {
    const truncatedLength = 5000
    const result: ChildProcessResults = {
      stdout: "",
      stderr: "",
      exitCode: null
    }

    child.stdout.setEncoding("utf8").on("data", data => {
      result.stdout += String(data)
    })
    child.stderr.setEncoding("utf8").on("data", data => {
      result.stderr += String(data)
    })

    // The command ran and ended. code 0: success, not 0: the command failed.
    child.once("close", code => {
      result.exitCode = code
      if (result.stderr.length > truncatedLength) {
        const fullStderr = result.stderr
        const fullLen = fullStderr.length
        const newStderr =
          `... first ${fullLen - truncatedLength} chars truncated\n` +
          fullStderr.slice(fullLen - truncatedLength, fullLen)
        result.stderr = newStderr
      }

      if (result.stdout.length > truncatedLength) {
        const fullStdout = result.stdout
        const fullLen = fullStdout.length
        const newStdout =
          `... first ${fullLen - truncatedLength} chars truncated\n` +
          fullStdout.slice(fullLen - truncatedLength, fullLen)
        result.stdout = newStdout
      }

      resolve(result)
    })

    // The command never ran: Node could not start the process.
    child.once("error", err => {
      reject(err)
    })
  })

  return p
}

export function createBashToolDefinition(cwd: string): AgentTool {
  return {
    name: runBashTool.name,
    definition: runBashTool,
    execute: runBash
  }
}

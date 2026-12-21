import Anthropic from "@anthropic-ai/sdk"
import * as z from "zod"
import { spawn, type ChildProcessByStdio } from "node:child_process"
import { workDir } from "../config.js"
import type { AgentTool } from "../types.js"
import type Stream from "node:stream"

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
        description: "Timeout in seconds (optional, no default timeout)"
      }
    },
    required: ["command"] as const
  }
} satisfies Anthropic.Tool

async function runBash(input: Record<string, unknown>) {
  try {
    const { command, timeout } = BashInputSchema.parse(input)
    const validatedTimeout = resolveTimeoutMs(timeout)
    const child = spawn(command, {
      cwd: workDir,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: validatedTimeout
    })

    const result = await waitForChildProcess(child)
    return `The shell exited with code ${result.exitCode}, with stdout ${result.stdout}, with stderr ${result.stderr}`
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw new Error(z.prettifyError(err))
    }
    throw err
  }
}

interface ChildProcessResults {
  stdout: string
  stderr: string
  exitCode: null | number
}

function waitForChildProcess(child: ChildProcessByStdio<null, Stream.Readable, Stream.Readable>) {
  const p: Promise<ChildProcessResults> = new Promise((resolve, reject) => {
    const result: ChildProcessResults = {
      stdout: "",
      stderr: "",
      exitCode: null
    }

    child.stdout.setEncoding("utf8").on("data", data => (result.stdout += String(data)))
    child.stderr.setEncoding("utf8").on("data", data => (result.stderr += String(data)))

    child.once("close", code => {
      result.exitCode = code
      resolve(result)
    })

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

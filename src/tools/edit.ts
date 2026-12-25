import Anthropic from "@anthropic-ai/sdk"
import * as z from "zod"

const replaceEditSchema = z.object({
  oldText: z.string().min(1),
  newText: z.string()
})

const EditInputSchema = z.object({
  path: z.string(),
  edits: z.array(replaceEditSchema).min(1)
})

const editFileTool = {
  name: "editFile" as const,
  description: "Edit a single file using exact text replacement.",
  input_schema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path of the file to edit."
      },
      edits: {
        type: "array",
        description:
          "One or more targeted replacements." +
          " Each edit is matched against the original file, not incrementally." +
          " Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
        items: {
          type: "object",
          properties: {
            oldText: {
              type: "string",
              description:
                "Exact text for one targeted replacement." +
                " It must be unique in the original file and must not overlap with any other edits[].oldText in the same call."
            },
            newText: {
              type: "string",
              description: "Replacement text for this targeted edit."
            }
          },
          required: ["oldText", "newText"] as const
        }
      }
    },
    required: ["path", "edits"] as const
  }
} satisfies Anthropic.Tool

async function runEdit(input: Record<string, unknown>) {
  try {
    const { path: inputPath, edits } = EditInputSchema.parse(input)
    const filePath = checkPath(input.path as string)
    const contents = await readFile(filePath, { encoding: "utf8" })
    if (contents.includes(oldText)) {
      await writeFile(
        filePath,
        contents.replace(oldText, () => newText)
      )
      return `Edited ${filePath}`
    } else {
      return `Error: Text not found in ${filePath}`
    }
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw new Error(z.prettifyError(err))
    }
    return `Error: ${err instanceof Error ? err.message : String(err)}`
  }
}

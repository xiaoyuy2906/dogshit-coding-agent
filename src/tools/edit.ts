import Anthropic from "@anthropic-ai/sdk"
import * as z from "zod"
import { normalizeToLF, resolveToCwd } from "../config.js"
import { readFile } from "fs/promises"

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

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
    )
  }
  return new Error(
    `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`
  )
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
    )
  }
  return new Error(
    `Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`
  )
}

function getNoChangeError(path: string, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
    )
  }
  return new Error(`No changes made to ${path}. The replacements produced identical content.`)
}

interface MatchedEdit {
  editIndex: number
  matchIndex: number
  matchLength: number
  newText: string
}

type TextReplacement = Omit<MatchedEdit, "editIndex">

function applyEditsToNormalizedContent(
  normalizedContent: string,
  edits: z.infer<typeof replaceEditSchema>[],
  path: string
) {
  const normalizedEdits = edits.map(edit => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText)
  }))

  const matchedEdits: MatchedEdit[] = []
  const indexOfMatches = normalizedEdits.map(edit => normalizedContent.indexOf(edit.oldText))

  for (let i = 0; i < normalizedEdits.length; i++) {
    const edit = normalizedEdits[i] as z.infer<typeof replaceEditSchema>

    if (indexOfMatches[i] == -1) {
      throw getNotFoundError(path, i, normalizedEdits.length)
    }

    const occurrences = normalizedContent.split(edit.oldText).length - 1

    if (occurrences > 1) {
      throw getDuplicateError(path, i, normalizedEdits.length, occurrences)
    }

    matchedEdits.push({
      editIndex: i,
      matchIndex: Number(indexOfMatches[i]),
      matchLength: edit.oldText.length,
      newText: edit.newText
    })
  }

  matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex)

  for (let i = 1; i < matchedEdits.length; i++) {
    const previous = matchedEdits[i - 1]!
    const current = matchedEdits[i]!
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`
      )
    }
  }

  const beforeEdit = normalizedContent
  const afterEdit = applyReplacements(beforeEdit, matchedEdits)

  if (beforeEdit === afterEdit) {
    throw getNoChangeError(path, normalizedEdits.length)
  }

  return afterEdit
}

function applyReplacements(content: string, replacements: TextReplacement[]) {
  let afterEdit = content
  for (let i = replacements.length - 1; i >= 0; i--) {
    const { matchIndex, matchLength, newText } = replacements[i]!
    afterEdit = afterEdit.slice(0, matchIndex) + newText + afterEdit.slice(matchIndex + matchLength)
  }
  return afterEdit
}

async function runEdit(input: Record<string, unknown>) {
  try {
    const { path: inputPath, edits } = EditInputSchema.parse(input)
    const filePath = resolveToCwd(inputPath)
    const contents = await readFile(filePath, { encoding: "utf8" })
    const normalizedContent = normalizeToLF(contents)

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

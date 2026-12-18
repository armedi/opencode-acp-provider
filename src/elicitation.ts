import type { AcpElicitationRequest, AcpElicitationResponse } from "./acp-client.ts"

/** One entry of OpenCode's `question` tool input. */
export interface OpencodeQuestion {
  question: string
  header: string
  options: Array<{ label: string; description: string }>
  multiple?: boolean
}

/** Answers per question: chosen option labels and typed text, in OpenCode's `question` result shape. */
export type QuestionAnswers = string[][]

export type AskQuestions = (questions: OpencodeQuestion[], signal: AbortSignal) => Promise<QuestionAnswers>

type Value = string | number | boolean

interface Choice {
  label: string
  value: Value
}

interface Field {
  key: string
  title: string
  multiple: boolean
  /** Empty for a free-text field. */
  choices: Choice[]
  /** Companion free-text property, e.g. Antigravity's `q1_other` for `q1`. */
  otherKey?: string
}

export interface ElicitationForm {
  questions: OpencodeQuestion[]
  respond: (answers: QuestionAnswers) => AcpElicitationResponse
}

const OTHER_SUFFIX = "_other"

function record(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function isValue(value: unknown): value is Value {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

function readChoices(schema: Record<string, any> | undefined): Choice[] | undefined {
  if (!schema) return undefined
  const variants = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined
  const raw: Array<{ value: unknown; title?: unknown }> = variants
    ? variants.map((variant: unknown) => ({ value: record(variant)?.const, title: record(variant)?.title }))
    : Array.isArray(schema.enum)
      ? schema.enum.map((value: unknown, index: number) => ({ value, title: schema.enumNames?.[index] }))
      : []
  if (!raw.length || !raw.every((choice) => isValue(choice.value))) return undefined
  // Labels are how OpenCode reports a choice, so they must be unique.
  const seen = new Set<string>()
  return raw.map((choice) => {
    const base = nonEmpty(choice.title) ?? String(choice.value)
    let label = base
    for (let n = 2; seen.has(label); n++) label = `${base} (${n})`
    seen.add(label)
    return { label, value: choice.value as Value }
  })
}

function readField(key: string, schema: Record<string, any>): Field | undefined {
  const title = nonEmpty(schema.title) ?? nonEmpty(schema.description) ?? key
  if (schema.type === "array") {
    const choices = readChoices(record(schema.items))
    return choices ? { key, title, multiple: true, choices } : undefined
  }
  if (schema.type === "boolean") {
    return { key, title, multiple: false, choices: [{ label: "Yes", value: true }, { label: "No", value: false }] }
  }
  const choices = readChoices(schema)
  if (choices) return { key, title, multiple: false, choices }
  if (schema.type === "string" || schema.type === undefined) return { key, title, multiple: false, choices: [] }
  return undefined
}

/** Antigravity names its questions `q1`, `q2`, …, `q10` and serializes `q10` before `q2`. */
function questionOrder(key: string) {
  const match = /^q(\d+)$/.exec(key)
  return match ? Number(match[1]) : undefined
}

/**
 * Read a form elicitation as OpenCode questions. Returns undefined for anything
 * that is not a flat form OpenCode can ask, such as URL mode or nested objects.
 */
export function readElicitationForm(request: AcpElicitationRequest): ElicitationForm | undefined {
  if (request.mode !== undefined && request.mode !== "form") return undefined
  const properties = record(record(request.requestedSchema)?.properties)
  if (!properties) return undefined

  const keys = Object.keys(properties)
  const companions = new Set(
    keys.filter((key) => key.endsWith(OTHER_SUFFIX) && keys.includes(key.slice(0, -OTHER_SUFFIX.length))),
  )
  const fields: Field[] = []
  for (const key of keys) {
    if (companions.has(key)) continue
    const schema = record(properties[key])
    const field = schema && readField(key, schema)
    if (!field) return undefined
    const otherKey = `${key}${OTHER_SUFFIX}`
    if (companions.has(otherKey) && field.choices.length) field.otherKey = otherKey
    fields.push(field)
  }
  if (!fields.length) return undefined
  if (fields.every((field) => questionOrder(field.key) !== undefined)) {
    fields.sort((a, b) => questionOrder(a.key)! - questionOrder(b.key)!)
  }

  const questions = fields.map((field, index) => ({
    question: field.title,
    header: fields.length > 1 ? `Question ${index + 1}` : "Question",
    options: field.choices.map((choice) => ({ label: choice.label, description: "" })),
    ...(field.multiple ? { multiple: true } : {}),
  }))

  return {
    questions,
    respond(answers) {
      const content: Record<string, unknown> = {}
      fields.forEach((field, index) => {
        const chosen: Value[] = []
        const typed: string[] = []
        for (const answer of answers[index] ?? []) {
          const choice = field.choices.find((candidate) => candidate.label === answer)
          if (choice) chosen.push(choice.value)
          else if (answer.trim()) typed.push(answer.trim())
        }
        if (chosen.length) content[field.key] = field.multiple ? chosen : chosen[0]
        const text = typed.join(", ")
        if (!text) return
        if (field.otherKey) content[field.otherKey] = text
        else if (!field.choices.length) content[field.key] = text
      })
      // Nothing answered: let the agent treat the question as skipped.
      return Object.keys(content).length ? { action: "accept", content } : { action: "cancel" }
    },
  }
}

/**
 * Answer an elicitation by asking the user through OpenCode. Forms OpenCode
 * cannot show are declined; a dismissed or interrupted question is cancelled.
 */
export async function answerElicitation(
  request: AcpElicitationRequest,
  ask: AskQuestions,
  signal: AbortSignal,
): Promise<AcpElicitationResponse> {
  const form = readElicitationForm(request)
  if (!form) return { action: "decline" }
  if (signal.aborted) return { action: "cancel" }
  try {
    const answers = await ask(form.questions, signal)
    return signal.aborted ? { action: "cancel" } : form.respond(answers)
  } catch {
    return { action: "cancel" }
  }
}

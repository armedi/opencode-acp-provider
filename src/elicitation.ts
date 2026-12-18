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

/** The session's `question` permission refused to ask the user. */
export class QuestionDeniedError extends Error {
  constructor(detail = "") {
    const suffix = detail && detail !== "Error" && detail !== "Unknown error" ? `: ${detail}` : ""
    super(`Permission denied: question${suffix}`)
    this.name = "QuestionDeniedError"
  }
}

type Value = string | number | boolean

interface Choice {
  label: string
  value: Value
}

/** Constraints on typed text that the adapter checks before accepting an answer. */
interface TextRules {
  minLength?: number
  maxLength?: number
  format?: string
}

interface Field {
  key: string
  title: string
  /** The schema gave the field no title or description of its own. */
  untitled: boolean
  multiple: boolean
  required: boolean
  /** Empty for a free-text field. */
  choices: Choice[]
  text: TextRules
  minItems?: number
  maxItems?: number
  /** Companion free-text property, e.g. Antigravity's `q1_other` for `q1`. */
  otherKey?: string
  otherText?: TextRules
}

export interface ElicitationForm {
  questions: OpencodeQuestion[]
  /** Why the answers do not satisfy the requested schema; empty when they do. */
  problems: (answers: QuestionAnswers) => string[]
  respond: (answers: QuestionAnswers) => AcpElicitationResponse
}

const OTHER_SUFFIX = "_other"
const MAX_ATTEMPTS = 3

const FORMATS: Record<string, (text: string) => boolean> = {
  email: (text) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text),
  uri: (text) => URL.canParse(text),
  date: (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && isCalendarDate(text),
  "date-time": (text) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(text) &&
    isCalendarDate(text.slice(0, 10)) &&
    !Number.isNaN(Date.parse(text)),
}

/** `Date.parse` rolls 2025-02-31 over to March, so check the parts survive the round trip. */
function isCalendarDate(text: string) {
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
}

/** Schema keywords that constrain a value in ways a free-text or choice question cannot show. */
const UNSUPPORTED_KEYWORDS = ["oneOf", "anyOf", "allOf", "not", "enum", "const"]

/** A plain string schema: free text with at most the length and format rules the adapter checks. */
function readPlainText(schema: Record<string, any> | undefined): TextRules | undefined {
  if (!schema || (schema.type !== "string" && schema.type !== undefined)) return undefined
  if (UNSUPPORTED_KEYWORDS.some((keyword) => schema[keyword] !== undefined)) return undefined
  return readTextRules(schema)
}

function record(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function isValue(value: unknown): value is Value {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * Undefined when the schema asks for a constraint the adapter cannot check.
 * That includes `pattern`: an agent-supplied regex runs synchronously, so a
 * catastrophic one would block OpenCode's event loop.
 */
function readTextRules(schema: Record<string, any>): TextRules | undefined {
  if (schema.pattern !== undefined) return undefined
  const rules: TextRules = { minLength: count(schema.minLength), maxLength: count(schema.maxLength) }
  if (schema.format !== undefined) {
    if (typeof schema.format !== "string" || !FORMATS[schema.format]) return undefined
    rules.format = schema.format
  }
  return rules
}

function textProblem(label: string, text: string, rules: TextRules | undefined): string | undefined {
  if (!rules) return undefined
  const length = [...text].length
  if (rules.minLength !== undefined && length < rules.minLength) return `${label}: needs at least ${rules.minLength} characters`
  if (rules.maxLength !== undefined && length > rules.maxLength) return `${label}: allows at most ${rules.maxLength} characters`
  if (rules.format && !FORMATS[rules.format](text)) return `${label}: must be a valid ${rules.format}`
  return undefined
}

function textHints(rules: TextRules | undefined): string[] {
  if (!rules) return []
  const hints: string[] = []
  if (rules.minLength !== undefined && rules.maxLength !== undefined) hints.push(`${rules.minLength}–${rules.maxLength} characters`)
  else if (rules.minLength !== undefined) hints.push(`at least ${rules.minLength} characters`)
  else if (rules.maxLength !== undefined) hints.push(`at most ${rules.maxLength} characters`)
  if (rules.format) hints.push(rules.format)
  return hints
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

function readField(key: string, schema: Record<string, any>, required: boolean): Field | undefined {
  const named = nonEmpty(schema.title) ?? nonEmpty(schema.description)
  const base = { key, title: named ?? key, untitled: !named, required, text: {} }
  if (schema.type === "array") {
    const choices = readChoices(record(schema.items))
    if (!choices) return undefined
    return { ...base, multiple: true, choices, minItems: count(schema.minItems), maxItems: count(schema.maxItems) }
  }
  if (schema.type === "boolean") {
    if (UNSUPPORTED_KEYWORDS.some((keyword) => schema[keyword] !== undefined)) return undefined
    return { ...base, multiple: false, choices: [{ label: "Yes", value: true }, { label: "No", value: false }] }
  }
  const choices = readChoices(schema)
  if (choices) return { ...base, multiple: false, choices }
  // Choice keywords the adapter could not read must not degrade into unconstrained text.
  const text = readPlainText(schema)
  return text ? { ...base, multiple: false, choices: [], text } : undefined
}

/** Antigravity names its questions `q1`, `q2`, …, `q10` and serializes `q10` before `q2`. */
function questionOrder(key: string) {
  const match = /^q(\d+)$/.exec(key)
  return match ? Number(match[1]) : undefined
}

function fieldHints(field: Field): string[] {
  const hints = field.required ? ["required"] : []
  if (field.minItems !== undefined) hints.push(`choose at least ${field.minItems}`)
  if (field.maxItems !== undefined) hints.push(`choose at most ${field.maxItems}`)
  return [...hints, ...textHints(field.choices.length ? field.otherText : field.text)]
}

interface Reading {
  chosen: Value[]
  typed: string
}

function readAnswer(field: Field, answer: string[] | undefined): Reading {
  const chosen: Value[] = []
  const typed: string[] = []
  for (const entry of answer ?? []) {
    const choice = field.choices.find((candidate) => candidate.label === entry)
    if (choice) chosen.push(choice.value)
    else if (entry.trim()) typed.push(entry.trim())
  }
  return { chosen, typed: typed.join(", ") }
}

/**
 * Read a form elicitation as OpenCode questions. Returns undefined for anything
 * that is not a flat form OpenCode can ask, such as URL mode, nested objects,
 * or constraints the adapter cannot check.
 */
export function readElicitationForm(request: AcpElicitationRequest): ElicitationForm | undefined {
  if (request.mode !== undefined && request.mode !== "form") return undefined
  const schema = record(request.requestedSchema)
  const properties = record(schema?.properties)
  if (!properties) return undefined
  const required = new Set(Array.isArray(schema?.required) ? schema.required.filter((key: unknown) => typeof key === "string") : [])

  const keys = Object.keys(properties)
  const read = new Map<string, Field>()
  for (const key of keys) {
    const property = record(properties[key])
    const field = property && readField(key, property, required.has(key))
    if (!field) return undefined
    read.set(key, field)
  }
  // `<key>_other` is the free-form answer to a choice question only when it is plain text; anything
  // else, or one next to a free-text question, stays a question of its own.
  const companions = new Set<string>()
  for (const [key, field] of read) {
    const otherKey = `${key}${OTHER_SUFFIX}`
    const other = read.get(otherKey)
    if (!field.choices.length || !other || other.choices.length) continue
    const otherText = readPlainText(record(properties[otherKey]))
    if (!otherText) continue
    // A required companion would demand the free-form answer even when a choice was picked.
    if (required.has(otherKey)) return undefined
    field.otherKey = otherKey
    field.otherText = otherText
    companions.add(otherKey)
  }
  const fields = [...read.values()].filter((field) => !companions.has(field.key))
  if (!fields.length) return undefined
  if (fields.every((field) => questionOrder(field.key) !== undefined)) {
    fields.sort((a, b) => questionOrder(a.key)! - questionOrder(b.key)!)
  }

  // The request message often carries the actual question, e.g. for an untitled field named `pm`.
  const message = nonEmpty(request.message)
  const questions = fields.map((field, index) => {
    const hints = fieldHints(field)
    let text = field.title
    if (message && index === 0) text = fields.length === 1 && field.untitled ? message : `${message}\n\n${field.title}`
    return {
      question: hints.length ? `${text} (${hints.join("; ")})` : text,
      header: fields.length > 1 ? `Question ${index + 1}` : "Question",
      options: field.choices.map((choice) => ({ label: choice.label, description: "" })),
      ...(field.multiple ? { multiple: true } : {}),
    }
  })

  const problems = (answers: QuestionAnswers) => {
    const found: string[] = []
    fields.forEach((field, index) => {
      const { chosen, typed } = readAnswer(field, answers[index])
      const label = fields.length > 1 ? `Question ${index + 1}` : "The answer"
      if (!field.choices.length) {
        if (!typed) {
          if (field.required) found.push(`${label}: is required`)
          return
        }
        const problem = textProblem(label, typed, field.text)
        if (problem) found.push(problem)
        return
      }
      // Without a companion, typed text has nowhere to go, so it must not be dropped silently.
      if (!field.otherKey && typed) {
        found.push(`${label}: pick one of the options`)
        return
      }
      // Antigravity reads the companion text as the answer when no option fits, but a required field
      // still needs its own value.
      const other = field.otherKey ? typed : ""
      if (!chosen.length && (field.required || !other)) {
        if (field.required) found.push(`${label}: ${other ? "pick one of the options" : "is required"}`)
        return
      }
      if (!field.multiple && chosen.length > 1) found.push(`${label}: pick only one option`)
      if (chosen.length && field.minItems !== undefined && chosen.length < field.minItems) {
        found.push(`${label}: pick at least ${field.minItems} options`)
      }
      if (field.maxItems !== undefined && chosen.length > field.maxItems) found.push(`${label}: pick at most ${field.maxItems} options`)
      const problem = other ? textProblem(label, other, field.otherText) : undefined
      if (problem) found.push(problem)
    })
    return found
  }

  return {
    questions,
    problems,
    respond(answers) {
      const content: Record<string, unknown> = {}
      fields.forEach((field, index) => {
        const { chosen, typed } = readAnswer(field, answers[index])
        if (chosen.length) content[field.key] = field.multiple ? chosen : chosen[0]
        if (!typed) return
        if (field.otherKey) content[field.otherKey] = typed
        else if (!field.choices.length) content[field.key] = typed
      })
      // Nothing answered: let the agent treat the question as skipped.
      if (!Object.keys(content).length) return { action: "cancel" }
      return problems(answers).length ? { action: "cancel" } : { action: "accept", content }
    },
  }
}

function isUnanswered(answers: QuestionAnswers) {
  return answers.every((answer) => !answer?.some((entry) => entry.trim()))
}

/**
 * Answer an elicitation by asking the user through OpenCode. Forms OpenCode
 * cannot show, or that the session's question permission refuses, are
 * declined; a dismissed or interrupted question is cancelled. Answers that
 * break the schema are asked again, then cancelled.
 */
export async function answerElicitation(
  request: AcpElicitationRequest,
  ask: AskQuestions,
  signal: AbortSignal,
): Promise<AcpElicitationResponse> {
  const form = readElicitationForm(request)
  if (!form) return { action: "decline" }
  let questions = form.questions
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (signal.aborted) return { action: "cancel" }
      const answers = await ask(questions, signal)
      if (signal.aborted) return { action: "cancel" }
      const problems = isUnanswered(answers) ? [] : form.problems(answers)
      if (!problems.length) return form.respond(answers)
      const note = `Please fix: ${problems.join("; ")}.`
      questions = form.questions.map((question, index) =>
        index === 0 ? { ...question, question: `${note}\n\n${question.question}` } : question,
      )
    }
    return { action: "cancel" }
  } catch (error) {
    // The builtin tool reports its own permission failure as a plain error with this message.
    const denied = error instanceof QuestionDeniedError || /^Permission denied: question\b/.test(String((error as any)?.message))
    return denied ? { action: "decline" } : { action: "cancel" }
  }
}

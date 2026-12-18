import { describe, expect, test } from "bun:test"
import { answerElicitation, readElicitationForm } from "../src/elicitation.ts"

/** The form `agy acp` 1.6 sends for a two-question `ask_question`, in its own property order. */
const antigravityForm = {
  sessionId: "sess-1",
  toolCallId: "call-1",
  mode: "form",
  message: "The agent has 2 questions.",
  requestedSchema: {
    type: "object",
    properties: {
      q2: {
        type: "array",
        title: "Which fruits?",
        items: {
          anyOf: [
            { const: "1", title: "Apple" },
            { const: "2", title: "Banana" },
            { const: "3", title: "Cherry" },
          ],
        },
      },
      q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which fruits?" },
      q1: {
        type: "string",
        title: "Which color?",
        oneOf: [
          { const: "1", title: "Red" },
          { const: "2", title: "Blue" },
        ],
      },
      q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which color?" },
    },
  },
}

describe("readElicitationForm", () => {
  test("turns Antigravity's form into ordered OpenCode questions", () => {
    const form = readElicitationForm(antigravityForm)
    expect(form?.questions).toEqual([
      {
        question: "The agent has 2 questions.\n\nWhich color?",
        header: "Question 1",
        options: [
          { label: "Red", description: "" },
          { label: "Blue", description: "" },
        ],
      },
      {
        question: "Which fruits?",
        header: "Question 2",
        options: [
          { label: "Apple", description: "" },
          { label: "Banana", description: "" },
          { label: "Cherry", description: "" },
        ],
        multiple: true,
      },
    ])
  })

  test("orders q10 after q2", () => {
    const choice = (title: string) => ({ type: "string", title, oneOf: [{ const: "1", title: "Yes" }] })
    const form = readElicitationForm({
      requestedSchema: { properties: { q10: choice("Tenth"), q2: choice("Second"), q1: choice("First") } },
    })
    expect(form?.questions.map((question) => question.question)).toEqual(["First", "Second", "Tenth"])
  })

  test("maps chosen labels back to values and typed text to the companion field", () => {
    const form = readElicitationForm(antigravityForm)!
    expect(form.respond([["Blue"], ["Apple", "Cherry", "Mango"]])).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "3"], q2_other: "Mango" },
    })
    expect(form.respond([["Green"], []])).toEqual({ action: "accept", content: { q1_other: "Green" } })
  })

  test("cancels when nothing was answered", () => {
    const form = readElicitationForm(antigravityForm)!
    expect(form.respond([[], []])).toEqual({ action: "cancel" })
    expect(form.respond([])).toEqual({ action: "cancel" })
  })

  test("keeps duplicate option titles distinguishable", () => {
    const form = readElicitationForm({
      requestedSchema: {
        properties: {
          q1: { type: "string", title: "Pick", oneOf: [{ const: "a", title: "Same" }, { const: "b", title: "Same" }] },
        },
      },
    })!
    expect(form.questions[0].options.map((option) => option.label)).toEqual(["Same", "Same (2)"])
    expect(form.respond([["Same (2)"]])).toEqual({ action: "accept", content: { q1: "b" } })
  })

  test("reads enums, booleans, and free-text fields from other agents", () => {
    const form = readElicitationForm({
      requestedSchema: {
        properties: {
          env: { type: "string", title: "Environment", enum: ["dev", "prod"] },
          confirm: { type: "boolean", title: "Deploy now?" },
          note: { type: "string", description: "Release note" },
        },
      },
    })!
    expect(form.questions.map((question) => question.question)).toEqual(["Environment", "Deploy now?", "Release note"])
    expect(form.respond([["prod"], ["No"], ["ship it"]])).toEqual({
      action: "accept",
      content: { env: "prod", confirm: false, note: "ship it" },
    })
  })

  test("shows the request message, in place of an untitled field's key", () => {
    const untitled = readElicitationForm({
      message: "Which package manager should I use?",
      requestedSchema: { properties: { pm: { type: "string", enum: ["npm", "bun"] } } },
    })!
    expect(untitled.questions[0].question).toBe("Which package manager should I use?")
    const titled = readElicitationForm({
      message: "Before deploying:",
      requestedSchema: { properties: { env: { type: "string", title: "Environment", enum: ["dev"] } } },
    })!
    expect(titled.questions[0].question).toBe("Before deploying:\n\nEnvironment")
  })

  test("enforces required fields and text constraints", () => {
    const form = readElicitationForm({
      requestedSchema: {
        properties: {
          env: { type: "string", title: "Environment", enum: ["dev", "prod"] },
          note: { type: "string", title: "Note", maxLength: 5 },
          mail: { type: "string", title: "Email", format: "email" },
        },
        required: ["env", "note"],
      },
    })!
    expect(form.questions.map((question) => question.question)).toEqual([
      "Environment (required)",
      "Note (required; at most 5 characters)",
      "Email (email)",
    ])
    expect(form.problems([["dev"], ["short"], []])).toEqual([])
    expect(form.respond([["dev"], ["short"], []])).toEqual({ action: "accept", content: { env: "dev", note: "short" } })
    expect(form.problems([[], ["too long"], ["nope"]])).toEqual([
      "Question 1: is required",
      "Question 2: allows at most 5 characters",
      "Question 3: must be a valid email",
    ])
    expect(form.problems([["staging"], ["ok"], []])).toEqual(["Question 1: pick one of the options"])
    expect(form.respond([[], ["too long"], []])).toEqual({ action: "cancel" })
  })

  test("enforces item counts and the companion field's length", () => {
    const form = readElicitationForm({
      requestedSchema: {
        properties: {
          q1: {
            type: "array",
            title: "Fruits",
            minItems: 2,
            items: { anyOf: [{ const: "a", title: "Apple" }, { const: "b", title: "Banana" }] },
          },
          q1_other: { type: "string", maxLength: 3 },
        },
      },
    })!
    expect(form.problems([["Apple"]])).toEqual(["The answer: pick at least 2 options"])
    expect(form.problems([["Kiwifruit"]])).toEqual(["The answer: allows at most 3 characters"])
    expect(form.problems([["Apple", "Banana", "Fig"]])).toEqual([])
  })

  test("rejects forms OpenCode cannot ask", () => {
    expect(readElicitationForm({ requestedSchema: { properties: { s: { type: "string", format: "ipv4" } } } })).toBeUndefined()
    expect(readElicitationForm({ requestedSchema: { properties: { s: { type: "string", pattern: "^(a+)+$" } } } })).toBeUndefined()
    expect(readElicitationForm({ mode: "url", requestedSchema: antigravityForm.requestedSchema })).toBeUndefined()
    expect(readElicitationForm({ requestedSchema: { properties: {} } })).toBeUndefined()
    expect(readElicitationForm({ requestedSchema: { properties: { n: { type: "number" } } } })).toBeUndefined()
    expect(readElicitationForm({ requestedSchema: { properties: { o: { type: "object" } } } })).toBeUndefined()
  })

  test("declines choice keywords it cannot read instead of asking for free text", () => {
    const declined = (schema: Record<string, unknown>) =>
      expect(readElicitationForm({ requestedSchema: { properties: { v: schema } } })).toBeUndefined()
    declined({ type: "string", oneOf: [{ pattern: "^v" }, { const: "latest" }] })
    declined({ type: "string", enum: [] })
    declined({ oneOf: [{ type: "string" }, { type: "number" }] })
    declined({ type: "string", const: "ack" })
    declined({ type: "boolean", const: true })
  })

  test("treats `_other` as a companion only for a choice question with a plain text companion", () => {
    const freeText = readElicitationForm({
      requestedSchema: { properties: { note: { type: "string", title: "Note" }, note_other: { type: "string", title: "More" } } },
    })!
    expect(freeText.questions.map((question) => question.question)).toEqual(["Note", "More"])
    expect(
      readElicitationForm({
        requestedSchema: {
          properties: { q1: { type: "string", enum: ["a", "b"] }, q1_other: { type: "integer" } },
        },
      }),
    ).toBeUndefined()
  })

  test("does not drop typed text on a closed choice, and a required choice needs a pick", () => {
    const closed = readElicitationForm({ requestedSchema: { properties: { env: { type: "string", enum: ["dev", "prod"] } } } })!
    expect(closed.problems([["staging"]])).toEqual(["The answer: pick one of the options"])
    const required = readElicitationForm({
      requestedSchema: {
        properties: { q1: { type: "string", enum: ["a", "b"] }, q1_other: { type: "string" } },
        required: ["q1"],
      },
    })!
    expect(required.problems([["c"]])).toEqual(["The answer: pick one of the options"])
    expect(required.problems([["a", "c"]])).toEqual([])
  })

  test("checks dates against the calendar and date-times for a time zone", () => {
    const form = readElicitationForm({
      requestedSchema: {
        properties: { d: { type: "string", format: "date" }, t: { type: "string", format: "date-time" } },
      },
    })!
    expect(form.problems([["2025-02-28"], ["2025-02-28T10:00:00Z"]])).toEqual([])
    expect(form.problems([["2025-02-31"], ["2025-02-28T10:00:00"]])).toEqual([
      "Question 1: must be a valid date",
      "Question 2: must be a valid date-time",
    ])
  })
})

describe("answerElicitation", () => {
  const signal = new AbortController().signal

  test("asks the questions and returns the agent's content", async () => {
    const asked: unknown[] = []
    const result = await answerElicitation(
      antigravityForm,
      async (questions) => {
        asked.push(questions.length)
        return [["Red"], ["Banana"]]
      },
      signal,
    )
    expect(asked).toEqual([2])
    expect(result).toEqual({ action: "accept", content: { q1: "1", q2: ["2"] } })
  })

  test("declines without asking when the form is unsupported", async () => {
    let asked = false
    const result = await answerElicitation(
      { mode: "url" },
      async () => {
        asked = true
        return []
      },
      signal,
    )
    expect(result).toEqual({ action: "decline" })
    expect(asked).toBe(false)
  })

  test("asks again when the answer breaks the schema, then cancels", async () => {
    const form = {
      requestedSchema: { properties: { name: { type: "string", title: "Name", minLength: 3 } }, required: ["name"] },
    }
    const asked: string[] = []
    const fixed = await answerElicitation(
      form,
      async (questions) => {
        asked.push(questions[0].question)
        return asked.length === 1 ? [["Al"]] : [["Alice"]]
      },
      signal,
    )
    expect(fixed).toEqual({ action: "accept", content: { name: "Alice" } })
    expect(asked[1]).toBe("Please fix: The answer: needs at least 3 characters.\n\nName (required; at least 3 characters)")

    let attempts = 0
    const stubborn = await answerElicitation(
      form,
      async () => {
        attempts += 1
        return [["Al"]]
      },
      signal,
    )
    expect(stubborn).toEqual({ action: "cancel" })
    expect(attempts).toBe(3)
  })

  test("declines when the session's question permission refuses", async () => {
    const viaBuiltin = await answerElicitation(
      antigravityForm,
      async () => {
        throw new Error("Permission denied: question")
      },
      signal,
    )
    expect(viaBuiltin).toEqual({ action: "decline" })
  })

  test("cancels when the question is dismissed or the turn is interrupted", async () => {
    const dismissed = await answerElicitation(
      antigravityForm,
      async () => {
        throw new Error("The user dismissed this question")
      },
      signal,
    )
    expect(dismissed).toEqual({ action: "cancel" })

    const controller = new AbortController()
    const interrupted = await answerElicitation(
      antigravityForm,
      async () => {
        controller.abort()
        return [["Red"], []]
      },
      controller.signal,
    )
    expect(interrupted).toEqual({ action: "cancel" })
  })
})

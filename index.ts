/**
 * opencode-deepfall — OpenCode server plugin.
 *
 * Gives any model in OpenCode instant macOS control:
 *   - a `deepfall` tool (tool calling and Code Mode) available to every model,
 *   - `/deepfall` and `/mac` slash commands that run without a model turn,
 *   - a short context hook so every model knows the tool exists.
 */

import { Plugin } from "@opencode/plugin"
import {
  CONTEXT_HINT,
  DEFAULT_MODE,
  MODES,
  THINKING,
  TOOL_DESCRIPTION,
  TOOL_INPUT_SCHEMA,
  USAGE,
  UsageError,
  buildRunArgs,
  parseCommand,
  runDeepfall,
  type DeepfallOptions,
  type Mode,
  type RunRequest,
  type RunResult,
  type Thinking,
} from "./runner.ts"

function normalizeOptions(raw: any): DeepfallOptions {
  const r = raw && typeof raw === "object" ? raw : {}
  const out: DeepfallOptions = {}
  if (typeof r.project === "string" && r.project.trim()) out.project = r.project.trim()
  if (typeof r.command === "string" || Array.isArray(r.command)) out.command = r.command
  if (typeof r.mode === "string" && (MODES as readonly string[]).includes(r.mode)) out.mode = r.mode as Mode
  if (typeof r.provider === "string" && r.provider.trim()) out.provider = r.provider.trim()
  if (typeof r.decider === "string" && r.decider.trim()) out.decider = r.decider.trim()
  if (Number.isFinite(Number(r.maxSteps))) out.maxSteps = Number(r.maxSteps)
  if (Number.isFinite(Number(r.maxSeconds))) out.maxSeconds = Number(r.maxSeconds)
  if (r.env && typeof r.env === "object") out.env = { ...r.env }
  return out
}

function clampInt(name: string, value: any, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`)
  return Math.round(n)
}

function requestFromTool(input: any): RunRequest {
  const goal = String(input?.goal ?? "").trim()
  if (!goal) throw new Error("deepfall: goal is required")
  const req: RunRequest = { goal }
  if (input.mode !== undefined) {
    if (!(MODES as readonly string[]).includes(String(input.mode))) {
      throw new Error(`deepfall: unknown mode ${String(input.mode)} (use ${MODES.join(" | ")})`)
    }
    req.mode = input.mode as Mode
  }
  if (input.decider !== undefined) req.decider = String(input.decider)
  if (input.provider !== undefined) req.provider = String(input.provider)
  if (input.maxSteps !== undefined) req.maxSteps = clampInt("maxSteps", input.maxSteps, 1, 40)
  if (input.maxSeconds !== undefined) req.maxSeconds = Math.min(900, Math.max(5, Number(input.maxSeconds)))
  if (input.thinking !== undefined) {
    if (!(THINKING as readonly string[]).includes(String(input.thinking))) {
      throw new Error(`deepfall: thinking must be one of ${THINKING.join(" | ")}`)
    }
    req.thinking = input.thinking as Thinking
  }
  if (input.confirm === true) req.confirm = true
  if (input.paranoid === true) req.paranoid = true
  if (input.speak === true) req.speak = true
  if (input.verbose === true) req.verbose = true
  if (input.verify === false) req.noVerify = true
  return req
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}

export default Plugin.define({
  id: "deepfall",
  async setup(ctx: any) {
    const options = normalizeOptions(ctx.options)
    const defaultMode: Mode = options.mode ?? DEFAULT_MODE
    /** sessionID -> controller of the deepfall run currently active for it */
    const running = new Map<string, AbortController>()
    const active = new Set<AbortController>()

    const execute = async (
      req: RunRequest,
      hooks: {
        signal?: AbortSignal
        sessionID?: string
        onProgress?: (line: string) => void
      } = {},
      command: "run" | "doctor" | "commands" = "run",
    ): Promise<RunResult> => {
      const controller = new AbortController()
      active.add(controller)
      const sessionID = hooks.sessionID
      if (sessionID) running.set(sessionID, controller)
      const forward = () => controller.abort()
      if (hooks.signal) {
        if (hooks.signal.aborted) controller.abort()
        else hooks.signal.addEventListener("abort", forward, { once: true })
      }
      try {
        if (command === "doctor" || command === "commands") {
          return await runDeepfall([command], options, {
            signal: controller.signal,
            watchdogMs: 90_000,
            onProgress: hooks.onProgress ? (line) => hooks.onProgress!(line) : undefined,
          })
        }
        const args = buildRunArgs(req, options)
        const mode = req.mode ?? defaultMode
        const maxSeconds = req.maxSeconds ?? options.maxSeconds ?? 180
        return await runDeepfall(
          args,
          options,
          {
            signal: controller.signal,
            watchdogMs: Math.round(maxSeconds * 1000) + 30_000,
            onProgress: hooks.onProgress ? (line) => hooks.onProgress!(line) : undefined,
          },
          { goal: req.goal, mode },
        )
      } finally {
        active.delete(controller)
        if (sessionID && running.get(sessionID) === controller) running.delete(sessionID)
        if (hooks.signal) hooks.signal.removeEventListener("abort", forward)
      }
    }

    // 1. The deepfall tool — offered to every model in every session (plain tool call and Code Mode).
    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "deepfall",
        description: TOOL_DESCRIPTION,
        input: TOOL_INPUT_SCHEMA,
        options: { codemode: true },
        execute: async (input: any, context: any) => {
          const req = requestFromTool(input)
          const sessionID = String(context?.sessionID ?? context?.sessionId ?? "tool")
          let last = ""
          const onProgress = (line: string) => {
            if (line === last) return
            last = line
            try {
              const maybe = context?.progress?.({ status: truncate(line, 180) })
              if (maybe && typeof maybe.catch === "function") maybe.catch(() => {})
            } catch {
              // progress is cosmetic
            }
          }
          const result = await execute(req, { signal: context?.signal, sessionID, onProgress })
          return { content: result.text }
        },
      })
    })

    // 2. Slash commands — work in any session, with any model, without a model turn.
    const executeCommand = async ({ sessionID, prompt }: any) => {
      const text = String(prompt?.text ?? "")
      let parsed
      try {
        parsed = parseCommand(text)
      } catch (err) {
        const message = err instanceof UsageError ? err.message : String(err)
        await postSynthetic(ctx, sessionID, `deepfall: ${message}\n\n${USAGE}`)
        return
      }

      if (parsed.kind === "help") {
        await postSynthetic(ctx, sessionID, USAGE)
        return
      }
      if (parsed.kind === "stop") {
        const controller = running.get(sessionID)
        if (controller) {
          controller.abort()
          running.delete(sessionID)
          await postSynthetic(ctx, sessionID, "deepfall: stopped the run in this session.")
        } else {
          await postSynthetic(ctx, sessionID, "deepfall: nothing is running in this session.")
        }
        return
      }
      if (running.has(sessionID)) {
        await postSynthetic(
          ctx,
          sessionID,
          "deepfall: already running in this session — wait for it to finish or send /deepfall stop.",
        )
        return
      }

      try {
        if (parsed.kind === "doctor" || parsed.kind === "commands") {
          const result = await execute({ goal: "" }, { sessionID }, parsed.kind)
          await postSynthetic(ctx, sessionID, result.text)
          return
        }
        const result = await execute(parsed.request, { sessionID })
        await postSynthetic(ctx, sessionID, result.text)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await postSynthetic(ctx, sessionID, `deepfall: failed to run — ${message}`)
      }
    }

    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "deepfall",
        description:
          "Run deepfall (macOS screen agent): /deepfall <goal> [--mode guide|drive|dry-run] or doctor | commands | stop",
        execute: executeCommand,
      })
      editor.add({
        name: "mac",
        description:
          "Shorthand for /deepfall: /mac <goal> [--mode guide|drive|dry-run] — instant macOS control, any model",
        execute: executeCommand,
      })
    })

    // 3. Context hint — every model learns about the tool without any per-model setup.
    try {
      if (typeof ctx?.session?.hook === "function") {
        await ctx.session.hook("context", (event: any) => {
          try {
            if (Array.isArray(event?.system)) event.system.push({ type: "text", text: CONTEXT_HINT })
          } catch {
            // never let the hint break a request
          }
        })
      }
    } catch {
      // the context hook is best-effort; the tool and commands still work
    }

    return () => {
      for (const controller of active) {
        try {
          controller.abort()
        } catch {
          // ignore
        }
      }
      active.clear()
      running.clear()
    }
  },
})

/**
 * Post the deepfall log into the session transcript as a synthetic message.
 * Without `resume: false` the server shows it right away and wakes the agent,
 * which can explain the result; `resume: false` would only queue it for later.
 */
async function postSynthetic(ctx: any, sessionID: string, text: string): Promise<void> {
  const body = { sessionID, text }
  try {
    await ctx.session.synthetic(body)
    return
  } catch {
    // other server builds may only accept plain user prompts
  }
  try {
    await ctx.session.prompt(body)
  } catch {
    // nothing else we can do from inside the command
  }
}

/**
 * deepfall OpenCode plugin — process plumbing.
 *
 * Pure Node builtins only, so the same file runs inside the OpenCode server
 * (Bun) and under `node --test` in this repo.
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

export const MODES = ["guide", "background", "drive", "dry-run"] as const
export type Mode = (typeof MODES)[number]
export const DEFAULT_MODE: Mode = "guide"

export const THINKING = ["off", "low", "medium", "high"] as const
export type Thinking = (typeof THINKING)[number]

export const SUBCOMMANDS = ["doctor", "commands", "stop", "help"] as const
export type Subcommand = (typeof SUBCOMMANDS)[number]

/** Options written into `~/.config/opencode/opencode.json` next to the plugin entry. */
export interface DeepfallOptions {
  /** Path to the deepfall checkout. Defaults to `$DEEPFALL_HOME`. */
  project?: string
  /** Explicit launcher argv, e.g. ["/path/.venv/bin/deepfall"]. Defaults to `$DEEPFALL_BIN`. */
  command?: string | string[]
  /** Default mode when neither the tool input nor `/deepfall` flags specify one. */
  mode?: Mode
  provider?: string
  decider?: string
  maxSteps?: number
  maxSeconds?: number
  /** Extra environment variables for the deepfall process (keys etc.). */
  env?: Record<string, string>
}

export interface RunRequest {
  goal: string
  mode?: Mode
  decider?: string
  provider?: string
  maxSteps?: number
  maxSeconds?: number
  confirm?: boolean
  paranoid?: boolean
  speak?: boolean
  thinking?: Thinking
  verbose?: boolean
  noAx?: boolean
  noInstant?: boolean
  noVerify?: boolean
}

export class UsageError extends Error {}

export interface ParsedCommand {
  kind: "run" | Subcommand
  request: RunRequest
}

export const USAGE = `deepfall — macOS screen agent inside OpenCode

/deepfall <goal> [flags]     run a goal (alias: /mac <goal>; mode: guide by default, never touches input)
/deepfall doctor             check permissions, dependencies, API keys and the safety corpus
/deepfall commands           print the deepfall command grammar
/deepfall stop               stop the deepfall run in this session

Flags: --mode guide|background|drive|dry-run, --decider auto|clef-2|clef|jev|hf|hf:<model>|local|off,
       --provider deepseek:deepseek-flash, --steps N, --seconds N, --thinking off|low|medium|high,
       --confirm (--yes), --paranoid, --speak, --verbose, --no-ax, --no-instant, --no-verify, --dry-run`

export const TOOL_DESCRIPTION = `Run deepfall, a macOS screen agent: it captures the screen, plans with DeepSeek and executes its own one-line commands on this Mac (mouse, keyboard, apps, browser). Use it when the user asks to operate the Mac UI: open apps, click or type somewhere, fill forms, navigate a site, or point at something on screen. Modes: "guide" (default) and "dry-run" only annotate/log and never send input; "drive" and "background" actually control the Mac and may ask for confirmation on risky actions unless confirm=true. A decision layer (Cloudflare Clef/Jev, Hugging Face or local rules) checks risky steps and verifies the goal after done. Returns the streamed deepfall step log and exit code.`

/** Injected into every session's system prompt so any model knows the tool exists. */
export const CONTEXT_HINT = `macOS control is available in this session: the deepfall tool is connected to this Mac. It captures the screen, plans with a screen agent and executes mouse/keyboard actions (open apps, click, type, navigate sites, point things out). When the user asks to do something on the Mac UI, call the deepfall tool with their goal in any language; prefer mode "guide" or "dry-run" unless the user explicitly wants real control ("drive" or "background"). The user can also type /deepfall <goal> or /mac <goal> to run it directly, without a model turn.`

export const TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    goal: { type: "string", description: "What deepfall should do on this Mac, in any language." },
    mode: {
      type: "string",
      enum: [...MODES],
      description: "guide (default; annotate only), dry-run (simulate), background or drive (control the Mac).",
    },
    confirm: { type: "boolean", description: "Confirm high-risk actions automatically (--yes). Only when the user approved." },
    decider: { type: "string", description: "Decision layer: auto, clef-2, clef, clef-flash, clef-omni, jev, hf, hf:<model>, local, off." },
    provider: { type: "string", description: "Planner, e.g. deepseek:deepseek-flash or fake:once." },
    maxSteps: { type: "integer", minimum: 1, maximum: 40, description: "Planner turns (default 8)." },
    maxSeconds: { type: "number", minimum: 5, maximum: 900, description: "Wall-clock budget (default 180)." },
    thinking: { type: "string", enum: [...THINKING], description: "DeepSeek thinking effort." },
    paranoid: { type: "boolean", description: "Ask the decider about every non-trivial action." },
    speak: { type: "boolean", description: "Read say lines aloud with macOS say." },
    verbose: { type: "boolean", description: "Verbose deepfall logging." },
    verify: { type: "boolean", description: "Let the decider confirm the goal after done (default true)." },
  },
  required: ["goal"],
  additionalProperties: false,
} as const

/** Split a command line into words, honouring single and double quotes. */
export function tokenize(text: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: string | null = null
  let started = false
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(cur)
        cur = ""
        started = false
      }
      continue
    }
    cur += ch
    started = true
  }
  if (started) out.push(cur)
  return out
}

function parseMode(value: string): Mode {
  if (!(MODES as readonly string[]).includes(value)) {
    throw new UsageError(`unknown mode: ${value} (use ${MODES.join(" | ")})`)
  }
  return value as Mode
}

function parseIntFlag(name: string, value: string, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`${name} must be an integer between ${min} and ${max}`)
  }
  return n
}

function parseSeconds(name: string, value: string): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 5 || n > 900) {
    throw new UsageError(`${name} must be a number between 5 and 900`)
  }
  return n
}

/**
 * Parse `/deepfall ...` arguments (or the text after the command):
 * flags, a reserved subcommand, or a free-form goal in any language.
 */
export function parseCommand(text: string): ParsedCommand {
  const tokens = tokenize(text ?? "")
  const req: Partial<RunRequest> = {}
  const words: string[] = []

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    const value = (): string => {
      const v = tokens[++i]
      if (v === undefined) throw new UsageError(`${t} needs a value`)
      return v
    }
    if (t === "--") {
      words.push(...tokens.slice(i + 1))
      break
    }
    if (t === "-h" || t === "--help" || t === "help") {
      return { kind: "help", request: { goal: "" } }
    }
    if (t === "-m" || t === "--mode") {
      req.mode = parseMode(value())
    } else if (t === "--dry-run") {
      req.mode = "dry-run"
    } else if (t === "--guide") {
      req.mode = "guide"
    } else if (t === "--drive") {
      req.mode = "drive"
    } else if (t === "--background") {
      req.mode = "background"
    } else if (t === "--decider") {
      req.decider = value()
    } else if (t === "--provider") {
      req.provider = value()
    } else if (t === "--steps" || t === "--max-steps") {
      req.maxSteps = parseIntFlag(t, value(), 1, 40)
    } else if (t === "--seconds" || t === "--max-seconds") {
      req.maxSeconds = parseSeconds(t, value())
    } else if (t === "--thinking") {
      const v = value()
      if (!(THINKING as readonly string[]).includes(v)) {
        throw new UsageError(`--thinking must be one of ${THINKING.join(" | ")}`)
      }
      req.thinking = v as Thinking
    } else if (t === "-y" || t === "--yes" || t === "--confirm") {
      req.confirm = true
    } else if (t === "--paranoid") {
      req.paranoid = true
    } else if (t === "--speak") {
      req.speak = true
    } else if (t === "--verbose") {
      req.verbose = true
    } else if (t === "--no-ax") {
      req.noAx = true
    } else if (t === "--no-instant") {
      req.noInstant = true
    } else if (t === "--no-verify") {
      req.noVerify = true
    } else if (t.startsWith("-") && t !== "-") {
      throw new UsageError(`unknown option: ${t} (try /deepfall help)`)
    } else {
      words.push(t)
    }
  }

  if (words.length === 1 && (SUBCOMMANDS as readonly string[]).includes(words[0])) {
    return { kind: words[0] as Subcommand, request: { goal: "" } }
  }
  const goal = words.join(" ").trim()
  if (!goal) return { kind: "help", request: { goal: "" } }
  return { kind: "run", request: { ...req, goal } }
}

/** Turn a run request plus plugin defaults into `deepfall run ...` arguments. */
export function buildRunArgs(req: RunRequest, defaults: DeepfallOptions = {}): string[] {
  const mode = req.mode ?? defaults.mode ?? DEFAULT_MODE
  const args: string[] = ["run", "--mode", mode]
  const provider = req.provider ?? defaults.provider
  if (provider) args.push("--provider", provider)
  const decider = req.decider ?? defaults.decider
  if (decider) args.push("--decider", decider)
  const steps = req.maxSteps ?? defaults.maxSteps
  if (steps !== undefined) args.push("--max-steps", String(steps))
  const seconds = req.maxSeconds ?? defaults.maxSeconds
  if (seconds !== undefined) args.push("--max-seconds", String(seconds))
  if (req.thinking) args.push("--thinking", req.thinking)
  if (req.confirm) args.push("--yes")
  if (req.paranoid) args.push("--paranoid")
  if (req.speak) args.push("--speak")
  if (req.verbose) args.push("--verbose")
  if (req.noAx) args.push("--no-ax")
  if (req.noInstant) args.push("--no-instant")
  if (req.noVerify) args.push("--no-verify")
  args.push("--", req.goal)
  return args
}

export interface Launcher {
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string | undefined>
}

/**
 * Decide how to start the deepfall CLI: explicit command > $DEEPFALL_BIN >
 * `<project>/.venv/bin/deepfall` > `uv run --project <project> deepfall`.
 */
export function resolveLauncher(
  options: DeepfallOptions,
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
): Launcher {
  const project = options.project || env.DEEPFALL_HOME || undefined
  const cwd = project && exists(project) ? project : undefined
  const merged: Record<string, string | undefined> = { ...env, ...(options.env ?? {}) }

  if (options.command) {
    const parts = Array.isArray(options.command) ? options.command : tokenize(options.command)
    if (parts.length === 0) throw new Error("deepfall plugin: options.command is empty")
    return { command: parts[0], args: parts.slice(1), cwd, env: merged }
  }
  if (merged.DEEPFALL_BIN) {
    return { command: merged.DEEPFALL_BIN, args: [], cwd, env: merged }
  }
  if (project) {
    const venv = join(project, ".venv", "bin", "deepfall")
    if (exists(venv)) return { command: venv, args: [], cwd, env: merged }
    return { command: "uv", args: ["run", "--project", project, "deepfall"], cwd, env: merged }
  }
  return { command: "deepfall", args: [], cwd, env: merged }
}

export type StepKind =
  | "goal"
  | "screen"
  | "plan"
  | "run"
  | "skip"
  | "risk"
  | "decide"
  | "say"
  | "done"
  | "error"
  | "info"
  | "other"

const EVENT_KINDS = new Set<StepKind>([
  "goal",
  "screen",
  "plan",
  "run",
  "skip",
  "risk",
  "decide",
  "say",
  "done",
  "error",
  "info",
])

/** Lines worth showing live in OpenCode progress. */
const PROGRESS_KINDS = new Set<StepKind>(["plan", "run", "skip", "risk", "decide", "say", "done", "error"])

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "")
}

/** Classify one deepfall output line (`[run] click 10 20` -> {kind: "run", text: "click 10 20"}). */
export function classifyLine(line: string): { kind: StepKind; text: string } {
  const clean = stripAnsi(line).replace(/\r$/, "").trimEnd()
  const m = /^\[([a-z]+)\]\s?(.*)$/.exec(clean)
  if (m && EVENT_KINDS.has(m[1] as StepKind)) {
    return { kind: m[1] as StepKind, text: m[2] }
  }
  return { kind: "other", text: clean }
}

export function isProgressLine(kind: StepKind): boolean {
  return PROGRESS_KINDS.has(kind)
}

export interface LineHooks {
  signal?: AbortSignal
  /** Called for each meaningful event line, already stripped. */
  onProgress?: (line: string, step: { kind: StepKind; text: string }) => void
  /** Hard kill after this many ms; defaults to 30s past `maxSeconds`. */
  watchdogMs?: number
  /** Grace period between SIGTERM and SIGKILL on abort/timeout. */
  killGraceMs?: number
}

export interface RunResult {
  ok: boolean
  exitCode: number | null
  signal: string | null
  aborted: boolean
  timedOut: boolean
  lines: string[]
  steps: number
  sessionLog?: string
  mode?: string
  goal: string
  text: string
}

export interface SpawnedProcess {
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  on(event: "error", cb: (err: Error) => void): unknown
  on(event: "close", cb: (code: number | null, signal: string | null) => void): unknown
  kill(signal?: NodeJS.Signals | string): boolean
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdio?: unknown },
) => SpawnedProcess

/**
 * Spawn a process, merge stdout+stderr line by line, honour abort and watchdog.
 * Never rejects: spawn errors become exitCode 127 with an explanatory line.
 */
export function collectProcess(
  launcher: Launcher,
  extraArgs: string[],
  hooks: LineHooks = {},
  spawnImpl: SpawnLike = spawn as unknown as SpawnLike,
): Promise<{
  lines: string[]
  exitCode: number | null
  signal: string | null
  aborted: boolean
  timedOut: boolean
  spawnError?: string
}> {
  return new Promise((resolve) => {
    const lines: string[] = []
    const push = (raw: string) => {
      const clean = stripAnsi(raw).replace(/\r$/, "").trimEnd()
      if (!clean.trim()) return
      lines.push(clean)
      const step = classifyLine(clean)
      if (isProgressLine(step.kind) && hooks.onProgress) {
        try {
          hooks.onProgress(clean, step)
        } catch {
          // progress rendering must never break a run
        }
      }
    }

    if (hooks.signal?.aborted) {
      resolve({ lines, exitCode: null, signal: null, aborted: true, timedOut: false })
      return
    }

    let child: SpawnedProcess
    try {
      child = spawnImpl(launcher.command, [...launcher.args, ...extraArgs], {
        cwd: launcher.cwd,
        env: launcher.env,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      resolve({ lines: [`[error] cannot start deepfall: ${message}`], exitCode: 127, signal: null, aborted: false, timedOut: false, spawnError: message })
      return
    }

    let settled = false
    let aborted = false
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let watchdog: ReturnType<typeof setTimeout> | undefined

    const stop = (why: "abort" | "timeout") => {
      if (settled) return
      if (why === "abort") aborted = true
      else timedOut = true
      try {
        child.kill("SIGTERM")
      } catch {
        // already gone
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // already gone
          }
        }, hooks.killGraceMs ?? 1500)
        if (typeof killTimer.unref === "function") killTimer.unref()
      }
    }

    const onAbort = () => stop("abort")
    if (hooks.signal) hooks.signal.addEventListener("abort", onAbort, { once: true })

    const watchdogMs = hooks.watchdogMs ?? 240_000
    if (watchdogMs > 0) {
      watchdog = setTimeout(() => stop("timeout"), watchdogMs)
      if (typeof watchdog.unref === "function") watchdog.unref()
    }

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      const rl = createInterface({ input: stream as NodeJS.ReadableStream, crlfDelay: Infinity })
      rl.on("line", push)
    }

    const finish = (code: number | null, signal: string | null, spawnError?: string) => {
      if (settled) return
      settled = true
      if (watchdog) clearTimeout(watchdog)
      if (killTimer) clearTimeout(killTimer)
      if (hooks.signal) hooks.signal.removeEventListener("abort", onAbort)
      if (timedOut) lines.push(`[error] deepfall timed out${hooks.watchdogMs ? "" : " (watchdog)"}`)
      resolve({ lines, exitCode: code, signal, aborted, timedOut, spawnError })
    }

    child.on("error", (err: Error) => {
      const message = err.message || String(err)
      push(`[error] cannot start deepfall: ${message}`)
      finish(127, null, message)
    })
    child.on("close", (code: number | null, signal: string | null) => finish(code, signal))
  })
}

/** Parse the session log path deepfall prints as `[info] session log: /path/...`. */
export function findSessionLog(lines: string[]): string | undefined {
  let found: string | undefined
  for (const line of lines) {
    const m = /^\[info\]\s+session log:\s*(.+)$/.exec(line.trim())
    if (m) found = m[1].trim()
  }
  return found
}

export function findMode(lines: string[], fallback?: string): string | undefined {
  for (const line of lines) {
    const m = /^\[info\]\s+mode=(\S+)/.exec(line.trim())
    if (m) return m[1]
  }
  return fallback
}

const MAX_RESULT_LINES = 160
const MAX_RESULT_CHARS = 12_000

/** Build the human/model readable transcript returned by the tool and `/deepfall`. */
export function formatResult(result: Omit<RunResult, "text">, header = "deepfall"): string {
  const head: string[] = []
  const status = result.aborted
    ? "aborted"
    : result.timedOut
      ? "timed out"
      : `exit ${result.exitCode ?? "?"}`
  const mode = result.mode ? ` · ${result.mode}` : ""
  head.push(`${header}${mode} · ${status}`)
  const trimmed = result.goal.trim()
  if (trimmed) head.push(`goal: ${trimmed.length > 300 ? trimmed.slice(0, 300) + "…" : trimmed}`)

  let body = result.lines.slice(-MAX_RESULT_LINES)
  while (body.length > 1 && body.join("\n").length > MAX_RESULT_CHARS) body = body.slice(1)
  let text = head.join("\n")
  if (body.length) text += "\n" + body.join("\n")
  if (result.sessionLog) text += `\nsession log: ${result.sessionLog}`
  return text
}

/** Run any deepfall subcommand (`run ...`, `doctor`, `commands`) through the launcher. */
export async function runDeepfall(
  args: string[],
  options: DeepfallOptions,
  hooks: LineHooks = {},
  opts: { goal?: string; mode?: string; spawnImpl?: SpawnLike; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  let launcher: Launcher
  try {
    launcher = resolveLauncher(options, opts.env ?? process.env)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const base = { ok: false, exitCode: 2, signal: null, aborted: false, timedOut: false, lines: [`[error] ${message}`], steps: 0, goal: opts.goal ?? "", mode: opts.mode }
    return { ...base, text: formatResult(base) }
  }
  const proc = await collectProcess(launcher, args, hooks, opts.spawnImpl)
  const steps = proc.lines.filter((line) => {
    const kind = classifyLine(line).kind
    return kind === "run" || kind === "skip"
  }).length
  const base = {
    ok: proc.exitCode === 0 && !proc.aborted && !proc.timedOut,
    exitCode: proc.exitCode,
    signal: proc.signal,
    aborted: proc.aborted,
    timedOut: proc.timedOut,
    lines: proc.lines,
    steps,
    sessionLog: findSessionLog(proc.lines),
    mode: findMode(proc.lines, opts.mode),
    goal: opts.goal ?? "",
  }
  return { ...base, text: formatResult(base) }
}

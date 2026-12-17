import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  CONTEXT_HINT,
  UsageError,
  buildRunArgs,
  classifyLine,
  collectProcess,
  findMode,
  findSessionLog,
  formatResult,
  parseCommand,
  resolveLauncher,
  runDeepfall,
  tokenize,
} from "../runner.ts"

test("tokenize honours quotes and collapses whitespace", () => {
  assert.deepEqual(tokenize(`открой "Safari" и 'погоду'`), ["открой", "Safari", "и", "погоду"])
  assert.deepEqual(tokenize("  a   b  "), ["a", "b"])
  assert.deepEqual(tokenize(`--mode guide -- "open Safari"`), ["--mode", "guide", "--", "open Safari"])
})

test("parseCommand: plain goal in Russian", () => {
  const p = parseCommand("открой Safari и покажи прогноз погоды в Астане")
  assert.equal(p.kind, "run")
  assert.equal(p.request.goal, "открой Safari и покажи прогноз погоды в Астане")
  assert.equal(p.request.mode, undefined)
})

test("parseCommand: flags before and after the goal", () => {
  const p = parseCommand("--mode guide --steps 5 --seconds 30 --thinking low --decider hf --paranoid --speak --no-verify открой Safari")
  assert.equal(p.kind, "run")
  assert.equal(p.request.goal, "открой Safari")
  assert.equal(p.request.mode, "guide")
  assert.equal(p.request.maxSteps, 5)
  assert.equal(p.request.maxSeconds, 30)
  assert.equal(p.request.thinking, "low")
  assert.equal(p.request.decider, "hf")
  assert.equal(p.request.paranoid, true)
  assert.equal(p.request.speak, true)
  assert.equal(p.request.noVerify, true)

  const q = parseCommand("click the blue button --drive --confirm --verbose")
  assert.equal(q.request.goal, "click the blue button")
  assert.equal(q.request.mode, "drive")
  assert.equal(q.request.confirm, true)
  assert.equal(q.request.verbose, true)
})

test("parseCommand: mode shortcuts and dash-dash escape", () => {
  assert.equal(parseCommand("--dry-run do it").request.mode, "dry-run")
  assert.equal(parseCommand("--drive do it").request.mode, "drive")
  assert.equal(parseCommand("--background do it").request.mode, "background")
  assert.equal(parseCommand("-m drive go").request.mode, "drive")
  const escaped = parseCommand("-- --weird goal")
  assert.equal(escaped.request.goal, "--weird goal")
})

test("parseCommand: subcommands only when standing alone", () => {
  for (const name of ["doctor", "commands", "stop", "help"]) {
    const p = parseCommand(name)
    assert.equal(p.kind, name)
  }
  assert.equal(parseCommand("doctor --verbose").kind, "doctor")
  // a goal that merely starts with a reserved word is still a goal
  const goal = parseCommand("doctor open the app")
  assert.equal(goal.kind, "run")
  assert.equal(goal.request.goal, "doctor open the app")
  // a flag alone does not turn a reserved word into a goal
  assert.equal(parseCommand("--verbose stop").kind, "stop")
})

test("parseCommand: empty/help and errors", () => {
  assert.equal(parseCommand("").kind, "help")
  assert.equal(parseCommand("   ").kind, "help")
  assert.equal(parseCommand("--help").kind, "help")
  assert.equal(parseCommand("-h").kind, "help")
  assert.throws(() => parseCommand("--mode bogus x"), UsageError)
  assert.throws(() => parseCommand("--steps 0 x"), UsageError)
  assert.throws(() => parseCommand("--steps abc x"), UsageError)
  assert.throws(() => parseCommand("--seconds 1 x"), UsageError)
  assert.throws(() => parseCommand("--thinking extreme x"), UsageError)
  assert.throws(() => parseCommand("--mode"), UsageError)
  assert.throws(() => parseCommand("--nope x"), UsageError)
})

test("buildRunArgs: defaults, flags, and -- before the goal", () => {
  const args = buildRunArgs({ goal: "открой Safari" }, { mode: "guide", provider: "deepseek:deepseek-flash", decider: "auto" })
  assert.deepEqual(args, [
    "run",
    "--mode",
    "guide",
    "--provider",
    "deepseek:deepseek-flash",
    "--decider",
    "auto",
    "--",
    "открой Safari",
  ])

  const full = buildRunArgs(
    {
      goal: "--tricky goal",
      mode: "drive",
      confirm: true,
      paranoid: true,
      speak: true,
      verbose: true,
      noAx: true,
      noInstant: true,
      noVerify: true,
      thinking: "high",
      maxSteps: 4,
      maxSeconds: 45,
    },
    { mode: "guide" },
  )
  assert.deepEqual(full.slice(0, 2), ["run", "--mode"])
  assert.equal(full[2], "drive")
  for (const flag of ["--yes", "--paranoid", "--speak", "--verbose", "--no-ax", "--no-instant", "--no-verify"]) {
    assert.ok(full.includes(flag), `missing ${flag}`)
  }
  assert.equal(full[full.indexOf("--thinking") + 1], "high")
  assert.equal(full[full.indexOf("--max-steps") + 1], "4")
  assert.equal(full[full.indexOf("--max-seconds") + 1], "45")
  assert.equal(full[full.length - 2], "--")
  assert.equal(full[full.length - 1], "--tricky goal")
})

test("resolveLauncher follows the priority order", () => {
  const exists = (p: string) => p === "/repo" || p === "/repo/.venv/bin/deepfall"

  const explicit = resolveLauncher({ project: "/repo", command: ["/bin/df", "--fast"] }, {}, exists)
  assert.equal(explicit.command, "/bin/df")
  assert.deepEqual(explicit.args, ["--fast"])
  assert.equal(explicit.cwd, "/repo")

  const explicitStr = resolveLauncher({ command: "/bin/df --fast" }, {}, exists)
  assert.equal(explicitStr.command, "/bin/df")
  assert.deepEqual(explicitStr.args, ["--fast"])

  const envBin = resolveLauncher({ project: "/repo" }, { DEEPFALL_BIN: "/custom/deepfall" }, exists)
  assert.equal(envBin.command, "/custom/deepfall")

  const venv = resolveLauncher({ project: "/repo" }, {}, exists)
  assert.equal(venv.command, "/repo/.venv/bin/deepfall")
  assert.deepEqual(venv.args, [])

  const uv = resolveLauncher({ project: "/repo" }, {}, (p) => p === "/repo")
  assert.equal(uv.command, "uv")
  assert.deepEqual(uv.args, ["run", "--project", "/repo", "deepfall"])

  const home = resolveLauncher({}, { DEEPFALL_HOME: "/repo" }, exists)
  assert.equal(home.command, "/repo/.venv/bin/deepfall")

  const bare = resolveLauncher({}, {}, () => false)
  assert.equal(bare.command, "deepfall")
  assert.equal(bare.cwd, undefined)

  const withEnv = resolveLauncher(
    { command: "/bin/df", env: { DEEPSEEK_API_KEY: "sk-test" } },
    { PATH: "/usr/bin" },
    () => false,
  )
  assert.equal(withEnv.env.DEEPSEEK_API_KEY, "sk-test")
  assert.equal(withEnv.env.PATH, "/usr/bin")
})

test("classifyLine understands event lines, ANSI and plain text", () => {
  assert.deepEqual(classifyLine("[run] click 10 20"), { kind: "run", text: "click 10 20" })
  assert.deepEqual(classifyLine("[decide] local: goal looks met (55%)"), {
    kind: "decide",
    text: "local: goal looks met (55%)",
  })
  assert.deepEqual(classifyLine("\u001b[32m[done]\u001b[0m finished"), { kind: "done", text: "finished" })
  assert.deepEqual(classifyLine("[unknown] hi"), { kind: "other", text: "[unknown] hi" })
  assert.deepEqual(classifyLine("just text"), { kind: "other", text: "just text" })
  assert.deepEqual(classifyLine("[error]"), { kind: "error", text: "" })
})

test("findSessionLog and findMode parse deepfall info lines", () => {
  const lines = [
    "[info] mode=guide planner=deepseek:deepseek-flash decider=clef-2",
    "[info] session log: /tmp/sessions/session-1.jsonl",
  ]
  assert.equal(findMode(lines), "guide")
  assert.equal(findSessionLog(lines), "/tmp/sessions/session-1.jsonl")
  assert.equal(findMode(["x"], "dry-run"), "dry-run")
  assert.equal(findSessionLog(["x"]), undefined)
})

test("formatResult: header, transcript tail and session log", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `[run] step ${i}`)
  const text = formatResult({
    ok: false,
    exitCode: 2,
    signal: null,
    aborted: false,
    timedOut: false,
    lines,
    steps: 200,
    sessionLog: "/tmp/s.jsonl",
    mode: "guide",
    goal: "открой Safari",
  })
  const out = text.split("\n")
  assert.equal(out[0], "deepfall · guide · exit 2")
  assert.equal(out[1], "goal: открой Safari")
  assert.ok(!text.includes("step 0"))
  assert.ok(text.includes("[run] step 199"))
  assert.ok(text.trimEnd().endsWith("session log: /tmp/s.jsonl"))

  const aborted = formatResult({
    ok: false,
    exitCode: null,
    signal: "SIGTERM",
    aborted: true,
    timedOut: false,
    lines: [],
    steps: 0,
    goal: "",
  })
  assert.equal(aborted, "deepfall · aborted")
})

test("collectProcess streams stdout+stderr, calls onProgress and resolves the exit code", async () => {
  const script = `
    console.log("[goal] demo goal")
    console.error("[plan] first")
    process.stderr.write("[run] click 1 2\\nplain line\\n")
    console.error("[say] ready")
    process.exitCode = 3
  `
  const seen: string[] = []
  const proc = await collectProcess(
    { command: process.execPath, args: ["-e", script], env: process.env },
    [],
    { onProgress: (line) => seen.push(line) },
  )
  assert.equal(proc.exitCode, 3)
  assert.equal(proc.aborted, false)
  assert.equal(proc.timedOut, false)
  assert.deepEqual(proc.lines, ["[goal] demo goal", "[plan] first", "[run] click 1 2", "plain line", "[say] ready"])
  assert.deepEqual(seen, ["[plan] first", "[run] click 1 2", "[say] ready"])
})

test("collectProcess reports a missing binary as exit 127", async () => {
  const proc = await collectProcess({ command: "/definitely/not/a/binary-xyz", args: [], env: process.env }, [])
  assert.equal(proc.exitCode, 127)
  assert.ok(proc.lines[0].startsWith("[error] cannot start deepfall:"))
})

test("collectProcess abort kills the child and flags aborted", async () => {
  const controller = new AbortController()
  const started = Date.now()
  const promise = collectProcess(
    { command: process.execPath, args: ["-e", `console.error("[plan] started"); setTimeout(() => {}, 30000)`], env: process.env },
    [],
    { signal: controller.signal },
  )
  setTimeout(() => controller.abort(), 150)
  const proc = await promise
  assert.equal(proc.aborted, true)
  assert.equal(proc.exitCode === 0, false)
  assert.ok(Date.now() - started < 5000)
})

test("collectProcess watchdog marks a run as timed out", async () => {
  const proc = await collectProcess(
    { command: process.execPath, args: ["-e", `console.error("[plan] slow"); setTimeout(() => {}, 30000)`], env: process.env },
    [],
    { watchdogMs: 150, killGraceMs: 50 },
  )
  assert.equal(proc.timedOut, true)
  assert.ok(proc.lines.some((l) => l.includes("timed out")))
})

test("runDeepfall end-to-end against a fake deepfall executable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepfall-plugin-test-"))
  try {
    const fake = join(dir, "deepfall")
    writeFileSync(
      fake,
      `#!/bin/sh
echo "[goal] test goal"
echo "[info] mode=guide planner=deepseek:deepseek-flash decider=local"
echo "[plan] instant command (no model call)" >&2
echo "[run] open Safari" >&2
echo "[skip] open Safari would need input" >&2
echo "[decide] local: goal looks met (55%)" >&2
echo "[done] demo complete" >&2
echo "[info] session log: /tmp/session-test.jsonl" >&2
exit 0
`,
    )
    chmodSync(fake, 0o755)
    const progress: string[] = []
    const result = await runDeepfall(
      ["run", "--mode", "guide", "--", "test goal"],
      { project: dir, command: [fake] },
      { onProgress: (line) => progress.push(line), watchdogMs: 5000 },
      { goal: "test goal", mode: "guide" },
    )
    assert.equal(result.ok, true)
    assert.equal(result.exitCode, 0)
    assert.equal(result.mode, "guide")
    assert.equal(result.steps, 2)
    assert.equal(result.sessionLog, "/tmp/session-test.jsonl")
    assert.equal(result.lines[0], "[goal] test goal")
    assert.deepEqual(progress, [
      "[plan] instant command (no model call)",
      "[run] open Safari",
      "[skip] open Safari would need input",
      "[decide] local: goal looks met (55%)",
      "[done] demo complete",
    ])
    assert.ok(result.text.startsWith("deepfall · guide · exit 0"))
    assert.ok(result.text.includes("goal: test goal"))
    assert.ok(result.text.includes("[run] open Safari"))
    assert.ok(result.text.includes("session log: /tmp/session-test.jsonl"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDeepfall passes flags and goal to the CLI argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepfall-plugin-argv-"))
  try {
    const fake = join(dir, "deepfall")
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, "argv.txt")}"\necho "[done] ok"\n`)
    chmodSync(fake, 0o755)
    const result = await runDeepfall(
      buildRunArgs(
        { goal: "открой Safari", mode: "dry-run", confirm: true, maxSteps: 3, maxSeconds: 20, thinking: "low", noVerify: true },
        { mode: "guide", decider: "local" },
      ),
      { command: [fake] },
      { watchdogMs: 5000 },
      { goal: "открой Safari", mode: "dry-run" },
    )
    assert.equal(result.ok, true)
    const { readFileSync } = await import("node:fs")
    const argv = readFileSync(join(dir, "argv.txt"), "utf8").trim().split("\n")
    assert.deepEqual(argv, [
      "run",
      "--mode",
      "dry-run",
      "--decider",
      "local",
      "--max-steps",
      "3",
      "--max-seconds",
      "20",
      "--thinking",
      "low",
      "--yes",
      "--no-verify",
      "--",
      "открой Safari",
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("context hint tells every model about the deepfall tool and both commands", () => {
  assert.ok(CONTEXT_HINT.includes("deepfall tool"))
  assert.ok(CONTEXT_HINT.includes("/deepfall"))
  assert.ok(CONTEXT_HINT.includes("/mac"))
  assert.ok(CONTEXT_HINT.includes("guide"))
  assert.ok(CONTEXT_HINT.length < 700, "hint must stay small: " + CONTEXT_HINT.length)
})

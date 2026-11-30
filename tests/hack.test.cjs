const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "judge-hack-"));
process.once("exit", () => rmSync(fixtureRoot, { recursive: true, force: true }));

const sandboxStatus = { OK: "OK", RuntimeError: "RuntimeError" };
const verdict = {
  Accepted: "Accepted",
  WrongAnswer: "WrongAnswer",
  PartiallyCorrect: "PartiallyCorrect",
  TimeLimitExceeded: "TimeLimitExceeded",
  JudgementFailed: "JudgementFailed",
  FileError: "FileError",
  RuntimeError: "RuntimeError",
  MemoryLimitExceeded: "MemoryLimitExceeded",
  OutputLimitExceeded: "OutputLimitExceeded"
};

class CanceledError extends Error {}
class CompileResultSuccess {
  binaryDirectory = "/compiled";
  extraInfo = {};

  async dereference() {}
}

async function loadSource(filename, deps, globals = {}) {
  const code = await fs.readFile(path.join(__dirname, "../src", filename), "utf8");
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true }
  }).outputText;
  const exports = {};
  new Function("require", "exports", ...Object.keys(globals), js)(
    name => deps[name] ?? require(name),
    exports,
    ...Object.values(globals)
  );
  return exports;
}

async function loadWorker({ target = [], support = [] } = {}) {
  const directory = await fs.mkdtemp(path.join(fixtureRoot, "worker-"));
  const calls = { target: [], support: [], compile: [], cleanup: 0, retained: [], released: 0 };
  const deps = {
    "simple-sandbox": { SandboxStatus: sandboxStatus },
    "@/compile": {
      compile: async (program, cppDefines) => {
        calls.compile.push({ program, cppDefines });
        return new CompileResultSuccess();
      },
      CompileResultSuccess
    },
    "@/error": { CanceledError },
    "@/file": {
      getFile: id => path.join(directory, id),
      retainTestdata: async ids => {
        calls.retained.push(...new Set(ids));
        return async () => {
          calls.released++;
        };
      }
    },
    "@/fsNative": {
      exists: filename =>
        fs.access(filename).then(
          () => true,
          () => false
        ),
      remove: filename => fs.rm(filename, { force: true }),
      ensureDir: filename => fs.mkdir(filename, { recursive: true }),
      emptyDir: async filename => {
        calls.cleanup++;
        await fs.rm(filename, { recursive: true, force: true });
      }
    },
    "@/languages": () => ({ run: options => options }),
    "@/sandbox": {
      CpuAffinityStrategy: { UserProgram: "user" },
      SANDBOX_INSIDE_PATH_BINARY: "/binary",
      SANDBOX_INSIDE_PATH_WORKING: "/working",
      runSandbox: async (taskId, options) => {
        const workingDir = options.extraMounts[1].mappedPath.outside;
        const { status, code, output, inputFile, outputFile } = support[calls.support.length];
        const input = await fs.readFile(path.join(workingDir, inputFile ?? path.basename(options.stdinFile)));
        calls.support.push({ taskId, options, input });
        if (output) await fs.writeFile(path.join(workingDir, outputFile ?? path.basename(options.stdoutFile)), output);
        return { status, code };
      }
    },
    "@/taskQueue": { runTaskQueued: async callback => callback(await fs.mkdtemp(path.join(directory, "task-"))) },
    "@/utils": {
      safelyJoinPath: (base, name) =>
        typeof base === "string"
          ? path.join(base, name)
          : { inside: path.join(base.inside, name), outside: path.join(base.outside, name) }
    },
    "./submission/traditional": {
      TestcaseStatusTraditional: verdict,
      runHackTarget: async (...args) => {
        const next = target[calls.target.length];
        calls.target.push(args);
        if (next instanceof Error) throw next;
        assert.ok(next, "unexpected target execution");
        return next;
      }
    }
  };

  const { runHack } = await loadSource("task/hack.ts", deps);
  return { runHack, calls, directory };
}

function task(referenceOutput) {
  return {
    taskId: "hack-test-task",
    snapshot: {
      judgeInfo: { timeLimit: 1000, memoryLimit: 128, checker: { type: "builtin" } },
      validator: { language: "cpp", code: "validator", compileAndRunOptions: {} },
      reference: { language: "cpp", code: "reference", compileAndRunOptions: {} },
      testData: {},
      artifacts: {}
    },
    input: Buffer.from("输入\r\n  \n"),
    referenceOutput,
    target: { language: "cpp", code: "target", compileAndRunOptions: {} },
    outputLimit: 128
  };
}

test("validates stdin then preserves raw reference output for a file I/O target", async () => {
  const output = Buffer.from([0, 255, 13, 10]);
  const artifact = Buffer.from("checker artifact");
  const artifactId = "hack-" + createHash("sha256").update(artifact).digest("hex");
  const { runHack, calls, directory } = await loadWorker({
    support: [
      { status: sandboxStatus.OK, code: 0 },
      { status: sandboxStatus.OK, code: 0, output, inputFile: "p.in", outputFile: "p.out" }
    ],
    target: [verdict.WrongAnswer]
  });
  const request = task();
  request.snapshot.judgeInfo.fileIo = { inputFilename: "p.in", outputFilename: "p.out" };
  request.snapshot.artifacts[artifactId] = artifact.toString("base64");
  request.snapshot.testData["checker.cpp"] = artifactId;
  assert.deepEqual(await runHack(request), { outcome: "Succeeded", verdict: verdict.WrongAnswer, output });
  assert.deepEqual(calls.compile, [
    { program: request.snapshot.validator, cppDefines: { FAIL_EXIT_CODE: "1" } },
    { program: request.snapshot.reference, cppDefines: undefined }
  ]);
  assert.deepEqual(
    calls.support.map(call => call.input),
    [request.input, request.input]
  );
  assert.ok(calls.support[0].options.stdinFile);
  assert.equal(calls.support[1].options.stdinFile, null);
  assert.equal(calls.target[0][2]["checker.cpp"], artifactId);
  assert.deepEqual(calls.target[0].slice(-2), [request.input, output]);
  assert.deepEqual(await fs.readFile(path.join(directory, artifactId)), artifact);
  assert.equal(calls.cleanup, 2);
  assert.deepEqual(calls.retained, [artifactId]);
  assert.equal(calls.released, 1);
});

test("uses standard I/O for the reference solution while the target keeps file I/O", async () => {
  const output = Buffer.from("answer\n");
  const { runHack, calls } = await loadWorker({
    support: [
      { status: sandboxStatus.OK, code: 0 },
      { status: sandboxStatus.OK, code: 0, output }
    ],
    target: [verdict.WrongAnswer]
  });
  const request = task();
  const fileIo = { inputFilename: "p.in", outputFilename: "p.out" };
  request.snapshot.judgeInfo.fileIo = fileIo;
  request.snapshot.referenceStandardIo = true;

  assert.deepEqual(await runHack(request), { outcome: "Succeeded", verdict: verdict.WrongAnswer, output });
  assert.deepEqual(calls.support.map(call => call.input), [request.input, request.input]);
  assert.ok(calls.support[1].options.stdinFile);
  assert.ok(calls.support[1].options.stdoutFile);
  assert.notEqual(path.basename(calls.support[1].options.stdinFile), "p.in");
  assert.notEqual(path.basename(calls.support[1].options.stdoutFile), "p.out");
  assert.deepEqual(calls.target[0][1].fileIo, fileIo);
  assert.deepEqual(calls.target[0].slice(-2), [request.input, output]);
});

test("C++ compilation passes validator defines and caches the binary separately", async () => {
  const directory = await fs.mkdtemp(path.join(fixtureRoot, "compile-"));
  const parameters = [];
  const native = {
    ensureDir: filename => fs.mkdir(filename, { recursive: true }),
    emptyDir: async () => {},
    copy: (source, destination) => fs.cp(source, destination, { recursive: true }),
    remove: filename => fs.rm(filename, { recursive: true, force: true }),
    calcSize: async filename => (await fs.stat(path.join(filename, "a.out"))).size
  };
  const { languageConfig } = await loadSource("languages/cpp.ts", {});
  const utils = await loadSource("utils.ts", { "./fsNative": native, "./config": {} });
  const { compile } = await loadSource("compile.ts", {
    "simple-sandbox": { SandboxStatus: sandboxStatus },
    winston: { verbose: () => {} },
    "./languages": () => languageConfig,
    "./utils": utils,
    "./omittableString": { readFileOmitted: async () => "" },
    "./sandbox": {
      SANDBOX_INSIDE_PATH_SOURCE: "/source",
      SANDBOX_INSIDE_PATH_BINARY: "/binary",
      CpuAffinityStrategy: { Compiler: "compiler" },
      runSandbox: async (_, config) => {
        parameters.push(config.parameters);
        await fs.writeFile(path.join(config.extraMounts[1].mappedPath.outside, "a.out"), "binary");
        return { status: sandboxStatus.OK, code: 0 };
      }
    },
    "./config": {
      __esModule: true,
      default: { binaryCacheStore: path.join(directory, "cache"), binaryCacheMaxSize: 1024 },
      serverSideConfig: { limit: { compilerMessage: 256 } }
    },
    "./taskQueue": { runTaskQueued: async callback => callback(await fs.mkdtemp(path.join(directory, "task-"))) },
    "./file": {},
    "./fsNative": native
  });
  const program = {
    language: "cpp",
    code: "int main() {}",
    compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" }
  };
  const ordinary = await compile(program);
  const validator = await compile(program, { FAIL_EXIT_CODE: "1" });
  const cachedValidator = await compile(program, { FAIL_EXIT_CODE: "1" });
  assert.notEqual(validator.compileTaskHash, ordinary.compileTaskHash);
  assert.equal(cachedValidator, validator);
  assert.deepEqual(
    parameters.map(args => args.filter(arg => arg?.startsWith("-DFAIL_EXIT_CODE"))),
    [[], ["-DFAIL_EXIT_CODE=1"]]
  );
  await Promise.all([ordinary.dereference(), validator.dereference(), cachedValidator.dereference()]);
});

test("validator in another language receives only its configured compile options", async () => {
  const { runHack, calls } = await loadWorker({ support: [{ status: sandboxStatus.OK, code: 1 }] });
  const request = task();
  request.snapshot.validator.language = "python";
  assert.deepEqual(await runHack(request), { outcome: "InvalidInput" });
  assert.deepEqual(calls.compile, [{ program: request.snapshot.validator, cppDefines: undefined }]);
});

test("uses the stored output on replay and confirms TLE with identical bytes", async () => {
  const { runHack, calls } = await loadWorker({
    target: [verdict.TimeLimitExceeded, verdict.TimeLimitExceeded]
  });
  const output = Buffer.alloc(0);
  assert.deepEqual(await runHack(task(output)), {
    outcome: "Succeeded",
    verdict: verdict.TimeLimitExceeded,
    output
  });
  assert.equal(calls.compile.length, 0);
  assert.equal(calls.target.length, 2);
  assert.deepEqual(calls.target[0], calls.target[1]);
});

for (const [label, target, outcome] of [
  ["accepted", [verdict.Accepted], "Failed"],
  ["partial credit", [verdict.PartiallyCorrect], "Failed"],
  ["a different failure during TLE confirmation", [verdict.TimeLimitExceeded, verdict.WrongAnswer], "Failed"],
  ["a checker failure", [verdict.JudgementFailed], "JudgeError"]
]) {
  test(`classifies ${label}`, async () => {
    const { runHack, calls } = await loadWorker({ target });
    assert.equal((await runHack(task(Buffer.from("answer")))).outcome, outcome);
    assert.equal(calls.target.length, target.length);
  });
}

test("validator exit code 1 rejects input before the reference program or target runs", async () => {
  const { runHack, calls } = await loadWorker({
    support: [
      { status: sandboxStatus.OK, code: 1 },
      { status: sandboxStatus.OK, code: 0, output: Buffer.from("answer") }
    ],
    target: [verdict.WrongAnswer]
  });
  const request = { ...task(), input: Buffer.from("888888888888888888888888 8") };
  assert.deepEqual(await runHack(request), { outcome: "InvalidInput" });
  assert.deepEqual(calls.compile, [{ program: request.snapshot.validator, cppDefines: { FAIL_EXIT_CODE: "1" } }]);
  assert.equal(calls.target.length, 0);
  assert.equal(calls.cleanup, 1);
});

for (const [label, support] of [
  ["unexpected validator exit code", [{ status: sandboxStatus.OK, code: 2 }]],
  ["validator terminated by signal 1", [{ status: sandboxStatus.RuntimeError, code: 1 }]],
  [
    "reference exit code 1 with output",
    [
      { status: sandboxStatus.OK, code: 0 },
      { status: sandboxStatus.OK, code: 1, output: Buffer.from("partial") }
    ]
  ],
  [
    "reference crash",
    [
      { status: sandboxStatus.OK, code: 0 },
      { status: sandboxStatus.RuntimeError, code: 1 }
    ]
  ],
  [
    "oversized output",
    [
      { status: sandboxStatus.OK, code: 0 },
      { status: sandboxStatus.OK, code: 0, output: Buffer.alloc(129) }
    ]
  ]
]) {
  test(`stops before judging the target on ${label}`, async () => {
    const { runHack, calls } = await loadWorker({ support, target: [verdict.WrongAnswer] });
    assert.deepEqual(await runHack(task()), { outcome: "JudgeError" });
    assert.equal(calls.target.length, 0);
    assert.equal(calls.cleanup, support.length);
  });
}

test("rejects corrupted artifacts and propagates cancellation", async () => {
  const { runHack, calls } = await loadWorker({ target: [new CanceledError()] });
  const request = task(Buffer.from("answer"));
  request.snapshot.artifacts["hack-bad"] = "eA==";
  assert.deepEqual(await runHack(request), { outcome: "JudgeError" });
  assert.equal(calls.target.length, 0);
  request.snapshot.artifacts = {};
  await assert.rejects(runHack(request), CanceledError);
});

test("RPC skips the queue for old servers and stops work when the lease is rejected", async () => {
  const { EventEmitter } = require("node:events");
  const socket = new EventEmitter();
  const calls = [];
  const intervals = new Set();
  const request = task(Buffer.from("answer"));
  let capabilities;
  let release;
  let nextTask = request;
  const work = new Promise(resolve => {
    release = resolve;
  });
  const log = () => {};
  const config = { serverUrl: "https://example.test", key: "fixture", rpcTimeout: 1000 };
  const { RPC } = await loadSource(
    "rpc.ts",
    {
      "socket.io-client": () => {
        queueMicrotask(() => socket.emit("ready", "fixture", {}, capabilities));
        return socket;
      },
      winston: { info: log, error: log },
      "./config": { __esModule: true, default: config, updateServerSideConfig: log },
      "./task": {},
      "./task/submission": { SubmissionProgressType: { Finished: "Finished" } },
      "./task/hack": {
        runHack: () => work
      },
      "./systemInfo": async () => ({}),
      "./error": { CanceledError }
    },
    {
      setInterval: fn => intervals.add(fn) && fn,
      clearInterval: fn => intervals.delete(fn)
    }
  );

  const oldRpc = new RPC();
  await oldRpc.connect();
  await oldRpc.startHackConsumer();
  await oldRpc.startExtraTestsConsumer();
  assert.equal(intervals.size, 0);

  socket.on("claimHack", (version, ack) => {
    assert.equal(version, 1);
    if (!nextTask) return ack(null);
    calls.push("claim");
    ack(nextTask);
    nextTask = null;
  });
  socket.on("heartbeatHack", (id, ack) => {
    assert.equal(id, request.taskId);
    calls.push("heartbeat");
    ack(false);
  });
  socket.on("finishHack", () => calls.push("finish"));

  capabilities = { hack: 1 };
  const rpc = new RPC();
  await rpc.connect();
  // Stop the consumer on its next claim after the cancelled task.
  const requestRpc = rpc.request.bind(rpc);
  const stop = new Error("stop fixture consumer");
  rpc.request = (event, payload) => {
    if (event === "claimHack" && !nextTask) return Promise.reject(stop);
    return requestRpc(event, payload);
  };
  const consumed = assert.rejects(rpc.startHackConsumer(), { message: stop.message });
  await new Promise(resolve => setImmediate(resolve));
  const [heartbeat] = intervals;
  assert.ok(heartbeat);
  assert.equal(rpc.isCanceled(request.taskId), false);
  await heartbeat();
  assert.equal(rpc.isCanceled(request.taskId), true);
  release({ outcome: "Failed", verdict: verdict.Accepted, output: request.referenceOutput });
  await consumed;
  assert.deepEqual(calls, ["claim", "heartbeat"]);
  assert.equal(intervals.size, 0);

  capabilities = { hack: 1, hackClaim: 2 };
  const updatedRpc = new RPC();
  await updatedRpc.connect();
  updatedRpc.request = (event, payload) => {
    assert.equal(event, "claimHack");
    assert.equal(payload, 2);
    return Promise.reject(stop);
  };
  await assert.rejects(updatedRpc.startHackConsumer(), { message: stop.message });
});

test("Extra Tests confirm TLE, stop after a failure, and retry judge faults", async () => {
  const { evaluateExtraTests } = await loadSource("task/submission/traditional/extraTests.ts", {
    "@/error": { CanceledError },
    "..": { SubmissionStatus: verdict }
  });
  const seen = [];
  const progress = [];
  const results = [verdict.JudgementFailed, verdict.TimeLimitExceeded, verdict.Accepted, verdict.WrongAnswer];
  assert.deepEqual(
    await evaluateExtraTests(
      [1, 2, 3],
      async id => {
        seen.push(id);
        return { status: results.shift(), time: seen.length };
      },
      (index, result) => progress.push([index, result])
    ),
    { failedCaseId: 2, verdict: verdict.WrongAnswer }
  );
  assert.deepEqual(seen, [1, 1, 1, 2]);
  assert.deepEqual(progress, [
    [0, "Running"],
    [0, { status: "Accepted", time: 3 }],
    [1, "Running"],
    [1, { status: "WrongAnswer", time: 4 }]
  ]);

  const ignoreProgress = () => {};
  let attempts = 0;
  assert.deepEqual(
    await evaluateExtraTests(
      [1],
      async () => {
        attempts++;
        return { status: verdict.TimeLimitExceeded };
      },
      ignoreProgress
    ),
    { failedCaseId: 1, verdict: verdict.TimeLimitExceeded }
  );
  assert.equal(attempts, 2);
  assert.equal(await evaluateExtraTests([], async () => assert.fail("no extra case expected"), ignoreProgress), null);
  await assert.rejects(
    evaluateExtraTests([1], async () => ({ status: verdict.JudgementFailed }), ignoreProgress),
    /checker failed/
  );
  await assert.rejects(
    evaluateExtraTests(
      [1],
      async () => {
        throw new CanceledError();
      },
      ignoreProgress
    ),
    CanceledError
  );
});

test("Traditional reuses its compilation and applies 97 only after ordinary AC", async () => {
  const workdir = await fs.mkdtemp(path.join(fixtureRoot, "extra-"));
  const previews = await loadSource("omittableString.ts", {});
  const { evaluateExtraTests } = await loadSource("task/submission/traditional/extraTests.ts", {
    "@/error": { CanceledError },
    "..": { SubmissionStatus: verdict }
  });
  let compileCalls = 0;
  let ordinaryCalls = 0;
  const inputs = [];
  let ordinaryStatus = verdict.Accepted;
  let correctOutput = false;
  const reports = [];
  const { runTask } = await loadSource("task/submission/traditional/index.ts", {
    "simple-sandbox": { SandboxStatus: sandboxStatus },
    "@/task/submission": { SubmissionStatus: verdict },
    "@/compile": {
      CompileResultSuccess,
      compile: async () => {
        compileCalls++;
        return new CompileResultSuccess();
      }
    },
    "@/sandbox": {
      CpuAffinityStrategy: { UserProgram: "program" },
      SANDBOX_INSIDE_PATH_BINARY: "/binary",
      SANDBOX_INSIDE_PATH_WORKING: "/working",
      runSandbox: async (_taskId, options) => {
        const working = options.extraMounts[1].mappedPath.outside;
        inputs.push(await fs.readFile(path.join(working, "case.in"), "utf8"));
        await fs.writeFile(path.join(working, "case.out"), correctOutput ? "correct\n" : "incorrect\n");
        await fs.writeFile(path.join(working, path.basename(options.stderrFile)), "stderr\n");
        return { status: sandboxStatus.OK, time: 1000000, memory: 128 * 1024 };
      }
    },
    "@/languages": () => ({ run: options => options }),
    "@/config": { serverSideConfig: { limit: { outputSize: 1024, dataDisplay: 4, stderrDisplay: 3 } } },
    "@/utils": {
      safelyJoinPath: (base, name) =>
        typeof base === "string"
          ? path.join(base, name)
          : { outside: path.join(base.outside, name), inside: path.join(base.inside, name) }
    },
    "@/omittableString": previews,
    "@/file": {},
    "@/error": { CanceledError },
    "@/checkers/builtin": {
      runBuiltinChecker: async (actual, expected) => ({
        score: (await fs.readFile(actual, "utf8")) === (await fs.readFile(expected, "utf8")) ? 100 : 0
      })
    },
    "@/checkers/custom": {},
    "@/fsNative": {
      ensureDirSync: directory => require("node:fs").mkdirSync(directory, { recursive: true }),
      ensureDir: directory => fs.mkdir(directory, { recursive: true }),
      calcSize: async () => 0
    },
    "@/taskQueue": { runTaskQueued: async job => job(await fs.mkdtemp(path.join(workdir, "work-"))) },
    "./judgeInfo": {},
    "./extraTests": { evaluateExtraTests },
    "../common": {
      getExtraSourceFiles: () => [],
      runCommonTask: async ({ task, onResult }) => {
        ordinaryCalls++;
        task.events.startedRunning(0, [100]);
        task.events.subtaskScoreUpdated(0, ordinaryStatus === verdict.Accepted ? 100 : 59);
        await onResult(ordinaryStatus, ordinaryStatus === verdict.Accepted ? 100 : 59);
      }
    }
  });
  const { default: onSubmission } = await loadSource("task/submission/index.ts", {
    "@/file": { ensureFiles: async () => {}, retainTestdata: async () => async () => {} },
    "@/error": { CanceledError },
    "./submissionFile": {},
    "./traditional": { runTask, validateJudgeInfo: async () => {} },
    "./interaction": {},
    "./submit-answer": {}
  });
  const plan = { version: "plan", baseRevision: "base", caseIds: [7, 8], reportTestcaseDetails: true };
  const task = {
    taskId: "test-extra",
    extraInfo: {
      problemType: "Traditional",
      judgeInfo: {
        timeLimit: 1000,
        memoryLimit: 128,
        checker: { type: "binary" },
        fileIo: { inputFilename: "case.in", outputFilename: "case.out" }
      },
      extraTests: plan,
      testData: {},
      submissionContent: { language: "cpp", code: "fixture" }
    },
    getExtraTest: async id => ({ input: Buffer.from(`${id}\n`), output: Buffer.from("correct\n") }),
    reportProgressRaw: progress => reports.push(JSON.parse(JSON.stringify(progress)))
  };

  await onSubmission(task);
  assert.equal(compileCalls, 1);
  assert.equal(ordinaryCalls, 1);
  assert.deepEqual(inputs, ["7\n"]);
  const running = reports.find(report => report.progressType === "Running" && report.extraTests);
  assert.deepEqual(running.extraTests.testcases, ["Running", "Waiting"]);
  assert.equal(running.subtasks[0].score, 100);
  const failed = reports.pop();
  assert.equal(failed.status, "PartiallyCorrect");
  assert.equal(failed.score, 97);
  assert.deepEqual(failed.extraTests, {
    version: "plan",
    baseRevision: "base",
    ordinaryScore: 100,
    ordinaryStatus: "Accepted",
    failedCaseId: 7,
    verdict: "WrongAnswer",
    testcases: ["WrongAnswer", "Skipped"],
    testcaseDetails: { 0: { caseId: 7, testcaseHash: "extra-test:7" } }
  });
  assert.deepEqual(failed.testcaseResult["extra-test:7"], {
    testcaseInfo: { timeLimit: 1000, memoryLimit: 128, inputFile: null, outputFile: null },
    status: "WrongAnswer",
    score: 0,
    time: 1,
    memory: 128,
    input: "7\n",
    output: { data: "corr", omittedLength: 4 },
    userOutput: { data: "inco", omittedLength: 6 },
    userError: { data: "std", omittedLength: 4 }
  });

  ordinaryStatus = verdict.WrongAnswer;
  await onSubmission(task);
  const ordinaryFailure = reports.pop();
  assert.equal(ordinaryFailure.status, "WrongAnswer");
  assert.equal(ordinaryFailure.score, 59);
  assert.equal(ordinaryFailure.extraTests.testcases, undefined);
  assert.deepEqual(inputs, ["7\n"], "ordinary failures skip the extra stage");

  plan.replayBase = true;
  correctOutput = true;
  await onSubmission(task);
  const passed = reports.pop();
  assert.equal(passed.status, "Accepted");
  assert.equal(passed.score, 100);
  assert.deepEqual(passed.extraTests.testcases, ["Accepted", "Accepted"]);
  assert.deepEqual(Object.keys(passed.testcaseResult), ["extra-test:7", "extra-test:8"]);
  assert.equal(passed.subtasks, undefined);

  plan.reportTestcaseDetails = false;
  await onSubmission(task);
  const legacy = reports.pop();
  assert.deepEqual(legacy.extraTests.testcases, ["Accepted", "Accepted"]);
  assert.equal(legacy.extraTests.testcaseDetails, undefined);
  assert.equal(legacy.testcaseResult, undefined);

  plan.caseIds = [];
  await onSubmission(task);
  const restored = reports.pop();
  assert.equal(restored.status, "Accepted");
  assert.equal(restored.score, 100);
  assert.equal(restored.extraTests.testcases, undefined);
  assert.equal(ordinaryCalls, 2, "a known ordinary result can be reused for restoration");
});

test("extra test preview reads accept regular files and omit symbolic links", async () => {
  const { readFileOmitted } = await loadSource("omittableString.ts", {});
  const directory = await fs.mkdtemp(path.join(fixtureRoot, "extra-preview-"));
  const file = path.join(directory, "output");
  const link = path.join(directory, "symbolic-link");
  await fs.writeFile(file, "content");
  await fs.symlink(file, link);
  assert.deepEqual(await readFileOmitted(file, 4, true), { data: "cont", omittedLength: 3 });
  assert.equal(await readFileOmitted(link, 4, true), "");
});

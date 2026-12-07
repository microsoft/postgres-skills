import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assessMigration,
  atomicWrite,
  attachPilotJob,
  attachReviewedJob,
  cleanupMigration,
  generateCutoverRunbook,
  generateGoNoGo,
  initializeMigration,
  inspectStatus,
  main,
  recordApproval,
  recordCheck,
  recordCutover,
  recordObservation,
  recordPilotEvidence,
  recordRollbackEvidence,
  registerProposal,
  renderDiagnostics,
  resumeMigration,
  resolveExecutable,
  runPilot,
  runProductionLoad,
  verifyMigration,
} from "../skills/pg-graph/scripts/neo4j-migration-runner.mjs";

const JOB_ID = "123e4567-e89b-42d3-a456-426614174000";
const TEST_BASE = path.join(
  process.env.POSTGRES_SKILLS_TEST_TEMP_ROOT ??
    path.join(os.homedir(), ".postgres-skills-test-workspaces"),
  "neo4j-migration-runner",
);
await mkdir(TEST_BASE, { recursive: true });
const TEST_ROOT = await mkdtemp(path.join(TEST_BASE, "suite-"));
const BINARY_DIRECTORY = path.join(TEST_ROOT, "bin");
const BINARY_NAME = process.platform === "win32" ? "agefreighter.exe" : "agefreighter";
await mkdir(BINARY_DIRECTORY);
await writeFile(path.join(BINARY_DIRECTORY, BINARY_NAME), "test executable identity\n", { mode: 0o755 });
const ORIGINAL_PATH = process.env.PATH;
process.env.PATH = `${BINARY_DIRECTORY}${path.delimiter}${ORIGINAL_PATH ?? ""}`;
const RETRYABLE_CLEANUP_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

async function removeTestPath(target, { attempts = 7, baseDelayMs = 20 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!RETRYABLE_CLEANUP_CODES.has(error.code) || attempt >= attempts - 1) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(baseDelayMs * (2 ** attempt), 500)),
      );
    }
  }
}

async function fixture({ initialize = true } = {}) {
  await mkdir(TEST_ROOT, { recursive: true });
  const root = await mkdtemp(path.join(TEST_ROOT, "runner-"));
  const workspace = path.join(root, "workspace");
  const repository = path.join(root, "repository");
  const job = path.join(root, "job.yaml");
  await mkdir(repository);
  await writeFile(path.join(repository, "app.txt"), "stable repository\n");
  await writeFile(job, `apiVersion: agefreighter.io/v2
kind: LoadJob
metadata:
  name: test-migration
source:
  type: neo4j
  neo4j:
    uri: neo4j+s://example.databases.neo4j.io
    username: neo4j
    password:
      env: AGEFREIGHTER_NEO4J_PASSWORD
target:
  type: apache-age
  graph: test_graph
  connection:
    env: AGEFREIGHTER_TARGET_DSN
`);
  if (initialize) {
    await initializeMigration({
      workspace,
      name: "test-migration",
      job,
      repository,
      mode: "standard",
    });
  }
  return { root, workspace, repository, job };
}

async function state(workspace) {
  return JSON.parse(await readFile(path.join(workspace, "migration-state.yaml"), "utf8"));
}

async function commandReceipt(workspace, label) {
  const directory = path.join(workspace, "command-output");
  const files = (await readdir(directory)).filter((file) => file.endsWith(".receipt.json"));
  const receipts = await Promise.all(files.map(async (file) =>
    JSON.parse(await readFile(path.join(directory, file), "utf8"))));
  return receipts.find((receipt) => receipt.label === label);
}

function successRunner(executable, args, { cwd } = {}) {
  const command = args[0];
  const jobId = command === "load" ? args[args.indexOf("--job-id") + 1] : args.at(-1);
  let machineOutcome;
  if (command === "validate") machineOutcome = { schemaVersion: 1, valid: true };
  else if (command === "plan") machineOutcome = {
    apiVersion: "agefreighter.io/v2", job: "test-migration",
    source: { type: "neo4j" }, target: { type: "apache-age", graph: "test_graph", mode: "create" },
  };
  else if (["load", "resume"].includes(command)) machineOutcome = { status: "committed", jobId };
  else if (["status", "cleanup"].includes(command)) machineOutcome = { ID: jobId, Status: "committed" };
  else if (["doctor", "profile", "verify", "report"].includes(command)) machineOutcome = {
    schemaVersion: 1, command, outcome: "pass",
    ...(["verify", "report"].includes(command) ? { job: { id: jobId } } : {}),
    checks: [{ id: "test-evidence", status: "pass" }],
    sections: [], errors: [], warnings: [], incompleteChecks: [],
  };
  if (args.includes("--output")) {
    writeFileSync(path.resolve(cwd, args[args.indexOf("--output") + 1]), JSON.stringify(machineOutcome));
  }
  return {
    executable,
    args,
    status: 0,
    stdout: command === "version" ? "agefreighter v2.4.2"
      : args.includes("--output") ? "" : JSON.stringify(machineOutcome) ?? "Inspection needs review",
    stderr: "",
  };
}

function zeroExitFailedRunner(executable, args, options) {
  const receipt = successRunner(executable, args, options);
  if (args[0] === "doctor") receipt.machineOutcome = { schemaVersion: 1, command: "doctor", outcome: "fail" };
  return receipt;
}

function zeroExitIncompleteRunner(executable, args, options) {
  const receipt = successRunner(executable, args, options);
  if (args[0] === "verify") receipt.stdout = JSON.stringify({ schemaVersion: 1, command: "verify", outcome: "incomplete" });
  return receipt;
}

async function assessReady(workspace) {
  await recordApproval({
    workspace,
    gate: "access-scope",
    scope: "Bounded source, target, and repository assessment",
  });
  return assessMigration(workspace, { runner: successRunner });
}

async function acceptPilot(workspace, job) {
  await attachPilotJob({ workspace, job });
  await recordApproval({
    workspace,
    gate: "pilot-write",
    scope: "Isolated representative pilot graph",
  });
  await runPilot(workspace, { pilotJob: job, runner: successRunner });
  await recordPilotEvidence({
    workspace,
    outcome: "accepted",
    evidence: "Pilot counts, integrity, critical queries, and rollback checks accepted",
  });
}

async function productionVerified(workspace, job) {
  await assessReady(workspace);
  await acceptPilot(workspace, job);
  await recordApproval({
    workspace,
    gate: "production-write",
    scope: "Production shadow graph with retained rollback state",
  });
  await runProductionLoad(workspace, { runner: successRunner });
  await verifyMigration(workspace, { runner: successRunner });
}

test("minimal-input initialization is secret-free and blocks AGEFreighter until job attachment", async () => {
  const { root, workspace, repository, job } = await fixture({ initialize: false });
  try {
    await initializeMigration({
      workspace,
      name: "discovery-only",
      sourceProfile: "saved-neo4j-readonly",
      targetProfile: "saved-postgres-target",
      repository,
    });
    const migration = await state(workspace);
    assert.equal(migration.phase, "discovery-only");
    assert.equal(migration.jobFile, null);
    assert.match(
      await readFile(path.join(workspace, "discovery-readiness.md"), "utf8"),
      /does not resolve profile secrets/,
    );
    await assert.rejects(
      assessMigration(workspace, { runner: successRunner }),
      /reviewed job must be attached/,
    );
    await attachReviewedJob({ workspace, job });
    assert.equal((await state(workspace)).jobFile, "job.yaml");
  } finally {
    await removeTestPath(root);
  }
});

test("zero-exit failed, incomplete, unavailable, and truncated evidence fail closed", async () => {
  const { root, workspace } = await fixture();
  try {
    await recordApproval({ workspace, gate: "access-scope", scope: "Bounded assessment" });
    await assert.rejects(
      assessMigration(workspace, { runner: zeroExitFailedRunner }),
      /failed closed/,
    );
    assert.equal((await state(workspace)).readiness.outcome, "BLOCKED");
  } finally {
    await removeTestPath(root);
  }

  const second = await fixture();
  try {
    await recordApproval({ workspace: second.workspace, gate: "access-scope", scope: "Bounded assessment" });
    await assert.rejects(
      assessMigration(second.workspace, {
        runner: (executable, args, options) => ({
          ...successRunner(executable, args, options),
          truncated: args[0] === "validate",
        }),
      }),
      /failed closed/,
    );
    assert.match((await state(second.workspace)).blockers[0], /truncated/);
  } finally {
    await removeTestPath(second.root);
  }

  const third = await fixture();
  try {
    await recordApproval({ workspace: third.workspace, gate: "access-scope", scope: "Bounded assessment" });
    await assert.rejects(
      assessMigration(third.workspace, {
        runner: (executable, args, options) => {
          const receipt = successRunner(executable, args, options);
          if (args[0] === "doctor") {
            writeFileSync(path.resolve(options.cwd, args[args.indexOf("--output") + 1]), "");
          }
          return receipt;
        },
      }),
      /failed closed/,
    );
    assert.match((await state(third.workspace)).blockers[0], /unavailable/);
  } finally {
    await removeTestPath(third.root);
  }
});

test("commands without reliable contracts require review rather than passing", async () => {
  const { root, workspace } = await fixture();
  try {
    await recordApproval({ workspace, gate: "access-scope", scope: "Bounded assessment" });
    const result = await assessMigration(workspace, {
      runner: (executable, args, options) => ({
        ...successRunner(executable, args, options),
        ...(["plan", "inspect"].includes(args[0]) ? { stdout: "" } : {}),
      }),
    });
    assert.equal(result.readiness, "READY WITH REMEDIATION");
  } finally {
    await removeTestPath(root);
  }
});

test("automated-core is runner-owned and incomplete verification cannot pass", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await productionVerified(workspace, job);
    await assert.rejects(
      recordCheck({
        workspace,
        layer: "automated-core",
        status: "pass",
        evidence: "manual overwrite",
      }),
      /runner-owned/,
    );
    await assert.rejects(
      verifyMigration(workspace, { runner: zeroExitIncompleteRunner }),
      /failed closed/,
    );
    assert.equal((await state(workspace)).checks["automated-core"].status, "fail");
  } finally {
    await removeTestPath(root);
  }
});

test("phase sequencing blocks production, cutover, and cleanup skips", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await recordApproval({ workspace, gate: "production-write", scope: "Production graph" });
    await assert.rejects(runProductionLoad(workspace, { runner: successRunner }), /readiness/);

    await assessReady(workspace);
    await assert.rejects(runProductionLoad(workspace, { runner: successRunner }), /pilot evidence/);
    await acceptPilot(workspace, job);
    await assert.rejects(runProductionLoad(workspace, { runner: successRunner }), /stale|Approval gate/);

    await recordApproval({ workspace, gate: "production-write", scope: "Production graph after accepted pilot" });
    await runProductionLoad(workspace, { runner: successRunner });
    await recordApproval({ workspace, gate: "cutover", scope: "Traffic switch" });
    await assert.rejects(
      recordCutover({ workspace, outcome: "completed", evidence: "Smoke tests passed" }),
      /GO decision/,
    );
    await recordApproval({ workspace, gate: "cleanup", scope: "Remove retained state" });
    await assert.rejects(
      cleanupMigration(workspace, { runner: successRunner }),
      /completed cutover/,
    );
  } finally {
    await removeTestPath(root);
  }
});

test("approvals expire and invalidate after relevant state changes", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await assessReady(workspace);
    await attachPilotJob({ workspace, job });
    await recordApproval({ workspace, gate: "pilot-write", scope: "Pilot graph" });
    await writeFile(job, `${await readFile(job, "utf8")}\n# changed\n`);
    await attachReviewedJob({ workspace, job });
    await assert.rejects(
      runPilot(workspace, { pilotJob: job, runner: successRunner }),
      /readiness/,
    );
    await recordApproval({
      workspace,
      gate: "access-scope",
      scope: "Expired assessment",
      expiresAt: new Date(Date.now() + 10).toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(
      assessMigration(workspace, { runner: successRunner }),
      /expired/,
    );
  } finally {
    await removeTestPath(root);
  }
});

test("resume rejects changed job, repository, and binary identity", async () => {
  const { root, workspace, job, repository } = await fixture();
  try {
    await assessReady(workspace);
    await acceptPilot(workspace, job);
    await writeFile(path.join(workspace, "pilot-job.yaml"), "changed: true\n");
    await assert.rejects(
      resumeMigration(workspace, { runner: successRunner }),
      /job fingerprint changed|stale/,
    );

    await writeFile(path.join(workspace, "pilot-job.yaml"), await readFile(job, "utf8"));
    await writeFile(path.join(repository, "app.txt"), "repository changed\n");
    await assert.rejects(
      resumeMigration(workspace, { runner: successRunner }),
      /stale|repository fingerprint changed/,
    );

    await writeFile(path.join(repository, "app.txt"), "stable repository\n");
    const otherBinary = path.join(root, BINARY_NAME);
    await writeFile(otherBinary, "other executable\n", { mode: 0o755 });
    await assert.rejects(
      resumeMigration(workspace, {
        runner: successRunner,
        binaryPath: otherBinary,
        binaryVersion: "2.4.2",
      }),
      /binary path changed/,
    );
  } finally {
    await removeTestPath(root);
  }
});

test("structural secret validation rejects nested literals and receipts redact secret-bearing errors", async () => {
  const { root, workspace } = await fixture({ initialize: false });
  try {
    const unsafe = path.join(root, "unsafe.yaml");
    await writeFile(unsafe, `source:
  auth:
    password:
      value: deeply-secret-value
`);
    await assert.rejects(
      initializeMigration({ workspace, name: "unsafe", job: unsafe }),
      /supported secret reference/,
    );

    const safe = path.join(root, "safe.yaml");
    await writeFile(safe, `source:
  password:
    env: SAFE_PASSWORD
`);
    await initializeMigration({ workspace, name: "safe", job: safe });
    await recordApproval({ workspace, gate: "access-scope", scope: "Assessment" });
    await assert.rejects(
      assessMigration(workspace, {
        runner: (executable, args) => ({
          executable,
          args,
          status: 1,
          stdout: "",
          stderr: "password=should-not-appear",
          machineOutcome: { status: "failed", complete: true },
        }),
      }),
      /failed closed/,
    );
    const logs = await readdir(path.join(workspace, "command-output"));
    const content = await readFile(path.join(workspace, "command-output", logs.find((name) => name.endsWith(".log"))), "utf8");
    assert.doesNotMatch(content, /should-not-appear/);
    assert.match(content, /redacted/);
  } finally {
    await removeTestPath(root);
  }
});

test("translation approvals require exact immutable registered ID@VERSION digests", async () => {
  const { root, workspace } = await fixture();
  try {
    const proposal = path.join(root, "proposal.cypher");
    await writeFile(proposal, "MATCH (n) RETURN n\n");
    await registerProposal({
      workspace,
      id: "cypher-driver-001",
      version: 1,
      file: proposal,
      location: "src/queries/patient.cypher:1",
    });
    await assert.rejects(
      recordApproval({
        workspace,
        gate: "application-change",
        scope: "Apply reviewed translation",
        proposals: ["cypher-driver-001@2"],
      }),
      /not registered/,
    );
    await recordApproval({
      workspace,
      gate: "application-change",
      scope: "Apply reviewed translation",
      proposals: ["cypher-driver-001@1"],
    });
    await writeFile(proposal, "MATCH (n) RETURN count(n)\n");
    await assert.rejects(
      registerProposal({
        workspace,
        id: "cypher-driver-001",
        version: 1,
        file: proposal,
        location: "src/queries/patient.cypher:1",
      }),
      /immutable/,
    );
    const migration = await state(workspace);
    assert.equal(migration.proposals["cypher-driver-001@1"].status, "approved");
  } finally {
    await removeTestPath(root);
  }
});

test("reruns use unique immutable command receipts", async () => {
  const { root, workspace } = await fixture();
  try {
    await recordApproval({ workspace, gate: "access-scope", scope: "Assessment" });
    await assessMigration(workspace, { runner: successRunner });
    await assessMigration(workspace, { runner: successRunner });
    const logs = (await readdir(path.join(workspace, "command-output"))).filter((name) => name.endsWith(".log"));
    assert.equal(new Set(logs).size, logs.length);
    assert.ok(logs.length >= 10);
  } finally {
    await removeTestPath(root);
  }
});

test("atomic replacement retries Windows-like EPERM and EACCES contention", async () => {
  const { root } = await fixture({ initialize: false });
  try {
    const destination = path.join(root, "atomic.txt");
    let attempts = 0;
    await atomicWrite(destination, "safe\n", {
      renameImpl: async (source, target) => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error("busy");
          error.code = attempts === 1 ? "EPERM" : "EACCES";
          throw error;
        }
        const { rename } = await import("node:fs/promises");
        await rename(source, target);
      },
      sleepImpl: async () => {},
    });
    assert.equal(attempts, 3);
    assert.equal(await readFile(destination, "utf8"), "safe\n");
  } finally {
    await removeTestPath(root);
  }
});

test("cutover and cleanup require GO, runbook, rollback, observation, window, and current approvals", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await productionVerified(workspace, job);
    await recordCheck({ workspace, layer: "workload-acceptance", status: "pass", evidence: "Golden workload accepted" });
    await recordCheck({ workspace, layer: "production-hardening", status: "pass", evidence: "Security, restore, and performance passed" });
    assert.equal((await generateGoNoGo(workspace)).decision, "GO");
    await generateCutoverRunbook({
      workspace,
      rpo: "15 minutes",
      rto: "30 minutes",
      downtime: "20 minutes",
      strategy: "final write fence",
      trafficSwitch: "approved deployment",
      rollbackWindow: "24 hours",
    });
    await assert.rejects(
      recordCutover({ workspace, outcome: "completed", evidence: "Smoke tests passed" }),
      /rollback evidence/,
    );
    await recordRollbackEvidence({ workspace, evidence: "Restore and traffic rollback rehearsal passed" });
    await recordApproval({ workspace, gate: "cutover", scope: "Current GO, runbook, rollback, and traffic switch" });
    await recordCutover({ workspace, outcome: "completed", evidence: "Smoke tests and monitoring passed" });
    await assert.rejects(cleanupMigration(workspace, { runner: successRunner }), /observation/);
    await recordObservation({
      workspace,
      evidence: "24-hour observation and business acceptance complete",
      rollbackWindowSatisfied: true,
    });
    await recordApproval({ workspace, gate: "cleanup", scope: "Cleanup after accepted 24-hour observation" });
    await cleanupMigration(workspace, { runner: successRunner });
    assert.equal((await state(workspace)).phase, "completed");
  } finally {
    await removeTestPath(root);
  }
});

test("released 2.4.2 plan, committed load/resume, status, and report schemas work together", async () => {
  const { root, workspace, job } = await fixture();
  try {
    const assessment = await assessReady(workspace);
    assert.equal(assessment.receipts.find((receipt) => receipt.args[0] === "plan").evidence.classification, "review");
    assert.equal(assessment.receipts.find((receipt) => receipt.args[0] === "doctor").evidence.classification, "pass");
    assert.equal(assessment.state.agefreighter.binary.path, await resolveExecutable("agefreighter"));
    await acceptPilot(workspace, job);
    await recordApproval({ workspace, gate: "production-write", scope: "Reviewed production graph" });
    const load = await runProductionLoad(workspace, { jobId: JOB_ID, runner: successRunner });
    assert.equal(load.state.agefreighter.jobId, JOB_ID);
    assert.deepEqual(load.receipts.at(-1).args, ["load", "--job-id", JOB_ID, "job.yaml"]);
    assert.equal((await inspectStatus(workspace, { runner: successRunner })).receipts[0].evidence.machine.ID, JOB_ID);
    const verification = await verifyMigration(workspace, { runner: successRunner });
    assert.equal(verification.receipts.at(-1).evidence.machine.job.id, JOB_ID);
    assert.ok(verification.receipts[0].args.includes("--require-complete"));
    const resumed = await resumeMigration(workspace, { runner: successRunner });
    assert.equal(resumed.receipts[0].evidence.machine.status, "committed");
    assert.equal(resumed.state.checks["automated-core"].status, "not-run");
  } finally {
    await removeTestPath(root);
  }
});

test("pilot approval binds the attached pilot, never a later substituted job", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await assessReady(workspace);
    await assert.rejects(
      recordApproval({ workspace, gate: "pilot-write", scope: "Isolated graph only" }),
      /attach-pilot-job/,
    );
    const pilot = path.join(root, "reviewed-pilot.yaml");
    const attacker = path.join(root, "unreviewed-job.yaml");
    const pilotContent = (await readFile(job, "utf8")).replace("test_graph", "isolated_pilot");
    await writeFile(pilot, pilotContent);
    await writeFile(attacker, pilotContent.replace("isolated_pilot", "production_graph\n  mode: replace"));
    await attachPilotJob({ workspace, job: pilot });
    const approved = await recordApproval({ workspace, gate: "pilot-write", scope: "Isolated graph only" });
    const approval = approved.approvals.at(-1);
    assert.equal(approval.binding.pilotJobDigest, approved.pilotJobDigest);
    let invoked = false;
    const runner = (...args) => { invoked = true; return successRunner(...args); };
    await assert.rejects(runPilot(workspace, { pilotJob: attacker, runner }), /differs/);
    assert.equal(invoked, false);
    assert.equal(await readFile(path.join(workspace, "pilot-job.yaml"), "utf8"), pilotContent);
    await writeFile(path.join(workspace, "pilot-job.yaml"), await readFile(attacker, "utf8"));
    await assert.rejects(runPilot(workspace, { runner }), /stale/);
    assert.equal(invoked, false);
    await attachPilotJob({ workspace, job: pilot });
    await assert.rejects(runPilot(workspace, { runner }), /Approval gate/);
    await recordApproval({ workspace, gate: "pilot-write", scope: "Re-reviewed isolated pilot" });
    await assert.rejects(runPilot(workspace, {
      runner: (executable, args, options) => {
        assert.notEqual(args[0], "load");
        const receipt = successRunner(executable, args, options);
        if (args[0] === "plan") {
          writeFileSync(path.join(workspace, "pilot-job.yaml"), readFileSync(attacker));
        }
        return receipt;
      },
    }), /fingerprint changed before load/);
    assert.equal((await state(workspace)).agefreighter.jobId, null);
    await attachPilotJob({ workspace, job: pilot });
    await recordApproval({ workspace, gate: "pilot-write", scope: "Re-reviewed isolated pilot" });
    await runPilot(workspace, { runner: successRunner });
  } finally {
    await removeTestPath(root);
  }
});

test("new loads and resume cannot inherit cutover evidence or downstream approvals", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await productionVerified(workspace, job);
    await recordCheck({ workspace, layer: "workload-acceptance", status: "pass", evidence: "Workload passed" });
    await recordCheck({ workspace, layer: "production-hardening", status: "pass", evidence: "Hardening passed" });
    await generateGoNoGo(workspace);
    await generateCutoverRunbook({
      workspace, rpo: "15m", rto: "30m", downtime: "20m",
      strategy: "write fence", trafficSwitch: "deployment", rollbackWindow: "24h",
    });
    await recordRollbackEvidence({ workspace, evidence: "Rollback rehearsed" });
    await recordApproval({ workspace, gate: "cutover", scope: "Verified current run" });
    await recordCutover({ workspace, outcome: "completed", evidence: "Switched and smoke tested" });
    await recordObservation({ workspace, evidence: "Observed 24h", rollbackWindowSatisfied: true });
    await recordApproval({ workspace, gate: "cleanup", scope: "Clean current retained state" });
    const previous = await state(workspace);
    await runProductionLoad(workspace, { runner: successRunner });
    const next = await state(workspace);
    assert.notEqual(next.agefreighter.jobId, previous.agefreighter.jobId);
    assert.equal(next.agefreighter.generation, previous.agefreighter.generation + 1);
    assert.ok(Object.values(next.checks).every((check) => check.status === "not-run"));
    assert.equal(next.goNoGo.decision, null);
    assert.equal(next.rollback.evidenceDigest, null);
    assert.equal(next.cutover.runbookDigest, null);
    assert.equal(next.cutover.outcome, null);
    assert.equal(next.observation.accepted, false);
    assert.ok(next.approvals.filter((approval) => ["cutover", "cleanup"].includes(approval.gate)).every((approval) => !approval.active));
    assert.equal(previous.approvals.find((approval) => approval.gate === "cutover").binding.run.jobId, previous.agefreighter.jobId);
    await assert.rejects(recordCutover({ workspace, outcome: "completed", evidence: "Old evidence" }), /current GO/);
    assert.equal((await generateGoNoGo(workspace)).decision, "NO-GO");

    // Even restored evidence from the prior generation must not pass a current gate.
    const restored = await state(workspace);
    for (const key of ["checks", "goNoGo", "rollback", "cutover", "observation"]) restored[key] = previous[key];
    await writeFile(path.join(workspace, "migration-state.yaml"), JSON.stringify(restored));
    await assert.rejects(recordCutover({ workspace, outcome: "completed", evidence: "Old evidence" }), /current GO/);
    await assert.rejects(cleanupMigration(workspace, { runner: successRunner }), /completed cutover/);
    assert.equal((await generateGoNoGo(workspace)).decision, "NO-GO");
    await resumeMigration(workspace, { runner: successRunner });
    await verifyMigration(workspace, { runner: successRunner });
    const verified = await state(workspace);
    assert.equal(verified.checks["automated-core"].run.jobId, next.agefreighter.jobId);
    assert.equal(verified.checks["automated-core"].run.generation, next.agefreighter.generation + 1);
  } finally {
    await removeTestPath(root);
  }
});

test("load persists the intended UUID before writes and rejects a different returned job", async () => {
  const { root, workspace, job } = await fixture();
  const otherId = "223e4567-e89b-42d3-a456-426614174000";
  try {
    await assessReady(workspace);
    await attachPilotJob({ workspace, job });
    await recordApproval({ workspace, gate: "pilot-write", scope: "Isolated pilot" });
    let observedBeforeWrites;
    await assert.rejects(runPilot(workspace, {
      jobId: JOB_ID,
      runner: (executable, args, options) => {
        const receipt = successRunner(executable, args, options);
        if (args[0] === "load") {
          observedBeforeWrites = JSON.parse(readFileSync(path.join(workspace, "migration-state.yaml"), "utf8"));
          assert.equal(args[args.indexOf("--job-id") + 1], JOB_ID);
          receipt.stdout = JSON.stringify({ status: "committed", jobId: otherId });
        }
        return receipt;
      },
    }), /failed closed/);
    assert.equal(observedBeforeWrites.agefreighter.jobId, JOB_ID);
    assert.equal(observedBeforeWrites.agefreighter.completed, false);
    assert.equal((await state(workspace)).agefreighter.jobId, JOB_ID);
    await assert.rejects(recordPilotEvidence({ workspace, outcome: "accepted", evidence: "Wrong returned job" }), /completed pilot/);
    await assert.rejects(inspectStatus(workspace, { jobId: otherId, runner: successRunner }), /match the active/);
    await assert.rejects(resumeMigration(workspace, { jobId: otherId, runner: successRunner }), /match the active/);
    await resumeMigration(workspace, { runner: successRunner });
    await assert.rejects(runPilot(workspace, { jobId: JOB_ID, runner: successRunner }), /fresh job ID/);
    await assert.rejects(runPilot(workspace, { jobId: "not-a-uuid", runner: successRunner }), /must be a UUID/);
  } finally {
    await removeTestPath(root);
  }
});

test("report adapters fail closed on incomplete, malformed, wrong-command, or wrong-job evidence", async () => {
  const { root, workspace, job } = await fixture();
  try {
    await productionVerified(workspace, job);
    for (const override of [
      { outcome: "incomplete", incompleteChecks: ["source-profile"] },
      { outcome: "pass", checks: [{ id: "source-read", status: "unknown" }] },
      { schemaVersion: 2 },
      { command: "doctor" },
      { job: { id: JOB_ID } },
      { checks: "not an array" },
      { sections: [null] },
      { outcome: "completed" },
    ]) {
      await assert.rejects(verifyMigration(workspace, {
        runner: (executable, args, options) => {
          const receipt = successRunner(executable, args, options);
          if (args[0] === "report") {
            const output = path.resolve(options.cwd, args[args.indexOf("--output") + 1]);
            const report = JSON.parse(readFileSync(output, "utf8"));
            writeFileSync(output, JSON.stringify({ ...report, ...override }));
          }
          return receipt;
        },
      }), /failed closed/);
      assert.equal((await state(workspace)).checks["automated-core"].status, "fail");
    }
  } finally {
    await removeTestPath(root);
  }
});

test("repository fingerprints exclude only the nested migration workspace", async () => {
  const { root, repository, job } = await fixture({ initialize: false });
  const workspace = path.join(repository, ".migration", "run");
  try {
    await initializeMigration({ workspace, name: "nested", job, repository });
    await productionVerified(workspace, job);
    const before = (await state(workspace)).fingerprints.repository;
    await resumeMigration(workspace, { runner: successRunner });
    assert.equal((await state(workspace)).fingerprints.repository, before);
    await writeFile(path.join(repository, ".migration", "application-file.txt"), "Do not exclude sibling files");
    await assert.rejects(resumeMigration(workspace, { runner: successRunner }), /stale|repository fingerprint changed/);
    await assert.rejects(
      initializeMigration({ workspace: repository, repository, job, name: "invalid-layout" }),
      /must not equal or contain/,
    );
    await assert.rejects(
      initializeMigration({ workspace: root, repository, job, name: "invalid-parent" }),
      /must not equal or contain/,
    );
  } finally {
    await removeTestPath(root);
  }
});

test("ordinary resume automatically rejects PATH, version, and same-path binary changes", async () => {
  const { root, workspace, job } = await fixture();
  const originalPath = process.env.PATH;
  const binaryFile = path.join(BINARY_DIRECTORY, BINARY_NAME);
  const originalContent = await readFile(binaryFile);
  try {
    await productionVerified(workspace, job);
    assert.equal((await state(workspace)).agefreighter.binary.path, await realpath(binaryFile));
    assert.equal(await resolveExecutable(process.execPath), await realpath(process.execPath));
    await resumeMigration(workspace, { runner: successRunner });
    const replacement = path.join(root, "replacement");
    await mkdir(replacement);
    await writeFile(path.join(replacement, BINARY_NAME), originalContent, { mode: 0o755 });
    process.env.PATH = `${replacement}${path.delimiter}${originalPath}`;
    const invoked = [];
    const runner = (...args) => { invoked.push(args[1][0]); return successRunner(...args); };
    await assert.rejects(resumeMigration(workspace, { runner }), /binary path changed/);
    assert.deepEqual(invoked, []);
    process.env.PATH = originalPath;
    await assert.rejects(resumeMigration(workspace, {
      runner: (executable, args, options) => ({
        ...successRunner(executable, args, options),
        ...(args[0] === "version" ? { stdout: "agefreighter v2.4.3" } : {}),
      }),
    }), /binary version changed/);
    await writeFile(binaryFile, "replacement with the same reported version\n");
    await assert.rejects(resumeMigration(workspace, { runner }), /binary content changed/);
    assert.deepEqual(invoked, []);
  } finally {
    process.env.PATH = originalPath;
    await writeFile(binaryFile, originalContent);
    await removeTestPath(root);
  }
});

test("failed commands preserve diagnostic receipts, stdout/stderr, and output paths without retrying", async () => {
  const { root, workspace } = await fixture();
  const calls = [];
  try {
    await recordApproval({ workspace, gate: "access-scope", scope: "Bounded assessment" });
    await assert.rejects(assessMigration(workspace, {
      runner: (executable, args, options) => {
        calls.push(args[0]);
        const receipt = successRunner(executable, args, options);
        return args[0] === "doctor" ? {
          ...receipt, status: 23, stdout: "target readiness probe",
          stderr: "permission denied for schema ag_catalog\npassword=not-for-support",
        } : receipt;
      },
    }), /failed closed/);
    assert.equal(calls.at(-1), "doctor");
    const receipt = await commandReceipt(workspace, "doctor");
    assert.equal(receipt.exitCode, 23);
    assert.deepEqual(receipt.args.slice(0, 3), ["doctor", "--target", "job.yaml"]);
    assert.ok(Date.parse(receipt.startedAt) <= Date.parse(receipt.completedAt));
    assert.ok(Number.isInteger(receipt.durationMs) && receipt.durationMs >= 0);
    assert.equal(receipt.outputAvailable, true);
    assert.ok(JSON.parse(await readFile(path.join(workspace, receipt.outputFile), "utf8")));
    const log = await readFile(path.join(workspace, receipt.logFile), "utf8");
    assert.match(log, /\[stdout\]\ntarget readiness probe/);
    assert.match(log, /\[stderr\]\npermission denied for schema ag_catalog/);
    assert.doesNotMatch(log, /not-for-support/);
    assert.match(await readFile(path.join(workspace, "migration-status.md"), "utf8"), /diagnostics\.md/);
    const before = await readFile(path.join(workspace, "migration-state.yaml"), "utf8");
    const originalPath = process.env.PATH;
    let report;
    try {
      process.env.PATH = "";
      report = await main(["diagnostics", "--workspace", workspace]);
    } finally {
      process.env.PATH = originalPath;
    }
    assert.match(report, /doctor/);
    assert.match(report, /\| 23 \/ none \|/);
    assert.ok(report.includes(receipt.outputFile));
    assert.ok(report.includes(receipt.logFile));
    assert.doesNotMatch(report, /not-for-support|target readiness probe/);
    assert.match(report, /does not contact a database/);
    assert.match(report, /does not prove Cypher, APOC/);
    assert.equal(await readFile(path.join(workspace, "migration-state.yaml"), "utf8"), before);
    assert.equal(calls.at(-1), "doctor");
  } finally {
    await removeTestPath(root);
  }
});

test("executor exceptions retain partial output and process errors before failing closed", async () => {
  const { root, workspace } = await fixture();
  try {
    await recordApproval({ workspace, gate: "access-scope", scope: "Bounded assessment" });
    await assert.rejects(assessMigration(workspace, {
      runner: () => {
        const error = new Error("executable failed password=exception-secret");
        error.code = "EIO";
        error.stdout = "partial output";
        error.stderr = "process could not start";
        throw error;
      },
    }), /failed closed/);
    const receipt = await commandReceipt(workspace, "version");
    assert.equal(receipt.exitCode, 1);
    assert.equal(receipt.errorCode, "EIO");
    const log = await readFile(path.join(workspace, receipt.logFile), "utf8");
    assert.match(log, /partial output/);
    assert.match(log, /process could not start/);
    assert.match(log, /executable failed/);
    assert.doesNotMatch(log, /exception-secret/);
    assert.match(await readFile(path.join(workspace, "diagnostics.md"), "utf8"), /EIO/);
    assert.equal((await state(workspace)).status, "blocked");
  } finally {
    await removeTestPath(root);
  }
});

test("diagnostics distinguish malformed, missing, and truncated machine evidence from success", async () => {
  for (const outcome of ["invalid", "unavailable", "truncated"]) {
    const { root, workspace } = await fixture();
    try {
      await recordApproval({ workspace, gate: "access-scope", scope: "Bounded assessment" });
      await assert.rejects(assessMigration(workspace, {
        runner: (executable, args, options) => {
          const receipt = successRunner(executable, args, options);
          if (args[0] === "doctor") {
            const output = path.resolve(options.cwd, args[args.indexOf("--output") + 1]);
            if (outcome === "invalid") writeFileSync(output, "{invalid JSON");
            else if (outcome === "unavailable") unlinkSync(output);
            else receipt.truncated = true;
          }
          return receipt;
        },
      }), /failed closed/);
      const receipt = await commandReceipt(workspace, "doctor");
      assert.equal(receipt.exitCode, 0);
      assert.equal(receipt.evidence.classification, "failure");
      assert.equal(receipt.evidence.outcome, outcome);
      assert.equal(receipt.outputAvailable, outcome !== "unavailable");
      assert.equal(receipt.truncated, outcome === "truncated");
      const report = await readFile(path.join(workspace, "diagnostics.md"), "utf8");
      assert.ok(report.includes(`failure: ${outcome}`));
      if (outcome === "unavailable") assert.match(report, /not produced/);
    } finally {
      await removeTestPath(root);
    }
  }
});

test("local diagnostics index legacy logs without embedding them or changing migration state", async () => {
  const { root, workspace } = await fixture();
  try {
    const legacy = await state(workspace);
    delete legacy.artifacts.diagnostics;
    await writeFile(path.join(workspace, "migration-state.yaml"), JSON.stringify(legacy));
    await writeFile(path.join(workspace, "command-output", "older.log"), "private customer payload");
    const before = await readFile(path.join(workspace, "migration-state.yaml"), "utf8");
    const report = await renderDiagnostics(workspace);
    assert.match(report, /No structured receipts/);
    assert.match(report, /command-output\/older\.log/);
    assert.doesNotMatch(report, /private customer payload/);
    await writeFile(path.join(workspace, "command-output", "broken.receipt.json"), "{invalid JSON");
    const incomplete = await renderDiagnostics(workspace);
    assert.match(incomplete, /unreadable or unsupported receipt; do not infer success/);
    assert.match(incomplete, /command-output\/older\.log/);
    assert.equal(await readFile(path.join(workspace, "migration-state.yaml"), "utf8"), before);
  } finally {
    await removeTestPath(root);
  }
});

test.after(async () => {
  if (ORIGINAL_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = ORIGINAL_PATH;
  await removeTestPath(TEST_ROOT);
});

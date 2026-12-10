import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const APPROVAL_GATES = new Set([
  "access-scope",
  "pilot-write",
  "production-write",
  "application-change",
  "cutover",
  "cleanup",
]);
const INTERACTION_MODES = new Set(["guided", "standard", "expert"]);
const CHECK_LAYERS = new Set([
  "automated-core",
  "workload-acceptance",
  "production-hardening",
]);
const USER_CHECK_LAYERS = new Set([
  "workload-acceptance",
  "production-hardening",
]);
const CHECK_STATUSES = new Set([
  "pass",
  "fail",
  "approved-exception",
  "not-run",
  "unknown",
]);
const FAILURE_OUTCOMES = new Set(["fail", "failed", "error", "blocked"]);
const INCOMPLETE_OUTCOMES = new Set(["incomplete", "partial", "running", "pending", "unknown", "unavailable"]);
const SECRET_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "access_token",
  "client_secret",
  "connection_string",
  "dsn",
  "uri",
  "url",
]);
const SECRET_REFERENCE_KEYS = new Set([
  "env",
  "environment",
  "file",
  "secretref",
  "secret_ref",
  "profile",
  "profile_ref",
]);
const CONNECTION_PATTERN =
  /(?:neo4j(?:\+s|\+ssc)?:\/\/|postgres(?:ql)?:\/\/)[^/\s:@]+:[^@\s]+@[^\s"'`]+/gi;
const SECRET_PATTERN =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret)[ \t]*[:=][ \t]*([^\s,;]+)/gi;
const JOB_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROPOSAL_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*@[1-9][0-9]*$/;
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES"]);
const APPROVAL_VERSION = 2;

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} is required`);
  }
  return value.trim();
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function now() {
  return new Date().toISOString();
}

function redact(value) {
  return String(value ?? "")
    .replace(CONNECTION_PATTERN, "<redacted-connection>")
    .replace(SECRET_PATTERN, "$1=<redacted>");
}

function assertSanitized(value, label = "value") {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (CONNECTION_PATTERN.test(text) || SECRET_PATTERN.test(text)) {
    CONNECTION_PATTERN.lastIndex = 0;
    SECRET_PATTERN.lastIndex = 0;
    throw new Error(`${label} must not contain credentials or credential-bearing connection strings`);
  }
  CONNECTION_PATTERN.lastIndex = 0;
  SECRET_PATTERN.lastIndex = 0;
}

function stripYamlValue(value) {
  const comment = value.replace(/\s+#.*$/, "").trim();
  if (
    (comment.startsWith('"') && comment.endsWith('"')) ||
    (comment.startsWith("'") && comment.endsWith("'"))
  ) {
    return comment.slice(1, -1);
  }
  return comment;
}

function isSafeSecretReference(value) {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(trimmed)) return true;
  if (/^(env|file|profile|secretref|secret_ref):[A-Za-z0-9_./:@-]+$/i.test(trimmed)) return true;
  if (/^\{\s*(env|file|profile|secretref|secret_ref)\s*:\s*[A-Za-z0-9_./:@-]+\s*\}$/i.test(trimmed)) return true;
  return false;
}

function validateSecretNode(node, location) {
  if (typeof node === "string") {
    if (!isSafeSecretReference(node)) {
      throw new Error(`Sensitive field at ${location} must use a supported secret reference`);
    }
    return;
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new Error(`Sensitive field at ${location} must use a supported secret reference`);
  }
  const entries = Object.entries(node);
  if (entries.length !== 1 || !SECRET_REFERENCE_KEYS.has(entries[0][0].toLowerCase())) {
    throw new Error(`Sensitive field at ${location} must contain exactly one supported secret reference`);
  }
  if (typeof entries[0][1] !== "string" || !entries[0][1].trim()) {
    throw new Error(`Sensitive field at ${location} contains an invalid secret reference`);
  }
}

function validateJsonSecrets(value, location = "$", parentKey = "") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateJsonSecrets(item, `${location}[${index}]`, parentKey));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    const childLocation = `${location}.${key}`;
    if (SECRET_KEYS.has(normalized) && !(["uri", "url"].includes(normalized) && typeof child === "string" && !/:[^/@\s]+@/.test(child))) {
      validateSecretNode(child, childLocation);
    } else {
      validateJsonSecrets(child, childLocation, normalized);
    }
  }
}

function validateYamlSecrets(content) {
  const lines = content.split(/\r?\n/);
  const stack = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw.trim() || raw.trimStart().startsWith("#") || raw.trimStart().startsWith("---")) continue;
    if (raw.includes("\t")) throw new Error(`Job YAML uses unsupported tab indentation at line ${index + 1}`);
    const match = raw.match(/^(\s*)(?:-\s*)?([^:#][^:]*):(?:\s*(.*))?$/);
    if (!match) continue;
    const indent = match[1].length;
    const key = match[2].trim().replace(/^["']|["']$/g, "").toLowerCase();
    const value = stripYamlValue(match[3] ?? "");
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    const location = [...stack.map((item) => item.key), key].join(".");
    const sensitive = SECRET_KEYS.has(key);
    if (sensitive && !(["uri", "url"].includes(key) && value && !/:[^/@\s]+@/.test(value))) {
      if (value) {
        if (!isSafeSecretReference(value)) {
          throw new Error(`Sensitive field at ${location} must use a supported secret reference`);
        }
      } else {
        const children = [];
        for (let next = index + 1; next < lines.length; next += 1) {
          const childRaw = lines[next];
          if (!childRaw.trim() || childRaw.trimStart().startsWith("#")) continue;
          const childIndent = childRaw.match(/^\s*/)[0].length;
          if (childIndent <= indent) break;
          const childMatch = childRaw.match(/^\s*(?:-\s*)?([^:#][^:]*):(?:\s*(.*))?$/);
          if (childMatch && childIndent > indent) {
            children.push([childMatch[1].trim().toLowerCase(), stripYamlValue(childMatch[2] ?? "")]);
          }
        }
        if (
          children.length !== 1 ||
          !SECRET_REFERENCE_KEYS.has(children[0][0]) ||
          !children[0][1]
        ) {
          throw new Error(`Sensitive field at ${location} must contain exactly one supported secret reference`);
        }
      }
    }
    if (!value) stack.push({ indent, key });
  }
}

export function validateJobContent(content) {
  requiredString(content, "job content");
  try {
    const parsed = JSON.parse(content);
    validateJsonSecrets(parsed);
  } catch (error) {
    if (error instanceof SyntaxError) validateYamlSecrets(content);
    else throw error;
  }
  if (CONNECTION_PATTERN.test(content)) {
    CONNECTION_PATTERN.lastIndex = 0;
    throw new Error("job file must not contain credential-bearing connection strings");
  }
  CONNECTION_PATTERN.lastIndex = 0;
}

async function rejectSymlink(file, allowMissing = false) {
  try {
    const metadata = await lstat(file);
    if (metadata.isSymbolicLink()) {
      throw new Error(`Migration paths must not be symbolic links: ${file}`);
    }
  } catch (error) {
    if (error.code === "ENOENT" && allowMissing) return;
    throw error;
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function atomicWrite(
  file,
  content,
  {
    renameImpl = rename,
    retries = 6,
    baseDelayMs = 10,
    sleepImpl = sleep,
  } = {},
) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameImpl(temporary, file);
        break;
      } catch (error) {
        if (!TRANSIENT_RENAME_CODES.has(error.code) || attempt >= retries) throw error;
        await sleepImpl(Math.min(baseDelayMs * (2 ** attempt), 250));
      }
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function stateFile(workspace) {
  return path.join(path.resolve(workspace), "migration-state.yaml");
}

async function readState(workspace) {
  const state = JSON.parse(await readFile(stateFile(workspace), "utf8"));
  if (state.schemaVersion !== 2) {
    throw new Error(`Unsupported migration state schema: ${state.schemaVersion}`);
  }
  return state;
}

async function writeState(workspace, state) {
  state.updatedAt = now();
  state.history = (state.history ?? []).slice(-299);
  assertSanitized(state, "migration state");
  await atomicWrite(stateFile(workspace), `${JSON.stringify(state, null, 2)}\n`);
}

function appendHistory(state, event, detail = {}) {
  assertSanitized(detail, "history detail");
  state.history ??= [];
  state.history.push({ at: now(), event, ...detail });
}

function relativeArtifact(workspace, file) {
  return path.relative(path.resolve(workspace), file).replaceAll("\\", "/");
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function pathFingerprint(value, workspace) {
  if (!value) return null;
  const resolved = path.resolve(value);
  let metadata = "missing";
  try {
    const info = await stat(resolved);
    if (info.isDirectory()) {
      const entries = [];
      async function walk(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (entry.name === ".git") continue;
          const absolute = path.join(directory, entry.name);
          if (workspace && isWithin(path.resolve(workspace), absolute)) continue;
          const relative = path.relative(resolved, absolute).replaceAll("\\", "/");
          if (entry.isDirectory()) {
            entries.push(`directory:${relative}`);
            await walk(absolute);
          } else if (entry.isFile()) {
            entries.push(`file:${relative}:${digest(await readFile(absolute))}`);
          } else {
            entries.push(`other:${relative}`);
          }
        }
      }
      await walk(resolved);
      metadata = `directory:${entries.sort().join("\n")}`;
    } else {
      metadata = `file:${digest(await readFile(resolved))}`;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return digest(`${resolved}\n${metadata}`);
}

function proposalDigestMap(state, refs) {
  return Object.fromEntries(refs.map((ref) => {
    const proposal = state.proposals?.[ref];
    if (!proposal) throw new Error(`Translation proposal ${ref} is not registered`);
    return [ref, proposal.contentDigest];
  }));
}

function bindingFor(state, gate, proposalRefs = [], current = {}) {
  const base = {
    approvalVersion: APPROVAL_VERSION,
    gate,
    migrationName: state.migrationName,
    sourceProfileFingerprint: state.fingerprints.sourceProfile,
    targetProfileFingerprint: state.fingerprints.targetProfile,
    repositoryFingerprint: current.repositoryFingerprint ?? state.fingerprints.repository,
    jobDigest: current.jobDigest ?? state.jobDigest,
    mappingFingerprint: state.fingerprints.mapping,
  };
  if (gate === "pilot-write") {
    base.readinessDigest = state.readiness?.evidenceDigest ?? null;
    base.pilotJobDigest = current.pilotJobDigest ?? state.pilotJobDigest ?? null;
  }
  if (gate === "production-write") {
    base.readinessDigest = state.readiness?.evidenceDigest ?? null;
    base.pilotEvidenceDigest = state.pilot?.evidenceDigest ?? null;
  }
  if (gate === "application-change") base.proposals = proposalDigestMap(state, proposalRefs);
  if (gate === "cutover") {
    base.run = currentRun(state);
    base.goNoGoDigest = state.goNoGo?.digest ?? null;
    base.runbookDigest = state.cutover?.runbookDigest ?? null;
    base.rollbackEvidenceDigest = state.rollback?.evidenceDigest ?? null;
  }
  if (gate === "cleanup") {
    base.run = currentRun(state);
    base.cutoverEvidenceDigest = state.cutover?.evidenceDigest ?? null;
    base.observationEvidenceDigest = state.observation?.evidenceDigest ?? null;
    base.rollbackWindowSatisfiedAt = state.observation?.rollbackWindowSatisfiedAt ?? null;
  }
  return base;
}

function approvalFor(state, gate) {
  return [...(state.approvals ?? [])].reverse().find((approval) => approval.gate === gate && approval.active);
}

async function currentBindingInputs(state, workspace) {
  const repositoryFingerprint = await pathFingerprint(state.repository, workspace);
  let jobDigest = state.jobDigest;
  if (state.jobFile) {
    jobDigest = digest(await readFile(path.join(path.resolve(workspace), state.jobFile), "utf8"));
  }
  const pilotJobDigest = state.pilotJobDigest
    ? digest(await readFile(path.join(path.resolve(workspace), "pilot-job.yaml"), "utf8"))
    : null;
  return { repositoryFingerprint, jobDigest, pilotJobDigest };
}

async function requireApproval(state, gate, workspace) {
  const approval = approvalFor(state, gate);
  if (!approval) {
    throw new Error(`Approval gate "${gate}" is required. Record the reviewed scope with the approve command.`);
  }
  if (approval.version !== APPROVAL_VERSION) throw new Error(`Approval gate "${gate}" uses an unsupported version`);
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.now()) {
    throw new Error(`Approval gate "${gate}" has expired`);
  }
  const current = bindingFor(
    state,
    gate,
    approval.proposals ?? [],
    await currentBindingInputs(state, workspace),
  );
  if (digest(JSON.stringify(current)) !== approval.bindingDigest) {
    throw new Error(`Approval gate "${gate}" is stale because relevant migration state changed`);
  }
  return approval;
}

async function copyReviewedJob(source, destination) {
  const sourcePath = path.resolve(requiredString(source, "job file"));
  await rejectSymlink(sourcePath);
  const content = await readFile(sourcePath, "utf8");
  validateJobContent(content);
  await atomicWrite(destination, content);
  await chmod(destination, 0o600).catch(() => {});
  return digest(content);
}

function initialState({ migrationName, mode, sourceProfile, targetProfile, repository, jobDigest }) {
  const createdAt = now();
  return {
    schemaVersion: 2,
    migrationName,
    interactionMode: mode,
    phase: jobDigest ? "initialized" : "discovery-only",
    status: "needs-attention",
    createdAt,
    updatedAt: createdAt,
    jobFile: jobDigest ? "job.yaml" : null,
    jobDigest: jobDigest ?? null,
    pilotJobDigest: null,
    profiles: { source: sourceProfile ?? null, target: targetProfile ?? null },
    repository: repository ? path.resolve(repository) : null,
    fingerprints: {
      sourceProfile: sourceProfile ? digest(sourceProfile) : null,
      targetProfile: targetProfile ? digest(targetProfile) : null,
      repository: null,
      mapping: jobDigest ?? null,
    },
    agefreighter: {
      jobId: null,
      generation: 0,
      usedJobIds: [],
      completed: false,
      context: null,
      activeJobFile: jobDigest ? "job.yaml" : null,
      activeJobDigest: jobDigest ?? null,
      lastCommand: null,
      lastExitCode: null,
      binary: null,
    },
    approvals: [],
    proposals: {},
    readiness: { completed: false, outcome: "BLOCKED", evidenceDigest: null },
    pilot: { completed: false, accepted: false, evidenceDigest: null },
    checks: {
      "automated-core": { status: "not-run", evidence: null, owner: "runner" },
      "workload-acceptance": { status: "not-run", evidence: null },
      "production-hardening": { status: "not-run", evidence: null },
    },
    rollback: { evidence: null, evidenceDigest: null },
    cutover: {
      runbookDigest: null,
      outcome: null,
      evidenceDigest: null,
      approvalId: null,
    },
    observation: {
      accepted: false,
      evidenceDigest: null,
      rollbackWindowSatisfiedAt: null,
    },
    goNoGo: { decision: null, digest: null },
    artifacts: {
      discovery: "discovery-readiness.md",
      readiness: "readiness.md",
      dashboard: "migration-status.md",
      diagnostics: "diagnostics.md",
      verification: "verification.md",
      cutover: "cutover-runbook.md",
      report: "migration-report.md",
    },
    blockers: jobDigest ? [] : ["A reviewed AGEFreighter job has not been attached"],
    nextAction: jobDigest
      ? "Approve the bounded access scope, then run assess."
      : "Review discovery-readiness.md, then attach a reviewed job with attach-job.",
    rollbackState: "not yet created",
    history: [{ at: createdAt, event: jobDigest ? "initialized" : "discovery-initialized" }],
  };
}

export async function initializeMigration({
  workspace,
  name,
  job = null,
  sourceProfile = null,
  targetProfile = null,
  repository = null,
  mode = "standard",
}) {
  const root = path.resolve(requiredString(workspace, "workspace"));
  const migrationName = requiredString(name, "migration name");
  if (repository && isWithin(root, path.resolve(repository))) {
    throw new Error("The migration workspace must not equal or contain the application repository");
  }
  if (!INTERACTION_MODES.has(mode)) {
    throw new Error(`Interaction mode must be one of: ${[...INTERACTION_MODES].join(", ")}`);
  }
  if (!job && !(sourceProfile && targetProfile && repository)) {
    throw new Error("init requires either --job or saved source-profile, target-profile, and repository references");
  }
  await rejectSymlink(root, true);
  await mkdir(root, { recursive: true });
  await rejectSymlink(root);
  for (const directory of ["logs", "translations", "command-output"]) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  let jobDigest = null;
  if (job) jobDigest = await copyReviewedJob(job, path.join(root, "job.yaml"));
  const state = initialState({
    migrationName,
    mode,
    sourceProfile: sourceProfile && requiredString(sourceProfile, "source profile"),
    targetProfile: targetProfile && requiredString(targetProfile, "target profile"),
    repository: repository && requiredString(repository, "repository"),
    jobDigest,
  });
  state.fingerprints.repository = await pathFingerprint(state.repository, root);
  await writeState(root, state);
  await atomicWrite(
    path.join(root, "target-diagnostics.sql"),
    [
      "SHOW server_version;",
      "SHOW shared_preload_libraries;",
      "",
      "SELECT name, default_version, installed_version",
      "FROM pg_available_extensions",
      "WHERE name = 'age';",
      "",
    ].join("\n"),
  );
  if (!jobDigest) {
    await atomicWrite(
      path.join(root, state.artifacts.discovery),
      [
        "# Discovery and Readiness Intake",
        "",
        `- Saved source profile reference: ${state.profiles.source}`,
        `- Saved target profile reference: ${state.profiles.target}`,
        `- Application repository: ${state.repository}`,
        "- AGEFreighter job: not attached",
        "- AGEFreighter assessment/load: blocked until a reviewed job is attached",
        "",
        "The runner stores references only. It does not resolve profile secrets or create migration mappings.",
        "",
      ].join("\n"),
    );
  }
  await renderDashboard(root, state);
  return state;
}

function currentRun(state) {
  if (!state.agefreighter.jobId || !state.agefreighter.generation) {
    throw new Error("A current migration run is required; start a new approved load");
  }
  return {
    jobId: state.agefreighter.jobId,
    generation: state.agefreighter.generation,
    context: state.agefreighter.context,
    jobDigest: state.agefreighter.activeJobDigest,
  };
}

function isCurrentEvidence(state, evidence) {
  return Boolean(evidence?.run) &&
    JSON.stringify(evidence.run) === JSON.stringify(currentRun(state));
}

function resetRunEvidence(state) {
  state.checks = {
    "automated-core": { status: "not-run", evidence: null, owner: "runner" },
    "workload-acceptance": { status: "not-run", evidence: null },
    "production-hardening": { status: "not-run", evidence: null },
  };
  state.rollback = { evidence: null, evidenceDigest: null };
  state.cutover = { runbookDigest: null, outcome: null, evidenceDigest: null, approvalId: null };
  state.observation = { accepted: false, evidenceDigest: null, rollbackWindowSatisfiedAt: null };
  state.goNoGo = { decision: null, digest: null };
  for (const approval of state.approvals) {
    if (["cutover", "cleanup"].includes(approval.gate)) approval.active = false;
  }
}

export async function attachReviewedJob({ workspace, job }) {
  const state = await readState(workspace);
  if (state.agefreighter.jobId) throw new Error("Cannot replace the job after an AGEFreighter job has started");
  const jobDigest = await copyReviewedJob(job, path.join(path.resolve(workspace), "job.yaml"));
  state.jobFile = "job.yaml";
  state.jobDigest = jobDigest;
  state.fingerprints.mapping = jobDigest;
  state.agefreighter.activeJobFile = "job.yaml";
  state.agefreighter.activeJobDigest = jobDigest;
  state.agefreighter.context = null;
  state.approvals.forEach((approval) => {
    approval.active = false;
  });
  state.readiness = { completed: false, outcome: "BLOCKED", evidenceDigest: null };
  state.pilot = { completed: false, accepted: false, evidenceDigest: null };
  state.pilotJobDigest = null;
  resetRunEvidence(state);
  state.phase = "initialized";
  state.blockers = [];
  state.nextAction = "Approve the bounded access scope, then run assess.";
  appendHistory(state, "job-attached", { jobDigest });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

export async function attachPilotJob({ workspace, job }) {
  const state = await readState(workspace);
  requireAttachedJob(state);
  state.pilotJobDigest = await copyReviewedJob(job, path.join(path.resolve(workspace), "pilot-job.yaml"));
  state.pilot = { completed: false, accepted: false, evidenceDigest: null };
  for (const approval of state.approvals) {
    if (["pilot-write", "production-write", "cutover", "cleanup"].includes(approval.gate)) approval.active = false;
  }
  resetRunEvidence(state);
  appendHistory(state, "pilot-job-attached", { jobDigest: state.pilotJobDigest });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

export async function registerProposal({
  workspace,
  id,
  version,
  file,
  location,
  status = "pending",
}) {
  const state = await readState(workspace);
  const proposalId = requiredString(id, "proposal ID");
  const proposalVersion = Number(version);
  if (!Number.isInteger(proposalVersion) || proposalVersion < 1) throw new Error("proposal version must be a positive integer");
  const proposalFile = path.resolve(requiredString(file, "proposal file"));
  const proposalLocation = requiredString(location, "proposal location");
  const content = await readFile(proposalFile, "utf8");
  assertSanitized(content, "translation proposal");
  const ref = `${proposalId}@${proposalVersion}`;
  const existing = state.proposals[ref];
  const contentDigest = digest(content);
  if (existing && existing.contentDigest !== contentDigest) {
    throw new Error(`Translation proposal ${ref} is immutable; register a new version`);
  }
  state.proposals[ref] = {
    id: proposalId,
    version: proposalVersion,
    contentDigest,
    file: relativeArtifact(workspace, proposalFile),
    location: proposalLocation,
    status,
    registeredAt: existing?.registeredAt ?? now(),
  };
  appendHistory(state, "proposal-registered", { ref, contentDigest });
  await writeState(workspace, state);
  return state.proposals[ref];
}

export async function recordApproval({
  workspace,
  gate,
  scope,
  proposals = [],
  expiresAt = null,
}) {
  if (!APPROVAL_GATES.has(gate)) {
    throw new Error(`Approval gate must be one of: ${[...APPROVAL_GATES].join(", ")}`);
  }
  const state = await readState(workspace);
  const reviewedScope = requiredString(scope, "approval scope");
  const normalizedProposals = [...new Set(proposals.filter(Boolean))].sort();
  if (gate === "application-change") {
    if (!normalizedProposals.length) throw new Error("Application-change approval requires exact registered ID@VERSION proposals");
    for (const ref of normalizedProposals) {
      if (!PROPOSAL_REF_PATTERN.test(ref)) throw new Error(`Invalid proposal reference: ${ref}`);
      if (!state.proposals[ref]) throw new Error(`Translation proposal ${ref} is not registered`);
    }
  } else if (normalizedProposals.length) {
    throw new Error(`Proposal references are only valid for application-change approval`);
  }
  if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())) {
    throw new Error("approval expiry must be a future ISO timestamp");
  }
  assertSanitized({ reviewedScope, normalizedProposals }, "approval");
  if (gate === "pilot-write" && !state.pilotJobDigest) {
    throw new Error("Attach the actual pilot configuration with attach-pilot-job before approval");
  }
  const current = await currentBindingInputs(state, workspace);
  if (state.jobDigest && current.jobDigest !== state.jobDigest) {
    throw new Error("The reviewed job changed; use attach-job before recording approval");
  }
  if (gate === "pilot-write" && current.pilotJobDigest !== state.pilotJobDigest) {
    throw new Error("The reviewed pilot job changed; use attach-pilot-job before recording approval");
  }
  const binding = bindingFor(state, gate, normalizedProposals, current);
  const approval = {
    id: randomUUID(),
    version: APPROVAL_VERSION,
    gate,
    operationScope: reviewedScope,
    scopeDigest: digest(reviewedScope),
    proposals: normalizedProposals,
    binding,
    bindingDigest: digest(JSON.stringify(binding)),
    approvedAt: now(),
    expiresAt,
    active: true,
  };
  state.approvals.push(approval);
  if (gate === "application-change") {
    for (const ref of normalizedProposals) state.proposals[ref].status = "approved";
  }
  appendHistory(state, "approval-recorded", { gate, approvalId: approval.id });
  state.nextAction = gate === "access-scope"
    ? "Run the bounded readiness assessment."
    : `Continue the approved ${gate} operation.`;
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

function defaultRunner(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    executable,
    args,
    status: result.status ?? 1,
    stdout: redact(result.stdout),
    stderr: redact([result.stderr, result.error?.message].filter(Boolean).join("\n")),
    errorCode: result.error?.code ?? null,
    signal: result.signal ?? null,
    truncated: Boolean(result.error?.code === "ENOBUFS"),
  };
}

function uniqueOutput(workspace, label, extension = "json") {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  return path.join(path.resolve(workspace), "command-output", `${stamp}-${label}-${randomUUID()}.${extension}`);
}

function parseMachineOutcome(receipt, command, outputContent) {
  if (receipt.truncated) return { classification: "failure", outcome: "truncated", detail: "required evidence was truncated" };
  if (command.contract === "version") {
    const version = String(receipt.stdout ?? "").match(/\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/)?.[1];
    if (version && receipt.status === 0) {
      return {
        classification: "pass",
        outcome: "completed",
        detail: null,
        machine: { version, path: receipt.executable },
      };
    }
  }
  let machine = receipt.machineOutcome ?? null;
  if (!machine && outputContent) {
    try {
      machine = JSON.parse(outputContent);
    } catch {
      return { classification: "failure", outcome: "invalid", detail: "machine-readable output was invalid JSON" };
    }
  }
  if (!machine && receipt.stdout?.trim().startsWith("{")) {
    try {
      machine = JSON.parse(receipt.stdout);
    } catch {
      return { classification: "failure", outcome: "invalid", detail: "machine-readable stdout was invalid JSON" };
    }
  }
  if (!machine) {
    if (command.contract === "review") {
      return { classification: "review", outcome: "needs-review", detail: "command has no reliable machine contract" };
    }
    return { classification: "failure", outcome: "unavailable", detail: "required machine-readable evidence was unavailable" };
  }
  if (typeof machine !== "object" || Array.isArray(machine)) {
    return { classification: "failure", outcome: "invalid", detail: "machine-readable output must be an object" };
  }
  const name = command.args?.[0];
  const raw = machine.outcome ?? machine.status ?? machine.Status;
  const outcome = String(raw ?? "").toLowerCase();
  const complete = machine.complete ?? machine.completed ?? !INCOMPLETE_OUTCOMES.has(outcome);
  if (machine.truncated || complete === false || INCOMPLETE_OUTCOMES.has(outcome)) {
    return { classification: "failure", outcome: outcome || "incomplete", detail: "required evidence was incomplete or unknown" };
  }
  if (FAILURE_OUTCOMES.has(outcome) || machine.success === false || machine.passed === false) {
    return { classification: "failure", outcome: outcome || "failed", detail: "machine-readable evidence reported failure" };
  }
  if (command.contract === "review") {
    return { classification: "review", outcome: "needs-review", detail: "command output requires review", machine };
  }
  if (name === "validate" && machine.schemaVersion === 1 && machine.valid === true) {
    return { classification: "pass", outcome: "valid", detail: null, machine };
  }
  if (["load", "resume", "status", "cleanup"].includes(name)) {
    const jobId = ["load", "resume"].includes(name) ? machine.jobId : machine.ID;
    if (outcome === "committed" && jobId === command.jobId) {
      return { classification: "pass", outcome, detail: null, machine };
    }
    return { classification: "failure", outcome: outcome || "unknown", detail: "job status or returned identity does not match the requested run" };
  }
  if (["doctor", "profile", "verify", "report"].includes(name)) {
    if (![machine.checks, machine.sections, machine.errors, machine.incompleteChecks].every(Array.isArray) ||
        machine.sections.some((section) => !Array.isArray(section?.fields))) {
      return { classification: "failure", outcome: "invalid", detail: "report evidence has an invalid shape" };
    }
    const statuses = [
      ...machine.checks.map((check) => check?.status),
      ...machine.sections.flatMap((section) => section.fields.map((field) => field?.status)),
    ];
    const incomplete = statuses.some((status) => !["pass", "warning"].includes(status)) ||
      machine.errors?.length || machine.incompleteChecks?.length;
    if (
      machine.schemaVersion === 1 && machine.command === name && outcome === "pass" &&
      Array.isArray(machine.checks) && Array.isArray(machine.sections) &&
      Array.isArray(machine.errors) && Array.isArray(machine.incompleteChecks) &&
      !incomplete && (!command.jobId || machine.job?.id === command.jobId)
    ) {
      return { classification: "pass", outcome, detail: null, machine };
    }
  }
  return { classification: "failure", outcome: outcome || "unknown", detail: "output does not satisfy the released command schema" };
}

async function runCommand(workspace, label, executable, args, runner, command = {}) {
  const startedAt = now();
  const start = performance.now();
  let result;
  try {
    result = (runner ?? defaultRunner)(executable, args, { cwd: path.resolve(workspace) });
  } catch (error) {
    result = {
      status: 1,
      stdout: error.stdout ?? "",
      stderr: [error.stderr, error.message].filter(Boolean).join("\n"),
      errorCode: error.code ?? "RUNNER_ERROR",
    };
  }
  const receipt = {
    ...result,
    executable,
    args,
    status: result.status ?? 1,
    stdout: redact(result.stdout),
    stderr: redact(result.stderr),
    startedAt,
    completedAt: now(),
    durationMs: Math.round(performance.now() - start),
  };
  let outputContent = null;
  if (command.outputFile) {
    outputContent = await readFile(command.outputFile, "utf8").catch(() => null);
  }
  const evidence = parseMachineOutcome(receipt, command, outputContent);
  const logFile = uniqueOutput(workspace, label, "log");
  const receiptFile = logFile.replace(/\.log$/, ".receipt.json");
  const metadata = {
    schemaVersion: 1,
    label,
    executable: redact(executable),
    args: args.map(redact),
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    durationMs: receipt.durationMs,
    exitCode: receipt.status,
    errorCode: receipt.errorCode ?? null,
    signal: receipt.signal ?? null,
    truncated: Boolean(receipt.truncated),
    evidence: { classification: evidence.classification, outcome: evidence.outcome, detail: evidence.detail },
    jobId: command.jobId ?? null,
    logFile: relativeArtifact(workspace, logFile),
    outputFile: command.outputFile ? relativeArtifact(workspace, command.outputFile) : null,
    outputAvailable: outputContent !== null,
  };
  const log = [
    `command: ${executable} ${args.join(" ")}`,
    `argv: ${JSON.stringify([executable, ...args])}`,
    `startedAt: ${receipt.startedAt}`,
    `completedAt: ${receipt.completedAt}`,
    `durationMs: ${receipt.durationMs}`,
    `exitCode: ${receipt.status}`,
    `errorCode: ${receipt.errorCode ?? "none"}`,
    `signal: ${receipt.signal ?? "none"}`,
    `truncated: ${Boolean(receipt.truncated)}`,
    `evidenceClassification: ${evidence.classification}`,
    `evidenceOutcome: ${evidence.outcome}`,
    `evidenceDetail: ${evidence.detail ?? "none"}`,
    `outputFile: ${metadata.outputFile ?? "stdout"}`,
    "",
    "[stdout]",
    receipt.stdout ?? "",
    "",
    "[stderr]",
    receipt.stderr ?? "",
    "",
  ].join("\n");
  await atomicWrite(logFile, redact(log));
  await atomicWrite(receiptFile, `${JSON.stringify(metadata, null, 2)}\n`);
  return {
    ...receipt,
    evidence,
    logFile: metadata.logFile,
    receiptFile: relativeArtifact(workspace, receiptFile),
  };
}

export async function resolveExecutable(executable, cwd = process.cwd()) {
  const extensions = process.platform === "win32" && !path.extname(executable)
    ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")]
    : [""];
  const directories = path.isAbsolute(executable) || /[/\\]/.test(executable)
    ? [""]
    : (process.env.PATH ?? "").split(path.delimiter);
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.resolve(cwd, directory.replace(/^"|"$/g, ""), `${executable}${extension}`);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return realpath(candidate);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
      }
    }
  }
  throw new Error(`Cannot resolve executable ${executable} from PATH`);
}

async function inspectBinary(workspace, runner, binaryPath = null) {
  const executable = await resolveExecutable(binaryPath ?? "agefreighter", path.resolve(workspace));
  const receipt = await runCommand(workspace, "version", executable, ["version"], runner, {
    args: ["version"],
    contract: "version",
  });
  const binary = receipt.status === 0 && receipt.evidence.classification === "pass"
    ? { path: executable, version: receipt.evidence.machine.version, sha256: digest(await readFile(executable)) }
    : null;
  return { receipt, binary };
}

async function requireSameBinary(workspace, state, runner, binaryPath = null, binaryVersion = null) {
  if (!state.agefreighter.binary?.sha256) {
    throw new Error("AGEFreighter binary identity is missing; rerun assess before writes or resume");
  }
  const executable = await resolveExecutable(binaryPath ?? "agefreighter", path.resolve(workspace));
  if (executable !== state.agefreighter.binary.path) {
    throw new Error("AGEFreighter binary path changed; operation refused before execution");
  }
  if (digest(await readFile(executable)) !== state.agefreighter.binary.sha256) {
    throw new Error("AGEFreighter binary content changed; operation refused before execution");
  }
  const { receipt, binary } = await inspectBinary(workspace, runner, executable);
  if (!binary) throw new Error(`AGEFreighter binary inspection failed closed; review ${receipt.logFile}`);
  if (binary.version !== state.agefreighter.binary.version || (binaryVersion && binary.version !== binaryVersion)) {
    throw new Error("AGEFreighter binary version changed; operation refused");
  }
  if (binary.sha256 !== state.agefreighter.binary.sha256) {
    throw new Error("AGEFreighter binary content changed during inspection; operation refused");
  }
  return binary;
}

async function runSequence(workspace, state, commands, runner) {
  const receipts = [];
  for (const command of commands) {
    const receipt = await runCommand(workspace, command.label, command.executable, command.args, runner, command);
    receipts.push(receipt);
    state.agefreighter.lastCommand = `${command.executable} ${command.args.join(" ")}`;
    state.agefreighter.lastExitCode = receipt.status;
    appendHistory(state, "command-completed", {
      label: command.label,
      exitCode: receipt.status,
      evidence: receipt.evidence.classification,
      outcome: receipt.evidence.outcome,
      logFile: receipt.logFile,
      receiptFile: receipt.receiptFile,
    });
    await writeState(workspace, state);
    await renderDashboard(workspace, state);
    if (receipt.status !== 0 || receipt.evidence.classification === "failure") break;
  }
  return receipts;
}

function firstFailure(receipts) {
  return receipts.find((receipt) => receipt.status !== 0 || receipt.evidence.classification === "failure");
}

function hasReview(receipts) {
  return receipts.some((receipt) => receipt.evidence.classification === "review");
}

function requireAttachedJob(state) {
  if (!state.jobFile || !state.jobDigest) {
    throw new Error("A reviewed job must be attached with attach-job before AGEFreighter assess or load");
  }
}

function commandsForAssessment(workspace, state, sampleSize, includeProfile) {
  const doctorOutput = uniqueOutput(workspace, "doctor");
  const commands = [
    { label: "validate", executable: state.agefreighter.binary.path, args: ["validate", "--format", "json", state.jobFile], contract: "required" },
    { label: "plan", executable: "agefreighter", args: ["plan", state.jobFile], contract: "review" },
    { label: "inspect", executable: "agefreighter-tools", args: ["inspect", state.jobFile], contract: "review" },
    {
      label: "doctor",
      executable: "agefreighter",
      args: ["doctor", "--target", state.jobFile, "--format", "json", "--output", relativeArtifact(workspace, doctorOutput)],
      contract: "required",
      outputFile: doctorOutput,
    },
  ];
  if (includeProfile) {
    const profileOutput = uniqueOutput(workspace, "source-profile");
    commands.push({
      label: "profile",
      executable: "agefreighter",
      args: ["profile", "--sample-size", String(sampleSize), "--format", "json", "--output", relativeArtifact(workspace, profileOutput), state.jobFile],
      contract: "required",
      outputFile: profileOutput,
    });
  }
  return commands;
}

export async function assessMigration(workspace, { sampleSize = 25000, includeProfile = true, runner } = {}) {
  const state = await readState(workspace);
  requireAttachedJob(state);
  await requireApproval(state, "access-scope", workspace);
  state.phase = "readiness-assessment";
  state.status = "on-track";
  await writeState(workspace, state);
  const inspection = await inspectBinary(workspace, runner);
  const receipts = [inspection.receipt];
  if (inspection.binary) {
    state.agefreighter.binary = inspection.binary;
    const commands = commandsForAssessment(workspace, state, sampleSize, includeProfile)
      .map((command) => ({
        ...command,
        executable: command.executable === "agefreighter" ? inspection.binary.path : command.executable,
      }));
    receipts.push(...await runSequence(workspace, state, commands, runner));
  }
  const failure = firstFailure(receipts);
  const readiness = failure ? "BLOCKED" : hasReview(receipts) ? "READY WITH REMEDIATION" : "READY";
  const evidenceDigest = digest(JSON.stringify({
    binary: inspection.binary,
    receipts: receipts.map((receipt) => ({
      command: receipt.args[0],
      exitCode: receipt.status,
      evidence: receipt.evidence,
    })),
  }));
  state.readiness = {
    completed: !failure,
    outcome: readiness,
    evidenceDigest,
    assessedAt: now(),
  };
  state.status = failure ? "blocked" : readiness === "READY" ? "on-track" : "needs-attention";
  state.blockers = failure ? [`${failure.executable} evidence ${failure.evidence.outcome}; review ${failure.logFile}`] : [];
  state.nextAction = failure
    ? "Resolve failed, incomplete, unknown, unavailable, or truncated readiness evidence, then rerun assess."
    : "Review readiness and run an approved thin-slice pilot.";
  state.phase = "readiness-reviewed";
  const readinessText = [
    "# Neo4j Migration Readiness",
    "",
    `**Migration readiness:** ${readiness}`,
    `**AGEFreighter evidence:** ${failure ? "failed closed" : hasReview(receipts) ? "explicit outcomes passed; non-contract commands need review" : "explicit outcomes passed"}`,
    `**Critical blockers:** ${state.blockers.length ? state.blockers.join("; ") : "None from required machine evidence"}`,
    `**Next decision:** ${state.nextAction}`,
    "",
    "READY WITH REMEDIATION is used only when required machine evidence passed and additional commands lack a reliable machine contract.",
    "",
  ].join("\n");
  await atomicWrite(path.join(path.resolve(workspace), state.artifacts.readiness), readinessText);
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  if (failure) throw new Error(`Readiness assessment failed closed; review ${failure.logFile}`);
  return { state, receipts, readiness };
}

async function loadJob(workspace, state, { jobFile, context, runner, suppliedJobId = null }) {
  const jobId = suppliedJobId ?? randomUUID();
  if (!JOB_ID_PATTERN.test(jobId)) throw new Error("AGEFreighter job ID must be a UUID");
  if ([state.agefreighter.jobId, ...(state.agefreighter.usedJobIds ?? [])].includes(jobId)) {
    throw new Error("A new load requires a fresh job ID; use resume for an existing run");
  }
  const binary = await requireSameBinary(workspace, state, runner);
  const activeJobDigest = digest(await readFile(path.join(path.resolve(workspace), jobFile), "utf8"));
  const approvedJobDigest = context === "pilot" ? state.pilotJobDigest : state.jobDigest;
  if (activeJobDigest !== approvedJobDigest) throw new Error("The approved job fingerprint changed before load");
  resetRunEvidence(state);
  if (context === "pilot") {
    state.pilot = { completed: false, accepted: false, evidenceDigest: null };
    for (const approval of state.approvals) {
      if (approval.gate === "production-write") approval.active = false;
    }
  }
  await writeState(workspace, state);
  const receipts = await runSequence(workspace, state, [
    { label: `${context}-validate`, executable: binary.path, args: ["validate", "--format", "json", jobFile], contract: "required" },
    { label: `${context}-plan`, executable: binary.path, args: ["plan", jobFile], contract: "review" },
  ], runner);
  if (!firstFailure(receipts)) {
    if (digest(await readFile(path.join(path.resolve(workspace), jobFile), "utf8")) !== approvedJobDigest) {
      throw new Error("The approved job fingerprint changed before load");
    }
    state.agefreighter.jobId = jobId;
    state.agefreighter.generation = (state.agefreighter.generation ?? 0) + 1;
    state.agefreighter.usedJobIds = [...(state.agefreighter.usedJobIds ?? []), jobId];
    state.agefreighter.completed = false;
    state.agefreighter.context = context;
    state.agefreighter.activeJobFile = jobFile;
    state.agefreighter.activeJobDigest = activeJobDigest;
    await writeState(workspace, state);
    receipts.push(...await runSequence(workspace, state, [{
      label: `${context}-load`, executable: binary.path,
      args: ["load", "--job-id", jobId, jobFile], contract: "required", jobId,
    }], runner));
  }
  const failure = firstFailure(receipts);
  if (failure) {
    state.status = "blocked";
    state.blockers = [`${failure.executable} evidence ${failure.evidence.outcome}; review ${failure.logFile}`];
    state.nextAction = "Choose retry, reconfigure, abort, or rollback based on preserved state.";
    await writeState(workspace, state);
    await renderDashboard(workspace, state);
    throw new Error(`${context} load failed closed; review ${failure.logFile}`);
  }
  state.agefreighter.completed = true;
  state.status = "on-track";
  state.nextAction = "Run status and verification.";
  appendHistory(state, "load-started", { context, jobIdPresent: true });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return { state, receipts, jobId };
}

export async function runPilot(workspace, { pilotJob, runner, jobId = null } = {}) {
  const state = await readState(workspace);
  requireAttachedJob(state);
  if (!state.readiness.completed || !["READY", "READY WITH REMEDIATION"].includes(state.readiness.outcome)) {
    throw new Error("Pilot requires completed, passing readiness evidence");
  }
  if (!state.pilotJobDigest) throw new Error("Attach the actual pilot configuration with attach-pilot-job before approval");
  if (pilotJob && digest(await readFile(path.resolve(pilotJob), "utf8")) !== state.pilotJobDigest) {
    throw new Error("Pilot configuration differs from the attached, approved pilot job");
  }
  await requireApproval(state, "pilot-write", workspace);
  state.phase = "thin-slice-pilot";
  state.rollbackState = "pilot graph must be retained or safely removable";
  await writeState(workspace, state);
  return loadJob(workspace, state, { jobFile: "pilot-job.yaml", context: "pilot", runner, suppliedJobId: jobId });
}

export async function recordPilotEvidence({ workspace, outcome, evidence }) {
  if (!["accepted", "rejected"].includes(outcome)) throw new Error("pilot outcome must be accepted or rejected");
  const state = await readState(workspace);
  if (state.agefreighter.context !== "pilot" || !state.agefreighter.completed) throw new Error("Pilot evidence requires a completed pilot load");
  const reviewedEvidence = requiredString(evidence, "pilot evidence");
  assertSanitized(reviewedEvidence, "pilot evidence");
  state.pilot = {
    completed: true,
    accepted: outcome === "accepted",
    evidence: reviewedEvidence,
    evidenceDigest: digest(JSON.stringify({ evidence: reviewedEvidence, run: currentRun(state) })),
    run: currentRun(state),
    recordedAt: now(),
  };
  appendHistory(state, "pilot-evidence-recorded", { outcome });
  await writeState(workspace, state);
  return state;
}

export async function runProductionLoad(workspace, { runner, jobId = null } = {}) {
  const state = await readState(workspace);
  requireAttachedJob(state);
  if (!state.readiness.completed || !["READY", "READY WITH REMEDIATION"].includes(state.readiness.outcome)) {
    throw new Error("Production load requires completed, passing readiness evidence");
  }
  if (!state.pilot.completed || !state.pilot.accepted) {
    throw new Error("Production load requires accepted pilot evidence");
  }
  await requireApproval(state, "production-write", workspace);
  state.phase = "production-load";
  state.rollbackState = "pending retained-backup evidence";
  await writeState(workspace, state);
  return loadJob(workspace, state, { jobFile: state.jobFile, context: "production", runner, suppliedJobId: jobId });
}

function requireJobId(state, suppliedJobId) {
  const jobId = suppliedJobId ?? state.agefreighter.jobId;
  if (!jobId) throw new Error("AGEFreighter job ID is required");
  if (!JOB_ID_PATTERN.test(jobId) || jobId !== state.agefreighter.jobId) {
    throw new Error("AGEFreighter job ID must match the active migration run");
  }
  currentRun(state);
  return jobId;
}

export async function inspectStatus(workspace, { runner, jobId = null } = {}) {
  const state = await readState(workspace);
  const resolvedJobId = requireJobId(state, jobId);
  const receipts = await runSequence(workspace, state, [{
    label: "status",
    executable: state.agefreighter.binary.path,
    args: ["status", "--target", state.agefreighter.activeJobFile, resolvedJobId],
    contract: "required",
    jobId: resolvedJobId,
  }], runner);
  const failure = firstFailure(receipts);
  state.agefreighter.jobId = resolvedJobId;
  state.status = failure ? "blocked" : "on-track";
  state.nextAction = failure ? "Review status evidence before deciding whether resume is safe." : "Continue monitoring or verify after completion.";
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  if (failure) throw new Error(`Status failed closed; review ${failure.logFile}`);
  return { state, receipts };
}

export async function resumeMigration(workspace, { runner, jobId = null, binaryPath = null, binaryVersion = null } = {}) {
  const state = await readState(workspace);
  const gate = state.agefreighter.context === "pilot" ? "pilot-write" : "production-write";
  await requireApproval(state, gate, workspace);
  const currentJobDigest = digest(await readFile(path.join(path.resolve(workspace), state.agefreighter.activeJobFile), "utf8"));
  const expectedDigest = state.agefreighter.activeJobDigest;
  if (currentJobDigest !== expectedDigest) throw new Error("Resume refused because the stored job fingerprint changed");
  const currentRepository = await pathFingerprint(state.repository, workspace);
  if (currentRepository !== state.fingerprints.repository) throw new Error("Resume refused because the repository fingerprint changed");
  const resolvedJobId = requireJobId(state, jobId);
  const binary = await requireSameBinary(workspace, state, runner, binaryPath, binaryVersion);
  resetRunEvidence(state);
  state.agefreighter.generation += 1;
  state.agefreighter.completed = false;
  if (state.agefreighter.context === "pilot") {
    state.pilot = { completed: false, accepted: false, evidenceDigest: null };
    for (const approval of state.approvals) {
      if (approval.gate === "production-write") approval.active = false;
    }
  }
  await writeState(workspace, state);
  const receipts = await runSequence(workspace, state, [{
    label: "resume",
    executable: binary.path,
    args: ["resume", "--job", state.agefreighter.activeJobFile, resolvedJobId],
    contract: "required",
    jobId: resolvedJobId,
  }], runner);
  const failure = firstFailure(receipts);
  state.agefreighter.completed = !failure;
  state.status = failure ? "blocked" : "on-track";
  state.nextAction = failure ? "Recheck fingerprints before another resume attempt." : "Monitor status and verify the resumed job.";
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  if (failure) throw new Error(`Resume failed closed; review ${failure.logFile}`);
  return { state, receipts };
}

export async function verifyMigration(workspace, { runner, jobId = null } = {}) {
  const state = await readState(workspace);
  if (state.agefreighter.context !== "production") throw new Error("Automated core verification requires a production load");
  if (!state.agefreighter.completed) throw new Error("Automated core verification requires a committed production load");
  const resolvedJobId = requireJobId(state, jobId);
  state.phase = "verification";
  const reportOutput = uniqueOutput(workspace, "report", "json");
  const receipts = await runSequence(workspace, state, [
    {
      label: "verify",
      executable: state.agefreighter.binary.path,
      args: ["verify", "--target", state.agefreighter.activeJobFile, "--counts", "--integrity", "--require-complete", "--limit", "100", resolvedJobId],
      contract: "required",
      jobId: resolvedJobId,
    },
    {
      label: "report",
      executable: state.agefreighter.binary.path,
      args: ["report", "--target", state.agefreighter.activeJobFile, "--format", "json", "--output", relativeArtifact(workspace, reportOutput), resolvedJobId],
      contract: "required",
      outputFile: reportOutput,
      jobId: resolvedJobId,
    },
  ], runner);
  const failure = firstFailure(receipts);
  state.checks["automated-core"] = {
    status: failure ? "fail" : "pass",
    evidence: failure ? failure.logFile : relativeArtifact(workspace, reportOutput),
    evidenceDigest: digest(JSON.stringify(receipts.map((receipt) => receipt.evidence))),
    owner: "runner",
    run: currentRun(state),
    recordedAt: now(),
  };
  state.goNoGo = { decision: null, digest: null };
  state.status = failure ? "blocked" : "needs-attention";
  state.nextAction = failure
    ? "Resolve automated verification failures before go/no-go."
    : "Record workload acceptance, production hardening, and rollback evidence.";
  await atomicWrite(path.join(path.resolve(workspace), state.artifacts.verification), [
    "# Migration Verification",
    "",
    `- Automated core: ${state.checks["automated-core"].status}`,
    `- Workload acceptance: ${state.checks["workload-acceptance"].status}`,
    `- Production hardening: ${state.checks["production-hardening"].status}`,
    "",
  ].join("\n"));
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  if (failure) throw new Error(`Verification failed closed; review ${failure.logFile}`);
  return { state, receipts };
}

export async function recordCheck({ workspace, layer, status, evidence }) {
  if (!CHECK_LAYERS.has(layer)) throw new Error(`Check layer must be one of: ${[...CHECK_LAYERS].join(", ")}`);
  if (!USER_CHECK_LAYERS.has(layer)) throw new Error("automated-core is runner-owned and cannot be overwritten through record-check");
  if (!CHECK_STATUSES.has(status)) throw new Error(`Check status must be one of: ${[...CHECK_STATUSES].join(", ")}`);
  const state = await readState(workspace);
  const reviewedEvidence = requiredString(evidence, "evidence");
  assertSanitized(reviewedEvidence, "check evidence");
  state.checks[layer] = {
    status,
    evidence: reviewedEvidence,
    evidenceDigest: digest(reviewedEvidence),
    run: currentRun(state),
    recordedAt: now(),
  };
  state.goNoGo = { decision: null, digest: null };
  appendHistory(state, "check-recorded", { layer, status });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

export async function recordRollbackEvidence({ workspace, evidence }) {
  const state = await readState(workspace);
  const reviewedEvidence = requiredString(evidence, "rollback evidence");
  assertSanitized(reviewedEvidence, "rollback evidence");
  state.rollback = {
    evidence: reviewedEvidence,
    evidenceDigest: digest(reviewedEvidence),
    run: currentRun(state),
    recordedAt: now(),
  };
  state.rollbackState = "evidence recorded and available for cutover review";
  await writeState(workspace, state);
  return state;
}

export function determineGoNoGo(checks) {
  const statuses = [...CHECK_LAYERS].map((layer) => checks[layer]?.status ?? "unknown");
  if (statuses.some((status) => ["fail", "not-run", "unknown"].includes(status))) return "NO-GO";
  if (statuses.some((status) => status === "approved-exception")) return "CONDITIONAL GO";
  return "GO";
}

export async function generateGoNoGo(workspace) {
  const state = await readState(workspace);
  const checks = Object.fromEntries([...CHECK_LAYERS].map((layer) => [
    layer,
    isCurrentEvidence(state, state.checks[layer]) ? state.checks[layer] : { status: "not-run" },
  ]));
  const decision = determineGoNoGo(checks);
  state.phase = "go-no-go";
  state.status = decision === "NO-GO" ? "blocked" : "needs-attention";
  state.nextAction = decision === "GO"
    ? "Generate the runbook, record rollback evidence, then obtain current cutover approval."
    : "Resolve exceptions or missing evidence before cutover.";
  const report = [
    "# Cutover Go/No-Go",
    "",
    `**Cutover recommendation:** ${decision}`,
    `**Automated core:** ${state.checks["automated-core"].status}`,
    `**Workload acceptance:** ${state.checks["workload-acceptance"].status}`,
    `**Production hardening:** ${state.checks["production-hardening"].status}`,
    "",
  ].join("\n");
  await atomicWrite(path.join(path.resolve(workspace), "go-no-go.md"), report);
  state.goNoGo = {
    decision,
    digest: digest(JSON.stringify({ run: currentRun(state), checks, report })),
    run: currentRun(state),
    generatedAt: now(),
  };
  appendHistory(state, "go-no-go-generated", { decision });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return { state, decision };
}

export async function generateCutoverRunbook({ workspace, rpo, rto, downtime, strategy, trafficSwitch, rollbackWindow }) {
  const state = await readState(workspace);
  const inputs = {
    rpo: requiredString(rpo, "RPO"),
    rto: requiredString(rto, "RTO"),
    downtime: requiredString(downtime, "downtime"),
    strategy: requiredString(strategy, "source-change strategy"),
    trafficSwitch: requiredString(trafficSwitch, "traffic switch"),
    rollbackWindow: requiredString(rollbackWindow, "rollback window"),
  };
  assertSanitized(inputs, "cutover inputs");
  const runbook = [
    "# Neo4j Migration Cutover and Rollback Runbook",
    "",
    `- RPO: ${inputs.rpo}`,
    `- RTO: ${inputs.rto}`,
    `- Accepted downtime: ${inputs.downtime}`,
    `- Source-change strategy: ${inputs.strategy}`,
    `- Traffic switch: ${inputs.trafficSwitch}`,
    `- Rollback window: ${inputs.rollbackWindow}`,
    "",
    "## T-30 minutes",
    "- Fence source writes, run the approved final delta, verify, and review GO evidence.",
    "",
    "## T0",
    `- Switch application traffic using: ${inputs.trafficSwitch}`,
    "- Run critical smoke tests and verify transaction behavior.",
    "",
    "## Rollback",
    "- Restore the approved traffic path and activate retained rollback state.",
    "",
    "## Cleanup",
    `- Observe through the ${inputs.rollbackWindow} rollback window before requesting cleanup.`,
    "",
  ].join("\n");
  await atomicWrite(path.join(path.resolve(workspace), state.artifacts.cutover), runbook);
  state.cutover.runbookDigest = digest(runbook);
  state.cutover.run = currentRun(state);
  state.cutover.rollbackWindow = inputs.rollbackWindow;
  state.phase = "cutover-planning";
  appendHistory(state, "cutover-runbook-generated", { inputDigest: digest(JSON.stringify(inputs)) });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

export async function recordCutover({ workspace, outcome, evidence }) {
  if (!new Set(["completed", "rolled-back", "failed"]).has(outcome)) {
    throw new Error("Cutover outcome must be completed, rolled-back, or failed");
  }
  const state = await readState(workspace);
  if (state.goNoGo.decision !== "GO" || !state.goNoGo.digest || !isCurrentEvidence(state, state.goNoGo) ||
      [...CHECK_LAYERS].some((layer) => !isCurrentEvidence(state, state.checks[layer]))) {
    throw new Error("Cutover completion requires a current GO decision");
  }
  if (!state.cutover.runbookDigest || !isCurrentEvidence(state, state.cutover)) throw new Error("Cutover completion requires a generated runbook");
  if (!state.rollback.evidenceDigest || !isCurrentEvidence(state, state.rollback)) throw new Error("Cutover completion requires rollback evidence");
  const approval = await requireApproval(state, "cutover", workspace);
  const reviewedEvidence = requiredString(evidence, "cutover evidence");
  assertSanitized(reviewedEvidence, "cutover evidence");
  state.cutover.outcome = outcome;
  state.cutover.evidenceDigest = digest(reviewedEvidence);
  state.cutover.approvalId = approval.id;
  state.phase = outcome === "completed" ? "observation-window" : `cutover-${outcome}`;
  state.status = outcome === "completed" ? "on-track" : "blocked";
  state.rollbackState = outcome === "completed" ? "available through the approved rollback window" : "rollback decision recorded";
  appendHistory(state, "cutover-recorded", { outcome, evidenceDigest: state.cutover.evidenceDigest });
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  return state;
}

export async function recordObservation({ workspace, evidence, rollbackWindowSatisfied }) {
  const state = await readState(workspace);
  if (state.cutover.outcome !== "completed" || !isCurrentEvidence(state, state.cutover)) throw new Error("Observation evidence requires completed cutover");
  if (rollbackWindowSatisfied !== true) throw new Error("Cleanup requires explicit rollback-window satisfaction");
  const reviewedEvidence = requiredString(evidence, "observation evidence");
  assertSanitized(reviewedEvidence, "observation evidence");
  state.observation = {
    accepted: true,
    evidence: reviewedEvidence,
    evidenceDigest: digest(reviewedEvidence),
    run: currentRun(state),
    rollbackWindowSatisfiedAt: now(),
  };
  await writeState(workspace, state);
  return state;
}

export async function cleanupMigration(workspace, { runner, jobId = null } = {}) {
  const state = await readState(workspace);
  if (state.cutover.outcome !== "completed" || !isCurrentEvidence(state, state.cutover)) throw new Error("Cleanup requires completed cutover");
  if (!state.observation.accepted || !state.observation.evidenceDigest || !isCurrentEvidence(state, state.observation)) throw new Error("Cleanup requires observation and acceptance evidence");
  if (!state.observation.rollbackWindowSatisfiedAt) throw new Error("Cleanup requires rollback-window satisfaction");
  await requireApproval(state, "cleanup", workspace);
  const resolvedJobId = requireJobId(state, jobId);
  const binary = await requireSameBinary(workspace, state, runner);
  const receipts = await runSequence(workspace, state, [{
    label: "cleanup",
    executable: binary.path,
    args: ["cleanup", "--target", state.agefreighter.activeJobFile, resolvedJobId],
    contract: "required",
    jobId: resolvedJobId,
  }], runner);
  const failure = firstFailure(receipts);
  state.status = failure ? "blocked" : "on-track";
  state.phase = failure ? "cleanup-failed" : "completed";
  state.rollbackState = failure ? state.rollbackState : "expired and cleaned up";
  await writeState(workspace, state);
  await renderDashboard(workspace, state);
  if (failure) throw new Error(`Cleanup failed closed; review ${failure.logFile}`);
  return { state, receipts };
}

export async function renderDiagnostics(workspace, suppliedState = null) {
  const state = suppliedState ?? await readState(workspace);
  const directory = path.join(path.resolve(workspace), "command-output");
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  const cell = (value) => redact(value ?? "not recorded").replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
  const diagnostics = [
    "# Neo4j Migration Diagnostics",
    "",
    "Local evidence index only. This command does not contact a database, rerun a command, resume a job, or authorize writes.",
    "",
    `- Migration status: ${cell(state.status)}`,
    `- Phase: ${cell(state.phase)}`,
    `- Active job ID: ${cell(state.agefreighter.jobId)}`,
    `- Context / runner generation: ${cell(state.agefreighter.context)} / ${state.agefreighter.generation ?? 0}`,
    `- Active job configuration: ${cell(state.agefreighter.activeJobFile ?? state.jobFile)}`,
    `- Active job SHA-256: ${cell(state.agefreighter.activeJobDigest ?? state.jobDigest)}`,
    `- Recorded AGEFreighter version: ${cell(state.agefreighter.binary?.version)}`,
    `- Recorded executable: ${cell(state.agefreighter.binary?.path)}`,
    `- Executable SHA-256: ${cell(state.agefreighter.binary?.sha256)}`,
    `- Graph-data load committed: ${state.agefreighter.completed}`,
    `- Workload acceptance: ${cell(state.checks["workload-acceptance"].status)}`,
    `- Blockers: ${cell(state.blockers.join("; ") || "none recorded")}`,
    `- Next recommended action: ${cell(state.nextAction)}`,
    `- Rollback state: ${cell(state.rollbackState)}`,
    "",
    "A committed graph-data load does not prove Cypher, APOC, custom-function, driver, or application parity. Review application-ledger.md and the workload-acceptance evidence separately.",
    "",
    "## Command attempts",
    "",
    "Each receipt records the executable and argument array, timestamps, elapsed time, exit code, process error/signal, truncation, and evidence classification. The argument array is not a shell command; review paths, approvals, and side effects before any manual execution.",
    "",
    "| Attempt | Exit / process | Evidence | Files |",
    "| --- | --- | --- | --- |",
  ];
  for (const file of files.filter((name) => name.endsWith(".receipt.json"))) {
    const receiptPath = `command-output/${file}`;
    try {
      const receipt = JSON.parse(await readFile(path.join(directory, file), "utf8"));
      if (receipt.schemaVersion !== 1 || typeof receipt.label !== "string" ||
          !Array.isArray(receipt.args) || !receipt.evidence) {
        throw new Error("unsupported receipt");
      }
      const output = receipt.outputFile
        ? `; output: ${cell(receipt.outputFile)} (${receipt.outputAvailable ? "captured" : "not produced"})`
        : "; result in stdout";
      diagnostics.push(
        `| ${cell(receipt.startedAt)} ${cell(receipt.label)} (${cell(receipt.durationMs)} ms) | ${cell(receipt.exitCode)} / ${cell(receipt.errorCode ?? receipt.signal ?? "none")} | ${cell(receipt.evidence.classification)}: ${cell(receipt.evidence.outcome)}; ${cell(receipt.evidence.detail ?? "no additional detail")} | [receipt](${receiptPath})${output} |`,
      );
    } catch {
      diagnostics.push(`| ${cell(file)} | unknown | unreadable or unsupported receipt; do not infer success | [receipt](${receiptPath}) |`);
    }
  }
  if (!files.some((name) => name.endsWith(".receipt.json"))) {
    diagnostics.push("| No structured receipts | not recorded | No command attempted yet, or workspace predates structured receipts. | Review available output below. |");
  }
  diagnostics.push(
    "",
    "## Captured output",
    "",
    "Open the matching .log for separate [stdout] and [stderr] sections. JSON output files contain the tool's machine evidence, not a transcript of every internal SQL statement or per-record transformation.",
    "",
    ...files.filter((name) => !name.endsWith(".receipt.json")).map((file) => `- [${cell(file)}](command-output/${encodeURIComponent(file)})`),
    "",
    "## Safe next steps",
    "",
    "1. Match the failed command and job ID to its receipt, stdout/stderr log, and machine output. Distinguish a nonzero process exit from missing, malformed, incomplete, or truncated evidence.",
    "2. Review the approved mapping and application ledger to identify whether the problem is source extraction, target permissions/loading, data conversion, or application compatibility.",
    "3. Inspect live job status only under the approved access scope. Resume only after reconciling checkpoints, source/configuration/binary identity, and approvals; never rerun load just to reproduce an error.",
    "4. Review and minimize evidence before sharing. Logs and tool reports can contain query text, identifiers, hosts, paths, or business data despite credential redaction. Nothing is uploaded automatically; do not attach the entire workspace.",
    "",
  );
  const report = `${diagnostics.join("\n")}\n`;
  await atomicWrite(path.join(path.resolve(workspace), "diagnostics.md"), report);
  return report;
}

export async function renderDashboard(workspace, suppliedState = null) {
  const state = suppliedState ?? await readState(workspace);
  await renderDiagnostics(workspace, state);
  const dashboard = [
    "# Neo4j Migration Status",
    "",
    `- Migration status: ${state.status}`,
    `- Phase: ${state.phase}`,
    `- AGEFreighter job ID: ${state.agefreighter.jobId ?? "not recorded"}`,
    `- Readiness: ${state.readiness.outcome}`,
    `- Pilot accepted: ${state.pilot.accepted}`,
    `- Automated core: ${state.checks["automated-core"].status}`,
    `- Workload acceptance: ${state.checks["workload-acceptance"].status}`,
    `- Production hardening: ${state.checks["production-hardening"].status}`,
    `- Blockers/unknowns: ${state.blockers.length ? state.blockers.join("; ") : "none recorded"}`,
    `- Next recommended action: ${state.nextAction}`,
    `- Approval needed: ${nextApproval(state)}`,
    `- Resume: ${resumeText(state)}`,
    `- Rollback state: ${state.rollbackState}`,
    "- Diagnostics and captured output: [diagnostics.md](diagnostics.md)",
    "",
  ].join("\n");
  await atomicWrite(path.join(path.resolve(workspace), state.artifacts.dashboard), dashboard);
  return dashboard;
}

function nextApproval(state) {
  if (!approvalFor(state, "access-scope")) return "access-scope";
  if (state.readiness.completed && !approvalFor(state, "pilot-write")) return "pilot-write";
  if (state.pilot.accepted && !approvalFor(state, "production-write")) return "production-write";
  if (state.goNoGo.decision === "GO" && !approvalFor(state, "cutover")) return "cutover";
  if (state.observation.accepted && !approvalFor(state, "cleanup")) return "cleanup";
  return "none currently";
}

function resumeText(state) {
  if (!state.agefreighter.jobId) return "no active AGEFreighter job";
  return `neo4j-migration-runner resume --workspace <workspace> --job-id ${state.agefreighter.jobId}`;
}

function parseOptions(argv) {
  const command = argv[0];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (["no-profile", "rollback-window-satisfied"].includes(key)) {
      options[key.replaceAll("-", "_")] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    options[key.replaceAll("-", "_")] = value;
    index += 1;
  }
  return { command, options };
}

function proposalList(value) {
  return value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

function usage() {
  return `Usage:
  neo4j-migration-runner init --workspace PATH --name NAME [--job JOB | --source-profile REF --target-profile REF --repository PATH]
  neo4j-migration-runner attach-job --workspace PATH --job JOB
  neo4j-migration-runner attach-pilot-job --workspace PATH --job JOB
  neo4j-migration-runner register-proposal --workspace PATH --id ID --version N --file FILE --location SCOPE
  neo4j-migration-runner approve --workspace PATH --gate GATE --scope TEXT [--proposals ID@VERSION,...] [--expires-at ISO]
  neo4j-migration-runner assess --workspace PATH [--sample-size N] [--no-profile]
  neo4j-migration-runner pilot --workspace PATH [--pilot-job JOB] [--job-id ID]
  neo4j-migration-runner record-pilot --workspace PATH --outcome accepted|rejected --evidence TEXT
  neo4j-migration-runner load --workspace PATH [--job-id ID]
  neo4j-migration-runner status|resume|verify --workspace PATH [--job-id ID]
  neo4j-migration-runner record-check --workspace PATH --layer LAYER --status STATUS --evidence TEXT
  neo4j-migration-runner record-rollback --workspace PATH --evidence TEXT
  neo4j-migration-runner go-no-go --workspace PATH
  neo4j-migration-runner cutover-plan --workspace PATH --rpo TEXT --rto TEXT --downtime TEXT --strategy TEXT --traffic-switch TEXT --rollback-window TEXT
  neo4j-migration-runner record-cutover --workspace PATH --outcome completed|rolled-back|failed --evidence TEXT
  neo4j-migration-runner record-observation --workspace PATH --evidence TEXT --rollback-window-satisfied
  neo4j-migration-runner cleanup|dashboard|diagnostics --workspace PATH`;
}

export async function main(argv = process.argv.slice(2)) {
  const { command, options } = parseOptions(argv);
  const workspace = options.workspace;
  switch (command) {
    case "init":
      return initializeMigration({
        workspace,
        name: options.name,
        job: options.job,
        sourceProfile: options.source_profile,
        targetProfile: options.target_profile,
        repository: options.repository,
        mode: options.mode ?? "standard",
      });
    case "attach-job":
      return attachReviewedJob({ workspace, job: options.job });
    case "attach-pilot-job":
      return attachPilotJob({ workspace, job: options.job });
    case "register-proposal":
      return registerProposal({
        workspace,
        id: options.id,
        version: options.version,
        file: options.file,
        location: options.location,
        status: options.status ?? "pending",
      });
    case "approve":
      return recordApproval({
        workspace,
        gate: options.gate,
        scope: options.scope,
        proposals: proposalList(options.proposals),
        expiresAt: options.expires_at ?? null,
      });
    case "assess":
      return assessMigration(workspace, { sampleSize: Number(options.sample_size ?? 25000), includeProfile: !options.no_profile });
    case "pilot":
      return runPilot(workspace, { pilotJob: options.pilot_job, jobId: options.job_id });
    case "record-pilot":
      return recordPilotEvidence({ workspace, outcome: options.outcome, evidence: options.evidence });
    case "load":
      return runProductionLoad(workspace, { jobId: options.job_id });
    case "status":
      return inspectStatus(workspace, { jobId: options.job_id });
    case "resume":
      return resumeMigration(workspace, {
        jobId: options.job_id,
        binaryPath: options.binary_path,
        binaryVersion: options.binary_version,
      });
    case "verify":
      return verifyMigration(workspace, { jobId: options.job_id });
    case "record-check":
      return recordCheck({ workspace, layer: options.layer, status: options.status, evidence: options.evidence });
    case "record-rollback":
      return recordRollbackEvidence({ workspace, evidence: options.evidence });
    case "go-no-go":
      return generateGoNoGo(workspace);
    case "cutover-plan":
      return generateCutoverRunbook({
        workspace,
        rpo: options.rpo,
        rto: options.rto,
        downtime: options.downtime,
        strategy: options.strategy,
        trafficSwitch: options.traffic_switch,
        rollbackWindow: options.rollback_window,
      });
    case "record-cutover":
      return recordCutover({ workspace, outcome: options.outcome, evidence: options.evidence });
    case "record-observation":
      return recordObservation({
        workspace,
        evidence: options.evidence,
        rollbackWindowSatisfied: options.rollback_window_satisfied === true,
      });
    case "cleanup":
      return cleanupMigration(workspace, { jobId: options.job_id });
    case "dashboard":
      return renderDashboard(workspace);
    case "diagnostics":
      return renderDiagnostics(workspace);
    default:
      throw new Error(usage());
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((result) => {
      if (typeof result === "string") process.stdout.write(result);
      else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${redact(error.message)}\n`);
      process.exitCode = 1;
    });
}

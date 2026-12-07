# Neo4j migration transparency and troubleshooting

Read this alongside [the migration workflow](neo4j-agefreighter-migration.md)
before installing AGEFreighter, reviewing a mapping, generating a notebook,
or diagnosing a failed migration.

## Explain the loader choice

AGEFreighter is an open-source CLI that reads source records, maps them into
graph vertices and edges, and manages loading and verification. The plugin
bundles a Node.js orchestration runner, not the AGEFreighter binaries. Neither
component automatically migrates the application.

Explain the tradeoff before asking the user to install anything:

| Path | When it fits | What the user still owns |
| --- | --- | --- |
| AGEFreighter plus the bundled runner | The user wants reviewed mappings, bounded profiling, resumable batches, verification, and approval-bound orchestration on a qualified source/target pair. | Review the mappings, conversion policies, source consistency, application changes, and acceptance evidence. The CLI remains a dependency whose behavior must be inspectable. |
| Native export and bulk loading | The user already has a trusted Neo4j CSV export and AGE-compatible loader, uses `agload` where available, or prefers a reviewed CSV/`COPY`-based staging and import pipeline. | Define and test identities, label metadata, endpoint resolution, type conversion, rejects, checkpoints, verification, and rollback explicitly. Raw PostgreSQL `COPY` alone doesn't translate a Neo4j graph into AGE. |

Don't dismiss a working native process or silently substitute one after a
failure. A native path needs its own approved plan; it doesn't inherit the
runner's resumability, evidence, or approvals. Don't bypass AGE's supported
loading contract by copying arbitrary rows into internal graph tables.

## Separate data conversion from application migration

Present two independent status lines: **graph-data load** and **application
compatibility**. A committed load proves neither query equivalence nor
production readiness.

| Item | What happens |
| --- | --- |
| Source Cypher in a `LoadJob` | Runs against Neo4j to extract records. It isn't an application query translated into AGE Cypher. |
| Nodes, relationships, and properties | Become target vertices, edges, identities, and properties according to explicit or discovered mappings and conversion policies. |
| Application Cypher | Requires a separate inventory, proposed before/after changes, approval, and golden-result tests against the actual target. |
| APOC, GDS, custom procedures/functions, and plugins | Aren't ported by a graph-data load. Inventory each dependency and design, approve, and test its replacement or mark it unresolved. |
| Drivers, transactions, and application-specific behavior | Require separate code and runtime validation. A static `check-cypher` report isn't proof of application parity. |

Keep the application ledger and translation proposals visible throughout the
notebook or CLI session, including when there are no load errors. Report
uninspected dependencies as unknown, not as successfully converted.

## Make each mapping inspectable

Before pilot approval, produce a reviewed mapping explanation alongside the
actual `job.yaml`, plan, and profile evidence. For every vertex/edge mapping,
show:

- The source query, selected records, target label, and projected properties.
- The resumable ordering key separately from the durable business identity.
- Edge direction, endpoint labels, endpoint identity fields, and missing-endpoint
  policy.
- Multi-label behavior, type conversions, malformed-record policy, and any
  discarded or unselected fields.
- One synthetic or approved sanitized source record and its expected target
  representation, plus a controlled fixture that verifies the expectation.

For the workflow's `Person` example, a source row might be:

```json
{"sequence":42,"person_id":"P-42","name":"Ada"}
```

Trace it explicitly:

| Configuration | Meaning |
| --- | --- |
| `keyField: sequence` | `42` orders extraction and advances the committed checkpoint. It isn't automatically the target vertex ID. |
| `idField: person_id` | `P-42` identifies the source entity for identity and endpoint correlation. Don't assume AGE's internal graph ID has this value. |
| `label: Person` | The mapping selects the target vertex label. |
| `properties: {name: name}` | The projected `name` becomes the `name` property. A field used as an identity isn't automatically a copied property in an explicit mapping. |

For an edge, trace both business identities through the configured `start` and
`end` fields and target labels. Validate endpoint integrity, not just row counts.

### Review the released conversion rules

For the qualified AGEFreighter 2.4.2 connector:

- With `multiLabelPolicy: configured`, a returned node's properties are used
  with the configured target label; additional source labels aren't preserved
  automatically. With `reject`, a returned multi-label node is malformed.
- Discovery assigns a node once to its lexicographically first selected label.
  Relationships with endpoints outside the selected labels are omitted. Review
  these choices before treating discovery as a lossless representation.
- Nulls, booleans, signed integers, finite floats, strings, lists, and maps
  convert recursively. Date/time values become strings; durations become
  component objects; points become SRID/coordinate objects.
- Unsupported paths, byte arrays, non-finite numbers, excessive nesting, and
  invalid graph values follow the configured malformed-record policy.
- Mapping queries use separate source read transactions, not one graph-wide
  snapshot. Source fencing or reconciliation remains necessary.

These are connector rules, not a promise that every customer type or graph
model is equivalent on the target. Record the exact reviewed release, policy,
fixture result, and any loss or semantic change. Don't infer a conversion rule
from the fact that the command returned zero.

Use the pinned
[Neo4j connector configuration](https://github.com/rioriost/agefreighter/blob/v2.4.2/docs/reference/configuration.md#neo4j-options)
and [mapping implementation](https://github.com/rioriost/agefreighter/blob/v2.4.2/internal/source/neo4j/mapping.go)
when investigating behavior. If the admitted release changes, verify its rules
instead of extrapolating from these notes.

## Explain commands instead of treating them as magic

| Command | Responsibility | What it doesn't establish |
| --- | --- | --- |
| `validate` | Check the job configuration. | Target connectivity, data equivalence, or application compatibility. |
| `plan` / `agefreighter-tools inspect` | Expose the configured load strategy and source/target shape. | A script containing every internal SQL statement or a completed migration. |
| `doctor` | Diagnose target readiness through the released checks. | Permission to change the target or proof that application queries work. |
| `profile` | Read the approved source scope and report shapes, types, and capacity evidence. | A graph-wide snapshot or exact totals from a bounded sample. |
| `load` / `resume` | Write graph data and migration metadata for the approved job. | Automatic Cypher/APOC/custom-function conversion or production cutover. |
| `status` / `verify` / `report` | Inspect recorded job state and the requested verification evidence. | Application equivalence beyond the checks actually run. |
| `agefreighter-tools check-cypher` | Perform static compatibility analysis using its released catalog. | Rewrite application files or prove runtime equivalence. |

## Keep notebooks transparent

When generating a notebook or script, preserve the same approval boundaries
as the runner. Before each execution cell, explain its purpose, read/write
impact, expected evidence, and exact executable/argument array. After each cell,
show its actual result and the matching local artifact paths.

Use argument arrays without a shell. Let the runner capture its command output;
don't replace it with an unchecked notebook shell invocation. On nonzero exit,
show the failure and diagnostics location and stop dependent cells. Don't
suppress stderr, clear failed-cell output, catch-and-continue into verification,
or rerun `load` just to display a different error.

The runner currently buffers command output with a 16 MiB capture limit; it
doesn't stream live progress. Truncation fails closed. Reports written with
`--output` are separate evidence files. Captured stdout/stderr is not a trace
of every internal transformation, SQL statement, or source record.

If deeper inspection is needed, start with the reviewed mapping, a small
approved fixture, and the pinned connector source. Don't claim that the
notebook generated a native SQL conversion script when it didn't.

## When something fails

First preserve the failed attempt and stop dependent writes. The dashboard
links to `diagnostics.md`, which the runner refreshes alongside its status.
Refresh the local index at any time:

```sh
node <skill-directory>/scripts/neo4j-migration-runner.mjs diagnostics \
  --workspace .agefreighter-migration/customer-graph
```

This command reads local evidence and writes the local report. It doesn't
connect to Neo4j or PostgreSQL, invoke AGEFreighter, resume a job, change
approvals, or upload a support bundle. It also works with older workspaces:
available logs are listed even when structured receipts don't exist.

Each `command-output/*.receipt.json` records the argument array, start/end
times, duration, exit code, process error/signal, truncation, evidence decision,
job ID when available, and stdout/stderr and machine-output paths. Open the
matching `.log` to see separate `[stdout]` and `[stderr]` sections. Attempts
are immutable, so retries don't overwrite the original failure.

| Symptom | Inspect first | Next safe action |
| --- | --- | --- |
| Executable cannot start, is missing, or has changed | Installation/PATH, pinned version/hash, any process error and version receipt. A preflight failure can occur before a CLI receipt exists. | Correct the local dependency with approval when installation is needed; don't bypass binary checks. |
| Configuration or planning failure | Exact argv, stderr, job mapping, and schema findings. | Explain the invalid field or mapping. Re-review changed configuration and renew affected approvals. |
| Target doctor or load failure | PostgreSQL error text, privileges, approved networking, graph state, and job ID. | Distinguish access/readiness problems from data problems. Don't grant broad privileges or delete metadata as a shortcut. |
| Missing endpoint or malformed value | Mapping, identity fields, conversion policy, profile/reject evidence, and a controlled failing fixture. | Reconcile affected records and counts. Don't silently discard records or change error policy. |
| Exit zero but evidence is missing, malformed, incomplete, or truncated | Receipt classification/detail and the actual machine-output file, including whether it was produced. | Keep the workflow blocked until complete evidence is available. |
| Data load committed but application fails | Original query, approved translation, AGE error, driver/result contract, APOC/UDF dependency, and golden-test differences. | Remediate the application track; don't reload graph data without evidence of a data defect. |
| Interrupted or ambiguous load | Local job ID plus approved live `status` inspection and checkpoints. | Reconcile source/configuration/binary identity and authorization before choosing resume, abort, or rollback. |

For a support request, review and share only the relevant receipt, minimized
stdout/stderr, evidence classification, tool/target versions, sanitized mapping,
job context, and expected versus actual behavior. Logs and reports can contain
queries, hostnames, file paths, identifiers, and business data despite credential
redaction. Never attach credentials, raw source records, or the whole workspace
by default. The diagnostics index intentionally links output rather than
embedding all of it.

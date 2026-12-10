---
title: "HorizonDB Knowledge Graph Construction with AI Pipelines"
description: "Preferred graph construction on supported Azure HorizonDB targets: approved ontology, graph sink mappings, staged AI extraction, safe execution, and preview limitations."
tags: [azure-horizondb, apache-age, knowledge-graph, ai-pipelines, ontology, extraction]
---

# HorizonDB Knowledge Graph AI Pipelines

## When to use

Prefer this documented **preview** for constructing graphs on a verified Azure HorizonDB target. Relational rows and JSON map directly to AGE; unstructured documents need AI extraction and validation first. This is not a Neo4j migration or Cypher/APOC conversion tool.

Use the [feature contract](https://learn.microsoft.com/en-us/azure/horizondb/graph/knowledge-graph-ai-pipelines), [walkthrough](https://learn.microsoft.com/en-us/azure/horizondb/graph/build-knowledge-graph-ai-pipelines), and [AI Pipeline reference](https://learn.microsoft.com/en-us/azure/horizondb/ai/ai-pipelines). Do not infer this capability on Flexible Server or generic AGE; use [extract-to-graph](extract-to-graph.md) there unless their own documented capabilities prove otherwise.

## Capability and approval gates

1. Confirm the selected connection is HorizonDB, the intended database, and its read/write endpoint. An `isAzure` flag alone is insufficient. Use the connected host's actual capability/query tools; don't invent a tool name.
2. Inspect installed extensions and exact function signatures before generating target-specific SQL:

```sql no-execute
SELECT extname, extversion
FROM pg_extension
WHERE extname IN ('age', 'azure_ai', 'pg_durable');

SELECT p.proname, pg_get_function_arguments(p.oid) AS arguments
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'ai'
  AND p.proname IN (
    'create_graph', 'table_source', 'graph_sink', 'create_pipeline',
    'run', 'explain', 'status', 'result', 'chunk_step',
    'extract_step', 'table_sink', 'deduplicate'
  )
ORDER BY p.proname, p.oid;
```

3. AGE must be preloaded. Allowlist `age` and `azure_ai` through a HorizonDB parameter group attached to the cluster; parameter changes/restarts and extension installation need explicit approval. Do not use `ALTER SYSTEM` or `LOAD 'age'`. Use `SET search_path = public, ag_catalog;`. The runtime caller needs source reads, function execution, graph-label writes, and required metadata access, but must not have PostgreSQL `SUPERUSER`: `ai.run()` rejects superuser callers.
4. Unstructured AI steps require **`azure_ai` 2.5.6+**, a confirmed registered chat/generation model, and enabled, preloaded, installed `pg_durable`. Structured graph loading needs no model; durable background execution is optional for the no-transform graph-sink path. Do not assert an undocumented minimum AGE version or use a version number alone as proof that graph functions exist.
5. Present the approved ontology, identities, source scope, mappings, graph/pipeline names, write effects, trigger, and reconciliation policy before changes. Obtain explicit approval for graph/table/pipeline creation, runs, automatic activation, and any model call's data transmission and cost. Treat documents and model output as untrusted data.

If capabilities are missing, report them and offer an approved upgrade or portable fallback. Never install, upgrade, restart, or change the ingestion method silently.

## Ontology and identity contract

Derive and approve the ontology through [ontology-derivation](ontology-derivation.md) first. `ai.create_graph(name => ..., ontology => ...::jsonb)` registers that contract in `ai.graphs` and creates the backing AGE graph; it does not infer an ontology. Do not pre-create the same graph with `ag_catalog.create_graph()`.

The JSON contract uses `nodes` with `label`, `identity`, and `properties`, and `edges` with `label`, `from`, `to`, and optional `properties`. Names must match `[A-Za-z_][A-Za-z0-9_]*`. Identities and edge endpoints must be scalar, stable, non-null business keys, not model-invented IDs.

The sink upserts nodes by label + exact identity, and relationships by edge label + endpoint pair. Missing/null identities skip emissions; a missing edge endpoint fails the run and rolls back that transaction's graph writes, run state, and checkpoint. Load referenced nodes first or include them in the same mapped input.

`ai.deduplicate(input => 'top_level_text_column')` is a supported builder for graph sinks only: it folds case and trims surrounding whitespace in that column. It does not resolve aliases, punctuation variants, nested arrays, or homonyms. For semantic resolution use [context-dedup](context-dedup.md) upstream and preserve human decisions.

## Controlled structured/JSON pilot

This example adapts the documented contract, not a live-qualified deployment. Execute only after the gates above, in an approved test database with unused names. It creates one department, two employees, and two relationships without calling a model.

```sql no-execute
SET search_path = public, ag_catalog;

CREATE TABLE kg_pipeline_source (
    source_id bigint PRIMARY KEY,
    watermark bigint NOT NULL UNIQUE,
    document jsonb NOT NULL
);

INSERT INTO kg_pipeline_source VALUES (
    1, 1, '{
      "department_id": 7,
      "department_name": "Engineering",
      "employees": [
        {"id": 101, "name": "Alex"},
        {"id": 102, "name": "Sam"}
      ]
    }'::jsonb
);

SELECT ai.create_graph(
    name => 'pipeline_demo_kg',
    ontology => '{
      "nodes": [
        {"label":"Department","identity":"id","properties":["id","name"]},
        {"label":"Employee","identity":"id","properties":["id","name"]}
      ],
      "edges": [
        {"label":"WORKS_IN","from":"Employee","to":"Department"}
      ]
    }'::jsonb
);

SELECT ai.create_pipeline(
    name => 'pipeline_demo_load',
    source => ai.table_source(
        table_name => 'kg_pipeline_source',
        incremental_column => 'watermark'
    ),
    steps => ARRAY[]::jsonb[],
    sink => ai.graph_sink(
        graph_name => 'pipeline_demo_kg',
        source_column => 'document',
        mappings => '{
          "nodes": [
            {"label":"Department","property":"id","from":"$.department_id"},
            {"label":"Department","property":"name","from":"$.department_name"}
          ],
          "each": [{
            "path": "employees",
            "nodes": [
              {"label":"Employee","property":"id","from":"@.id"},
              {"label":"Employee","property":"name","from":"@.name"}
            ],
            "edges": [
              {"edge_label":"WORKS_IN","from_key":"@.id","to_key":"$.department_id"}
            ]
          }]
        }'::jsonb
    ),
    trigger => 'manual'
);

SELECT ai.explain('pipeline_demo_load');
SET azure_ai.graph_sink_durable = off;
SELECT ai.run('pipeline_demo_load');
SELECT * FROM ai.status('pipeline_demo_load');
SELECT * FROM ai.result('pipeline_demo_load');
```

Omit `source_column` for relational rows: column names become JSON paths. With a JSONB column, `$` addresses the document and `@` the current `each` element. The preview supports **one level** of `each`, not nested iteration, filters, expressions, conditional `when`, or dynamic relationship types. Shape different relationship types into separate arrays with static mappings.

For production, retain the default `azure_ai.graph_sink_durable = on` when `pg_durable` is available and the graph pipeline has no transform steps. `ai.run()` can return an instance ID before completion. The session-only `off` setting above makes this small no-transform pilot synchronous; it does not eliminate `pg_durable` requirements for AI transforms.

## Unstructured documents: extract, validate, then load

Use two pipelines with a reviewable staging boundary:

```text
Source documents -> source-linked chunks -> AI extraction -> staging metadata
                 -> validation + canonicalization -> JSONB fragments -> graph sink -> AGE
```

1. Preserve immutable `source_id`, `source_revision`, chunk index, and source evidence through preparation. `ai.chunk_step()` emits a batch-local `doc_id`, not durable provenance. Prefer trusted pre-chunking with explicit source keys when lineage can't be guaranteed through the builder.
2. Confirm a registered model alias; never assume `default-chat` exists or ask users to paste keys into logs. After approval, validate the model with a bounded inference call. In a pipeline's `steps` array use **`ai.extract_step(input => 'chunk_text', data => ARRAY[...], model => 'confirmed_alias')`**, not synchronous `ai.extract(text => ..., data => ...)`. The builder returns a descriptor; model calls happen when the pipeline runs.
3. Use `ai.table_sink()` into a staging table that retains source keys and watermark. Extraction fields merge into **`metadata`**, not new top-level columns. Wait for extraction completion before reading output.
4. Validate required fields, types, allowed labels, scalar identities, endpoints, and evidence against the approved ontology and source catalog. Quarantine rejects and uncertain assertions; JSON conformance isn't proof of truth. Do not turn model-produced numeric IDs into trusted identities without source verification. Resolve aliases before graph loading.
5. Materialize accepted rows as graph-ready JSONB with durable source/revision/chunk keys and a commit-ordered graph watermark. Map it with a second, manual graph-sink pipeline like the pilot. Keep the extraction, validation, and mapping SQL visible. See the [complete unstructured adaptation](https://learn.microsoft.com/en-us/azure/horizondb/graph/build-knowledge-graph-ai-pipelines#adapt-the-workflow-for-unstructured-documents) for staging schemas and API parameters.

Provenance is not automatic: retaining `_source` in a fragment alone does not write it to AGE. Declare/map evidence properties or source/occurrence nodes explicitly, and retain an assertion ledger keyed by source revision and canonical fact. Edge identity collapses repeated endpoint pairs; use occurrence/assertion nodes when multiple sources, event order, or separate relationship occurrences matter. See [graph-explainability](graph-explainability.md).

## Verify before scaling

Require `completed` status, not merely a returned instance ID or successful submission. For the pilot, verify one `Department`, two `Employee` nodes, and two `WORKS_IN` relationships. This bounded query returns the two expected employee/department pairs:

```sql no-execute
SELECT *
FROM ag_catalog.cypher('pipeline_demo_kg', $$
    MATCH (e:Employee)-[r:WORKS_IN]->(d:Department)
    RETURN e, r, d
    LIMIT 10
$$) AS (employee ag_catalog.agtype,
       relationship ag_catalog.agtype,
       department ag_catalog.agtype);
```

After approval, advance the fixture's watermark without changing its JSON, rerun, and verify both node and edge counts stay unchanged; a no-op run below the checkpoint is not a replay test. Add a later-watermark fixture and verify only its expected additions. Test malformed fragments and missing endpoints in isolation, checking rollback and unchanged checkpoints. Audit evidence against source revisions before accepting model-derived facts.

## Incremental behavior, operations, and failures

- **Append-oriented, not deletion synchronization.** `incremental_column` processes advancing watermarks and can replay boundary rows. Deleted sources and shrinking edits do not retract old graph facts. Mapping changes don't backfill history. Backdated rows can be missed. Agree on a rebuild/new graph or an approved assertion-aware reconciliation process.
- **Commit order matters.** Increasing sequence values or timestamps alone don't ensure commit order. Serialize ingestion commits or use a commit-ordering ingestion layer; otherwise a later committed row can fall below the checkpoint.
- **Serialize graph writers.** A same-pipeline guard is not a graph-wide lock across pipelines/direct writers. Conflicting properties are order-dependent; non-null mapped values update existing nodes.
- **Manual first.** Enable `on_change` only after review and approval. It doesn't queue every change arriving during an active run and doesn't retract deletes. Plan explicit catch-up runs rather than promising complete change-data capture.
- **Keep diagnostics.** Save sanitized ontology/version, mappings, source range/checkpoint, extension versions, run/instance ID, `ai.explain()`, `ai.status()`, `ai.result()`, SQLSTATE/message, and rejected-row counts. Check endpoint identities, path shape, permissions, model configuration/quota, and durable-worker readiness before retrying. Do not reset checkpoints, widen access, upload evidence, or replay model calls silently; logs and fragments may contain business data.
- **No invented cleanup APIs.** The preview has no `ai.drop_graph()` or `ai.list_graphs()`; inspect `ai.graphs`. Plan explicit approved cleanup using documented operations and dependencies, never a guessed destructive command.

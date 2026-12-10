---
title: "Extract to Graph: Apply an Ontology to Build the AGE Graph"
description: "Apply an approved ontology using HorizonDB AI Pipeline graph construction when supported, or portable extraction, entity resolution, and idempotent AGE MERGE loading."
tags: [apache-age, ontology, extraction, deduplication, knowledge-graph, postgresql]
---

# Extract to Graph

## When to use this skill

Use after an ontology is finalized (see `ontology-derivation`) to populate an Apache AGE graph from the user's data. Verify the target before choosing the construction path.

## Choose the construction path

1. **HorizonDB AI Pipelines (preferred on supported HorizonDB targets).** Follow [horizondb-graph-pipelines](horizondb-graph-pipelines.md): register the approved ontology with `ai.create_graph()`, map rows or JSON with `ai.graph_sink()`, and run a manual pilot. Unstructured text first goes through extraction, validation, and canonicalization into a JSONB staging table. Do not silently substitute manual loading when this path is supported.
2. **Agent driven (portable fallback, any PostgreSQL with AGE).** The agent reads source rows, extracts entities and relationships per the finalized ontology, deduplicates, and writes MERGE statements through the MCP query tools. No in-database AI function required.
3. **In-database extraction (version-specific fallback on Azure).** Use the installed extension's documented inference functions for large corpora. HorizonDB `azure_ai` 2.5.6+ uses `ai.extract(text => ..., data => ...)` and `ai.generate(prompt => ...)`; older releases and Flexible Server require checking their own signatures, not assuming parity.

State the selected path and capability evidence. If HorizonDB APIs are absent, explain the missing prerequisite and offer an approved upgrade or the portable fallback. The remaining steps describe the fallback, not the graph sink's implementation. All target writes and model calls require the approval described in the root skill.

## Step 1: Extract into a staging table

Land raw extraction results in a staging table before writing to the graph. Include the source row id for provenance and a confidence value.

```sql no-execute
CREATE TABLE IF NOT EXISTS staging_edges (
    source_id   text NOT NULL,
    from_label  text NOT NULL,
    from_key    text NOT NULL,
    edge_label  text NOT NULL,
    to_label    text NOT NULL,
    to_key      text NOT NULL,
    confidence  real,
    loaded_at   timestamptz DEFAULT now()
);
```

Agent driven: read source rows, extract triples aligned to the ontology labels, and insert them. In-database on Azure: use the version-appropriate extraction function with a prompt built from the finalized ontology. For structured sources, map columns directly and derive edges from foreign keys, with no LLM step.

## Step 2: Deduplicate (strategy ladder, today's tools)

Raw extraction produces aliases. "AKS", "Azure Kubernetes Service", and "the k8s cluster" may be one entity. Canonicalize before writing to the graph. Apply the cheapest strategy that works, escalating only as needed:

- **exact**: group identical strings.
- **normalized**: fold case, whitespace, and punctuation.

```sql no-execute
SELECT lower(regexp_replace(name, '[^a-zA-Z0-9]+', ' ', 'g')) AS norm_key,
       min(name) AS canonical, count(*) AS alias_count
FROM staging_entities
GROUP BY norm_key
HAVING count(*) > 1;
```

- **embedding**: embed entity names and group by vector similarity with pgvector, useful for near duplicates that normalization misses.
- **context grouping**: when names alone are ambiguous, decide using the entity type and neighboring relationships plus a source snippet, not just the surface string. The agent can adjudicate directly, or use the configured generation function to group at scale.

Persist decisions in a canonical map so later runs reuse them, and let a human override win.

```sql no-execute
CREATE TABLE IF NOT EXISTS entity_canonical (
    alias      text PRIMARY KEY,
    canonical  text NOT NULL,
    label      text NOT NULL,
    decided_by text NOT NULL DEFAULT 'auto',
    updated_at timestamptz DEFAULT now()
);
```

Treat a row with `decided_by = 'human'` as authoritative and never overwrite it with an automated decision.

## Step 3: MERGE into AGE

Write canonical entities as vertices and their relationships as edges. Use `MERGE` on the canonical business key so repeated runs do not create duplicates. Carry the source id as a property for provenance.

```sql no-execute
SELECT *
FROM ag_catalog.cypher('incident_kg', $$
    MERGE (i:Incident {id: 'INC-2201'})
      SET i.severity = 'Sev2', i.source_id = 'row-8842'
    MERGE (s:Service {name: 'Checkout'})
    MERGE (i)-[e:AFFECTS]->(s)
      SET e.source_id = 'row-8842'
    RETURN i
$$) AS (incident agtype);
```

Interpolate canonical values safely on the server side. Never concatenate untrusted text into the Cypher body. In agent driven mode, generate one MERGE per canonical fact from the staging table.

## Incremental updates and provenance

For ongoing manual loads, track new, updated, and deleted source revisions explicitly. Keep a processed-revision ledger or a commit-ordered watermark; a timestamp alone can skip late commits. Provenance identifies candidates for reconciliation, but do not delete a shared entity or fact while another source still supports it. Reconcile source-specific assertions first and obtain approval for destructive changes. HorizonDB graph pipelines are append-oriented: deletes and shrinking edits do not retract graph state automatically.

Carry richer provenance than `source_id` alone when answers must be explainable and auditable. See [graph-explainability](graph-explainability.md) for the full provenance property set (`source_kind`, `source_ref`, `extractor`, `confidence`, `ontology_version`) and how to trace any fact back to its source.

## Common Mistakes

1. **[CRITICAL] Skipping dedup**: Writing raw aliases creates duplicate vertices that fragment the graph.
2. **[HIGH] CREATE instead of MERGE**: Non-idempotent load duplicates entities on re-run.
3. **[HIGH] No provenance property**: Without `source_id` on vertices and edges, stale facts cannot be cleaned up.
4. **[HIGH] Assuming API parity**: Inventing `ai.build_graph()`, or treating HorizonDB's supported `ai.deduplicate()` normalization as semantic resolution available on every AGE deployment.
5. **[MEDIUM] Overwriting human decisions**: Letting an automated dedup run replace a manual correction.

## Anti-Hallucination Rules

- Prefer documented graph pipelines on a capable HorizonDB target; do not infer availability from an Azure connection alone.
- Do NOT write extracted entities to the graph before deduplication.
- Do NOT invent node or edge labels outside the finalized ontology.
- Do NOT let an automated dedup decision override an explicit user correction.
- Do NOT assume `azure_ai` function signatures. Verify them against the installed version.

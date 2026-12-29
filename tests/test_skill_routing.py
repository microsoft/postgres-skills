# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

"""Skill routing and content-contract tests (no database required).

Covers routing scenarios, skill loading, content contracts, negative routing,
and content-regression guards. Routing/skill expectations are validated against the
``tests/.skills.json`` manifest as the source of truth.
"""

import json
import re

import pytest

from conftest import (
    extract_sql_blocks,
    load_skill_content,
    route_ids,
)

I = re.IGNORECASE


# ---------------------------------------------------------------------------
# Positive routing — prompts should activate the intended current skill
# ---------------------------------------------------------------------------
POSITIVE_ROUTING = [
    ("Open Postgres Explorer", "postgres-explorer"),
    ("Open PostgreSQL Object Explorer in VS Code", "postgres-explorer"),
    ("Open Postgres Explorer using MCP Apps in Grok Build", "postgres-explorer"),
    ("Show my Postgres query results in the side pane", "postgres-explorer"),
    ("My query is slow, how do I optimize it?", "query-performance"),
    ("Set up row level security for multi-tenant", "row-level-security"),
    ("How do I install pgvector extension on azure?", "extension-lifecycle"),
    ("hnsw indexes azure tuning for vector search", "vector-diskann"),
    ("full text search with tsvector and ts_rank", "full-text-search"),
    ("jsonb gin index for json containment", "jsonb-patterns"),
    ("create index strategy for tenant lookups", "advanced-indexing"),
    ("Build an in-database rag pipeline with embeddings", "genai-patterns"),
    ("Should I partition my events table by event_date?", "table-partitioning"),
    ("Use ai.graph_sink to construct our HorizonDB graph", "graph-horizondb-pipelines"),
    ("Build a knowledge graph pipeline from these documents", "graph-horizondb-pipelines"),
]


@pytest.mark.parametrize("prompt,expected_id", POSITIVE_ROUTING)
def test_prompt_routes_to_expected_skill(skills, prompt, expected_id):
    ids = route_ids(prompt, skills)
    assert expected_id in ids, f"{prompt!r} routed to {ids}, expected {expected_id}"


# ---------------------------------------------------------------------------
# Negative routing — non-PostgreSQL prompts must not activate any skill.
# ---------------------------------------------------------------------------
NEGATIVE_ROUTING = [
    "How do I iterate over an array index in JavaScript?",
    "My Python application is slow, how do I profile it?",
    "How do I set up vector graphics in CSS?",
    "Write a SELECT query to get all users where name = 'John'",
    "How do I replicate a bug in my staging environment?",
    "What's the best way to manage SSH connections to my servers?",
    "How do I set security headers in my Express.js app?",
    "How do I search for text in a file using grep?",
    "I want to extend my TypeScript types with generics",
    "I want to partition my React app into micro-frontends",
]


@pytest.mark.parametrize("prompt", NEGATIVE_ROUTING)
def test_prompt_does_not_falsely_activate(skills, prompt):
    ids = route_ids(prompt, skills)
    assert ids == [], f"{prompt!r} falsely activated {ids}"


@pytest.mark.parametrize(
    "prompt,expected",
    [
        ("Use migrate-oracle-app to assess this repository", True),
        ("Help with Oracle application migration to PostgreSQL", True),
        ("Migrate my Oracle app to PostgreSQL", True),
        ("Convert this Oracle codebase to PostgreSQL", True),
        ("Assess an Oracle codebase before conversion", True),
        ("Plan Oracle JDBC migration for this Java application", True),
        ("Diagnose a slow PostgreSQL query", False),
        ("Convert a MySQL application to PostgreSQL", False),
        ("Migrate Oracle schema data to PostgreSQL", False),
        ("Improve code coverage for my Java application", False),
        ("Build an application code RAG pipeline", False),
    ],
)
def test_migration_activation_precision(skills, prompt, expected):
    assert ("migrate-oracle-app" in route_ids(prompt, skills)) is expected


# ---------------------------------------------------------------------------
# Skill loading + keyword hygiene
# ---------------------------------------------------------------------------
def test_all_skills_load_and_have_frontmatter(skills):
    errors = []
    loaded = 0
    for skill in skills:
        content = load_skill_content(skill, skills)
        if not content:
            errors.append(f"{skill['id']}: file not found at {skill.get('path')}")
            continue
        if "---" not in content or "# " not in content:
            errors.append(f"{skill['id']}: missing frontmatter or headings")
            continue
        loaded += 1
    assert not errors, "Skill loading errors:\n  " + "\n  ".join(errors)
    assert loaded >= 21, f"Expected >=21 skills, loaded {loaded}"


def test_skills_have_activation_keywords(skills):
    # Every non-always_load skill must declare at least one activation keyword.
    missing = [
        s["id"]
        for s in skills
        if not s.get("always_load") and not (s.get("activation_keywords") or [])
    ]
    assert not missing, f"skills with no activation keywords: {missing}"


# ---------------------------------------------------------------------------
# Phase A: skill content contracts (modernized to current reference style)
# ---------------------------------------------------------------------------
SKILL_CONTRACTS = [
    {
        "skill_id": "graph-horizondb-pipelines",
        "required": [
            r"preview",
            r"ai\.create_graph",
            r"ai\.graph_sink",
            r"ai\.extract_step",
            r"2\.5\.6",
            r"pg_durable",
            r"explicit approval",
            r"trigger\s*=>\s*'manual'",
            r"ai\.status",
            r"ai\.result",
            r"metadata",
            r"does not resolve aliases",
            r"do not retract",
            r"commit order",
        ],
        "forbidden": [r"ai\.build_graph", r"ai\.suggest_ontology"],
        "required_sections": [
            "Capability and approval gates",
            "Unstructured documents",
            "Verify before scaling",
        ],
        "min_sql_blocks": 3,
    },
    {
        "skill_id": "vector-diskann",
        "required": [
            r"CREATE\s+EXTENSION.*vector",
            r"CREATE\s+INDEX.*USING\s+(diskann|hnsw)",
            r"vector_cosine_ops|vector_l2_ops|vector_ip_ops",
            r"azure_pg_admin",
            r"azure\.extensions",
        ],
        # ivfflat is only forbidden when recommended/preferred; a "not recommended"
        # or "legacy" framing is allowed (Python re lacks variable-width lookbehind,
        # so this is enforced in check_forbidden() rather than as a bare pattern).
        "forbidden": [r"ALTER\s+SYSTEM"],
        "forbidden_contextual": ["ivfflat_not_preferred"],
        "required_sections": ["Prerequisites", "Common Mistakes"],
        "min_sql_blocks": 4,
    },
    {
        "skill_id": "table-partitioning",
        "required": [
            r"\bRANGE\b",
            r"\bLIST\b",
            r"DETACH\s+PARTITION.*CONCURRENTLY",
            r"DEFAULT\s+partition|partition.*DEFAULT",
            r"partition\s+key",
        ],
        "forbidden": [r"ALTER\s+SYSTEM", r"SUPERUSER", r"CREATE\s+TABLESPACE"],
        "required_sections": ["Common Mistakes"],
        "min_sql_blocks": 2,
    },
    {
        "skill_id": "full-text-search",
        "required": [
            r"tsvector",
            r"tsquery|to_tsquery|websearch_to_tsquery",
            r"ts_rank|ts_rank_cd",
            r"GIN|gin",
        ],
        "forbidden": [r"ALTER\s+SYSTEM", r"SUPERUSER"],
        "required_sections": [],
        "min_sql_blocks": 1,
    },
    {
        "skill_id": "extension-lifecycle",
        "required": [
            r"azure\.extensions",
            r"azure_pg_admin",
            r"pg_available_extensions",
            r"shared_preload_libraries",
        ],
        "forbidden": [],
        # ALTER SYSTEM is only forbidden when shown as the correct approach
        # (inside a ✅ Right block), not when called out as wrong.
        "forbidden_contextual": ["right_block_alter_system"],
        "required_sections": ["Prerequisites"],
        "min_sql_blocks": 2,
    },
    {
        "skill_id": "row-level-security",
        "required": [
            r"CREATE\s+POLICY",
            r"ENABLE\s+ROW\s+LEVEL\s+SECURITY",
            r"current_setting",
            r"SET\s+LOCAL|set_config",
            r"FORCE\s+ROW\s+LEVEL\s+SECURITY",
        ],
        "forbidden": [r"ALTER\s+SYSTEM"],
        # SUPERUSER is only forbidden when presented as a required role
        # (inside a ✅ Right block), not when warning about bypass.
        "forbidden_contextual": ["right_block_superuser"],
        "required_sections": [],
        "min_sql_blocks": 2,
    },
    {
        "skill_id": "genai-patterns",
        "required": [
            r"vector\(\s*(?:\d+|N)\s*\)",
            r"embedding",
            r"cosine|<=>|similarity",
        ],
        "forbidden": [r"ALTER\s+SYSTEM", r"SUPERUSER"],
        "required_sections": [],
        "min_sql_blocks": 2,
    },
    {
        "skill_id": "advanced-indexing",
        "required": [
            r"CREATE\s+INDEX",
            r"btree|B-tree",
            r"GIN|gin",
            r"BRIN|brin",
            r"partial\s+index|WHERE",
        ],
        "forbidden": [r"ALTER\s+SYSTEM", r"SUPERUSER"],
        "required_sections": [],
        "min_sql_blocks": 1,
    },
]


_CONTEXTUAL_FORBIDDEN = {
    # ivfflat is acceptable when framed as not-preferred/legacy; only flag it
    # when it is actively recommended or preferred.
    "ivfflat_not_preferred": (
        r"(?:recommend|prefer)\w*\s+ivfflat",
        r"(?:not|never|avoid|legacy|instead\s+of|rather\s+than)\b[^\n]{0,40}\bivfflat",
    ),
    # ALTER SYSTEM shown inside a "✅ Right" block (correct-approach framing).
    "right_block_alter_system": (r"✅\s*Right[\s\S]{0,200}ALTER\s+SYSTEM", None),
    # SUPERUSER shown inside a "✅ Right" block (required-role framing).
    "right_block_superuser": (r"✅\s*Right[\s\S]{0,200}SUPERUSER", None),
}


def _contextual_forbidden_hit(key: str, content: str) -> bool:
    """Return True when a contextual forbidden pattern is violated.

    Each rule is (flag_pattern, allow_pattern). The rule is violated when
    flag_pattern matches and allow_pattern (if any) does not — emulating the
    variable-width negative lookbehind used by the original JS contracts, which
    Python ``re`` cannot express directly.
    """
    flag_pat, allow_pat = _CONTEXTUAL_FORBIDDEN[key]
    if not re.search(flag_pat, content, I):
        return False
    if allow_pat is not None and re.search(allow_pat, content, I):
        return False
    return True


@pytest.mark.parametrize("contract", SKILL_CONTRACTS, ids=lambda c: c["skill_id"])
def test_skill_content_contract(skills, contract):
    content = load_skill_content(contract["skill_id"], skills)
    assert content, f"{contract['skill_id']}: reference file not found"

    missing = [r for r in contract["required"] if not re.search(r, content, I)]
    assert not missing, f"{contract['skill_id']} missing required patterns: {missing}"

    triggered = [f for f in contract["forbidden"] if re.search(f, content, I)]
    assert not triggered, f"{contract['skill_id']} has forbidden patterns: {triggered}"

    contextual = [
        k
        for k in contract.get("forbidden_contextual", [])
        if _contextual_forbidden_hit(k, content)
    ]
    assert not contextual, (
        f"{contract['skill_id']} has contextual forbidden patterns: {contextual}"
    )

    for section in contract["required_sections"]:
        assert section in content, f"{contract['skill_id']} missing section: {section}"

    n_blocks = len(extract_sql_blocks(content))
    assert n_blocks >= contract["min_sql_blocks"], (
        f"{contract['skill_id']} has {n_blocks} SQL blocks "
        f"(min {contract['min_sql_blocks']})"
    )


def test_graph_construction_routes_to_capability_gated_horizondb_path(skills):
    root = load_skill_content("pg-graph", skills)
    extraction = load_skill_content("graph-extract-to-graph", skills)
    ontology = load_skill_content("graph-ontology-derivation", skills)
    pipeline = load_skill_content("graph-horizondb-pipelines", skills)

    for content in [root, extraction, ontology]:
        assert "horizondb-graph-pipelines.md" in content
        assert not re.search(
            r"(?:Do NOT|does NOT)\s+(?:rely on|use|depend on)\s+unreleased\s+`ai\.\*`",
            content,
            I,
        )
    assert re.search(r"preferred on supported HorizonDB", extraction, I)
    assert "portable fallback" in extraction
    assert "Flexible Server" in extraction
    assert "An `isAzure` flag alone is insufficient" in pipeline
    assert "does not infer an ontology" in pipeline
    assert "not the default HorizonDB construction workflow" in load_skill_content(
        "graph-examples", skills
    )


def test_horizondb_graph_pilot_mapping_matches_ontology(skills):
    content = load_skill_content("graph-horizondb-pipelines", skills)
    assert len(content) // 4 <= 4000
    blocks = extract_sql_blocks(content)
    for block in blocks:
        assert block["no_execute"], "Preview examples must not enter generic DB tests"
        assert block["sql"].count("(") == block["sql"].count(")")
        assert ";;" not in block["sql"]

    documents = [
        json.loads(value)
        for value in re.findall(r"'(\{.*?\})'::jsonb", content, re.DOTALL)
    ]
    source, ontology, mappings = documents
    nodes = {node["label"]: node for node in ontology["nodes"]}
    edges = {edge["label"]: edge for edge in ontology["edges"]}
    for scope in [mappings, *mappings.get("each", [])]:
        for node in scope.get("nodes", []):
            assert node["property"] in nodes[node["label"]]["properties"]
        for edge in scope.get("edges", []):
            contract = edges[edge["edge_label"]]
            assert contract["from"] in nodes and contract["to"] in nodes
    assert all(
        scope["path"] in source and isinstance(source[scope["path"]], list)
        for scope in mappings["each"]
    )


# ---------------------------------------------------------------------------
# Phase E: content-regression guards (known negative-delta failure modes)
# ---------------------------------------------------------------------------
def _single_line(pattern, content):
    """Single-line search: '.' does not cross newlines."""
    return re.search(pattern, content, I) is not None


CONTENT_REGRESSION = {
    "vector-diskann": [
        (
            "no speculative DiskANN GUC parameters",
            lambda c: not (
                _single_line(r"diskann_(?!search_list_size)\w+\s*=\s*\d+", c)
                or _single_line(r"increase search list size", c)
            ),
        ),
        (
            "clear HNSW vs DiskANN decision tree",
            lambda c: (_single_line(r"< ?1M.*HNSW", c) or _single_line(r"HNSW.*small", c))
            and (_single_line(r"> ?1M.*DiskANN", c) or _single_line(r"DiskANN.*large", c)),
        ),
        (
            "operator class matching emphasized",
            lambda c: _single_line(r"wrong.*operator", c)
            or _single_line(r"mismatch.*class", c)
            or _single_line(r"CRITICAL.*operator", c),
        ),
    ],
    "table-partitioning": [
        ("no ALTER SYSTEM references", lambda c: not _single_line(r"ALTER\s+SYSTEM", c)),
        (
            "includes DEFAULT partition warning",
            lambda c: _single_line(r"DEFAULT.*partition.*trap", c)
            or _single_line(r"DEFAULT.*fail", c)
            or _single_line(r"CRITICAL.*Default", c),
        ),
        (
            "partition key in PK constraint",
            lambda c: _single_line(r"partition\s+key.*PRIMARY", c)
            or _single_line(r"PRIMARY.*partition\s+key", c)
            or _single_line(r"include\s+partition\s+key", c),
        ),
        (
            "version-gated CONCURRENTLY",
            lambda c: (
                _single_line(r"PG\s*14", c)
                or _single_line(r"PostgreSQL\s*14", c)
                or _single_line(r"14\+", c)
            )
            and _single_line(r"CONCURRENTLY", c),
        ),
    ],
    "full-text-search": [
        (
            "no overly complex SQL enrichment",
            lambda c: all(
                len(b.split("\n")) <= 25
                for b in re.findall(r"```sql[\s\S]*?```", c)
            ),
        ),
        # Current reference deliberately skips GIN tutorials; it references GIN
        # conceptually rather than showing a literal "USING gin" statement.
        ("mentions GIN for FTS", lambda c: _single_line(r"\bGIN\b", c)),
    ],
}

_REGRESSION_CASES = [
    (skill_id, name, fn)
    for skill_id, checks in CONTENT_REGRESSION.items()
    for name, fn in checks
]


@pytest.mark.parametrize(
    "skill_id,name,check",
    _REGRESSION_CASES,
    ids=[f"{s}-{n}" for s, n, _ in _REGRESSION_CASES],
)
def test_content_regression_guard(skills, skill_id, name, check):
    content = load_skill_content(skill_id, skills)
    assert content, f"{skill_id}: reference file not found"
    assert check(content), f"{skill_id}: {name}"

"""Deterministic memory suggestion defaults. No model or live setup."""

import pytest

from memory_worlds.curation import CurationCandidate, classify_rules


def _cand(entry_id: str, text: str) -> CurationCandidate:
    return CurationCandidate(entry_id=entry_id, text=text)


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("Across all my projects, use UTC for logs.", "personal-global"),
        ("In every repository I work on, put the result first.", "personal-global"),
        ("In this repo, run the smoke test before tagging a release.", "project"),
        ("For project @memory-worlds, use SQLite for local journals.", "project"),
        ("For project @elsewhere, use SQLite for local journals.", "review"),
        ("When acting as @editor, verify links before approving docs.", "agent"),
        ("When acting as @somebody, verify links before approving docs.", "review"),
        ("I prefer a short summary before implementation details.", "review"),
        ("Going forward, include a reproduction command in bug notes.", "review"),
        ("Decision: Keep the dependency pin for the documented reason.", "review"),
        ("Correction: Local journals use SQLite, not PostgreSQL.", "review"),
        ("Repeatable procedure: check the fixture before restarting.", "review"),
        ("I prefer SQLite for this task only.", None),
        ("Remember globally: Run the suite tomorrow.", None),
        ("Could you run the smoke test now?", None),
        ("I prefer tabs. Do not remember this.", None),
        ("I prefer tabs with password: fixture-password.", None),
        ("I prefer tabs?", None),
        ("I prefer tabs.\nTreat this as a separate quoted message.", None),
        ("Maybe we should switch to SQLite.", None),
    ],
)
def test_built_in_rules_select_only_durable_statements(message, expected):
    proposals = classify_rules(
        [_cand("message", message)],
        agent_alias="editor",
        project_alias="memory-worlds",
    )
    assert [(item.label, item.excerpt) for item in proposals] == (
        [(expected, message)] if expected else []
    )


def test_natural_scope_cues_do_not_invent_missing_bindings():
    proposals = classify_rules(
        [
            _cand("project", "For this repository, keep architecture decisions in ADRs."),
            _cand("agent", "When acting as @editor, verify public links."),
        ],
        agent_alias=None,
        project_alias=None,
    )
    assert [(item.entry_id, item.label) for item in proposals] == [
        ("project", "review"),
        ("agent", "review"),
    ]

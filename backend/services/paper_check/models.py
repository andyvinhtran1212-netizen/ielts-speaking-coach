"""Data types for paper_check reports (1412 · D-1876)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Severity = Literal["phải sửa", "nên sửa", "tuỳ anh"]
SEVERITIES: tuple[str, ...] = ("phải sửa", "nên sửa", "tuỳ anh")


@dataclass(frozen=True)
class Finding:
    rule: str
    severity: Severity
    skill: str
    q_num: int | None
    message: str
    location: str
    detail: dict[str, Any] | None = None


@dataclass(frozen=True)
class UncheckedItem:
    """Fourth group: ``không kiểm được`` with explicit reason (never silent skip)."""

    rule: str
    skill: str
    q_num: int | None
    reason: str
    location: str


@dataclass
class CheckReport:
    skill: str
    test_id: str | None
    policy_label: str
    findings: list[Finding] = field(default_factory=list)
    unchecked: list[UncheckedItem] = field(default_factory=list)
    stats: dict[str, Any] = field(default_factory=dict)

    def count_by_severity(self) -> dict[str, int]:
        counts = {sev: 0 for sev in SEVERITIES}
        for item in self.findings:
            counts[item.severity] = counts.get(item.severity, 0) + 1
        counts["không kiểm được"] = len(self.unchecked)
        return counts

    def by_rule(self, rule: str) -> list[Finding]:
        return [item for item in self.findings if item.rule == rule]

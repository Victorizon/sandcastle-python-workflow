"""Retroactive hierarchical ticket renumbering (`01` -> `01.1`, `01.2` -> `01.2.1`).

Safely migrates flat sequential split tickets (e.g. `05-foo.md` with
`**Parent ticket:** feature/01`) into dotted outline IDs while rewriting
all `**Blocked by:**`, `**Parent ticket:**`, and `# <code>:` headers atomically.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

if TYPE_CHECKING:
    from scripts.local_tracker import Ticket

HEADING_CODE_RE = re.compile(r"^(#\s+)(\d+(?:\.\d+)*)(:\s+)", re.MULTILINE)
PARENT_LINE_RE = re.compile(r"^(\*\*Parent ticket:\*\*\s*)(.+?)\s*$", re.MULTILINE)
BLOCKED_LINE_RE = re.compile(r"^(\*\*Blocked by:\*\*\s*)(.+?)\s*$", re.MULTILINE)
CREATED_COMMENT_RE = re.compile(r"->\s*created\s+([A-Za-z0-9._/,\s-]+?)(?:\s*\(|$)", re.MULTILINE)


def _infer_parent_map(tickets: list[Ticket]) -> dict[str, str]:
    by_id = {t.id: t for t in tickets}
    parents: dict[str, str] = {}
    for t in tickets:
        if t.parent_id and t.parent_id in by_id:
            parents[t.id] = t.parent_id
    for t in tickets:
        for match in CREATED_COMMENT_RE.finditer(t.body):
            for tok in match.group(1).split(","):
                cid = tok.strip()
                if cid in by_id and cid not in parents:
                    parents[cid] = t.id
    return parents


def plan_feature_renumber(tickets: list[Ticket]) -> dict[str, str]:
    """Return mapping `{old_id: new_id}` for tickets whose code changes."""
    parents = _infer_parent_map(tickets)
    children_of: dict[str, list[Ticket]] = {}
    roots: list[Ticket] = []
    for t in tickets:
        pid = parents.get(t.id)
        if pid:
            children_of.setdefault(pid, []).append(t)
        else:
            roots.append(t)

    assigned_code: dict[str, str] = {}

    def _assign(ticket: Ticket, code: str) -> None:
        assigned_code[ticket.id] = code
        for idx, child in enumerate(children_of.get(ticket.id, []), start=1):
            _assign(child, f"{code}.{idx}")

    for r in roots:
        _assign(r, r.code)

    return {
        t.id: f"{t.feature}/{assigned_code[t.id]}"
        for t in tickets
        if assigned_code.get(t.id, t.code) != t.code
    }


def _rewrite_ticket_text(text: str, old_id: str, new_id: str, id_map: dict[str, str]) -> str:
    feature = old_id.split("/", maxsplit=1)[0]
    new_code = new_id.rsplit("/", maxsplit=1)[-1]
    updated = HEADING_CODE_RE.sub(rf"\g<1>{new_code}\g<3>", text, count=1)

    def _replace_parent(m: re.Match[str]) -> str:
        raw_parent = m.group(2).strip()
        mapped = id_map.get(raw_parent, raw_parent)
        return f"{m.group(1)}{mapped}"

    updated = PARENT_LINE_RE.sub(_replace_parent, updated, count=1)

    def _replace_blockers(m: re.Match[str]) -> str:
        raw = m.group(2).strip()
        if not raw or raw.lower().startswith("none"):
            return m.group(0)
        out_tokens: list[str] = []
        for tok in re.split(r"[,;]+", raw):
            cleaned = tok.strip()
            if not cleaned:
                continue
            if "/" in cleaned:
                out_tokens.append(id_map.get(cleaned, cleaned))
            else:
                full = f"{feature}/{cleaned}"
                mapped = id_map.get(full)
                out_tokens.append(mapped.rsplit("/", maxsplit=1)[-1] if mapped else cleaned)
        return f"{m.group(1)}{', '.join(out_tokens)}"

    return BLOCKED_LINE_RE.sub(_replace_blockers, updated, count=1)


def renumber_tickets(tickets: list[Ticket], root: Path, *, apply: bool) -> list[tuple[str, str]]:
    """Compute (and optionally apply) dotted renumbering across all features."""
    by_feature: dict[str, list[Ticket]] = {}
    for t in tickets:
        by_feature.setdefault(t.feature, []).append(t)

    full_map: dict[str, str] = {}
    for feat_tickets in by_feature.values():
        full_map.update(plan_feature_renumber(feat_tickets))

    changes = sorted(full_map.items())
    if not apply or not changes:
        return changes

    # Two-phase rename prevents collisions when swapping codes in place.
    staged: list[tuple[Path, Path, str]] = []
    for t in tickets:
        src = root / t.path
        new_id = full_map.get(t.id, t.id)
        new_text = _rewrite_ticket_text(t.body, t.id, new_id, full_map)
        if new_id != t.id:
            new_code = new_id.rsplit("/", maxsplit=1)[-1]
            slug = src.name.split("-", 1)[1]
            dst = src.with_name(f"{new_code}-{slug}")
            tmp = src.with_name(f".renumber-tmp-{src.name}")
            src.rename(tmp)
            staged.append((tmp, dst, new_text))
        elif new_text != t.body:
            src.write_text(new_text, encoding="utf-8")

    for tmp, dst, new_text in staged:
        tmp.rename(dst)
        dst.write_text(new_text, encoding="utf-8")

    return changes


def repoint_downstream_blockers(
    parent: Ticket,
    child_codes: list[str],
    all_tickets: list[Ticket],
    root: Path,
) -> list[str]:
    repointed: list[str] = []
    for candidate in all_tickets:
        if candidate.feature != parent.feature or candidate.id == parent.id:
            continue
        if parent.id not in candidate.blocked_by:
            continue
        next_codes = [b.rsplit("/", maxsplit=1)[-1] for b in candidate.blocked_by if b != parent.id]
        next_codes.extend(child_codes)
        ordered = sorted(
            set(next_codes), key=lambda c: tuple(int(p) for p in c.split(".") if p.isdigit())
        )
        blocked_str = ", ".join(ordered)
        p = root / candidate.path
        updated = BLOCKED_LINE_RE.sub(
            rf"\g<1>{blocked_str}", p.read_text(encoding="utf-8"), count=1
        )
        p.write_text(updated, encoding="utf-8")
        repointed.append(candidate.id)
    return repointed


def create_dotted_subtickets(
    parent: Ticket,
    subtickets: list[dict[str, Any]],
    feature_tickets: list[Ticket],
    root: Path,
) -> tuple[list[str], list[str]]:
    existing_codes = {t.code for t in feature_tickets}
    issues_dir = root / ".scratch" / parent.feature / "issues"
    child_depth = parent.split_depth + 1
    allocated_codes: list[str] = []
    suffix = 1
    while len(allocated_codes) < len(subtickets):
        cand = f"{parent.code}.{suffix}"
        if cand not in existing_codes:
            allocated_codes.append(cand)
        suffix += 1

    created_ids: list[str] = []
    for idx, sub in enumerate(subtickets):
        child_code = allocated_codes[idx]
        title = str(sub.get("title", "")).strip()
        what = str(sub.get("what_to_build", "")).strip()
        raw_criteria: Any = sub.get("acceptance_criteria", [])
        criteria_list = cast(list[Any], raw_criteria) if isinstance(raw_criteria, list) else []
        criteria = [str(c).strip() for c in criteria_list if str(c).strip()]
        raw_deps: Any = sub.get("blocked_by_indexes", [])
        deps_list = cast(list[Any], raw_deps) if isinstance(raw_deps, list) else []
        dep_indexes = [int(i) for i in deps_list if 0 <= int(i) < idx]

        blocker_codes = [b.rsplit("/", maxsplit=1)[-1] for b in parent.blocked_by]
        blocker_codes.extend(allocated_codes[i] for i in dep_indexes)
        ordered = sorted(
            set(blocker_codes), key=lambda c: tuple(int(p) for p in c.split(".") if p.isdigit())
        )
        blocked_str = ", ".join(ordered) if ordered else "None (can start immediately)"
        checklist = "\n".join(f"- [ ] {item}" for item in criteria) or "- [ ] Passes check.py"
        slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:48].rstrip("-") or "subticket"
        md_body = (
            f"# {child_code}: {title}\n\n"
            f"**What to build:** {what}\n\n"
            f"**Parent ticket:** {parent.id}\n\n"
            f"**Blocked by:** {blocked_str}\n\n"
            f"**Status:** ready-for-agent\n\n"
            f"**Split depth:** {child_depth}\n\n"
            f"{checklist}\n"
        )
        (issues_dir / f"{child_code}-{slug}.md").write_text(md_body, encoding="utf-8")
        created_ids.append(f"{parent.feature}/{child_code}")

    return allocated_codes, created_ids

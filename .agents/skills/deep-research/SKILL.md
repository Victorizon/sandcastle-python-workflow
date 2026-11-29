---
name: deep-research
description: "Bounded multi-angle parallel research skill for complex architectural, library, or prior-art questions (e.g., when post-grill researchDepth is `deep` or `deep-synthesis`). Do NOT use for simple factual lookups, bug fixes, or small repo-local refactors."
---

# Deep Research (Bounded Parallel Investigation)

Use this skill for complex, multi-faceted engineering or prior-art questions where a single search pass misses trade-offs or primary sources.

## Rules

1. **Direct vs. Decompose:**
   - Answer simple, single-source questions directly in one pass without spawning subagents.
   - Break complex questions into **3–5 distinct, non-overlapping angles** (for example: *Official Docs & Specs*, *Mature Open-Source Prior Art*, *Known Pitfalls / Security / Scale Limits*, *Migration & Maintenance Cost*).
2. **Parallel Fresh-Context Subagents (Bounded):**
   - Launch one **fresh-context** research subagent per angle in parallel (never fork parent chat history).
   - Cap each subagent to **8–12 search/read steps**.
3. **Primary Sources First:**
   - Prioritize original sources — official documentation, RFCs, source repositories, release notes, and PDFs — over secondary blog summaries or search snippets.
4. **Stall & Recovery Cap:**
   - Stop stalled or repetitive subagents immediately rather than burning tokens.
   - Allow **at most 1 follow-up round** to close concrete evidence gaps or resolve contradictions.
5. **Structured Output (PM-First + Context-Safe):**
   - **Executive Summary:** Exactly **2 plain-English sentences** answering the core question.
   - **Findings by Angle:** Concise bullets with inline source links.
   - **Conflicting Findings & Trade-Offs:** Explicitly call out where sources disagree or where benchmarks/assumptions conflict.
   - **Prior-Art Decision Card (<= 30 lines):** When run as the post-`$grill-me` gate, end with a `<= 30-line` decision card (`adopt | borrow | build`, key constraints, and any new dependency requiring explicit human approval) so downstream Factory Builders never suffer context rot.

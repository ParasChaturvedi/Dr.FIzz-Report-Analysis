Pinned prompt bundles distilled from the five seo-geo skills named in the spec
(Stage 04 Recommend). copywriter.py and narrative.py load these files as the
system prompt for Claude. They are plain text, hold no secrets and stay under
about 6KB each. Edit a bundle here, then restart dfve-engine (files are cached
per process). Every bundle repeats the house rule: no em dashes, no en dashes.

Sources (SKILL.md of each skill, distilled 2026-12-08):
  seo-geo-serp-gap-analyst.md
  seo-geo-citation-reverse-engineer.md
  seo-geo-content-writer-expert.md
  seo-geo-linking-expert.md
  seo-geo-content-evaluator.md

FAQ note (spec, pilot finding): Google removed FAQ rich results for most sites
on 7 May 2026. FAQ blocks and FAQPage markup are kept only so AI engines and
answer engines can extract the answers. Never promise rich results.

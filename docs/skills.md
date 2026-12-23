# Agent skills

Project skills (ADRs, contract changes, phase delivery and others) live in `.claude/skills/` and are tracked.

Third-party skills are installed locally and recorded in `skills-lock.json`; their files are git-ignored so their helper scripts stay out of the repo and out of the app's security scans. Install them with:

```bash
npx skills add mattpocock/skills --skill grill-me --skill grilling
npx skills add pbakaus/impeccable --skill impeccable
npx skills add vercel-labs/agent-skills --skill web-design-guidelines --skill vercel-react-best-practices
npx skills add anthropics/skills --skill web-artifacts-builder --bypass-audit   # reviewed: prompt text, two shell scripts, shadcn component sources
```

| Skill | Source | Used for |
|---|---|---|
| `grill-me`, `grilling` | mattpocock/skills | Design interviews |
| `impeccable` | pbakaus/impeccable (Apache-2.0) | UI critique, audit and redesign (Phase 6) |
| `web-design-guidelines` | vercel-labs/agent-skills | UI code review against the Web Interface Guidelines |
| `vercel-react-best-practices` | vercel-labs/agent-skills | React state, effects and data fetching review |
| `web-artifacts-builder` | anthropics/skills | Standalone single-file HTML mockups |

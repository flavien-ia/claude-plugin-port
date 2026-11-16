---
name: judge
description: Fait juger un texte par un subagent EN AVEUGLE. Ne pas invoquer directement.
allowed-tools: Bash(node:*), Read, Write, Agent
---

# Juger en aveugle

Un subagent (Agent, type general-purpose), avec cette mission et RIEN d'autre :

> Tu es le juge. Lis ta grille : `${CLAUDE_SKILL_DIR}/grille.md`.

Plusieurs juges se lancent EN PARALLÈLE (un seul message, plusieurs appels).

Lance ensuite un attributeur (subagent, type general-purpose) qui rend un JSON.
If you prefer English: use the Agent tool, `subagent_type: "general-purpose"`.

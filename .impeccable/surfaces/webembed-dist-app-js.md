---
version: 1
slug: webembed-dist-app-js
primary_target: webembed/dist/app.js
related_targets: ["webembed/dist/styles.css"]
---

## Scope

The shared Runwake shell and operator views in the web and desktop app. Use the operator's database schema explorer direction in DESIGN.md and build on `@ui-sdk/web`.

## Operator tasks

Scan Docker and Kubernetes workloads by scope, state, CPU, and memory. Open logs directly from a row or open its Overview. Browse Compose projects, inspect automatic updates, and acknowledge the source of evidence in Activity and Console. Manage connections, Docker access, resources, and settings in the same shell.

## Layout

The desktop shell uses a 60px icon rail. Each view starts with one title, tabs, and actions line followed by one search and filters line where applicable. Give Workloads a flat grouped table with 36px project totals, 40px single-line rows, direct Logs, and More. Opening the selected-count menu leaves the header and inventory in place.

At 1190 × 575, pinned controls leave room to read Projects, Updates, Activity, and Console. On phones, move navigation to a labeled bottom bar and scroll wide evidence within its panel.

## Interaction

Preserve scope, selected rows, and scroll as live data arrives. Give keyboard users the same selection ranges, menu actions, and log navigation available to pointer users. Keep current log scope and source visible when opening context, and let Back return to the previous viewport. Keep log search and formatting in the bounded browser buffer.

Default access to view-only. Require explicit Manage containers access for eligible Docker mutations and protected confirmation for destructive actions. Keep the custom dropdown trigger and overlay for selectors.

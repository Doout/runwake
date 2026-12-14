---
name: Runwake
description: A compact explorer for live Docker and Kubernetes workloads.
colors:
  canvas: "#101214"
  navigation: "#16191c"
  raised: "#1c2024"
  divider: "#2b3035"
  control-border: "#535c65"
  text: "#f1f4f6"
  secondary-text: "#a4adb6"
  accent: "#69dfbf"
  accent-hover: "#8be9d0"
  accent-text: "#10241e"
  healthy: "#83cf7c"
  caution: "#e4b55e"
  failure: "#ed7e85"
typography:
  headline:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "20px"
    fontWeight: 650
    lineHeight: 1.25
  body:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 550
    lineHeight: 1.4
  data:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  control: "6px"
  overlay: "8px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-text}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "34px"
  button-secondary:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "34px"
  field:
    backgroundColor: "{colors.navigation}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "0 10px"
    height: "34px"
  navigation:
    backgroundColor: "{colors.navigation}"
    textColor: "{colors.secondary-text}"
    width: "60px"
  workload-row:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text}"
    height: "40px"
  project-row:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.text}"
    height: "36px"
---

<!--
THESIS: Treat runtime inventory as a schema explorer. Keep workloads and their evidence in a single hierarchy. Skip dashboard card grids.
OWN-WORLD: Graphite planes, hairline group boundaries, native sans labels, and precise 1.7px line icons. Mint marks current position and deliberate actions.
STORY: Find the affected workload, confirm its scope and state, then inspect logs directly or use its action menu.
FIRST VIEWPORT: A 60px icon rail frames a single title, tab, and action line, then one search and filter line. A 36px project total precedes 40px workload rows, each with Logs and More at the right. The page's primary action sits at the upper right when available.
FORM: Operator's database schema explorer, option 4, seed 49f44676. Stage the grouped inventory full height beside the icon rail.
-->

# Design System: Runwake

## Overview

Runwake is a runtime inventory and evidence explorer for late-night troubleshooting. Operators can scan names, scope, state, and current metrics in a single hierarchy. Live updates preserve the current row, scroll position, and action placement.

Use the same shell and controls from `@ui-sdk/web` in the web and desktop app. Keep the evidence surface dominant in Workloads, Projects, Updates, Resources, Connections, Settings, and Activity.

## Colors

Use graphite for the canvas, navigation, and raised groups. One-pixel dividers mark structure. White carries names and values, while neutral gray supports metadata, labels, and inactive controls.

Mint marks active navigation, focus, and primary actions. Solid mint buttons use dark text. Green signals confirmed health or success, amber signals attention, and red signals failure or destructive action. Pair state colors with a label or accessible equivalent.

## Typography

Use the native system sans stack at 13–14px for labels, runtime identities, and ordinary values. Use a 20px title once per surface. Align measurements and counts with tabular figures. Reserve monospace for logs, configuration, and metrics that benefit from fixed-width alignment.

## Layout

Use a 60px desktop icon rail and one content column. Put the title, view tabs, and page actions on one line, then search and filters on one line. Keep header actions in the same slots when their state changes. At 1190 × 575, Projects, Updates, Activity, and Console retain visible controls and a usable evidence viewport.

At 650px and below, switch to labeled bottom navigation, let controls wrap, and scroll wide evidence locally. Keep surface controls and navigation in reach, including when the software keyboard opens. Primary phone controls and navigation use at least 44px targets.

## Elevation & Depth

Use tonal changes and dividers to distinguish the canvas, grouped rows, and toolbars. Reserve shadow for floating menus and dialogs. Keep tables, logs, connection registries, and settings flat.

## Shapes

Use 6px control corners, 8px overlay corners, and square table boundaries. Draw line icons on a shared grid with a 1.7px stroke, including stacked waves for the Runwake mark. Pair unlabeled icon controls with an accessible name and a tooltip.

## Components

### Navigation

Keep the active destination anchored in the same position. Use a quiet background and a narrow mint active mark on the desktop rail. Preserve destination order on phones and show a label for each bottom navigation item.

### Buttons, fields, and menus

Use a solid mint button for the primary action in a decision region. Use raised or transparent controls for secondary actions. Apply a visible mint focus outline without moving surrounding content.

Use the Runwake trigger-and-overlay dropdown for every updated selector. Match the trigger width, retain its size while open, offer search for longer lists, and let the overlay open above when needed. Support type-ahead, arrow keys, Home, End, Enter, and Escape. Multi-select keeps a draft until Apply and restores committed values on Escape. Keep scope and advanced options behind explicit controls.

### Workload inventory

Use 36px project totals above single-line 40px workload rows. Align selection, name and scope, state, CPU, memory, and actions. Name opens Overview, Logs opens the workbench directly, and More contains actions applicable to the row. Keep long labels inspectable and preserve the column layout in a keyboard-accessible local scroller.

Keep bulk actions in the selected-count control within the existing header. Shift-click and Shift+Space select an inclusive range in visible list order. Above twelve targets, preserve the exact count and explain the bulk action limit. Returning from detail restores filters and scroll.

For large inventories, start with connections, then Compose projects or Kubernetes namespaces. Search finds workload matches directly, and Show workloads opens the virtual table. Expose one exact count at the active level and apply discovered rows in place. Fetch large-scope metrics on demand from the workload list.

### Project, update, and resource records

Reuse aligned records for Projects, Updates, and Docker image, volume, and network inventories. Keep connection and scope visible. Project and service views open merged logs with a source label on each record, with source selection for large scopes. Resource details link to observed workload references and label partial inventory or unknown usage.

### Activity and Console

Give the workbench a stable command line, a scrollable evidence area, a position rail, and a reversible match navigator. Keep connection and workload scope visible. Nearby logs opens an eligible event's in-buffer context, identifies its time and source, and preserves the prior viewport. Explain when the requested window is unavailable. Formatting and filtering operate within the bounded browser buffer.

### Connections, Settings, and protected actions

Align connection name, route, access mode, state, and actions in registry rows. Order settings by frequency of use. Use Create administrator on first run and Sign in after setup. Keep form errors near the relevant control and Sign out reachable.

Default Docker connections to View only. Show mutation commands for Manage containers access and keep Compose commands in the selected project or service scope. In confirmations, name the target and consequence, prevent repeat submission, and show errors in the dialog. Give dialogs an accessible name, contain focus, make the background inert, support Escape, and restore focus on close. Keep topology context menus reachable with Shift+F10 and retain their resource name and type.

## Do's and Don'ts

- **Do** keep live counts, current filters, scope, and recovery actions visible.
- **Do** preserve row positions, focus, and scroll during live updates and selection.
- **Do** give each button an explicit type, provide keyboard access, and honor reduced motion.

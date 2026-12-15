# Runwake design

Runwake helps people find workloads, understand their state, and inspect evidence without losing their place. Favor a clear inventory and accessible actions over dashboard decoration. Keep live updates from disrupting selection, focus, or scroll.

## Theme

Use the shared theme variables in `webembed/src/styles/00-foundation-workloads.css`. The light theme uses a pale blue-gray canvas, white surfaces, dark text, and a blue accent. The dark theme uses deep blue surfaces, light text, and a lighter blue accent. Navigation remains deliberately navy in both modes. Honor the saved theme choice, falling back to the system preference and then light. Use blue for active navigation, focus, links, and primary actions. Use green, amber, and red for health and consequences, paired with text or an accessible label.

Use the system sans stack for interface text and monospace for logs, configuration, and other evidence that benefits from fixed-width alignment. Tabular numbers help align metrics and counts. Separate sections with restrained borders and surface changes. Reserve stronger shadows for menus and dialogs.

## Shell and layout

The desktop shell places navigation beside a single main workspace. Navigation uses a full sidebar on wider screens and a compact labeled rail on smaller desktops. At 650px and below, use labeled bottom navigation, move utilities into More, and allow controls to wrap. Keep wide tables and evidence locally scrollable, and keep navigation and important actions reachable when the keyboard is open.

Give each page a clear title and place its relevant actions and filters nearby. Keep connection, scope, state, and recovery actions visible where they matter. Use aligned records for workloads, projects, updates, and resources, with details and logs close to the item being inspected. In Workloads, state counts and tabs lead into search and filters above a grouped inventory table. Row actions include a direct Logs link. Show selection with the checkbox and state with a labeled dot. Preserve the current context when returning from a detail view.

## Controls and interaction

Style controls as part of the app in both themes, including their hover, focus, disabled, and open states. Use a clear primary action and quieter secondary actions. Give icon-only buttons accessible names and tooltips, and keep labels, errors, and destructive consequences clear.

Use the bundled `@ui-sdk/web` components for supported control behavior, and apply Runwake styles to their parts and states. The bundle and upgrade instructions are in `tools/ui-sdk`. Verify keyboard and focus behavior in both web and desktop when changing controls: users should be able to navigate choices, dismiss overlays, and return to their place. Dialogs need an accessible name, contained focus, and focus restoration. Honor reduced motion.

For inventory and evidence views, keep selection and actions predictable, show the scope of an operation, and make long values inspectable. Logs and activity should keep their source and position clear while filtering or navigating matches. Confirm protected actions with the target and consequence, and show errors where they can be resolved.

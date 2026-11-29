# Roadmap

## Next

- **Cook-initiated handback.** A cook can end their assignment and return a
  portable checkpoint to the chief: project-scoped request/response and tool history,
  stage status, progress notes, remaining work and verified code changes or file
  outputs with their source base. The chief keeps the recipe open and can assign
  another cook to continue in a fresh session. Credentials, personal memory and
  unrelated host logs never belong in a checkpoint.
- **Upgrade/migration notes.** Document any state or wire-protocol changes
  alongside future CLI releases.
- **More isolated runtime profiles.** Extend the existing agent-adapter API with
  contributor-maintained runtime bindings and reproducible boundary checks.

## Later

- **Recipe inbox and search.** Filter recipes by cook, project, stage and status;
  archive closed recipes and manage retained artifacts from the TUI.
- **Diff review.** Browse stage changes and the combined recipe diff before
  exporting or opening a PR, with clear conflict/recovery actions.
- **Cook availability windows.** Offer time by project and timezone, pause after
  the current task, and route work using declared capabilities and availability.
- **Reusable recipes.** Save project-scoped task templates for recurring chores
  such as fixing a failing test, reviewing a patch or updating documentation.

These are planned directions, not currently available commands or release dates.

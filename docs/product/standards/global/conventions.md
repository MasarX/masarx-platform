## General development conventions

- **Consistent Project Structure**: Organize files and directories in a predictable, logical structure that team members can navigate easily
- **Clear Documentation**: Maintain up-to-date README files with setup instructions, architecture overview, and contribution guidelines
- **Version Control Best Practices**: Use clear commit messages, feature branches, and meaningful pull/merge requests with descriptions
- **Environment Configuration**: Use environment variables for configuration; never commit secrets or API keys to version control
- **Dependency Management**: Keep dependencies up-to-date and minimal; document why major dependencies are used
- **Code Review Process**: Establish a consistent code review process with clear expectations for reviewers and authors
- **Testing Requirements**: Define what level of testing is required before merging (unit tests, integration tests, etc.)
- **Feature Flags**: Use feature flags for incomplete features rather than long-lived feature branches
- **Changelog Maintenance**: Keep a changelog or release notes to track significant changes and improvements

## Configuration, contracts and runtime

- Keep each rule or value in one source. Read deployment and tenant differences and operator-tunable values from configuration. Store business rules as versioned, schema-validated records with actor, timestamp and change reason. Reject invalid records with the row identifier. Keep durable state in shared storage and keep modules focused, with clear names and comments that explain decisions.
- Validate inputs where data enters an API, import or configuration loader. Version contracts used by independent consumers and phase breaking changes across releases. Server-side authorization is a [hard limit in AGENTS.md](../../../../AGENTS.md#must-follow-coding-rules). Paginate growing lists, avoid per-row queries and use query plans to justify indexes.
- Store instants in UTC and convert them to the user's time zone for display. Store future schedules as local time and an IANA time-zone name. Make jobs and inbound handlers safe to repeat by using deduplication keys. Set outbound call timeouts and a finite retry limit with backoff. Give users safe errors with a recovery action where available.

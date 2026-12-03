# Executor provenance

This directory integrates the MIT-licensed IssueRelay executor from
`BANG404/IssueRelay` at `6a30dc997b53ff822566d4ee23e70b9384ed8743`. This
is the revision used by the existing worker release before the cutover.
The source and tests are bundled so Software Factory builds and owns both
the controller and new worker attempts.

Use Node 24, run `npm ci && npm test && npm run build` in this directory,
and keep the license and provenance when updating the integrated engine.
Existing jobs retain the version of their worker entrypoint recorded at
creation.

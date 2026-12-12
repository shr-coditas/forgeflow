# Target repository knowledge

Inspect actual package versions and existing conventions before editing.
The expected target ecosystem is Node.js 22, Fastify 5, Prisma, Zod, JWT,
React, React Router 7, and Sunset UI. Do not install or upgrade packages merely
because this document names them.

- Preserve Fastify route/plugin boundaries, schemas, error conventions, and
  authentication/authorization hooks. Test unauthenticated and invalid-input paths.
- Follow the existing Prisma schema and generated-client setup. Do not run
  destructive migrations or production database operations. Dependencies and
  lifecycle scripts require trusted setup; the developer cannot rewrite them.
- Parse untrusted payloads with the repository's validation conventions. Avoid
  raw SQL interpolation and leaking internal errors or credentials.
- Validate JWT signatures and configured algorithms; never treat decoding as
  authentication. Respect authorization on each protected resource.
- Follow existing React component, routing, data-loading, accessibility, and
  styling patterns. Preserve loading, error, and empty states.
- For Sunset UI, inspect existing imports and usage. Add official organizer
  documentation to a local file and include it in `knowledgeFiles`. If APIs cannot
  be established from the repository or supplied docs, ask a clarification.
  Do not invent package names, props, components, or version compatibility.
- Existing tests and validation commands remain immutable to developer tools.
  The current factory is conservative: jobs requiring dependency, migration,
  manifest, or test updates need trusted setup or a later dedicated workflow.

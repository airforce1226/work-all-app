# Review controls

- **Authentication and sessions.** Check independent authorization for administrative actions, login rate limits, non-enumerating responses, safe defaults, directory TLS, token validation, session expiry and revocation, browser storage and request forgery defenses.
- **Access boundaries.** Check unauthenticated routes, tenant and object authorization, impersonation restrictions and the origin of trusted proxy or identity headers. For regressions, exercise ordinary application entry points with synthetic accounts representing each role.
- **Input and data handling.** Check query parameter binding, request field allowlists, output escaping, upload and download validation, outbound destination validation, sensitive caching, redaction and error handling.
- **Gateway and runtime.** Check the intended exposure path, trusted proxy boundaries, response headers, request size and rate limits, container privileges and write access, internal networks, and secret and database access.
- **Build and supply chain.** Check dependency locks, image digests, scan gates in the actual pipeline paths, exception expiry, component inventories, and promotion of tested artifacts.
- **Operating evidence.** Check who can read or modify audit logs, alert routing, retention, recovery tests and the handling of personal data. Mark a control supplied by code separately from a control confirmed in operation.

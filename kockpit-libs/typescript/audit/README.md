# Kockpit TypeScript audit SDK

`@kockpit/audit` creates and correlates Kockpit audit reports in Node.js.
It groups events into spans, supports filtered HTTP events, and sends reports
through an application-provided transport. The package is private while its
integration in Kockpit is being evaluated.

Reports are sent from a bounded in-memory queue on a best-effort basis.
Invalid or excess indexed tags are skipped, and an invalid request ID is
replaced with a generated UUID. The `run()` method uses the current time when
its start timestamp is invalid. These cases are reported through `onDiagnostic`.
Event admission reserves space for the required report fields, including system indexes.
If the serialized report exceeds its byte limit, the SDK drops the most
recently added custom keys first to keep its events and trace ID. It reports this through
`index_budget_exceeded` when the report fits after trimming. The dropped-event
summary keeps its total count when the breakdown does not fit. If even the total
would make the report too large, the SDK emits `truncation_summary_omitted`.
Transport callbacks use the application context captured for each report.
Set the client’s `version` option to identify the application build in the
audit console. The SDK reserves `traceId` for the request ID, `duration` for the
elapsed milliseconds, and `sdk.truncated` for its dropped-event summary.
The incoming HTTP helper indexes the first exchange's URI, method, and status
even when the HTTP event cannot be kept. It writes the status as both a string and an integer for the
audit list and status dashboard.

Undefined object fields are omitted from event data, and undefined array
entries are serialized as `null`.

Run the checks from this directory with Node.js 22 or 24 and pnpm 11.24.0.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

The tests use an in-memory transport and synthetic reports. They cover
serialization with and without gzip, request context isolation, event limits
and failure handling.

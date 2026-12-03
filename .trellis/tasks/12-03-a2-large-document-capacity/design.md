# Design — A2 large-document capacity

## Measurement

Measure the extension host (`process.memoryUsage().rss/heapUsed`) before and after opening representative large ECUC and diff documents. Record the document size, row count and peak. Keep the harness in `src/test/extension` or a script under `scripts/`.

## Limit

- Define one document-size/row-count limit derived from the measurements.
- Enforce it in `src/host/ecucEditorProvider.ts` and the diff panel before building rows.
- Above the limit: clear message and either refusal or read-only, per the decision.
- Keep the limit configurable only if the measurements justify a setting.

## Compatibility

Do not change the row model. The text editor remains the fallback for a refused document.

## Tradeoffs

The cap protects the host but adds a product-visible boundary; document it and test the exact boundary.

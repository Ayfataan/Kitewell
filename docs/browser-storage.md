# Browser storage

Kitewell opens an IndexedDB database before displaying the wallet. It
imports and validates the six former browser preferences, then removes
their localStorage keys after the IndexedDB transaction commits. If
IndexedDB is blocked, the session uses memory and shows a storage notice.

Use Browser storage in the app to see saved collections, export them as
JSON, preview an import, or clear a collection. Imports and migrations
apply transactionally. Imports that use unsupported versions or contain
sensitive values are rejected. History holds up to 50 successful and 50
failed submissions per network and wallet, with a 30-day retention window.
History stores public transaction hashes and failure codes. Wallet secrets,
auth tokens and transaction envelopes are excluded.

The preference helpers keep their synchronous interface using the
available snapshot. Writes and history updates go through the shared
async store. Browser tabs refresh preferences after another tab commits a
change.

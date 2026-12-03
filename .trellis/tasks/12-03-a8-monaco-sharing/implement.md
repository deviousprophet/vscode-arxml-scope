# Implementation — A8 Monaco sharing

1. Add a build spike for ESM/splitting or a shared asset.
2. Verify CSP, nonce, worker and source maps in both pages.
3. Measure VSIX size and cold boot.
4. Keep or revert with the numbers recorded.
5. Run the editor/diff preview and full gates.
6. Rollback: restore the two IIFE bundles.

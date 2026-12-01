# Verified candidate handoff

Make candidate delivery part of the default supervisor instructions for repository writes. Use the existing retained candidate and integration journal; no extra command, manifest, or host authority.

- [x] The normal build supervisor contract specifies path ownership, digest verification before placement, delivery recovery without regeneration, and review and tests bound to the proposed merge tree. Proof: `supervisor-contract.test.ts`.
- [x] Read-only research receives no repository writer instructions. Proof: the same contract test.

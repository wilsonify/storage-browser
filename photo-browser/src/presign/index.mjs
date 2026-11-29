// The shipped presigner.
//
// Two candidates were measured inside workerd (see scripts/bench.mjs and
// ARCHITECTURE.md) for one 48-tile page:
//
//   AWS SDK presigner    median 10 ms (8-12 ms)
//   WebCrypto signer     median  1 ms (0-1 ms)
//
// The SDK path would have spent the entire Workers Free 10 ms CPU budget on
// presigning alone, so it was removed rather than left as an unused branch.
// The surviving implementation is checked against AWS's own SigV4 signer in
// test/presign.test.mjs.

export { createCustomPresigner as createPresigner } from "./custom.mjs";

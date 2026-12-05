// The shipped presigner: one short-lived URL per download.
//
// photo-browser measured the AWS SDK presigner at ~9 ms per URL inside workerd
// versus ~1 ms for the WebCrypto signer, against the Workers Free 10 ms CPU
// budget. This app mints one URL per request rather than a page of them, but the
// measured implementation is kept for the same CPU headroom and because its
// signature is checked against AWS's own signer in test/presign.test.mjs.

export { createCustomPresigner as createPresigner } from "./custom.mjs";

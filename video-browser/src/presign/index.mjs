// The shipped presigner.
//
// One signed URL per playback and one per download is all this application
// needs: the browser streams video bytes straight from S3, so the Worker only
// signs. photo-browser measured the AWS SDK presigner at ~10 ms for 48 URLs
// inside workerd against the Workers Free 10 ms CPU budget, and this WebCrypto
// signer at ~1 ms, so the SDK presigner is not a dependency here at all.
//
// The surviving implementation is checked against AWS's own SigV4 signer in
// test/presign.test.mjs.

export { createCustomPresigner as createPresigner } from "./custom.mjs";

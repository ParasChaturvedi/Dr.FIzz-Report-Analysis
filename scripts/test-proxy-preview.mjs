// QA F-09 re-test 2: /report/preview answers HTTP 404 in production, passes through elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBlocked, config } from "../src/proxy.js";
test("preview harness is blocked only in production", () => {
  assert.equal(previewBlocked({ NODE_ENV: "production" }), true);
  assert.equal(previewBlocked({ NODE_ENV: "development" }), false);
  assert.deepEqual(config.matcher, ["/report/preview", "/report/preview/:path*"]);
});

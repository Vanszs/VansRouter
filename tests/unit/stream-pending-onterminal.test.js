import { describe, it, expect, beforeEach } from "vitest";
import { trackPendingRequest, getActiveProviders } from "../../src/lib/db/repos/usageRepo.js";
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";

describe("stream flush() uses onTerminal instead of stealing sibling pending handles", () => {
  beforeEach(() => {
    // Drain any lingering entries for this test key
    for (let i = 0; i < 5; i++) {
      trackPendingRequest("test-model", "test-prov-conc", "conn-conc", false);
    }
  });

  it("keeps concurrent sibling pending request active when another stream finishes and flushes", async () => {
    const reqA = trackPendingRequest("test-model", "test-prov-conc", "conn-conc", true);
    const reqB = trackPendingRequest("test-model", "test-prov-conc", "conn-conc", true);

    expect(getActiveProviders()).toContain("test-prov-conc");

    const streamB = createPassthroughStreamWithLogger(
      "test-prov-conc",
      null,
      "test-model",
      "conn-conc",
      null,
      null,
      null,
      null,
      null,
      () => reqB.finish(),
    );

    const writer = streamB.writable.getWriter();
    const reader = streamB.readable.getReader();
    const doneReading = (async () => {
      while (!(await reader.read()).done) {}
    })();

    // Emit terminal chunk (triggers finalizeStream -> onTerminal) then close (triggers flush).
    await writer.write(new TextEncoder().encode("data: [DONE]\n\n"));
    await writer.close();
    await doneReading;

    // Req A MUST still be tracked — req B's flush() must NOT have popped req A from the FIFO group.
    expect(getActiveProviders()).toContain("test-prov-conc");

    reqA.finish();
    expect(getActiveProviders()).not.toContain("test-prov-conc");
  });
});

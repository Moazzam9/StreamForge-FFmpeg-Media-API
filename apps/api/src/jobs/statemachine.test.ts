import { describe, expect, it } from "vitest";
import {
  canCancel,
  canRetry,
  failureDisposition,
  isTerminal,
} from "./statemachine.js";

describe("job state machine", () => {
  it("terminal states are completed, dead, cancelled", () => {
    expect(isTerminal("completed")).toBe(true);
    expect(isTerminal("dead")).toBe(true);
    expect(isTerminal("cancelled")).toBe(true);
    for (const s of [
      "queued",
      "probing",
      "transcoding",
      "packaging",
      "failed",
    ] as const) {
      expect(isTerminal(s)).toBe(false);
    }
  });

  it("cancellable: in-flight states plus retry-pending 'failed'", () => {
    for (const s of [
      "queued",
      "probing",
      "transcoding",
      "packaging",
      "failed",
    ] as const) {
      expect(canCancel(s)).toBe(true);
    }
    for (const s of ["completed", "dead", "cancelled"] as const) {
      expect(canCancel(s)).toBe(false);
    }
  });

  it("retryable: failed, dead, cancelled only", () => {
    expect(canRetry("failed")).toBe(true);
    expect(canRetry("dead")).toBe(true);
    expect(canRetry("cancelled")).toBe(true);
    for (const s of [
      "queued",
      "probing",
      "transcoding",
      "packaging",
      "completed",
    ] as const) {
      expect(canRetry(s)).toBe(false);
    }
  });

  describe("failureDisposition", () => {
    const base = {
      currentStatus: "transcoding" as const,
      attemptNo: 1,
      maxAttempts: 3,
      permanent: false,
    };

    it("transient failure with attempts left → retry ('failed')", () => {
      expect(failureDisposition(base)).toBe("retry");
      expect(
        failureDisposition({ ...base, attemptNo: 2, maxAttempts: 3 }),
      ).toBe("retry");
    });

    it("attempts exhausted → dead", () => {
      expect(
        failureDisposition({ ...base, attemptNo: 3, maxAttempts: 3 }),
      ).toBe("dead");
      expect(
        failureDisposition({ ...base, attemptNo: 5, maxAttempts: 3 }),
      ).toBe("dead");
    });

    it("permanent failure → dead on first attempt", () => {
      expect(failureDisposition({ ...base, permanent: true })).toBe("dead");
    });

    it("cancelled job stays cancelled regardless of error type", () => {
      expect(
        failureDisposition({
          ...base,
          currentStatus: "cancelled",
          permanent: true,
          attemptNo: 3,
        }),
      ).toBe("cancelled");
      expect(
        failureDisposition({ ...base, currentStatus: "cancelled" }),
      ).toBe("cancelled");
    });
  });
});

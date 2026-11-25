import { describe, expect, it } from "vitest";
import { errorMessage } from "../src/ui/use-notify.js";

describe("errorMessage", () => {
  it("shows the message of the SDK's bridge error, a plain object that is not an Error", () => {
    const bridgeError = { code: "WORKER_ERROR", message: "forbidden: you cannot change this", details: null };
    expect(errorMessage(bridgeError)).toBe("you cannot change this");
    expect(errorMessage(bridgeError)).not.toContain("[object Object]");
  });

  it("keeps reading Errors and strings, and never stringifies an object without a message", () => {
    expect(errorMessage(new Error("TypeError: bad"))).toBe("bad");
    expect(errorMessage("plain text")).toBe("plain text");
    expect(errorMessage({ code: "X" })).toBe("error");
    expect(errorMessage({ message: "" })).toBe("error");
    expect(errorMessage(null)).toBe("error");
  });
});

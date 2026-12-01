// formatBytes from the Files plugin's tests/ui.spec.tsx and timeAgo from the Studio plugin's, with
// the edges added.
import { describe, expect, it } from "vitest";
import { formatBytes, timeAgo } from "../src/ui/index.js";

describe("formatBytes", () => {
  it("formats bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatBytes(-1)).toBe("");
  });

  it("drops a trailing .0, rounds from 10 up, and stops at GB", () => {
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(9.95 * 1024)).toBe("9.9 KB");
    expect(formatBytes(12.4 * 1024)).toBe("12 KB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3 GB");
    expect(formatBytes(2048 * 1024 ** 3)).toBe("2048 GB");
    expect(formatBytes(Number.NaN)).toBe("");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("timeAgo", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");

  it("says when an idle agent last worked", () => {
    expect(timeAgo("2026-09-24T10:00:00Z", now)).toBe("2h ago");
    expect(timeAgo("2026-09-23T10:00:00Z", now)).toBe("yesterday");
    expect(timeAgo("2026-09-24T11:59:30Z", now)).toBe("just now");
  });

  it("covers minutes, days and no time at all", () => {
    expect(timeAgo("2026-09-24T11:40:00Z", now)).toBe("20 min ago");
    expect(timeAgo("2026-09-20T12:00:00Z", now)).toBe("4d ago");
    expect(timeAgo("2026-09-25T12:00:00Z", now)).toBe("just now");
    expect(timeAgo(null, now)).toBe("");
    expect(timeAgo(undefined, now)).toBe("");
    expect(timeAgo("", now)).toBe("");
    expect(timeAgo("not a time", now)).toBe("");
  });

  it("gives the date after a week", () => {
    expect(timeAgo("2026-09-12T12:00:00Z", now)).toBe(new Date(Date.parse("2026-09-12T12:00:00Z")).toLocaleDateString(undefined, { day: "numeric", month: "short" }));
  });
});

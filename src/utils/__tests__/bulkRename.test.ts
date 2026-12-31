import { describe, expect, it } from "vitest";
import { computeNewNames, DEFAULT_BULK_OPTIONS, statusFor } from "../../components/BulkRenameModal";

const f = (name: string, isDir = false) => ({ name, isDir, modifiedMs: new Date(2026, 11, 25).getTime() });

describe("bulk rename", () => {
  it("numbers with a prefix and keeps extensions", () => {
    const out = computeNewNames([f("홍길동.hwp"), f("김철수.hwp")], { ...DEFAULT_BULK_OPTIONS, pattern: "1반_{n}_{name}" });
    expect(out).toEqual(["1반_01_홍길동.hwp", "1반_02_김철수.hwp"]);
  });
  it("find/replace, date and extension change", () => {
    const out = computeNewNames([f("IMG 001.JPEG")], {
      ...DEFAULT_BULK_OPTIONS,
      pattern: "{date}_{name}",
      find: "img ",
      replace: "",
      extMode: "set",
      extValue: ".jpg",
    });
    expect(out).toEqual(["20261225_001.jpg"]);
  });
  it("folders keep dots in their names", () => {
    expect(computeNewNames([f("v1.2", true)], { ...DEFAULT_BULK_OPTIONS, caseMode: "upper" })).toEqual(["V1.2"]);
  });
  it("flags duplicates, clashes and invalid names", () => {
    const st = statusFor(["a.txt", "a.txt", "b?.txt", "x.txt", "same.txt"], ["1", "2", "3", "4", "same.txt"], new Set(["x.txt"]));
    expect(st).toEqual(["duplicate", "duplicate", "invalid", "exists", "same"]);
  });
});

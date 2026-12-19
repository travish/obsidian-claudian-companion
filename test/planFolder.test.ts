import { describe, expect, it } from "vitest";
import { vaultFolder } from "../src/data/plan";

// Review follow-up on #29: the plan folder setting must stay inside the vault.
describe("vaultFolder", () => {
	it("keeps ordinary vault folders, trimming slashes and spaces", () => {
		expect(vaultFolder("Claude plans")).toBe("Claude plans");
		expect(vaultFolder("  Work/Plans/ ")).toBe("Work/Plans");
		expect(vaultFolder("/Work//Plans/")).toBe("Work/Plans");
		expect(vaultFolder("Work\\Plans")).toBe("Work/Plans");
		expect(vaultFolder("./Work/./Plans")).toBe("Work/Plans");
	});

	it("treats empty and '/' as the vault's top folder", () => {
		expect(vaultFolder("")).toBe("");
		expect(vaultFolder("   ")).toBe("");
		expect(vaultFolder("/")).toBe("");
	});

	it("refuses folders outside the vault", () => {
		expect(vaultFolder("../../outside")).toBeUndefined();
		expect(vaultFolder("Plans/../../outside")).toBeUndefined();
		expect(vaultFolder("..\\outside")).toBeUndefined();
		expect(vaultFolder("Plans/ .. /outside")).toBeUndefined();
		expect(vaultFolder("C:/Users/someone")).toBeUndefined();
		expect(vaultFolder("c:plans")).toBeUndefined();
		expect(vaultFolder("\\\\server\\share")).toBeUndefined();
	});

	it("allows names that only contain dots alongside other text", () => {
		expect(vaultFolder("v1..2")).toBe("v1..2");
		expect(vaultFolder("...plans")).toBe("...plans");
	});
});

// Review follow-up on #45: a drive letter must be caught after "./" and "/" are removed.
describe("vaultFolder drive letters", () => {
	it("refuses a drive letter behind a leading ./ or /", () => {
		expect(vaultFolder("./C:/Users/someone")).toBeUndefined();
		expect(vaultFolder("/C:/Users/someone")).toBeUndefined();
		expect(vaultFolder(".\\C:\\Users\\someone")).toBeUndefined();
		expect(vaultFolder("/ C:/x")).toBeUndefined();
	});

	it("still allows a colon-free folder that starts with a letter", () => {
		expect(vaultFolder("/C/Users")).toBe("C/Users");
	});
});

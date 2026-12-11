/// <reference types="bun" />

import { describe, expect, test } from "bun:test";

import { CONFIG_DEFAULTS } from "../config.js";
import { formatUsageReport } from "../format.js";
import type {
	StandardUsageProvider,
	StandardUsageWindow,
} from "../providers/types.js";

const NOW = Date.now();

function provider(
	overrides: Partial<StandardUsageProvider>,
): StandardUsageProvider {
	return {
		id: "generic",
		displayName: "generic",
		status: "ready",
		windows: [],
		...overrides,
	};
}

function percentWindow(
	id: string,
	percentage: number,
	resetAt?: number,
): StandardUsageWindow {
	return {
		id,
		label: id,
		kind: "daily",
		period: { kind: "calendar", unit: "day" },
		usage: { kind: "percent", usedPercent: percentage },
		percentage,
		...(resetAt === undefined ? {} : { resetAt }),
	};
}

describe("usage report formatting", () => {
	test("empty provider state renders a placeholder", () => {
		expect(formatUsageReport({}, { ...CONFIG_DEFAULTS }, NOW)).toBe(
			"No usage data available.",
		);
	});

	test("ready provider renders header, status, plan, and window metrics", () => {
		const report = formatUsageReport(
			{
				generic: provider({
					plan: "Plus",
					windows: [percentWindow("day", 42, NOW + 3_600_000)],
				}),
			},
			{ ...CONFIG_DEFAULTS },
			NOW,
		);

		expect(report).toContain("Usage stats · 1 provider");
		expect(report).toContain("generic (ready)");
		expect(report).toContain("plan");
		expect(report).toContain("Plus");
		expect(report).toContain("day");
		expect(report).toContain("42% · reset 1h");
		expect(report).not.toContain("last ok");
	});

	test("missing-auth provider renders its status summary", () => {
		const report = formatUsageReport(
			{ openai: provider({ id: "openai", displayName: "openai", status: "missing-auth" }) },
			{ ...CONFIG_DEFAULTS },
			NOW,
		);

		expect(report).toContain("openai (missing-auth)");
		expect(report).toContain("needs auth");
	});

	test("error provider renders its error message", () => {
		const report = formatUsageReport(
			{
				zai: provider({
					id: "zai",
					displayName: "zai",
					status: "error",
					errorMessage: "quota endpoint unavailable",
				}),
			},
			{ ...CONFIG_DEFAULTS },
			NOW,
		);

		expect(report).toContain("zai (error)");
		expect(report).toContain("quota endpoint unavailable");
	});

	test("stale provider data renders a last ok age", () => {
		const report = formatUsageReport(
			{
				deepseek: provider({
					id: "deepseek",
					displayName: "deepseek",
					fetchedAt: NOW - 5 * 60_000,
				}),
			},
			{ ...CONFIG_DEFAULTS },
			NOW,
		);

		expect(report).toContain("deepseek (ready)");
		expect(report).toContain("last ok");
		expect(report).toContain("5m");
	});

	test("detail-only metrics stay out of the report", () => {
		const report = formatUsageReport(
			{
				deepseek: provider({
					id: "deepseek",
					displayName: "deepseek",
					details: [
						{
							key: "balance",
							label: "balance",
							value: { kind: "currency", value: 10.53, currency: "CNY" },
							visibility: "summary",
							priority: 100,
						},
						{
							key: "granted",
							label: "granted",
							value: { kind: "currency", value: 1.23, currency: "CNY" },
							visibility: "detail",
							priority: 80,
						},
					],
				}),
			},
			{ ...CONFIG_DEFAULTS },
			NOW,
		);

		expect(report).toContain("balance");
		expect(report).toContain("¥10.53");
		expect(report).not.toContain("granted");
	});

	test("providers render in preferred sidebar order", () => {
		const providers: Record<string, StandardUsageProvider> = {
			deepseek: provider({ id: "deepseek", displayName: "deepseek", status: "missing-auth" }),
			"opencode-go": provider({ id: "opencode-go", displayName: "opencode-go", status: "missing-auth" }),
			zai: provider({ id: "zai", displayName: "zai", status: "missing-auth" }),
			openai: provider({ id: "openai", displayName: "openai", status: "missing-auth" }),
		};
		const report = formatUsageReport(providers, { ...CONFIG_DEFAULTS }, NOW);

		const orderedTitles = ["openai", "zai", "deepseek", "opencode-go"];
		const positions = orderedTitles.map((title) => report.indexOf(`${title} (`));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((left, right) => left - right));
		expect(report).toContain("Usage stats · 4 providers");
	});
});

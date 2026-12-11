/// <reference types="bun" />

import { describe, expect, test } from "bun:test";

import type { ResolvedUsageConfigV2 } from "../config-types.js";
import type { ValidationResult } from "../providers/contracts.js";
import type { StandardUsageProvider } from "../providers/types.js";
import type { ProviderRuntimeState, RefreshCoordinator } from "../refresh.js";
import { parseUsageConfigV2 } from "../runtime-config.js";
import { createUsageServerDefinition } from "../server-command.js";

const REPLY_INSTRUCTION_MARKER =
	"[Automated report from /usage-stats. Reply to the user with the text above, verbatim, with no extra commentary.]";

const deepseekSnapshot: StandardUsageProvider = {
	id: "deepseek",
	displayName: "deepseek",
	status: "ready",
	windows: [],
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
	fetchedAt: 1_700_000_000_000,
};

function runtimeState(snapshot: StandardUsageProvider): ProviderRuntimeState {
	return {
		id: snapshot.id,
		generation: 1,
		requestSequence: 1,
		status: "ready",
		snapshot,
		lastAttemptAt: snapshot.fetchedAt,
		lastSuccessAt: snapshot.fetchedAt,
		credentialEpoch: 1,
	};
}

function validConfig(ui?: { width?: number }): ResolvedUsageConfigV2 {
	const parsed = parseUsageConfigV2({
		version: 2,
		...(ui ? { ui } : {}),
		providers: { deepseek: {} },
	});
	if (!parsed.ok) throw new Error("Expected valid test config");
	return parsed.value;
}

type CapturedCommand = {
	readonly name: string;
	readonly description?: string;
	readonly execute: (invocation: {
		readonly sessionID: string;
		readonly delivery: "steer" | "queue";
	}) => Promise<void>;
};

type CapturedSynthetic = {
	readonly sessionID: string;
	readonly text: string;
	readonly description?: string;
	readonly delivery?: "steer" | "queue";
};

type MockServerContext = {
	readonly command: {
		readonly transform: (
			callback: (editor: {
				readonly add: (definition: CapturedCommand) => void;
			}) => void,
		) => Promise<{ dispose: () => Promise<void> }>;
	};
	readonly session: {
		readonly synthetic: (input: CapturedSynthetic) => Promise<void>;
	};
};

function createHarness(): {
	readonly commands: CapturedCommand[];
	readonly messages: CapturedSynthetic[];
	readonly context: MockServerContext;
	readonly isRegistrationDisposed: () => boolean;
} {
	const commands: CapturedCommand[] = [];
	const messages: CapturedSynthetic[] = [];
	let registrationDisposed = false;
	const context: MockServerContext = {
		command: {
			transform: async (callback) => {
				callback({
					add: (definition) => {
						commands.push(definition);
					},
				});
				return {
					dispose: async () => {
						registrationDisposed = true;
					},
				};
			},
		},
		session: {
			synthetic: async (input) => {
				messages.push(input);
			},
		},
	};
	return {
		commands,
		messages,
		context,
		isRegistrationDisposed: () => registrationDisposed,
	};
}

function stubCoordinator(options?: {
	readonly states?: readonly ProviderRuntimeState[];
	readonly refreshAll?: () => Promise<void>;
	readonly onDispose?: () => void;
}): RefreshCoordinator {
	return {
		refreshAll: options?.refreshAll ?? (async () => undefined),
		refreshProvider: async () => undefined,
		invalidateCredentials: () => undefined,
		reconfigure: () => undefined,
		getStates: () => options?.states ?? [],
		subscribe: () => () => undefined,
		dispose: () => options?.onDispose?.(),
	};
}

describe("usage stats server command", () => {
	test("registers a single usage-stats command and disposes the registration", async () => {
		const harness = createHarness();
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: validConfig() }),
			createRuntimeCoordinator: () => {
				throw new Error("no provider work expected");
			},
		});

		const cleanup = await Reflect.apply(
			definition.setup,
			undefined,
			[harness.context],
		);

		expect(harness.commands.length).toBe(1);
		expect(harness.commands[0]?.name).toBe("usage-stats");
		expect(harness.commands[0]?.description).toContain("usage stats report");
		expect(harness.isRegistrationDisposed()).toBe(false);

		await (cleanup as () => Promise<void>)();
		expect(harness.isRegistrationDisposed()).toBe(true);
	});

	test("refreshes providers and delivers a synthetic usage report", async () => {
		const harness = createHarness();
		let refreshAllCalls = 0;
		let coordinatorCreations = 0;
		const coordinator = stubCoordinator({
			states: [runtimeState(deepseekSnapshot)],
			refreshAll: async () => {
				refreshAllCalls += 1;
			},
		});
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: validConfig() }),
			createRuntimeCoordinator: () => {
				coordinatorCreations += 1;
				return coordinator;
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "queue" });

		expect(coordinatorCreations).toBe(1);
		expect(refreshAllCalls).toBe(1);
		expect(harness.messages.length).toBe(1);
		expect(harness.messages[0]?.sessionID).toBe("session-1");
		expect(harness.messages[0]?.delivery).toBe("queue");
		expect(harness.messages[0]?.description).toBe("Usage stats");
		expect(harness.messages[0]?.text).toContain("Usage stats · 1 provider");
		expect(harness.messages[0]?.text).toContain("deepseek (ready)");
		expect(harness.messages[0]?.text).toContain("¥10.53");
		expect(harness.messages[0]?.text).toContain(REPLY_INSTRUCTION_MARKER);
	});

	test("reuses the coordinator across invocations with an unchanged config", async () => {
		const harness = createHarness();
		let coordinatorCreations = 0;
		let refreshAllCalls = 0;
		const coordinator = stubCoordinator({
			states: [runtimeState(deepseekSnapshot)],
			refreshAll: async () => {
				refreshAllCalls += 1;
			},
		});
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: validConfig() }),
			createRuntimeCoordinator: () => {
				coordinatorCreations += 1;
				return coordinator;
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "queue" });
		await command.execute({ sessionID: "session-1", delivery: "queue" });

		expect(coordinatorCreations).toBe(1);
		expect(refreshAllCalls).toBe(2);
	});

	test("recreates the coordinator when the config changes between invocations", async () => {
		const harness = createHarness();
		let coordinatorCreations = 0;
		let disposals = 0;
		let config = validConfig({ width: 34 });
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: config }),
			createRuntimeCoordinator: () => {
				coordinatorCreations += 1;
				return stubCoordinator({
					onDispose: () => {
						disposals += 1;
					},
				});
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "queue" });
		config = validConfig({ width: 60 });
		await command.execute({ sessionID: "session-1", delivery: "queue" });

		expect(coordinatorCreations).toBe(2);
		expect(disposals).toBe(1);
	});

	test("reports invalid config without starting provider work", async () => {
		const harness = createHarness();
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({
				ok: false,
				issues: [{ path: "version", message: "version must equal 2" }],
			}),
			createRuntimeCoordinator: () => {
				throw new Error("no provider work expected");
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "steer" });

		expect(harness.messages.length).toBe(1);
		expect(harness.messages[0]?.text).toContain("config is invalid");
		expect(harness.messages[0]?.text).toContain(
			"version: version must equal 2",
		);
	});

	test("reports a disabled monitor without starting provider work", async () => {
		const harness = createHarness();
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({
				ok: true,
				value: { ...validConfig(), enabled: false },
			}),
			createRuntimeCoordinator: () => {
				throw new Error("no provider work expected");
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "steer" });

		expect(harness.messages.length).toBe(1);
		expect(harness.messages[0]?.text).toContain("disabled");
	});

	test("reports an empty provider list without starting provider work", async () => {
		const harness = createHarness();
		const parsed = parseUsageConfigV2({ version: 2, providers: {} });
		if (!parsed.ok) throw new Error("Expected valid empty config");
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: parsed.value }),
			createRuntimeCoordinator: () => {
				throw new Error("no provider work expected");
			},
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "steer" });

		expect(harness.messages.length).toBe(1);
		expect(harness.messages[0]?.text).toContain("No providers configured");
	});

	test("delivers a failure message when the refresh throws", async () => {
		const harness = createHarness();
		const coordinator = stubCoordinator({
			refreshAll: async () => {
				throw new Error("network down");
			},
		});
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: validConfig() }),
			createRuntimeCoordinator: () => coordinator,
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "queue" });

		expect(harness.messages.length).toBe(1);
		expect(harness.messages[0]?.text).toContain("Usage stats failed");
		expect(harness.messages[0]?.text).toContain("network down");
	});

	test("appends the reply instruction to every delivery path", async () => {
		const harness = createHarness();
		const emptyParsed = parseUsageConfigV2({ version: 2, providers: {} });
		if (!emptyParsed.ok) throw new Error("Expected valid empty config");
		let refreshShouldThrow = false;
		const coordinator = stubCoordinator({
			states: [runtimeState(deepseekSnapshot)],
			refreshAll: async () => {
				if (refreshShouldThrow) throw new Error("network down");
			},
		});
		let config: ValidationResult<ResolvedUsageConfigV2> = {
			ok: false,
			issues: [{ path: "version", message: "version must equal 2" }],
		};
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => config,
			createRuntimeCoordinator: () => coordinator,
		});

		await Reflect.apply(definition.setup, undefined, [harness.context]);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");

		await command.execute({ sessionID: "session-1", delivery: "steer" });
		config = { ok: true, value: { ...validConfig(), enabled: false } };
		await command.execute({ sessionID: "session-1", delivery: "steer" });
		config = { ok: true, value: emptyParsed.value };
		await command.execute({ sessionID: "session-1", delivery: "steer" });
		config = { ok: true, value: validConfig() };
		refreshShouldThrow = true;
		await command.execute({ sessionID: "session-1", delivery: "steer" });
		refreshShouldThrow = false;
		await command.execute({ sessionID: "session-1", delivery: "steer" });

		expect(harness.messages.length).toBe(5);
		for (const message of harness.messages) {
			expect(message.text.endsWith(`\n\n${REPLY_INSTRUCTION_MARKER}`)).toBe(
				true,
			);
		}
		expect(harness.messages[0]?.text).toContain("config is invalid");
		expect(harness.messages[1]?.text).toContain("disabled");
		expect(harness.messages[2]?.text).toContain("No providers configured");
		expect(harness.messages[3]?.text).toContain("Usage stats failed");
		expect(harness.messages[4]?.text).toContain("Usage stats · 1 provider");
	});

	test("stops all work after cleanup", async () => {
		const harness = createHarness();
		let refreshAllCalls = 0;
		let disposals = 0;
		const coordinator = stubCoordinator({
			states: [runtimeState(deepseekSnapshot)],
			refreshAll: async () => {
				refreshAllCalls += 1;
			},
			onDispose: () => {
				disposals += 1;
			},
		});
		const definition = createUsageServerDefinition({
			readUsageConfig: async () => ({ ok: true, value: validConfig() }),
			createRuntimeCoordinator: () => coordinator,
		});

		const cleanup = await Reflect.apply(
			definition.setup,
			undefined,
			[harness.context],
		);
		const command = harness.commands[0];
		if (!command) throw new Error("Expected usage-stats command");
		await command.execute({ sessionID: "session-1", delivery: "queue" });
		await (cleanup as () => Promise<void>)();
		await command.execute({ sessionID: "session-1", delivery: "queue" });

		expect(refreshAllCalls).toBe(1);
		expect(disposals).toBe(1);
		expect(harness.isRegistrationDisposed()).toBe(true);
		expect(harness.messages.length).toBe(1);
	});
});

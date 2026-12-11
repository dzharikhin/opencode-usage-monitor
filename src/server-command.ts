import { Plugin } from "@opencode/plugin";

import { configFingerprint } from "./config.js";
import type { ResolvedUsageConfigV2 } from "./config-types.js";
import {
	createCredentialResolver,
	type CredentialSourceReaders,
} from "./credentials.js";
import { formatUsageReport } from "./format.js";
import { createProviderCacheV2 } from "./provider-cache.js";
import type { ValidationResult } from "./providers/contracts.js";
import type {
	ProviderId,
	StandardUsageProvider,
} from "./providers/types.js";
import {
	createRefreshCoordinator,
	type RefreshCoordinator,
} from "./refresh.js";
import { readUsageConfigV2 } from "./runtime-config.js";
import {
	formatConfigIssues,
	renderConfigFromV2,
	runtimeStatesToProviders,
} from "./runtime-states.js";
import { sanitizeError } from "./sanitize.js";

type ServerCommandContext = Pick<Plugin.Context, "command" | "session">;

type CommandInvocationInput = Readonly<{
	sessionID: string;
	delivery: "steer" | "queue";
}>;

export type UsageServerDependencies = Readonly<{
	readUsageConfig: () => Promise<ValidationResult<ResolvedUsageConfigV2>>;
	createRuntimeCoordinator: (config: ResolvedUsageConfigV2) => RefreshCoordinator;
}>;

/**
 * The server entry cannot read the OpenCode credential store: the server
 * plugin context exposes only `credential.activate`. Env-source credentials
 * still resolve through the default candidate order (opencode entries are
 * tried first and simply miss here), so providers configured with env
 * candidates refresh live while opencode-only providers surface their
 * missing-auth status in the report.
 */
const SERVER_CREDENTIAL_READERS: CredentialSourceReaders = {
	readOpenCodeEntry: async () => undefined,
	readEnv: (name: string) => process.env[name],
};

const DEFAULT_SERVER_DEPENDENCIES: UsageServerDependencies = {
	readUsageConfig: () => readUsageConfigV2(),
	createRuntimeCoordinator: (config) =>
		createRefreshCoordinator({
			providers: config.providers,
			policy: { ...config.refresh, mode: "manual" },
			credentialResolver: createCredentialResolver(SERVER_CREDENTIAL_READERS),
			cache: createProviderCacheV2(),
		}),
};

/**
 * Clients differ in how they render synthetic messages: the TUI shows them,
 * but IDE/ACP clients may only display assistant replies. Posting a
 * synthetic always wakes the agent turn, so every delivered message carries
 * an instruction telling that turn to reply with the payload verbatim. The
 * report therefore stays visible in every client instead of surfacing as an
 * empty turn.
 */
const REPLY_INSTRUCTION =
	"\n\n[Automated report from /usage-stats. Reply to the user with the text above, verbatim, with no extra commentary.]";

/**
 * Registers the `/usage-stats` slash command on the server so every client
 * (TUI, IDE/ACP, SDK) can invoke it. The command re-reads the V2 config on
 * each invocation, refreshes all configured providers on demand, and posts
 * the width-independent report into the session as a synthetic message that
 * the agent turn echoes back to the user.
 */
export function createUsageServerDefinition(
	overrides: Partial<UsageServerDependencies> = {},
): ReturnType<typeof Plugin.define> {
	const dependencies: UsageServerDependencies = {
		...DEFAULT_SERVER_DEPENDENCIES,
		...overrides,
	};
	return Plugin.define({
		id: "usage-monitor",
		async setup(context: ServerCommandContext) {
			let disposed = false;
			let coordinator: RefreshCoordinator | undefined;
			let coordinatorFingerprint: string | undefined;
			let providers: Record<ProviderId, StandardUsageProvider> = {};

			const deliver = async (
				invocation: CommandInvocationInput,
				text: string,
			): Promise<void> => {
				await context.session.synthetic({
					sessionID: invocation.sessionID,
					text: `${text}${REPLY_INSTRUCTION}`,
					description: "Usage stats",
					delivery: invocation.delivery,
				});
			};

			const execute = async (
				invocation: CommandInvocationInput,
			): Promise<void> => {
				if (disposed) return;
				try {
					const result = await dependencies.readUsageConfig();
					if (disposed) return;
					if (!result.ok) {
						await deliver(
							invocation,
							`Usage monitor config is invalid: ${formatConfigIssues(result.issues)}`,
						);
						return;
					}
					const config = result.value;
					if (config.enabled === false) {
						await deliver(invocation, "Usage monitor is disabled.");
						return;
					}
					if (config.providers.length === 0) {
						await deliver(
							invocation,
							"No providers configured for usage monitoring.",
						);
						return;
					}
					const render = renderConfigFromV2(config);
					const fingerprint = configFingerprint(render);
					if (
						coordinator === undefined ||
						coordinatorFingerprint !== fingerprint
					) {
						coordinator?.dispose();
						coordinator = dependencies.createRuntimeCoordinator(config);
						coordinatorFingerprint = fingerprint;
						providers = {};
					}
					if (disposed) return;
					await coordinator.refreshAll();
					if (disposed) return;
					providers = runtimeStatesToProviders(
						coordinator.getStates(),
						providers,
					);
					await deliver(invocation, formatUsageReport(providers, render));
				} catch (error: unknown) {
					if (disposed) return;
					try {
						await deliver(
							invocation,
							`Usage stats failed: ${sanitizeError(error)}`,
						);
					} catch (_deliveryError: unknown) {
						return;
					}
				}
			};

			const registration = await context.command.transform((editor) => {
				editor.add({
					name: "usage-stats",
					description:
						"Refresh usage data and show a usage stats report",
					execute,
				});
			});

			return async () => {
				disposed = true;
				coordinator?.dispose();
				coordinator = undefined;
				providers = {};
				await registration.dispose();
			};
		},
	});
}

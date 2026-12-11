import { CONFIG_DEFAULTS } from "./config.js";
import type { ResolvedUsageConfigV2 } from "./config-types.js";
import type {
	ProviderId,
	StandardUsageProvider,
	UsageMonitorConfig,
} from "./providers/types.js";
import type { ProviderRuntimeState } from "./refresh.js";

export function withPreviousGood(
	next: Record<ProviderId, StandardUsageProvider>,
	previous: Record<ProviderId, StandardUsageProvider>,
): Record<ProviderId, StandardUsageProvider> {
	return Object.fromEntries(
		Object.entries(next).map(([id, provider]) => {
			const previousProvider = previous[id];
			if (
				provider.status !== "error" ||
				previousProvider?.fetchedAt === undefined
			)
				return [id, provider];
			return [id, { ...provider, lastGoodAt: previousProvider.fetchedAt }];
		}),
	);
}

export function runtimeStatesToProviders(
	states: readonly ProviderRuntimeState[],
	previous: Record<ProviderId, StandardUsageProvider>,
): Record<ProviderId, StandardUsageProvider> {
	return withPreviousGood(
		Object.fromEntries(
			states.map((state) => [
				state.id,
				runtimeStateToProvider(state, previous[state.id]),
			]),
		),
		previous,
	);
}

function runtimeStateToProvider(
	state: ProviderRuntimeState,
	previous: StandardUsageProvider | undefined,
): StandardUsageProvider {
	if (state.snapshot) return snapshotForRuntimeState(state, previous);
	const status =
		state.status === "needs_auth"
			? "missing-auth"
			: state.status === "forbidden" || state.status === "unsupported"
				? state.status
				: state.status === "loading" || state.status === "refreshing"
					? "loading"
					: "error";
	return {
		id: state.id,
		displayName: state.id,
		status,
		statusText: state.message,
		errorMessage: state.message,
		windows: [],
		...(previous?.fetchedAt ? { lastGoodAt: previous.fetchedAt } : {}),
	};
}

function snapshotForRuntimeState(
	state: ProviderRuntimeState,
	previous: StandardUsageProvider | undefined,
): StandardUsageProvider {
	const snapshot = state.snapshot;
	if (!snapshot)
		return runtimeStateToProvider({ ...state, snapshot: undefined }, previous);
	if (state.status === "stale")
		return { ...snapshot, staleAt: state.lastAttemptAt ?? Date.now() };
	if (state.status === "refreshing")
		return {
			...snapshot,
			...(previous?.fetchedAt ? { lastGoodAt: previous.fetchedAt } : {}),
		};
	return snapshot;
}

export function renderConfigFromV2(
	config: ResolvedUsageConfigV2,
): Required<UsageMonitorConfig> {
	return {
		...CONFIG_DEFAULTS,
		enabled: config.enabled,
		default_collapsed: config.ui.panel_initial_state === "collapsed",
		refresh_ms: config.refresh.interval_ms,
		request_timeout_ms: config.refresh.timeout_ms,
		show_openai: config.providers.some((provider) => provider.id === "openai"),
		show_zai: config.providers.some((provider) => provider.id === "zai"),
		show_deepseek: config.providers.some(
			(provider) => provider.id === "deepseek",
		),
		default_provider_collapsed:
			config.ui.provider_initial_state === "collapsed",
		debug: config.diagnostics.debug,
		width: config.ui.width,
		symbols: config.ui.symbols,
		refresh_keybind:
			config.keybindings.refresh_all ?? CONFIG_DEFAULTS.refresh_keybind,
	};
}

export function formatConfigIssues(
	issues: readonly { path: string; message: string }[],
): string {
	return issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join("; ");
}

export { LeaseClient, LeaseLostError } from './lease-client';
export type { LeaseClientOptions, LeaseState } from './lease-client';

export {
  CLI_PROVIDERS,
  ProviderConfigError,
  createRealProviderAdapter,
  testProviderConnection,
  probeInstalledClis,
  getDefaultProviderBaseUrl,
  parseTrustedBaseUrlOrigin,
  getBoundProviderOrigin,
  isBaseUrlOriginBound,
  isCliProvider,
  resolveProviderTestInput,
} from './providers';
export type {
  CliApprovalRequest,
  ProviderAdapter,
  ProviderMessage,
  ProviderToolCallItem,
  ProviderToolDef,
  ProviderTurnEvent,
  ProviderTurnInput,
  RealProviderAdapterConfig,
} from './providers';

export { createCodexCliAdapter, parseCodexJsonlLine } from './cli-codex';
export { createAgyCliAdapter, parseAgyStreamLine } from './cli-agy';
export {
  createClaudeCliAdapter,
  parseClaudeStreamLine,
  createClaudeStreamParserState,
} from './cli-claude';
export type { ClaudeStreamParserState } from './cli-claude';
export { createOpenCodeCliAdapter, parseOpenCodeStreamLine } from './cli-opencode';

export { AgentRunner, StuckGuard, computeUnifiedDiff } from './agent-runner';
export type { AgentRunnerOptions, ProposalOutcome } from './agent-runner';

export { HostRuntime } from './host-runtime';
export type {
  HostRuntimeOptions,
  ProviderCredentials,
  StartRoomHostInput,
} from './host-runtime';

export {
  isValidProviderKind,
  parseOpenCodeModelsOutput,
  parseAgyModelsOutput,
  getCuratedProviderCatalog,
  clearModelCatalogCache,
  listProviderModels,
} from './model-catalog';
export type {
  ListProviderModelsOptions,
  ProviderSecretConfig,
} from './model-catalog';

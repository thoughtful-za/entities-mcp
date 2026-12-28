export type StoreKind = "memory" | "sqlite" | "dynamodb" | "mongodb";
export type OrganizerProviderKind = "off" | "fake" | "bedrock" | "openai";

export interface InitialType {
  name: string;
  description?: string;
  aliases?: string[];
}

export interface AppConfig {
  store: StoreKind;
  sqlitePath: string;
  resourcePrefix: string;
  registryTable: string;
  dynamodbTable: string;
  mongodbUri: string;
  mongodbDb: string;
  opensearchEndpoint: string;
  opensearchTimeoutMs: number;
  opensearchRetries: number;
  opensearchDeadlineMs: number;
  opensearchWorkerDeadlineMs: number;
  opensearchColdStartMs: number;
  awsRegion: string | undefined;
  host: string;
  port: number;
  mcpPath: string;
  originSecret: string | undefined;
  originSecretHeader: string;
  originSecretArn: string | undefined;
  maxRecordBytes: number;
  maxBatchSize: number;
  maxRequestBytes: number;
  rateLimitPerMinute: number;
  searchDefaultLimit: number;
  searchMaxLimit: number;
  initialTypes: InitialType[];
  logLevel: "debug" | "info" | "warn" | "error";
  organizerProvider: OrganizerProviderKind;
  organizerModel: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  organizerQueueUrl: string;
  organizerDlqUrl: string;
  organizerConcurrency: number;
  organizerDailyLimit: number;
  organizerMaxAttempts: number;
  organizerPollMs: number;
  organizerMaxTokens: number;
  organizerTemperature?: number;
  organizerTimeoutMs: number;
  organizerPanelModels: string[];
  organizerPanelTiebreak: string;
  organizerPanelShare: number;
  organizerReprocessShare: number;
  organizerBacklogDrain: number;
  organizerSkillsDir: string;
  typeReviewPeriodMs: number;
  typeRequestLimitPerKey: number;
  typeReviewMaxAttempts: number;
  typeReviewDailyLimit: number;
  typeReviewMaxAliases: number;
  typeReviewMaxDescription: number;
}

function readOptionalNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function readStore(): StoreKind {
  const raw = (process.env.STORE ?? "sqlite").toLowerCase();
  if (raw === "memory" || raw === "sqlite" || raw === "dynamodb" || raw === "mongodb") return raw;
  throw new Error("STORE must be memory, sqlite, dynamodb, or mongodb");
}

function readInitialTypes(): InitialType[] {
  const raw = process.env.INITIAL_TYPES;
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("INITIAL_TYPES must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("INITIAL_TYPES must be a JSON array");
  }
  return parsed.map((item, index) => {
    if (!item || typeof item !== "object" || typeof (item as InitialType).name !== "string") {
      throw new Error(`INITIAL_TYPES[${index}] must include a name`);
    }
    const typed = item as InitialType;
    return {
      name: typed.name,
      description: typed.description,
      aliases: typed.aliases,
    };
  });
}

function readOrganizerProvider(): OrganizerProviderKind {
  const raw = (process.env.ORGANIZER_PROVIDER ?? "off").toLowerCase();
  if (raw === "off" || raw === "fake" || raw === "bedrock" || raw === "openai") return raw;
  throw new Error("ORGANIZER_PROVIDER must be off, fake, bedrock, or openai");
}

function readLogLevel(): AppConfig["logLevel"] {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const mcpPath = process.env.MCP_PATH ?? "/mcp";
  const store = readStore();
  const resourcePrefix = (process.env.RESOURCE_PREFIX ?? "entities").toLowerCase();
  const registryTable = process.env.REGISTRY_TABLE || process.env.DYNAMODB_TABLE || `${resourcePrefix}-registry`;
  if (!registryTable.startsWith(`${resourcePrefix}-`) && registryTable !== resourcePrefix) {
    throw new Error("REGISTRY_TABLE and DYNAMODB_TABLE must start with RESOURCE_PREFIX.");
  }
  const defaultBatch = store === "dynamodb" ? 40 : 50;
  const config: AppConfig = {
    store,
    sqlitePath: process.env.SQLITE_PATH ?? "./data/entities.db",
    resourcePrefix,
    registryTable,
    dynamodbTable: registryTable,
    mongodbUri: process.env.MONGODB_URI ?? "",
    mongodbDb: process.env.MONGODB_DB ?? "entities",
    opensearchEndpoint: process.env.OPENSEARCH_ENDPOINT || process.env.OPENSEARCH_COLLECTION_ENDPOINT || "",
    opensearchTimeoutMs: readInt("OPENSEARCH_TIMEOUT_MS", 20000),
    opensearchRetries: readInt("OPENSEARCH_RETRIES", 2),
    opensearchDeadlineMs: readInt("OPENSEARCH_DEADLINE_MS", 45000),
    opensearchWorkerDeadlineMs: readInt("OPENSEARCH_WORKER_DEADLINE_MS", 120000),
    opensearchColdStartMs: readInt("OPENSEARCH_COLD_START_MS", 35000),
    awsRegion: process.env.AWS_REGION,
    host: process.env.HOST ?? "127.0.0.1",
    port: readInt("PORT", 3000),
    mcpPath: mcpPath.startsWith("/") ? mcpPath : `/${mcpPath}`,
    originSecret: process.env.ORIGIN_SECRET || undefined,
    originSecretHeader: (process.env.ORIGIN_SECRET_HEADER ?? "x-origin-secret").toLowerCase(),
    originSecretArn: process.env.ORIGIN_SECRET_ARN || undefined,
    maxRecordBytes: readInt("MAX_RECORD_BYTES", 65536),
    maxBatchSize: Math.min(readInt("MAX_BATCH_SIZE", defaultBatch), store === "dynamodb" ? 40 : 90),
    maxRequestBytes: readInt("MAX_REQUEST_BYTES", 1_048_576),
    rateLimitPerMinute: readInt("RATE_LIMIT_PER_MINUTE", 120),
    searchDefaultLimit: readInt("SEARCH_DEFAULT_LIMIT", 20),
    searchMaxLimit: readInt("SEARCH_MAX_LIMIT", 100),
    initialTypes: readInitialTypes(),
    logLevel: readLogLevel(),
    organizerProvider: readOrganizerProvider(),
    organizerModel: process.env.ORGANIZER_MODEL ?? "",
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? "",
    openaiApiKey: process.env.OPENAI_API_KEY ?? "",
    organizerQueueUrl: process.env.ORGANIZER_QUEUE_URL ?? "",
    organizerDlqUrl: process.env.ORGANIZER_DLQ_URL ?? "",
    organizerConcurrency: readInt("ORGANIZER_CONCURRENCY", 2),
    organizerDailyLimit: readInt("ORGANIZER_DAILY_LIMIT", 500),
    organizerMaxAttempts: readInt("ORGANIZER_MAX_ATTEMPTS", 3),
    organizerPollMs: readInt("ORGANIZER_POLL_MS", 250),
    organizerMaxTokens: readInt("ORGANIZER_MAX_TOKENS", 4096),
    organizerTemperature: readOptionalNumber("ORGANIZER_TEMPERATURE"),
    organizerTimeoutMs: readInt("ORGANIZER_TIMEOUT_MS", 60000),
    organizerPanelModels: (process.env.ORGANIZER_PANEL_MODELS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    organizerPanelTiebreak: process.env.ORGANIZER_PANEL_TIEBREAK ?? "",
    organizerPanelShare: Math.min(1, Math.max(0, Number(process.env.ORGANIZER_PANEL_SHARE ?? "0.2") || 0.2)),
    organizerReprocessShare: Math.min(1, Math.max(0, Number(process.env.ORGANIZER_REPROCESS_SHARE ?? "0.5") || 0.5)),
    organizerBacklogDrain: readInt("ORGANIZER_BACKLOG_DRAIN", 20),
    organizerSkillsDir: process.env.ORGANIZER_SKILLS_DIR ?? "",
    typeReviewPeriodMs: readInt("TYPE_REVIEW_PERIOD_MS", 600000),
    typeRequestLimitPerKey: readInt("TYPE_REQUEST_LIMIT_PER_KEY", 3),
    typeReviewMaxAttempts: readInt("TYPE_REVIEW_MAX_ATTEMPTS", 3),
    typeReviewDailyLimit: readInt("TYPE_REVIEW_DAILY_LIMIT", 200),
    typeReviewMaxAliases: readInt("TYPE_REVIEW_MAX_ALIASES", 8),
    typeReviewMaxDescription: readInt("TYPE_REVIEW_MAX_DESCRIPTION", 500),
  };
  return { ...config, ...overrides };
}

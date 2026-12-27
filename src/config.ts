export type StoreKind = "memory" | "sqlite" | "dynamodb";

export interface InitialType {
  name: string;
  description?: string;
  aliases?: string[];
}

export interface AppConfig {
  store: StoreKind;
  sqlitePath: string;
  dynamodbTable: string;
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
  if (raw === "memory" || raw === "sqlite" || raw === "dynamodb") return raw;
  throw new Error("STORE must be memory, sqlite, or dynamodb");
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

function readLogLevel(): AppConfig["logLevel"] {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const mcpPath = process.env.MCP_PATH ?? "/mcp";
  const config: AppConfig = {
    store: readStore(),
    sqlitePath: process.env.SQLITE_PATH ?? "./data/entities.db",
    dynamodbTable: process.env.DYNAMODB_TABLE ?? "",
    awsRegion: process.env.AWS_REGION,
    host: process.env.HOST ?? "127.0.0.1",
    port: readInt("PORT", 3000),
    mcpPath: mcpPath.startsWith("/") ? mcpPath : `/${mcpPath}`,
    originSecret: process.env.ORIGIN_SECRET || undefined,
    originSecretHeader: (process.env.ORIGIN_SECRET_HEADER ?? "x-origin-secret").toLowerCase(),
    originSecretArn: process.env.ORIGIN_SECRET_ARN || undefined,
    maxRecordBytes: readInt("MAX_RECORD_BYTES", 65536),
    maxBatchSize: Math.min(readInt("MAX_BATCH_SIZE", 50), 90),
    maxRequestBytes: readInt("MAX_REQUEST_BYTES", 1_048_576),
    rateLimitPerMinute: readInt("RATE_LIMIT_PER_MINUTE", 120),
    searchDefaultLimit: readInt("SEARCH_DEFAULT_LIMIT", 20),
    searchMaxLimit: readInt("SEARCH_MAX_LIMIT", 100),
    initialTypes: readInitialTypes(),
    logLevel: readLogLevel(),
  };
  return { ...config, ...overrides };
}

const NEXTGEN_HOST = /^[a-z0-9-]+\.aoss\.([a-z0-9-]+)\.on\.aws$/i;
const CLASSIC_HOST = /^[a-z0-9-]+\.([a-z0-9-]+)\.aoss\.amazonaws\.com$/i;

export function normalizeOpenSearchEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) throw new Error("OPENSEARCH_ENDPOINT is required when STORE=dynamodb");
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

export function regionFromOpenSearchEndpoint(endpoint: string): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(normalizeOpenSearchEndpoint(endpoint)).hostname;
  } catch {
    return undefined;
  }
  return NEXTGEN_HOST.exec(hostname)?.[1] ?? CLASSIC_HOST.exec(hostname)?.[1];
}

export function resolveOpenSearchRegion(configuredRegion: string | undefined, endpoint: string): string {
  const region = configuredRegion?.trim() || regionFromOpenSearchEndpoint(endpoint);
  if (!region) {
    throw new Error("Set AWS_REGION, or use an OpenSearch endpoint whose hostname includes the region.");
  }
  return region;
}

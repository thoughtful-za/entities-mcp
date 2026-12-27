import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type {
  BacklogItem,
  EvidenceEntry,
  IdentifierHit,
  Membership,
  OrganizerStorage,
  OriginalVersion,
  ReprocessRun,
} from "./organizer-types.js";

export function organizerTableName(prefix: string): string {
  return `${prefix}-organizer`;
}

export async function ensureOrganizerTable(client: DynamoDBClient, table: string, prefix: string): Promise<void> {
  try {
    await client.send(new DescribeTableCommand({ TableName: table }));
    return;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
  try {
    await client.send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        Tags: [
          { Key: "app", Value: "entities-mcp" },
          { Key: "prefix", Value: prefix },
        ],
      }),
    );
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) throw error;
  }
  await waitUntilTableExists({ client, maxWaitTime: 60 }, { TableName: table });
}

export class DynamoOrganizerStorage implements OrganizerStorage {
  constructor(
    private doc: DynamoDBDocumentClient,
    private table: string,
  ) {}

  async ensure(): Promise<void> {}

  private async query(pk: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...((result.Items ?? []) as Record<string, unknown>[]));
      start = result.LastEvaluatedKey;
    } while (start);
    return items;
  }

  async putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void> {
    const previous = await this.query(`ORIGIDX#${originalId}`);
    for (const item of previous) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: item.pk, sk: item.sk } }));
      if (typeof item.kind === "string" && typeof item.value === "string") {
        await this.doc.send(
          new DeleteCommand({
            TableName: this.table,
            Key: { pk: `IDX#${item.kind}#${item.value}`, sk: `ORIG#${originalId}` },
          }),
        );
      }
    }
    for (const entry of entries) {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `IDX#${entry.kind}#${entry.value}`, sk: `ORIG#${originalId}`, originalId, entityId, kind: entry.kind, value: entry.value },
        }),
      );
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `ORIGIDX#${originalId}`, sk: `${entry.kind}#${entry.value}`, kind: entry.kind, value: entry.value },
        }),
      );
    }
  }

  async lookupIdentifier(kind: string, value: string, limit = 50): Promise<IdentifierHit[]> {
    const result = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": `IDX#${kind}#${value}` },
        Limit: limit,
      }),
    );
    return ((result.Items ?? []) as Array<{ originalId: string; entityId?: string }>).map((item) => ({
      originalId: item.originalId,
      entityId: item.entityId,
    }));
  }

  async identifierCount(kind: string, value: string): Promise<number> {
    const hits = await this.lookupIdentifier(kind, value, 200);
    return new Set(hits.map((hit) => hit.entityId ?? hit.originalId)).size;
  }

  async putVersion(version: OriginalVersion): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: `VER#${version.id}`, sk: version.versionAt, ...version },
      }),
    );
  }

  async listVersions(originalId: string): Promise<OriginalVersion[]> {
    return (await this.query(`VER#${originalId}`)) as unknown as OriginalVersion[];
  }

  async getMembership(originalId: string): Promise<Membership | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `MEM#${originalId}`, sk: "META" } }));
    const item = result.Item as Membership | undefined;
    return item ? { originalId: item.originalId, entityId: item.entityId, skillId: item.skillId, skillVersion: item.skillVersion } : null;
  }

  async setMembership(membership: Membership): Promise<void> {
    const previous = await this.getMembership(membership.originalId);
    if (previous) {
      await this.doc.send(
        new DeleteCommand({ TableName: this.table, Key: { pk: `ENTITY#${previous.entityId}`, sk: `ORIG#${membership.originalId}` } }),
      );
    }
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `MEM#${membership.originalId}`, sk: "META", ...membership } }));
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: `ENTITY#${membership.entityId}`, sk: `ORIG#${membership.originalId}`, originalId: membership.originalId },
      }),
    );
  }

  async listMembers(entityId: string): Promise<string[]> {
    return (await this.query(`ENTITY#${entityId}`)).map((item) => String(item.originalId));
  }

  async clearMembership(originalId: string): Promise<void> {
    const previous = await this.getMembership(originalId);
    if (previous) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: `ENTITY#${previous.entityId}`, sk: `ORIG#${originalId}` } }));
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: `MEM#${originalId}`, sk: "META" } }));
  }

  async appendEvidence(entry: EvidenceEntry): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: `EVD#${entry.recordId}`, sk: `${entry.createdAt}#${entry.id}`, ...entry },
      }),
    );
  }

  async listEvidence(recordId: string): Promise<EvidenceEntry[]> {
    return (await this.query(`EVD#${recordId}`)) as unknown as EvidenceEntry[];
  }

  private backlogShard(id: string): string {
    let hash = 0;
    for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return `BACKLOG#${hash % 16}`;
  }

  async enqueueBacklog(item: BacklogItem): Promise<void> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `BACKLOGID#${item.id}`, sk: "META", ...item, attempts: item.attempts ?? 0, shard: this.backlogShard(item.id) },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        const existing = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `BACKLOGID#${item.id}`, sk: "META" } }));
        const current = existing.Item as (BacklogItem & { shard?: string }) | undefined;
        if (!current) return;
        const next = { ...current, ...item, attempts: item.attempts ?? current.attempts ?? 0, shard: current.shard ?? this.backlogShard(item.id) };
        await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `BACKLOGID#${item.id}`, sk: "META", ...next } }));
        await this.doc.send(
          new PutCommand({
            TableName: this.table,
            Item: { pk: next.shard, sk: `${current.enqueuedAt}#${item.id}`, ...next },
          }),
        );
        return;
      }
      throw error;
    }
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: this.backlogShard(item.id), sk: `${item.enqueuedAt}#${item.id}`, ...item, attempts: item.attempts ?? 0 },
      }),
    );
  }

  async removeBacklog(id: string): Promise<void> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `BACKLOGID#${id}`, sk: "META" } }));
    const item = result.Item as (BacklogItem & { shard?: string }) | undefined;
    if (item) {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: item.shard ?? this.backlogShard(id), sk: `${item.enqueuedAt}#${item.id}` },
        }),
      );
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: `BACKLOGID#${id}`, sk: "META" } }));
  }

  async listBacklog(limit = 50): Promise<BacklogItem[]> {
    const items: BacklogItem[] = [];
    for (let shard = 0; shard < 16; shard += 1) {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": `BACKLOG#${shard}` },
          Limit: limit,
        }),
      );
      items.push(
        ...((result.Items ?? []) as BacklogItem[]).map((item) => ({
          id: item.id,
          enqueuedAt: item.enqueuedAt,
          reason: item.reason,
          attempts: item.attempts ?? 0,
        })),
      );
    }
    return items.sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id)).slice(0, limit);
  }

  async claimBacklog(limit: number, owner: string, ttlMs: number): Promise<BacklogItem[]> {
    const claimed: BacklogItem[] = [];
    for (const item of await this.listBacklog(limit * 2)) {
      if (claimed.length >= limit) break;
      if (await this.tryLock(`CLAIM#${item.id}`, owner, ttlMs)) claimed.push(item);
    }
    return claimed;
  }

  async backlogCount(): Promise<number> {
    let count = 0;
    for (let shard = 0; shard < 16; shard += 1) {
      count += (await this.query(`BACKLOG#${shard}`)).length;
    }
    return count;
  }

  async getCache(key: string): Promise<unknown | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `CACHE#${key}`, sk: "META" } }));
    return result.Item ? (result.Item.value as unknown) : null;
  }

  async putCache(key: string, value: unknown): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `CACHE#${key}`, sk: "META", value } }));
  }

  async putRun(run: ReprocessRun): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `RUN#${run.id}`, sk: "META", ...run } }));
  }

  async getRun(id: string): Promise<ReprocessRun | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `RUN#${id}`, sk: "META" } }));
    return (result.Item as ReprocessRun | undefined) ?? null;
  }

  async listRuns(): Promise<ReprocessRun[]> {
    return [];
  }

  async tryLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `LOCK#${key}`, sk: "META", owner, expires: now + ttlMs },
          ConditionExpression: "attribute_not_exists(pk) OR expires < :now OR #owner = :owner",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":now": now, ":owner": owner },
        }),
      );
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw error;
    }
  }

  async tryClaimDrainWake(ttlMs: number): Promise<boolean> {
    const now = Date.now();
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: "LOCK#DRAIN_WAKE", sk: "META", owner: "drain-wake", expires: now + ttlMs },
          ConditionExpression: "attribute_not_exists(pk) OR expires < :now",
          ExpressionAttributeValues: { ":now": now },
        }),
      );
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw error;
    }
  }

  async releaseDrainWake(): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: "LOCK#DRAIN_WAKE", sk: "META" } }));
  }

  async unlock(key: string, owner: string): Promise<void> {
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: `LOCK#${key}`, sk: "META" },
          ConditionExpression: "#owner = :owner",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": owner },
        }),
      );
    } catch {
      // Another worker already owns or released the lock.
    }
  }

  async getSkillOverride(skillId: string): Promise<string | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `SKILL#${skillId}`, sk: "META" } }));
    return typeof result.Item?.markdown === "string" ? result.Item.markdown : null;
  }

  async putSkillOverride(skillId: string, markdown: string): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `SKILL#${skillId}`, sk: "META", markdown } }));
  }

  async consumeShare(day: string, share: string, limit: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `SHARE#${day}#${share}`, sk: "META" },
          UpdateExpression: "SET kind = :kind ADD #count :one",
          ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
          ExpressionAttributeNames: { "#count": "count" },
          ExpressionAttributeValues: { ":kind": "share", ":one": 1, ":limit": limit },
        }),
      );
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw error;
    }
  }

  async putUnmergePair(leftId: string, rightId: string): Promise<void> {
    const pair = [leftId, rightId].sort().join(":");
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { pk: `UNMERGE#${pair}`, sk: "META", pair } }));
  }

  async hasUnmergePair(leftId: string, rightId: string): Promise<boolean> {
    const pair = [leftId, rightId].sort().join(":");
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: `UNMERGE#${pair}`, sk: "META" } }));
    return Boolean(result.Item);
  }

  async close(): Promise<void> {}
}

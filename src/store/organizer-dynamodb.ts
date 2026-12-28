import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  DYNAMO_ITEM_SAFE,
  assertOrganizerItemFits,
  chunkPartitionPk,
  chunkSortKey,
  gunzipOrganizerPayload,
  gzipOrganizerPayload,
  itemSizeBytes,
  joinOrganizerChunks,
  newOrganizerGeneration,
  organizerPk,
  organizerSk,
  splitOrganizerChunks,
} from "./dynamo-keys.js";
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

  private async query(pk: string, consistent = false): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ExclusiveStartKey: start,
          ConsistentRead: consistent,
        }),
      );
      items.push(...((result.Items ?? []) as Record<string, unknown>[]));
      start = result.LastEvaluatedKey;
    } while (start);
    return items;
  }

  private identifierPk(kind: string, value: string): string {
    return organizerPk("IDX", kind, value);
  }

  private identifierSk(kind: string, value: string): string {
    return organizerSk(kind, value);
  }

  private payloadOf(item: Record<string, unknown>): Record<string, unknown> {
    const { pk: _pk, sk: _sk, ...payload } = item;
    return payload;
  }

  private async putPlain(item: Record<string, unknown>): Promise<void> {
    assertOrganizerItemFits(item);
    await this.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  private async putHeader(item: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    assertOrganizerItemFits(item);
    const result = await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: item,
        ReturnValues: "ALL_OLD",
      }),
    );
    return result.Attributes as Record<string, unknown> | undefined;
  }

  private async deletePreviousChunks(ownerPk: string, ownerSk: string, previous: Record<string, unknown> | undefined): Promise<void> {
    if (!previous || previous.chunked !== true) return;
    const generation = String(previous.generation ?? "");
    const chunkCount = Number(previous.chunkCount ?? 0);
    if (!generation || !Number.isInteger(chunkCount) || chunkCount < 1) return;
    const pk = chunkPartitionPk(ownerPk, ownerSk, generation);
    for (let index = 0; index < chunkCount; index += 1) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk: chunkSortKey(index) } }));
    }
  }

  private async putChunkable(item: Record<string, unknown>): Promise<void> {
    const pk = String(item.pk);
    const sk = String(item.sk);
    if (itemSizeBytes(item) <= DYNAMO_ITEM_SAFE) {
      const previous = await this.putHeader(item);
      await this.deletePreviousChunks(pk, sk, previous);
      return;
    }

    const encoded = gzipOrganizerPayload(this.payloadOf(item));
    const generation = newOrganizerGeneration();
    const compressed = {
      pk,
      sk,
      encoding: "gzip",
      generation,
      sha256: encoded.sha256,
      blob: encoded.bytes.toString("base64"),
    };
    if (itemSizeBytes(compressed) <= DYNAMO_ITEM_SAFE) {
      const previous = await this.putHeader(compressed);
      await this.deletePreviousChunks(pk, sk, previous);
      return;
    }

    const chunks = splitOrganizerChunks(encoded.bytes);
    if (chunks.length === 0) throw new Error("Organizer value cannot be stored intact");
    const chunkPk = chunkPartitionPk(pk, sk, generation);
    for (let index = 0; index < chunks.length; index += 1) {
      await this.putPlain({
        pk: chunkPk,
        sk: chunkSortKey(index),
        generation,
        index,
        data: chunks[index],
      });
    }
    const previous = await this.putHeader({
      pk,
      sk,
      chunked: true,
      chunkCount: chunks.length,
      encoding: "gzip",
      generation,
      sha256: encoded.sha256,
    });
    await this.deletePreviousChunks(pk, sk, previous);
  }

  private async getPlain(pk: string, sk: string): Promise<Record<string, unknown> | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk, sk } }));
    return (result.Item as Record<string, unknown> | undefined) ?? null;
  }

  private async readChunkable(pk: string, sk: string): Promise<Record<string, unknown> | null> {
    const result = await this.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: { pk, sk },
        ConsistentRead: true,
      }),
    );
    const item = result.Item as Record<string, unknown> | undefined;
    if (!item) return null;
    return this.restoreChunkable(item);
  }

  private async restoreChunkable(item: Record<string, unknown>, retried = false): Promise<Record<string, unknown>> {
    const pk = String(item.pk);
    const sk = String(item.sk);
    try {
      if (item.chunked === true) {
        const generation = String(item.generation ?? "");
        const chunkCount = Number(item.chunkCount ?? 0);
        if (!generation || !Number.isInteger(chunkCount) || chunkCount < 1) {
          throw new Error("Organizer chunk header is incomplete; refusing to return a partial item");
        }
        const partition = await this.query(chunkPartitionPk(pk, sk, generation), true);
        const parts: string[] = [];
        for (let index = 0; index < chunkCount; index += 1) {
          const expectedSk = chunkSortKey(index);
          const chunk = partition.find((entry) => entry.sk === expectedSk && typeof entry.data === "string");
          if (!chunk) {
            throw new Error(`Organizer chunk ${expectedSk} is missing; refusing to return a partial item`);
          }
          parts.push(String(chunk.data));
        }
        const payload = gunzipOrganizerPayload(joinOrganizerChunks(parts), typeof item.sha256 === "string" ? item.sha256 : undefined);
        return { pk, sk, ...payload };
      }
      if (item.encoding === "gzip") {
        if (typeof item.blob !== "string") throw new Error("Organizer compressed value is missing; refusing to return a partial item");
        const payload = gunzipOrganizerPayload(Buffer.from(item.blob, "base64"), typeof item.sha256 === "string" ? item.sha256 : undefined);
        return { pk, sk, ...payload };
      }
      return item;
    } catch (error) {
      if (retried) throw error;
      const fresh = await this.doc.send(
        new GetCommand({
          TableName: this.table,
          Key: { pk, sk },
          ConsistentRead: true,
        }),
      );
      if (!fresh.Item) throw error;
      return this.restoreChunkable(fresh.Item as Record<string, unknown>, true);
    }
  }

  private async queryRestored(pk: string): Promise<Record<string, unknown>[]> {
    const items = await this.query(pk);
    const restored: Record<string, unknown>[] = [];
    for (const item of items) restored.push(await this.restoreChunkable(item));
    return restored;
  }

  private async deletePlain(pk: string, sk: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk } }));
  }

  private identifierToken(kind: string, value: string): string {
    return `${kind}\0${value}`;
  }

  private async batchWrite(
    requests: Array<{ PutRequest?: { Item: Record<string, unknown> }; DeleteRequest?: { Key: { pk: string; sk: string } } }>,
  ): Promise<void> {
    const chunks: typeof requests[] = [];
    for (let index = 0; index < requests.length; index += 25) chunks.push(requests.slice(index, index + 25));
    const concurrency = 4;
    for (let index = 0; index < chunks.length; index += concurrency) {
      await Promise.all(
        chunks.slice(index, index + concurrency).map(async (chunk) => {
          let pending = chunk;
          for (let attempt = 0; attempt < 8 && pending.length > 0; attempt += 1) {
            if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** (attempt - 1)));
            const result = await this.doc.send(
              new BatchWriteCommand({
                RequestItems: { [this.table]: pending },
              }),
            );
            pending = ((result.UnprocessedItems ?? {})[this.table] ?? []) as typeof pending;
          }
          if (pending.length > 0) throw new Error("DynamoDB did not store every identifier write");
        }),
      );
    }
  }

  private async readReverseIndex(
    originalId: string,
  ): Promise<{ compact: boolean; entityId?: string; entries: Array<{ kind: string; value: string }> }> {
    const compact = await this.getPlain(organizerPk("ORIGIDX", originalId), "META");
    if (compact && Array.isArray(compact.entries)) {
      return {
        compact: true,
        entityId: typeof compact.entityId === "string" ? compact.entityId : undefined,
        entries: (compact.entries as Array<{ kind?: string; value?: string }>)
          .filter((entry) => typeof entry.kind === "string" && typeof entry.value === "string")
          .map((entry) => ({ kind: String(entry.kind), value: String(entry.value) })),
      };
    }
    const previous = await this.query(organizerPk("ORIGIDX", originalId));
    return {
      compact: false,
      entries: previous
        .filter((item) => typeof item.kind === "string" && typeof item.value === "string")
        .map((item) => ({ kind: String(item.kind), value: String(item.value) })),
    };
  }

  async putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void> {
    const unique = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const token = this.identifierToken(entry.kind, entry.value);
      if (!entry.kind || !entry.value || seen.has(token)) continue;
      seen.add(token);
      unique.push(entry);
    }
    const previous = await this.readReverseIndex(originalId);
    const previousTokens = new Set(previous.entries.map((entry) => this.identifierToken(entry.kind, entry.value)));
    const nextTokens = new Set(unique.map((entry) => this.identifierToken(entry.kind, entry.value)));
    const unchanged =
      previous.entityId === entityId &&
      previousTokens.size === nextTokens.size &&
      [...nextTokens].every((token) => previousTokens.has(token));
    if (unchanged && previous.entityId) return;

    const writes: Array<{ PutRequest?: { Item: Record<string, unknown> }; DeleteRequest?: { Key: { pk: string; sk: string } } }> = [];
    for (const entry of previous.entries) {
      if (nextTokens.has(this.identifierToken(entry.kind, entry.value))) continue;
      writes.push({
        DeleteRequest: { Key: { pk: this.identifierPk(entry.kind, entry.value), sk: organizerSk("ORIG", originalId) } },
      });
    }
    for (const entry of unique) {
      const token = this.identifierToken(entry.kind, entry.value);
      if (previousTokens.has(token) && previous.entityId === entityId) continue;
      writes.push({
        PutRequest: {
          Item: {
            pk: this.identifierPk(entry.kind, entry.value),
            sk: organizerSk("ORIG", originalId),
            originalId,
            entityId,
            kind: entry.kind,
            value: entry.value,
          },
        },
      });
    }
    if (writes.length > 0) {
      await this.batchWrite(writes);
    }

    if (!previous.compact && previous.entries.length > 0) {
      const legacy = await this.query(organizerPk("ORIGIDX", originalId));
      const stale = legacy.filter((item) => item.sk !== "META");
      if (stale.length > 0) {
        await this.batchWrite(stale.map((item) => ({ DeleteRequest: { Key: { pk: String(item.pk), sk: String(item.sk) } } })));
      }
    }
    await this.putPlain({
      pk: organizerPk("ORIGIDX", originalId),
      sk: "META",
      originalId,
      entityId,
      entries: unique,
    });
  }

  async lookupIdentifier(kind: string, value: string, limit = 50): Promise<IdentifierHit[]> {
    const result = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": this.identifierPk(kind, value) },
        Limit: limit,
      }),
    );
    return ((result.Items ?? []) as Array<{ originalId: string; entityId?: string }>).map((item) => ({
      originalId: item.originalId,
      entityId: item.entityId,
    }));
  }

  async identifierCount(kind: string, value: string): Promise<number> {
    const result = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": this.identifierPk(kind, value) },
        Select: "COUNT",
        Limit: 201,
      }),
    );
    return Number(result.Count ?? 0);
  }

  async putVersion(version: OriginalVersion): Promise<void> {
    await this.putChunkable({ pk: organizerPk("VER", version.id), sk: organizerSk(version.versionAt), ...version });
  }

  async listVersions(originalId: string): Promise<OriginalVersion[]> {
    return (await this.queryRestored(organizerPk("VER", originalId))) as unknown as OriginalVersion[];
  }

  async getMembership(originalId: string): Promise<Membership | null> {
    const item = (await this.getPlain(organizerPk("MEM", originalId), "META")) as Membership | null;
    return item ? { originalId: item.originalId, entityId: item.entityId, skillId: item.skillId, skillVersion: item.skillVersion } : null;
  }

  async setMembership(membership: Membership): Promise<void> {
    const previous = await this.getMembership(membership.originalId);
    if (previous) {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: organizerPk("ENTITY", previous.entityId), sk: organizerSk("ORIG", membership.originalId) },
        }),
      );
    }
    await this.putPlain({ pk: organizerPk("MEM", membership.originalId), sk: "META", ...membership });
    await this.putPlain({
      pk: organizerPk("ENTITY", membership.entityId),
      sk: organizerSk("ORIG", membership.originalId),
      originalId: membership.originalId,
    });
  }

  async listMembers(entityId: string): Promise<string[]> {
    return (await this.query(organizerPk("ENTITY", entityId))).map((item) => String(item.originalId));
  }

  async clearMembership(originalId: string): Promise<void> {
    const previous = await this.getMembership(originalId);
    if (previous) {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: organizerPk("ENTITY", previous.entityId), sk: organizerSk("ORIG", originalId) },
        }),
      );
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: organizerPk("MEM", originalId), sk: "META" } }));
  }

  async appendEvidence(entry: EvidenceEntry): Promise<void> {
    await this.putChunkable({ pk: organizerPk("EVD", entry.recordId), sk: organizerSk(entry.createdAt, entry.id), ...entry });
  }

  async listEvidence(recordId: string): Promise<EvidenceEntry[]> {
    return (await this.queryRestored(organizerPk("EVD", recordId))) as unknown as EvidenceEntry[];
  }

  private backlogShard(id: string): string {
    let hash = 0;
    for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return `BACKLOG#${hash % 16}`;
  }

  private backlogIdPk(id: string): string {
    return organizerPk("BACKLOGID", id);
  }

  private backlogSk(enqueuedAt: string, id: string): string {
    return organizerSk(enqueuedAt, id);
  }

  async enqueueBacklog(item: BacklogItem): Promise<void> {
    try {
      const created = {
        pk: this.backlogIdPk(item.id),
        sk: "META",
        ...item,
        attempts: item.attempts ?? 0,
        shard: this.backlogShard(item.id),
      };
      assertOrganizerItemFits(created);
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: created,
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        const existing = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: this.backlogIdPk(item.id), sk: "META" } }));
        const current = existing.Item as (BacklogItem & { shard?: string }) | undefined;
        if (!current) return;
        const next = { ...current, ...item, attempts: item.attempts ?? current.attempts ?? 0, shard: current.shard ?? this.backlogShard(item.id) };
        await this.putPlain({ pk: this.backlogIdPk(item.id), sk: "META", ...next });
        await this.putPlain({ pk: next.shard, sk: this.backlogSk(current.enqueuedAt, item.id), ...next });
        return;
      }
      throw error;
    }
    await this.putPlain({
      pk: this.backlogShard(item.id),
      sk: this.backlogSk(item.enqueuedAt, item.id),
      ...item,
      attempts: item.attempts ?? 0,
    });
  }

  async removeBacklog(id: string): Promise<void> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: this.backlogIdPk(id), sk: "META" } }));
    const item = result.Item as (BacklogItem & { shard?: string }) | undefined;
    if (item) {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: item.shard ?? this.backlogShard(id), sk: this.backlogSk(item.enqueuedAt, item.id) },
        }),
      );
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: this.backlogIdPk(id), sk: "META" } }));
  }

  async getBacklog(id: string): Promise<BacklogItem | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: this.backlogIdPk(id), sk: "META" } }));
    const item = result.Item as BacklogItem | undefined;
    if (!item?.id) return null;
    return { id: item.id, enqueuedAt: item.enqueuedAt, reason: item.reason, attempts: item.attempts ?? 0 };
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
      let start: Record<string, unknown> | undefined;
      do {
        const result = await this.doc.send(
          new QueryCommand({
            TableName: this.table,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": `BACKLOG#${shard}` },
            Select: "COUNT",
            ExclusiveStartKey: start,
          }),
        );
        count += Number(result.Count ?? 0);
        start = result.LastEvaluatedKey;
      } while (start);
    }
    return count;
  }

  async putFailedId(id: string): Promise<void> {
    await this.putPlain({ pk: "FAILED", sk: id, id });
  }

  async removeFailedId(id: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: "FAILED", sk: id } }));
  }

  async listFailedIds(): Promise<string[]> {
    const items = await this.query("FAILED", true);
    return items.map((item) => String(item.id ?? item.sk)).filter(Boolean).sort();
  }

  async hasBacklog(): Promise<boolean> {
    for (let shard = 0; shard < 16; shard += 1) {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": `BACKLOG#${shard}` },
          Limit: 1,
          Select: "COUNT",
        }),
      );
      if (Number(result.Count ?? 0) > 0) return true;
    }
    return false;
  }

  async getCache(key: string): Promise<unknown | null> {
    const item = await this.readChunkable(organizerPk("CACHE", key), "META");
    return item ? (item.value as unknown) : null;
  }

  async putCache(key: string, value: unknown): Promise<void> {
    await this.putChunkable({ pk: organizerPk("CACHE", key), sk: "META", value });
  }

  async putRun(run: ReprocessRun): Promise<void> {
    await this.putChunkable({ pk: organizerPk("RUN", run.id), sk: "META", ...run });
  }

  async getRun(id: string): Promise<ReprocessRun | null> {
    return ((await this.readChunkable(organizerPk("RUN", id), "META")) as ReprocessRun | null) ?? null;
  }

  async putActiveChain(chain: import("./organizer-types.js").ActiveChain): Promise<void> {
    await this.putPlain({ pk: "CHAIN", sk: chain.id, ...chain });
  }

  async getActiveChain(id: string): Promise<import("./organizer-types.js").ActiveChain | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk: "CHAIN", sk: id } }));
    const item = result.Item as import("./organizer-types.js").ActiveChain | undefined;
    return item?.chainId ? item : null;
  }

  async listActiveChains(): Promise<import("./organizer-types.js").ActiveChain[]> {
    const items = await this.query("CHAIN", true);
    return items.filter((item) => item.chainId).map((item) => item as unknown as import("./organizer-types.js").ActiveChain);
  }

  async removeActiveChain(id: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: "CHAIN", sk: id } }));
  }

  async claimActiveChain(id: string, chainId: string, sequence: number, owner: string, leaseMs: number): Promise<boolean> {
    const now = Date.now();
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: "CHAIN", sk: id },
          UpdateExpression: "SET sliceOwner = :owner, sliceExpires = :expires",
          ConditionExpression: "chainId = :chainId AND #sequence = :sequence AND (attribute_not_exists(sliceOwner) OR sliceExpires < :now)",
          ExpressionAttributeNames: { "#sequence": "sequence" },
          ExpressionAttributeValues: {
            ":owner": owner,
            ":expires": now + leaseMs,
            ":chainId": chainId,
            ":sequence": sequence,
            ":now": now,
          },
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

  async handoffActiveChain(id: string, chainId: string, sequence: number, owner: string): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: "CHAIN", sk: id },
          UpdateExpression: "SET #sequence = :next, drainRestarts = :zero, graceUntil = :grace REMOVE sliceOwner, sliceExpires",
          ConditionExpression: "chainId = :chainId AND #sequence = :sequence AND sliceOwner = :owner",
          ExpressionAttributeNames: { "#sequence": "sequence" },
          ExpressionAttributeValues: {
            ":next": sequence + 1,
            ":zero": 0,
            ":grace": Date.now() + 120000,
            ":chainId": chainId,
            ":sequence": sequence,
            ":owner": owner,
          },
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

  async releaseActiveChain(id: string, chainId: string, sequence: number, owner: string, error?: string): Promise<void> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: "CHAIN", sk: id },
          UpdateExpression: error ? "SET lastError = :error REMOVE sliceOwner, sliceExpires" : "REMOVE sliceOwner, sliceExpires",
          ConditionExpression: "chainId = :chainId AND #sequence = :sequence AND sliceOwner = :owner",
          ExpressionAttributeNames: { "#sequence": "sequence" },
          ExpressionAttributeValues: {
            ":chainId": chainId,
            ":sequence": sequence,
            ":owner": owner,
            ...(error ? { ":error": error } : {}),
          },
        }),
      );
    } catch (caught) {
      if (caught && typeof caught === "object" && "name" in caught && (caught as { name: string }).name === "ConditionalCheckFailedException") {
        return;
      }
      throw caught;
    }
  }

  async tryLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: organizerPk("LOCK", key), sk: "META", owner, expires: now + ttlMs },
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
          Key: { pk: organizerPk("LOCK", key), sk: "META" },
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
    const item = await this.getPlain(organizerPk("SKILL", skillId), "META");
    return typeof item?.markdown === "string" ? item.markdown : null;
  }

  async putSkillOverride(skillId: string, markdown: string): Promise<void> {
    await this.putPlain({ pk: organizerPk("SKILL", skillId), sk: "META", markdown });
  }

  async consumeShare(day: string, share: string, limit: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: organizerPk("SHARE", day, share), sk: "META" },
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
    await this.putPlain({ pk: organizerPk("UNMERGE", pair), sk: "META", pair });
  }

  async hasUnmergePair(leftId: string, rightId: string): Promise<boolean> {
    const pair = [leftId, rightId].sort().join(":");
    return Boolean(await this.getPlain(organizerPk("UNMERGE", pair), "META"));
  }

  async close(): Promise<void> {}
}

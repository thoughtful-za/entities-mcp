import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { AppError } from "../errors.js";
import { encodeCursor, parseIdCursor } from "../normalize.js";
import { recordTime } from "../time.js";
import { normalizeKeyRecord, type EntityRecord, type KeyRecord, type TypeRequest, type TypeRequestFilter } from "../types.js";
import { canClaimTypeRequest, matchesTypeRequestFilter, normalizeTypeRequest, sortTypeRequests } from "./type-request-store.js";
import type { IdLocation, ListRecordsFilter, RecordStorage, Registry, TypeStorageInfo } from "./interfaces.js";
import { COUNT_SHARDS, countShard, typeTableName } from "./names.js";

type StoredRecord = EntityRecord & { recordTime?: string };

function storedRecord(record: EntityRecord): StoredRecord {
  return { ...record, recordTime: recordTime(record) };
}

function publicRecord(item: StoredRecord | undefined | null): EntityRecord | null {
  if (!item) return null;
  const { recordTime: _recordTime, ...record } = item;
  return record;
}

function typePk(name: string) { return `TYPE#${name}`; }
function aliasPk(alias: string) { return `ALIAS#${alias}`; }
function idPk(id: string) { return `ID#${id}`; }
function keyPk(name: string) { return `KEY#${name}`; }
function hashPk(hash: string) { return `HASH#${hash}`; }
function countPk(storageId: string, shard: number) { return `COUNT#${storageId}#${shard}`; }
function budgetPk(day: string) { return `BUDGET#${day}`; }
function typeReviewBudgetPk(day: string) { return `TYPEBUDGET#${day}`; }
function typeRequestPk(id: string) { return `TYPEREQ#${id}`; }
const TYPE_REQUEST_TTL_SECONDS = 30 * 24 * 60 * 60;

export class DynamoRegistry implements Registry {
  constructor(
    private doc: DynamoDBDocumentClient,
    private table: string,
  ) {}

  private async get<T>(pk: string, consistent = false): Promise<T | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk, sk: "META" }, ConsistentRead: consistent }));
    return (result.Item as T | undefined) ?? null;
  }

  private async queryPartition<T>(pk: string): Promise<T[]> {
    const items: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((result.Items ?? []) as T[]));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return items;
  }

  async listTypes(): Promise<TypeStorageInfo[]> {
    const items = await this.queryPartition<TypeStorageInfo>("DIR#TYPES");
    return items.map((item) => ({
      name: item.name,
      storageId: item.storageId,
      description: item.description ?? "",
      aliases: item.aliases ?? [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
  }

  async getType(name: string): Promise<TypeStorageInfo | null> {
    const item = await this.get<TypeStorageInfo & { kind: string }>(typePk(name));
    if (!item) return null;
    return {
      name: item.name,
      storageId: item.storageId,
      description: item.description ?? "",
      aliases: item.aliases ?? [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  async resolveType(nameOrAlias: string): Promise<TypeStorageInfo | null> {
    const direct = await this.getType(nameOrAlias);
    if (direct) return direct;
    const alias = await this.get<{ typeName: string }>(aliasPk(nameOrAlias));
    return alias ? this.getType(alias.typeName) : null;
  }

  async createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }): Promise<TypeStorageInfo> {
    if (await this.resolveType(input.name)) throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if ((await this.resolveType(alias)) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    const now = new Date().toISOString();
    const item = {
      pk: typePk(input.name),
      sk: "META",
      kind: "type",
      name: input.name,
      storageId: input.storageId,
      description: input.description ?? "",
      aliases,
      createdAt: now,
      updatedAt: now,
    };
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: item, ConditionExpression: "attribute_not_exists(pk)" } },
          ...aliases.map((alias) => ({
            Put: {
              TableName: this.table,
              Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName: input.name },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          })),
          {
            Put: {
              TableName: this.table,
              Item: { ...item, pk: "DIR#TYPES", sk: input.name },
            },
          },
          ...Array.from({ length: COUNT_SHARDS }, (_, shard) => ({
            Put: {
              TableName: this.table,
              Item: { pk: countPk(input.storageId, shard), sk: "META", kind: "count", storageId: input.storageId, shard, count: 0 },
            },
          })),
        ],
      }),
    );
    return {
      name: input.name,
      storageId: input.storageId,
      description: input.description ?? "",
      aliases,
      createdAt: now,
      updatedAt: now,
    };
  }

  async addAlias(typeName: string, alias: string): Promise<TypeStorageInfo> {
    const type = await this.getType(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName || type.aliases.includes(alias)) return type;
    if (await this.resolveType(alias)) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    const aliases = [...type.aliases, alias].sort();
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: typePk(typeName), sk: "META" },
              UpdateExpression: "SET aliases = :aliases, updatedAt = :updatedAt",
              ExpressionAttributeValues: { ":aliases": aliases, ":updatedAt": new Date().toISOString() },
            },
          },
        ],
      }),
    );
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: "DIR#TYPES",
          sk: typeName,
          kind: "type",
          name: typeName,
          storageId: type.storageId,
          description: type.description,
          aliases,
          createdAt: type.createdAt,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    return (await this.getType(typeName))!;
  }

  async renameType(from: string, to: string): Promise<TypeStorageInfo> {
    const source = await this.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (await this.resolveType(to)) throw new AppError("type_exists", `Cannot rename to "${to}"`);
    const aliases = [...source.aliases, from].sort();
    const now = new Date().toISOString();
    const renamed = {
      kind: "type",
      name: to,
      storageId: source.storageId,
      description: source.description,
      aliases,
      createdAt: source.createdAt,
      updatedAt: now,
    };
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { pk: typePk(to), sk: "META", ...renamed },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          { Put: { TableName: this.table, Item: { pk: "DIR#TYPES", sk: to, ...renamed } } },
          { Delete: { TableName: this.table, Key: { pk: typePk(from), sk: "META" } } },
          { Delete: { TableName: this.table, Key: { pk: "DIR#TYPES", sk: from } } },
          ...source.aliases.map((alias) => ({
            Put: {
              TableName: this.table,
              Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName: to },
            },
          })),
          {
            Put: {
              TableName: this.table,
              Item: { pk: aliasPk(from), sk: "META", kind: "alias", alias: from, typeName: to },
            },
          },
        ],
      }),
    );
    return (await this.getType(to))!;
  }

  async deleteType(name: string): Promise<void> {
    const type = await this.getType(name);
    if (!type) return;
    for (const alias of type.aliases) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: aliasPk(alias), sk: "META" } }));
    }
    for (let shard = 0; shard < COUNT_SHARDS; shard += 1) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: countPk(type.storageId, shard), sk: "META" } }));
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: typePk(name), sk: "META" } }));
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: "DIR#TYPES", sk: name } }));
  }

  async lookupId(id: string): Promise<IdLocation | null> {
    const item = await this.get<IdLocation>(idPk(id));
    return item ? { id: item.id, storageId: item.storageId, typeName: item.typeName } : null;
  }

  async putIds(locations: IdLocation[]): Promise<void> {
    for (const location of locations) {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: idPk(location.id), sk: "META", kind: "id", id: location.id, storageId: location.storageId },
        }),
      );
    }
  }

  async deleteId(id: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: idPk(id), sk: "META" } }));
  }

  async reassignIds(_fromType: string, _toType: string, _toStorageId: string): Promise<void> {
    // ID items store the stable storage id, so a type rename does not rewrite them.
  }

  async adjustCount(storageId: string, delta: number): Promise<void> {
    if (delta >= 0) {
      const shard = countShard();
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: countPk(storageId, shard), sk: "META" },
          UpdateExpression: "SET kind = :kind, storageId = :storageId, #shard = :shard ADD #count :delta",
          ExpressionAttributeNames: { "#count": "count", "#shard": "shard" },
          ExpressionAttributeValues: { ":kind": "count", ":storageId": storageId, ":shard": shard, ":delta": delta },
        }),
      );
      return;
    }
    let remaining = -delta;
    for (let shard = 0; shard < COUNT_SHARDS && remaining > 0; shard += 1) {
      const item = await this.get<{ count?: number }>(countPk(storageId, shard));
      const available = Number(item?.count ?? 0);
      if (available <= 0) continue;
      const take = Math.min(available, remaining);
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: countPk(storageId, shard), sk: "META" },
          UpdateExpression: "ADD #count :delta",
          ExpressionAttributeNames: { "#count": "count" },
          ExpressionAttributeValues: { ":delta": -take },
        }),
      );
      remaining -= take;
    }
  }

  async getCount(storageId: string): Promise<number> {
    const keys = Array.from({ length: COUNT_SHARDS }, (_, shard) => ({ pk: countPk(storageId, shard), sk: "META" }));
    const result = await this.doc.send(new BatchGetCommand({ RequestItems: { [this.table]: { Keys: keys } } }));
    return ((result.Responses?.[this.table] ?? []) as Array<{ count?: number }>).reduce((sum, item) => sum + Number(item.count ?? 0), 0);
  }

  async listKeys(): Promise<KeyRecord[]> {
    const items = await this.queryPartition<KeyRecord>("DIR#KEYS");
    return items
      .map((item) => normalizeKeyRecord(item))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async findKeyByHash(hash: string): Promise<KeyRecord | null> {
    const pointer = await this.get<{ name: string }>(hashPk(hash));
    if (!pointer) return null;
    const item = await this.get<KeyRecord>(keyPk(pointer.name));
    if (!item || item.hash !== hash) return null;
    return normalizeKeyRecord(item);
  }

  async hasActiveKeys(): Promise<boolean> {
    const keys = await this.listKeys();
    return keys.some((key) => !key.revokedAt);
  }

  async putKey(record: KeyRecord): Promise<void> {
    const stored = normalizeKeyRecord(record);
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { pk: keyPk(stored.name), sk: "META", kind: "key", ...stored } } },
          { Put: { TableName: this.table, Item: { pk: hashPk(stored.hash), sk: "META", kind: "keyhash", name: stored.name, hash: stored.hash } } },
          { Put: { TableName: this.table, Item: { pk: "DIR#KEYS", sk: stored.name, kind: "key", ...stored } } },
        ],
      }),
    );
  }

  async revokeKey(name: string): Promise<boolean> {
    const existing = await this.get<KeyRecord>(keyPk(name));
    if (!existing || existing.revokedAt) return false;
    const revokedAt = new Date().toISOString();
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: keyPk(name), sk: "META" },
        UpdateExpression: "SET revokedAt = :revokedAt",
        ExpressionAttributeValues: { ":revokedAt": revokedAt },
      }),
    );
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: "DIR#KEYS", sk: name },
        UpdateExpression: "SET revokedAt = :revokedAt",
        ExpressionAttributeValues: { ":revokedAt": revokedAt },
      }),
    );
    return true;
  }

  async setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean> {
    const existing = await this.get<KeyRecord>(keyPk(name));
    if (!existing || existing.revokedAt) return false;
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: keyPk(name), sk: "META" },
        UpdateExpression: "SET noRateLimit = :noRateLimit",
        ExpressionAttributeValues: { ":noRateLimit": noRateLimit },
      }),
    );
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: "DIR#KEYS", sk: name },
        UpdateExpression: "SET noRateLimit = :noRateLimit",
        ExpressionAttributeValues: { ":noRateLimit": noRateLimit },
      }),
    );
    return true;
  }

  async consumeOrganizerBudget(day: string, limit: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: budgetPk(day), sk: "META" },
          UpdateExpression: "SET kind = :kind, #day = :day ADD #count :one",
          ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
          ExpressionAttributeNames: { "#count": "count", "#day": "day" },
          ExpressionAttributeValues: { ":kind": "budget", ":day": day, ":one": 1, ":limit": limit },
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

  async hasOrganizerBudget(day: string, limit: number): Promise<boolean> {
    const item = await this.get<{ count?: number }>(budgetPk(day));
    return Number(item?.count ?? 0) < limit;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    const result = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: `RATE#${client}#${windowId}`, sk: "META" },
        UpdateExpression: "SET kind = :kind, #ttl = :ttl ADD #count :one",
        ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
        ExpressionAttributeValues: { ":kind": "rate", ":one": 1, ":ttl": Math.floor(Date.now() / 1000) + 120 },
        ReturnValues: "ALL_NEW",
      }),
    );
    return Number(result.Attributes?.count ?? 1) <= limit;
  }

  private typeRequestItem(request: TypeRequest) {
    const item: Record<string, unknown> = {
      ...request,
      pk: typeRequestPk(request.id),
      sk: "META",
      itemKind: "type_request",
    };
    if (request.finalizeOwner == null) delete item.finalizeOwner;
    if (request.finalizeExpires == null) delete item.finalizeExpires;
    if (request.state !== "pending") {
      item.ttl = Math.floor(Date.now() / 1000) + TYPE_REQUEST_TTL_SECONDS;
    } else {
      delete item.ttl;
    }
    return item;
  }

  private typeRequestWrites(request: TypeRequest) {
    const item = this.typeRequestItem(request);
    const writes: Array<Record<string, unknown>> = [
      { Put: { TableName: this.table, Item: item } },
      { Put: { TableName: this.table, Item: { ...item, pk: "DIR#TYPEREQS", sk: request.id } } },
    ];
    if (request.state === "pending") {
      writes.push({ Put: { TableName: this.table, Item: { ...item, pk: "DIR#TYPEREQS#PENDING", sk: request.id } } });
    } else {
      writes.push({ Delete: { TableName: this.table, Key: { pk: "DIR#TYPEREQS#PENDING", sk: request.id } } });
    }
    return writes;
  }

  async putTypeRequest(request: TypeRequest): Promise<void> {
    await this.doc.send(new TransactWriteCommand({ TransactItems: this.typeRequestWrites(request) as never }));
  }

  async getTypeRequest(id: string, consistent = false): Promise<TypeRequest | null> {
    const item = await this.get<TypeRequest & { kind: string }>(typeRequestPk(id), consistent);
    return item ? normalizeTypeRequest(item) : null;
  }

  async listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]> {
    const items = await this.queryPartition<TypeRequest>("DIR#TYPEREQS");
    return sortTypeRequests(items.map((item) => normalizeTypeRequest(item)).filter((request) => matchesTypeRequestFilter(request, filter)));
  }

  async listPendingTypeRequests(): Promise<TypeRequest[]> {
    const items = await this.queryPartition<TypeRequest>("DIR#TYPEREQS#PENDING");
    return sortTypeRequests(items.map((item) => normalizeTypeRequest(item)).filter((request) => request.state === "pending"));
  }

  async findPendingTypeRequestByName(name: string): Promise<TypeRequest | null> {
    const pending = await this.listPendingTypeRequests();
    return pending.find((request) => request.kind === "create" && request.name === name) ?? null;
  }

  async findPendingRenameForType(fromName: string): Promise<TypeRequest | null> {
    const pending = await this.listPendingTypeRequests();
    return pending.find((request) => request.kind === "rename" && request.fromName === fromName) ?? null;
  }

  async countPendingTypeRequests(requestedBy: string): Promise<number> {
    return (await this.listPendingTypeRequests()).filter((request) => request.requestedBy === requestedBy).length;
  }

  async findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null> {
    const rejected = await this.listTypeRequests({ state: "rejected", name, kind });
    return rejected[0] ?? null;
  }

  async claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const now = Date.now();
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: typeRequestPk(id), sk: "META" },
          UpdateExpression: "SET finalizeOwner = :owner, finalizeExpires = :expires",
          ConditionExpression:
            "#state = :pending AND (attribute_not_exists(finalizeOwner) OR attribute_type(finalizeOwner, :nullType) OR finalizeExpires <= :now OR attribute_type(finalizeExpires, :nullType))",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: {
            ":pending": "pending",
            ":owner": owner,
            ":expires": now + leaseMs,
            ":now": now,
            ":nullType": "NULL",
          },
        }),
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw error;
    }
    const claimed = await this.getTypeRequest(id, true);
    if (!claimed || claimed.finalizeOwner !== owner) return false;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { ...this.typeRequestItem(claimed), pk: "DIR#TYPEREQS", sk: id } } },
          { Put: { TableName: this.table, Item: { ...this.typeRequestItem(claimed), pk: "DIR#TYPEREQS#PENDING", sk: id } } },
        ],
      }),
    );
    return true;
  }

  async completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean> {
    const item = this.typeRequestItem({ ...request, finalizeOwner: null, finalizeExpires: null });
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: item,
                ConditionExpression: "finalizeOwner = :owner AND #state = :pending",
                ExpressionAttributeNames: { "#state": "state" },
                ExpressionAttributeValues: { ":owner": owner, ":pending": "pending" },
              },
            },
            { Put: { TableName: this.table, Item: { ...item, pk: "DIR#TYPEREQS", sk: request.id } } },
            request.state === "pending"
              ? { Put: { TableName: this.table, Item: { ...item, pk: "DIR#TYPEREQS#PENDING", sk: request.id } } }
              : { Delete: { TableName: this.table, Key: { pk: "DIR#TYPEREQS#PENDING", sk: request.id } } },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "TransactionCanceledException") {
        return false;
      }
      throw error;
    }
  }

  async consumeTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: typeReviewBudgetPk(day), sk: "META" },
          UpdateExpression: "SET kind = :kind, #day = :day ADD #count :one",
          ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
          ExpressionAttributeNames: { "#count": "count", "#day": "day" },
          ExpressionAttributeValues: { ":kind": "type_review_budget", ":day": day, ":one": 1, ":limit": limit },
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

  async hasTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    const item = await this.get<{ count?: number }>(typeReviewBudgetPk(day));
    return Number(item?.count ?? 0) < limit;
  }

  async close(): Promise<void> {}
}

export class DynamoRecords implements RecordStorage {
  constructor(
    private client: DynamoDBClient,
    private doc: DynamoDBDocumentClient,
    private prefix: string,
  ) {}

  private table(storageId: string) {
    return typeTableName(this.prefix, storageId);
  }

  async ensureUnit(storageId: string): Promise<void> {
    const TableName = this.table(storageId);
    try {
      await this.client.send(new DescribeTableCommand({ TableName }));
      return;
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }
    try {
      await this.client.send(
        new CreateTableCommand({
          TableName,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
          KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
          Tags: [
            { Key: "app", Value: "entities-mcp" },
            { Key: "prefix", Value: this.prefix },
          ],
        }),
      );
    } catch (error) {
      if (!(error instanceof ResourceInUseException)) throw error;
    }
    await waitUntilTableExists({ client: this.client, maxWaitTime: 60 }, { TableName });
  }

  async dropUnit(_storageId: string): Promise<void> {
    // The runtime role cannot delete tables. After a merge the empty table is left in place.
  }

  async putMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureUnit(storageId);
    if (records.length === 0) return;
    if (records.length > 100) throw new AppError("batch_too_large", "A DynamoDB write can store at most 100 records");
    if (records.length === 1) {
      await this.doc.send(new PutCommand({ TableName: this.table(storageId), Item: storedRecord(records[0]!) }));
      return;
    }
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: records.map((record) => ({
          Put: { TableName: this.table(storageId), Item: storedRecord(record) },
        })),
      }),
    );
  }

  async get(storageId: string, id: string): Promise<EntityRecord | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table(storageId), Key: { id } }));
    return publicRecord(result.Item as StoredRecord | undefined);
  }

  async delete(storageId: string, id: string): Promise<EntityRecord | null> {
    const existing = await this.get(storageId, id);
    if (!existing) return null;
    await this.doc.send(new DeleteCommand({ TableName: this.table(storageId), Key: { id } }));
    return existing;
  }

  private matchesTime(item: StoredRecord, filter?: ListRecordsFilter): boolean {
    if (!filter?.from && !filter?.to) return true;
    const time = item.recordTime ?? recordTime(item);
    if (filter.from && time < filter.from) return false;
    if (filter.to && time > filter.to) return false;
    return true;
  }

  async listAll(
    storageId: string,
    cursor?: string,
    limit = 50,
    filter?: ListRecordsFilter,
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }> {
    await this.ensureUnit(storageId);
    const after = parseIdCursor(cursor);
    const timed = Boolean(filter?.from || filter?.to);
    const items: EntityRecord[] = [];
    let startKey: Record<string, unknown> | undefined = after ? { id: after } : undefined;
    let lastExaminedId: string | undefined;
    let examined = 0;
    const budget = timed ? Math.max(limit * 20, 200) : limit;
    let tableExhausted = false;

    while (items.length < limit && examined < budget) {
      const pageLimit = timed ? Math.min(100, budget - examined) : Math.max(1, limit - items.length);
      const result = await this.doc.send(
        new ScanCommand({
          TableName: this.table(storageId),
          ExclusiveStartKey: startKey,
          Limit: pageLimit,
        }),
      );
      const page = (result.Items ?? []) as StoredRecord[];
      examined += page.length;
      let stoppedEarly = false;
      for (const item of page) {
        lastExaminedId = item.id;
        if (!this.matchesTime(item, filter)) continue;
        const record = publicRecord(item);
        if (record) items.push(record);
        if (items.length >= limit) {
          stoppedEarly = item.id !== page[page.length - 1]?.id;
          break;
        }
      }
      if (items.length >= limit) {
        tableExhausted = !stoppedEarly && !result.LastEvaluatedKey;
        break;
      }
      if (!result.LastEvaluatedKey) {
        tableExhausted = true;
        break;
      }
      startKey = lastExaminedId ? { id: lastExaminedId } : result.LastEvaluatedKey;
    }

    return {
      items,
      nextCursor: !tableExhausted && lastExaminedId ? encodeCursor({ id: lastExaminedId }) : undefined,
    };
  }

  async close(): Promise<void> {}
}

export async function ensureRegistryTable(client: DynamoDBClient, table: string, prefix = "entities"): Promise<void> {
  let exists = false;
  try {
    await client.send(new DescribeTableCommand({ TableName: table }));
    exists = true;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
  if (!exists) {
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
  await enableRegistryTtl(client, table);
}

async function enableRegistryTtl(client: DynamoDBClient, table: string): Promise<void> {
  try {
    const current = await client.send(new DescribeTimeToLiveCommand({ TableName: table }));
    const status = current.TimeToLiveDescription?.TimeToLiveStatus;
    if (status === "ENABLED" || status === "ENABLING") return;
  } catch {
    // DescribeTimeToLive can fail briefly while a new table is still activating.
  }
  try {
    await client.send(
      new UpdateTimeToLiveCommand({
        TableName: table,
        TimeToLiveSpecification: { Enabled: true, AttributeName: "ttl" },
      }),
    );
  } catch {
    // TTL may already be enabled.
  }
}

export function createDynamoClients(region?: string) {
  const client = new DynamoDBClient(region ? { region } : {});
  const doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  return { client, doc };
}

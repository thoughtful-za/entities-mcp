import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { AppError } from "../errors.js";
import { decodeCursor, encodeCursor, matchesQuery } from "../normalize.js";
import type {
  EntityRecord,
  KeyRecord,
  SearchQuery,
  SearchResult,
  StoreBatchInput,
  TypeRecord,
} from "../types.js";
import type { Store } from "./types.js";

interface TypeItem {
  pk: string;
  sk: string;
  kind: "type";
  name: string;
  description: string;
  aliases: string[];
  count: number;
  createdAt: string;
  updatedAt: string;
}

interface AliasItem {
  pk: string;
  sk: string;
  kind: "alias";
  alias: string;
  typeName: string;
}

interface EntityItem {
  pk: string;
  sk: string;
  kind: "entity";
  gsi1pk: string;
  gsi1sk: string;
  id: string;
  type: string;
  content: string | unknown;
  contentKind: "text" | "json";
  searchText: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

interface KeyItem {
  pk: string;
  sk: string;
  kind: "key";
  name: string;
  hash: string;
  createdAt: string;
  revokedAt: string | null;
}

function typePk(name: string): string {
  return `TYPE#${name}`;
}
function aliasPk(alias: string): string {
  return `ALIAS#${alias}`;
}
function entityPk(id: string): string {
  return `ENTITY#${id}`;
}
function keyPk(name: string): string {
  return `KEY#${name}`;
}

export class DynamoStore implements Store {
  private doc: DynamoDBDocumentClient;

  constructor(
    private table: string,
    region?: string,
  ) {
    if (!table) throw new Error("DYNAMODB_TABLE is required when STORE=dynamodb");
    const client = new DynamoDBClient(region ? { region } : {});
    this.doc = DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  private async getItem<T>(pk: string, sk = "META"): Promise<T | null> {
    const result = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk, sk } }));
    return (result.Item as T | undefined) ?? null;
  }

  private toType(item: TypeItem | null): TypeRecord | null {
    if (!item) return null;
    return {
      name: item.name,
      description: item.description ?? "",
      aliases: item.aliases ?? [],
      count: item.count ?? 0,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  private toEntity(item: EntityItem | null): EntityRecord | null {
    if (!item) return null;
    return {
      id: item.id,
      type: item.type,
      content: item.content,
      contentKind: item.contentKind,
      searchText: item.searchText,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      createdBy: item.createdBy,
      updatedBy: item.updatedBy,
    };
  }

  async listTypes(): Promise<TypeRecord[]> {
    const items: TypeItem[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "kind = :kind",
          ExpressionAttributeValues: { ":kind": "type" },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((result.Items ?? []) as TypeItem[]));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return items.map((item) => this.toType(item)!).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getType(name: string): Promise<TypeRecord | null> {
    return this.toType(await this.getItem<TypeItem>(typePk(name)));
  }

  async resolveType(nameOrAlias: string): Promise<TypeRecord | null> {
    const direct = await this.getType(nameOrAlias);
    if (direct) return direct;
    const alias = await this.getItem<AliasItem>(aliasPk(nameOrAlias));
    if (!alias) return null;
    return this.getType(alias.typeName);
  }

  async createType(input: { name: string; description?: string; aliases?: string[] }): Promise<TypeRecord> {
    if (await this.resolveType(input.name)) {
      throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    }
    const now = new Date().toISOString();
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if ((await this.resolveType(alias)) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    const typeItem: TypeItem = {
      pk: typePk(input.name),
      sk: "META",
      kind: "type",
      name: input.name,
      description: input.description ?? "",
      aliases,
      count: 0,
      createdAt: now,
      updatedAt: now,
    };
    const transact = [
      { Put: { TableName: this.table, Item: typeItem, ConditionExpression: "attribute_not_exists(pk)" } },
      ...aliases.map((alias) => ({
        Put: {
          TableName: this.table,
          Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName: input.name } satisfies AliasItem,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      })),
    ];
    await this.doc.send(new TransactWriteCommand({ TransactItems: transact }));
    return this.toType(typeItem)!;
  }

  async addAlias(typeName: string, alias: string): Promise<TypeRecord> {
    const type = await this.getType(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName || type.aliases.includes(alias)) return type;
    const mapped = await this.resolveType(alias);
    if (mapped) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    const aliases = [...type.aliases, alias].sort();
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName } satisfies AliasItem,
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
    return (await this.getType(typeName))!;
  }

  async renameOrMergeType(from: string, to: string): Promise<TypeRecord> {
    const source = await this.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (from === to) return source;
    if (await this.getItem<AliasItem>(aliasPk(to))) {
      throw new AppError("alias_exists", `Cannot rename to "${to}" because it is already an alias`);
    }

    const now = new Date().toISOString();
    let target = await this.getType(to);
    if (!target) {
      target = await this.createType({ name: to, description: source.description });
    }

    const entities = await this.listEntitiesByType(from);
    for (const entity of entities) {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: entityPk(entity.id), sk: "META" },
          UpdateExpression: "SET #type = :type, gsi1pk = :gsi1pk, updatedAt = :updatedAt",
          ExpressionAttributeNames: { "#type": "type" },
          ExpressionAttributeValues: {
            ":type": to,
            ":gsi1pk": typePk(to),
            ":updatedAt": now,
          },
        }),
      );
    }

    const aliases = new Set([...source.aliases, from, ...target.aliases]);
    aliases.delete(to);
    const aliasList = [...aliases].sort();
    const remaining = await this.listEntitiesByType(to);
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: typePk(to),
          sk: "META",
          kind: "type",
          name: to,
          description: target.description || source.description,
          aliases: aliasList,
          count: remaining.length,
          createdAt: target.createdAt,
          updatedAt: now,
        } satisfies TypeItem,
      }),
    );
    for (const alias of source.aliases) {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: aliasPk(alias), sk: "META" } }));
    }
    for (const alias of aliasList) {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: aliasPk(alias), sk: "META", kind: "alias", alias, typeName: to } satisfies AliasItem,
        }),
      );
    }
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: typePk(from), sk: "META" } }));
    return (await this.getType(to))!;
  }

  private async listEntitiesByType(type: string): Promise<EntityRecord[]> {
    const items: EntityItem[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :pk",
          ExpressionAttributeValues: { ":pk": typePk(type) },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((result.Items ?? []) as EntityItem[]));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return items.map((item) => this.toEntity(item)!);
  }

  async storeBatch(input: StoreBatchInput): Promise<void> {
    const transact: NonNullable<TransactWriteCommandInput["TransactItems"]> = [];
    const now = new Date().toISOString();
    let typeName = input.typeName;
    const addAlias = input.addAlias && input.addAlias !== input.typeName ? input.addAlias : undefined;

    if (input.createType) {
      typeName = input.createType.name;
      const aliases = addAlias && addAlias !== typeName ? [addAlias] : [];
      transact.push({
        Put: {
          TableName: this.table,
          Item: {
            pk: typePk(typeName),
            sk: "META",
            kind: "type",
            name: typeName,
            description: input.createType.description,
            aliases,
            count: input.records.length,
            createdAt: now,
            updatedAt: now,
          } satisfies TypeItem,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      });
      if (aliases[0]) {
        transact.push({
          Put: {
            TableName: this.table,
            Item: {
              pk: aliasPk(aliases[0]),
              sk: "META",
              kind: "alias",
              alias: aliases[0],
              typeName,
            } satisfies AliasItem,
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      }
    } else {
      const resolved = await this.resolveType(input.typeName);
      if (!resolved) throw new AppError("type_not_found", `Type "${input.typeName}" was not found`);
      typeName = resolved.name;
      const nextAliases =
        addAlias && addAlias !== typeName && !resolved.aliases.includes(addAlias)
          ? [...resolved.aliases, addAlias].sort()
          : resolved.aliases;
      if (addAlias && addAlias !== typeName && !resolved.aliases.includes(addAlias)) {
        transact.push({
          Put: {
            TableName: this.table,
            Item: {
              pk: aliasPk(addAlias),
              sk: "META",
              kind: "alias",
              alias: addAlias,
              typeName,
            } satisfies AliasItem,
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      }
      transact.push({
        Update: {
          TableName: this.table,
          Key: { pk: typePk(typeName), sk: "META" },
          UpdateExpression: "SET aliases = :aliases, updatedAt = :updatedAt ADD #count :n",
          ExpressionAttributeNames: { "#count": "count" },
          ExpressionAttributeValues: {
            ":aliases": nextAliases,
            ":updatedAt": now,
            ":n": input.records.length,
          },
          ConditionExpression: "attribute_exists(pk)",
        },
      });
    }

    for (const record of input.records) {
      transact.push({
        Put: {
          TableName: this.table,
          Item: {
            pk: entityPk(record.id),
            sk: "META",
            kind: "entity",
            gsi1pk: typePk(typeName),
            gsi1sk: entityPk(record.id),
            id: record.id,
            type: typeName,
            content: record.content,
            contentKind: record.contentKind,
            searchText: record.searchText,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            createdBy: record.createdBy,
            updatedBy: record.updatedBy,
          } satisfies EntityItem,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      });
    }

    if (transact.length > 100) {
      throw new AppError("batch_too_large", "Batch is too large for an atomic write");
    }

    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: transact }));
    } catch (error) {
      throw new AppError("store_failed", error instanceof Error ? error.message : "Atomic store failed");
    }
  }

  async getEntity(id: string): Promise<EntityRecord | null> {
    return this.toEntity(await this.getItem<EntityItem>(entityPk(id)));
  }

  async updateEntity(record: EntityRecord, previousType: string): Promise<void> {
    const transact: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      {
        Put: {
          TableName: this.table,
          Item: {
            pk: entityPk(record.id),
            sk: "META",
            kind: "entity",
            gsi1pk: typePk(record.type),
            gsi1sk: entityPk(record.id),
            id: record.id,
            type: record.type,
            content: record.content,
            contentKind: record.contentKind,
            searchText: record.searchText,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            createdBy: record.createdBy,
            updatedBy: record.updatedBy,
          } satisfies EntityItem,
          ConditionExpression: "attribute_exists(pk)",
        },
      },
    ];
    if (previousType !== record.type) {
      transact.push({
        Update: {
          TableName: this.table,
          Key: { pk: typePk(previousType), sk: "META" },
          UpdateExpression: "SET #count = if_not_exists(#count, :zero) - :one",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#count": "count" },
          ExpressionAttributeValues: { ":zero": 0, ":one": 1 },
        },
      });
      transact.push({
        Update: {
          TableName: this.table,
          Key: { pk: typePk(record.type), sk: "META" },
          UpdateExpression: "ADD #count :one",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#count": "count" },
          ExpressionAttributeValues: { ":one": 1 },
        },
      });
    }
    await this.doc.send(new TransactWriteCommand({ TransactItems: transact }));
  }

  async deleteEntity(id: string): Promise<EntityRecord | null> {
    const entity = await this.getEntity(id);
    if (!entity) return null;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: this.table,
              Key: { pk: entityPk(id), sk: "META" },
              ConditionExpression: "attribute_exists(pk)",
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: typePk(entity.type), sk: "META" },
              UpdateExpression: "SET #count = if_not_exists(#count, :zero) - :one",
              ExpressionAttributeNames: { "#count": "count" },
              ExpressionAttributeValues: { ":zero": 0, ":one": 1 },
            },
          },
        ],
      }),
    );
    return entity;
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const offset = decodeCursor<{ offset: number }>(query.cursor)?.offset ?? 0;
    const matched: EntityRecord[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = query.type
        ? await this.doc.send(
            new QueryCommand({
              TableName: this.table,
              IndexName: "gsi1",
              KeyConditionExpression: "gsi1pk = :pk",
              ExpressionAttributeValues: { ":pk": typePk(query.type) },
              ExclusiveStartKey: startKey,
            }),
          )
        : await this.doc.send(
            new ScanCommand({
              TableName: this.table,
              FilterExpression: "kind = :kind",
              ExpressionAttributeValues: { ":kind": "entity" },
              ExclusiveStartKey: startKey,
            }),
          );
      for (const item of (result.Items ?? []) as EntityItem[]) {
        const entity = this.toEntity(item)!;
        if (matchesQuery(entity.searchText, query.text)) matched.push(entity);
      }
      startKey = result.LastEvaluatedKey;
    } while (startKey);

    matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const page = matched.slice(offset, offset + query.limit);
    const nextOffset = offset + page.length;
    return {
      items: page,
      nextCursor: nextOffset < matched.length ? encodeCursor({ offset: nextOffset }) : undefined,
    };
  }

  async listKeys(): Promise<KeyRecord[]> {
    const items: KeyItem[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const result = await this.doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "kind = :kind",
          ExpressionAttributeValues: { ":kind": "key" },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((result.Items ?? []) as KeyItem[]));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
    return items
      .map((item) => ({
        name: item.name,
        hash: item.hash,
        createdAt: item.createdAt,
        revokedAt: item.revokedAt ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async putKey(record: KeyRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: keyPk(record.name),
          sk: "META",
          kind: "key",
          ...record,
        } satisfies KeyItem,
      }),
    );
  }

  async revokeKey(name: string): Promise<boolean> {
    const existing = await this.getItem<KeyItem>(keyPk(name));
    if (!existing || existing.revokedAt) return false;
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: keyPk(name), sk: "META" },
        UpdateExpression: "SET revokedAt = :revokedAt",
        ExpressionAttributeValues: { ":revokedAt": new Date().toISOString() },
      }),
    );
    return true;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    const result = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: `RATE#${client}#${windowId}`, sk: "META" },
        UpdateExpression: "SET kind = :kind, #ttl = :ttl ADD #count :one",
        ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":kind": "rate",
          ":one": 1,
          ":ttl": Math.floor(Date.now() / 1000) + 120,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    const count = Number(result.Attributes?.count ?? 1);
    return count <= limit;
  }

  async seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void> {
    const existing = await this.listTypes();
    if (existing.length > 0) return;
    for (const type of types) {
      await this.createType(type);
    }
  }

  async close(): Promise<void> {
    this.doc.destroy();
  }
}
